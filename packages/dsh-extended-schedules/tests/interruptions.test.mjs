/** A job whose run was cut off by a stop of the Host or the plugin (dsh-automation-plugins#24). */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { diskHost } from './disk-host.mjs';
import { CUT, noticeText } from '../interruptions.js';

const OLD_UNLOAD = 'Unresolved execution at unload; inspect history before resuming.';
/** For a job that runs at the same time as another one. */
const MANAGER = { kind: 'existing', sessionId: 'manager' };
/** Hosts one after another on the same disk. */
async function disk(t) {
  const root = await mkdtemp(join(tmpdir(), 'extended-interruptions-'));
  const hosts = [];
  t.after(async () => { for (const host of hosts) await host.close(); await rm(root, { recursive: true, force: true }); });
  return { root, async start(options) { const host = await diskHost(root, options); hosts.push(host); return host; } };
}
const textOf = ({ message }) => message.content[0].text;
/** Start a run, stop the Host in the middle, and start it again. */
async function cutOnce(d, host, id, options = {}) {
  const run = await host.begin(id); await host.close();
  const next = await d.start({ time: host.now() + 10_000, ...options });
  return { next, run };
}

for (const cancel of ['cannot-cancel-safely', 'cancelled-owned']) test(`stop during a run (${cancel}): the job goes on at its next due time, one notice`, async t => {
  const d = await disk(t), first = await d.start({ cancel }), id = await first.create();
  const { next, run } = await cutOnce(d, first, id, { cancel }), job = next.jobs.get(id);
  assert.equal(job.active, true); assert.equal(job.activeRunId, undefined); assert.equal(job.revision, 1);
  assert.equal(next.runs.get(run.id).status, cancel === 'cancelled-owned' ? 'cancelled' : 'unknown');
  assert.match(job.lastIssue, /^The previous run was interrupted; the task goes on/); assert.ok(job.lastIssue.includes(run.id));
  await next.engine.announce(); await next.engine.announce();
  assert.equal(next.sent.length, 1); assert.equal(next.sent[0].to, 'manager'); assert.equal(next.sent[0].wake, true);
  assert.deepEqual(next.sent[0].message.source.kind, 'extended-schedule-notice');
  assert.equal(next.runs.get(run.id).reportState, 'delivered');
  // Not before its time, and as a new run.
  await next.due(); assert.equal(next.starts.length, 0);
  const again = await next.begin(id);
  assert.notEqual(again.id, run.id); assert.equal(next.now(), job.nextAt); assert.equal(next.runs.size, 2);
  await next.finish(id); assert.equal(next.jobs.get(id).lastIssue, undefined);
  assert.equal(next.runs.get(run.id).status, cancel === 'cancelled-owned' ? 'cancelled' : 'unknown');
  // The next start has nothing to say.
  await next.close(); const third = await d.start({ time: next.now() }); await third.engine.announce();
  assert.equal(third.sent.length, 0); assert.equal(third.jobs.get(id).active, true);
});

test('killed Host: the same, and nothing that was due meanwhile is made up', async t => {
  const d = await disk(t), child = spawn(process.execPath, [fileURLToPath(new URL('killed-host.mjs', import.meta.url)), d.root], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise((resolve, reject) => { let text = ''; child.stdout.on('data', part => { text += part; if (text.includes('\n')) resolve(text); }); child.on('exit', () => reject(new Error('the Host ended early'))); });
  child.removeAllListeners('exit');
  const { id, runId, time } = JSON.parse(line), gone = new Promise(resolve => child.on('exit', (_code, signal) => resolve(signal)));
  child.kill('SIGKILL'); assert.equal(await gone, 'SIGKILL');
  const later = time + 3_600_000 + 10_000, host = await d.start({ time: later }), job = host.jobs.get(id);
  assert.equal(job.active, true); assert.ok(job.nextAt > later && job.nextAt <= later + 60_000);
  assert.equal(host.runs.get(runId).status, 'unknown'); assert.equal(host.runs.get(runId).reason, CUT.unknown);
  await host.due(); assert.equal(host.starts.length, 0);
  await host.engine.announce(); assert.equal(host.sent.length, 1);
  await host.begin(id); assert.equal(host.starts.length, 1);
});

test('a job without a running run is still made up once after a stop, as before', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create(); await first.close();
  const next = await d.start({ time: first.now() + 3_600_000 });
  await next.due(); await next.until(() => next.starts.length === 1); await next.engine.announce();
  assert.equal(next.sent.length, 0); assert.equal(next.jobs.get(id).lastIssue, undefined);
});

test('a one-time job is not run a second time and says so', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create({ rrule: 'ONCE' });
  const { next } = await cutOnce(d, first, id);
  assert.equal(next.jobs.get(id).active, false); assert.match(next.jobs.get(id).lastIssue, /the task is off/);
  await next.engine.announce(); assert.equal(next.sent.length, 1); assert.match(textOf(next.sent[0]), /The task is off/);
  next.setTime(next.now() + 9_000_000); await next.due(); assert.equal(next.starts.length, 0);
});

test('a one-time job started by hand before its time does not lose it, unless that passes too', async t => {
  for (const [wait, active] of [[1000, true], [600_000, false]]) {
    const d = await disk(t), first = await d.start(), id = await first.create({ rrule: 'ONCE' });
    await first.change('run', id); await first.until(() => first.starts.length === 1); await first.close();
    const next = await d.start({ time: first.now() + wait }), job = next.jobs.get(id);
    assert.equal(job.active, active); assert.match(job.lastIssue, active ? /goes on/ : /the task is off/);
  }
});

// `cancelled-owned`: a session of its own, or a prompt that still waited. `cannot-cancel-safely`: a turn of an existing session. A kill cancels nothing.
// `starting`: dsh may or may not have the prompt yet, and only the stop ends the start.
for (const stop of ['cannot-cancel-safely', 'cancelled-owned', 'kill', 'starting', 'starting, kill']) for (const byHand of [true, false]) for (const passes of ['during the run', 'while the Host is off', 'not']) {
  test(`a cut run counts for a due time that passed ${passes} (${stop}, ${byHand ? 'by hand' : 'on time'})`, async t => {
    for (const rrule of ['ONCE', 'EVERY MINUTE']) {
      const stuck = stop.startsWith('starting'), d = await disk(t), first = await d.start({ cancel: stop, stuck }), id = await first.create({ rrule });
      if (byHand) { await first.change('run', id); await first.until(() => first.starts.length === 1); } else { first.setTime(first.jobs.get(id).nextAt); await first.due(); }
      // `null` once the only due time is taken.
      const dueAt = first.jobs.get(id).nextAt, runId = first.jobs.get(id).activeRunId;
      await first.until(() => first.starts.length === 1 && first.runs.get(runId).status === (stuck ? 'starting' : 'running'));
      if (passes === 'during the run') { first.setTime((dueAt ?? first.now()) + 1000); await first.due(); }
      let root = d.root;
      if (stop.endsWith('kill')) { root = await mkdtemp(join(tmpdir(), 'extended-cut-')); await cp(d.root, root, { recursive: true }); t.after(() => rm(root, { recursive: true, force: true })); }
      const time = passes === 'while the Host is off' ? (dueAt ?? first.now()) + 1000 : first.now() + 1000;
      await first.close();
      const next = await diskHost(root, { time, cancel: stop });
      const goesOn = rrule !== 'ONCE' || byHand && passes === 'not', job = next.jobs.get(id);
      assert.equal(next.runs.get(runId).reason, stop === 'cancelled-owned' ? CUT.cancelled : CUT.unknown); assert.equal(job.activeRunId, undefined);
      assert.equal(job.active, goesOn); assert.match(job.lastIssue, goesOn ? /goes on/ : /the task is off/);
      await next.engine.announce(); assert.equal(next.sent.length, 1);
      await next.due(); await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(next.starts.length, 0, `${rrule}: nothing starts at once`);
      if (goesOn) {
        assert.ok(job.nextAt > next.now()); assert.ok(textOf(next.sent[0]).includes(new Date(job.nextAt).toISOString()));
        await next.begin(id); await next.finish(id); assert.equal(next.starts.length, 1);
      } else { next.setTime(next.now() + 9_000_000); await next.due(); assert.equal(next.starts.length, 0); assert.equal(next.runs.size, 1); }
      await next.close();
    }
  });
}

// The other side: a run that was over, or that somebody had ended, does not use up a later due time. `off`: nobody knows whether it is over.
for (const [name, options, act, starts] of [
  ['it was completed', {}, (host, id) => host.finish(id), true],
  ['it was completed while the Host stopped', {}, host => { host.starts.at(-1).end(); }, true],
  ['it had failed', {}, (host, id) => host.finish(id, 'error'), true],
  ['a person cancelled it, and it ended', {}, async (host, id) => { await host.change('cancel', id); await host.finish(id, 'cancelled'); }, true],
  ['a person cancelled it, and the stop ended it', { cancel: ['cannot-cancel-safely', 'cancelled-owned'] }, (host, id) => host.change('cancel', id), true],
  ['a person cancelled it, and nobody saw its end', {}, (host, id) => host.change('cancel', id), false],
  ['its deadline ended it, and the stop too', { cancel: ['cannot-cancel-safely', 'cancelled-owned'] }, async host => { host.setTime(host.now() + 3_600_000); await host.due(); }, true],
  ['a person took over its session, and the stop ended it', { cancel: 'cancelled-owned' }, (host, id) => host.engine.supersede(host.jobs.get(id).activeRunId), true],
  ['a person cancelled its start, and it gave up only at the stop', { stuck: Promise.withResolvers() }, (host, id) => host.change('cancel', id), false],
  ['a person cancelled its start before the stop', { stuck: true }, async (host, id) => { await host.change('cancel', id); await host.until(() => !host.jobs.get(id).activeRunId); }, false],
]) test(`a one-time job started by hand, its due time passed: ${starts ? 'it starts' : 'it is off'}, because ${name}`, async t => {
  const { stuck } = options, d = await disk(t), first = await d.start({ ...options, stuck: stuck?.promise ?? stuck }), id = await first.create({ rrule: 'ONCE' }), dueAt = first.jobs.get(id).nextAt;
  await first.change('run', id); await first.until(() => first.starts.length === 1);
  if (!stuck) await first.until(() => first.runs.get(first.starts[0].id).status === 'running');
  await act(first, id); const closing = first.close(); stuck?.resolve?.(); await closing;
  const next = await d.start({ time: Math.max(first.now(), dueAt) + 60_000 }); await next.engine.announce();
  assert.equal(next.jobs.get(id).activeRunId, undefined); assert.equal(next.jobs.get(id).active, starts);
  await next.due(); if (starts) await next.until(() => next.starts.length === 1); else await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(next.starts.length, starts ? 1 : 0);
  if (starts) { await next.finish(id); next.setTime(next.now() + 9_000_000); await next.due(); assert.equal(next.starts.length, 1); assert.equal(next.runs.size, 2); }
});

test('three cut runs in a row pause the job; a finished run or Resume starts a new count', async t => {
  const d = await disk(t); let host = await d.start(); const id = await host.create();
  const cut = async () => { ({ next: host } = await cutOnce(d, host, id)); await host.engine.announce(); return host.jobs.get(id).active; };
  assert.equal(await cut(), true); assert.equal(await cut(), true);
  await host.begin(id); await host.finish(id, 'failed');
  assert.equal(await cut(), true); assert.equal(await cut(), true); assert.equal(await cut(), false);
  assert.match(host.jobs.get(id).lastIssue, /^Paused, because the Host or the plugin stopped during 3 runs in a row/);
  assert.match(textOf(host.sent[0]), /now paused.*ordinary restarts, for example updates/); assert.match(textOf(host.sent[0]), /приостановлено.*обычные перезапуски/);
  // A run by hand does not hide why the job is paused.
  await host.change('run', id).catch(() => {}); host.setTime(host.now() + 60_000); await host.change('run', id); await host.until(() => host.starts.length === 1); await host.finish(id);
  assert.match(host.jobs.get(id).lastIssue, /^Paused, because/);
  await host.change('edit', id, { patch: { active: true } });
  assert.equal(host.jobs.get(id).lastIssue, undefined);
  assert.equal(await cut(), true); assert.equal(await cut(), true); assert.equal(await cut(), false);
  // Resume alone is enough, without a finished run before it.
  await host.change('edit', id, { patch: { active: true } }); assert.equal(await cut(), true);
});

test('a run that a person cancelled is no interruption, also if the Host stops before it ends', async t => {
  // It ended before the stop, never, or because of the stop.
  for (const settle of [true, false, 'at the stop']) {
    const d = await disk(t), first = await d.start(settle === 'at the stop' ? { cancel: ['cannot-cancel-safely', 'cancelled-owned'] } : {}), id = await first.create(), run = await first.begin(id);
    await first.change('cancel', id);
    if (settle === true) await first.finish(id, 'cancelled');
    await first.close();
    const next = await d.start({ time: first.now() + 1000 }); await next.engine.announce();
    assert.equal(next.runs.get(run.id).status, 'cancelled'); assert.equal(next.runs.get(run.id).reason === CUT.cancelled, false);
    assert.equal(next.jobs.get(id).active, true); assert.equal(next.jobs.get(id).activeRunId, undefined);
    assert.equal(next.jobs.get(id).lastIssue, undefined); assert.equal(next.sent.length, 0);
  }
});

test('a job that a person paused during the run stays paused', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create(); await first.begin(id);
  await first.change('edit', id, { patch: { active: false } }); await first.close();
  const next = await d.start({ time: first.now() + 1000 }); await next.engine.announce();
  assert.equal(next.jobs.get(id).active, false); assert.match(next.jobs.get(id).lastIssue, /the task is off/);
  next.setTime(next.now() + 9_000_000); await next.due(); assert.equal(next.starts.length, 0);
});

test('jobs that an older version paused stay paused; only the one it paused just now is announced', async t => {
  const d = await disk(t), first = await d.start(), ids = [await first.create(), await first.create({ executor: MANAGER })];
  await first.begin(ids[0]); await first.until(() => first.starts.length === 2);
  const runIds = ids.map(id => first.jobs.get(id).activeRunId);
  // What the older version stores: at its stop, and at its next start.
  for (const [index, id] of ids.entries()) {
    const { activeRunId, ...job } = first.jobs.get(id), run = first.runs.get(runIds[index]);
    await first.runs.put(run.id, { ...run, status: 'unknown', deadlineHandled: true, reason: 'Plugin unloaded before exact execution settlement; no automatic replay.' });
    await first.jobs.put(id, { ...job, active: false, ...(index ? { lastIssue: 'Unresolved previous execution; review history before resuming.' } : { activeRunId, lastIssue: OLD_UNLOAD }) });
  }
  await first.close();
  const next = await d.start({ time: first.now() + 1000 }); await next.engine.announce();
  assert.deepEqual(ids.map(id => next.jobs.get(id).active), [false, false]);
  assert.match(next.jobs.get(ids[0]).lastIssue, /^Paused by an earlier version/);
  assert.equal(next.jobs.get(ids[1]).lastIssue, 'Unresolved previous execution; review history before resuming.');
  assert.equal(next.sent.length, 1); assert.match(textOf(next.sent[0]), /An earlier version of the plugin paused/); assert.ok(textOf(next.sent[0]).includes(runIds[0]));
});

test('report session gone: the owner session is told; both gone: no error and no second try', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create();
  let { next, run } = await cutOnce(d, first, id, { missing: ['manager'] });
  await next.engine.announce();
  assert.deepEqual(next.sent.map(({ to }) => to), ['owner']); assert.equal(next.runs.get(run.id).reportState, 'delivered');
  ({ next, run } = await cutOnce(d, next, id, { missing: ['manager', 'owner'] }));
  await next.engine.announce();
  assert.equal(next.sent.length, 0); assert.equal(next.runs.get(run.id).reportState, 'suppressed'); assert.equal(next.jobs.get(id).active, true);
  await next.close(); const last = await d.start({ time: next.now() }); await last.engine.announce();
  assert.deepEqual(last.opened, []);
});

test('a session that cannot be opened stops neither the other notices nor the start', async t => {
  const d = await disk(t), first = await d.start(), ids = [await first.create(), await first.create({ executor: MANAGER, report: {} })];
  await first.begin(ids[0]); await first.until(() => first.starts.length === 2);
  const runId = first.jobs.get(ids[0]).activeRunId; await first.close();
  const next = await d.start({ time: first.now() + 1000 });
  next.agents.get('manager').followup = () => { throw new Error('broken'); };
  await next.engine.announce();
  assert.deepEqual(next.sent.map(({ to }) => to), ['owner'], 'the job without a report session tells its own');
  // It may have arrived, so it is not sent elsewhere.
  assert.equal(next.runs.get(runId).reportState, 'unknown');
});

test('a Host that stops again before the notice leaves it for the next start', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create();
  const { next } = await cutOnce(d, first, id); await next.close(); await next.engine.announce(); assert.equal(next.sent.length, 0);
  const last = await d.start({ time: next.now() + 1000 }); await last.engine.announce(); assert.equal(last.sent.length, 1);
  assert.match(last.jobs.get(id).lastIssue, /goes on/);
});

test('a stop while a run is still starting is an interruption like any other', async t => {
  const d = await disk(t), first = await d.start({ stuck: true }), id = await first.create();
  first.setTime(first.jobs.get(id).nextAt); await first.due(); await first.until(() => first.starts.length === 1); await first.close();
  const next = await d.start({ time: first.now() + 1000 }), job = next.jobs.get(id);
  assert.equal(job.active, true); assert.match(job.lastIssue, /goes on/); assert.equal(next.runs.get(first.starts[0].id).reason, CUT.unknown);
  await next.engine.announce(); assert.equal(next.sent.length, 1);
});

test('why a job is off survives another stop before the notice', async t => {
  const d = await disk(t); let host = await d.start(); const id = await host.create(), old = await host.create({ executor: MANAGER });
  for (let i = 0; i < 3; i++) ({ next: host } = await cutOnce(d, host, id));
  // The older version stopped during a run of the other job.
  await host.close(); host = await d.start({ time: host.now() });
  const run = host.runs.get(host.jobs.get(old).lastIssue.match(/Run (\S+),/)[1]);
  await host.jobs.put(old, { ...host.jobs.get(old), active: false, activeRunId: run.id, lastIssue: OLD_UNLOAD }); await host.close();
  for (let i = 0; i < 2; i++) { host = await d.start({ time: host.now() + 1000 }); if (!i) await host.close(); }
  assert.match(host.jobs.get(id).lastIssue, /^Paused, because .* 3 runs in a row/); assert.match(host.jobs.get(old).lastIssue, /^Paused by an earlier version/);
  await host.engine.announce();
  assert.equal(host.sent.filter(one => /because this happened to 3 runs in a row[^]*To turn it on again/.test(textOf(one))).length, 1);
  assert.equal(host.sent.filter(one => /An earlier version of the plugin paused/.test(textOf(one))).length, 1);
});

test('killed between the two writes of a start: the run is shown as interrupted, and the job says so', async t => {
  for (const once of [true, false]) {
    const d = await disk(t), first = await d.start(), id = await first.create(once ? { rrule: 'ONCE' } : {}), job = first.jobs.get(id);
    const at = job.nextAt; first.setTime(at);
    await first.jobs.put(id, { ...job, activeRunId: 'extended-run-lost', lastStartedAt: at, updatedAt: at, ...(once ? { active: false, nextAt: null } : { nextAt: at + 60_000 }) });
    await first.close();
    const next = await d.start({ time: at + 1000 }); await next.engine.announce();
    assert.equal(next.jobs.get(id).active, !once); assert.match(next.jobs.get(id).lastIssue, once ? /the task is off/ : /goes on/);
    assert.equal(next.runs.get('extended-run-lost').status, 'unknown'); assert.equal(next.runs.get('extended-run-lost').startedAt, at);
    assert.equal(next.sent.length, 1);
  }
});

test('no notice after somebody has dealt with the job, or when the Host stops while it is written', async t => {
  for (const deal of [(host, id) => host.change('edit', id, { patch: { title: 'New' } }), async (host, id) => { await host.change('edit', id, { patch: { active: false } }); await host.change('delete', id); }]) {
    const d = await disk(t), first = await d.start(), id = await first.create(), { next, run } = await cutOnce(d, first, id);
    await deal(next, id); await next.engine.announce();
    assert.equal(next.sent.length, 0); assert.equal(next.runs.get(run.id).reportState, 'suppressed');
  }
  const d = await disk(t), first = await d.start(), id = await first.create(); let host;
  ({ next: host } = await cutOnce(d, first, id, { onNotice: () => { void host.engine.close(); } }));
  await host.engine.announce(); assert.equal(host.sent.length, 0);
  await host.close(); const last = await d.start({ time: host.now() }); await last.engine.announce(); assert.equal(last.sent.length, 1);
});

test('who set the job is the same after an interruption', async t => {
  const d = await disk(t), first = await d.start(), id = await first.create(), before = first.setters.attribution(first.jobs.get(id));
  assert.equal('settersUnknown' in before, false);
  const { next } = await cutOnce(d, first, id);
  assert.deepEqual(next.setters.attribution(next.jobs.get(id)), before);
});

test('page and catalog get the interruption as data, tools as text; the notice names no session', async t => {
  const { uiCatalog } = await import('../ui-catalog.js');
  const d = await disk(t), first = await d.start(), id = await first.create(), { next, run } = await cutOnce(d, first, id);
  const expected = { kind: 'continues', runId: run.id, startedAt: next.runs.get(run.id).startedAt };
  assert.deepEqual((await next.invoke('list')).jobs[0].interruption, expected); assert.deepEqual((await next.invoke('view', { id })).job.interruption, expected);
  assert.deepEqual(uiCatalog({ jobs: next.jobs, runs: next.runs, authority: { workspace() {} } }, new AbortController().signal).items[0].interruption, expected);
  const tool = await next.engine.invoke('view', { id }, { kind: 'agent', signal: new AbortController().signal });
  assert.equal('interruption' in tool.job, false); assert.ok(tool.job.lastIssue.includes(run.id));
  for (const kind of ['continues', 'off', 'paused', 'older']) for (const here of [true, false]) {
    const text = noticeText(next.jobs.get(id), next.runs.get(run.id), kind, here);
    assert.doesNotMatch(text, /undefined|owner|manager/); assert.equal(text.split('"Watch"').length > 1 && text.includes('«Watch»'), true);
  }
});

/** What the plugin sent, and the last stop of the Host may have lost; and starts that fail again and again. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FAILING, failingText, START_CANCELLED, START_FAILED } from '../interruptions.js';
import { createLeftovers } from '../leftovers.js';
import { Refused, refusalOf } from '../readers.js';
import { isLost, LOOK_BACK_MS, LOST_NOTE, whereIs } from '../messages.js';
import { diskHost } from './disk-host.mjs';
import { switchable } from './one-person.mjs';

const MINUTE = 60_000, textOf = ({ message }) => message.content[0].text;
// As dsh writes them: only what a turn takes has no `outcome`.
const inbox = (target, start, removedCount, inserted, outcome) => ({ type: 'agent/inbox/spliced', data: { target, start, ...(removedCount ? { removedCount } : {}), inserted: inserted.map(id => ({ id })), ...(outcome ? { outcome } : {}) } });
const queued = (target, start, inserted) => inbox(target, start, 0, inserted), taken = (target, start, count) => inbox(target, start, count, []), cleared = (target, start, count) => inbox(target, start, count, [], 'canceled');
const turnStart = { type: 'turn/start', data: { turn: 1 } }, turnEnd = kind => ({ type: 'turn/end', data: { turn: 1, reason: { kind } } });
const seen = id => ({ type: 'user/message', data: { id } });
async function disk(t) {
  const root = await mkdtemp(join(tmpdir(), 'extended-lost-')), hosts = [];
  t.after(async () => { for (const host of hosts) await host.close(); await rm(root, { recursive: true, force: true }); });
  return async options => { const host = await diskHost(root, options); hosts.push(host); return host; };
}
const last = (host, id) => [...host.runs.entries()].map(([, run]) => run).filter(run => run.jobId === id).sort((a, b) => b.startedAt - a.startedAt)[0];
/** A job whose run is over and whose report was sent. */
async function reported(t, more) {
  const start = await disk(t), host = await start(), id = await host.create({ actions: ['report'], ...more });
  await host.begin(id); await host.finish(id); await host.until(() => last(host, id).reportState === 'delivered');
  assert.deepEqual(host.sent.map(one => one.to), ['manager']);
  return { start, host, id, messageId: last(host, id).reportMessageId };
}
/** The next Host; its sessions have these logs. */
async function restart({ start, host }, sessionLogs, more = {}) {
  await host.close(); const next = await start({ time: host.now() + 1000, sessionLogs, ...more }); await next.engine.announce(); return next;
}

test('a message is lost only if it was neither read nor waits in a queue', () => {
  assert.equal(isLost([], 'm'), true);
  assert.equal(isLost([queued('next-turn', 0, ['m'])], 'm'), false, 'it waits');
  assert.equal(isLost([queued('next-turn', 0, ['a', 'm']), turnStart, taken('next-turn', 0, 1), seen('a'), turnEnd('completed')], 'm'), false, 'only the other one left');
  assert.equal(isLost([queued('next-turn', 0, ['a', 'm']), cleared('next-turn', 1, 1)], 'm'), true, 'emptied by the stop');
  assert.equal(isLost([queued('next-turn', 0, ['m']), turnStart, taken('next-turn', 0, 1), seen('m')], 'm'), false, 'read');
  assert.equal(isLost([queued('next-turn', 0, ['m']), queued('next-step', 0, ['b']), cleared('next-step', 0, 1)], 'm'), false, 'each queue for itself');
  assert.equal(isLost([queued('next-turn', 0, ['m']), queued('next-step', 0, ['b']), cleared('next-turn', 0, 1)], 'm'), true, 'each queue for itself');
  assert.equal(isLost([seen('other')], 'm'), true);
});

test('a message that a turn has just taken is not lost before that turn is over', () => {
  const before = [queued('next-turn', 0, ['m']), turnStart, taken('next-turn', 0, 1)];
  assert.equal(isLost(before, 'm'), false, 'dsh still waits for its hooks');
  assert.deepEqual([before.slice(0, 1), before, [...before, seen('m')], [...before, turnEnd('aborted')]].map(events => whereIs(events, 'm')), ['queued', 'taken', 'read', undefined]);
  assert.equal(isLost([...before, turnEnd('interrupted')], 'm'), true, 'the Host was killed then');
  assert.equal(isLost([...before, turnEnd('aborted'), { ...turnStart, data: { turn: 2 } }], 'm'), true, 'a later turn does not have it');
  assert.equal(isLost([turnStart, queued('next-step', 0, ['m']), taken('next-step', 0, 1)], 'm'), false, 'taken between two steps');
  assert.equal(isLost([turnStart, queued('next-step', 0, ['m']), cleared('next-step', 0, 1)], 'm'), true, 'emptied during a turn');
});

test('a prompt counts as started again only if this process has read it, or an open turn has just taken it', () => {
  const read = time => ({ ...seen('m'), time }), before = [queued('next-turn', 0, ['m']), turnStart, taken('next-turn', 0, 1)], now = performance.timeOrigin + 1;
  const again = (events, early = true) => {
    const agent = { id: 's', session: { snapshotEvents: () => events } }, ctx = { agents: { list: () => early ? [agent] : [], get: () => agent }, on: () => () => {}, logger: {} };
    return createLeftovers(ctx).startedAgain({ startedAt: 0, messageId: 'm', executorSessionId: 's' });
  };
  assert.equal(again([...before, read(now)]), true); assert.equal(again(before), true, 'just taken');
  assert.equal(again([...before, read(1), turnEnd('interrupted')]), false, 'read before the Host stopped');
  assert.equal(again([...before, turnEnd('aborted')]), false, 'the turn ended without it');
  assert.equal(again(before.slice(0, 1)), false, 'it only waits'); assert.equal(again([...before, read(now)], false), false, 'opened after the plugin');
});

test('a lost report is sent again, once', async t => {
  const f = await reported(t), logs = { manager: [] }, next = await restart(f, logs);
  assert.deepEqual(next.sent.map(one => one.to), ['manager']); assert.match(textOf(next.sent[0]), /Extended schedule report[^]*\nThis report is sent again[^]*\n\n> /);
  const run = last(next, f.id); assert.equal(run.reportState, 'delivered'); assert.notEqual(run.reportMessageId, f.messageId); assert.equal(run.reportMessageId, next.sent[0].message.id);
  await next.engine.announce(); assert.equal(next.sent.length, 1); assert.equal(next.starts.length, 0, 'the run itself is not repeated');
  // The session has read it now.
  const third = await restart({ ...f, host: next }, { manager: [seen(run.reportMessageId)] }); assert.equal(third.sent.length, 0);
});

for (const [name, logs] of [['it was read', id => ({ manager: [seen(id)] })], ['it waits in the queue', id => ({ manager: [queued('next-turn', 0, [id])] })], ['a turn has just taken it', id => ({ manager: [queued('next-turn', 0, [id]), turnStart, taken('next-turn', 0, 1)] })], ['the log cannot be read', () => ({})]]) test(`a report is not sent again: ${name}`, async t => {
  const f = await reported(t), next = await restart(f, logs(f.messageId));
  assert.deepEqual(next.read, ['manager']); assert.equal(next.sent.length, 0); assert.equal(last(next, f.id).reportMessageId, f.messageId);
});

test('a report is not sent again once a later run has finished, the job was changed or deleted, or it is long ago', async t => {
  const later = await reported(t); await later.host.begin(later.id); await later.host.finish(later.id); await later.host.until(() => last(later.host, later.id).reportState === 'delivered');
  const next = await restart(later, { manager: [seen(last(later.host, later.id).reportMessageId)] }); assert.equal(next.sent.length, 0);
  const changed = await reported(t); await changed.host.change('edit', changed.id, { patch: { title: 'Other' } });
  assert.equal((await restart(changed, { manager: [] })).sent.length, 0);
  const gone = await reported(t); await gone.host.change('edit', gone.id, { patch: { active: false } }); await gone.host.change('delete', gone.id);
  assert.equal((await restart(gone, { manager: [] })).sent.length, 0);
  const old = await reported(t); const late = await restart(old, { manager: [] }, { time: old.host.now() + LOOK_BACK_MS }); assert.equal(late.sent.length, 0); assert.deepEqual(late.read, []);
});

test('a later run that was cut off does not hide a lost report; both are told', async t => {
  const f = await reported(t); await f.host.begin(f.id);
  const next = await restart(f, { manager: [], owner: [] });
  assert.deepEqual(next.sent.map(one => /report/.test(textOf(one).split('\n')[0]) ? 'report' : 'notice').sort(), ['notice', 'report']);
});

test('a change while the logs are read stops the repeat', async t => {
  const f = await reported(t); let next, edit; const logs = { get manager() { edit ??= next.change('edit', f.id, { patch: { active: false } }); return []; } };
  await f.host.close(); next = await f.start({ time: f.host.now() + 1000, sessionLogs: logs });
  await next.engine.announce(); await edit; assert.equal(next.sent.length, 0);
});

test('a lost notice about a cut run is sent again, wherever it had gone', async t => {
  for (const missing of [[], ['manager']]) {
    const start = await disk(t), host = await start(), id = await host.create(), run = await host.begin(id), to = missing.length ? 'owner' : 'manager'; await host.close();
    const second = await start({ time: host.now() + 1000, missing }); await second.engine.announce(); assert.deepEqual(second.sent.map(one => one.to), [to]);
    const messageId = second.runs.get(run.id).reportMessageId;
    // In one of the two logs it is enough.
    const same = await restart({ start, host: second }, { manager: [], owner: [], [to]: [seen(messageId)] }, { missing }); assert.equal(same.sent.length, 0);
    const again = await restart({ start, host: same }, { manager: [], owner: [] }, { missing }); assert.deepEqual(again.sent.map(one => one.to), [to]);
    assert.match(textOf(again.sent[0]), /stopped during a run/); assert.notEqual(again.runs.get(run.id).reportMessageId, messageId);
    // Somebody deals with the job.
    await again.change('edit', id, { patch: { active: false } }); const edited = await restart({ start, host: again }, { manager: [], owner: [] }, { missing });
    assert.equal(edited.sent.length, 0); assert.equal(edited.runs.get(run.id).reportState, 'delivered', 'the history stays as it is');
  }
});

test('a right that ends just before a notice is sent: only the job\'s own session hears it, and it starts no turn', async t => {
  for (const repeated of [false, true]) {
    const start = await disk(t), { on, readers } = switchable(), host = await start(), id = await host.create({ report: { sessionId: 'manager', wake: true } }), run = await host.begin(id); await host.close(); let from = host, lost;
    if (repeated) { from = await start({ time: host.now() + 1000 }); await from.engine.announce(); assert.deepEqual(from.sent.map(one => [one.to, one.wake]), [['manager', true]]); lost = from.runs.get(run.id).reportMessageId; }
    let asked = 0; on.assert = () => ++asked === 1;
    const next = await restart({ start, host: from }, { manager: [], owner: [] }, { readers });
    assert.deepEqual(next.sent.map(one => [one.to, one.wake]), [['owner', false]]); const { reportState, reportMessageId } = next.runs.get(run.id);
    assert.equal(reportState, 'delivered'); assert.equal(reportMessageId, next.sent[0].message.id); assert.notEqual(reportMessageId, lost);
  }
});

test('a lost ping or correction is not sent again; the history says "unknown"', async t => {
  const f = await reported(t), run = last(f.host, f.id), item = (key, messageId, status = 'delivered') => ({ key, type: 'ping', targetSessionId: 'owner', at: 1, status, messageId });
  await f.host.runs.put(run.id, { ...run, actions: [item('a', 'gone'), item('b', 'read'), item('c', 'waits'), item('d', 'refused', 'rejected')] });
  const next = await restart(f, { manager: [seen(f.messageId)], owner: [seen('read'), queued('next-step', 0, ['waits'])] });
  assert.equal(next.sent.length, 0); const actions = next.runs.get(run.id).actions;
  assert.deepEqual(actions.map(one => one.status), ['unknown', 'delivered', 'delivered', 'rejected']); assert.equal(actions[0].note, LOST_NOTE); assert.equal(actions[1].note, undefined);
});

/** Starts of a job in a session that is gone. */
async function failing(t, more, gone = []) {
  const missing = [], start = await disk(t), host = await start({ missing }), id = await host.create({ actions: ['report'], ...more });
  await host.jobs.put(id, { ...host.jobs.get(id), executor: { kind: 'existing', sessionId: 'nowhere' } }); missing.push('nowhere', ...gone);
  const fail = async (now = host) => { const before = [...now.runs.entries()].length; now.setTime(now.jobs.get(id).nextAt); await now.due(); await now.until(() => now.runs.size > before && last(now, id).finishedAt !== undefined && !now.jobs.get(id).activeRunId); };
  /** Exactly these sessions have been told, and nobody else is. */
  const told = async (to, now = host) => { await now.until(() => now.sent.length >= to.length); await new Promise(resolve => setTimeout(resolve, 30)); assert.deepEqual(now.sent.map(one => one.to), to); };
  return { start, host, id, missing, fail, told };
}

test('three failed starts in a row: an issue and one notice, the job stays on; a start that works clears it', async t => {
  const { host, id, missing, fail, told } = await failing(t, { report: {} }), job = () => host.jobs.get(id);
  await fail(); await fail(); assert.equal(job().lastIssue, undefined); await told([]);
  await fail(); assert.equal(job().lastIssue, FAILING); assert.equal(job().active, true); assert.equal(last(host, id).reason, START_FAILED);
  await told(['owner']); assert.equal(textOf(host.sent[0]), failingText(job())); assert.ok(!textOf(host.sent[0]).includes('nowhere'), 'it names no session');
  await fail(); await fail(); await told(['owner']); assert.equal(job().lastIssue, FAILING);
  missing.length = 0; await host.begin(id); await host.finish(id); assert.equal(job().lastIssue, undefined);
  missing.push('nowhere'); await fail(); await fail(); await told(['owner']);
  // A new row counts anew.
  await fail(); await told(['owner', 'owner']);
});

test('failed starts of a job with a report session: each is reported there, so no extra notice', async t => {
  const { host, id, fail, told } = await failing(t); await fail(); await fail(); await fail();
  await told(['manager', 'manager', 'manager']); assert.equal(host.jobs.get(id).lastIssue, FAILING);
});

test('failed starts, and the report session is gone too: the job\'s own session is told', async t => {
  const { host, id, fail, told } = await failing(t, {}, ['manager']); await fail(); await fail(); await fail();
  await told(['owner']); await host.until(() => last(host, id).reportState === 'delivered'); assert.equal(host.jobs.get(id).lastIssue, FAILING);
});

test('a notice about failed starts starts no turn if the rights are gone', async t => {
  for (const gone of [false, true]) {
    const { on, readers } = switchable(), start = await disk(t), missing = [], host = await start({ missing, readers }), id = await host.create({ actions: ['report'], report: { wake: true } });
    await host.jobs.put(id, { ...host.jobs.get(id), executor: { kind: 'existing', sessionId: 'nowhere' } }); missing.push('nowhere');
    for (let i = 0; i < 3; i++) { if (i === 2 && gone) on.verify = () => host.jobs.get(id).lastIssue === FAILING; const before = host.runs.size; host.setTime(host.jobs.get(id).nextAt); await host.due(); await host.until(() => host.runs.size > before && !host.jobs.get(id).activeRunId); }
    await host.until(() => host.sent.length === 1); assert.deepEqual([host.sent[0].to, host.sent[0].wake], ['owner', !gone]); assert.equal(textOf(host.sent[0]), failingText(host.jobs.get(id)));
  }
});

test('a run that fails after its start, and an edit, are no failed starts in a row', async t => {
  const { host, id, missing, fail, told } = await failing(t, { report: {} }); await fail(); await fail();
  missing.length = 0; await host.begin(id); host.starts.at(-1).fail(new Error('broken')); await host.until(() => !host.jobs.get(id).activeRunId);
  assert.equal(last(host, id).status, 'failed'); assert.equal(last(host, id).reason, 'failed'); missing.push('nowhere');
  await fail(); await fail(); assert.equal(host.jobs.get(id).lastIssue, undefined);
  await host.change('edit', id, { patch: { title: 'Other' } }); await fail(); assert.equal(host.jobs.get(id).lastIssue, undefined); await told([]);
});

test('starts that a person cancelled are no failed starts', async t => {
  const start = await disk(t), host = await start({ stuck: 'refused' }), id = await host.create({ report: {} }), job = () => host.jobs.get(id);
  const cancel = async () => { const before = host.starts.length; host.setTime(job().nextAt); await host.due(); await host.until(() => host.starts.length > before); await host.change('cancel', id); await host.until(() => !job().activeRunId); };
  for (let i = 0; i < 3; i++) { await cancel(); assert.equal(last(host, id).status, 'cancelled'); assert.equal(last(host, id).reason, START_CANCELLED); }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(job().lastIssue, undefined); assert.equal(job().active, true); assert.equal(host.sent.length, 0);
});

test('a cancelled start neither ends a row of failed ones nor clears the issue', async t => {
  const f = await failing(t, { report: {} }), { id } = f; await f.fail(); await f.fail(); await f.host.close();
  const missing = ['nowhere'], next = await f.start({ time: f.host.now() + 1000, missing, stuck: 'refused' }), job = () => next.jobs.get(id);
  const cancel = async () => { missing.length = 0; const before = next.starts.length; next.setTime(job().nextAt); await next.due(); await next.until(() => next.starts.length > before); await next.change('cancel', id); await next.until(() => !job().activeRunId); missing.push('nowhere'); };
  await cancel(); assert.equal(job().lastIssue, undefined);
  await f.fail(next); assert.equal(job().lastIssue, FAILING); await f.told(['owner'], next);
  await cancel(); assert.equal(job().lastIssue, FAILING); await f.told(['owner'], next);
});

test('a lost notice about failed starts is sent again, but not after the next failed start', async t => {
  const f = await failing(t, { report: {} }); await f.fail(); await f.fail(); await f.fail(); await f.told(['owner']); await f.host.until(() => last(f.host, f.id).reportState === 'delivered');
  const next = await restart(f, { owner: [] }, { missing: f.missing }); assert.deepEqual(next.sent.map(one => one.to), ['owner']); assert.match(textOf(next.sent[0]), /Its history says why/);
  await f.fail(next); await f.told(['owner'], next); const third = await restart({ start: f.start, host: next }, { owner: [] }, { missing: f.missing }); assert.equal(third.sent.length, 0);
});

test('a refused change says that nothing was written, an uncertain one does not', async t => {
  const start = await disk(t), missing = [], host = await start({ missing }), id = await host.create({ active: false });
  missing.push('manager'); const before = JSON.stringify([...host.jobs.entries()]), receipts = host.operations.size;
  await assert.rejects(host.change('edit', id, { patch: { active: true } }), error => error.refused === true && /archived/.test(error.message));
  assert.equal(JSON.stringify([...host.jobs.entries()]), before); assert.equal(host.operations.size, receipts);
  await assert.rejects(host.invoke('view', { id: 'nothing' }), error => error.refused === undefined);
  missing.length = 0; host.operations.put = async () => { throw new Error('disk full'); };
  await assert.rejects(host.change('edit', id, { patch: { title: 'x' } }), error => /storage-uncertain/.test(error.message) && error.refused === undefined);
});

test('paused during a run: the run ends, the job stays paused and starts nothing', async t => {
  const start = await disk(t), host = await start(), id = await host.create(); await host.begin(id);
  await host.change('edit', id, { patch: { active: false } }); await host.finish(id);
  assert.equal(last(host, id).status, 'completed'); assert.equal(host.jobs.get(id).active, false); assert.equal(host.jobs.get(id).activeRunId, undefined); assert.equal(host.sent.length, 0);
  host.setTime(host.now() + 10 * MINUTE); await host.due(); assert.equal(host.starts.length, 1);
});

test('before a report, the leftovers of cut runs leave the queue of that session; if they cannot, nothing is sent', async t => {
  const start = await disk(t), order = []; let broken = false;
  const host = await start({ leftovers: { startedAgain: () => false, clear: agent => { order.push([agent.id, host.sent.length]); if (broken) throw new Error('disk full'); } } });
  const id = await host.create(), run = async state => { await host.begin(id); await host.finish(id); await host.until(() => last(host, id).reportState === state); };
  await run('delivered'); assert.deepEqual(order, [['manager', 0]]); assert.equal(host.sent.length, 1);
  broken = true; await run('unknown'); assert.equal(order.length, 2); assert.equal(host.sent.length, 1);
});

/** Stand-in for the check of the setters' rights: it refuses with `says.key`, and does not answer while `says.starting`. */
function checking() {
  const says = { key: undefined, starting: false, asked: [] };
  says.readers = { waits: () => false, starting: () => says.starting, of(job, attribution, options) {
    says.asked.push({ job: job.id, attribution, options }); let refused;
    const assert = () => { refused ??= says.key; if (refused) throw new Refused(refused); };
    return { get refused() { return refused; }, basis: 'checked', refuse(key) { refused ??= key; }, assert, async verify() { assert(); } };
  } };
  return says;
}

test('a lost report is checked anew before it is sent again', async t => {
  const f = await reported(t), logs = { manager: [] }, says = checking(); says.key = 'setter-gone';
  const next = await restart(f, logs, { readers: says.readers });
  assert.deepEqual(next.sent.map(one => one.to), ['owner'], 'only the notice in the job\'s own session'); assert.match(textOf(next.sent[0]), /did not deliver the report/);
  const run = last(next, f.id); assert.equal(run.reportState, 'suppressed'); assert.equal(refusalOf(run.reason), 'setter-gone'); assert.equal(next.jobs.get(f.id).active, false);
  assert.equal(says.asked.length, 1); assert.deepEqual(says.asked[0].attribution, next.setters.attribution(next.jobs.get(f.id)));
  // Later the rights are there again. The refusal was final for this run.
  says.key = undefined; const third = await restart({ ...f, host: next }, logs, { readers: says.readers }); assert.equal(third.sent.length, 0);
});

test('a lost report waits until the Host can check, and a change meanwhile stops it', async t => {
  for (const changed of [false, true]) {
    const f = await reported(t), says = checking(); says.starting = true; await f.host.close();
    const next = await f.start({ time: f.host.now() + 1000, sessionLogs: { manager: [] }, readers: says.readers }), announced = next.engine.announce();
    await new Promise(resolve => setTimeout(resolve, 100)); assert.deepEqual([next.sent.length, says.asked.length], [0, 0]);
    if (changed) await next.change('edit', f.id, { patch: { title: 'New' } });
    says.starting = false; await announced; assert.deepEqual(next.sent.map(one => one.to), changed ? [] : ['manager']);
  }
});

test('a refused run is no failed start, and a failed start after it ends the refusal', async t => {
  const start = await disk(t), says = checking(), missing = [], host = await start({ missing, readers: says.readers }), id = await host.create({ actions: ['report'], report: {} }), job = () => host.jobs.get(id);
  const run = async () => { const before = host.runs.size; host.setTime(job().nextAt); await host.due(); await host.until(() => host.runs.size > before && last(host, id).finishedAt !== undefined && !job().activeRunId); };
  says.key = 'no-right';
  for (let i = 0; i < 4; i++) { await run(); assert.equal(refusalOf(job().lastIssue), 'no-right'); assert.equal(refusalOf(last(host, id).reason), 'no-right'); assert.equal(job().active, true); }
  await host.until(() => host.sent.length === 1); assert.match(textOf(host.sent[0]), /may not read a session/);
  says.key = undefined; missing.push('owner');
  await run(); assert.equal(job().lastIssue, undefined); await run(); assert.equal(job().lastIssue, undefined);
  await run(); assert.equal(job().lastIssue, FAILING); assert.equal(job().active, true);
});

/** Two jobs that run in one session: the second waits for the first, and no due job is lost. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { uiCatalog } from '../ui-catalog.js';
import { diskHost } from './disk-host.mjs';

const MINUTE = 60_000, SKIPPED = /Earlier due times were skipped; this run is for the latest one\./;
async function disk(t) {
  const root = await mkdtemp(join(tmpdir(), 'extended-waiting-')), hosts = [];
  t.after(async () => { for (const host of hosts) await host.close(); await rm(root, { recursive: true, force: true }); });
  return async options => { const host = await diskHost(root, options); hosts.push(host); return host; };
}
const jobIdOf = (host, start) => host.runs.get(start.id).jobId;
const runsOf = (host, id) => [...host.runs.entries()].map(([, run]) => run).filter(run => run.jobId === id);
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
/** The run of `first` goes on in the session while `second` is due there. */
async function busy(t, second = {}, options) {
  const start = await disk(t), host = await start(options), first = await host.create({ title: 'First' });
  await host.begin(first);
  const id = await host.create({ title: 'Second', ...second });
  host.setTime(host.jobs.get(id).nextAt); await host.due(); await settle();
  assert.equal(host.starts.length, 1); assert.equal(runsOf(host, id).length, 0);
  return { start, host, first, id, dueAt: host.jobs.get(id).nextAt, end: () => host.finish(first) };
}
/** Pause the first job, so that only the second can start. */
const pauseFirst = ({ host, first }) => host.change('edit', first, { patch: { active: false } });

test('two jobs due at the same moment: one after the other, none fails', async t => {
  const start = await disk(t), host = await start(), ids = [await host.create(), await host.create()];
  host.setTime(host.jobs.get(ids[0]).nextAt); await host.due(); await host.until(() => host.starts.length === 1); await settle();
  const first = jobIdOf(host, host.starts[0]), second = ids.find(id => id !== first);
  assert.equal(host.starts.length, 1); assert.equal(runsOf(host, second).length, 0);
  await host.finish(first); await host.due(); await host.until(() => host.starts.length === 2);
  assert.equal(jobIdOf(host, host.starts[1]), second); await host.finish(second);
  for (const id of ids) assert.deepEqual(runsOf(host, id).map(run => [run.status, run.reason]), [['completed', 'completed']]);
});

test('a one-time job waits as long as it takes, then runs once', async t => {
  const f = await busy(t, { rrule: 'ONCE' }), { host, id } = f;
  await pauseFirst(f);
  for (const later of [MINUTE, 3_600_000, 90_000_000]) { host.setTime(f.dueAt + later); await host.due(); }
  assert.equal(host.starts.length, 1); assert.equal(host.jobs.get(id).active, true); assert.equal(host.jobs.get(id).nextAt, f.dueAt);
  await f.end(); await host.due(); await host.until(() => host.starts.length === 2); await host.finish(id);
  assert.equal(runsOf(host, id).length, 1); assert.equal(runsOf(host, id)[0].occurrenceAt, f.dueAt); assert.doesNotMatch(runsOf(host, id)[0].reason, SKIPPED);
  assert.equal(host.jobs.get(id).active, false); host.setTime(host.now() + 3_600_000); await host.due(); assert.equal(host.starts.length, 2);
});

test('due times that pass while a job waits: one run for the latest, and the history says so', async t => {
  const f = await busy(t), { host, id } = f;
  await pauseFirst(f); host.setTime(f.dueAt + 5 * MINUTE + 10_000); await host.due(); await f.end();
  await host.due(); await host.until(() => host.starts.length === 2);
  assert.match(runsOf(host, id)[0].reason, SKIPPED); await host.finish(id);
  const [run, ...more] = runsOf(host, id); assert.equal(more.length, 0);
  assert.equal(run.occurrenceAt, f.dueAt + 5 * MINUTE); assert.equal(host.jobs.get(id).nextAt, f.dueAt + 6 * MINUTE);
  assert.match(run.reason, /^completed \(/); assert.match(run.reason, SKIPPED);
  // The next one is on time again.
  await host.begin(id); await host.finish(id); assert.equal(runsOf(host, id).find(one => one.id !== run.id).reason, 'completed');
});

for (const cancel of ['cannot-cancel-safely', 'cancelled-owned']) test(`a run after skipped due times that is cut off (${cancel}) is still known as cut`, async t => {
  const f = await busy(t, {}, { cancel }), { host, id } = f;
  await pauseFirst(f); host.setTime(f.dueAt + 5 * MINUTE); await f.end(); await host.due(); await host.until(() => host.starts.length === 2);
  await host.close(); const next = await f.start({ time: host.now() + 1000 });
  assert.match(next.jobs.get(id).lastIssue, /^The previous run was interrupted/); assert.doesNotMatch(runsOf(next, id)[0].reason, SKIPPED);
});

test('the longest waiting job starts first, whatever the order in the store', async t => {
  const start = await disk(t), host = await start(), frequent = await host.create(), holder = await host.create({ active: false });
  await host.change('run', holder); await host.until(() => host.starts.length === 1);
  const once = await host.create({ rrule: 'ONCE' });
  // The edit gives the job that is first in the store a later due time.
  host.setTime(host.now() + 10_000); await host.change('edit', frequent, { patch: { title: 'Frequent' } });
  assert.ok(host.jobs.get(once).nextAt < host.jobs.get(frequent).nextAt); assert.equal([...host.jobs.entries()][0][0], frequent);
  host.setTime(host.jobs.get(frequent).nextAt + 1000); await host.finish(holder); await host.due(); await host.until(() => host.starts.length === 2);
  assert.equal(jobIdOf(host, host.starts[1]), once); await host.finish(once);
  await host.due(); await host.until(() => host.starts.length === 3); assert.equal(jobIdOf(host, host.starts[2]), frequent);
});

test('a waiting job sets no time for the clock, so it does not fire without end', async t => {
  const f = await busy(t, { rrule: 'ONCE' }), { host, first, id } = f, deadline = host.runs.get(host.jobs.get(first).activeRunId).deadlineAt;
  assert.equal(host.engine.source.nextAt(), deadline); assert.deepEqual(await host.due(), { progressed: false });
  host.setTime(deadline); await host.due(); assert.equal(host.engine.source.nextAt(), undefined);
  let woken = 0; host.onChanged(() => { woken++; });
  await pauseFirst(f); const before = woken; await f.end();
  assert.ok(woken > before, 'the end of the run wakes the clock'); assert.equal(host.engine.source.nextAt(), f.dueAt); assert.ok(host.jobs.get(id).active);
});

test('paused while it waits: it does not start', async t => {
  const f = await busy(t, { rrule: 'ONCE' }), { host, id } = f;
  await pauseFirst(f); await host.change('edit', id, { patch: { active: false } }); await f.end(); await host.due(); await settle();
  assert.equal(host.starts.length, 1); assert.equal(runsOf(host, id).length, 0); assert.equal(host.jobs.get(id).active, false);
});

test('deleted while it waits: it does not start', async t => {
  const f = await busy(t), { host, id } = f;
  await pauseFirst(f); await host.change('edit', id, { patch: { active: false } }); await host.change('delete', id); await f.end(); await host.due(); await settle();
  assert.equal(host.starts.length, 1); assert.equal(runsOf(host, id).length, 0); assert.equal(host.jobs.get(id).deleted, true);
});

test('its session is archived or gone while it waits: the start is refused and the history says why', async t => {
  const missing = [], f = await busy(t, {}, { missing }), { host, id } = f;
  await pauseFirst(f); await f.end(); missing.push('owner'); await host.due(); await host.until(() => runsOf(host, id)[0]?.finishedAt !== undefined);
  assert.equal(host.starts.length, 1); assert.equal(runsOf(host, id)[0].status, 'failed'); assert.match(runsOf(host, id)[0].output, /archived/); assert.equal(host.jobs.get(id).active, true);
});

test('its workspace is gone while it waits: it is switched off with an issue', async t => {
  const f = await busy(t), { host, id } = f;
  await pauseFirst(f); await f.end(); host.workspace.gone = true; await host.due(); await settle();
  assert.equal(host.starts.length, 1); assert.equal(host.jobs.get(id).active, false); assert.match(host.jobs.get(id).lastIssue, /workspace-registration-changed/);
});

for (const cancel of ['cannot-cancel-safely', 'cancelled-owned']) for (const rrule of ['ONCE', 'EVERY MINUTE']) test(`restart while a job waits (${rrule}, ${cancel}): it starts afterwards, once`, async t => {
  const f = await busy(t, { rrule }, { cancel }), { host, first, id } = f;
  await host.close(); const next = await f.start({ time: f.dueAt + 10 * MINUTE });
  // The first job's run was cut off, so its passed due time is not made up for.
  assert.ok(next.jobs.get(first).nextAt > next.now()); assert.equal(next.jobs.get(id).nextAt, f.dueAt); assert.equal(next.jobs.get(id).active, true);
  await next.due(); await next.until(() => next.starts.length === 1); assert.equal(jobIdOf(next, next.starts[0]), id); await next.finish(id);
  assert.equal(runsOf(next, id).length, 1); assert.equal(runsOf(next, id)[0].status, 'completed');
});

for (const cancel of ['cannot-cancel-safely', 'cancelled-owned']) test(`restart while a one-time job waits whose earlier run was cut off (${cancel}) and never announced: it still starts`, async t => {
  const start = await disk(t), host = await start({ cancel }), id = await host.create({ rrule: 'ONCE' });
  await host.change('run', id); await host.until(() => host.starts.length === 1); await host.close();
  // Nobody can be told, so the cut run stays unannounced.
  const second = await start({ time: host.now() + 1000, cancel }), first = await second.create(); assert.equal(second.jobs.get(id).active, true);
  second.setTime(second.jobs.get(id).nextAt); await second.change('run', first); await second.until(() => second.starts.length === 1);
  await second.due(); await settle(); assert.equal(second.starts.length, 1); await second.close();
  const third = await start({ time: second.now() + 10 * MINUTE }); assert.equal(third.jobs.get(id).active, true);
  await third.due(); await third.until(() => third.starts.length === 1); assert.equal(jobIdOf(third, third.starts[0]), id);
});

test('"run now" in a busy session is refused at once, stores nothing, and works afterwards', async t => {
  const start = await disk(t), host = await start(), first = await host.create(), id = await host.create({ active: false });
  await host.change('run', first); await host.until(() => host.starts.length === 1);
  const before = JSON.stringify(host.jobs.get(id)), receipts = host.operations.size;
  await assert.rejects(host.change('run', id), error => error.code === 'session-busy-with-another-task');
  assert.equal(runsOf(host, id).length, 0); assert.equal(JSON.stringify(host.jobs.get(id)), before); assert.equal(host.operations.size, receipts);
  await assert.rejects(host.change('run', first), /job-already-running/);
  await host.finish(first); await host.change('run', id); await host.until(() => host.starts.length === 2); await host.finish(id);
  assert.equal(runsOf(host, id)[0].status, 'completed');
});

test('another session, or a session of its own, waits for nobody', async t => {
  const start = await disk(t), host = await start(), first = await host.create(); await host.begin(first);
  const own = { provider: 'p', model: 'm' };
  for (const executor of [{ kind: 'existing', sessionId: 'manager' }, { kind: 'new', ...own }, { kind: 'new_once', ...own }, { kind: 'subagent', parentSessionId: 'owner', ...own }]) {
    const before = host.starts.length, id = await host.create({ executor, rrule: 'ONCE', report: {}, limits: { maxOutputTokens: 1024 } });
    host.setTime(host.jobs.get(id).nextAt); await host.due(); await host.until(() => host.starts.length > before); assert.equal(jobIdOf(host, host.starts.at(-1)), id);
  }
});

test('the own session of a "new_once" job is busy too, for both sides', async t => {
  const start = await disk(t), host = await start(), limits = { maxOutputTokens: 1024 };
  const own = await host.create({ active: false, executor: { kind: 'new_once', provider: 'p', model: 'm' }, limits });
  const other = await host.create({ active: false, executor: { kind: 'existing', sessionId: 'own' }, report: {} });
  const refused = /session-busy-with-another-task/;
  // In the first run only the run knows the session, later the job does too.
  for (const known of [undefined, 'own']) {
    assert.equal(host.jobs.get(own).reusedSessionId, known);
    await host.change('run', own); await host.until(() => host.runs.get(host.jobs.get(own).activeRunId)?.status === 'running');
    await assert.rejects(host.change('run', other), refused); await host.finish(own); host.setTime(host.now() + MINUTE);
  }
  await host.change('run', other); await host.until(() => host.starts.length === 3);
  await assert.rejects(host.change('run', own), refused); await host.finish(other); await host.change('run', own); await host.until(() => host.starts.length === 4);
});

test('page, tools and catalog say that a job waits, without naming the other one or a hidden session', async t => {
  const f = await busy(t), { host, first, id } = f, one = async (more = {}) => (await host.engine.invoke('view', { id }, { kind: 'human', ownerSessionId: 'owner', signal: new AbortController().signal, ...more })).job;
  const text = (await one()).waiting; assert.match(text, /^Due\. It starts as soon as/); assert.equal((await one({ kind: 'agent' })).waiting, text);
  assert.ok(![first, 'First', 'owner'].some(name => text.includes(name)));
  const rights = sees => ({ sees, reads: () => true, renew() {}, job: value => structuredClone(value) });
  let hidden = false; assert.equal((await one({ rights: rights(() => !hidden) })).waiting, text);
  const other = await host.create({ rrule: 'ONCE', executor: { kind: 'existing', sessionId: 'manager' } });
  const items = rightsOf => uiCatalog({ jobs: host.jobs, runs: host.runs, authority: { workspace() {} }, waits: host.engine.waits, ...(rightsOf ? { rights: rightsOf } : {}) }, new AbortController().signal).items;
  assert.deepEqual(items().filter(item => item.waiting).map(item => item.id), [id]);
  assert.equal(items().find(item => item.id === other).waiting, undefined);
  await f.end(); assert.equal((await one()).waiting, undefined); assert.equal(items().some(item => item.waiting), false);
  // A person who sees the job but not the session it runs in does not learn that the session is busy.
  const blocked = await host.create({ rrule: 'ONCE', executor: { kind: 'existing', sessionId: 'manager' } }), holder = await host.create({ executor: { kind: 'existing', sessionId: 'manager' } });
  await host.change('run', holder); host.setTime(host.jobs.get(blocked).nextAt);
  assert.ok(host.engine.waits(host.jobs.get(blocked))); hidden = true;
  const seesOwner = rights(sessionId => sessionId === 'owner'), view = await host.engine.invoke('view', { id: blocked }, { kind: 'human', ownerSessionId: 'owner', signal: new AbortController().signal, rights: seesOwner });
  assert.equal(view.job.waiting, undefined); assert.equal(items(seesOwner).find(item => item.id === blocked).waiting, undefined);
});

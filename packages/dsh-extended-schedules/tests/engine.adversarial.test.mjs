import { readers as onePerson, switchable } from './one-person.mjs'
import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createEngine } from '../engine.js';
import { schemas, normalizeSpec } from '../schema.js';

const require = createRequire(dshInstallAnchor());
const schema = schemas(require('zod').z);
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
class Table {
  rows = new Map(); writes = 0;
  constructor(valueSchema) { this.valueSchema = valueSchema; }
  get size() { return this.rows.size; }
  get(key) { return this.rows.get(key); }
  entries() { return [...this.rows.entries()][Symbol.iterator](); }
  async put(key, value) { const row = freeze(structuredClone(this.valueSchema.parse(value))); this.writes++; await this.beforePut?.(key, row, this.writes); this.rows.set(key, row); }
  async delete(key) { return this.rows.delete(key); }
}
const spec = extra => normalizeSpec({ title: 'Adversarial', instruction: 'Summarize', rrule: 'FREQ=MINUTELY', executor: { kind: 'existing', sessionId: 'owner' }, ...extra });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.ok(predicate(), 'bounded async settlement'); }
function fixture(t, tables = {}, readers = onePerson) {
  let time = 120000, serial = 0;
  const jobs = tables.jobs ?? new Table(schema.job), runs = tables.runs ?? new Table(schema.run), operations = tables.operations ?? new Table(schema.operation);
  const events = new EventEmitter(), starts = [], cancellations = [], reports = [], opened = [];
  const actor = { kind: 'human', ownerSessionId: 'owner', workspaceId: 'workspace', workspaceCreatedAt: 'incarnation-1', signal: new AbortController().signal };
  const authority = { actor: async input => ({ ...actor, ...input }), workspace() {}, visible() {}, scope: async () => ({ descendant: false }) };
  const executors = {
    async preflight() {}, async collectContext() { return { text: 'UNTRUSTED', cursorBySession: { owner: 7 } }; },
    async start(job, run, context, signal) {
      starts.push({ job, run, context, signal });
      const completion = new Promise(resolve => events.once(run.id, resolve));
      return { sessionId: 'owner', messageId: `message-${run.id}`, completion, async cancel() { cancellations.push(run.id); return { disposition: 'cannot-cancel-safely' }; } };
    }, async close() {},
  };
  const deps = { readers, jobs, runs, operations, schema, authority, now: () => time, mint: prefix => `${prefix}-${++serial}`,
    models: async (owner, provider) => ({ providers: [{ id: provider ?? owner, name: 'Authorized' }] }),
    timing: { prepare: rrule => ({ rrule, nextAt: time + 60000 }), advance: () => ({ occurrenceAt: time, nextAt: time + 60000 }) },
    createUserMessage: input => ({ ...input, id: `report-${++serial}` }),
  };
  const ctx = { logger: { warn() {} }, sessionController: { async resolveAgent(id) { opened.push(id); return { agent: { session: {}, inject: message => reports.push(message), followup: message => reports.push(message) } }; } }, sessions: { async flush() { return true; } } };
  const engine = createEngine(ctx, deps); engine.configure({ executors, clockRegistration: { changed() {} } });
  t.after(async () => { await engine.close(); for (const start of starts) events.emit(start.run.id, { reason: { kind: 'aborted' }, output: '' }); await tick(); });
  const invoke = (method, args, input = actor) => engine.invoke(method, args, input);
  const create = async extra => invoke('create', { operationId: `create-${++serial}`, spec: spec(extra) });
  const run = id => invoke('run', { id, expectedRevision: jobs.get(id).revision, operationId: `run-${++serial}` });
  return { engine, deps, jobs, runs, operations, authority, executors, starts, cancellations, reports, opened, actor, invoke, create, run,
    setTime: value => { time = value; }, complete: (id, reason = { kind: 'completed' }) => events.emit(id, { reason, output: 'result' }),
    due: (now = time) => engine.source.runDue({ now, signal: new AbortController().signal }) };
}

test('schema: null cap inherits only existing roots; every owned kind requires finite cap', () => {
  assert.equal(schema.spec.parse(spec()).limits.maxOutputTokens, null);
  for (const executor of [{ kind: 'new', provider: 'p', model: 'm', agentPreset: 'extended-schedule-worker' }, { kind: 'new_once', provider: 'p', model: 'm', agentPreset: 'extended-schedule-worker' }, { kind: 'subagent', parentSessionId: 'owner', provider: 'p', model: 'm' }]) {
    const value = spec({ executor }); assert.equal(schema.spec.parse(value).limits.maxOutputTokens, 1024);
    assert.equal(schema.spec.safeParse({ ...value, limits: { ...value.limits, maxOutputTokens: null } }).success, false);
    const persisted = { ...value, limits: { ...value.limits, maxOutputTokens: null }, id: 'j', workspaceId: 'workspace', workspaceCreatedAt: 'incarnation-1', ownerSessionId: 'owner', revision: 1, createdAt: 0, updatedAt: 0, nextAt: null, cursorBySession: {} };
    assert.equal(schema.job.safeParse(persisted).success, false, 'durable rows must enforce the same owned cap');
  }
});

test('identical concurrent receipts admit once; changed payload or operation is rejected', async t => {
  const f = fixture(t), args = { operationId: 'same', spec: spec() };
  const pair = await Promise.all([f.invoke('create', args), f.invoke('create', args)]);
  assert.equal(f.jobs.size, 1); assert.equal(f.operations.size, 1); assert.equal(pair.filter(r => r.duplicate).length, 1);
  assert.equal(pair[0].id, pair[1].id);
  await assert.rejects(f.invoke('create', { ...args, spec: spec({ title: 'Changed' }) }), /operation-id-reused/);
  await assert.rejects(f.invoke('run', { operationId: 'same', id: pair[0].id, expectedRevision: 1 }), /operation-id-reused/);
});

test('CAS is rechecked after concurrent asynchronous validation and duplicate old receipt remains readable', async t => {
  const f = fixture(t), created = await f.create();
  const edits = ['First', 'Second'].map((title, i) => ({ id: created.id, expectedRevision: 1, operationId: `edit-${i}`, patch: { title } }));
  const result = await Promise.allSettled(edits.map(args => f.invoke('edit', args)));
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(result.find(r => r.status === 'rejected').reason.message, /revision-conflict/);
  const winner = result.findIndex(r => r.status === 'fulfilled');
  assert.equal((await f.invoke('edit', edits[winner])).duplicate, true); assert.equal(f.jobs.get(created.id).revision, 2);
});

test('unknown post-reservation receipt reads without repeating mutation', async t => {
  const f = fixture(t), created = await f.create(), args = { operationId: 'uncertain', id: created.id, expectedRevision: 1 };
  const workspace = f.authority.workspace; let checks = 0;
  f.authority.workspace = (...input) => { if (++checks === 2) throw new Error('membership lost'); return workspace(...input); };
  const first = await f.invoke('run', args); assert.equal(first.status, 'unknown');
  const writes = f.jobs.writes; f.authority.workspace = workspace;
  assert.equal((await f.invoke('run', args)).duplicate, true); assert.equal(f.jobs.writes, writes); assert.equal(f.starts.length, 0);
});

for (const phase of ['job-fence', 'run-row', 'completed-receipt']) test(`storage crash at ${phase}: restart preserves receipt and never replays admission`, async t => {
  const f = fixture(t), created = await f.create(), args = { operationId: 'crash-run', id: created.id, expectedRevision: 1 };
  if (phase === 'job-fence') f.jobs.beforePut = (_key, row) => { if (row.activeRunId) throw new Error('injected job write fault'); };
  if (phase === 'run-row') f.runs.beforePut = () => { throw new Error('injected run write fault'); };
  if (phase === 'completed-receipt') f.operations.beforePut = (_key, row) => { if (row.kind === 'run' && row.status === 'completed') throw new Error('injected receipt write fault'); };
  await assert.rejects(f.invoke('run', args), /storage-uncertain/);
  assert.equal(f.engine.source.nextAt(), undefined); await assert.rejects(f.create(), /storage-uncertain/);
  await f.engine.close(); delete f.jobs.beforePut; delete f.runs.beforePut; delete f.operations.beforePut;
  const restarted = fixture(t, f); await restarted.engine.initialize(); await restarted.due(999999);
  const receipt = await restarted.invoke('run', args); assert.equal(receipt.status, 'unknown'); assert.equal(receipt.duplicate, true);
  assert.equal(restarted.starts.length, 0); assert.equal(restarted.jobs.get(created.id).activeRunId, undefined);
});

test('source skips missed recurrence, singleflights concurrent admissions and enforces 60 second floor', async t => {
  const f = fixture(t), created = await f.create({ active: true }); f.setTime(900000);
  await Promise.all([f.due(), f.due()]); await until(() => f.starts.length === 1);
  const run = f.starts[0].run; assert.equal(run.occurrenceAt, 900000); assert.equal(f.jobs.get(created.id).nextAt, 960000);
  assert.equal(f.engine.source.nextAt(), run.deadlineAt);
  f.complete(run.id, 'completed'); await until(() => !f.jobs.get(created.id).activeRunId);
  f.setTime(959999); await f.due(); assert.equal(f.starts.length, 1);
  await assert.rejects(f.run(created.id), /minimum-interval/);
  f.setTime(960000); await f.due(); await until(() => f.starts.length === 2);
});

for (const reason of [{ kind: 'completed' }, { kind: 'error', error: 'native failure' }, { kind: 'aborted' }]) test(`native completion object ${reason.kind} normalizes status and cursor`, async t => {
  const f = fixture(t), created = await f.create(), admitted = await f.run(created.id); await until(() => f.starts.length === 1);
  f.complete(admitted.runId, reason); await until(() => !!f.runs.get(admitted.runId).finishedAt);
  assert.equal(f.runs.get(admitted.runId).status, reason.kind === 'completed' ? 'completed' : reason.kind === 'aborted' ? 'cancelled' : 'failed');
  assert.equal(f.jobs.get(created.id).cursorBySession.owner, reason.kind === 'completed' ? 7 : undefined);
  assert.notEqual(f.runs.get(admitted.runId).reason, '[object Object]');
});

test('deadline calls exact retained cancellation once and retains shared lease until actual completion', async t => {
  const f = fixture(t), created = await f.create(), admitted = await f.run(created.id); await until(() => f.starts.length === 1);
  f.setTime(f.runs.get(admitted.runId).deadlineAt); await f.due(); await f.due();
  assert.deepEqual(f.cancellations, [admitted.runId]); assert.equal(f.runs.get(admitted.runId).status, 'timed_out');
  assert.equal(f.jobs.get(created.id).activeRunId, admitted.runId); await assert.rejects(f.run(created.id), /already-running/);
  f.complete(admitted.runId); await until(() => !f.jobs.get(created.id).activeRunId);
  assert.equal(f.runs.get(admitted.runId).status, 'timed_out');
});

test('revision change during context read blocks executor start and suppresses reports', async t => {
  const f = fixture(t), created = await f.create({ report: { sessionId: 'report-target', wake: false } });
  let release, entered; const reading = new Promise(resolve => { entered = resolve; });
  f.executors.collectContext = async () => { entered(); return new Promise(resolve => { release = resolve; }); };
  const admitted = await f.run(created.id); await reading;
  await f.invoke('edit', { operationId: 'revise', id: created.id, expectedRevision: 1, patch: { instruction: 'New instruction' } });
  release({ text: 'UNTRUSTED', cursorBySession: {} }); await until(() => !!f.runs.get(admitted.runId).finishedAt);
  assert.equal(f.starts.length, 0); assert.equal(f.reports.length, 0);
});

test('unload during context read prevents admission; restart never replays unresolved runs', async t => {
  const f = fixture(t), created = await f.create({ active: true }); let release, entered;
  const reading = new Promise(resolve => { entered = resolve; });
  f.executors.collectContext = async () => { entered(); return new Promise(resolve => { release = resolve; }); };
  await f.run(created.id); await reading; await f.engine.close();
  const snapshot = {};
  for (const name of ['jobs', 'runs', 'operations']) { snapshot[name] = new Table(schema[name === 'jobs' ? 'job' : name === 'runs' ? 'run' : 'operation']); for (const [key, row] of f[name].entries()) await snapshot[name].put(key, row); }
  release({ text: 'UNTRUSTED', cursorBySession: {} }); await tick(); await tick(); assert.equal(f.starts.length, 0);
  const restarted = fixture(t, snapshot); await restarted.engine.initialize();
  // The job goes on, but only at its next due time.
  const { active, nextAt } = restarted.jobs.get(created.id); assert.equal(active, true); assert.ok(nextAt > 120000);
  await restarted.due(nextAt - 1); await tick(); assert.equal(restarted.starts.length, 0);
});

test('models uses authorized deps.models rather than executor adapter surface', async t => {
  const f = fixture(t); assert.deepEqual(await f.invoke('models', { provider: 'approved' }), { providers: [{ id: 'approved', name: 'Authorized' }] });
});

test('actual isolated JSON DomainTable persists receipt and restart fence without execution replay', async t => {
  const { pathToFileURL } = await import('node:url');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DomainFacility } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-storage-domain')).href);
  const { JsonStorageBackend } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-storage-json')).href);
  const root = await mkdtemp(join(tmpdir(), 'extended-engine-test-'));
  let backend, facility;
  const open = async () => {
    backend = new JsonStorageBackend(root);
    facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { warn() {}, error() {} } }, { backend: 'json' });
    const domain = await facility.open(schema.domain);
    return Object.fromEntries(['jobs', 'runs', 'operations'].map(name => [name, domain.table(name)]));
  };
  t.after(async () => { await facility?.closeAll(); await backend?.close(); await rm(root, { recursive: true, force: true }); });
  const tables = await open(), first = fixture(t, tables);
  const args = { operationId: 'persistent-create', spec: spec() }, created = await first.invoke('create', args);
  assert.equal(tables.jobs.get(created.id).title, 'Adversarial');
  const admitted = await first.run(created.id); await until(() => first.starts.length === 1);
  await first.engine.close(); await facility.closeAll(); await backend.close();
  const second = fixture(t, await open()); await second.engine.initialize();
  assert.equal((await second.invoke('create', args)).duplicate, true);
  assert.equal(second.runs.get(admitted.runId).status, 'unknown');
  assert.equal(second.jobs.get(created.id).activeRunId, undefined); await second.due(999999);
  assert.equal(second.starts.length, 0); await second.engine.close();
});

for (const mode of ['not-enabled', 'executor-is-target', 'scope-denied']) test(`report action gate suppresses ${mode} delivery`, async t => {
  const f = fixture(t), created = await f.create({ actions: mode === 'not-enabled' ? ['ping'] : ['report'], report: { sessionId: mode === 'executor-is-target' ? 'owner' : 'report-target', wake: true } });
  const admitted = await f.run(created.id); await until(() => f.starts.length === 1);
  if (mode === 'scope-denied') f.authority.scope = async () => { throw new Error('target archived'); };
  f.complete(admitted.runId, 'completed'); await until(() => !f.jobs.get(created.id).activeRunId); await tick();
  assert.equal(f.reports.length, 0);
});

test('human supersession fences scheduled run authority without cancelling shared session', async t => {
  const f = fixture(t), created = await f.create({ report: { sessionId: 'report-target', wake: true } });
  const admitted = await f.run(created.id); await until(() => f.starts.length === 1);
  assert.equal(typeof f.engine.supersede, 'function', 'worker host requires engine.supersede(runId)');
  await f.engine.supersede(admitted.runId);
  assert.throws(() => f.engine.checkRun(admitted.runId), /supersed|ownership|aborted/);
  assert.equal(f.cancellations.length, 0);
  f.complete(admitted.runId, 'completed'); await until(() => !!f.runs.get(admitted.runId).finishedAt); await tick();
  assert.equal(f.reports.length, 0); assert.deepEqual(f.jobs.get(created.id).cursorBySession, {});
});

test('a run that was refused although its turn ended well: what it read counts as unread, and nothing is reported', async t => {
  const { guard, readers } = switchable(), f = fixture(t, {}, readers), { id } = await f.create({ report: { sessionId: 'report-target', wake: true } });
  const { runId } = await f.run(id); await until(() => f.starts.length === 1); guard.refuse('no-right'); f.complete(runId); await until(() => f.reports.length === 1);
  assert.equal(f.runs.get(runId).status, 'failed'); assert.deepEqual(f.jobs.get(id).cursorBySession, {}); assert.deepEqual(f.opened, ['owner'], 'only the notice to its own session');
});
test('a right that ends with the run: the session of the report is not even opened', async t => {
  const { on, readers } = switchable(), f = fixture(t, {}, readers), { id } = await f.create({ report: { sessionId: 'report-target', wake: true } });
  const { runId } = await f.run(id); await until(() => f.starts.length === 1); on.verify = () => true; f.complete(runId); await until(() => f.reports.length === 1);
  assert.equal(f.runs.get(runId).reportState, 'suppressed'); assert.deepEqual(f.opened, ['owner']); assert.deepEqual(f.jobs.get(id).cursorBySession, {});
});

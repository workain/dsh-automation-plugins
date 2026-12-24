import { readers } from './one-person.mjs'
/** Who set a job: recorded beside the job, never lost silently, named only on the message of a run (dsh-automation-plugins#11). */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createEngine } from '../engine.js';
import { schemas, normalizeSpec } from '../schema.js';
import { MAX_SETTERS, openSetters } from '../setters.js';
import { jobsWithoutSetter } from '../list-jobs-without-setter.mjs';
import { dshInstallAnchor } from './dsh-install.mjs';

const require = createRequire(dshInstallAnchor());
const load = name => import(pathToFileURL(require.resolve(name)).href);
const [{ Context }, { Storage }, { DomainFacility }, { JsonStorageBackend }, { principalOf }, { z }] = await Promise.all([
  load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-storage'), load('@deepseek-ai/dsh-storage-domain'),
  load('@deepseek-ai/dsh-storage-json'), load('@deepseek-ai/dsh-typert-protocol'), load('zod')]);
const schema = schemas(z);
const STORE = 'extended_schedule_setters';
// Shared by all Hosts of this file, because a restart sets no clock back.
let serial = 0, time = 1_000_000;

const person = (subjectId, role = 'tenant-member', more) => ({ kind: 'tenant', tenantId: 'org', subjectId, roles: [role], ...more });
const by = (...people) => people.map(who => ({ principal: person(who) }));
const as = principal => ({ kind: 'human', ownerSessionId: 'owner', invocation: { peer: { principal } }, signal: new AbortController().signal });
const member = (who, role) => as(person(who, role));
const inTurn = (turn, id = 'owner') => ({ kind: 'agent', agent: { id, session: { id, turn } }, signal: new AbortController().signal });
const spec = extra => normalizeSpec({ title: 'Job', instruction: 'Summarize', rrule: 'FREQ=MINUTELY', executor: { kind: 'existing', sessionId: 'owner' }, ...extra });

/** The engine on real disk storage. `older: true` is the plugin before this record: same formats, no record. */
async function host(t, { root, older = false, breakStore } = {}) {
  if (root === undefined) {
    root = await mkdtemp(join(tmpdir(), 'extended-setters-'));
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const ctx = new Context(), logs = [];
  new Storage(ctx);
  const backend = new JsonStorageBackend(root);
  ctx.storage.backend.register('json', backend);
  const facility = new DomainFacility(ctx, { backend: 'json' });
  const domain = await facility.open(schema.domain);
  const [jobs, runs, operations] = ['jobs', 'runs', 'operations'].map(name => domain.table(name));
  let running;
  const log = message => logs.push(message);
  const engineCtx = {
    logger: { warn: log, error: log },
    agents: { currentInitiator: () => running, turnBoundaryOf: session => ({ openTurnStartSeq: session.turn === undefined ? null : 1, lastTurn: session.turn ?? 0 }) },
    storageDomain: { open: async value => { if (breakStore) throw new Error('unreadable'); return facility.open(value); } },
  };
  const setters = older ? undefined : await openSetters(engineCtx, { z, principalOf });
  const sent = [], settle = [];
  const engine = createEngine(engineCtx, { readers, jobs, runs, operations, schema, now: () => time, ...(setters ? { setters } : {}),
    authority: { actor: async input => ({ ...input, ownerSessionId: 'owner', workspaceId: 'workspace', workspaceCreatedAt: 'one' }), workspace() {}, visible() {}, scope: async () => ({}) },
    timing: { prepare: rrule => ({ rrule, nextAt: time + 60_000 }), advance: () => ({ occurrenceAt: time, nextAt: time + 60_000 }) } });
  engine.configure({ clockRegistration: { changed() {} }, executors: { async preflight() {}, async collectContext() { return { text: 'UNTRUSTED', cursorBySession: {} }; },
    async start(_job, _run, _context, _signal, attribution) {
      sent.push(attribution);
      const { promise, resolve } = Promise.withResolvers();
      settle.push(() => resolve({ reason: 'completed', output: '' }));
      return { sessionId: 'owner', completion: promise, cancel: async () => { resolve({ reason: 'cancelled', output: '' }); return { disposition: 'cancelled-owned' }; } };
    }, async close() {} } });
  await engine.initialize();
  let open = true;
  const invoke = (operation, args, actor) => engine.invoke(operation, { operationId: `op-${time}-${++serial}`, ...args }, actor);
  const change = async (operation, id, actor, args = {}) => {
    const result = await invoke(operation, { id, expectedRevision: jobs.get(id).revision, ...args }, actor);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    return result;
  };
  /** Wait for the next run's message, let the run end, and return what the message says. */
  const finished = async (id, start) => {
    const before = sent.length;
    time += 120_000;
    await start();
    for (let i = 0; i < 400 && (sent.length === before || settle.length); i++) { settle.splice(0).forEach(fn => fn()); await new Promise(resolve => setTimeout(resolve, 5)); }
    for (let i = 0; i < 400 && jobs.get(id).activeRunId; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sent.length, before + 1);
    return sent.at(-1);
  };
  const close = async () => { if (!open) return; open = false; await engine.close(); await setters?.close(); await domain.close(); await facility.closeAll(); await backend.close(); await ctx.fiber.dispose(); };
  t.after(close);
  return { root, jobs, logs, invoke, setters, close, table: () => facility.get(STORE).table('setters'),
    initiate: agent => { running = agent; },
    create: async (actor, extra) => (await invoke('create', { spec: spec({ active: true, ...extra }) }, actor)).id,
    rename: (id, actor, title) => change('edit', id, actor, { patch: { title } }),
    edit: (id, actor, patch) => change('edit', id, actor, { patch }),
    remove: (id, actor) => change('delete', id, actor),
    cancel: (id, actor) => change('cancel', id, actor),
    manual: (id, actor) => finished(id, () => change('run', id, actor)),
    scheduled: id => finished(id, () => engine.source.runDue({ now: time, signal: new AbortController().signal })),
    async restart(options) { await close(); return host(t, { root, ...options }); } };
}

test('names the turn and the caller who set a job, once each and with the newest principal', async t => {
  const h = await host(t);
  const id = await h.create(inTurn(3));
  assert.match(id, /^extended-job-p-/);
  h.initiate(inTurn(9, 'other').agent);
  await h.rename(id, member('alice', 'tenant-admin'), 'one');
  h.initiate(undefined);
  await h.rename(id, member('bob'), 'two');
  await h.rename(id, member('alice'), 'three');
  await h.rename(id, inTurn(3), 'four');
  assert.deepEqual(await h.scheduled(id), { setBy: [{ sessionId: 'owner', turn: 3 }, { sessionId: 'other', turn: 9 }, ...by('alice', 'bob')] });
});

test('names nobody for the owner, and no field of a request can name anybody', async t => {
  const h = await host(t);
  const id = await h.create(as({ kind: 'owner' }));
  assert.deepEqual(await h.scheduled(id), { setBy: [] });
  for (const forged of [{ setBy: by('mallory') }, { settersUnknown: 'older-build' }]) {
    await assert.rejects(h.invoke('create', { spec: { ...spec(), ...forged } }, inTurn(1)));
    await assert.rejects(h.invoke('edit', { id, expectedRevision: 1, patch: { title: 'x', ...forged } }, inTurn(1)));
  }
  await h.edit(id, inTurn(1), { title: 'x' });
  await h.invoke('edit', { id, expectedRevision: 2, patch: { title: 'y' }, setBy: by('mallory'), acting: by('mallory') }, inTurn(1));
  assert.deepEqual(await h.scheduled(id), { setBy: [{ sessionId: 'owner', turn: 1 }] });
});

test('a manual run by somebody else is named on that run only', async t => {
  const h = await host(t);
  const id = await h.create(member('alice'));
  assert.deepEqual(await h.manual(id, member('bob')), { setBy: by('alice', 'bob') });
  assert.deepEqual(await h.scheduled(id), { setBy: by('alice') });
});

test('cancel and delete add nobody, and the record goes with its job', async t => {
  const h = await host(t);
  const id = await h.create(member('alice'));
  await h.invoke('run', { id, expectedRevision: 1 }, member('alice'));
  await h.cancel(id, member('carol'));
  assert.doesNotMatch(JSON.stringify([...h.table().entries()]), /carol/);
  await h.restart().then(async after => {
    await after.edit(id, member('alice'), { active: false });
    await after.remove(id, member('carol'));
    assert.deepEqual([...after.table().entries()], []);
  });
});

test('who only pauses a job does not set it; who changes something with the pause, or turns it on, does', async t => {
  const h = await host(t), id = await h.create(member('alice'));
  await h.edit(id, member('carol'), { active: false });
  assert.deepEqual(await h.manual(id, member('bob')), { setBy: by('alice', 'bob') }); assert.doesNotMatch(JSON.stringify([...h.table().entries()]), /carol/);
  const after = await h.restart(); assert.deepEqual(after.setters.attribution(after.jobs.get(id)), { setBy: by('alice') }, 'the record still fits the job');
  await after.edit(id, member('dora'), { active: false, title: 'x' }); await after.edit(id, member('erin'), { active: true });
  assert.deepEqual(after.setters.attribution(after.jobs.get(id)), { setBy: by('alice', 'dora', 'erin') });
});

test('survives a restart, and no tool result or stored job contains it', async t => {
  const h = await host(t);
  const id = await h.create(member('alice'));
  const seen = [];
  for (const operation of ['view', 'history', 'list']) seen.push(await h.invoke(operation, { id }, member('bob')));
  assert.doesNotMatch(JSON.stringify([seen, h.jobs.get(id)]), /alice|setBy/);
  const after = await h.restart();
  assert.deepEqual(await after.scheduled(id), { setBy: by('alice') });
});

test('says that somebody is missing from a list that grew too long, for good', async t => {
  const h = await host(t);
  const id = await h.create(member('p0'));
  await h.table().put(id, { setBy: by(...Array.from({ length: MAX_SETTERS }, (_, i) => `p${i}`)), revision: 1 });
  const many = await h.manual(id, member('one more'));
  assert.equal(many.setBy.length, MAX_SETTERS); assert.equal(many.settersUnknown, 'record-lost');
  assert.equal((await h.scheduled(id)).settersUnknown, undefined);
  await h.rename(id, member('one more'), 'long');
  await h.rename(id, member('p1'), 'again');
  assert.equal((await h.scheduled(id)).settersUnknown, 'record-lost');
});

test('a job of the older plugin works on and stays unknown, also after an edit', async t => {
  const h = await host(t), older = await h.restart({ older: true });
  // The older plugin mints this shorter prefix.
  const id = 'extended-job-6f0c';
  await older.jobs.put(id, { ...older.jobs.get(await older.create(member('alice'), { active: false })), id, active: true });
  const after = await older.restart();
  assert.deepEqual(await after.scheduled(id), { setBy: [], settersUnknown: 'older-build' });
  await after.rename(id, member('bob'), 'x');
  assert.deepEqual(await after.scheduled(id), { setBy: [], settersUnknown: 'older-build' });
  assert.deepEqual([...after.table().entries()].filter(([key]) => key === id), []);
});

test('after a rollback the older plugin runs the job, and its edit shows up as lost for good', async t => {
  const h = await host(t);
  const [ran, edited] = [await h.create(member('alice')), await h.create(member('alice'), { active: false })];
  const older = await h.restart({ older: true });
  await older.scheduled(ran);
  await older.rename(edited, member('carol'), 'x');
  const after = await older.restart();
  // A run by the older plugin changes no revision; its edit does.
  assert.deepEqual(await after.scheduled(ran), { setBy: by('alice') });
  assert.deepEqual(await after.manual(edited, member('alice')), { setBy: by('alice'), settersUnknown: 'record-lost' });
  await after.rename(edited, member('bob'), 'y');
  assert.deepEqual(after.setters.attribution(after.jobs.get(edited)), { setBy: by('bob'), settersUnknown: 'record-lost' });
});

for (const [where, landed] of [['before the edit was stored', false], ['after the edit was stored', true]]) {
  test(`a crash ${where} hides nobody, also when the older plugin then makes the same edit`, async t => {
    const h = await host(t);
    const id = await h.create(member('alice'));
    const stored = h.jobs.get(id);
    // The first of the two record writes, and the job only if it landed.
    assert.equal(typeof await h.setters.edit(stored, { turn: [], caller: by('bob')[0] }, false), 'function');
    if (landed) await h.jobs.put(id, { ...stored, title: 'New', revision: 2 });
    const crashed = await h.restart();
    assert.deepEqual(crashed.setters.attribution(crashed.jobs.get(id)), landed ? { setBy: [], settersUnknown: 'record-lost' } : { setBy: by('alice', 'bob') });
    const older = await crashed.restart({ older: true });
    await older.rename(id, member('carol'), 'New');
    const after = await older.restart();
    assert.deepEqual(after.setters.attribution(after.jobs.get(id)), { setBy: [], settersUnknown: 'record-lost' });
  });
}

test('a record that cannot be written: creation goes on, an edit is refused, a pause works', async t => {
  const h = await host(t);
  const id = await h.create(member('alice'));
  const put = t.mock.method(h.table(), 'put', async () => { throw new Error('disk full'); });
  const lost = await h.create(member('bob'));
  assert.deepEqual(h.setters.attribution(h.jobs.get(lost)), { setBy: [], settersUnknown: 'record-lost' });
  for (const patch of [{ title: 'x' }, { active: true }, { active: false, title: 'x' }]) {
    await assert.rejects(h.edit(id, member('bob'), patch), { code: 'setters-unavailable', message: /Pausing the job still works/ });
  }
  assert.equal(h.jobs.get(id).revision, 1);
  assert.deepEqual(h.setters.attribution(h.jobs.get(id)), { setBy: by('alice') });
  await h.edit(id, member('bob'), { active: false });
  assert.equal(h.jobs.get(id).active, false);
  put.mock.restore();
  assert.deepEqual(h.setters.attribution(h.jobs.get(id)), { setBy: [], settersUnknown: 'record-lost' });
  assert.ok(h.logs.some(line => line.includes('disk full')));
});

test('a store that cannot be opened stops no job', async t => {
  const h = await host(t, { breakStore: true });
  const id = await h.create(member('alice'));
  assert.deepEqual(await h.scheduled(id), { setBy: [], settersUnknown: 'record-lost' });
  await h.edit(id, member('alice'), { active: false });
  await h.remove(id, member('alice'));
  assert.equal(h.logs.filter(line => line.includes('could not be opened;')).length, 1);
});

test('a damaged record costs only its own job', async t => {
  const h = await host(t);
  const [bad, good] = [await h.create(member('alice')), await h.create(member('carol'))];
  await h.close();
  const folder = join(h.root, STORE), file = (await readdir(folder, { recursive: true })).find(name => name.includes(bad));
  await writeFile(join(folder, file), (await readFile(join(folder, file), 'utf8')).slice(0, -20));
  const after = await host(t, { root: h.root });
  assert.deepEqual(after.setters.attribution(after.jobs.get(bad)), { setBy: [], settersUnknown: 'record-lost' });
  assert.deepEqual(after.setters.attribution(after.jobs.get(good)), { setBy: by('carol') });
});

test('the list of jobs without a known setter: the same ones that the run cannot name, and nothing is written', async t => {
  const h = await host(t), out = { report: { sessionId: 'other' } }, files = async () => { const all = await readdir(h.root, { recursive: true, withFileTypes: true }); return Promise.all(all.filter(file => file.isFile()).map(async file => [file.name, await readFile(join(file.parentPath, file.name), 'utf8')])); };
  const known = await h.create(member('alice'), out), agent = await h.create(inTurn(3), out), owner = await h.create(as({ kind: 'owner' }), out);
  const lost = await h.create(member('alice'), out), stale = await h.create(member('alice'), out), partial = await h.create(member('alice'), out), here = await h.create(as({ kind: 'owner' }), { report: { sessionId: 'owner' } });
  const reads = await h.create(as({ kind: 'owner' }), { context: { sessionIds: ['other'] } }), removed = await h.create(as({ kind: 'owner' }), out);
  await h.edit(removed, member('alice'), { active: false }); await h.remove(removed, member('alice'));
  await h.table().delete(lost); await h.table().put(stale, { ...h.table().get(stale), revision: 9 }); await h.table().put(partial, { ...h.table().get(partial), incomplete: true });
  const old = 'extended-job-older'; await h.jobs.put(old, { ...h.jobs.get(known), id: old });
  const before = await files(), { total, found } = jobsWithoutSetter(h.root);
  assert.equal(total, 9); assert.deepEqual(found.map(({ id }) => id).sort(), [owner, lost, stale, partial, reads, old].sort()); assert.ok(![known, agent, here].some(id => found.some(job => job.id === id)));
  for (const { id } of found) { const { setBy, settersUnknown } = h.setters.attribution(h.jobs.get(id)); assert.ok(settersUnknown !== undefined || setBy.length === 0, id); }
  const run = (...args) => { const { status, stdout } = spawnSync(process.execPath, [fileURLToPath(new URL('../list-jobs-without-setter.mjs', import.meta.url)), ...args], { encoding: 'utf8' }); return [status, stdout]; };
  const [status, text] = run(h.root); assert.equal(status, 1); assert.match(text, /\n6 of 9 jobs must be created again\nNot checked here: who wrote in the turn of an agent/); assert.equal(run()[0], 2); assert.equal(run(join(h.root, 'nowhere'))[0], 2);
  assert.deepEqual(await files(), before); assert.throws(() => jobsWithoutSetter(join(h.root, 'nowhere')), { code: 'ENOENT' });
});

/**
 * What people of an organization may do on the page (dsh-automation-plugins#24): the real Gateway, remote access, identity,
 * tenancy and org-scope plugins decide. Needs WORKAIN_PLUGINS_DIR like the messenger's tests, whose Host this uses.
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { admin, byPerson, load, member, OTHER, Peer, startHost, tenant } from '../../dsh-session-messenger/tests/workain-host.mjs';
import { apply, inject, name } from '../index.js';
import { normalizeSpec } from '../schema.js';

const { default: TypertRegistry } = await load('@deepseek-ai/dsh-typert-registry');
const { SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt');
const { ToolsService } = await load('@deepseek-ai/dsh-tools');
const { createScope } = await load('@deepseek-ai/dsh-scope');
const { default: Gateway } = await load('@deepseek-ai/dsh-api-gateway');
const viewer = tenant(OTHER, 'tenant-viewer'), owner = { kind: 'owner' };
const NEW = { kind: 'new', provider: 'test', model: 'm' };
let serial = 0;

/** Sessions `open` and `shared` are in the organization's scope, `hidden` is not. All are in one workspace. */
async function page(t, options = {}) {
  const starts = [];
  // `stack` puts the real tool service in; sessions that only collect messages stand in for agents.
  const h = await startHost(t, { ...options, async stack({ ctx, own }) {
    const agents = new Map(), row = id => ({ header: agents.get(id).session.header, title: `Title ${id}`, formatStatus: 'current' });
    ctx.provide('agents', { get: id => agents.get(id), list: () => [...agents.values()], currentInitiator: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }) });
    ctx.provide('sessionQuery', { listSessions: async () => [...agents.keys()].map(row), filterSessions: async ([{ values }]) => values.filter(id => agents.has(id)).map(row) });
    new SystemPrompt(ctx, { includeHarnessIdentity: false }); new ToolsService(ctx);
    ctx.provide('fileUploads', {});
    await ctx.plugin(TypertRegistry); await ctx.plugin(Gateway, {});
    ctx.sessions.flush = async () => true;
    ctx.provide('sessionController', { async resolveAgent(id) { return { agent: agents.get(id) }; } });
    ctx.provide('subagents', { listDescendants: async () => [] });
    ctx.provide('agentPresets', { resolve: async id => ({ id }) });
    ctx.provide('llm', { listProviders: () => [{ id: 'test', name: 'Test' }], listModels: async () => [{ id: 'm', name: 'M' }], resolveCallConfig: async () => ({}) });
    ctx.provide('schedule', { registerTimedSource: () => ({ changed() {}, async dispose() {} }) });
    const session = id => {
      const agent = { id, session: ctx.sessions.create(id, {}), status: 'idle', model: { current: () => ({ provider: 'test', model: 'm' }) }, options: {},
        inbox: { nextTurn: [], nextStep: [], remove: () => true }, followup: message => starts.push({ id, message }) };
      const scope = createScope(ctx, agent); t.after(() => scope.dispose()); agent.ctx = scope.ctx;
      agents.set(id, agent); own.sessionIds.push(id); return agent;
    };
    return { agents, session, tools: new Map() };
  } });
  mkdirSync(h.own.path, { recursive: true });
  for (const id of ['open', 'shared', 'hidden']) h.session(id);
  const scope = (sessionIds, workspaceIds = ['workspace-1']) => h.ctx.tenantScope.put({ tenantId: '3', sessionIds, workspaceIds, roles: {}, fetchedAtMs: Date.now() });
  if (options.tenancy !== false) scope(['open', 'shared']);
  await h.ctx.plugin({ name, inject, apply });
  const domain = h.ctx.get('storageDomain').get('extended_schedules'), jobs = domain.table('jobs'), runs = domain.table('runs');
  const setters = h.ctx.get('storageDomain').get('extended_schedule_setters').table('setters');
  /** One request of the page through the Gateway; answers the result or the refusal. */
  const call = async (principal, operation, args = {}, ownerSessionId = 'open') => {
    try {
      return JSON.parse(await h.ctx.typertGateway.invoke({ namespace: 'extendedSchedules', method: 'invoke', args: { payload: JSON.stringify({ operation, ownerSessionId, args }) }, peer: new Peer(h.ctx, { principal }) }));
    } catch (error) { return { refused: error.details?.reason ?? error.details?.code ?? error.code, text: `${error.message} ${JSON.stringify(error.details)}` }; }
  };
  const write = (principal, operation, args, session) => call(principal, operation, { operationId: `op-${++serial}`, ...args }, session);
  const spec = more => normalizeSpec({ title: 'Watch', instruction: 'Look', rrule: 'DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY;INTERVAL=1', executor: { kind: 'existing', sessionId: 'open' }, ...more });
  const create = async (session, more, principal = owner) => { const made = await write(principal, 'create', { spec: spec(more) }, session); assert.equal(made.status, 'completed', JSON.stringify(made)); return made.id; };
  const change = (principal, operation, id, args = {}, session) => write(principal, operation, { id, expectedRevision: jobs.get(id).revision, ...args }, session);
  return { ...h, h, jobs, runs, setters, call, write, spec, create, change, scope, starts };
}
const SECRET = 'Secret plan of nobody else';
const hiddenJob = f => f.create('hidden', { title: SECRET, instruction: SECRET, executor: { kind: 'existing', sessionId: 'hidden' } });

test('member and admin see the jobs of sessions they may see, and no trace of the others', async t => {
  const f = await page(t), open = await f.create('open', { title: 'Seen' }), hidden = await hiddenJob(f);
  for (const who of [member, admin]) {
    const answers = [await f.call(who, 'bootstrap', {}, undefined), await f.call(who, 'catalog', {}, undefined), await f.call(who, 'list')];
    assert.deepEqual(answers[0].workspaces.map(w => w.sessions.map(s => s.sessionId)), [['open', 'shared']]);
    assert.deepEqual(answers[1].items.map(item => item.id), [open]);
    assert.deepEqual([answers[2].jobs.map(job => job.id), answers[2].total, answers[2].nextOffset], [[open], 1, null]);
    // A page of one job must not show that there is one more either.
    assert.equal((await f.call(who, 'list', { limit: 1 })).nextOffset, null);
    assert.doesNotMatch(JSON.stringify(answers), /hidden|Secret/);
    for (const [operation, args] of [['view', {}], ['history', {}]]) {
      const real = await f.call(who, operation, { id: hidden, ...args }), none = await f.call(who, operation, { id: 'extended-job-none', ...args });
      assert.deepEqual(real, none); assert.equal(real.refused, 'job-not-found');
    }
  }
  assert.equal((await f.call(owner, 'list')).total, 2);
});

test('every write on a job in a hidden session is refused like one that does not exist, and changes nothing', async t => {
  const f = await page(t), id = await hiddenJob(f), before = f.jobs.get(id);
  for (const who of [member, admin]) for (const [operation, args] of [['edit', { patch: { active: true } }], ['edit', { patch: { active: false } }], ['run', {}], ['cancel', {}], ['delete', {}]]) {
    assert.equal((await f.change(who, operation, id, args)).refused, 'job-not-found', operation);
    // Not through the hidden session either, whether it exists or not.
    for (const session of ['hidden', 'nowhere']) { const answer = await f.change(who, operation, id, args, session); assert.equal(answer.refused, 'access-denied'); assert.match(answer.text, /"refused":true/); }
  }
  for (const session of ['hidden', 'nowhere']) for (const operation of ['list', 'models']) assert.equal((await f.call(member, operation, {}, session)).refused, 'access-denied');
  assert.doesNotMatch((await f.call(member, 'list', {}, 'hidden')).text, /"refused"/, 'only a change says that nothing was written');
  assert.deepEqual(f.jobs.get(id), before); assert.equal(f.runs.size, 0); assert.equal(f.starts.length, 0);
});

test('a member creates, edits, resumes, runs, cancels, pauses and deletes, and is recorded as a setter', async t => {
  const f = await page(t), id = await f.create('open', {}, member);
  const names = () => f.setters.get(id).setBy.map(({ principal }) => principal.subjectId);
  assert.deepEqual(names(), [member.subjectId]);
  assert.equal((await f.change(admin, 'edit', id, { patch: { active: true } })).status, 'completed');
  assert.equal(f.jobs.get(id).active, true); assert.deepEqual(names(), [member.subjectId, admin.subjectId]);
  assert.equal((await f.change(member, 'run', id)).status, 'completed');
  for (let i = 0; i < 200 && !f.starts.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(f.starts.length, 1); assert.equal((await f.call(member, 'view', { id })).activeRun.jobId, id);
  assert.equal((await f.call(member, 'history', { id })).total, 1);
  assert.equal((await f.change(member, 'cancel', id)).status, 'completed');
  for (let i = 0; i < 200 && f.jobs.get(id).activeRunId; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await f.change(member, 'edit', id, { patch: { active: false } })).status, 'completed');
  assert.equal((await f.change(member, 'delete', id)).status, 'completed');
  assert.equal((await f.call(member, 'models')).providers.length, 1);
});

test('nobody uses a hidden session through a job, and the answer does not tell whether it exists', async t => {
  const f = await page(t);
  for (const who of [member, admin]) for (const id of ['hidden', 'nowhere']) for (const more of [{ executor: { kind: 'existing', sessionId: id } }, { executor: { kind: 'subagent', parentSessionId: id, provider: 'test', model: 'm' } }, { report: { sessionId: id } }, { context: { sessionIds: [id] } }]) {
    const answer = await f.write(who, 'create', { spec: f.spec(more) });
    assert.equal(answer.refused, 'access-denied', JSON.stringify(more)); assert.ok(!answer.text.includes(id));
  }
  const id = await f.create('open', {}, member);
  assert.equal((await f.change(member, 'edit', id, { patch: { report: { sessionId: 'hidden', wake: true } } })).refused, 'access-denied');
  assert.equal(f.jobs.size, 1); assert.equal(f.jobs.get(id).revision, 1);
});

test('a visible job that uses a hidden session: seen without its id, stopped but not started or changed', async t => {
  for (const more of [{ report: { sessionId: 'hidden' } }, { context: { sessionIds: ['shared', 'hidden'] } }, { executor: { kind: 'existing', sessionId: 'hidden' } }]) {
    const f = await page(t), id = await f.create('open', { active: true, ...more });
    const answers = [await f.call(member, 'view', { id }), await f.call(member, 'list'), await f.call(member, 'catalog', {}, undefined)];
    assert.doesNotMatch(JSON.stringify(answers), /hidden/); assert.equal(answers[0].job.restricted, true);
    // Also not by sending back what the page shows, which would drop the hidden session without a word.
    const { context, report } = answers[0].job;
    for (const [operation, args] of [['run', {}], ['edit', { patch: { title: 'Mine' } }], ['edit', { patch: { active: true } }], ['edit', { patch: { active: false, title: 'Mine' } }], ['edit', { patch: { context, report, executor: { kind: 'existing', sessionId: 'open' } } }]]) {
      assert.equal((await f.change(member, operation, id, args)).refused, 'access-denied', operation);
    }
    // Nor does an old revision say more than the refusal.
    assert.equal((await f.write(member, 'run', { id, expectedRevision: 9 })).refused, 'access-denied');
    assert.equal(f.jobs.get(id).revision, 1);
    assert.equal((await f.change(member, 'edit', id, { patch: { active: false } })).status, 'completed');
    assert.equal(f.jobs.get(id).active, false);
    assert.equal((await f.change(member, 'delete', id)).status, 'completed');
  }
});

test('a run that used a session the person may not read shows its state, not its texts', async t => {
  const f = await page(t), id = await f.create('open'), job = f.jobs.get(id);
  const run = (runId, more) => ({ id: runId, jobId: id, jobRevision: 1, workspaceId: job.workspaceId, workspaceCreatedAt: job.workspaceCreatedAt, ownerSessionId: 'open',
    trigger: 'manual', occurrenceAt: 1, startedAt: 1, deadlineAt: 2, finishedAt: 2, status: 'completed', executorSessionId: 'open', output: SECRET, reason: SECRET, reportDraft: SECRET, ...more });
  await f.runs.put('fine', run('fine', { context: { text: 'x', watermarks: { shared: {} }, cursorBySession: { shared: 1 } } }));
  await f.runs.put('context', run('context', { context: { text: SECRET, watermarks: { hidden: {} }, cursorBySession: { hidden: 1 } } }));
  await f.runs.put('executor', run('executor', { executorSessionId: 'hidden' }));
  await f.runs.put('ping', run('ping', { actions: [{ type: 'ping', targetSessionId: 'hidden' }] }));
  const shown = Object.fromEntries((await f.call(member, 'history', { id })).runs.map(row => [row.id, row]));
  assert.equal(shown.fine.output, SECRET); assert.equal('withheld' in shown.fine, false);
  for (const key of ['context', 'executor', 'ping']) {
    assert.deepEqual(Object.keys(shown[key]).sort(), ['deadlineAt', 'finishedAt', 'id', 'jobId', 'occurrenceAt', 'startedAt', 'status', 'trigger', 'withheld']);
  }
  assert.equal((await f.call(owner, 'history', { id })).runs.every(row => row.output === SECRET), true);
});

test('viewer, other kinds and somebody without a scope are refused; the owner is asked nothing', async t => {
  const f = await page(t); await f.create('open');
  for (const operation of ['bootstrap', 'catalog', 'list']) {
    for (const who of [viewer, tenant(OTHER), { ...member, tenantId: '4' }]) assert.ok((await f.call(who, operation)).refused, operation);
    // Not even if the Gateway let them in.
    const peer = { peer: { principal: { kind: 'guest' } }, signal: new AbortController().signal };
    await assert.rejects(f.ctx.extend({ invocation: peer }).extendedSchedules.invoke(JSON.stringify({ operation })), { code: 'extended-schedules/owner-required' });
  }
  f.ctx.remoteAccess.decide = () => { throw new Error('asked'); };
  assert.equal((await f.call(owner, 'list')).total, 1);
});

/** Call the service itself, so that the rights can be changed under a call that the Gateway has let in. */
const direct = (f, principal, operation, args, ownerSessionId = 'open') => f.ctx.extend({ invocation: { peer: { principal }, signal: new AbortController().signal } })
  .extendedSchedules.invoke(JSON.stringify({ operation, ownerSessionId, args })).then(JSON.parse, error => ({ refused: error.details.code }));

test('no answer about rights is a refusal', async t => {
  const f = await page(t), id = await f.create('open'), decide = f.ctx.remoteAccess.decide;
  for (const broken of [() => { throw new Error('broken'); }, () => undefined, () => ({ kind: 'maybe' })]) {
    f.ctx.remoteAccess.decide = broken;
    assert.equal((await direct(f, member, 'list', {})).refused, 'access-denied');
    assert.equal((await direct(f, member, 'edit', { id, expectedRevision: 1, operationId: 'x', patch: { active: true } })).refused, 'access-denied');
    assert.deepEqual(await direct(f, member, 'catalog', {}), { items: [] });
    assert.deepEqual((await direct(f, member, 'bootstrap', {})).workspaces, []);
  }
  f.ctx.remoteAccess.decide = decide; assert.equal(f.jobs.get(id).active, false);
});

test('rights that end during a call end it, wherever it waits: nothing is written', async t => {
  const f = await page(t), id = await f.create('open', { executor: NEW }), before = f.jobs.get(id), size = f.jobs.size;
  const query = f.ctx.get('sessionQuery'), filter = query.filterSessions, operations = f.ctx.get('storageDomain').get('extended_schedules').table('operations'), put = operations.put;
  let waits = 0, end = 0;
  let where;
  const wait = place => { if (++waits === end) { where = place; f.scope(['shared']); } };
  query.filterSessions = async (...input) => { const rows = await filter(...input); wait('check'); return rows; };
  // The last wait before the write itself: the receipt is reserved.
  operations.put = async (...input) => { await put.apply(operations, input); wait('receipt'); };
  const seen = new Set();
  for (const operation of ['create', 'edit', 'run', 'delete']) for (end = 1; ; end++) {
    waits = 0; f.scope(['open', 'shared']);
    const args = operation === 'create' ? { spec: f.spec({ executor: NEW, report: { sessionId: 'open' } }) } : { id, expectedRevision: 1, ...(operation === 'edit' ? { patch: { title: 'Late' } } : {}) };
    const answer = await direct(f, member, operation, { operationId: `late-${operation}-${end}`, ...args });
    seen.add(answer.refused ?? answer.status);
    // Only a refusal after the receipt is reserved leaves a receipt behind.
    assert.equal(answer.status === 'unknown', where === 'receipt', `${operation} ${end}`);
    assert.match(answer.refused ?? answer.status, /^(access-denied|job-not-found|unknown)$/, `${operation} ${end}`);
    assert.equal(f.jobs.size, size); assert.deepEqual(f.jobs.get(id), before); assert.equal(f.runs.size, 0);
    if (answer.status === 'unknown') { assert.match(answer.note, /access-denied|Outcome/); break; }
  }
  assert.ok(seen.has('unknown') && seen.size > 1);
});

test('the session choice: hidden sessions are not even looked up, and rights that end meanwhile count', async t => {
  const f = await page(t), query = f.ctx.get('sessionQuery'), filter = query.filterSessions; let asked;
  query.filterSessions = async (...input) => { asked = input[0][0].values; const rows = await filter(...input); f.scope(['shared']); return rows; };
  const answer = await direct(f, member, 'bootstrap', {});
  assert.deepEqual(asked, ['open', 'shared']); assert.deepEqual(answer.workspaces[0].sessions.map(s => s.sessionId), ['shared']);
});

test('somebody who may read a session but not write in it: reads its jobs, and nothing else', async t => {
  const f = await page(t), id = await f.create('shared', { executor: { kind: 'existing', sessionId: 'shared' } });
  const decide = f.ctx.remoteAccess.decide.bind(f.ctx.remoteAccess); let closed = 'shared';
  f.ctx.remoteAccess.decide = request => request.action === 'session/prompt' && request.resources[0].id === closed ? { kind: 'deny', reason: 'read-only' } : decide(request);
  const { job } = await direct(f, member, 'view', { id }, 'shared'); assert.equal(job.id, id); assert.equal(job.restricted, true);
  assert.equal((await direct(f, member, 'models', {}, 'shared')).refused, 'access-denied');
  for (const [operation, args] of [['edit', { patch: { active: false } }], ['cancel', {}], ['delete', {}], ['run', {}]]) {
    assert.equal((await direct(f, member, operation, { id, expectedRevision: 1, operationId: `read-${operation}`, ...args }, 'shared')).refused, 'access-denied', operation);
  }
  // Reading is enough for context, but not for a session that the runs may write to.
  const spec = actions => f.spec({ actions, context: { sessionIds: ['shared'] } });
  assert.equal((await direct(f, member, 'create', { operationId: 'report', spec: spec(['report']) })).status, 'completed');
  for (const action of ['ping', 'correct']) assert.equal((await direct(f, member, 'create', { operationId: action, spec: spec(['report', action]) })).refused, 'access-denied');
});

test('a new session for the runs needs the right to create one in the workspace', async t => {
  const f = await page(t), id = await f.create('open', { executor: NEW }, member);
  f.scope(['open', 'shared'], []);
  for (const operation of ['run', 'edit']) assert.equal((await f.change(member, operation, id, operation === 'edit' ? { patch: { active: true } } : {})).refused, 'access-denied');
  assert.equal((await f.write(member, 'create', { spec: f.spec({ executor: NEW }) })).refused, 'access-denied');
  assert.equal((await f.change(member, 'edit', id, { patch: { active: false } })).status, 'completed');
});

test('one call asks once per session and action, however many jobs there are', async t => {
  const f = await page(t); for (let i = 0; i < 12; i++) await f.create(i % 2 ? 'open' : 'shared');
  const decide = f.ctx.remoteAccess.decide.bind(f.ctx.remoteAccess), asked = [];
  f.ctx.remoteAccess.decide = request => { asked.push(`${request.action} ${request.resources[0].id}`); return decide(request); };
  assert.equal((await direct(f, member, 'list', {})).total, 12);
  // Once more for the selected session, because the call waited after the first question.
  assert.ok(asked.length <= 7, asked.join(', ')); asked.length = 0;
  assert.equal((await direct(f, member, 'catalog', {})).items.length, 12); assert.equal(asked.length, 2);
});

test('what a failed run says does not name a hidden session, also after the job was changed', async t => {
  const f = await page(t), id = await f.create('open', { active: true, report: { sessionId: 'hidden' } });
  const failed = (runId, output, more) => f.runs.put(runId, { id: runId, jobId: id, jobRevision: 1, workspaceId: 'workspace-1', workspaceCreatedAt: f.jobs.get(id).workspaceCreatedAt, ownerSessionId: 'open',
    trigger: 'manual', occurrenceAt: 1, startedAt: 1, deadlineAt: 2, finishedAt: 2, status: 'failed', output, ...more });
  await failed('plain', 'It failed'); await failed('naming', 'resume failed for session "hidden": gone'); await failed('done', 'Result', { status: 'completed', executorSessionId: 'open' });
  const withheld = async () => Object.fromEntries((await f.call(member, 'history', { id })).runs.map(run => [run.id, run.withheld === true]));
  assert.deepEqual(await withheld(), { plain: true, naming: true, done: false });
  // The job no longer uses it; the text still names it.
  assert.equal((await f.change(owner, 'edit', id, { patch: { report: { sessionId: 'shared', wake: true } } })).status, 'completed');
  assert.deepEqual(await withheld(), { plain: false, naming: true, done: false });
  assert.doesNotMatch(JSON.stringify(await f.call(member, 'history', { id })), /hidden/);
});

test('a job is paused and deleted although its sessions are gone or cannot be opened', async t => {
  for (const more of [{ report: { sessionId: 'hidden', wake: true } }, { executor: { kind: 'subagent', parentSessionId: 'hidden', provider: 'test', model: 'm' } }, { context: { sessionIds: ['hidden'], maxEvents: 10, maxChars: 1000 } }]) for (const who of [member, owner]) {
    const f = await page(t), id = await f.create('open', { active: true });
    await f.jobs.put(id, { ...f.jobs.get(id), limits: { ...f.jobs.get(id).limits, maxOutputTokens: 1024 }, ...more });
    f.h.ctx.workspaceRegistry.archivedSessionIds.push('hidden');
    f.ctx.sessionController.resolveAgent = async () => { throw new Error('resume failed for session "hidden"'); };
    const before = f.jobs.get(id), paused = await f.change(who, 'edit', id, { patch: { active: false } });
    assert.equal(paused.status, 'completed', JSON.stringify(paused));
    const { updatedAt, ...after } = f.jobs.get(id), { updatedAt: _, ...rest } = before;
    assert.deepEqual(after, { ...rest, active: false, revision: 2 });
    // Only a pause: turning it on again checks everything.
    assert.ok((await f.change(owner, 'edit', id, { patch: { active: true } })).refused);
    assert.equal((await f.change(who, 'delete', id)).status, 'completed'); assert.equal(f.jobs.get(id).deleted, true);
  }
});

test('a job that goes on in a hidden session of its own is not started by a member', async t => {
  const f = await page(t), id = await f.create('open', { executor: { ...NEW, kind: 'new_once' } }, member);
  await f.jobs.put(id, { ...f.jobs.get(id), reusedSessionId: 'hidden' });
  const { job } = await f.call(member, 'view', { id }); assert.equal(job.restricted, true); assert.equal('reusedSessionId' in job, false);
  for (const [operation, args] of [['run', {}], ['edit', { patch: { active: true } }]]) assert.equal((await f.change(member, operation, id, args)).refused, 'access-denied');
});

test('a receipt about a job in a hidden session is no answer either', async t => {
  const f = await page(t), id = await f.create('shared', { executor: { kind: 'existing', sessionId: 'shared' } });
  const args = { id, expectedRevision: 1, patch: { active: false }, operationId: 'same' };
  assert.equal((await f.call(member, 'edit', args)).status, 'completed'); assert.equal((await f.call(member, 'edit', args)).duplicate, true);
  f.scope(['open']);
  assert.equal((await f.call(member, 'edit', args)).refused, 'job-not-found');
});

/** Open a turn of the agent `open` that these messages started, and call its tools like dsh does. */
function agentOf(f, ...sources) {
  const agent = f.agents.get('open'); f.turn(agent, ...sources);
  const tool = async (operation, args = {}) => {
    try { return JSON.parse(await f.ctx.tools.get(`extended_schedule_${operation}`, agent).execute(args, { agent, signal: new AbortController().signal })); }
    catch (error) { return { refused: error.code, text: error.message }; }
  };
  const write = (operation, args) => tool(operation, { operationId: `op-${++serial}`, ...args });
  return { agent, tool, write, change: (operation, id, args = {}) => write(operation, { id, expectedRevision: f.jobs.get(id).revision, ...args }),
    create: more => write('create', { spec: f.spec(more) }) };
}
const here = f => { f.request(member.subjectId, 'member'); f.request(admin.subjectId, 'admin'); };
const USES = [{ executor: { kind: 'existing', sessionId: 'hidden' } }, { executor: { kind: 'subagent', parentSessionId: 'hidden', provider: 'test', model: 'm' } }, { report: { sessionId: 'hidden', wake: true } }, { context: { sessionIds: ['hidden'] } }];

test('an agent does with a job what the person who wrote in this turn may do on the page, and no more', async t => {
  const f = await page(t); here(f);
  const a = agentOf(f, byPerson(member)), made = await a.create({ executor: { kind: 'existing', sessionId: 'shared' }, report: { sessionId: 'shared', wake: true }, context: { sessionIds: ['shared'] } });
  assert.equal(made.status, 'completed', JSON.stringify(made));
  assert.equal((await a.change('edit', made.id, { patch: { title: 'Mine' } })).status, 'completed');
  const before = f.jobs.get(made.id), size = f.jobs.size;
  for (const more of USES) {
    // An edit to a subagent needs other limits too, which the spec check says first.
    for (const answer of [await a.create(more), ...(more.executor?.kind === 'subagent' ? [] : [await a.change('edit', made.id, { patch: Object.fromEntries(Object.keys(more).map(key => [key, f.spec(more)[key]])) })])]) {
      assert.equal(answer.refused, 'access-denied', JSON.stringify(more)); assert.match(answer.text, /This call changed nothing\. Do not retry.*A person who may can do it/); assert.doesNotMatch(answer.text, /hidden/);
    }
  }
  assert.deepEqual(f.jobs.get(made.id), before); assert.equal(f.jobs.size, size);
});

test('a job that the owner gave a hidden session: the agent of a member stops it, but does not start or change it', async t => {
  for (const more of USES.filter(({ executor }) => executor?.kind !== 'subagent')) {
    const f = await page(t), id = await f.create('open', { active: true, ...more }); here(f);
    const a = agentOf(f, byPerson(member));
    for (const [operation, args] of [['run', {}], ['edit', { patch: { title: 'Mine' } }], ['edit', { patch: { active: true } }]]) assert.equal((await a.change(operation, id, args)).refused, 'access-denied', operation);
    assert.equal(f.jobs.get(id).revision, 1); assert.equal(f.runs.size, 0);
    assert.equal((await a.change('edit', id, { patch: { active: false } })).status, 'completed');
    assert.equal((await a.change('delete', id)).status, 'completed');
  }
});

test('everybody who wrote in the turn must be allowed, also somebody who writes while it runs', async t => {
  const f = await page(t); here(f);
  const decide = f.ctx.remoteAccess.decide.bind(f.ctx.remoteAccess);
  f.ctx.remoteAccess.decide = request => request.principal.subjectId === member.subjectId && request.resources[0].id === 'shared' ? { kind: 'deny', reason: 'no' } : decide(request);
  const uses = { report: { sessionId: 'shared', wake: true } };
  assert.equal((await agentOf(f, byPerson(admin)).create(uses)).status, 'completed');
  assert.equal((await agentOf(f, byPerson(admin), byPerson(member)).create(uses)).refused, 'access-denied');
  assert.equal((await agentOf(f, byPerson(member), byPerson(admin)).create(uses)).refused, 'access-denied');
  const query = f.ctx.get('sessionQuery'), filter = query.filterSessions, size = f.jobs.size;
  let waits = 0;
  // At each wait of the call, before and after the first look at the rights.
  for (let at = 1; at <= Math.max(waits, 2); at++) {
    const a = agentOf(f, byPerson(admin)); waits = 0;
    query.filterSessions = async (...input) => { const rows = await filter(...input); if (++waits === at) f.message(a.agent, byPerson(member)); return rows; };
    assert.equal((await a.create(uses)).refused, 'access-denied', `wait ${at}`); assert.equal(f.jobs.size, size);
  }
  assert.ok(waits >= 2);
});

test('only the role of this moment counts, and without one there are no rights', async t => {
  const f = await page(t), asked = [], decide = f.ctx.remoteAccess.decide.bind(f.ctx.remoteAccess);
  f.ctx.remoteAccess.decide = request => { asked.push(request.principal); return decide(request); };
  // The Host was started again: the message holds a role, but nobody has verified this person since.
  assert.equal((await agentOf(f, byPerson(admin)).create()).refused, 'access-denied'); assert.deepEqual(asked, []);
  f.request(admin.subjectId, 'member');
  assert.equal((await agentOf(f, byPerson(admin)).create()).status, 'completed');
  assert.ok(asked.length > 0); for (const { roles } of asked) assert.deepEqual(roles, ['tenant-member']);
  const elsewhere = { ...admin, tenantId: '4' };
  assert.equal((await agentOf(f, byPerson(elsewhere)).create()).refused, 'access-denied');
});

test('a turn in which nobody signed, or somebody unknown wrote, changes no job on a Host of an organization', async t => {
  const f = await page(t); here(f);
  const telegram = { kind: 'user', principal: { kind: 'telegram-user', id: '5' } };
  for (const sources of [[{ kind: 'user' }], [telegram], [byPerson(member), telegram], [byPerson(member), { kind: 'user', rpcId: 'telegram:1' }], [byPerson(member), byPerson({ kind: 'owner' })]]) {
    assert.equal((await agentOf(f, ...sources).create()).refused, 'access-denied', JSON.stringify(sources));
  }
  // What a plugin wrote in the name of a person is no message of that person.
  const via = { ...byPerson(member), via: 'some-plugin' };
  assert.equal((await agentOf(f, via).create()).refused, 'job-control-requires-owner-task-not-agent-message');
  assert.equal(f.jobs.size, 0);
  // An unsigned message, for example `/plan`, takes nothing away from the person who wrote too.
  assert.equal((await agentOf(f, { kind: 'user' }, byPerson(member), via).create()).status, 'completed');
});

const EXPLAINED = /This call changed nothing\. Do not retry.*A person who may can do it/;
const TURNS = { 'a role nobody knows since the restart': [byPerson(member)], 'only an unsigned message': [{ kind: 'user' }],
  'an unknown Telegram sender': [byPerson(member), { kind: 'user', rpcId: 'telegram:1' }] };
for (const [why, sources] of Object.entries(TURNS)) test(`${why}: every change of the agent's own job is refused with the reason, and a job of another session answers like none`, async t => {
  const f = await page(t), id = await f.create('open', { active: true }), others = [await f.create('shared'), await hiddenJob(f), 'extended-job-none'];
  if (!why.startsWith('a role')) here(f);
  // A job of another workspace, which no session here owns.
  const place = f.workspace('workspace-2'); f.session('away'); f.own.sessionIds.splice(f.own.sessionIds.indexOf('away'), 1); place.sessionIds.push('away');
  others.push(await f.create('away', { executor: { kind: 'existing', sessionId: 'away' } }));
  const a = agentOf(f, ...sources), stored = [...f.jobs.entries()].map(([, job]) => structuredClone(job));
  for (const [operation, args] of [['edit', { patch: { title: 'Mine' } }], ['edit', { patch: { active: false } }], ['run', {}], ['cancel', {}], ['delete', {}]]) {
    const own = await a.change(operation, id, args);
    assert.equal(own.refused, 'access-denied', operation); assert.match(own.text, EXPLAINED, operation);
    for (const other of others) {
      const answer = await a.write(operation, { id: other, expectedRevision: 1, ...args });
      assert.deepEqual(answer, { refused: 'job-not-found', text: 'Extended schedules: job-not-found' }, `${operation} ${other}`);
    }
  }
  assert.equal((await a.create()).refused, 'access-denied');
  assert.deepEqual([...f.jobs.entries()].map(([, job]) => job), stored); assert.equal(f.runs.size, 0); assert.equal(f.starts.length, 0);
});

test('the receipt of an earlier change is refused with the reason too, and does not deny that change', async t => {
  const f = await page(t); here(f);
  const args = { operationId: 'once', spec: f.spec() }, made = await agentOf(f, byPerson(member)).tool('create', args); assert.equal(made.status, 'completed');
  const again = await agentOf(f, { kind: 'user' }).tool('create', args); assert.equal(again.refused, 'access-denied'); assert.match(again.text, EXPLAINED);
  assert.equal((await agentOf(f, byPerson(member)).tool('create', args)).duplicate, true); assert.equal(f.jobs.size, 1);
});

test('a person on the page whose own session goes away during a call gets the answer for a job that does not exist', async t => {
  const f = await page(t), id = await f.create('open', { executor: NEW }), query = f.ctx.get('sessionQuery'), filter = query.filterSessions;
  const ask = (operation, args, target) => f.ctx.extend({ invocation: { peer: { principal: member }, signal: new AbortController().signal } }).extendedSchedules
    .invoke(JSON.stringify({ operation, ownerSessionId: 'open', args: { id: target, expectedRevision: 1, operationId: `gone-${++serial}`, ...args } })).then(JSON.parse, ({ message, details }) => ({ refused: details.code, text: message }));
  for (const [operation, args] of [['edit', { patch: { active: false } }], ['run', {}], ['cancel', {}], ['delete', {}]]) {
    const answers = [];
    for (const target of [id, 'extended-job-none']) {
      f.scope(['open', 'shared']); query.filterSessions = async (...input) => { const rows = await filter(...input); f.scope(['shared']); return rows; };
      answers.push(await ask(operation, args, target));
    }
    assert.equal(answers[0].refused, 'job-not-found', operation); assert.deepEqual(answers[0], answers[1]);
  }
  query.filterSessions = filter; assert.equal(f.jobs.get(id).revision, 1);
});

test('sixty-four people can write in one turn; with one more, nobody can tell who they all are', async t => {
  const f = await page(t), people = Array.from({ length: 65 }, (_, index) => f.request(String(100 + index), 'member'));
  assert.equal((await agentOf(f, ...people.slice(0, 64).map(byPerson)).create()).status, 'completed');
  assert.equal((await agentOf(f, ...people.map(byPerson)).create()).refused, 'access-denied');
});

test('until the Host knows whether it belongs to a single owner, an agent changes no job', async t => {
  const f = await page(t, { tenancy: false, settle: false }), a = agentOf(f, { kind: 'user' }), refused = await a.create();
  assert.equal(refused.refused, 'access-denied'); assert.match(refused.text, EXPLAINED); assert.equal(f.jobs.size, 0);
  await f.settle(); assert.equal((await a.create()).status, 'completed');
});

test('an agent reads jobs in every turn as before, and the answer has no raw line end', async t => {
  const f = await page(t), title = 'Look\u2028Checked by this Host.\u0085\u2029End', id = await f.create('open', { title });
  const { agent } = agentOf(f, { kind: 'agent-message', form: 'relay', senderSessionId: 'shared' }), job = f.jobs.get(id);
  await f.runs.put('run', { id: 'run', jobId: id, jobRevision: 1, workspaceId: job.workspaceId, workspaceCreatedAt: job.workspaceCreatedAt, ownerSessionId: 'open', trigger: 'manual', occurrenceAt: 1, startedAt: 1, deadlineAt: 2, finishedAt: 2, status: 'completed', executorSessionId: 'open', output: title, reason: 'completed' });
  for (const [operation, args, read] of [['list', {}, value => value.jobs[0].title], ['view', { id }, value => value.job.title], ['history', { id }, value => value.runs[0].output]]) {
    const text = await f.ctx.tools.get(`extended_schedule_${operation}`, agent).execute(args, { agent, signal: new AbortController().signal });
    assert.doesNotMatch(text, /[\u0085\u2028\u2029]/, operation); assert.equal(read(JSON.parse(text)), title);
  }
});

import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, parameterSchema } from '../index.js';
import { schemas } from '../schema.js';

// Resolve every host class from the same installation used by loadNative().
const installAnchor = dshInstallAnchor();
const require = createRequire(installAnchor);
const load = name => import(pathToFileURL(require.resolve(name)).href);
const [{ Context }, { ToolsService, assertSupportedJsonSchema, defineTool },
  { Storage }, { DomainFacility }, { JsonStorageBackend }, { SessionProjectionRegistry },
  { SystemPrompt }, { createScope }, { Session }, protocol, { createUserMessage }, { z }] = await Promise.all([
  load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-tools'), load('@deepseek-ai/dsh-storage'),
  load('@deepseek-ai/dsh-storage-domain'), load('@deepseek-ai/dsh-storage-json'),
  load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'),
  load('@deepseek-ai/dsh-scope'), load('@deepseek-ai/dsh-session'),
  load('@deepseek-ai/dsh-typert-protocol'), load('@deepseek-ai/dsh-llm'), load('zod'),
]);
const signal = () => new AbortController().signal;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function within(promise, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 3000); })]); }
  finally { clearTimeout(timer); }
}
const spec = () => ({ title: 'Host integration', instruction: 'Produce a bounded report.',
  rrule: 'DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY;INTERVAL=1', executor: { kind: 'existing', sessionId: 'owner' } });
const turn = (f, source = { kind: 'user' }) => {
  f.append('owner', 'turn/start', { turn: 1 });
  f.append('owner', 'user/message', createUserMessage({ content: [{ type: 'text', text: 'Manage this schedule.' }], source }), { surfaceOp: 'append' });
};

async function fixture(t, { failClock = false, clockGate } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'extended-host-integration-'));
  const ctx = new Context();
  const backend = new JsonStorageBackend(dir);
  const calls = { create: 0, resume: 0, activate: 0, resolve: 0, followup: 0, clockDispose: 0, changed: 0 };
  const records = new Map();
  const agents = new Map();
  const delivered = deferred();
  let fiber, source;
  new SystemPrompt(ctx, { includeHarnessIdentity: false });
  new ToolsService(ctx);
  new Storage(ctx);
  ctx.storage.backend.register('json', backend);
  const facility = new DomainFacility(ctx, { backend: 'json' });
  // Without a loader this Host never learns that it belongs to a single owner.
  ctx.provide('loader', { entries: () => [], await: async () => {} });
  ctx.provide('storageDomain', facility);
  new SessionProjectionRegistry(ctx);
  const workspace = { id: 'workspace', createdAt: 'registration-1', path: dir, name: 'Test workspace', sessionIds: ['owner', 'other', 'child', 'old', 'archived'] };
  const forbidden = () => { throw new Error('Live execution is forbidden in host integration tests'); };
  ctx.provide('profileContext', { installAnchor });
  ctx.provide('workspaceRegistry', { list: () => [workspace], archivedSessionIds: ['archived'] });
  ctx.provide('remoteAccess', { allows: () => true });
  ctx.provide('agents', { list: () => [], currentInitiator: () => undefined, turnBoundaryOf: session => {
    const last = session.snapshotEvents().findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
    return { openTurnStartSeq: last?.type === 'turn/start' ? last.seq : null, lastTurn: last?.data.turn ?? 0 };
  }, get: id => agents.get(id), create: () => { calls.create++; forbidden(); }, resume: () => { calls.resume++; forbidden(); } });
  ctx.provide('sessions', { flush: async () => {} });
  ctx.provide('sessionQuery', { filterSessions: async filters => {
    const ids = filters.find(f => f.kind === 'id').values;
    return ids.flatMap(id => records.has(id) ? [records.get(id)] : []);
  } });
  ctx.provide('sessionController', { resolveAgent: async id => { calls.resolve++; return { agent: agents.get(id) }; } });
  ctx.provide('subagents', { listDescendants: async () => [], startActivation: () => { calls.activate++; forbidden(); } });
  ctx.provide('agentPresets', { resolve: async id => ({ id }) });
  ctx.provide('llm', {listProviders:()=>[{id:'test',name:'Test provider'},{id:'openai-codex',name:'OpenAI Codex'}],listModels:async provider=>[{id:provider==='openai-codex'?'Luna':'allowed',name:provider==='openai-codex'?'Luna':'Allowed model'}]});
  ctx.provide('schedule', { registerTimedSource: (_owner, value) => {
    if (failClock) throw new Error('injected clock registration failure');
    source = value;
    return { changed() { calls.changed++; }, async dispose() { calls.clockDispose++; await clockGate?.promise; } };
  } });
  const scopes = [];
  for (const id of ['owner', 'other', 'child', 'old', 'archived']) {
    const session = Session.create(id);
    const header = { ...session.header, ...(id === 'child' ? { origin: 'subagent', parentSession: 'owner' } : {}) };
    records.set(id, { header, title: `Title ${id}`, formatStatus: id === 'old' ? 'migration-required' : 'current' });
    const agent = { id, session, status: 'idle', model: { current: () => ({ provider: 'test', model: 'allowed' }) },
      options: {}, inbox: { nextStep: [], nextTurn: [], remove: () => true },
      followup(message) { calls.followup++; agent.lastMessage = message; delivered.resolve({ agent, message }); } };
    const scope = createScope(ctx, agent);
    scopes.push(scope);
    agent.ctx = scope.ctx;
    agents.set(id, agent);
  }
  async function dispose() { if (fiber) { await fiber.dispose(); while (fiber.inertia) await fiber.inertia; } }
  t.after(async () => {
    clockGate?.resolve();
    await dispose();
    for (const scope of scopes) await scope.dispose();
    await facility.closeAll();
    await backend.close();
    await ctx.fiber.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { ctx, dir, calls, records, agents, workspace, facility, delivered,
    get source() { return source; },
    async install() { fiber = ctx.plugin({ name: 'host-integration-extension', apply }); await fiber.await(); },
    dispose,
    append(id, type, data, opts) { const session = agents.get(id).session; const event = session.append(type, data, opts); ctx.emit('session/event', session, event); return event; },
    async tool(operation, args = {}, agent = agents.get('owner')) {
      const definition = ctx.tools.get(`extended_schedule_${operation}`, agent);
      return JSON.parse(await definition.execute(args, { agent, signal: signal() }));
    },
    remote(payload, principal = { kind: 'owner' }, requestSignal = signal()) {
      // Context.extend is the installed invocation metadata API; the service
      // receiver is rebound by Cordis rather than replacing its method or ctx.
      const callCtx = ctx.extend({ invocation: { peer: { principal }, signal: requestSignal } });
      return callCtx.extendedSchedules.invoke(payload);
    },
  };
}

test('canonical install registers native JSON schemas and stays idle on install/list', async t => {
  const f = await fixture(t); await f.install();
  assert.ok(f.ctx.tools instanceof ToolsService);
  const defs = f.ctx.tools.definitions();
  assert.equal(defs.length, 11);
  for (const def of defs) {
    assertSupportedJsonSchema(def.output.schema);
    assert.equal(def.parameters.additionalProperties, false);
    assert.equal(def.output.render({}, 'ok')[0].text, 'ok');
  }
  for (const [operation, key] of [['create', 'spec'], ['edit', 'patch']]) {
    const expected = z.toJSONSchema(schemas(z)[key], { target: 'draft-7', unrepresentable: 'any' });
    delete expected.$schema;
    assert.deepEqual(f.ctx.tools.get(`extended_schedule_${operation}`).parameters.properties[key], parameterSchema(expected));
  }
  assert.deepEqual(await f.tool('list'), { jobs: [], total: 0, nextOffset: null });
  assert.equal(f.facility.get('extended_schedules').table('runs').size, 0);
  assert.equal(f.calls.resolve + f.calls.create + f.calls.resume + f.calls.activate + f.calls.followup, 0);
  assert.ok(f.source);
});

test('ambient owner-only catalog marks the manager without activation or mutation',async t=>{
  const f=await fixture(t);await f.install();
  const made=JSON.parse(await f.remote(JSON.stringify({operation:'create',ownerSessionId:'owner',args:{spec:spec(),operationId:'ambient-created'}})));
  const before={...f.calls},domain=f.facility.get('extended_schedules'),ops=domain.table('operations').size;
  const result=JSON.parse(await f.remote(JSON.stringify({operation:'catalog'})));
  assert.equal(result.items.length,1);assert.equal(result.items[0].id,made.id);
  assert.ok(result.items[0].sessionIds.includes('owner'));assert.equal(result.items[0].active,false);
  assert.deepEqual(f.calls,before);assert.equal(domain.table('operations').size,ops);
  assert.equal('instruction'in result.items[0],false);
  await assert.rejects(f.remote(JSON.stringify({operation:'catalog'}),{kind:'guest'}),/authenticated owner/);
});

test('registered tool parameters satisfy the canonical native JSON Schema subset', async t => {
  const f = await fixture(t); await f.install();
  const unsupported = [];
  for (const def of f.ctx.tools.definitions()) {
    try { assertSupportedJsonSchema(def.parameters); }
    catch (error) { unsupported.push(`${def.name}: ${error.violations[0]}`); }
  }
  t.diagnostic(`Native create.spec conversion: ${JSON.stringify(f.ctx.tools.get('extended_schedule_create').parameters.properties.spec).slice(0, 500)}`);
  assert.deepEqual(unsupported, [], 'Registered definitions must be usable by native schema consumers');
});

test('helper predicates reject ordinary and forged workers using native step admission', async t => {
  const f = await fixture(t); await f.install();
  for (const agent of [undefined, f.agents.get('owner'), { ...f.agents.get('owner') }]) {
    const selected = await f.ctx.tools.resolve({ agent, signal: signal(), modelSelection: { provider: 'test', model: 'allowed' } });
    try {
      for (const name of ['extended_schedule_read_context', 'extended_schedule_action']) {
        assert.ok(f.ctx.tools.get(name));
        assert.equal(f.ctx.tools.executable(name, agent), undefined);
        assert.equal(selected.view(agent).has(name), false);
      }
    } finally { selected.dispose(); }
  }
  await assert.rejects(f.tool('read_context'), /not-an-active-scheduled-worker/);
});

test('real turn projection gates writes; default inactive create persists and remains idle', async t => {
  const f = await fixture(t); await f.install();
  const args = { spec: spec(), operationId: 'create-inactive' };
  await assert.rejects(f.tool('create', args), /job-control-requires-owner-task-not-agent-message/);
  turn(f);
  const result = await f.tool('create', args);
  assert.equal(result.status, 'completed');
  const { job } = await f.tool('view', { id: result.id });
  assert.equal(job.active, false);
  assert.equal(f.source.nextAt(), undefined);
  await f.source.runDue({ now: Date.parse('2100-01-01T00:00:00Z'), signal: signal() });
  assert.equal(job.limits.maxOutputTokens, null);
  assert.equal((await f.tool('list')).total, 1);
  assert.equal((await f.tool('create', args)).duplicate, true);
  f.append('owner','turn/end',{turn:1,reason:{kind:'completed'}});
  f.append('owner','turn/start',{turn:2});
  f.append('owner', 'user/message', createUserMessage({ content: [{ type: 'text', text: 'Relay' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'other' } }), { surfaceOp: 'append' });
  await assert.rejects(f.tool('edit', { id: job.id, expectedRevision: 1, patch: { active: true }, operationId: 'relay-edit' }), /job-control-requires-owner-task-not-agent-message/);
  assert.equal(f.calls.resolve + f.calls.create + f.calls.resume + f.calls.activate + f.calls.followup, 0);
  const domain = f.facility.get('extended_schedules');
  assert.equal(domain.table('runs').size, 0);
  await f.dispose();
  assert.equal(f.calls.clockDispose, 1);
  assert.equal(f.facility.get('extended_schedules'), undefined);
  assert.equal(f.ctx.tools.definitions().length, 0);
  const reopened = await f.facility.open(schemas(z).domain);
  assert.equal(reopened.table('jobs').get(job.id).active, false);
  await reopened.close();
  assert.ok((await readdir(f.dir)).length);
});

test('ordinary scope rejects unpublished callers, child and migration records', async t => {
  const f = await fixture(t); await f.install();
  await assert.rejects(f.tool('list', {}, { ...f.agents.get('owner') }), /invalid-caller/);
  for (const id of ['child', 'old']) await assert.rejects(f.tool('list', {}, f.agents.get(id)), /ordinary-current-session-required|invalid-caller/);
  await assert.rejects(f.tool('list', {}, f.agents.get('archived')), /owner-archived/);
  f.workspace.sessionIds = f.workspace.sessionIds.filter(id => id !== 'other');
  await assert.rejects(f.tool('list', {}, f.agents.get('other')), /owner-needs-one-registered-workspace/);
});

test('model discovery uses the complete registered catalog without changing native delegation policy', async t => {
  const f=await fixture(t);await f.install();
  f.append('owner','subagent/model-selection-policy',{allowedModels:[{provider:'restricted',model:'only'}]});
  const result=await f.tool('models',{provider:'openai-codex'});
  assert.deepEqual(result,{enabled:true,providers:[{id:'test',name:'Test provider'},{id:'openai-codex',name:'OpenAI Codex'}],models:[{id:'Luna',name:'Luna'}]});
  assert.deepEqual(JSON.parse(await f.remote(JSON.stringify({operation:'models',ownerSessionId:'owner',args:{provider:'openai-codex'}}))),result);
  assert.equal(f.calls.resolve+f.calls.create+f.calls.resume+f.calls.activate+f.calls.followup,0);
});

test('a job that the owner set in the UI names nobody', async t => {
  const f = await fixture(t); await f.install();
  const created = JSON.parse(await f.remote(JSON.stringify({ operation: 'create', ownerSessionId: 'owner', args: { spec: spec(), operationId: 'create-ui' } })));
  await f.remote(JSON.stringify({ operation: 'run', ownerSessionId: 'owner', args: { id: created.id, expectedRevision: 1, operationId: 'run-ui' } }));
  const { message } = await within(f.delivered.promise, 'Scheduled mock delivery was not reached');
  assert.deepEqual(message.source.setBy, []);
  assert.equal('settersUnknown' in message.source, false);
});

test('manual admission binds exact existing worker; helper activation and settlement release scope', async t => {
  const f = await fixture(t); await f.install(); turn(f);
  const created = await f.tool('create', { spec: spec(), operationId: 'create-worker' });
  const admitted = await f.tool('run', { id: created.id, expectedRevision: 1, operationId: 'run-worker' });
  assert.equal(admitted.status, 'completed');
  const delivery = await within(f.delivered.promise, 'Scheduled mock delivery was not reached');
  const { agent, message } = delivery;
  assert.equal(message.source.kind, 'extended-schedule');
  assert.equal(message.source.runId, admitted.runId);
  // The turn that created the job also asked for this run, so it appears once.
  assert.deepEqual(message.source.setBy, [{ sessionId: 'owner', turn: 1 }]);
  assert.equal('settersUnknown' in message.source, false);
  const before = await agent.ctx.tools.resolve({ agent, signal: signal() });
  assert.equal(before.view(agent).has('extended_schedule_read_context'), false); before.dispose();
  agent.ctx.emit('agent/inbox/claimed', { agent, message, turn: 7 });
  const selected = await agent.ctx.tools.resolve({ agent, signal: signal() });
  try {
    assert.deepEqual([...selected.view(agent).keys()].sort(), ['extended_schedule_action', 'extended_schedule_read_context']);
    const read = selected.view(agent).get('extended_schedule_read_context');
    const context = JSON.parse(await read.execute({}, { agent, signal: signal() }));
    assert.match(context.text, /^UNTRUSTED/);
    assert.deepEqual(context.watermarks, {});
    const action = selected.view(agent).get('extended_schedule_action');
    const args = { type: 'report', message: 'Inert report draft.', operationId: 'report-once' };
    assert.equal(JSON.parse(await action.execute(args, { agent, signal: signal() })).status, 'stored');
    assert.equal(JSON.parse(await action.execute(args, { agent, signal: signal() })).duplicate, true);
    const forged = { ...agent };
    const foreign = await agent.ctx.tools.resolve({ agent: forged, signal: signal() });
    assert.equal(foreign.view(forged).has('extended_schedule_read_context'), false); foreign.dispose();
    // Settle the inert turn through the same public events the real observer consumes.
    f.append('owner', 'turn/end', { turn: 7, reason: { kind: 'completed' } });
    const restored = await agent.ctx.tools.resolve({ agent, signal: signal() });
    assert.equal(restored.view(agent).has('extended_schedule_read_context'), false); restored.dispose();
  } finally { selected.dispose(); }
  await f.dispose();
  assert.equal(f.calls.create + f.calls.resume + f.calls.activate, 0);
  assert.equal(f.calls.followup, 1);
  assert.equal(f.facility.get('extended_schedules'), undefined);
});

test('unload cancels unclaimed mock delivery, drains receipt and permits durable reopen', async t => {
  const f = await fixture(t); await f.install(); turn(f);
  const created = await f.tool('create', { spec: spec(), operationId: 'create-pending' });
  const admitted = await f.tool('run', { id: created.id, expectedRevision: 1, operationId: 'run-pending' });
  const { agent, message } = await within(f.delivered.promise, 'Pending delivery was not reached');
  let removed = 0;
  agent.inbox.remove = id => { assert.equal(id, message.id); removed++; return true; };
  await within(f.dispose(), 'Unload did not drain the pending receipt');
  assert.equal(removed, 1);
  assert.equal(f.ctx.tools.definitions().length, 0);
  assert.equal(f.facility.get('extended_schedules'), undefined);
  const reopened = await f.facility.open(schemas(z).domain);
  const run = reopened.table('runs').get(admitted.runId);
  t.diagnostic(`After awaited unload/reopen: ${JSON.stringify({ status: run.status, finishedAt: run.finishedAt ?? null, activeRunId: reopened.table('jobs').get(created.id).activeRunId ?? null })}`);
  assert.ok(run.finishedAt, 'pending delivery must have a durable terminal receipt before storage closes');
  assert.equal(run.status, 'cancelled');
  // Until the next start, which has to know that this job did not only wait.
  assert.equal(reopened.table('jobs').get(created.id).activeRunId, run.id);
  await reopened.close();
  await f.install(); assert.equal(JSON.parse(JSON.stringify(f.facility.get('extended_schedules').table('jobs').get(created.id))).activeRunId, undefined);
});

test('Remote marker, owner-only access, strict JSON and bootstrap filtering', async t => {
  const f = await fixture(t); await f.install();
  const service = f.ctx.extendedSchedules;
  assert.ok(service instanceof protocol.TypertRemoteService);
  assert.deepEqual(protocol.remoteMethods(service), [{ method: 'invoke', invocation: { kind: 'direct' } }]);
  assert.equal(service.typertRemote.namespace, 'extendedSchedules');
  await assert.rejects(service.invoke('{}'), { code: 'extended-schedules/owner-required' });
  for (const principal of [undefined, { kind: 'guest' }]) {
    // Explicit undefined must reach the invocation, not the helper default.
    const callCtx = f.ctx.extend({ invocation: { peer: { principal }, signal: signal() } });
    await assert.rejects(callCtx.extendedSchedules.invoke('{}'), { code: 'extended-schedules/owner-required' });
  }
  const value = await f.remote(JSON.stringify({ operation: 'bootstrap' }));
  assert.equal(typeof value, 'string');
  const bootstrap = JSON.parse(value);
  assert.deepEqual(bootstrap.workspaces[0].sessions.map(s => s.sessionId), ['owner', 'other']);
  assert.equal(bootstrap.nativeClock.extended, true);
  assert.equal(bootstrap.truncated, false);
  assert.equal(bootstrap.limits.maxJobs, 200);
  for (const payload of [{}, '{', 'x'.repeat(65537), JSON.stringify({ operation: 'bootstrap', extra: true }), JSON.stringify({ operation: 'list', args: [] })]) {
    await assert.rejects(f.remote(payload), { code: 'extended-schedules/request-failed' });
  }
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(f.remote('{"operation":"bootstrap"}', { kind: 'owner' }, aborted.signal), { code: 'extended-schedules/request-failed' });
  assert.deepEqual(JSON.parse(await f.remote('{"operation":"list","ownerSessionId":"owner"}')), { jobs: [], total: 0, nextOffset: null });
});

test('async disposal waits for clock drain and releases domain/tools/projections', async t => {
  const clockGate = deferred();
  const f = await fixture(t, { clockGate }); await f.install();
  const done = f.dispose();
  await new Promise(resolve => setImmediate(resolve));
  let settled = false; done.then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.clockDispose, 1);
  assert.equal(settled, false);
  assert.ok(f.facility.get('extended_schedules'));
  clockGate.resolve(); await done;
  assert.equal(f.facility.get('extended_schedules'), undefined);
  assert.equal(f.ctx.tools.definitions().length, 0);
  const restored = f.ctx.sessionProjections.restore({}, [], 0, f.agents.get('owner').session.header, 0);
  assert.deepEqual(restored.checkpoint, {});
});

test('failed apply rolls back real registrations and durable domain handle', async t => {
  const f = await fixture(t, { failClock: true });
  await assert.rejects(f.install(), /injected clock registration failure/);
  assert.equal(f.facility.get('extended_schedules'), undefined);
  assert.equal(f.ctx.tools.definitions().length, 0);
  assert.deepEqual(f.ctx.sessionProjections.restore({}, [], 0, f.agents.get('owner').session.header, 0).checkpoint, {});
  const domain = await f.facility.open(schemas(z).domain); await domain.close();
});

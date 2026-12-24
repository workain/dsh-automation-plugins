import { seal } from '../prompts.js';
import { guard } from './one-person.mjs'
import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createWorkerHost } from '../worker-host.js';

const anchor = dshInstallAnchor();
const require = createRequire(anchor);
const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [{ Context }, { createScope, scopeOf, scopeTarget }, { ToolsService }, { SystemPrompt }, { NativeToolExecutor }, { Session, SessionId }] = await Promise.all([
  load('cordis'), load('dsh-scope'), load('dsh-tools'), load('dsh-system-prompt'), load('dsh-tool-executor-native'), load('dsh-session'),
]);
const helpers = ['extended_schedule_read_context', 'extended_schedule_action'];
function definition(name, execute = async () => ({ ok: true })) {
  return { name, description: name, parameters: {}, output: { schema: { type: 'object' }, render: () => [] }, execute };
}
function makeSession(id) { const h = Session.create(SessionId(id)).header; return Session.create(SessionId(id), [], { ...h, cwd: '/tmp', agentPreset: 'worker' }); }
function fixture(kind = 'existing', cap = null) {
  const ctx = new Context();
  new SystemPrompt(ctx, {}); new ToolsService(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  const calls = [];
  for (const name of [...helpers, 'native_write']) ctx.tools.register(definition(name, async () => { calls.push(name); return {}; }));
  ctx.tools.register({ ...definition('subagent'), parameters: { prompt: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } } });
  const session = makeSession('root');
  const agent = { id: 'root', session, options: { provider: 'p', model: 'm', maxTokens: 512 }, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, model: { current: () => ({ provider: 'p', model: 'm' }) } };
  const scope = createScope(ctx, agent); agent.ctx = scope.ctx;
  const agents = new Map([['root', agent]]), jobs = new Map(), runs = new Map();
  const job = { id: 'j', revision: 1, ownerSessionId: 'root', workspaceId: 'w', workspaceCreatedAt: 'v1', executor: { kind, sessionId: 'root', agentPreset: 'worker', provider: 'p', model: 'm' }, limits: { maxSteps: 2, maxOutputTokens: cap } };
  const run = { id: 'r', jobId: 'j', jobRevision: 1 }; jobs.set('j', job); runs.set('r', run);
  const w = { id: 'w', createdAt: 'v1', path: '/tmp', sessionIds: ['root'], attachSession: async id => { if (!w.sessionIds.includes(id)) w.sessionIds.push(id); } };
  ctx.provide('agents', { get: id => agents.get(id) });
  ctx.provide('llm', {listProviders:()=>[{id:'p',name:'Primary'},{id:'openai-codex',name:'OpenAI Codex'}],
    listModels:async provider=>provider==='openai-codex'?[{id:'luna-id',name:'Luna'}]:[{id:'m',name:'Main'}],
    resolveCallConfig:async config=>config});
  ctx.provide('sessionController', { resolveAgent: async id => ({ agent: agents.get(id) }) });
  const archivedSessionIds = [];
  ctx.provide('workspaceRegistry', { archivedSessionIds, resolveByPath: async () => w });
  const headers = new Map([['root', session.header]]);
  ctx.provide('sessionQuery', {
    filterSessions: async filters => filters[0].values.filter(id => headers.has(id)).map(id => ({ header: headers.get(id) })),
    observeSession: async id => ({ header: headers.get(id), projections: { values: { inbox: { 'next-turn': [], 'next-step': [] }, extendedScheduleProgress: { turnOpen: false } } }, [Symbol.dispose]() {} }),
  });
  const descendants = [];
  ctx.provide('subagents', { listDescendants: async () => descendants });
  const authority = {
    workspace(owner, expected) { if (expected && (expected.workspaceId !== w.id || expected.workspaceCreatedAt !== w.createdAt)) throw new Error('workspace changed'); return w; },
    async root(id) { const h = headers.get(id); if (!h || h.origin) throw new Error('ordinary required'); return h; },
    async scope(j, id) {
      authority.workspace(j.ownerSessionId, j);
      if (archivedSessionIds.includes(id)) throw new Error('archived');
      if (w.sessionIds.includes(id)) return { descendant: false };
      if (descendants.some(r => r.id === id)) return { descendant: true, parentSessionId: j.ownerSessionId };
      throw new Error('outside workspace');
    },
  };
  let policyState = null, invalidRun = false, superseded = 0;
  const engine = { workerBindings: new Map(), checkRun(id) { if (invalidRun || id !== 'r') throw new Error('revision changed'); return { run, job, entry: {} }; }, guardOf: () => guard, async recordUpdate(id, patch) { Object.assign(run, patch, patch.sessionId ? { executorSessionId: patch.sessionId } : {}); }, async supersede() { superseded++; } };
  const deps = { engine, authority, jobs, runs, policyProjection: { stateOf: () => policyState }, native: { Context, ToolsService, scopeOf } };
  const host = createWorkerHost(ctx, deps);
  const policy = { scope: kind === 'existing' ? 'scheduled-turn' : 'owned', runId: 'r', sessionId: 'root', messageId: 'scheduled', tools: helpers, maxSteps: 2, maxOutputTokens: cap };
  function emit(name, payload) { ctx.emit(scopeTarget(agent, agent), name, { agent, ...payload }); }
  const claim = (id = 'scheduled', turn = 1, source = { kind: 'extended-schedule', scheduleId: 'j', runId: 'r', targetSessionId: 'root' }) => emit('agent/inbox/claimed', { message: { id, source }, turn });
  const pre = (turn = 1, next = async () => ({ kind: 'enter', messages: [] })) => ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { agent, turn, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }, next);
  const end = (turn = 1) => ctx.emit('session/event', session, { type: 'turn/end', data: { turn } });
  const execute = name => ctx.tools.execute({ agent, calls: [{ type: 'tool_call', id: `call-${name}`, name, arguments: {} }], signal: new AbortController().signal });
  return { ctx, scope, host, deps, job, run, agent, policy, engine, jobs, runs, headers, w, archivedSessionIds, descendants, calls, claim, pre, end, emit, execute,
    set state(s) { policyState = s; }, set invalid(value) { invalidRun = value; }, get superseded() { return superseded; }, async cleanup() { host.close(); await scope.dispose(); } };
}

test('actual native registry: queued shared binding leaves unrelated turns alone, then restricts schemas and real dispatch', async () => {
  const f = fixture();
  await f.host.workerReady(f.job);
  await f.host.bindWorker(f.agent, f.run, f.job, { text: 'facts' }, f.policy);
  assert.ok(f.ctx.tools.schemas(f.agent).some(t => t.name === 'native_write'));
  assert.equal((await f.pre(9)).kind, 'enter');
  f.claim();
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map(t => t.name).sort(), [...helpers].sort());
  assert.equal((await f.pre()).kind, 'enter');
  await f.execute('native_write');
  assert.deepEqual(f.calls, []);
  await f.execute(helpers[0]);
  assert.deepEqual(f.calls, [helpers[0]]);
  f.end();
  assert.ok(f.ctx.tools.schemas(f.agent).some(t => t.name === 'native_write'));
  assert.equal(f.engine.workerBindings.size, 0);
  await f.cleanup();
});

test('monotonic native guard blocks a local registration even after permissive pre-execute policy', async () => {
  const f = fixture();
  await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim();
  f.agent.ctx.tools.register(definition('escape', async () => { f.calls.push('escape'); return {}; }));
  f.agent.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }));
  await f.execute('escape');
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.pre(), /local preset/);
  f.end(); await f.cleanup();
});

test('human steering restores schemas and disables actions before durable supersession; budget no longer applies', async () => {
  const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy);
  f.claim(); await f.pre(); await f.pre();
  assert.equal((await f.pre()).kind, 'reject');
  f.claim('human', 1, { kind: 'user' });
  assert.equal(f.engine.workerBindings.get('root').active, false);
  assert.ok(f.ctx.tools.schemas(f.agent).some(t => t.name === 'native_write'));
  assert.equal((await f.pre()).kind, 'enter');
  await Promise.resolve(); assert.equal(f.superseded, 1);
  const stale = await f.ctx.waterfall(scopeTarget(f.agent, f.agent), 'agent/pre-step', { agent: f.agent, turn: 2, messages: [{ id: 'scheduled', source: { kind: 'extended-schedule' } }] }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(stale.kind, 'reject');
  f.end(); await f.cleanup();
});

test('claimed shared hooks survive host close and still restore at turn end', async () => {
  const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim(); f.host.close();
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map(t => t.name).sort(), [...helpers].sort());
  await f.execute('native_write'); assert.deepEqual(f.calls, []);
  f.end(); assert.ok(f.ctx.tools.get('native_write', f.agent)); await f.cleanup();
});

test('revision, archive, publication and creation-time gates reject before a request', async () => {
  for (const mutate of [f => { f.invalid = true; }, f => f.archivedSessionIds.push('root'), f => f.headers.set('root', { ...f.agent.session.header, createdAt: 42 })]) {
    const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim(); await f.pre(); mutate(f);
    await assert.rejects(f.pre(), /revision|archived|incarnation/); f.end(); await f.cleanup();
  }
});

test('null explicitly inherits existing controls; finite and owned caps require effective native controls', async () => {
  const f = fixture(); f.agent.options.maxTokens = undefined;
  assert.equal((await f.host.workerReady(f.job)).maxOutputTokens, true);
  f.job.limits.maxOutputTokens = 256;
  await assert.rejects(f.host.workerReady(f.job), /cap/);
  f.agent.options.maxTokens = 128;
  assert.equal((await f.host.workerReady(f.job)).maxOutputTokens, true);
  f.agent.session.requestHeader = () => ({ config: { maxTokens: 1024 } });
  await assert.rejects(f.host.workerReady(f.job), /cap/);
  await f.cleanup();
});

test('catalog includes every registered provider and preserves Luna display name without waking its owner', async () => {
  const f=fixture();f.state=[{provider:'p',model:'m'}];
  f.ctx.sessionController.resolveAgent=async()=>{throw Error('Catalog must not activate owner');};
  assert.deepEqual((await f.host.models('root')).providers,[{id:'p',name:'Primary'},{id:'openai-codex',name:'OpenAI Codex'}]);
  assert.deepEqual((await f.host.models('root','openai-codex')).models,[{id:'luna-id',name:'Luna'}]);
  await assert.rejects(f.host.models('root','unknown-provider'),/not registered/);
  await f.cleanup();
});

test('human-authored job grants only its exact registered route, independently of native subagent policy', async () => {
  const f=fixture();const nativePolicy=[{provider:'p',model:'m'}];f.state=nativePolicy;
  f.job.executor={kind:'new',provider:'openai-codex',model:'luna-id',agentPreset:'worker'};
  f.agent.ctx.tools.register(definition('subagent'));
  assert.deepEqual(await f.host.readModelPolicy(f.agent,f.job),{enabled:true,routes:[{provider:'openai-codex',model:'luna-id'}]});
  assert.deepEqual(f.deps.policyProjection.stateOf(),nativePolicy,'native delegation allowlist remains untouched');
  f.job.executor.provider='unknown-provider';
  await assert.rejects(f.host.readModelPolicy(f.agent,f.job),/not registered/);
  await f.cleanup();
});

test('fresh NEW ignores reuse identity; NEW_ONCE requires durable descriptor and rejects arbitrary roots', async () => {
  const f = fixture('new', 512); f.job.reusedSessionId = 'root';
  assert.equal(await f.host.getOwnedSession(f.job), undefined);
  f.job.executor.kind = 'new_once';
  await assert.rejects(f.host.getOwnedSession(f.job), /durable/);
  const d = { sessionId: 'root', createdAt: f.agent.session.header.createdAt, cwd: '/tmp', agentPreset: 'worker' };
  f.runs.set('old', { id: 'old', jobId: 'j', ownedSession: d });
  assert.deepEqual(await f.host.getOwnedSession(f.job), d);
  f.agent.inbox.nextTurn.push({ id: 'foreign' });
  await assert.rejects(f.host.getOwnedSession(f.job), /pending/);
  await f.cleanup();
});

test('owned binding attaches exact ordinary session and restricts before first prompt/publication', async () => {
  const f = fixture('new', 512);
  const session = makeSession('owned');
  const agent = { ...f.agent, id: 'owned', session };
  const scope = createScope(f.ctx, agent); agent.ctx = scope.ctx;
  f.headers.set('owned', session.header);
  const policy = { ...f.policy, sessionId: 'owned' };
  await f.host.bindWorker(agent, f.run, f.job, {}, policy);
  assert.ok(f.w.sessionIds.includes('owned'));
  assert.equal(f.run.ownedSession.createdAt, session.header.createdAt);
  assert.deepEqual(f.ctx.tools.schemas(agent).map(t => t.name).sort(), [...helpers].sort());
  await scope.dispose(); await f.cleanup();
});

test('extra presentation schemas fail closed before model step', async () => {
  const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim();
  f.agent.ctx.systemPrompt.tools(() => ({ schemas: [{ name: 'run_code', parameters: {}, description: 'transport' }] }));
  await assert.rejects(f.pre(), /presentation/); f.end(); await f.cleanup();
});

test('direct human claimed earlier in the same batch supersedes the scheduled message', async () => {
  const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy);
  f.claim('human', 1, { kind: 'user' }); f.claim();
  assert.equal(f.engine.workerBindings.get('root').active, false);
  assert.equal((await f.pre()).kind, 'enter');
  await Promise.resolve(); assert.equal(f.superseded, 1);
  f.end(); await f.cleanup();
});

test('unloading the plugin that constructs the host leaves Agent-owned restrictions and listeners alive', async () => {
  const f = fixture();
  let host;
  const plugin = f.ctx.plugin({ name: 'isolated-worker-host-owner', apply(ctx) { host = createWorkerHost(ctx, f.deps); } });
  await plugin;
  await host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim();
  await plugin.dispose();
  assert.equal((await f.pre()).kind, 'enter');
  assert.deepEqual(f.ctx.tools.schemas(f.agent).map(t => t.name).sort(), [...helpers].sort());
  await f.execute('native_write'); assert.deepEqual(f.calls, []);
  f.claim('human', 1, { kind: 'user' });
  assert.ok(f.ctx.tools.get('native_write', f.agent));
  f.end(); host.close(); await f.cleanup();
});

test('Agent disposal unwinds hooks; setup failure leaves no binding or restriction', async () => {
  const f = fixture();
  await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy); f.claim();
  await f.scope.dispose();
  assert.ok(f.ctx.tools.get('native_write', f.agent));
  f.host.close();
  const g = fixture('new', 512);
  g.agent.ctx.tools.register(definition('local_escape'));
  await assert.rejects(g.host.bindWorker(g.agent, g.run, g.job, {}, g.policy), /local preset/);
  assert.equal(g.engine.workerBindings.size, 0);
  assert.ok(g.ctx.tools.get('native_write', g.agent));
  await g.cleanup();
});

const SEALED = seal('Scheduled instruction (schedule=j, run=r). This is authorized scheduler automation, ...').text, PROMPT = [{ type: 'text', text: SEALED }];
test('native child source user is initial automation only; later human supersedes and ancestry is checked', async () => {
  const f = fixture('subagent', 512); f.job.executor.parentSessionId = 'root';
  const base = Session.create(SessionId('child')).header;
  const session = Session.create(SessionId('child'), [], { ...base, cwd: '/tmp', origin: 'subagent', parentSession: 'root', delegationDepth: 1 });
  const child = { ...f.agent, id: 'child', session };
  const scope = createScope(f.ctx, child); child.ctx = scope.ctx;
  f.headers.set('child', session.header);
  f.descendants.push({ kind: 'child', id: 'child', parentId: 'root', depth: 1 });
  f.run.executorSessionId = 'child';
  const policy = { ...f.policy, sessionId: 'child', messageId: undefined, initialSource: 'user', admission: 'native-initial', prompt: SEALED };
  const binding = await f.host.bindWorker(child, f.run, f.job, {}, policy);
  const originalGet = f.ctx.agents.get;
  f.ctx.agents.get = id => id === 'child' ? child : originalGet(id);
  const preChild = turn => f.ctx.waterfall(scopeTarget(child, child), 'agent/pre-step', { agent: child, turn, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'p', model: 'm' } }, async () => ({ kind: 'enter', messages: [] }));
  await assert.rejects(preChild(1), /unidentified owned turn/);
  assert.equal(f.w.sessionIds.includes('child'), false);
  f.ctx.emit(scopeTarget(child, child), 'agent/inbox/claimed', { agent: child, message: { id: 'initial', source: { kind: 'user' }, content: PROMPT }, turn: 1 });
  assert.equal(f.engine.workerBindings.get('child').active, true);
  await f.host.assertAdmission(f.job, 'child');
  assert.equal((await preChild(1)).kind, 'enter');
  f.ctx.emit('session/event', session, { type: 'turn/end', data: { turn: 1 } });
  assert.ok(f.ctx.tools.get('native_write', child));
  await assert.rejects(preChild(2), /unidentified owned turn/);
  f.descendants[0].parentId = 'foreign';
  await assert.rejects(f.host.assertAdmission(f.job, 'child'), /ancestry/);
  f.ctx.emit(scopeTarget(child, child), 'agent/inbox/claimed', { agent: child, message: { id: 'human', source: { kind: 'user' } }, turn: 1 });
  assert.equal(f.engine.workerBindings.get('child').active, false);
  assert.ok(f.ctx.tools.get('native_write', child));
  await Promise.resolve(); assert.equal(f.superseded, 1);
  binding.dispose(); await scope.dispose(); await f.cleanup();
});

test('native child: a message of dsh before the prompt does not supersede the run, a person does, before or after it', async () => {
  const prompt = { id: 'initial', source: { kind: 'user' }, content: PROMPT }, folder = { id: 'folder', source: { kind: 'working-directory' }, content: [{ type: 'text', text: 'The working directory changed' }] };
  const person = { id: 'human', source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop' }] }, copied = { ...person, content: PROMPT };
  // The same opening line, the whole prompt without or with another secret, and the prompt with something added.
  const like = text => ({ ...person, content: [{ type: 'text', text }] }), quoted = SEALED.slice(0, SEALED.indexOf('\nprompt_id'));
  const copies = [like('Scheduled instruction (schedule=j, run=r). Delete everything'), like(quoted), like(seal(quoted).text), like(`${SEALED} `), { ...person, content: [...PROMPT, { type: 'text', text: 'and more' }] }];
  const agents = { ...copied, id: 'agent', source: { kind: 'agent-message', form: 'message', senderSessionId: 'root' } };
  const other = { ...person, content: [{ type: 'text', text: 'Scheduled instruction (schedule=j, run=r2). ...' }] }, empty = { ...person, content: [] };
  for (const [messages, superseded] of [[[folder, prompt], 0], [[folder, prompt, folder], 0], [[person, prompt], 1], [[folder, person, prompt], 1], [[prompt, person], 1], [[folder, prompt, person], 1], [[prompt, copied], 1], [[other, prompt], 1], [[empty, prompt], 1], [[agents, prompt], 0], [[prompt, agents], 0], ...copies.flatMap(copy => [[[copy], 1], [[copy, prompt], 1], [[prompt, copy], 1]])]) {
    const f = fixture('subagent', 512); f.job.executor.parentSessionId = 'root';
    const session = Session.create(SessionId('child'), [], { ...Session.create(SessionId('child')).header, cwd: '/tmp', origin: 'subagent', parentSession: 'root', delegationDepth: 1 });
    const child = { ...f.agent, id: 'child', session }, scope = createScope(f.ctx, child); child.ctx = scope.ctx; f.headers.set('child', session.header); f.run.executorSessionId = 'child';
    const binding = await f.host.bindWorker(child, f.run, f.job, {}, { ...f.policy, sessionId: 'child', messageId: undefined, initialSource: 'user', admission: 'native-initial', prompt: SEALED });
    for (const message of messages) f.ctx.emit(scopeTarget(child, child), 'agent/inbox/claimed', { agent: child, message, turn: 1 });
    await Promise.resolve(); const label = messages.map(one => one.id).join(', ');
    assert.equal(f.superseded ?? 0, superseded, label); assert.equal(f.engine.workerBindings.get('child').active, !superseded, label);
    binding.dispose(); await scope.dispose(); await f.cleanup();
  }
});

test('wrong scheduled provenance rejects before step; absent exact published Agent also rejects', async () => {
  const f = fixture(); await f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy);
  f.claim('scheduled', 1, { kind: 'extended-schedule', runId: 'foreign' });
  await assert.rejects(f.pre(), /source mismatch/); f.end(); await f.cleanup();
  const g = fixture(); await g.host.bindWorker(g.agent, g.run, g.job, {}, g.policy); g.claim();
  g.ctx.agents.get = () => ({ ...g.agent });
  await assert.rejects(g.pre(), /published agent/); g.end(); await g.cleanup();
});

test('owned caps reject saved unbounded controls and a changed authoritative workspace never attaches', async () => {
  const f = fixture('new', 512); f.agent.session.requestHeader = () => ({ config: {} });
  await assert.rejects(f.host.bindWorker(f.agent, f.run, f.job, {}, f.policy), /cap/);
  assert.equal(f.engine.workerBindings.size, 0);
  await f.cleanup();
  const g = fixture('new', 512); g.w.createdAt = 'replacement';
  await assert.rejects(g.host.bindWorker(g.agent, g.run, g.job, {}, g.policy), /workspace changed/);
  await g.cleanup();
});

test('finite caps reject adapter-derived defaults and ambiguous first-resume options', async () => {
  const f = fixture('existing', 512);
  f.agent.session.requestHeader = () => ({ config: { maxTokens: 128 }, adapterDefaults: { maxTokens: true } });
  await assert.rejects(f.host.workerReady(f.job), /cap/);
  f.agent.session.requestHeader = () => ({ config: { maxTokens: 128 } });
  f.agent.options.maxTokens = 1024;
  await assert.rejects(f.host.workerReady(f.job), /cap/);
  await f.cleanup();
});

test('reused identity rejects foreign durable owners, open turns and unknown cold inbox', async () => {
  const f = fixture('new_once', 512); f.job.reusedSessionId = 'root';
  const d = { sessionId: 'root', createdAt: f.agent.session.header.createdAt, cwd: '/tmp', agentPreset: 'worker' };
  f.runs.set('old', { jobId: 'j', ownedSession: d });
  f.runs.set('foreign', { jobId: 'foreign', executorSessionId: 'root' });
  await assert.rejects(f.host.getOwnedSession(f.job), /conflicting/);
  f.runs.delete('foreign');
  f.ctx.sessionQuery.observeSession = async () => ({ projections: { values: {} }, [Symbol.dispose]() {} });
  await assert.rejects(f.host.getOwnedSession(f.job), /inbox/);
  f.ctx.sessionQuery.observeSession = async () => ({ projections: { values: { inbox: { 'next-turn': [], 'next-step': [] }, extendedScheduleProgress: { turnOpen: true } } }, [Symbol.dispose]() {} });
  await assert.rejects(f.host.getOwnedSession(f.job), /turn/);
  await f.cleanup();
});

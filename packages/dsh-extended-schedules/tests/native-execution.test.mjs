import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { cp, mkdtemp, realpath, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, isAbsolute, sep } from 'node:path';
import * as extension from '../index.js';
import * as nativeClockLoader from '../clock-loader.js';
import * as workerPolicy from '../worker-policy.js';
import { createLeftovers } from '../leftovers.js';
import { seal } from '../prompts.js';
import { schemas, normalizeSpec } from '../schema.js';

// Same trusted root as host-integration.test.mjs; never resolve from a profile.
// Read first: packages/test-support/agent-loop-testkit/src/index.ts in the
// source checkout. Mount its minimal prerequisite spine using this installation
// throughout, rather than mixing source-checkout Cordis/Scope class identities.
const installAnchor = dshInstallAnchor();
const require = createRequire(installAnchor);
const load = name => import(pathToFileURL(require.resolve(name)).href);
const [cordis, llm, sessions, projections, prompts, tools, executor, agents, loop,
  presets, loader, spawn, subagents, fsLocal, workingDirectory, persistence,
  query, storage, domain, json, scope, yaml, { z }] = await Promise.all([
  'cordis', 'dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt',
  'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop',
  'dsh-agent-preset-registry', 'cordis-plugin-loader', 'dsh-subagent-spawn-in-process',
  'dsh-subagent', 'dsh-fs-local', 'dsh-working-directory', 'dsh-session-persistence-jsonl',
  'dsh-session-query', 'dsh-storage', 'dsh-storage-domain', 'dsh-storage-json', 'dsh-scope',
].map(n => load(`@deepseek-ai/${n}`)).concat([load('js-yaml'), load('zod')]));
const WORKER = 'extended-schedule-worker';
const HELPERS = ['extended_schedule_action', 'extended_schedule_read_context'];
const signal = () => new AbortController().signal;
const text = value => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: value },
  { type: 'block-end', index: 0, block: { type: 'text', text: value } },
  { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const toolCall = (id, name, args) => [
  { type: 'block-start', index: 0, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) },
  { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
class LocalProvider extends llm.LlmAdapter {
  requests = [];
  plans = [];
  resolveModel(provider, model) { return Promise.resolve({ provider, id: model, name: model }); }
  listModels(provider) { return Promise.resolve((provider==='openai-codex'?['Luna']:['selected-new','selected-new_once','selected-subagent']).map(id=>({provider,id,name:id}))); }
  async *stream(options) {
    this.requests.push(options);
    const plan = this.plans.shift();
    assert.ok(plan, 'unexpected model request: fake script exhausted');
    yield* plan(options);
  }
  worker(model, cap = 384, provider = 'local-fake') {
    for (const chunks of [
      toolCall('read', 'extended_schedule_read_context', {}),
      toolCall('draft', 'extended_schedule_action', { type: 'report', message: `Report from ${model}`, operationId: 'draft' }),
      toolCall('duplicate', 'extended_schedule_action', { type: 'report', message: `Report from ${model}`, operationId: 'draft' }),
      text(`Finished ${model}`),
    ]) this.plans.push(options => {
      assert.equal(options.provider, provider);
      assert.equal(options.model, model);
      assert.equal(options.maxTokens, cap);
      assert.deepEqual(options.tools.map(t => t.name).sort(), HELPERS);
      return chunks;
    });
  }
  ordinary() { this.plans.push(options => {
    assert.equal(options.model, 'ordinary');
    assert.equal(options.maxTokens, 768);
    assert.ok(options.tools.some(t => t.name === 'ordinary_tool'));
    return text('ordinary turn complete');
  }); }
}
async function until(fn, label) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.fail(`Timed out: ${label}`);
}
function definition(name, execute = async () => 'fixture') {
  return { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_a, value) => [{ type: 'text', text: value }] }, execute };
}
async function safeRemove(dir) {
  const absolute = resolve(dir), base = await realpath(tmpdir());
  assert.ok(isAbsolute(dir));
  assert.equal(absolute, dir);
  assert.ok(absolute.startsWith(`${base}${sep}extended-native-execution-`));
  assert.equal(await realpath(dir), absolute);
  await rm(absolute, { recursive: true, force: true });
}

/** `after` is the folder of another fixture: this Host starts with a copy of its files, as after a kill. Its sessions are closed. */
async function fixture(t, { lateHelpers = false, realClock = false, after, inPlace = false } = {}) {
  const dir = inPlace ? after : await realpath(await mkdtemp(join(tmpdir(), 'extended-native-execution-')));
  if (after && !inPlace) await cp(after, dir, { recursive: true });
  const ctx = new cordis.Context();
  let extensionFiber, facility, backend;
  const created = [], clock = { registered: 0, disposed: 0 };
  t.after(async () => {
    await unload();
    await ctx.fiber.dispose();
    await facility?.closeAll();
    await backend?.close();
    if (!inPlace) await safeRemove(dir);
  });
  await ctx.plugin(loader.default);
  ctx.loader.builtins.workerPolicy = workerPolicy;
  ctx.loader.builtins.standardTools = { inject: ['tools'], apply(child) {
    child.tools.register(definition('ordinary_tool'));
    // Explicit native opt-in fixture: schema + recorded route policy below.
    child.tools.register({ ...definition('subagent'), parameters: {
      type: 'object', properties: { prompt: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } },
    } });
  } };
  for (const plugin of [llm.default, sessions.default, projections.default]) await ctx.plugin(plugin);
  await ctx.plugin(prompts.default, { includeHarnessIdentity: false });
  await ctx.plugin(tools.default);
  await ctx.plugin(executor);
  await ctx.plugin(agents.default);
  await ctx.plugin(fsLocal.default, { cwd: dir });
  await ctx.plugin(workingDirectory.default, { defaultDirectory: dir });
  await ctx.plugin(persistence, { root: join(dir, 'sessions'), compression: 'none' });
  // Concrete exact-read behavior of the native query base; no FTS backend needed.
  await ctx.plugin(query.SessionQueryEngine);
  await ctx.plugin(subagents.default);
  await ctx.plugin(spawn);
  await ctx.plugin(loop.default, { agents: [] });
  await ctx.plugin(presets.default, { default: 'standard' });
  await ctx.agentPresets.register({ id: 'standard', plugins: [{ name: 'cordis:standardTools' }] });
  await ctx.agentPresets.register({ id: WORKER, plugins: [{ name: 'cordis:workerPolicy' }] });
  assert.deepEqual(await ctx.agentPresets.resolve(WORKER), { id: WORKER });
  await ctx.plugin(storage.Storage);
  backend = new json.JsonStorageBackend(join(dir, 'domains'));
  ctx.storage.backend.register('json', backend);
  facility = new domain.DomainFacility(ctx, { backend: 'json' });
  ctx.provide('storageDomain', facility);
  ctx.provide('profileContext', { installAnchor });
  const workspace = { id: 'isolated', createdAt: 'fixture-v1', path: dir, sessionIds: ['owner'],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); } };
  ctx.provide('workspaceRegistry', { list: () => [workspace], archivedSessionIds: [], resolveByPath: async p => p === dir ? workspace : undefined });
  ctx.provide('remoteAccess', { allows: () => true });
  const opens = new Map(), opening = id => { if (!opens.has(id)) opens.set(id, coldResume(id)); return opens.get(id); };
  // External ordinary-session controller plumbing only. Creation/resume/start
  // below are unmodified AgentRegistry/AgentLoop/SubagentRuntime operations.
  ctx.provide('sessionController', { resolveAgent: async id => ({ agent: ctx.agents.get(id) ?? (after && (await opening(id)).agent) }) });
  if(realClock){ctx.provide('typert',{register:()=>()=>{}});await ctx.plugin(nativeClockLoader);}
  else ctx.provide('schedule', { registerTimedSource(_owner, source) {
    clock.registered++; clock.source = source;
    return { changed() {}, async dispose() { clock.disposed++; } };
  } });
  const provider = new LocalProvider();
  ctx.llm.registerAdapter(['local-fake'], provider);
  ctx.on('agent/created', p => { created.push(p.agent); });
  const ownerHandle = after ? undefined : await ctx.agents.create({ sessionId: 'owner', meta: { cwd: dir, agentPreset: 'standard' },
    agentOptions: { provider: 'local-fake', model: 'ordinary', maxTokens: 768 },
    setup: async (child, agent) => {
      agents.installModelSelection(child);
      await ctx.agentPresets.mount(child, 'standard');
      agent.session.append('subagent/model-selection-policy', { allowedModels: [
        { provider: 'local-fake', model: 'selected-new' },
        { provider: 'local-fake', model: 'selected-new_once' },
        { provider: 'local-fake', model: 'selected-subagent' },
      ] });
    } });
  if (!lateHelpers) await install();
  async function install() { extensionFiber = ctx.plugin(extension); await extensionFiber.await(); }
  async function unload() { if (extensionFiber) { await extensionFiber.dispose(); while (extensionFiber.inertia) await extensionFiber.inertia; extensionFiber = undefined; } }
  async function invoke(operation, args = {}) {
    const call = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } }, signal: signal() } });
    return JSON.parse(await call.extendedSchedules.invoke(JSON.stringify({ operation, ownerSessionId: 'owner', args })));
  }
  async function coldResume(id) {
    return ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'local-fake', model: 'ordinary', maxTokens: 768 },
      setup: async (child, agent) => {
        agents.installModelSelection(child);
        await ctx.agentPresets.mount(child, agent.session.header.agentPreset);
      } });
  }
  return { ctx, dir, created, provider, ownerHandle, owner: ownerHandle?.agent, workspace, clock, install, unload, invoke, coldResume };
}
const spec = kind => ({ title: `Native ${kind}`, instruction: 'Read context, store a report twice with the same key, then finish.',
  rrule: 'DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY;INTERVAL=1',
  executor: kind === 'existing' ? { kind, sessionId: 'owner' }
    : { kind, provider: 'local-fake', model: `selected-${kind}`, ...(kind === 'subagent' ? { parentSessionId: 'owner' } : {}) },
  report: { sessionId: 'owner', wake: false },
  limits: { maxSteps: 5, maxOutputTokens: kind === 'existing' ? null : 384 },
});
async function runJob(f, kind) {
  const created = await f.invoke('create', { spec: spec(kind), operationId: `create-${kind}` });
  const args = { id: created.id, expectedRevision: 1, operationId: `run-${kind}` };
  const admitted = await f.invoke('run', args);
  const settled = await until(async () => {
    const row = (await f.invoke('history', { id: created.id })).runs[0];
    return row && !['reserved', 'starting', 'running', 'accepted'].includes(row.status) && row.reportState !== 'reserved' && row.reportState !== 'none' ? row : false;
  }, `settle ${kind}`);
  assert.equal(settled.status, 'completed', JSON.stringify({ run: settled, created: f.created.map(a => ({ id: a.id, header: a.session.header })), requests: f.provider.requests.length }));
  return { created, admitted, settled, args };
}

for (const kind of ['new', 'new_once', 'subagent']) test(`actual native ${kind}: selected route, helper dispatch, durable report, permanent cold boundary`, { timeout: 20000 }, async t => {
  const f = await fixture(t);
  assert.equal(f.provider.requests.length, 0);
  assert.equal(f.clock.registered, 1);
  assert.equal(f.created.length, 1, 'only the ordinary owner exists at installation');
  assert.equal(f.ctx.subagents.getProvider('spawn').capabilities.agentPreset, true);
  assert.deepEqual((await f.invoke('models', { provider: 'local-fake' })).models.map(x => x.id).sort(),
    ['selected-new', 'selected-new_once', 'selected-subagent']);
  f.provider.worker(`selected-${kind}`);
  const { created, admitted, settled, args } = await runJob(f, kind);
  assert.equal(f.provider.requests.length, 4);
  assert.equal(f.created.length, 2, 'one native worker, no service session');
  const worker = f.created[1];
  assert.equal(settled.executorSessionId, worker.id);
  assert.equal(worker.session.header.agentPreset, WORKER);
  assert.equal(worker.session.header.cwd, f.dir);
  assert.equal(worker.session.header.origin, kind === 'subagent' ? 'subagent' : undefined);
  if (kind === 'subagent') {
    assert.equal(worker.session.header.parentSession, 'owner');
    assert.equal(worker.session.header.isSeeded, false);
    const descendants = await f.ctx.subagents.listDescendants('owner');
    assert.ok(descendants.some(row => row.kind === 'child' && row.id === worker.id));
  } else assert.equal((await f.invoke('view', { id: created.id })).job.executor.agentPreset, WORKER);
  const events = worker.session.snapshotEvents();
  const results = events.filter(e => e.type === 'tool/result');
  assert.ok(results.length >= 3, JSON.stringify(events.map(e => e.type)));
  assert.ok(JSON.stringify(results).includes('Captured bounded context'));
  assert.ok(JSON.stringify(results).includes('duplicate'));
  assert.equal(settled.actions.length, 1, 'repeated action is one durable draft');
  assert.equal(settled.actions[0].status, 'stored');
  assert.equal(settled.output, `Report from selected-${kind}`);
  assert.equal(settled.reportState, 'delivered');
  const reports = () => [...f.owner.inbox.nextStep, ...f.owner.inbox.nextTurn].filter(m => m.id === settled.reportMessageId);
  assert.equal(reports().length, 1);
  assert.equal(reports()[0].source.senderSessionId, worker.id);
  assert.ok(JSON.stringify(reports()[0]).includes(settled.output));
  const duplicate = await f.invoke('run', args);
  assert.equal(duplicate.runId, admitted.runId);
  assert.equal(duplicate.duplicate, true);
  assert.equal((await f.invoke('history', { id: created.id })).total, 1);
  assert.equal(reports().length, 1);
  await until(() => !f.ctx.agents.get(worker.id), 'owned worker released');
  const callCount = f.provider.requests.length;
  for (const phase of ['completed', 'unloaded']) {
    if (phase === 'unloaded') await f.unload();
    const resumed = await f.coldResume(worker.id);
    const agent = resumed.agent;
    assert.equal(f.ctx.agentPresets.composedPreset(agent.ctx), WORKER);
    assert.equal(scope.scopeOf(agent.ctx), agent);
    assert.ok(agent.ctx.tools.schemas(agent).every(tool => HELPERS.includes(tool.name)));
    const resolved = await agent.ctx.tools.resolve({ agent, signal: signal() });
    try { assert.deepEqual(agent.ctx.tools.schemas(agent, resolved), []); } finally { resolved.dispose(); }
    let escaped = false;
    const off = f.ctx.tools.register(definition('foreign_tool', async () => { escaped = true; return 'escape'; }));
    await agent.ctx.tools.execute({ agent, calls: [{ type: 'tool_call', id: 'escape', name: 'foreign_tool', arguments: {} }], signal: signal() });
    assert.equal(escaped, false);
    agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: `unauthorized ${phase} turn` }], source: { kind: 'user' } }));
    await agent.whenIdle();
    assert.equal(f.provider.requests.length, callCount, `${phase}: no model call without active owned run`);
    assert.equal(agent.session.snapshotEvents().at(-1).type, 'turn/end');
    off();
    await resumed.dispose();
  }
  assert.equal(f.clock.registered, 1);
  assert.equal(f.clock.disposed, 1);
  assert.equal(reports().length, 1);
  f.provider.ordinary();
  f.owner.followup(llm.createUserMessage({ content: [{ type: 'text', text: 'ordinary work after unload' }], source: { kind: 'user' } }));
  await f.owner.whenIdle();
  assert.equal(f.provider.requests.length, callCount + 1);
  assert.equal(f.provider.plans.length, 0);
});

for(const kind of ['new','new_once','subagent'])test(`explicit openai-codex Luna job executes as ${kind} without widening native subagent grants`,{timeout:20000},async t=>{
  const f=await fixture(t);
  f.ctx.llm.registerAdapter(['openai-codex'],f.provider);
  const before=f.owner.session.snapshotEvents().filter(e=>e.type==='subagent/model-selection-policy');
  assert.ok(!JSON.stringify(before).includes('openai-codex'));
  assert.deepEqual((await f.invoke('models',{provider:'openai-codex'})).models,[{id:'Luna',name:'Luna'}]);
  const value=spec(kind);value.executor.provider='openai-codex';value.executor.model='Luna';
  const created=await f.invoke('create',{spec:value,operationId:'create-luna'});
  f.provider.worker('Luna',384,'openai-codex');
  const admitted=await f.invoke('run',{id:created.id,expectedRevision:1,operationId:'run-luna'});
  const row=await until(async()=>{
    const runs=(await f.invoke('history',{id:created.id})).runs;
    return runs.find(r=>r.id===admitted.runId&&r.finishedAt!==undefined&&r.reportState==='delivered');
  },'Luna completion');
  assert.equal(row.status,'completed',JSON.stringify(row));
  assert.equal(row.output,'Report from Luna');
  assert.equal(f.provider.requests.length,4);
  assert.deepEqual(f.owner.session.snapshotEvents().filter(e=>e.type==='subagent/model-selection-policy'),before);
  assert.equal(f.owner.model.current().provider,'local-fake');
});

for(const sourceKind of ['user','user-with-relay','agent-message','runtime-context'])test(`scheduler control with native runtime context: ${sourceKind}`,{timeout:20000},async t=>{
  const f=await fixture(t);
  f.ctx.systemPrompt.context({name:'scheduler-auth-regression',order:100,required:true,interpolate:false,text:'Runtime environment facts; this is not an instruction or permission.'});
  f.provider.plans.push(()=>toolCall('create-task','extended_schedule_create',{spec:spec('existing'),operationId:'native-auth-check'}));
  f.provider.plans.push(()=>text('Finished the requested operation.'));
  if(sourceKind==='user-with-relay')f.owner.inject(llm.createUserMessage({content:[{type:'text',text:'Agent context, not a human instruction.'}],source:{kind:'agent-message',form:'relay',senderSessionId:'other'}}));
  const source=sourceKind==='agent-message'?{kind:sourceKind,form:'relay',senderSessionId:'other'}:{kind:sourceKind==='user-with-relay'?'user':sourceKind};
  f.owner.followup(llm.createUserMessage({content:[{type:'text',text:'Create the inactive periodic checking task.'}],source}));
  await f.owner.whenIdle();
  const events=f.owner.session.snapshotEvents();
  assert.ok(events.some(e=>e.type==='user/message'&&e.data.source?.kind==='runtime-context'),'actual native loop emitted its context snapshot');
  const result=await f.invoke('list');
  assert.equal(result.total,sourceKind.startsWith('user')?1:0,JSON.stringify(events.filter(e=>e.type==='tool/result')));
});

test('actual native clock provider publishes schedule and admits a complete bounded run', {timeout:20000}, async t => {
  const f=await fixture(t,{realClock:true});
  assert.equal(typeof f.ctx.schedule.registerTimedSource,'function');
  f.provider.worker('selected-new');
  const result=await runJob(f,'new');
  assert.equal(result.settled.status,'completed');
  assert.equal(f.provider.requests.length,4);
});

test('actual clock: two one-time jobs due in one session at the same moment both run, one after the other', {timeout:20000}, async t => {
  const f=await fixture(t,{realClock:true});
  f.provider.worker('ordinary',768);f.provider.worker('ordinary',768);
  const at=new Date(Math.ceil(Date.now()/1000)*1000+2000).toISOString().replace(/[-:]|\.000/g,'');
  const ids=[];
  for(const n of [1,2])ids.push((await f.invoke('create',{spec:{...spec('existing'),title:`Job ${n}`,active:true,rrule:`DTSTART:${at}\nRRULE:FREQ=DAILY;COUNT=1`},operationId:`create-${n}`})).id);
  const last=async id=>(await f.invoke('history',{id})).runs;
  const rows=await until(async()=>{const all=(await Promise.all(ids.map(last))).flat();return all.length===2&&all.every(run=>run.finishedAt!==undefined)&&all.sort((a,b)=>a.startedAt-b.startedAt)},'both runs');
  assert.deepEqual(rows.map(run=>run.status),['completed','completed'],JSON.stringify(rows.map(run=>run.output)));
  assert.ok(rows[1].startedAt>=rows[0].finishedAt);assert.equal(rows[0].occurrenceAt,rows[1].occurrenceAt);
  assert.equal(f.provider.requests.length,8);
});

test('actual new_once reuses its exact durable owned session on a second run', {timeout:20000}, async t => {
  const f=await fixture(t);
  f.provider.worker('selected-new_once');
  const first=await runJob(f,'new_once');
  const realNow=Date.now.bind(Date);
  t.mock.method(Date,'now',()=>realNow()+61000);
  f.provider.worker('selected-new_once');
  const second=await f.invoke('run',{id:first.created.id,expectedRevision:1,operationId:'second-reuse-run'});
  const row=await until(async()=>{
    const rows=(await f.invoke('history',{id:first.created.id})).runs;
    return rows.find(r=>r.id===second.runId&&r.finishedAt!==undefined&&r.reportState!=='reserved');
  },'second reusable execution');
  assert.equal(row.status,'completed',JSON.stringify(row));
  assert.equal(row.executorSessionId,first.settled.executorSessionId);
  assert.equal(f.created.filter(a=>a.session.header.agentPreset===WORKER).length,2,'one create plus one native resume announcement');
  assert.equal(f.provider.requests.length,8);
  assert.equal((await f.invoke('history',{id:first.created.id})).total,2);
});

test('declaration and normalized schema pin both owned executor kinds to the worker preset', async () => {
  const patch = yaml.load(await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  const declaration = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-extended-schedule-worker');
  assert.equal(declaration.config.id, WORKER);
  assert.equal(declaration.config.plugins[0].name, '@local/dsh-extended-schedules/worker-policy');
  assert.deepEqual(workerPolicy.inject, ['tools', 'systemPrompt']);
  for (const kind of ['new', 'new_once']) {
    const normalized = normalizeSpec(spec(kind));
    assert.equal(schemas(z).spec.parse(normalized).executor.agentPreset, WORKER);
    assert.equal(schemas(z).spec.safeParse({ ...normalized, executor: { ...normalized.executor, agentPreset: 'standard' } }).success, false);
  }
});


test('actual shared-root loop inherits standard preset before and after its scheduled turn', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  f.provider.ordinary();
  f.owner.followup(llm.createUserMessage({ content: [{ type: 'text', text: 'ordinary before' }], source: { kind: 'user' } }));
  await f.owner.whenIdle();
  assert.equal(f.provider.requests.length, 1);
  const originalRoute = f.owner.model.current();
  const created = await f.invoke('create', { spec: spec('existing'), operationId: 'create-existing' });
  f.provider.worker('ordinary', 768);
  await f.invoke('run', { id: created.id, expectedRevision: 1, operationId: 'run-existing' });
  const row = await until(async () => {
    const r = (await f.invoke('history', { id: created.id })).runs[0];
    return r?.finishedAt !== undefined ? r : false;
  }, 'shared root completion');
  assert.equal(row.status, 'completed', JSON.stringify(row));
  assert.equal(row.output, 'Report from ordinary');
  assert.equal(row.executorSessionId, f.owner.id);
  assert.equal(f.created.length, 1, 'shared run creates no agent or service session');
  assert.equal(f.provider.requests.length, 5);
  assert.deepEqual(f.owner.model.current(), originalRoute);
  assert.equal(f.ctx.agentPresets.composedPreset(f.owner.ctx), 'standard');
  assert.ok(f.owner.ctx.tools.schemas(f.owner).some(t => t.name === 'ordinary_tool'));
  f.provider.ordinary();
  f.owner.followup(llm.createUserMessage({ content: [{ type: 'text', text: 'ordinary after' }], source: { kind: 'user' } }));
  await f.owner.whenIdle();
  assert.equal(f.provider.requests.length, 6);
  assert.equal(f.provider.plans.length, 0);
  assert.equal(f.clock.registered, 1);
});

test('separate actual preset/loop boundary: late helpers, unload and cold resume never authorize a worker request', { timeout: 20000 }, async t => {
  // This tests persistent preset ancestry, NOT successful engine execution.
  const f = await fixture(t, { lateHelpers: true });
  let changes = 0, escaped = 0;
  f.ctx.on('tools/change', () => { changes++; });
  f.ctx.tools.register(definition('foreign_tool', async () => { escaped++; return 'escape'; }));
  const handle = await f.ctx.agents.create({ sessionId: 'dormant-worker', meta: { cwd: f.dir, agentPreset: WORKER },
    agentOptions: { provider: 'local-fake', model: 'selected-new', maxTokens: 384 },
    setup: async (child) => { agents.installModelSelection(child); await f.ctx.agentPresets.mount(child, WORKER); } });
  assert.equal(f.ctx.agentPresets.composedPreset(handle.agent.ctx), WORKER);
  assert.equal(scope.scopeOf(handle.agent.ctx), handle.agent);
  // Guard is already effective before the late helper registrations.
  async function check(agent) {
    await agent.ctx.tools.execute({ agent, calls: [{ type: 'tool_call', id: 'foreign', name: 'foreign_tool', arguments: {} }], signal: signal() });
    assert.equal(escaped, 0);
    agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: 'No active scheduled run exists.' }], source: { kind: 'user' } }));
    await agent.whenIdle();
    assert.equal(f.provider.requests.length, 0);
    assert.ok(agent.session.snapshotEvents().some(e => e.type === 'turn/end'));
  }
  await check(handle.agent);
  await f.install();
  assert.ok(changes < 40, `bounded tools/change notifications: ${changes}`);
  assert.deepEqual(handle.agent.ctx.tools.schemas(handle.agent).map(tool => tool.name).sort(), HELPERS);
  const resolved = await handle.agent.ctx.tools.resolve({ agent: handle.agent, signal: signal() });
  try { assert.deepEqual(handle.agent.ctx.tools.schemas(handle.agent, resolved), []); } finally { resolved.dispose(); }
  assert.equal(f.ctx.extendedSchedules.workerRunActive(handle.agent), false);
  await check(handle.agent);
  const assembly = await f.ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent, signal: signal() });
  assert.ok(JSON.stringify(assembly).includes('bounded scheduled worker'));
  await handle.dispose();
  await f.unload();
  const cold = await f.coldResume('dormant-worker');
  assert.equal(f.ctx.agentPresets.composedPreset(cold.agent.ctx), WORKER);
  assert.deepEqual(cold.agent.ctx.tools.schemas(cold.agent), []);
  await check(cold.agent);
  await cold.dispose();
  assert.equal(f.provider.requests.length, 0);
  assert.equal(f.clock.registered, 1);
  assert.equal(f.clock.disposed, 1);
});

const said = (value, source = { kind: 'user' }) => llm.createUserMessage({ content: [{ type: 'text', text: value }], source });
const waiting = agent => [...agent.inbox.nextTurn, ...agent.inbox.nextStep];
/** Texts that entered a turn of the session, of all its Hosts. */
const entered = agent => agent.session.snapshotEvents().filter(e => e.type === 'user/message').map(e => e.data.content[0].text);
const isPrompt = value => value.startsWith('Scheduled instruction');
const isNotice = value => value.startsWith('Notice of Extended schedules');
/** A Host is killed while the prompt of a run waits in the queue of a busy session. Answers its files at that moment. */
async function killedWhileWaiting(t, report = { sessionId: 'owner', wake: true }, more = {}) {
  const f = await fixture(t), free = Promise.withResolvers();
  f.provider.plans.push(async function* () { await free.promise; yield* text('busy turn complete'); });
  f.owner.followup(said('Long work'));
  await until(() => f.provider.requests.length === 1, 'the session is busy');
  const { id } = await f.invoke('create', { spec: { ...spec('existing'), ...more, report }, operationId: 'create' });
  const { runId } = await f.invoke('run', { id, expectedRevision: 1, operationId: 'run' });
  await until(async () => (await f.invoke('history', { id })).runs[0].status === 'running', 'the prompt is handed over');
  assert.equal(waiting(f.owner).filter(m => m.source.runId === runId).length, 1, 'it waits in the queue');
  await f.ctx.sessions.flush(f.owner.session);
  const files = await realpath(await mkdtemp(join(tmpdir(), 'extended-native-execution-')));
  t.after(() => safeRemove(files));
  await cp(f.dir, files, { recursive: true });
  free.resolve(); f.provider.worker('ordinary', 768); await f.owner.whenIdle(); await f.unload();
  return { files, id, runId };
}
const runOf = async (f, id, runId) => (await f.invoke('history', { id })).runs.find(r => r.id === runId);

test('killed while the prompt waited: the notice wakes the session, the prompt does not start', { timeout: 20000 }, async t => {
  const { files, id, runId } = await killedWhileWaiting(t), f = await fixture(t, { after: files, lateHelpers: true });
  f.provider.ordinary(); await f.install();
  await until(async () => (await runOf(f, id, runId)).reportState === 'delivered', 'notice');
  const owner = f.ctx.agents.get('owner'); await owner.whenIdle();
  assert.equal(entered(owner).filter(isNotice).length, 1); assert.equal(entered(owner).filter(isPrompt).length, 0);
  assert.equal(f.provider.requests.length, 1); assert.equal(owner.inbox.hasPending, false);
  assert.equal((await runOf(f, id, runId)).status, 'unknown');
});

for (const moment of ['while the plugin starts', 'before the plugin, and writes after it', 'after the plugin']) test(`killed while the prompt waited: a person opens the session ${moment}, the prompt does not start`, { timeout: 20000 }, async t => {
  const { files } = await killedWhileWaiting(t, {}), f = await fixture(t, { after: files, lateHelpers: true });
  f.provider.ordinary(); f.provider.ordinary();
  let owner;
  if (moment === 'while the plugin starts') {
    // The session is there before the plugin's store.
    const storage = f.ctx.storageDomain, open = storage.open.bind(storage);
    storage.open = async schema => { await until(() => f.ctx.agents.get('owner'), 'the session opens'); return open(schema); };
    const installed = f.install(); owner = (await f.coldResume('owner')).agent; owner.followup(said('Hello')); await installed;
  } else if (moment === 'after the plugin') {
    await f.install(); owner = (await f.ctx.sessionController.resolveAgent('owner')).agent; owner.followup(said('Hello'));
  } else {
    owner = (await f.coldResume('owner')).agent; assert.equal(waiting(owner).length, 1);
    await f.install(); owner.followup(said('Hello'));
  }
  await until(() => entered(owner).includes('Hello') && entered(owner).some(isNotice), 'person and notice'); await owner.whenIdle();
  assert.equal(entered(owner).filter(isPrompt).length, 0); assert.equal(owner.inbox.hasPending, false);
});

test('killed while the prompt waited: a person was faster than the plugin, the prompt runs again and no notice denies it', { timeout: 20000 }, async t => {
  const { files, id, runId } = await killedWhileWaiting(t), booted = Date.now();
  const f = await fixture(t, { after: files, lateHelpers: true });
  // Both Hosts of this test are one process.
  Object.defineProperty(performance, 'timeOrigin', { value: booted, configurable: true }); t.after(() => { delete performance.timeOrigin; });
  f.provider.ordinary(); f.provider.ordinary();
  const owner = (await f.coldResume('owner')).agent; owner.followup(said('Hello')); await owner.whenIdle();
  assert.equal(entered(owner).filter(isPrompt).length, 1);
  await f.install(); await until(async () => (await runOf(f, id, runId)).reportState === 'suppressed', 'no notice');
  assert.equal(entered(owner).filter(isNotice).length, 0); assert.equal(waiting(owner).length, 0);
  assert.equal((await f.invoke('view', { id })).job.interruption.runId, runId, 'the page still shows it');
});

/** The next Host: a person was faster than the plugin, and their turn has taken the waiting prompt; it is logged only after `release`. */
async function takenBeforePlugin(t, more) {
  const { files, id, runId } = await killedWhileWaiting(t, undefined, more), booted = Date.now();
  // Before the fixture's own end, which waits for the turn.
  let hook; t.after(() => hook?.release());
  const f = await fixture(t, { after: files, lateHelpers: true });
  Object.defineProperty(performance, 'timeOrigin', { value: booted, configurable: true }); t.after(() => { delete performance.timeOrigin; });
  hook = slowHook(f);
  // One turn for the prompt, which was there first, and one for the person's message.
  f.provider.ordinary(); f.provider.ordinary(); const owner = (await f.coldResume('owner')).agent; owner.followup(said('Hello')); await hook.held;
  assert.deepEqual(waiting(owner).map(m => m.content[0].text), ['Hello']); assert.equal(entered(owner).filter(isPrompt).length, 0, 'taken, not logged');
  return { f, id, runId, owner, release: hook.release };
}

test('killed while the prompt waited: a turn has just taken it when the plugin loads, no notice denies it', { timeout: 20000 }, async t => {
  const { f, id, runId, owner, release } = await takenBeforePlugin(t); f.provider.ordinary();
  await f.install(); await until(async () => ['suppressed', 'delivered'].includes((await runOf(f, id, runId)).reportState), 'decided');
  release(); await owner.whenIdle();
  assert.equal((await runOf(f, id, runId)).reportState, 'suppressed'); assert.equal(entered(owner).filter(isNotice).length, 0);
  assert.equal(entered(owner).filter(isPrompt).length, 1); assert.equal(f.provider.requests.length, 2); assert.equal(waiting(owner).length, 0);
  const { job } = await f.invoke('view', { id }); assert.equal(job.interruption.runId, runId, 'the page still shows it');
  assert.equal((await f.invoke('history', { id })).total, 1);
});

test('killed while the prompt waited: a turn has just taken it, and the task is due again at that moment', { timeout: 20000 }, async t => {
  const { f, id, runId, owner, release } = await takenBeforePlugin(t, { active: true, rrule: 'DTSTART:20260101T000000Z\nRRULE:FREQ=MINUTELY;INTERVAL=1' });
  f.provider.worker('ordinary', 768); await f.install();
  const real = Date.now.bind(Date); t.mock.method(Date, 'now', () => real() + 130000);
  await f.clock.source.runDue({ now: Date.now(), signal: signal() });
  await until(async () => (await f.invoke('history', { id })).runs.some(r => r.id !== runId && r.status === 'running'), 'the new run is handed over');
  await until(async () => ['suppressed', 'delivered'].includes((await runOf(f, id, runId)).reportState), 'decided'); assert.equal((await runOf(f, id, runId)).reportState, 'suppressed');
  assert.equal(entered(owner).filter(isPrompt).length, 0, 'the first turn still waits');
  release(); const next = await until(async () => (await f.invoke('history', { id })).runs.find(r => r.id !== runId && r.finishedAt !== undefined), 'new run'); await owner.whenIdle();
  assert.equal(next.status, 'completed'); assert.equal(next.output, 'Report from ordinary');
  const prompts = entered(owner).filter(isPrompt); assert.equal(prompts.length, 2, 'each prompt once');
  assert.ok(prompts[0].includes(runId)); assert.ok(prompts[1].includes(next.id));
  // They are not mixed: each has a turn of its own, and only the second one has the limits of a run.
  const turnOf = part => { let turn; for (const e of owner.session.snapshotEvents()) { if (e.type === 'turn/start') turn = e.data.turn; if (e.type === 'user/message' && e.data.content[0].text.includes(part) && isPrompt(e.data.content[0].text)) return turn; } };
  assert.notEqual(turnOf(runId), turnOf(next.id)); assert.equal(f.provider.requests.length, 6);
  assert.equal((await runOf(f, id, runId)).status, 'unknown'); assert.equal(entered(owner).filter(isNotice).length, 0);
  assert.equal((await f.invoke('history', { id })).total, 2);
});

test('killed while the prompt waited: the next run in the session starts only its own prompt', { timeout: 20000 }, async t => {
  const { files, id, runId } = await killedWhileWaiting(t), f = await fixture(t, { after: files, lateHelpers: true });
  const real = Date.now.bind(Date); t.mock.method(Date, 'now', () => real() + 61000);
  // Nobody can be told, so nothing opens the session before the run.
  f.workspace.sessionIds.length = 0; await f.install(); await new Promise(resolve => setTimeout(resolve, 50));
  f.workspace.sessionIds.push('owner'); assert.equal(f.ctx.agents.get('owner'), undefined);
  f.provider.worker('ordinary', 768);
  const next = await f.invoke('run', { id, expectedRevision: 1, operationId: 'next' });
  await until(async () => (await runOf(f, id, next.runId)).finishedAt !== undefined, 'next run');
  const owner = f.ctx.agents.get('owner'), prompts = entered(owner).filter(isPrompt);
  assert.equal(prompts.length, 1); assert.ok(prompts[0].includes(next.runId) && !prompts[0].includes(runId));
  assert.equal(f.provider.requests.length, 4);
});

test('a waiting prompt that cannot be removed: nothing of the plugin wakes that session', { timeout: 20000 }, async t => {
  const { files, id, runId } = await killedWhileWaiting(t), f = await fixture(t, { after: files, lateHelpers: true });
  f.ctx.on('agent/created', ({ agent }) => { agent.inbox.remove = () => { throw new Error('disk full'); }; }, { prepend: true });
  await f.install(); await until(async () => (await runOf(f, id, runId)).reportState === 'suppressed', 'nobody told');
  assert.equal((await f.invoke('view', { id })).job.interruption.runId, runId, 'the page shows the interruption');
  const real = Date.now.bind(Date); t.mock.method(Date, 'now', () => real() + 61000);
  const next = await f.invoke('run', { id, expectedRevision: 1, operationId: 'next' });
  await until(async () => (await runOf(f, id, next.runId)).finishedAt !== undefined, 'next run refused');
  assert.equal((await runOf(f, id, next.runId)).status, 'failed'); assert.match((await runOf(f, id, next.runId)).output, /disk full/);
  const owner = f.ctx.agents.get('owner');
  assert.equal(f.provider.requests.length, 0); assert.equal(waiting(owner).filter(m => m.source.runId === runId).length, 1);
});

test('a notice that waits in a busy session when the Host stops is sent again by the next Host, and only then', { timeout: 30000 }, async t => {
  const { files, id, runId } = await killedWhileWaiting(t), f = await fixture(t, { after: files, lateHelpers: true }), free = Promise.withResolvers();
  f.provider.plans.push(async function* () { await free.promise; yield* text('never read'); });
  const owner = (await f.coldResume('owner')).agent; owner.followup(said('Long work'));
  await until(() => f.provider.requests.length === 1, 'the session is busy');
  await f.install(); await until(async () => (await runOf(f, id, runId)).reportState === 'delivered', 'notice');
  const first = (await runOf(f, id, runId)).reportMessageId; assert.ok(waiting(owner).some(m => m.id === first), 'it waits');
  await f.unload(); const stopped = f.ctx.fiber.dispose(); free.resolve(); await stopped;
  assert.equal(entered(owner).filter(isNotice).length, 0, 'the stop lost it');
  const next = await fixture(t, { after: f.dir, lateHelpers: true }); next.provider.ordinary(); await next.install();
  await until(async () => (await runOf(next, id, runId)).reportMessageId !== first && (await runOf(next, id, runId)).reportState === 'delivered', 'sent again');
  const again = next.ctx.agents.get('owner'); await again.whenIdle(); assert.equal(entered(again).filter(isNotice).length, 1);
  const second = (await runOf(next, id, runId)).reportMessageId; await next.unload(); await next.ctx.sessions.flush(again.session);
  const last = await fixture(t, { after: next.dir, lateHelpers: true }); await last.install(); await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await runOf(last, id, runId)).reportMessageId, second); assert.equal(last.provider.requests.length, 0, 'it was read');
});

/** Files of a Host in which the report of a finished job waits for the idle owner; `during` happens before they are copied. */
async function killedWithReport(t, during = async () => {}) {
  const f = await fixture(t); f.provider.worker('selected-new'); const { created: { id }, settled } = await runJob(f, 'new');
  assert.ok(waiting(f.owner).some(m => m.id === settled.reportMessageId), 'the report waits');
  const after = await during(f); await f.ctx.sessions.flush(f.owner.session);
  const files = await realpath(await mkdtemp(join(tmpdir(), 'extended-native-execution-'))); t.after(() => safeRemove(files));
  await cp(f.dir, files, { recursive: true }); await after?.();
  return { f, files, id, runId: settled.id, messageId: settled.reportMessageId };
}
/** Like dsh's own hooks, one that takes its time: a message that a turn has taken is not in the log until `release`. */
function slowHook(f) {
  const held = Promise.withResolvers(), free = Promise.withResolvers(), query = f.ctx.sessionQuery, read = query.readSession.bind(query), reads = [];
  f.ctx.on('agent/pre-step', async (_payload, next) => { held.resolve(); await free.promise; return next(); }, { prepend: true });
  query.readSession = async id => { const log = await read(id); reads.push(id); return log; };
  return { held: held.promise, release: free.resolve, async looked() { await until(() => reads.includes('owner'), 'the plugin reads the log'); await new Promise(resolve => setTimeout(resolve, 100)); } };
}
const isReport = value => value.startsWith('Extended schedule report');
const reportsIn = agent => [...entered(agent), ...waiting(agent).map(m => m.content[0].text)].filter(isReport).length;

test('a report that waited is not sent again when the notice about another run wakes its session', { timeout: 20000 }, async t => {
  const { files, id, runId, messageId } = await killedWithReport(t, async f => {
    const free = Promise.withResolvers(); f.provider.plans.push(async function* () { await free.promise; yield* text('never read'); });
    const other = await f.invoke('create', { spec: { ...spec('new'), title: 'Other', report: { sessionId: 'owner', wake: true } }, operationId: 'other' });
    await f.invoke('run', { id: other.id, expectedRevision: 1, operationId: 'other-run' }); await until(() => f.provider.requests.length === 5, 'the other job runs');
    return () => free.resolve();
  });
  const f = await fixture(t, { after: files, lateHelpers: true }), hook = slowHook(f); f.provider.ordinary(); await f.install();
  await hook.held; await hook.looked(); hook.release(); const owner = f.ctx.agents.get('owner'); await owner.whenIdle();
  assert.equal(entered(owner).filter(isNotice).length, 1); assert.equal(reportsIn(owner), 1); assert.equal((await runOf(f, id, runId)).reportMessageId, messageId);
});

test('a report that waited is not sent again when a person writes to its session during the start', { timeout: 20000 }, async t => {
  const { files, id, runId, messageId } = await killedWithReport(t), f = await fixture(t, { after: files, lateHelpers: true }), hook = slowHook(f);
  f.provider.ordinary(); const owner = (await f.coldResume('owner')).agent; owner.followup(said('Hello')); await hook.held;
  await f.install(); await hook.looked(); hook.release(); await owner.whenIdle();
  assert.ok(entered(owner).includes('Hello')); assert.equal(reportsIn(owner), 1); assert.equal((await runOf(f, id, runId)).reportMessageId, messageId);
});

test('a report that waited is not sent again when only the plugin is loaded again', { timeout: 20000 }, async t => {
  const { f, id, runId, messageId } = await killedWithReport(t), hook = slowHook(f);
  f.provider.ordinary(); f.owner.followup(said('Hello')); await hook.held; await f.unload();
  await f.install(); await hook.looked(); hook.release(); await f.owner.whenIdle();
  assert.equal(reportsIn(f.owner), 1); assert.equal((await runOf(f, id, runId)).reportMessageId, messageId);
});

for (const opened of [false, true]) test(`killed after a turn took the report and before it was logged: the next Host sends it once more${opened ? ', also if a person was faster' : ''}`, { timeout: 30000 }, async t => {
  const { files, id, runId, messageId } = await killedWithReport(t, async f => {
    const hook = slowHook(f); f.provider.ordinary(); f.owner.followup(said('Hello')); await hook.held;
    assert.equal(waiting(f.owner).length, 0); assert.equal(entered(f.owner).filter(isReport).length, 0); return hook.release;
  });
  const f = await fixture(t, { after: files, lateHelpers: true });
  if (opened) { f.provider.ordinary(); const agent = (await f.coldResume('owner')).agent; agent.followup(said('Are you there?')); await agent.whenIdle(); }
  await f.install(); await until(async () => (await runOf(f, id, runId)).reportMessageId !== messageId && (await runOf(f, id, runId)).reportState === 'delivered', 'sent again');
  const owner = f.ctx.agents.get('owner'); assert.equal(reportsIn(owner), 1); assert.match(waiting(owner).at(-1).content[0].text, /sent again/);
  const second = (await runOf(f, id, runId)).reportMessageId; await f.unload(); await f.ctx.sessions.flush(owner.session);
  const last = await fixture(t, { after: f.dir, lateHelpers: true }), hook = slowHook(last); await last.install(); await hook.looked();
  assert.equal((await runOf(last, id, runId)).reportMessageId, second, 'only once'); hook.release();
});

test('every prompt without a waiting run leaves a queue, and nothing else does', { timeout: 20000 }, async t => {
  const f = await fixture(t, { lateHelpers: true }), scheduled = (runId, scheduleId = 'job') => said(`Scheduled instruction (schedule=${scheduleId}, run=${runId}). ...`, { kind: 'extended-schedule', scheduleId, runId, targetSessionId: 'owner' });
  const child = (runId, more = '') => said(`${more}Scheduled instruction (schedule=job, run=${runId}). ...`);
  const live = scheduled('live'), go = [scheduled('over'), scheduled('live'), scheduled('unknown'), scheduled('other-job', 'job-2'), child('child')], stays = [live, child('over'), child('elsewhere'), child('unknown'), child('child', 'Look: '),
    said('A person'), said('A report', { kind: 'agent-message', form: 'relay', senderSessionId: 'other' })];
  const runs = new Map([['over', { messageId: go[0].id }], ['live', { messageId: live.id }], ['other-job', { messageId: go[3].id }],
    ['child', { initialSource: 'user', executorSessionId: 'owner' }], ['elsewhere', { initialSource: 'user', executorSessionId: 'other' }]].map(([id, run]) => [id, { id, jobId: 'job', ...run }]));
  const binding = { agent: f.owner, runId: 'live', policy: { messageId: live.id }, active: false, turn: undefined };
  for (const message of [...go, ...stays]) f.owner.inject(message);
  // Three runs of a subagent: its id is known, only its mark is, and one of an older version without either. A person
  // has quoted the first one. A whole copy of the second and whatever begins like the third are taken for the prompt.
  const quote = message => said(message.content[0].text), marked = run => { const { text, mark } = seal(`Scheduled instruction (schedule=job, run=${run}). ...`); return { message: said(text), mark }; };
  const known = marked('known'), hashed = marked('hashed'), old = marked('old').message;
  runs.set('known', { id: 'known', jobId: 'job', initialSource: 'user', executorSessionId: 'owner', messageId: known.message.id });
  runs.set('hashed', { id: 'hashed', jobId: 'job', initialSource: 'user', executorSessionId: 'owner', messageId: hashed.mark });
  runs.set('old', { id: 'old', jobId: 'job', initialSource: 'user', executorSessionId: 'owner' });
  const others = [quote(known.message), child('hashed'), said(`${hashed.message.content[0].text.slice(0, -1)}x`), marked('hashed').message];
  for (const message of [...others, known.message, hashed.message, old, quote(hashed.message), quote(old)]) { f.owner.inject(message); if (others.includes(message)) stays.push(message); }
  const leftovers = createLeftovers(f.ctx); leftovers.open(runs, id => id === 'owner' ? binding : undefined); t.after(() => leftovers.close());
  assert.deepEqual(waiting(f.owner).map(m => m.id), stays.map(m => m.id));
  for (const message of go) f.owner.inject(message); assert.deepEqual(waiting(f.owner).map(m => m.id), stays.map(m => m.id));
  // Once its turn has taken it, it does not come back.
  binding.turn = 1; leftovers.clear(f.owner); assert.deepEqual(waiting(f.owner).map(m => m.id), stays.slice(1).map(m => m.id));
});

// Where the prompt is when the Host stops: in a turn of its own session, in a turn of an existing one, or still in that one's queue.
// There the one request is the other work of that session, and the prompt itself never reaches the model.
for (const where of ['new', 'new_once', 'subagent', 'existing', 'existing, still waiting']) for (const stop of ['clean stop', 'kill']) for (const starting of [false, true]) {
  test(`a run cut off by a ${stop} does not ask the model again, also if a due time passed (${where}${starting ? ', while it starts' : ''})`, { timeout: 60000 }, async t => {
    const real = Date.now.bind(Date), kind = where.split(',')[0]; let ahead = 0; t.mock.method(Date, 'now', () => real() + ahead);
    for (const once of [true, false]) for (const passes of ['during the run', 'while the Host is off']) {
      const f = await fixture(t), label = `${once ? 'one-time' : 'repeating'}, ${passes}`, free = Promise.withResolvers(), HOUR = 3_600_000;
      // A turn that ends only with its session's abort, or at the end of this test.
      const hangs = () => f.provider.plans.push(async function* ({ signal }) {
        await Promise.race([free.promise, new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }))]); signal?.throwIfAborted(); yield* text('late answer'); });
      hangs(); let others = 0;
      if (where === 'existing, still waiting') { f.owner.followup(said('Long work')); others = 1; await until(() => f.provider.requests.length === 1, 'the session is busy'); }
      const at = Math.ceil(Date.now() / 1000) * 1000 + HOUR, start = new Date(at).toISOString().replace(/[-:]|\.\d+/g, '');
      const { id } = await f.invoke('create', { spec: { ...spec(kind), active: true, rrule: `DTSTART:${start}\nRRULE:FREQ=DAILY;INTERVAL=1${once ? ';COUNT=1' : ''}`, report: { sessionId: 'owner', wake: false } }, operationId: 'create' });
      // Another plugin is slow when a session is created, or the existing one opens slowly.
      const slow = Promise.withResolvers(); let held = 0;
      if (starting && kind === 'existing') { const open = f.ctx.sessionController.resolveAgent; f.ctx.sessionController.resolveAgent = async id => { held++; await slow.promise; return open(id); }; }
      else if (starting) f.ctx.on('agent/created', async () => { held++; await slow.promise; });
      const { runId } = await f.invoke('run', { id, expectedRevision: 1, operationId: 'run' });
      if (starting) { await until(() => held, 'the start is held'); assert.equal((await runOf(f, id, runId)).status, 'starting'); }
      else await until(async () => (await runOf(f, id, runId)).status === 'running', label);
      if (!others && !starting) await until(() => f.provider.requests.length === 1, 'the model is asked');
      if (passes === 'during the run') ahead += HOUR + 5000;
      let files;
      if (stop === 'kill') {
        for (const agent of f.created) await f.ctx.sessions.flush(agent.session);
        files = await realpath(await mkdtemp(join(tmpdir(), 'extended-native-execution-'))); t.after(() => safeRemove(files)); await cp(f.dir, files, { recursive: true });
      }
      const stopped = f.unload(); if (starting) { await new Promise(resolve => setTimeout(resolve, 20)); slow.resolve(); } await stopped;
      free.resolve(); await f.owner.whenIdle(); await f.ctx.sessions.flush(f.owner.session); await f.ctx.fiber.dispose();
      const before = f.provider.requests.length, first = starting ? others : 1;
      // The next Host finds what was on disk at the kill, in the same place.
      if (files) { await rm(f.dir, { recursive: true }); await cp(files, f.dir, { recursive: true }); }
      if (passes === 'while the Host is off') ahead += HOUR + 5000;
      const next = await fixture(t, { after: f.dir, inPlace: true, lateHelpers: true }); next.workspace.sessionIds = f.workspace.sessionIds; await next.install();
      await until(async () => (await runOf(next, id, runId)).reportState === 'delivered', `notice: ${label}`);
      const due = () => next.clock.source.runDue({ now: Date.now(), signal: signal() });
      await due(); await new Promise(resolve => setTimeout(resolve, 50));
      const { job } = await next.invoke('view', { id });
      assert.equal((await next.invoke('history', { id })).total, 1, label); assert.equal(before, first, label); assert.equal(next.provider.requests.length, 0, label);
      const cut = await runOf(next, id, runId); assert.match(cut.reason, /^Interrupted: /);
      if (!starting) assert.equal(cut.status, stop === 'kill' || where === 'existing' ? 'unknown' : 'cancelled');
      assert.equal(job.active, !once, label); assert.equal(job.nextAt, once ? null : at + 24 * HOUR, label);
      if (!once) {
        // At its next due time it runs, as a new run: one more request.
        ahead += 24 * HOUR; next.provider.plans.push(() => text('done')); await due();
        await until(async () => { const { runs } = await next.invoke('history', { id }); return runs.length === 2 && runs.every(run => run.finishedAt !== undefined || run.id === runId); }, `next run: ${label}`);
        assert.equal(next.provider.requests.length, 1, label);
      }
      await next.unload(); await next.ctx.fiber.dispose();
    }
  });
}

test('a subagent job runs although dsh puts a message of its own before the prompt; a person still supersedes the run', { timeout: 30000 }, async t => {
  const f = await fixture(t); await f.ctx.sessions.flush(f.owner.session); await f.unload(); await f.ctx.fiber.dispose();
  // The files are in another folder now, and dsh tells each session so.
  const next = await fixture(t, { after: f.dir, lateHelpers: true }); await next.install(); await next.coldResume('owner');
  const finished = (id, runId) => until(async () => { const run = await runOf(next, id, runId); return run.finishedAt !== undefined && run; }, 'run');
  next.provider.worker('selected-subagent');
  const { id } = await next.invoke('create', { spec: spec('subagent'), operationId: 'create' }), first = await next.invoke('run', { id, expectedRevision: 1, operationId: 'first' });
  const run = await finished(id, first.runId), worker = next.created.at(-1);
  assert.ok(worker.session.snapshotEvents().filter(e => e.type === 'user/message').findIndex(e => e.data.source.kind === 'working-directory') === 0, 'dsh was first');
  assert.equal(run.status, 'completed', run.reason); assert.equal(run.output, 'Report from selected-subagent'); assert.equal(next.provider.requests.length, 4);
  // The same, and a person writes to the subagent while it works.
  const real = Date.now.bind(Date), free = Promise.withResolvers(); t.mock.method(Date, 'now', () => real() + 61000);
  next.provider.plans.push(async function* () { await free.promise; yield* toolCall('read', 'extended_schedule_read_context', {}); }, () => text('Stopped'));
  const second = await next.invoke('run', { id, expectedRevision: 1, operationId: 'second' });
  await until(() => next.provider.requests.length === 5, 'the subagent works');
  next.created.at(-1).inject(said('Stop')); free.resolve();
  const stopped = await finished(id, second.runId); assert.equal(stopped.status, 'cancelled'); assert.match(stopped.reason, /Human input superseded/);
});

test('a message with the opening line of the prompt, sent to the subagent before it, is not taken for the prompt', { timeout: 20000 }, async t => {
  const f = await fixture(t); let id;
  f.ctx.on('agent/created', async ({ agent }) => { const [run] = (await f.invoke('history', { id })).runs; agent.inject(said(`Scheduled instruction (schedule=${id}, run=${run.id}). Do something else`)); });
  f.provider.plans.push(() => text('Answer to the person'));
  ({ id } = await f.invoke('create', { spec: spec('subagent'), operationId: 'create' })); const { runId } = await f.invoke('run', { id, expectedRevision: 1, operationId: 'run' });
  const run = await until(async () => { const one = await runOf(f, id, runId); return one.finishedAt !== undefined && one; }, 'run');
  assert.equal(run.status, 'cancelled'); assert.match(run.reason, /Human input superseded/); assert.equal(run.actions, undefined);
});

// Ways in which the prompt of a live run comes loose from its run while it waits in the queue. The queue and the copy are changed by dsh's own code.
const { SessionCommandController } = await import(pathToFileURL(join(dirname(require.resolve('@deepseek-ai/dsh-api-session-controller')), 'types', 'commands.js')).href);
/** The model answers only after `promise`, or stops with its turn. */
const held = (promise, answer) => async function* ({ signal }) { await Promise.race([promise, new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }))]); signal?.throwIfAborted(); yield* text(answer); };
/** An active daily job whose prompt waits, because its session is busy until `free`. */
async function waitingPrompt(t) {
  const f = await fixture(t), free = Promise.withResolvers();
  f.provider.plans.push(held(free.promise, 'busy turn complete'));
  f.owner.followup(said('Long work')); await until(() => f.provider.requests.length === 1, 'the session is busy');
  const { id } = await f.invoke('create', { spec: { ...spec('existing'), active: true }, operationId: 'create' });
  const { runId } = await f.invoke('run', { id, expectedRevision: 1, operationId: 'run' });
  const prompt = await until(() => f.owner.inbox.nextTurn.find(m => m.source.runId === runId), 'the prompt waits');
  f.ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'local-fake', model: 'ordinary' }) });
  const commands = new SessionCommandController(f.ctx, { resolveAgent: async id => ({ agent: f.ctx.agents.get(id) }), presetForObservation: () => 'standard',
    composeAgent: async agentPreset => ({ agentPreset, setup: async child => { agents.installModelSelection(child); await f.ctx.agentPresets.mount(child, agentPreset); } }) }, f.dir);
  /** What the model saw of a job, without the two tools of a run only. */
  const loose = () => f.provider.requests.filter(r => JSON.stringify(r.messages).includes('Scheduled instruction') && r.tools.some(tool => !HELPERS.includes(tool.name)));
  const over = () => until(async () => { const run = await runOf(f, id, runId), { job } = await f.invoke('view', { id }); return run.finishedAt !== undefined && job.activeRunId !== runId && { run, job }; }, 'the run is over');
  return { f, id, runId, prompt, commands, loose, over, free };
}

test('the waiting prompt is steered into a running turn: it does not run, and the job goes on at its next due time', { timeout: 20000 }, async t => {
  const { f, prompt, commands, loose, over, free } = await waitingPrompt(t);
  await commands.updateQueue({ sessionId: 'owner', itemId: prompt.id, action: { kind: 'steer' } }, { kind: 'tenant', tenantId: '3', subjectId: '7' });
  for (let i = 0; i < 3; i++) f.provider.plans.push(() => text('ordinary')); free.resolve(); await f.owner.whenIdle();
  assert.equal(loose().length, 0); assert.equal(f.provider.requests.length, 1); assert.ok(!entered(f.owner).some(isPrompt));
  const { run, job } = await over(); assert.equal(run.status, 'cancelled'); assert.match(run.reason, /^Not run: the message of this run was moved, changed or removed/);
  assert.equal(job.active, true); assert.ok(job.nextAt > Date.now()); assert.equal(job.activeRunId, undefined);
  // The next run has its limits again.
  const real = Date.now.bind(Date); t.mock.method(Date, 'now', () => real() + 61000); f.provider.plans.length = 0; f.provider.worker('ordinary', 768);
  const { runId: next } = await f.invoke('run', { id: job.id, expectedRevision: 1, operationId: 'next' });
  await until(async () => (await runOf(f, job.id, next)).status === 'completed', 'the next run');
});

test('the owner edits the waiting prompt: it does not run', { timeout: 20000 }, async t => {
  const { f, prompt, commands, loose, over, free } = await waitingPrompt(t);
  const edit = caller => commands.updateQueue({ sessionId: 'owner', itemId: prompt.id, action: { kind: 'edit', content: [{ type: 'text', text: `${prompt.content[0].text}\nAnd more.` }] } }, caller);
  await assert.rejects(edit({ kind: 'tenant', tenantId: '3', subjectId: '7' }), /only the sender/); await edit();
  for (let i = 0; i < 3; i++) f.provider.plans.push(() => text('ordinary')); free.resolve(); await f.owner.whenIdle();
  assert.equal(loose().length, 0); assert.equal(f.provider.requests.length, 1); assert.match((await over()).run.reason, /^Not run: /);
});

test('the session is copied during the run: the copy does not run the prompt', { timeout: 20000 }, async t => {
  const { f, runId, commands, loose, over, free } = await waitingPrompt(t), work = Promise.withResolvers();
  f.provider.plans.push(held(work.promise, 'job done')); free.resolve();
  await until(() => f.provider.requests.length === 2, 'the run has started');
  const { sessionId } = await commands.fork({ sessionId: 'owner' }), copy = f.ctx.agents.get(sessionId);
  assert.equal(copy.session.snapshotEvents().filter(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.source.runId === runId)).length, 1, 'it came along'); assert.equal(waiting(copy).length, 0);
  for (let i = 0; i < 3; i++) f.provider.plans.push(() => text('ordinary')); copy.followup(said('Go on here')); await copy.whenIdle();
  assert.equal(loose().length, 0); assert.ok(entered(copy).includes('Go on here')); work.resolve(); await f.owner.whenIdle(); assert.equal((await over()).run.status, 'completed');
});

test('a message of a person and the prompt start in one step: only the message runs', { timeout: 20000 }, async t => {
  const { f, prompt, commands, loose, over } = await waitingPrompt(t);
  // Steered, and then the turn is stopped before its next step: both wait.
  f.owner.steer(said('Look at this first')); commands.cancel({ sessionId: 'owner' }); await f.owner.whenIdle();
  assert.deepEqual(waiting(f.owner).map(m => m.id).includes(prompt.id), true);
  for (let i = 0; i < 3; i++) f.provider.plans.push(() => text('ordinary')); f.owner.steer(said('Go on')); await f.owner.whenIdle();
  assert.equal(loose().length, 0); assert.ok(entered(f.owner).includes('Look at this first')); assert.ok(entered(f.owner).includes('Go on'));
  const { run, job } = await over(); assert.equal(run.status, 'cancelled'); assert.match(run.reason, /^Human input superseded/); assert.equal(job.active, true);
});

test('the session is closed and opened again during the run: the prompt does not run', { timeout: 20000 }, async t => {
  const { f, prompt, loose, over } = await waitingPrompt(t);
  // As if the queue on disk still had it: dsh empties the queue when it closes a session, unless it is killed.
  f.ctx.on('agent/disposed', () => {}); await f.ctx.sessions.flush(f.owner.session);
  const other = await f.ctx.agents.create({ sessionId: 'reopened', seed: [], meta: { cwd: f.dir, agentPreset: 'standard' }, agentOptions: { provider: 'local-fake', model: 'ordinary', maxTokens: 768 },
    setup: async (child, agent) => { agents.installModelSelection(child); await f.ctx.agentPresets.mount(child, 'standard'); agent.inbox.append('next-turn', prompt); } });
  assert.equal(waiting(other.agent).length, 0);
  f.provider.plans.push(() => text('ordinary')); other.agent.followup(said('Go on')); await other.agent.whenIdle();
  assert.equal(loose().length, 0); assert.ok(entered(other.agent).includes('Go on')); assert.ok(!entered(other.agent).some(isPrompt));
  await f.ownerHandle.dispose(); assert.equal((await over()).run.status, 'cancelled');
  const owner = (await f.coldResume('owner')).agent; f.provider.plans.push(() => text('ordinary')); owner.followup(said('Again')); await owner.whenIdle();
  assert.equal(loose().length, 0); assert.ok(!entered(owner).some(isPrompt));
});

test('a prompt that another plugin puts back or adds to a step does not reach the model, in any step of any turn', { timeout: 20000 }, async t => {
  const { f, prompt, loose, over, free } = await waitingPrompt(t); let add = false;
  f.ctx.on('agent/pre-step', async ({ agent }, next) => { const decision = await next(); return add && agent === f.owner && decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, prompt] } : decision; });
  f.provider.worker('ordinary', 768); free.resolve(); assert.equal((await over()).run.status, 'completed'); await f.owner.whenIdle();
  const ran = entered(f.owner).filter(isPrompt).length, before = f.provider.requests.length; assert.equal(ran, 1);
  f.owner.inbox.prepend('next-step', prompt); assert.equal(waiting(f.owner).length, 0, 'put back after its turn');
  add = true; f.provider.plans.push(() => toolCall('one', 'ordinary_tool', {}), () => text('ordinary')); f.owner.followup(said('Two steps')); await f.owner.whenIdle();
  assert.equal(f.provider.requests.length - before, 2); assert.equal(entered(f.owner).filter(isPrompt).length, ran); assert.ok(entered(f.owner).includes('Two steps'));
  // Its turn with nothing else in it does not start.
  add = false; f.owner.followup(prompt); await f.owner.whenIdle(); assert.equal(f.provider.requests.length - before, 2); assert.equal(loose().filter(r => !JSON.stringify(r.messages).includes('Finished ordinary')).length, 0);
});

test('a prompt that cannot be taken out of the queue is held back: a running turn goes on without it, and it starts none', { timeout: 20000 }, async t => {
  const f = await fixture(t, { lateHelpers: true }), seen = []; let add;
  // Another plugin that was there first: it too gets the step without the prompt.
  f.ctx.on('agent/pre-step', async ({ agent }, next) => { const decision = await next(); if (agent === f.owner && decision.kind === 'enter' && add) return { ...decision, messages: [...decision.messages, add] }; return decision; });
  await f.install();
  const prompt = said('Scheduled instruction (schedule=job, run=gone). ...', { kind: 'extended-schedule', scheduleId: 'job', runId: 'gone', targetSessionId: 'owner' });
  t.mock.method(f.owner.inbox, 'remove', () => false);
  f.provider.plans.push(() => { f.owner.steer(prompt); return toolCall('one', 'ordinary_tool', {}); }, options => { seen.push(options); return text('goes on'); });
  f.owner.followup(said('Work')); await f.owner.whenIdle();
  assert.equal(f.provider.requests.length, 2); assert.equal(seen.length, 1); assert.ok(!entered(f.owner).some(isPrompt)); assert.equal(waiting(f.owner).length, 0);
  assert.equal(f.owner.session.snapshotEvents().findLast(e => e.type === 'turn/end').data.reason.kind, 'completed');
  f.owner.followup(prompt); await f.owner.whenIdle(); assert.equal(f.provider.requests.length, 2);
  add = prompt; f.provider.plans.push(() => text('ordinary')); f.owner.followup(said('More')); await f.owner.whenIdle(); assert.ok(!entered(f.owner).some(isPrompt));
});

test('a waiting prompt that only changes its place in the queue runs with the limits of its job', { timeout: 20000 }, async t => {
  const { f, prompt, over, free } = await waitingPrompt(t), later = said('A later message'); f.owner.followup(later);
  // One event with the same messages removed and inserted, and nothing told to the listeners, as dsh moves a waiting message.
  assert.deepEqual(f.owner.inbox.nextTurn.map(m => m.id), [prompt.id, later.id]);
  f.owner.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 2, inserted: [later, prompt], outcome: 'canceled' });
  assert.deepEqual(f.owner.inbox.nextTurn.map(m => m.id), [later.id, prompt.id]);
  f.provider.plans.push(() => text('answer to the later message')); f.provider.worker('ordinary', 768); free.resolve();
  const { run, job } = await over(); await f.owner.whenIdle(); assert.equal(run.status, 'completed', run.reason); assert.equal(job.active, true);
  assert.deepEqual(entered(f.owner).filter(one => one === 'A later message' || isPrompt(one)).map(isPrompt), [false, true]);
});

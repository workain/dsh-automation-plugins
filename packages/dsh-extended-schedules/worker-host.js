import { markIn, textOf } from './prompts.js';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isAbsolute } from 'node:path';
import { realpath, stat } from 'node:fs/promises';

const TOOLS = Object.freeze(['extended_schedule_read_context', 'extended_schedule_action']);
const fail = reason => { throw new Error(`worker host: ${reason}`); };
const check = signal => signal?.throwIfAborted();
const rows = store => [...store.entries()].map(([, value]) => value);
const finiteCap = cap => Number.isSafeInteger(cap) && cap > 0;

/** Host-only adapter. All callbacks are registered on the native Agent's owner. */
export function createWorkerHost(ctx, { engine, authority, jobs, runs, policyProjection, native = {} }) {
  for (const name of ['checkRun', 'recordUpdate', 'supersede', 'guardOf']) if (typeof engine?.[name] !== 'function') fail(`engine.${name} required`);
  if (!(engine.workerBindings instanceof Map)) fail('workerBindings Map required');
  if (typeof policyProjection?.stateOf !== 'function') fail('registered model policy projection required');
  const bindings = new Set(), identities = new Map();
  let closed = false, imports;
  async function canonical() {
    return imports ??= (async () => {
      const names = { scopeOf: '@deepseek-ai/dsh-scope', Context: '@deepseek-ai/cordis', ToolsService: '@deepseek-ai/dsh-tools' };
      const result = { ...native }, modules = new Map();
      for (const [name, pkg] of Object.entries(names)) {
        if (result[name]) continue;
        const anchor = ctx.profileContext?.installAnchor;
        if (typeof anchor !== 'string' || !isAbsolute(anchor)) fail('trusted absolute installAnchor or canonical native imports required');
        if (!modules.has(pkg)) modules.set(pkg, import(pathToFileURL(createRequire(anchor).resolve(pkg)).href));
        result[name] = (await modules.get(pkg))[name];
      }
      return result;
    })();
  }
  function open(signal) { check(signal); if (closed) fail('closed'); }
  async function header(id, signal) {
    check(signal);
    const found = await ctx.sessionQuery.filterSessions([{ kind: 'id', values: [id] }], signal);
    check(signal);
    if (found.length !== 1 || found[0].header.id !== id || found[0].formatStatus === 'migration-required') fail('exact current session required');
    const h = found[0].header;
    if (!Number.isSafeInteger(h.createdAt)) fail('session creation time required');
    const previous = identities.get(id);
    if (previous !== undefined && previous !== h.createdAt) fail('session incarnation changed');
    identities.set(id, h.createdAt);
    return h;
  }
  async function assertAdmission(job, id, signal) {
    check(signal);
    const scope = await authority.scope(job, id, signal), h = await header(id, signal);
    if (h.origin === 'subagent') {
      if (!scope.descendant) fail('subagent needs verified catalog ancestry');
      const tree = await ctx.subagents.listDescendants(scope.parentSessionId, signal);
      const edge = tree.find(row => row.kind === 'child' && row.id === id);
      if (!edge || edge.parentId !== h.parentSession) fail('child header/catalog ancestry mismatch');
      // Check every ancestor's archive state and immutable header/catalog edge.
      const seen = new Set([id]);
      let parentId = edge.parentId;
      while (parentId !== scope.parentSessionId) {
        if (seen.has(parentId) || ctx.workspaceRegistry.archivedSessionIds.includes(parentId)) fail('unavailable ancestor');
        seen.add(parentId);
        const parent = await header(parentId, signal), row = tree.find(r => r.kind === 'child' && r.id === parentId);
        if (!row || parent.origin !== 'subagent' || row.parentId !== parent.parentSession) fail('unverified ancestor');
        parentId = row.parentId;
      }
      await authority.root(scope.parentSessionId, signal);
    } else if (scope.descendant) fail('catalog child must have native child origin');
    authority.workspace(job.ownerSessionId, job);
    check(signal);
    if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) fail('session archived');
    return h;
  }
  async function resolveAgent(id, signal) {
    open(signal);
    await authority.root(id, signal);
    if (typeof ctx.sessionController?.resolveAgent !== 'function') fail('ordinary session controller unavailable');
    const result = await ctx.sessionController.resolveAgent(id);
    check(signal);
    if (result.agent && (result.agent.id !== id || result.agent.session?.id !== id || result.agent.session.header.origin === 'subagent')) fail('ordinary controller identity mismatch');
    return result;
  }
  async function resolveCwd(job, parent, signal) {
    open(signal);
    await assertAdmission(job, parent.id, signal);
    const w = authority.workspace(job.ownerSessionId, job);
    if (!isAbsolute(w.path)) fail('absolute approved workspace directory required');
    const cwd = await realpath(w.path);
    if (cwd !== w.path || !(await stat(cwd)).isDirectory()) fail('workspace canonical directory changed');
    authority.workspace(job.ownerSessionId, job); check(signal);
    return cwd;
  }
  function ownedRecords(job, id) {
    return rows(runs).filter(r => r.jobId === job.id && r.ownedSession?.sessionId === id);
  }
  async function getOwnedSession(job, signal) {
    open(signal);
    // NEW is always fresh. NEW_ONCE is the only reusable executor.
    if (job.executor.kind !== 'new_once' || !job.reusedSessionId) return undefined;
    const records = ownedRecords(job, job.reusedSessionId);
    if (!records.length) fail('reused identity has no durable owned descriptor');
    const d = records[0].ownedSession;
    if (records.some(r => ['createdAt', 'cwd', 'agentPreset'].some(k => r.ownedSession[k] !== d[k]))) fail('conflicting owned descriptors');
    await assertOwnedSession(job, d, signal);
    return { ...d };
  }
  async function assertOwnedSession(job, descriptor, signal) {
    open(signal);
    const { sessionId: id, createdAt, cwd, agentPreset } = descriptor ?? {};
    if (job.executor.kind !== 'new_once' || job.reusedSessionId !== id || !Number.isSafeInteger(createdAt)) fail('not reusable scheduler identity');
    if (!ownedRecords(job, id).some(r => r.ownedSession.createdAt === createdAt && r.ownedSession.cwd === cwd && r.ownedSession.agentPreset === agentPreset)) fail('durable ownership required');
    if (rows(runs).some(r => r.jobId !== job.id && (r.ownedSession?.sessionId === id || r.executorSessionId === id)) || rows(jobs).some(j => j.id !== job.id && (j.reusedSessionId === id || j.executor?.sessionId === id))) fail('conflicting session owner');
    const h = await assertAdmission(job, id, signal);
    if (h.origin || h.isSeeded || h.parentSession || h.createdAt !== createdAt || h.cwd !== cwd || h.agentPreset !== agentPreset || agentPreset !== job.executor.agentPreset) fail('owned identity/preset/cwd changed');
    if (await realpath(cwd) !== authority.workspace(job.ownerSessionId, job).path) fail('unapproved owned directory');
    const live = ctx.agents.get(id);
    if (live && (live.status !== 'idle' || live.inbox.nextTurn.length || live.inbox.nextStep.length)) fail('owned session has active or pending work');
    if (engine.workerBindings.has(id)) fail('owned session already bound');
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, async () => []);
    if (activity.length) fail('owned session has foreign activity');
    // Cold pending input is durable, so inspect projections without reading logs.
    const observation = await ctx.sessionQuery.observeSession(id, { signal });
    try {
      const inbox = observation.projections?.values.inbox;
      if (!inbox || inbox['next-turn'].length || inbox['next-step'].length) fail('pending inbox unavailable or nonempty');
      const boundary = observation.projections?.values.extendedScheduleProgress;
      if (!boundary || boundary.turnOpen !== false) fail('owned turn is open or unknown');
    } finally { observation[Symbol.dispose](); }
    check(signal);
  }
  async function readModelPolicy(parent, job, signal) {
    open(signal);
    await assertAdmission(job, parent.id, signal);
    if (ctx.agents.get(parent.id) !== parent) fail('model policy requires exact published parent');
    const { scopeOf } = await canonical();
    if (scopeOf(parent.ctx) !== parent) fail('native agent scope required');
    // The exact route in a human-authorized job is its grant. Native subagent
    // tool policies remain unchanged and do not restrict this separate Host job.
    const { provider, model, reasoningEffort } = job.executor;
    if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model) fail('explicit scheduled model route required');
    if (!ctx.llm.listProviders().some(p => p.id === provider)) fail('scheduled provider is not registered');
    await ctx.llm.resolveCallConfig({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }, signal);
    authority.workspace(job.ownerSessionId, job);
    check(signal);
    return { enabled: true, routes: [{ provider, model }] };
  }
  async function models(ownerId, provider, signal) {
    open(signal);
    const w = authority.workspace(ownerId);
    await authority.root(ownerId, signal);
    if (provider !== undefined && (typeof provider !== 'string' || !provider || provider.length > 128)) fail('invalid provider');
    const providers = ctx.llm.listProviders().map(({ id, name }) => ({ id, name }));
    if (provider !== undefined && !providers.some(p => p.id === provider)) fail('scheduled provider is not registered');
    const models = provider === undefined ? undefined : (await ctx.llm.listModels(provider)).map(({ id, name }) => ({ id, name }));
    authority.workspace(ownerId, { workspaceId: w.id, workspaceCreatedAt: w.createdAt });
    check(signal);
    return { enabled: true, providers, ...(models === undefined ? {} : { models }) };
  }
  async function workerReady(job, signal) {
    open(signal);
    const { ToolsService } = await canonical();
    if (!(ctx.tools instanceof ToolsService) || typeof ctx.tools.guard !== 'function' || typeof ctx.tools.restrict !== 'function') fail('canonical guard-capable native Tools required');
    if (job.executor.kind !== 'existing' && !finiteCap(job.limits.maxOutputTokens)) fail('owned workers require finite output cap');
    if (job.executor.kind === 'existing' && job.limits.maxOutputTokens !== null) {
      const { agent } = await resolveAgent(job.executor.sessionId, signal);
      assertCap(agent, job.limits.maxOutputTokens, false);
    }
    return { tools: true, maxSteps: true, maxOutputTokens: true, preStepGates: true, scheduledTurn: true };
  }
  function assertCap(agent, requested, owned) {
    if (requested === null && !owned) return;
    // Once recorded, request controls override factory options on resume.
    const saved = agent?.session.requestHeader();
    const factoryCap = agent?.options.maxTokens;
    const cap = saved === undefined ? factoryCap : saved.config?.maxTokens;
    // The loop seeds controls from options until THIS loop logs its own header.
    // There is no public flag for that boundary: require both possibilities.
    if (!finiteCap(requested) || !finiteCap(factoryCap) || factoryCap > requested || !finiteCap(cap) || cap > requested || saved?.adapterDefaults?.maxTokens === true) fail('effective session output cap is unknown or exceeds requested cap');
  }
  async function bindWorker(agent, run, job, context, policy) {
    open();
    const api = await canonical(), owner = agent?.ctx, tools = owner?.tools;
    const current = engine.checkRun(run.id);
    if (current.run.id !== run.id || current.job.id !== job.id || current.job.revision !== job.revision || policy?.runId !== run.id || policy.sessionId !== agent.id || agent.session?.id !== agent.id || api.scopeOf(owner) !== agent) fail('binding identity/revision mismatch');
    if (engine.workerBindings.has(agent.id)) fail('worker already bound');
    // Cordis' public service isolation key is the same check native Service uses.
    if (!(tools instanceof api.ToolsService) || owner[api.Context.isolate]?.tools !== ctx[api.Context.isolate]?.tools || owner[api.Context.isolate]?.systemPrompt !== ctx[api.Context.isolate]?.systemPrompt) fail('alternate registry/prompt isolation unsupported');
    if (policy.scope !== (job.executor.kind === 'existing' ? 'scheduled-turn' : 'owned') || policy.maxSteps !== job.limits.maxSteps || policy.maxOutputTokens !== job.limits.maxOutputTokens || policy.tools?.length !== 2 || TOOLS.some(t => !policy.tools.includes(t))) fail('invalid worker envelope');
    const child = job.executor.kind === 'subagent';
    if (job.executor.kind === 'existing') {
      if (agent.id !== job.executor.sessionId || agent.session.header.origin === 'subagent') fail('existing ordinary target mismatch');
      const observed = await assertAdmission(job, agent.id);
      if (observed.createdAt !== agent.session.header.createdAt) fail('existing session incarnation mismatch');
    }
    if (!Number.isSafeInteger(policy.maxSteps) || policy.maxSteps < 1 || policy.maxSteps > 50) fail('invalid step bound');
    if (!child && typeof policy.messageId !== 'string') fail('identified scheduled message required');
    if (child && (typeof policy.prompt !== 'string' || !markIn(policy.prompt))) fail('sealed prompt required');
    if (child && (policy.admission !== 'native-initial' || policy.initialSource !== 'user' || agent.session.header.origin !== 'subagent' || agent.session.header.parentSession !== job.executor.parentSessionId || current.run.executorSessionId !== agent.id)) fail('reserved native child mismatch');
    if (!child && job.executor.kind !== 'existing') {
      const h = agent.session.header, cwd = await resolveCwd(job, { id: job.ownerSessionId });
      if (h.origin || h.parentSession || h.isSeeded || h.cwd !== cwd || h.agentPreset !== job.executor.agentPreset || (current.run.executorSessionId && current.run.executorSessionId !== agent.id)) fail('reserved ordinary root mismatch');
      const ownedSession = { sessionId: agent.id, createdAt: h.createdAt, cwd, agentPreset: h.agentPreset };
      if (!Number.isSafeInteger(h.createdAt)) fail('owned creation time missing');
      await engine.recordUpdate(run.id, { sessionId: agent.id, ownedSession });
      const workspace = await ctx.workspaceRegistry.resolveByPath(cwd);
      const expected = authority.workspace(job.ownerSessionId, job);
      if (!workspace || workspace.id !== expected.id || workspace.createdAt !== expected.createdAt) fail('authoritative workspace changed');
      await workspace.attachSession(agent.id);
    }
    assertCap(agent, policy.maxOutputTokens, policy.scope === 'owned');
    const helpers = new Map(TOOLS.map(name => [name, ctx.tools.get(name)]));
    if ([...helpers.values()].some(d => !d)) fail('worker helper tools unavailable');
    const binding = { agent, runId: run.id, jobId: job.id, context, active: false, policy, turn: undefined };
    // A subagent's prompt looks like a person's message, and dsh may put its own messages before it. Only the whole text
    // with its secret counts, so no other message can pass for it.
    const isPrompt = message => message.source?.kind === 'user' && textOf(message) === policy.prompt;
    let turn, humanTurn, initial = true, superseded = false, steps = 0, disposed = false, lift, activationError;
    const disposers = [];
    function restore() { binding.active = false; lift?.(); lift = undefined; }
    function schemas() {
      if (TOOLS.some(name => tools.get(name, agent) !== helpers.get(name))) fail('worker helper shadowed or removed');
      if (tools.schemas(agent).some(s => !TOOLS.includes(s.name))) fail('local preset capabilities unsupported');
    }
    function activate() {
      try { lift ??= tools.restrict({ allow: TOOLS }); schemas(); binding.active = true; }
      catch (error) { activationError = error; binding.active = false; }
    }
    function supersede() {
      superseded = true; restore();
      // Synchronous disabling precedes the engine's durable supersession.
      binding.supersession = Promise.resolve().then(() => engine.supersede(run.id));
      binding.supersession.catch(() => {});
    }
    function dispose() {
      if (disposed) return;
      disposed = true; restore();
      for (const off of disposers.splice(0).reverse()) off();
      bindings.delete(binding);
      if (engine.workerBindings.get(agent.id) === binding) engine.workerBindings.delete(agent.id);
    }
    binding.dispose = dispose;
    try {
      disposers.push(tools.guard(exec => {
        if (exec.agent !== agent || !binding.active) return;
        if (!TOOLS.includes(exec.name) || tools.get(exec.name, agent) !== helpers.get(exec.name)) return 'scheduled worker capability denied';
        try { engine.checkRun(run.id); if (ctx.agents.get(agent.id) !== agent || ctx.workspaceRegistry.archivedSessionIds.includes(agent.id)) return 'scheduled worker identity unavailable'; }
        catch { return 'scheduled worker run unavailable'; }
      }));
      disposers.push(owner.on('agent/inbox/claimed', p => {
        if (p.agent !== agent || superseded || disposed) return;
        const own = child ? initial && isPrompt(p.message) : p.message.id === policy.messageId;
        if (own) initial = false;
        if (own) {
          turn = p.turn; binding.turn = turn;
          const source = p.message.source;
          if (!child && (source?.kind !== 'extended-schedule' || source.scheduleId !== job.id || source.runId !== run.id || source.targetSessionId !== agent.id)) {
            activationError = new Error('scheduled source mismatch'); return;
          }
          if (humanTurn === turn) supersede(); else activate();
        } else if (p.message.source?.kind === 'user') {
          humanTurn = p.turn;
          if (turn === p.turn || policy.scope === 'owned') {
            turn ??= p.turn; binding.turn = turn; supersede();
          }
        }
      }));
      disposers.push(owner.on('agent/pre-step', async (p, next) => {
        if (p.agent !== agent || disposed) return next();
        if (superseded) {
          // A late scheduler delivery cannot borrow the restored human envelope.
          const messages = p.messages ?? [];
          if (policy.messageId && messages.some(m => m.id === policy.messageId) && !messages.some(m => m.source?.kind === 'user')) return { kind: 'reject' };
          return next();
        }
        if (policy.scope === 'scheduled-turn' && p.turn !== turn) return next();
        if (activationError) throw activationError;
        if (policy.scope === 'owned' && (turn === undefined || p.turn !== turn)) fail('unidentified owned turn');
        if (!binding.active) fail('worker restriction not active');
        const gate = async () => {
          check(p.signal); engine.checkRun(run.id);
          await engine.guardOf(run.id).verify(p.signal);
          if (ctx.agents.get(agent.id) !== agent) fail('worker not exact published agent');
          const observed = await assertAdmission(job, agent.id, p.signal);
          if (observed.createdAt !== agent.session.header.createdAt) fail('worker session incarnation mismatch');
          for (const targetId of new Set(job.context?.sessionIds ?? [])) await assertAdmission(job, targetId, p.signal);
          if (child || job.executor.kind !== 'existing') {
            const parentId = child ? job.executor.parentSessionId : job.ownerSessionId;
            const parent = ctx.agents.get(parentId);
            if (!parent) fail('model-policy parent unavailable');
            const routePolicy = await readModelPolicy(parent, job, p.signal);
            const routes = routePolicy.routes ?? [parent.model.current()];
            if (!routePolicy.enabled || !routes.some(r => r?.provider === p.modelSelection.provider && r?.model === p.modelSelection.model) || p.modelSelection.provider !== job.executor.provider || p.modelSelection.model !== job.executor.model) fail('model route no longer authorized');
          }
          assertCap(agent, policy.maxOutputTokens, policy.scope === 'owned'); schemas();
          engine.checkRun(run.id); check(p.signal);
        };
        await gate();
        if (steps >= policy.maxSteps) return { kind: 'reject' };
        // Public prompt assembly catches PTC run_code and extra schema providers.
        const toolSet = await tools.resolve({ agent, modelSelection: p.modelSelection, signal: p.signal });
        try {
          const assembly = await owner.systemPrompt.assemble({ agent, scope: agent, signal: p.signal, modelSelection: p.modelSelection, toolSet });
          if (assembly.tools.some(s => !TOOLS.includes(s.name))) fail('alternate tool presentation unsupported');
        } finally { toolSet.dispose(); }
        const decision = await next();
        if (superseded) return decision;
        await gate();
        if (decision.kind === 'enter') steps++;
        return decision;
      }));
      disposers.push(owner.on('session/event', (session, event) => {
        if (session === agent.session && event.type === 'turn/end' && event.data.turn === turn) {
          if (policy.scope === 'scheduled-turn') dispose(); else restore();
        }
      }));
      disposers.push(owner.on('agent/inbox/discarded', p => { if (p.agent === agent && p.message.id === policy.messageId && turn === undefined) dispose(); }));
      disposers.push(owner.on('agent/disposed', p => { if (p.agent === agent) dispose(); }));
      if (policy.scope === 'owned') { activate(); if (activationError) throw activationError; }
      engine.workerBindings.set(agent.id, binding); bindings.add(binding);
      return { dispose };
    } catch (error) { dispose(); throw error; }
  }
  function close() {
    closed = true;
    // Claimed shared turns retain Agent-owned hooks through actual settlement.
    for (const b of [...bindings]) if (b.turn === undefined) b.dispose();
  }
  return { assertAdmission, workerReady, bindWorker, resolveAgent, readModelPolicy, resolveCwd, getOwnedSession, assertOwnedSession, models, close };
}

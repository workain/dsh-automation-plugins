/** Fail-closed host policy seam. No catalog entry constitutes authorization. */
export const WORKER_PRESET = 'extended-schedule-worker';
export const WORKER_TOOLS = Object.freeze(['extended_schedule_read_context', 'extended_schedule_action']);
export function required(deps, name) {
  if (typeof deps[name] !== 'function') throw new Error(`executor requires deps.${name}`);
  return deps[name];
}
export function checkSignal(signal) { signal?.throwIfAborted(); }
export function validateJob(job) {
  const ranges = { timeoutSeconds: [30, 3600], maxSteps: [1, 50], maxOutputTokens: [128, 8192], cooldownSeconds: [60, 3600] };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    // Only a shared ordinary root may explicitly inherit its current controls.
    // Owned roots/children always need a finite scheduler-enforced output cap.
    if (key === 'maxOutputTokens' && job.executor?.kind === 'existing' && job.limits?.[key] === null) continue;
    if (!Number.isSafeInteger(job.limits?.[key]) || job.limits[key] < min || job.limits[key] > max) throw new Error(`invalid limits.${key}`);
  }
  if (!['existing', 'new', 'new_once', 'subagent'].includes(job.executor?.kind)) throw new Error('unsupported executor kind');
  if (!job.id || !job.ownerSessionId || typeof job.instruction !== 'string') throw new Error('invalid job identity/instruction');
  if (job.actions !== undefined && (!Array.isArray(job.actions) || job.actions.some(x => !['report', 'ping', 'correct'].includes(x)))) throw new Error('invalid actions');
  if (job.executor.kind === 'existing') {
    if (!job.executor.sessionId) throw new Error('existing executor requires sessionId');
    for (const key of ['provider', 'model', 'reasoningEffort']) if (job.executor[key] !== undefined) throw new Error('existing executor cannot override model');
  } else {
    for (const key of ['provider', 'model']) if (typeof job.executor[key] !== 'string' || !job.executor[key]) throw new Error(`explicit ${key} required`);
    if (job.executor.reasoningEffort !== undefined && (typeof job.executor.reasoningEffort !== 'string' || !job.executor.reasoningEffort)) throw new Error('invalid reasoningEffort');
    if (job.executor.kind !== 'subagent' && !job.executor.agentPreset) throw new Error('owned root requires explicit agentPreset');
    if (job.executor.kind === 'subagent' && !job.executor.parentSessionId) throw new Error('subagent requires parentSessionId');
  }
}
export async function admission(deps, job, sessionId, signal) {
  checkSignal(signal);
  await required(deps, 'assertScope')(job, sessionId, signal);
  // Must check identity, origin, archive/ancestry and register pre-step gates.
  await required(deps, 'assertAdmission')(job, sessionId, signal);
  checkSignal(signal);
}
export async function workerPolicy(deps, job, signal) {
  required(deps, 'bindWorker');
  const capabilities = await required(deps, 'workerReady')(job, signal);
  for (const key of ['tools', 'maxSteps', 'maxOutputTokens', 'preStepGates', ...(job.executor.kind === 'existing' ? ['scheduledTurn'] : [])]) {
    if (capabilities?.[key] !== true) throw new Error(`unsupported worker restriction: ${key}`);
  }
  checkSignal(signal);
}
/** Mirrors tool-subagent explicit selection: enabled opt-in, exact allowlist,
 * absent recorded policy => parent's route only; omitted effort => model default.
 * readModelPolicy must read the registered subagentModelSelectionPolicy projection.
 */
export async function authorizedRoute(ctx, deps, job, parent, signal) {
  const policy = await required(deps, 'readModelPolicy')(parent, job, signal);
  if (policy?.enabled !== true) throw new Error('explicit model selection is disabled');
  const current = parent.session.requestHeader?.()?.config;
  const parentOptions = current ?? parent.options;
  const { provider, model, reasoningEffort } = job.executor;
  if (policy.routes !== undefined && (!Array.isArray(policy.routes) || policy.routes.some(r => typeof r?.provider !== 'string' || !r.provider || typeof r?.model !== 'string' || !r.model))) throw new Error('invalid model policy');
  const allowed = policy.routes === undefined
    ? provider === parentOptions?.provider && model === parentOptions?.model
    : policy.routes.some(route => route.provider === provider && route.model === model);
  if (!allowed) throw new Error(`LLM route ${provider}/${model} is not allowed for this Session`);
  const options = { provider, model, reasoningEffort, maxTokens: job.limits.maxOutputTokens };
  await ctx.llm.resolveCallConfig({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }, signal);
  checkSignal(signal);
  return options;
}
export function envelope(job, run, context, extra = {}) {
  return Object.freeze({ scope: job.executor.kind === 'existing' ? 'scheduled-turn' : 'owned', runId: run.id,
    tools: WORKER_TOOLS, actions: Object.freeze([...(job.actions ?? ['report'])]),
    maxSteps: job.limits.maxSteps, maxOutputTokens: job.limits.maxOutputTokens,
    context, ...extra });
}

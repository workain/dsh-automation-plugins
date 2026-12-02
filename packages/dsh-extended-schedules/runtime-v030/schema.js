import {WORKER_PRESET} from './policies.js'

export function schemas(z) {
  const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
  const bounded = (max = 8000) => z.string().min(1).max(max)
  const route = { provider: bounded(128), model: bounded(256), reasoningEffort: bounded(128).optional() }
  const executor = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('existing'), sessionId: id }).strict(),
    z.object({ kind: z.literal('new'), agentPreset: z.literal(WORKER_PRESET), ...route }).strict(),
    z.object({ kind: z.literal('new_once'), agentPreset: z.literal(WORKER_PRESET), ...route }).strict(),
    z.object({ kind: z.literal('subagent'), parentSessionId: id, ...route }).strict(),
  ])
  const context = z.object({ sessionIds: z.array(id).max(32), maxEvents: z.number().int().min(1).max(100), maxChars: z.number().int().min(1000).max(24000) }).strict()
  const report = z.object({ sessionId: id.optional(), wake: z.boolean() }).strict()
  const limits = z.object({ timeoutSeconds: z.number().int().min(30).max(3600), maxSteps: z.number().int().min(1).max(50),
    maxOutputTokens: z.number().int().min(128).max(8192).nullable(), cooldownSeconds: z.number().int().min(60).max(3600) }).strict()
  const specFields = { title: bounded(120), instruction: bounded(8000), rrule: bounded(4096), active: z.boolean(), executor,
    context, report, limits, actions: z.array(z.enum(['report', 'ping', 'correct'])).min(1).max(3) }
  const spec = z.object(specFields).strict().refine(v=>v.executor.kind==='existing'||v.limits.maxOutputTokens!==null,{message:'Owned executors require a finite output token cap.'})
  const patch = z.object(Object.fromEntries(Object.entries(specFields).map(([k,v]) => [k,v.optional()]))).strict()
  const job = z.object({ ...specFields, id, workspaceId: id, workspaceCreatedAt: bounded(128), ownerSessionId: id,
    revision: z.number().int().positive(), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
    nextAt: z.number().int().nonnegative().nullable(), cursorBySession: z.record(id, z.number().int().min(-1)),
    activeRunId: id.optional(), reusedSessionId: id.optional(), lastStartedAt: z.number().int().nonnegative().optional(),
    lastIssue: z.string().max(512).optional(), deleted: z.boolean().optional(),
  }).strict().refine(v=>v.executor.kind==='existing'||v.limits.maxOutputTokens!==null,{message:'Owned executors require a finite output token cap.'})
  const run = z.object({ id, jobId: id, jobRevision: z.number().int().positive(), workspaceId: id, workspaceCreatedAt: bounded(128), ownerSessionId: id,
    trigger: z.enum(['scheduled','manual']), occurrenceAt: z.number().int().nonnegative(), startedAt: z.number().int().nonnegative(),
    deadlineAt: z.number().int().nonnegative(), status: z.enum(['reserved','starting','running','completed','failed','cancelled','timed_out','unknown']),
    finishedAt: z.number().int().nonnegative().optional(), executorSessionId: id.optional(), messageId: id.optional(),
    phase:z.literal('admitting').optional(),initialSource:z.literal('user').optional(),
    output: z.string().max(24000).optional(), reason: z.string().max(2048).optional(), deadlineHandled: z.boolean().optional(),
    cancellationDisposition: z.string().max(256).optional(), reportState: z.enum(['none','reserved','delivered','unknown','suppressed']).optional(),
    reportMessageId: id.optional(), context: z.unknown().optional(), actions: z.array(z.unknown()).max(32).optional(), usage: z.unknown().optional(),
    reportDraft: z.string().max(16000).optional(), ownedSession: z.object({sessionId:id,agentPreset:bounded(128),cwd:bounded(4096),createdAt:z.number().int().nonnegative()}).strict().optional(),
  }).strict()
  const operation = z.object({ signature: z.string().regex(/^[a-f0-9]{64}$/), ownerSessionId: id, workspaceId: id,
    kind: bounded(32), createdAt: z.number().int().nonnegative(), status: z.enum(['reserved','completed','unknown']), result: z.unknown().optional() }).strict()
  return { id, spec, patch, job, run, operation,
    domain: { name:'extended_schedules',version:1,tables:{jobs:{valueSchema:job},runs:{valueSchema:run},operations:{valueSchema:operation}} } }
}

export function normalizeSpec(input) {
  const value = structuredClone(input)
  value.active ??= false
  value.context = { sessionIds: [], maxEvents:40,maxChars:12000,...value.context }
  value.actions ??= ['report']
  value.actions = [...new Set(value.actions)]
  value.report = { wake:true,...value.report }
  value.limits = { timeoutSeconds:300,maxSteps:10,maxOutputTokens:value.executor?.kind==='existing'?null:1024,cooldownSeconds:300,...value.limits }
  if (value.executor?.kind === 'new' || value.executor?.kind === 'new_once') value.executor.agentPreset ??= WORKER_PRESET
  if (value.context?.sessionIds) value.context.sessionIds = [...new Set(value.context.sessionIds)]
  return value
}

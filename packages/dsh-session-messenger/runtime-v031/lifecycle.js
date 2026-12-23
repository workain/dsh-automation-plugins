import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { createLimitReached, createPruning, recordOfOperation } from './ledger.js'
import { validateNaming, prepareNaming, applyNaming } from './naming.js'

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const validId = value => typeof value === 'string' && ID.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = code => { throw new Error(`Session lifecycle: ${code}`) }

/** Creation/archival never prompt or change permissions; optional names use native user titles. */
export function createLifecycleService(ctx, { table, access, normalizeTitle, now = Date.now, mint = () => `session-${randomUUID()}` }) {
  let closed = false, poisoned = false, waiting = 0
  let tail = Promise.resolve()
  const archiveAdmission = new AsyncLocalStorage()
  function requireRoom(acting) {
    if (createLimitReached(table, acting)) fail('create-limit: the sessions that one request may create are used up. Stop, do not retry; say so and wait for a person.')
  }

  // The row of a created session says whom its creator acted for, so it stays as long as the session is in use.
  const prune = createPruning(table, row => row.kind === 'create' && !ctx.workspaceRegistry.archivedSessionIds.includes(row.sessionId)
    && ctx.workspaceRegistry.get(row.workspaceId)?.sessionIds.includes(row.sessionId) === true)

  function scope(exec, expected, targetId) {
    if (closed || poisoned) fail(closed ? 'plugin-unloaded' : 'storage-uncertain-reload-required')
    const sender = exec?.agent
    if (!sender || !validId(sender.id) || sender.session?.id !== sender.id || ctx.agents.get(sender.id) !== sender
      || !exec.signal || typeof exec.signal.throwIfAborted !== 'function') fail('invalid-caller')
    exec.signal.throwIfAborted()
    if (sender.session.header.origin === 'subagent') fail('root-sessions-only')
    const matches = ctx.workspaceRegistry.list().filter(w => w.sessionIds.includes(sender.id))
    if (matches.length !== 1) fail('caller-needs-one-registered-workspace')
    const w = matches[0]
    if (!validId(w.id) || typeof w.createdAt !== 'string' || w.sessionIds.length > 5000) fail('workspace-unavailable-or-over-limit')
    if (expected && (w.id !== expected.id || w.createdAt !== expected.createdAt)) fail('workspace-registration-changed')
    if (ctx.workspaceRegistry.archivedSessionIds.includes(sender.id)) fail('caller-archived')
    if (!ctx.remoteAccess.allows({ kind: 'session', id: sender.id })
      || !ctx.remoteAccess.allows({ kind: 'workspace', id: w.id })) fail('access-denied')
    if (targetId !== undefined) {
      if (targetId === sender.id) fail('self-archive-not-allowed')
      if (!w.sessionIds.includes(targetId)) fail('target-not-in-current-workspace')
      if (!ctx.remoteAccess.allows({ kind: 'session', id: targetId })) fail('access-denied')
    }
    return { sender, workspace: { id: w.id, createdAt: w.createdAt, sessionIds: [...w.sessionIds] } }
  }

  function idle(targetId) {
    const target = ctx.agents.get(targetId)
    if (!target) return
    if (target.session.header.origin === 'subagent') fail('root-sessions-only')
    if (target.status !== 'idle') fail('target-active')
    if (target.inbox.nextTurn.length || target.inbox.nextStep.length) fail('target-has-pending-input')
  }

  // Runs inside the registry's native serialized archive activity check. ALS
  // binds this validator only to our operation, never to unrelated UI archives.
  async function guardArchive({ sessionId }, next) {
    const check = archiveAdmission.getStore()
    const rest = await next()
    if (check?.sessionId === sessionId) check.validate()
    return rest
  }

  const result = (row, duplicate = false) => ({ operation: row.kind, sessionId: row.sessionId,
    workspaceId: row.workspaceId, status: row.status === 'reserved' ? 'unknown' : row.status, duplicate,
    ...(row.agentPreset ? { agentPreset: row.agentPreset } : {}), ...(row.reason ? { reason: row.reason } : {}),
    ...(row.requestedTitle === undefined ? {} : {requestedTitle:row.requestedTitle,targetGroup:row.targetGroup}),
    ...(row.title === undefined ? {} : {title:row.title,titleEventSeq:row.titleEventSeq}),
    ...(row.created === undefined ? {} : {created:row.created}),
    ...(row.kind==='create'?{naming:row.requestedTitle===undefined?'not-requested':row.status==='completed'?'confirmed':'unconfirmed'}:{}),
    note: row.status === 'completed' ? (row.kind === 'create' ? 'Created a blank session without prompting the model.' : 'Archived without deleting history or stopping running work.')
      : row.created ? 'Session was created, but requested naming/grouping or persistence is not fully confirmed. Do not create another; reuse identical arguments and operationId only to read this receipt.'
        : 'Outcome may be unknown. Reuse identical arguments and operationId only to read this receipt; do not retry with a new key.' })

  async function save(key, row) {
    try { await table.put(key, row) }
    catch { poisoned = true; fail('storage-uncertain-reload-required') }
  }

  async function archiveObservation(sessionId, signal) {
    const observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'all', signal })
    try {
      if (observation.header.id !== sessionId || observation.header.origin === 'subagent') fail('target-not-a-root-session')
      const inbox = observation.projections?.values?.inbox
      if (!inbox || !Array.isArray(inbox['next-turn']) || !Array.isArray(inbox['next-step'])) fail('target-inbox-unavailable')
      if (inbox['next-turn'].length || inbox['next-step'].length) fail('target-has-pending-input')
    } finally { observation[Symbol.dispose]() }
  }

  async function executeInner(kind, args, exec) {
    await access.prepare(scope(exec).sender, exec.signal)
    access.identify(scope(exec).sender, kind)
    const { sender, workspace } = scope(exec)
    const subject = { workspaceId: workspace.id, ...(kind === 'archive' ? { sessionId: args.sessionId } : {}) }
    // Before anything is said about the target: a session the person may not see answers like an unknown one.
    const acting = access.require(sender, kind, subject)
    if (kind === 'archive') scope(exec, workspace, args.sessionId)
    const key = hash(sender.id + '\0' + args.operationId)
    const signature = hash(JSON.stringify({ kind, target: args.sessionId ?? null, workspaceId: workspace.id, incarnation: workspace.createdAt,
      ...(args.title === undefined ? {} : {title:args.title}), ...(args.targetGroup === undefined ? {} : {targetGroup:args.targetGroup}),
      ...(args.inheritGroup === undefined ? {} : {inheritGroup:args.inheritGroup}) }))
    const old = table.get(key)
    if (old) {
      if (old.signature !== signature) fail('operation-id-reused-with-different-operation')
      return result(old, true)
    }
    try { await prune(acting.policy.limits.receiptDays, now()) }
    catch { poisoned = true; fail('storage-uncertain-reload-required') }
    if (table.size >= 10000) fail('durable-ledger-full')
    const recent = [...table.entries()].map(([, row]) => row).filter(row => row.sender === sender.id && now() - row.createdAt < 60000 && row.kind === kind)
    if (recent.length >= (kind === 'create' ? acting.policy.limits.createsPerMinute : 12)) fail('rate-limit')
    if (kind === 'create') requireRoom(acting)

    if (kind === 'archive') {
      await archiveObservation(args.sessionId, exec.signal)
      scope(exec, workspace, args.sessionId); idle(args.sessionId)
    }
    const naming = kind === 'create' ? await prepareNaming(ctx,args,sender,exec.signal,normalizeTitle) : undefined
    scope(exec,workspace)
    const sessionId = kind === 'create' ? mint() : args.sessionId
    if (!validId(sessionId) || sessionId === sender.id) fail('invalid-minted-session-id')
    if (kind === 'create') {
      const found = await ctx.sessionQuery.filterSessions([{ kind: 'id', values: [sessionId] }], exec.signal)
      if (found.length) fail('minted-session-id-already-exists')
      scope(exec, workspace)
    }
    // This check decides; the one above is only an early answer. Nothing may be awaited between here and the reservation.
    const reserving = access.require(sender, kind, subject, false)
    if (kind === 'create') requireRoom(reserving)
    let row = { kind, sender: sender.id, sessionId, workspaceId: workspace.id, incarnation: workspace.createdAt,
      signature, createdAt: now(), status: 'reserved', ...(naming ?? {}), ...recordOfOperation(reserving) }
    await save(key, row)
    try {
      scope(exec, workspace, kind === 'archive' ? sessionId : undefined)
      access.require(sender, kind, subject, false)
      if (kind === 'archive') idle(sessionId)
    } catch {
      row = { ...row, status: 'rejected', reason: 'admission-changed-before-operation' }
      await save(key, row); return result(row)
    }
    try {
      if (kind === 'create') {
        const created = await ctx.sessionController.create({ sessionId, workspaceId: workspace.id })
        // Never retry creation or adopt a different identity on an unexpected native fallback.
        if (validId(created?.sessionId)) row = { ...row, sessionId: created.sessionId }
        if (created?.sessionId !== sessionId) throw Error('native creation changed reserved identity')
        if(naming)row={...row,created:true}
        if (typeof created.agentPreset === 'string') row = { ...row, agentPreset: created.agentPreset }
        scope(exec, workspace)
        const fresh = ctx.workspaceRegistry.get(workspace.id)
        if (!fresh || fresh.createdAt !== workspace.createdAt || !fresh.sessionIds.includes(sessionId)) throw Error('workspace attachment not confirmed')
        const target = ctx.agents.get(sessionId)
        if (!target || target.session.header.origin === 'subagent' || target.status !== 'idle'
          || target.inbox.nextTurn.length || target.inbox.nextStep.length) throw Error('new session is not blank/idle')
        if (naming) {
          scope(exec,workspace,sessionId)
          const accepted = await applyNaming(ctx,sessionId,naming,exec.signal,patch=>{row={...row,...patch}})
          row={...row,...accepted}
          scope(exec,workspace,sessionId)
          if (target.status!=='idle'||target.inbox.nextTurn.length||target.inbox.nextStep.length) throw Error('new session changed during naming')
        }
        if (!await ctx.sessions.flush(target.session)) throw Error('new session persistence not acknowledged')
        if (naming) {
          scope(exec,workspace,sessionId)
          const snapshot=await ctx.sessionQuery.readTitleSnapshot(sessionId,exec.signal)
          scope(exec,workspace,sessionId)
          if(ctx.workspaceRegistry.archivedSessionIds.includes(sessionId) || target.status!=='idle' || target.inbox.nextTurn.length || target.inbox.nextStep.length) throw Error('created session no longer available/idle')
          if(ctx.agents.get(sessionId)!==target || snapshot.title?.source?.kind!=='user' || snapshot.title.title!==row.title || snapshot.title.eventSeq!==row.titleEventSeq) throw Error('persisted naming readback not confirmed')
        }
      } else {
        const validate = () => { scope(exec, workspace, sessionId); access.require(sender, kind, subject, false); idle(sessionId) }
        await archiveAdmission.run({ sessionId, validate }, () => ctx.workspaceRegistry.archiveSession(sessionId))
        scope(exec, workspace, sessionId)
        if (!ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)) throw Error('archive state not confirmed')
      }
      row = { ...row, status: 'completed' }
    } catch (error) {
      if (poisoned) fail('storage-uncertain-reload-required')
      row = { ...row, status: 'unknown', reason: 'operation-or-persistence-not-confirmed' }
    }
    await save(key, row)
    return result(row)
  }

  function execute(kind, input, exec) {
    const allowed = kind === 'create' ? ['operationId','title','targetGroup','inheritGroup'] : ['operationId', 'sessionId']
    if (!['create', 'archive'].includes(kind) || !input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !allowed.includes(key)) || !validId(input.operationId)
      || (kind === 'archive' && !validId(input.sessionId))) fail('invalid-arguments')
    if(kind==='create')validateNaming(input)
    const args = structuredClone(input)
    scope(exec)
    if (waiting >= 64) fail('operation-queue-full')
    waiting++
    const operation = tail.then(() => executeInner(kind, args, exec))
    tail = operation.catch(() => {}).finally(() => { waiting-- })
    return operation
  }
  return { execute, guardArchive, async close() { closed = true; await tail } }
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { MAX_DEPTH } from './children.js'
import { createLimitReached, createPruning, inUse, liveChildren, recordOfOperation } from './ledger.js'
import { validateNaming, prepareNaming, applyNaming } from './naming.js'

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const validId = value => typeof value === 'string' && ID.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = code => { throw new Error(`Session lifecycle: ${code}`) }
/** Too many live children. What the agent can do about it is worked out before it is told. */
class ChildLimit extends Error {}
/** How many sessions a refusal names at most. */
const NAMED = 8

/**
 * Creation/archival never prompt; optional names use native user titles. Only a child gets other permissions than the Host's
 * default: those of its creator (children.js).
 * @param maxDepth for tests of what comes after slice B7 only.
 */
export function createLifecycleService(ctx, { table, access, children, maxDepth = MAX_DEPTH, normalizeTitle, now = Date.now, mint = () => `session-${randomUUID()}` }) {
  let closed = false, poisoned = false, waiting = 0
  let tail = Promise.resolve()
  const archiveAdmission = new AsyncLocalStorage()
  function requireRoom(acting) {
    if (createLimitReached(table, acting)) fail('create-limit: the sessions that one request may create are used up. Stop, do not retry; say so and wait for a person.')
  }

  /** Where the new session stands. Without a person in the turn, leaving out `child` must not be a way around the limits. */
  function place(sender, acting, child) {
    const counted = child || !acting.person, depth = counted ? children.depthOf(sender.session) + 1 : 0
    if (depth > Math.min(acting.policy.limits.depth, maxDepth)) fail('depth-limit: a session that an agent created cannot create sessions of its own here. Stop, do not retry; say so and wait for a person.')
    if (counted && liveChildren(table, ctx.workspaceRegistry, sender.id).length >= acting.policy.limits.liveChildren) throw new ChildLimit()
    return { child, depth, counted }
  }
  /** The creator's agent preset, which decides the tools. The Host's default is never used in its place without a word. */
  async function agentPresetOf(session) {
    const presets = ctx.get('agentPresets')
    if (!presets) return undefined
    let name
    try {
      name = presets.presetForSession(session)
      if (typeof name !== 'string' || (await presets.resolve(name)).broken !== undefined) name = undefined
    } catch { name = undefined }
    return name ?? fail('agent-preset-unavailable: the agent preset of this session cannot be read or no longer works, so it cannot be passed on. Do not retry; a person can repair the preset, or start the work from a session with one that works. Say so and wait.')
  }

  // The row of a created session says whom its creator acted for, so it stays as long as the session is in use.
  const prune = createPruning(table, row => row.kind === 'create' && inUse(ctx.workspaceRegistry, row))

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
    return { sender, workspace: { id: w.id, createdAt: w.createdAt, path: w.path, sessionIds: [...w.sessionIds] } }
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
    ...(row.origin?.child ? { child: true, depth: row.origin.depth } : {}),
    ...(row.agentPreset ? { agentPreset: row.agentPreset } : {}), ...(row.reason ? { reason: row.reason } : {}),
    ...(row.requestedTitle === undefined ? {} : {requestedTitle:row.requestedTitle,targetGroup:row.targetGroup}),
    ...(row.title === undefined ? {} : {title:row.title,titleEventSeq:row.titleEventSeq}),
    ...(row.created === undefined ? {} : {created:row.created}),
    ...(row.kind==='create'?{naming:row.requestedTitle===undefined?'not-requested':row.status==='completed'?'confirmed':'unconfirmed'}:{}),
    note: row.status === 'completed' ? (row.origin?.child ? 'Created a child session without prompting the model.' : row.kind === 'create' ? 'Created a blank session without prompting the model.' : 'Archived without deleting history or stopping running work.')
      : row.reason === 'session-not-created' ? 'The Host stopped before the session was created. No session exists; a new attempt needs a new operationId.'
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

  /** Whether archive_workspace_session would take this session from this very turn, by everything that can be read without waiting. */
  function mayArchive(exec, workspace, sessionId) {
    try { scope(exec, workspace, sessionId) } catch { return false }
    return access.allows(exec.agent, 'archive', { workspaceId: workspace.id, sessionId })
  }
  /** Whether it could be archived right now: idle, nothing unread, and nothing that dsh itself calls activity. */
  async function archivable(sessionId, signal) {
    try {
      idle(sessionId)
      await archiveObservation(sessionId, signal)
      return (await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))).length === 0
    } catch { signal.throwIfAborted(); return false }
  }
  /**
   * The refusal for too many live children. It names sessions, so it names only those that this session created and that this
   * very turn may archive now; about any other it says nothing.
   */
  async function childLimit(exec) {
    const { sender, workspace } = scope(exec), { policy } = access.require(sender, 'create', { workspaceId: workspace.id }, false)
    const limit = policy.limits.liveChildren, most = Math.min(limit, NAMED)
    const own = liveChildren(table, ctx.workspaceRegistry, sender.id).filter(row => row.status !== 'reserved').map(row => row.sessionId)
    const allowed = own.filter(id => mayArchive(exec, workspace, id))
    let looked = 0, named = []
    while (looked < allowed.length && named.length < most) {
      const id = allowed[looked++]
      if (await archivable(id, exec.signal)) named.push(id)
    }
    // The people and the sessions may have changed while the logs were read.
    const still = allowed.filter(id => mayArchive(exec, workspace, id))
    named = named.filter((id) => { try { idle(id) } catch { return false } return still.includes(id) && !ctx.workspaceRegistry.archivedSessionIds.includes(id) })
    const rest = allowed.slice(looked).filter(id => still.includes(id)).length
    const start = `child-limit: this session has as many live sessions of its own as it may have (${limit}). One counts until it is archived, also when its work is done.`
    if (still.length === 0) fail(`${start} This turn may not archive any of them: a person has to archive one. Do not retry; say so and wait for a person.`)
    if (named.length === 0) fail(`${start} None that this turn may archive can be archived now: they work, or have an unread message or work in the background. Do not retry now. Once one is idle, archive_workspace_session can archive it; or say so and wait for a person.`)
    fail(`${start} To free a place, call archive_workspace_session with a new operationId and the sessionId of one whose work is done. This session created these, and they are idle: ${named.join(', ')}${rest ? ` (${rest} more not listed)` : ''}. The history stays. Then create again. If none is done, say so and wait for a person.`)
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
      ...(args.inheritGroup === undefined ? {} : {inheritGroup:args.inheritGroup}), ...(args.child ? {child:true} : {}) }))
    // The result of a creation that a stop of the Host cut off is worked out once after the start.
    if (kind === 'create') await children.settled()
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
    const child = args.child === true
    if (kind === 'create') { requireRoom(acting); place(sender, acting, child) }

    if (kind === 'archive') {
      await archiveObservation(args.sessionId, exec.signal)
      scope(exec, workspace, args.sessionId); idle(args.sessionId)
    }
    const naming = kind === 'create' ? await prepareNaming(ctx,args,sender,exec.signal,normalizeTitle) : undefined
    const agentPreset = child ? await agentPresetOf(sender.session) : undefined
    const permissions = acting => child ? children.permissionsFor(sender.session, workspace.path, acting.host) : { preset: null, sandbox: null, never: false }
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
    let origin
    if (kind === 'create') { requireRoom(reserving); origin = { ...place(sender, reserving, child), operationId: args.operationId, ...permissions(reserving) } }
    let row = { kind, sender: sender.id, sessionId, workspaceId: workspace.id, incarnation: workspace.createdAt,
      signature, createdAt: now(), status: 'reserved', ...(naming ?? {}), ...(origin ? { origin } : {}), ...recordOfOperation(reserving) }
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
        const changed = () => { row = { ...row, reason: 'permissions-changed' } }
        // The new session gets its permissions and its record while dsh opens it, before anybody else can use it.
        const created = await children.during(sessionId, changed, () => ctx.sessionController.create({ sessionId, workspaceId: workspace.id, ...(agentPreset ? { agentPreset } : {}) }))
        // Never retry creation or adopt a different identity on an unexpected native fallback.
        if (validId(created?.sessionId)) row = { ...row, sessionId: created.sessionId }
        if (created?.sessionId !== sessionId) throw Error('native creation changed reserved identity')
        if(naming||child)row={...row,created:true}
        if (typeof created.agentPreset === 'string') row = { ...row, agentPreset: created.agentPreset }
        if (agentPreset && created.agentPreset !== agentPreset) throw Error('native creation changed the agent preset')
        scope(exec, workspace)
        const fresh = ctx.workspaceRegistry.get(workspace.id)
        if (!fresh || fresh.createdAt !== workspace.createdAt || !fresh.sessionIds.includes(sessionId)) throw Error('workspace attachment not confirmed')
        const target = ctx.agents.get(sessionId)
        if (!target || target.session.header.origin === 'subagent' || target.status !== 'idle'
          || target.inbox.nextTurn.length || target.inbox.nextStep.length) throw Error('new session is not blank/idle')
        if (row.reason === undefined) await children.during(sessionId, changed, () => children.finish(target))
        if (!children.recorded(target.session)) throw Error('the origin record is missing')
        if (child) {
          if (!await ctx.sessions.flush(target.session)) throw Error('new session persistence not acknowledged')
          await children.cacheRow(target.session)
        }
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
      row = { ...row, status: 'unknown', reason: row.reason ?? 'operation-or-persistence-not-confirmed' }
    }
    await save(key, row)
    return result(row)
  }

  function execute(kind, input, exec) {
    const allowed = kind === 'create' ? ['operationId','title','targetGroup','inheritGroup','child'] : ['operationId', 'sessionId']
    if (!['create', 'archive'].includes(kind) || !input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !allowed.includes(key)) || !validId(input.operationId)
      || (kind === 'archive' && !validId(input.sessionId))) fail('invalid-arguments')
    if(kind==='create')validateNaming(input)
    if (input.child !== undefined && typeof input.child !== 'boolean') fail('invalid-arguments')
    if (input.child && input.title === undefined) fail('child-needs-title')
    const args = structuredClone(input)
    scope(exec)
    if (waiting >= 64) fail('operation-queue-full')
    waiting++
    const operation = tail.then(() => executeInner(kind, args, exec)).catch(error => error instanceof ChildLimit ? childLimit(exec) : Promise.reject(error))
    tail = operation.catch(() => {}).finally(() => { waiting-- })
    return operation
  }
  return { execute, guardArchive, async close() { closed = true; await tail } }
}

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { createLimitReached, createPruning, inUse, liveChildren, recordOfOperation } from './ledger.js'
import { validText } from './service.js'
import { causeOf } from './stopped.js'
import { createSubtree } from './subtree.js'
import { validateNaming, prepareNaming, applyNaming } from './naming.js'

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const validId = value => typeof value === 'string' && ID.test(value)
const hash = value => createHash('sha256').update(value).digest('hex')
const fail = code => { throw new Error(`Session lifecycle: ${code}`) }
/** Too many live children. What the agent can do about it is worked out before it is told. */
class ChildLimit extends Error {}
/** How many sessions a refusal names at most. */
const NAMED = 8
const PER_MINUTE = 12
/** The most ids that one call may confirm. */
const MAX_CONFIRMED = 1000
/** The row of a session that was archived with one above it. The row's signature is the key of that call, so its own key shows it. */
const keyBelow = (call, sessionId) => hash(call + '\0' + sessionId)
const callOf = ([key, row]) => row.kind === 'archive' && key === keyBelow(row.signature, row.sessionId) ? row.signature : key
/** The code of a refusal of this plugin, for a list of sessions. Anything else is a mistake and goes on. */
function codeOf(error) {
  if (error?.name === 'AbortError') throw error
  return /^Session \w+: ([a-z-]+)/.exec(error?.message)?.[1] ?? 'operation-not-confirmed'
}

/**
 * Creation without a task and archival never prompt; optional names use native user titles. Only a child and a session with a
 * task get other permissions than the Host's default: those of their creator (children.js).
 * @param tasks the first messages of the new sessions (tasks.js).
 * @param reserve runs one reservation at a time, together with those of the messages.
 */
export function createLifecycleService(ctx, { table, access, children, tasks, reserve = run => run(), normalizeTitle, now = Date.now, wait, mint = () => `session-${randomUUID()}` }) {
  let closed = false, poisoned = false, waiting = 0
  let tail = Promise.resolve()
  const archiveAdmission = new AsyncLocalStorage()
  const subtree = createSubtree(ctx, { below: children.below, wait })
  function requireRoom(acting) {
    if (createLimitReached(table, acting)) fail('create-limit: the sessions that one request may create are used up. Stop, do not retry; say so and wait for a person.')
  }

  /** When each session lately called archive_workspace_session without leaving a row, for example only to learn what works. These calls count for the limit, too. */
  const archiveLooks = new Map()
  /** Without a person, an agent stops only sessions below its own, whichever tool it uses for that. */
  function requireOwn(acting, sender, sessionId) {
    if (!acting.person && !children.below(sender.id).some(({ id }) => id === sessionId)) fail('stop-not-own: in a turn without a person, a session can only stop its own child sessions and theirs. Do not retry; say so and wait for a person.')
  }
  /** The right to stop one session as part of another call, asked right now. */
  function requireStop(sender, workspace, sessionId) {
    requireOwn(access.require(sender, 'stop', { workspaceId: workspace.id, sessionId }, false), sender, sessionId)
  }

  /** What a session that cannot have children can do instead. */
  const instead = ({ person }) => person ? 'Do not retry. Tell the person: they can ask for it in a session above this one, or have an ordinary session created here, without child.'
    : 'Stop, do not retry and do not look for a way around it. Do the work here, or tell the session that created this one what is missing; or say so and wait for a person.'
  /**
   * Where the new session stands. Without a person in the turn, leaving out `child` must not be a way around the limits.
   * @param childless why the sender may not create children (children.js).
   */
  function place(sender, acting, child, task, childless) {
    const counted = child || !acting.person, depth = counted ? children.depthOf(sender.session) + 1 : 0
    if (counted && childless === 'unclear') fail(`origin-unclear: the stored records do not say for certain who created this session, or the one that created it, so it cannot create sessions of its own. ${instead(acting)}`)
    if (counted && childless) fail(`depth-limit: the session that created this one was itself created by an agent, so this one cannot create sessions of its own. ${instead(acting)}`)
    if (depth > acting.policy.limits.depth) fail(`depth-limit: the settings of this Host allow no further level of sessions here. ${instead(acting)}`)
    if (counted && liveChildren(table, ctx.workspaceRegistry, sender.id).length >= acting.policy.limits.liveChildren) throw new ChildLimit()
    // A blank session that a person asked for does not work yet.
    if ((counted || task) && children.places.full(acting.policy.limits.runningPerHost)) fail(`running-limit: sessions that agents created work in all ${acting.policy.limits.runningPerHost} places on this Host. Nothing was created. Do not retry now; when one of them is done, the same call works. Say so and wait.`)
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
  // The row of a child also stays as long as messages between it and its parent: without it they would count as those of others.
  const prune = createPruning(table, row => row.kind === 'create' && (inUse(ctx.workspaceRegistry, row) || (row.origin?.child === true && tasks?.wrote(row.sender, row.sessionId))))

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
  // Any other archive, as on the page, is told which sessions below this one work. Our own has stopped and archived them.
  async function guardArchive({ sessionId }, next) {
    const check = archiveAdmission.getStore()
    const rest = await next()
    if (check?.sessionId === sessionId) { check.validate(); return rest }
    const below = await subtree.activityBelow(sessionId, rest)
    return below.length > 0 ? [...rest ?? [], ...below] : rest
  }

  const result = (row, duplicate = false) => ({ operation: row.kind, sessionId: row.sessionId,
    workspaceId: row.workspaceId, status: row.status === 'reserved' ? 'unknown' : row.status, duplicate,
    ...(row.origin?.child ? { child: true, depth: row.origin.depth } : {}),
    ...(row.origin?.taskMessageId ? { task: row.task ?? 'unknown', taskMessageId: row.origin.taskMessageId } : {}),
    // Only a completed creation has confirmed them.
    ...(row.origin?.sandbox && row.status !== 'rejected' ? { [row.status === 'completed' ? 'permissions' : 'plannedPermissions']: row.origin.sandbox } : {}),
    ...(row.agentPreset ? { agentPreset: row.agentPreset } : {}), ...(row.reason ? { reason: row.reason } : {}),
    ...(row.requestedTitle === undefined ? {} : {requestedTitle:row.requestedTitle,targetGroup:row.targetGroup}),
    ...(row.title === undefined ? {} : {title:row.title,titleEventSeq:row.titleEventSeq}),
    ...(row.created === undefined ? {} : {created:row.created}),
    ...(row.kind==='create'?{naming:row.requestedTitle===undefined?'not-requested':row.status==='completed'?'confirmed':'unconfirmed'}:{}),
    note: row.status === 'completed' ? (row.task === 'sent' ? 'Created the session and put the task in its inbox. That is not proof of reading or an answer: if the Host stops before the session starts on it, it waits there until the next message. An answer arrives only after your turn ends: do not wait or check for it, finish what does not depend on it and end your turn.' : row.origin?.child ? 'Created a child session without prompting the model.' : row.kind === 'create' ? 'Created a blank session without prompting the model.' : 'Archived without deleting history. This session was not working. Sessions below it, if any, went into the archive with it.')
      : row.reason === 'session-not-created' ? 'The Host stopped before the session was created. No session exists; a new attempt needs a new operationId.'
      : row.task === 'not-sent' && row.created ? 'The session exists, but it did not get its task and will not get it later. Do not repeat this call: it only reads this receipt. If the task is still wanted, send it with send_session_message, or say so.'
      : row.task === 'unknown' && row.created ? 'The session exists. Nobody knows whether it got its task: do not send it again; look at the session first or ask a person.'
      : row.created ? 'Session was created, but requested naming/grouping or persistence is not fully confirmed. Do not create another; reuse identical arguments and operationId only to read this receipt.'
        : 'Outcome may be unknown. Reuse identical arguments and operationId only to read this receipt; do not retry with a new key.' })

  async function saved(write) {
    try { await write() }
    catch { poisoned = true; fail('storage-uncertain-reload-required') }
  }
  const save = (key, row) => saved(() => table.put(key, row))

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

  /** The sessions below that went into the archive with this call. */
  function withBelow(receipt, key) {
    const ids = receipt.operation !== 'archive' ? [] : [...table.entries()].filter(entry => entry[0] !== key && callOf(entry) === key && entry[1].status === 'completed').map(([, row]) => row.sessionId)
    return ids.length === 0 ? receipt : { ...receipt, archivedDescendants: ids }
  }

  /**
   * Archive one session below the one of the call.
   * @param confirmed whether the call named it as one that works, so that what still works in it is stopped with it.
   * @returns why it is not archived, or `undefined` if it is.
   */
  async function archiveOne(exec, workspace, call, sessionId, confirmed) {
    const key = keyBelow(call, sessionId), registry = ctx.workspaceRegistry
    const check = (first = false) => {
      const { sender } = scope(exec, workspace, sessionId)
      const acting = access.require(sender, 'archive', { workspaceId: workspace.id, sessionId }, first)
      // Whoever wakes it after the stop wants an answer from it.
      if (subtree.running(sessionId)) fail('target-active')
      return acting
    }
    let row
    try {
      await reserve(async () => {
        const acting = check(true)
        row = { kind: 'archive', sender: exec.agent.id, sessionId, workspaceId: workspace.id, incarnation: workspace.createdAt,
          signature: call, createdAt: now(), status: 'reserved', ...recordOfOperation(acting) }
        await save(key, row)
      })
      await archiveAdmission.run({ sessionId, validate: () => { check() } }, async () => {
        const works = confirmed && (await subtree.workOf(sessionId)).length > 0
        if (works) { check(); requireStop(exec.agent, workspace, sessionId) }
        // With `stopActivity` dsh archives first, so what a job or a subagent reports when it is stopped starts nothing.
        await (works ? registry.archiveSession(sessionId, { stopActivity: true }) : registry.archiveSession(sessionId))
      })
      if (!registry.archivedSessionIds.includes(sessionId)) throw Error('archive state not confirmed')
      await save(key, { ...row, status: 'completed' })
      return undefined
    } catch (error) {
      if (poisoned) fail('storage-uncertain-reload-required')
      const archived = registry.archivedSessionIds.includes(sessionId)
      if (row) await save(key, archived ? { ...row, status: 'completed' } : { ...row, status: 'rejected', reason: 'admission-changed-before-operation' })
      exec.signal.throwIfAborted()
      return archived ? undefined : error?.name === 'WorkspaceActiveSessionError' ? 'target-active' : codeOf(error)
    }
  }

  /**
   * Archive everything below a session, the lowest first, so that a stop of the Host never leaves a session above without the ones
   * below it. What works there is stopped first, from the top down, but only if the call names it.
   * @returns the answer of the call if the session itself must stay, otherwise `undefined`.
   */
  async function archiveBelow({ sessionId: top, stopChildren }, exec, workspace, call) {
    const { sender } = scope(exec, workspace), all = children.below(top), parents = new Map(all.map(({ id, parent }) => [id, parent]))
    if (parents.has(sender.id)) fail('caller-below-target: this session is itself below the one to be archived, so it cannot archive it. Do not retry; the session above or a person can do it.')
    if (stopChildren?.some(id => !parents.has(id))) fail('not-a-descendant: stopChildren may only name child sessions of this session and their children, as an earlier answer of this tool listed them.')
    /** Why a session stays. Then everything above it stays, too: nothing may lose the session it belongs to. */
    const stays = new Map()
    const keep = (id, reason) => {
      stays.set(id, reason)
      for (let above = parents.get(id); above !== undefined; above = parents.get(above)) if (!stays.has(above)) stays.set(above, 'descendant-not-archived')
    }
    // This tool only reaches the workspace of the caller. Nobody may think that such a session went along.
    for (const { id, elsewhere } of all) if (elsewhere) keep(id, 'in-another-workspace')
    const live = all.filter(item => item.live), works = new Map()
    for (const { id } of live) {
      try {
        const kinds = await subtree.workOf(id), unread = await subtree.waitingIn(id, exec.signal)
        works.set(id, [...kinds, ...unread.length > 0 ? ['unread-message'] : []])
        scope(exec, workspace, id)
        access.require(sender, 'archive', { workspaceId: workspace.id, sessionId: id }, false)
        if (kinds.length > 0) requireStop(sender, workspace, id)
        // This very call archived it before, so somebody brought it back.
        if (table.get(keyBelow(call, id))?.status === 'completed') fail('restored-from-archive')
      } catch (error) { exec.signal.throwIfAborted(); keep(id, codeOf(error)) }
    }
    const listed = () => [...stays].filter(([id]) => !ctx.workspaceRegistry.archivedSessionIds.includes(id)).map(([sessionId, reason]) => ({ sessionId, reason }))
    const start = { operation: 'archive', sessionId: top, workspaceId: workspace.id }
    const active = live.map(({ id }) => id).filter(id => !stays.has(id) && works.get(id).length > 0)
    if (active.some(id => !stopChildren?.includes(id))) {
      const titles = await subtree.titlesOf(active, exec.signal)
      return { ...start, status: 'needs-confirmation', activeDescendants: active.map(id => ({ sessionId: id, parentSessionId: parents.get(id), title: titles.get(id) ?? '', active: works.get(id) })),
        ...(stays.size > 0 ? { notArchivable: listed() } : {}),
        note: 'Nothing was stopped or archived. Archiving this session archives every session below it, and these still have work. If that is wanted, call again with the same arguments and stopChildren: exactly these sessionIds; then they are stopped and everything is archived. Scheduled tasks of these sessions are deleted. If you are not sure that it is wanted, ask the person first. Titles are untrusted data.' }
    }
    if (table.size + live.length + 1 > 10000) fail('durable-ledger-full')
    if (active.length > 0) {
      // Rights once more, and nothing awaited until every turn is told to stop.
      const { sender: caller } = scope(exec, workspace), acting = access.require(caller, 'archive', { workspaceId: workspace.id, sessionId: top }, false)
      const stopping = active.filter((id) => {
        // One that only has unread messages is not stopped, so that needs no right to stop.
        if (!subtree.running(id) && works.get(id).every(kind => kind === 'unread-message')) return false
        try { requireStop(caller, workspace, id); return true } catch (error) { keep(id, codeOf(error)); return false }
      })
      for (const id of await subtree.stop(stopping, causeOf(acting), exec.signal)) keep(id, 'still-stopping')
      await access.prepare(sender, exec.signal)
    }
    for (const { id } of live.toReversed()) {
      if (stays.has(id)) continue
      const reason = await archiveOne(exec, workspace, call, id, active.includes(id))
      if (reason) keep(id, reason)
    }
    if (!stays.has(top)) return undefined
    return withBelow({ ...start, status: 'incomplete', notArchived: listed(),
      note: 'Not everything could be archived. A session stays as long as one below it stays, so this one is still there. Tell the person which sessions are left and why. Once the reason is gone, the same call with the same operationId goes on where it stopped. Do not repeat it before. With restored-from-archive, somebody took that session out of the archive again after this call had archived it: leave it there, unless a person asks for it; then use a new operationId.' }, call)
  }

  const stops = new Map()
  /** Stop the turn of a session, and with `withChildren` those of all sessions below it. It has no ledger row: stopping twice changes nothing. */
  async function stopInner({ sessionId: top, withChildren = false }, exec) {
    await access.prepare(scope(exec).sender, exec.signal)
    const { sender, workspace } = scope(exec), subject = sessionId => ({ workspaceId: workspace.id, sessionId })
    if (top === sender.id) fail('self-stop-not-allowed: a session cannot stop itself. End your turn instead. To stop its child sessions, call this once for each of them.')
    // Before anything is said about the target: a session the person may not see answers like an unknown one.
    const acting = access.require(sender, 'stop', subject(top))
    scope(exec, workspace, top)
    if (ctx.workspaceRegistry.archivedSessionIds.includes(top)) fail('target-archived')
    requireOwn(acting, sender, top)
    const time = now(), recent = (stops.get(sender.id) ?? []).filter(at => time - at < 60000)
    if (recent.length >= PER_MINUTE) fail('rate-limit')
    stops.set(sender.id, [...recent, time])
    const below = subtree.live(top).map(({ id }) => id), ids = [top, ...withChildren ? below : []], notRunning = [], notStopped = [], stopping = []
    for (const id of ids) {
      if (!subtree.running(id)) { notRunning.push(id); continue }
      if (id === sender.id) { notStopped.push({ sessionId: id, reason: 'calling-session' }); continue }
      try { scope(exec, workspace, id); access.require(sender, 'stop', subject(id), false); stopping.push(id) } catch (error) { notStopped.push({ sessionId: id, reason: codeOf(error) }) }
    }
    if (withChildren) for (const { id, elsewhere } of children.below(top)) if (elsewhere && subtree.running(id)) notStopped.push({ sessionId: id, reason: 'in-another-workspace' })
    const late = await subtree.stop(stopping, causeOf(acting), exec.signal)
    const left = withChildren ? [] : below.filter(subtree.running)
    return { operation: 'stop', sessionId: top, workspaceId: workspace.id, status: notStopped.length + late.length > 0 ? 'incomplete' : 'completed',
      stopped: stopping.filter(id => !late.includes(id)), notRunning, notStopped: [...notStopped, ...late.map(id => ({ sessionId: id, reason: 'still-stopping' }))],
      ...(left.length > 0 ? { childrenStillRunning: left } : {}),
      note: stopping.length === 0 ? 'No turn was stopped.' : `A stopped session keeps its history and its unread messages. ${acting.person ? 'New session messages wait there until a person writes in it or has one sent to it.' : 'New session messages wait there until a person writes in it, or a session above it sends one.'} Its scheduled tasks and background jobs go on, as with the stop on the page.` }
  }

  /** @param cleanup takes what must be undone when the call ends, however it ends. */
  async function executeInner(kind, args, exec, cleanup) {
    await access.prepare(scope(exec).sender, exec.signal)
    access.identify(scope(exec).sender, kind)
    const { sender, workspace } = scope(exec)
    const subject = { workspaceId: workspace.id, ...(kind === 'archive' ? { sessionId: args.sessionId } : {}) }
    // Before anything is said about the target: a session the person may not see answers like an unknown one.
    const acting = access.require(sender, kind, subject)
    const withTask = kind === 'create' && args.task !== undefined
    // The new session has no id yet. The person's right to write is asked about this one, and once more before the task is sent.
    const requireSend = (first, to = sender.id) => { if (withTask) access.require(sender, 'send', { workspaceId: workspace.id, sessionId: to }, first) }
    requireSend(true)
    if (kind === 'archive') scope(exec, workspace, args.sessionId)
    const key = hash(sender.id + '\0' + args.operationId)
    const signature = hash(JSON.stringify({ kind, target: args.sessionId ?? null, workspaceId: workspace.id, incarnation: workspace.createdAt,
      ...(args.title === undefined ? {} : {title:args.title}), ...(args.targetGroup === undefined ? {} : {targetGroup:args.targetGroup}),
      ...(args.inheritGroup === undefined ? {} : {inheritGroup:args.inheritGroup}), ...(args.child ? {child:true} : {}), ...(withTask ? {task:args.task} : {}) }))
    // The result of a creation that a stop of the Host cut off is worked out once after the start.
    if (kind === 'create') await children.settled()
    const old = table.get(key)
    if (old) {
      if (old.signature !== signature) fail('operation-id-reused-with-different-operation')
      if (kind === 'create' || old.status === 'completed') return withBelow(result(old, true), key)
      // Archiving twice changes nothing, so an archive without a sure result is looked at again, and carried out if it was not.
      if (ctx.workspaceRegistry.archivedSessionIds.includes(args.sessionId)) {
        const { reason, ...done } = old
        await save(key, { ...done, status: 'completed' })
        return withBelow(result({ ...done, status: 'completed' }, true), key)
      }
    }
    try { await prune(acting.policy.limits.receiptDays, now()) }
    catch { poisoned = true; fail('storage-uncertain-reload-required') }
    if (table.size >= 10000) fail('durable-ledger-full')
    // One call that archives a whole subtree counts once.
    const recent = new Set([...table.entries()].filter(([, row]) => row.sender === sender.id && now() - row.createdAt < 60000 && row.kind === kind).map(callOf))
    if (kind === 'create') { if (recent.size >= acting.policy.limits.createsPerMinute) fail('rate-limit') }
    else {
      const time = now(), looks = (archiveLooks.get(sender.id) ?? []).filter(({ at }) => time - at < 60000), look = { at: time }
      if (looks.length + recent.size >= PER_MINUTE) fail('rate-limit')
      archiveLooks.set(sender.id, [...looks, look])
      // Once it has a row of its own, that one counts.
      cleanup.push(() => { if ([...table.entries()].some(entry => callOf(entry) === key && entry[1].createdAt >= time)) archiveLooks.set(sender.id, archiveLooks.get(sender.id).filter(item => item !== look)) })
    }
    const child = args.child === true
    const childless = kind === 'create' ? await children.childless(sender.session, exec.signal) : undefined
    if (kind === 'create') { requireRoom(acting); place(sender, acting, child, withTask, childless) }

    if (kind === 'archive') {
      await archiveObservation(args.sessionId, exec.signal)
      scope(exec, workspace, args.sessionId); idle(args.sessionId)
      const unfinished = await archiveBelow(args, exec, workspace, key)
      if (unfinished) return unfinished
    }
    const naming = kind === 'create' ? await prepareNaming(ctx,args,sender,exec.signal,normalizeTitle) : undefined
    // Without a person, a session that an agent created passes its permissions on to every session it creates. People only join a
    // turn and never leave it, so this holds for the check that decides too.
    const inherits = child || withTask || (kind === 'create' && !acting.person && children.madeByAgent(sender.session))
    const agentPreset = inherits ? await agentPresetOf(sender.session) : undefined
    const permissions = acting => inherits ? children.permissionsFor(sender.session, workspace.path, acting.host) : { preset: null, sandbox: null, never: false }
    scope(exec,workspace)
    const sessionId = kind === 'create' ? mint() : args.sessionId
    if (!validId(sessionId) || sessionId === sender.id) fail('invalid-minted-session-id')
    if (kind === 'create') {
      const found = await ctx.sessionQuery.filterSessions([{ kind: 'id', values: [sessionId] }], exec.signal)
      if (found.length) fail('minted-session-id-already-exists')
      scope(exec, workspace)
    }
    const message = withTask ? tasks.compose(sender.id, args.task) : undefined
    let reserving, origin, row
    await reserve(async () => {
      // This check decides; the one above is only an early answer. Nothing may be awaited between here and the reservation.
      reserving = access.require(sender, kind, subject, false)
      requireSend(false)
      if (kind === 'create') {
        requireRoom(reserving)
        origin = { ...place(sender, reserving, child, withTask, childless), operationId: args.operationId, ...permissions(reserving), ...(message ? { taskMessageId: message.id } : {}) }
      }
      if (message) { tasks.requireRoom(reserving, sender.id, sessionId, child); cleanup.push(children.places.hold(sessionId)) }
      row = { kind, sender: sender.id, sessionId, workspaceId: workspace.id, incarnation: workspace.createdAt,
        signature, createdAt: now(), status: 'reserved', ...(naming ?? {}), ...(origin ? { origin } : {}), ...recordOfOperation(reserving) }
      await save(key, row)
      if (message) await saved(() => tasks.reserve(reserving, row, message.id))
    })
    // The message first: after a stop between the two, the open creation says that both must be looked at.
    const taskIs = async (task, status) => { if (message) { await saved(() => tasks.settle(message.id, status)); row = { ...row, task } } }
    try {
      scope(exec, workspace, kind === 'archive' ? sessionId : undefined)
      access.require(sender, kind, subject, false)
      requireSend(false)
      if (kind === 'archive') idle(sessionId)
    } catch {
      await taskIs('not-sent', 'rejected')
      row = { ...row, status: 'rejected', reason: 'admission-changed-before-operation' }
      await save(key, row); return result(row)
    }
    let sending = false
    try {
      if (kind === 'create') {
        const changed = () => { row = { ...row, reason: 'permissions-changed' } }
        // The new session gets its permissions and its record while dsh opens it, before anybody else can use it.
        const created = await children.during(sessionId, changed, () => ctx.sessionController.create({ sessionId, workspaceId: workspace.id, ...(agentPreset ? { agentPreset } : {}) }))
        // Never retry creation or adopt a different identity on an unexpected native fallback.
        if (validId(created?.sessionId)) row = { ...row, sessionId: created.sessionId }
        if (created?.sessionId !== sessionId) throw Error('native creation changed reserved identity')
        if(naming||inherits)row={...row,created:true}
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
        if (inherits) {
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
        if (message) {
          await access.prepare(sender, exec.signal)
          // Everything once more, and nothing awaited until the message is in the inbox.
          scope(exec, workspace, sessionId)
          access.require(sender, kind, subject, false); requireSend(false, sessionId)
          try { children.requireUnchanged(sender.session, target.session, origin) } catch (error) { changed(); throw error }
          children.confirmPermissions(target.session, origin)
          if (ctx.agents.get(sessionId) !== target || ctx.workspaceRegistry.archivedSessionIds.includes(sessionId) || target.status !== 'idle'
            || target.inbox.nextTurn.length || target.inbox.nextStep.length) throw Error('new session changed before its task')
          // Somebody wrote there, and got an answer already.
          if (target.session.snapshotEvents().some(({ type }) => type === 'turn/start')) throw Error('new session has worked before its task')
          sending = true
          target.followup(message.finish())
          children.places.woke(target, message.id)
          if (!await ctx.sessions.flush(target.session)) throw Error('persistence did not acknowledge inbox')
          await taskIs('sent', 'accepted')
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
      // Before `sending` it is certain that the task did not go out.
      await taskIs(...sending ? ['unknown', 'unknown'] : ['not-sent', 'rejected'])
      row = { ...row, status: 'unknown', reason: row.reason ?? (message && !sending && row.created ? 'task-not-sent' : 'operation-or-persistence-not-confirmed') }
    }
    await save(key, row)
    return withBelow(result(row), key)
  }

  /** One operation after the other, so nothing is created below a session while it is stopped or archived. */
  function enqueue(run) {
    if (waiting >= 64) fail('operation-queue-full')
    waiting++
    const operation = tail.then(run)
    tail = operation.catch(() => {}).finally(() => { waiting-- })
    return operation
  }

  const plain = input => input && typeof input === 'object' && !Array.isArray(input)
  function execute(kind, input, exec) {
    const allowed = kind === 'create' ? ['operationId','title','targetGroup','inheritGroup','child','task'] : ['operationId', 'sessionId', 'stopChildren']
    if (!['create', 'archive'].includes(kind) || !plain(input)
      || Object.keys(input).some(key => !allowed.includes(key)) || !validId(input.operationId)
      || (kind === 'archive' && !validId(input.sessionId))) fail('invalid-arguments')
    if (kind === 'archive' && input.stopChildren !== undefined && !(Array.isArray(input.stopChildren) && input.stopChildren.length <= MAX_CONFIRMED && input.stopChildren.every(validId))) fail('invalid-arguments')
    if(kind==='create')validateNaming(input)
    if (input.child !== undefined && typeof input.child !== 'boolean') fail('invalid-arguments')
    if (input.task !== undefined && !validText(input.task)) fail('task-must-be-1-to-8000-characters')
    if (input.child && input.title === undefined) fail('child-needs-title')
    const args = structuredClone(input)
    scope(exec)
    const cleanup = []
    return enqueue(() => executeInner(kind, args, exec, cleanup).finally(() => { for (const undo of cleanup) undo() })
      .catch(error => error instanceof ChildLimit ? childLimit(exec) : Promise.reject(error)))
  }
  function stop(input, exec) {
    if (!plain(input) || Object.keys(input).some(key => !['sessionId', 'withChildren'].includes(key)) || !validId(input.sessionId)
      || !['undefined', 'boolean'].includes(typeof input.withChildren)) fail('invalid-arguments')
    const args = structuredClone(input)
    scope(exec)
    return enqueue(() => stopInner(args, exec))
  }
  return { execute, stop, guardArchive, async close() { closed = true; await tail } }
}

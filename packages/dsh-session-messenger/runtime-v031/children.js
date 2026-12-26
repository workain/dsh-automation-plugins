import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inUse } from './ledger.js'
import { hasMessage } from './tasks.js'

/**
 * The sessions that agents create: the origin record in the log of each, the permissions of a child, and the repair of
 * both after a stop. The record names no people: dsh sends the events of a log to every browser that shows the session.
 * Whom a session acts for is in the ledger row only.
 */
export const ORIGIN_RECORD = 'plugin:workain-session-messenger/origin'
export const ORIGIN_KEY = 'workainSession/origin'
const fail = code => { throw new Error(`Session lifecycle: ${code}`) }

/** What the ledger row of a created session keeps for the record and for the limits. */
export const madeSchema = z => z.object({ child: z.boolean(), depth: z.number().int().nonnegative().max(1000), counted: z.boolean(),
  operationId: z.string().min(1).max(128), preset: z.string().min(1).max(256).nullable(), sandbox: z.string().min(1).max(64).nullable(), never: z.boolean(),
  taskMessageId: z.string().min(1).max(256).optional() }).strict()

/** The projection `workainSession/origin`. List rows get the parent and the depth of a child, and `null` for every other session. */
export function originDefinition(z) {
  const text = z.string().min(1).max(256)
  const record = z.object({ version: z.literal(1), child: z.boolean(), parentSessionId: text, workspaceId: text, operationId: text,
    depth: z.number().int().nonnegative().max(1000), taskMessageId: text.nullable(), permissionPreset: text.nullable() }).strict()
  return {
    key: ORIGIN_KEY, stateVersion: 1,
    stateSchema: z.object({ inherited: z.number().int().nonnegative(), record: record.nullable() }).strict(),
    init: (_header, inherited = 0) => ({ inherited, record: null }),
    apply(state, event) {
      // The first record counts. One that a fork inherited says where its source came from, not the fork.
      if (event.type !== ORIGIN_RECORD || event.ignorable !== true || state.record !== null || event.seq < state.inherited) return state
      const { success, data } = record.safeParse(event.data)
      return success ? { ...state, record: data } : state
    },
    wire: { viewSchema: z.object({ parentSessionId: text, depth: z.number().int().nonnegative() }).strict().nullable(),
      view: ({ record }) => record?.child ? { parentSessionId: record.parentSessionId, depth: record.depth } : null },
  }
}

/** dsh's own function for plugin records. It must come from the same copy of the package as the sessions. */
async function pluginRecords(ctx) {
  const anchor = ctx.profileContext?.installAnchor
  if (typeof anchor !== 'string' || !isAbsolute(anchor)) fail('origin-record-unavailable')
  const { appendPluginRecord } = await import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-session')).href)
  if (typeof appendPluginRecord !== 'function') fail('origin-record-unavailable')
  return appendPluginRecord
}

/**
 * @param operations the ledger of created and archived sessions.
 * @param rowOf reads the ledger row of the call that created a session.
 * @param recordOf reads the origin record from a session's own part of its log, or `null`.
 * @param readTurnState reads the turn state of a session.
 * @param tasks the first messages of sessions that were created with a task (tasks.js).
 */
export function createChildren(ctx, { operations, rowOf, recordOf, readTurnState, hostType, tasks, loadAppend = () => pluginRecords(ctx) }) {
  const stopping = new AbortController()
  /** What to call if the creator's permissions are no longer the reserved ones, by the id of a session that is being created. */
  const creating = new Map()
  const warn = text => { ctx.logger.warn(`workspace-session-messenger: ${text}`) }

  /** Whether a person wrote in this session, or `undefined` while the type of the Host is unknown and decides it. */
  function personWrote(session) {
    const owner = readTurnState(session)?.owner
    if (owner?.writer?.from === 'person') return true
    if (!owner?.local) return false
    const host = hostType()
    return host === undefined ? undefined : host === 'single-owner'
  }

  function permissionServices() {
    const presets = ctx.get('permissionPresets'), approval = ctx.get('approval'), sandbox = ctx.get('sandboxPolicy')
    if (!presets || !approval || !sandbox) fail('permissions-unavailable')
    return { presets, approval, sandbox }
  }

  /**
   * The permissions that a child of this session gets, and any other session that it creates with a task, or without a person if an agent
   * created this one: its creator's preset, and on an organization's Host approval `never`,
   * because nobody can answer a question there. Full access is never passed on: only a person turns it on, in each session
   * for itself. The new session of one that has it gets `workspace-write`.
   * @param root the folder that the child's sandbox will have.
   */
  function permissionsFor(session, root, host) {
    const { presets, approval, sandbox } = permissionServices()
    const { mode: own, workspaceRoot } = sandbox.resolve({ session }), full = own === 'danger-full-access', mode = full ? 'workspace-write' : own
    // The Host may not know the name of a preset with full access here, so only the mode is read then.
    let preset = full ? presets.names.find(name => presets.resolve(name).sandbox === mode) : presets.current(session), never = host === 'tenancy'
    if (preset === undefined) fail('permissions-unavailable')
    if (preset === 'custom') {
      // A child itself has its creator's preset with `never`, which matches no preset. Its record has the name.
      const recorded = recordOf(session)?.permissionPreset
      let known
      try { known = recorded ? presets.resolve(recorded) : undefined } catch { /* The preset is gone. */ }
      if (known?.sandbox !== mode || approval.overrideOf(session) !== 'never') fail('custom-permissions: this session has permission settings that match no preset, so they cannot be passed on. A person can choose a preset for it.')
      preset = recorded; never = true
    }
    if (mode === 'workspace-write' && workspaceRoot !== root) fail('sandbox-root-differs: this session may write in another folder than a new session here could. Do not retry; a session whose folder is the folder of this workspace can create the child. Say so and wait for a person.')
    return { preset, sandbox: mode, never }
  }

  /** Make sure that a session has these permissions. */
  function confirmPermissions(session, { preset, sandbox: mode, never }) {
    const { presets, approval, sandbox } = permissionServices()
    if (sandbox.resolve({ session }).mode !== mode || (never ? approval.overrideOf(session) !== 'never' : presets.current(session) !== preset)) fail('permissions-not-confirmed')
  }
  /** Set them on a session that has not worked yet, and make sure that they apply. */
  function setPermissions(session, origin) {
    const { presets, approval } = permissionServices(), { preset, never } = origin
    presets.set(session, preset)
    if (never && approval.overrideOf(session) !== 'never') session.append('approval/policy', { policy: 'never' })
    confirmPermissions(session, origin)
  }

  /**
   * The creator must still have what the row says, also when a creation is finished after a stop or a reload: somebody may have
   * restricted it since. Whatever cannot be read counts as a change. `never` in the row only is narrower, so it may stay.
   * @param child the new session. Its own folder is compared, not the one that it should have.
   */
  function requireUnchanged(creator, child, origin) {
    const { workspaceRoot } = permissionServices().sandbox.resolve({ session: child })
    const { preset, sandbox, never } = permissionsFor(creator, workspaceRoot, hostType())
    const presets = ctx.get('agentPresets')
    if (preset !== origin.preset || sandbox !== origin.sandbox || (never && !origin.never)
      || (presets && presets.presetForSession(creator) !== presets.presetForSession(child))) fail('permissions-changed')
  }

  /**
   * Run `use` with the creator's session. Nothing is awaited between reading a loaded session and `use`; one that is not
   * loaded cannot change, and is read from its log without opening it.
   */
  async function withCreator(id, use) {
    const open = ctx.sessions.get(id)
    return open ? use(open) : await ctx.sessionQuery.inspectSession(id, stored => use(ctx.sessions.get(id) ?? stored), stopping.signal)
  }

  /**
   * Give a created session what its row says: its permissions if it gets its creator's, then every session its record. The record comes last and
   * nothing is awaited in between, so a session that has one, also in a log that a stop cut off, has its permissions.
   */
  async function finish({ id, session }) {
    const first = rowOf(id)
    if (!first?.origin || recordOf(session)) return
    const append = await loadAppend()
    let compared = false
    const complete = (creator) => {
      const row = rowOf(id)
      // After a change of the creator's permissions nobody knows which ones the child should have.
      if (!row?.origin || row.status === 'rejected' || row.reason === 'permissions-changed' || recordOf(session)) return
      const { origin } = row, wrote = personWrote(session)
      if (wrote === undefined) return
      // A person who writes in it has taken it over, with the permissions that they see there.
      if (origin.preset !== null && !wrote) { requireUnchanged(creator, session, origin); compared = true; setPermissions(session, origin) }
      append(session, ORIGIN_RECORD, { version: 1, child: origin.child, parentSessionId: row.sender, workspaceId: row.workspaceId,
        operationId: origin.operationId, depth: origin.depth, taskMessageId: origin.taskMessageId ?? null, permissionPreset: origin.preset })
    }
    if (first.origin.preset === null || personWrote(session)) return complete()
    try { await withCreator(first.sender, complete) } catch (error) {
      if (!compared) creating.get(id)?.()
      throw error
    }
  }

  /** The same for a session that is being opened. It must never stop dsh from opening it. */
  async function finishOpened({ agent }) {
    try { await finish(agent) } catch (error) { warn(`the creation of session ${agent.id} could not be finished: ${error.message}`) }
  }

  /** Whether this session never got its creator's permissions. It may have wider ones than its creator, so no agent may use it. */
  function unfinished(session) {
    return (rowOf(session.id)?.origin?.preset ?? null) !== null && !recordOf(session) && personWrote(session) !== true
  }

  const depthOf = session => rowOf(session.id)?.origin?.depth ?? 0

  /**
   * Who created this session, from its ledger row and the record in its own log only: `person` if it has neither, `agent` with
   * the id of the creator if they agree, otherwise `unclear`. A row from before 0.5.0 has no `origin`, and its session no record.
   */
  function creatorOf(session) {
    const row = rowOf(session.id), record = recordOf(session), origin = row?.origin
    // A record that cannot be read is not the same as none.
    const written = record !== null || session.snapshotEvents(session.inheritedEventCount).some(({ type }) => type === ORIGIN_RECORD)
    if (!written && !origin) return row ? { by: 'agent', id: row.sender } : { by: 'person' }
    const agree = origin && record && record.parentSessionId === row.sender && record.workspaceId === row.workspaceId
      && ['child', 'depth', 'operationId'].every(key => record[key] === origin[key])
    return agree ? { by: 'agent', id: row.sender } : { by: 'unclear' }
  }

  /**
   * The parent and the depth of a child as the browser's session list shows them, or `null`. One that is not loaded is read from
   * dsh's stored projections, so nothing is opened.
   * @param header the header of the session, which tells the stored row apart from one of an earlier session with this id.
   */
  function parentOf(header) {
    try {
      const open = ctx.sessions.get(header.id)
      const found = open ? ctx.sessionProjections.snapshot(open, [ORIGIN_KEY]) : ctx.get('sessionProjectionCache')?.cachedSnapshot(header, [ORIGIN_KEY])
      return found?.values[ORIGIN_KEY] ?? null
    } catch (error) {
      warn(`the parent of session ${header.id} could not be read: ${error.message}`)
      return null
    }
  }

  /** Whether an agent created this session, or nobody can tell. */
  const madeByAgent = session => creatorOf(session).by !== 'person'

  /**
   * Why this session may not create children, or `undefined`: only a person's session and one that a person's session created may.
   * The depth does not show it, because an ordinary session that a person asked for has depth 0. Who created a session never changes,
   * so the answer stays true while a creation waits.
   */
  async function childless(session, signal) {
    const own = creatorOf(session)
    if (own.by !== 'agent') return own.by === 'person' ? undefined : 'unclear'
    try {
      const open = ctx.sessions.get(own.id)
      const { by } = open ? creatorOf(open) : await ctx.sessionQuery.inspectSession(own.id, stored => creatorOf(stored), signal)
      return by === 'person' ? undefined : by
    } catch (error) {
      signal.throwIfAborted()
      warn(`the creator of session ${session.id} could not be read: ${error.message}`)
      return 'unclear'
    }
  }

  /**
   * Every session that was created with `child` below this one, on all levels, the nearest first, from the ledger. `live` says that it
   * is in its workspace and not archived, `elsewhere` that it is not archived but in another workspace by now. An archived one is in the
   * list too, because there may be a live one below it.
   */
  function below(id) {
    const made = new Map(), found = [], seen = new Set([id])
    for (const [, row] of operations.entries()) if (row.kind === 'create' && row.origin?.child && row.status !== 'rejected') made.set(row.sender, [...made.get(row.sender) ?? [], row])
    for (let level = [id]; level.length > 0;) {
      const next = []
      for (const parent of level) for (const row of made.get(parent) ?? []) {
        if (seen.has(row.sessionId)) continue
        seen.add(row.sessionId); next.push(row.sessionId)
        const live = inUse(ctx.workspaceRegistry, row)
        found.push({ id: row.sessionId, parent, live, elsewhere: !live && !ctx.workspaceRegistry.archivedSessionIds.includes(row.sessionId) && attached(row.sessionId) })
      }
      level = next
    }
    return found
  }

  /**
   * The ids of the sessions above this one, the nearest first: the one that created it and, as long as each of them is a child, the one
   * that created that. These are the sessions that have it below them, and the creator of an ordinary one.
   */
  function above(id) {
    const found = []
    for (let row = rowOf(id); row && !found.includes(row.sender); row = row.origin?.child ? rowOf(row.sender) : undefined) found.push(row.sender)
    return found
  }

  /** The headers of these sessions by id. One search for all, because each one goes through every stored session. */
  async function headersOf(ids) {
    const found = ids.length === 0 ? [] : await ctx.sessionQuery.filterSessions([{ kind: 'id', values: ids }], stopping.signal)
    return new Map(found.map(({ header }) => [header.id, header]))
  }
  const attached = id => ctx.workspaceRegistry.list().some(workspace => workspace.sessionIds.includes(id))

  /** What became of a task when the Host stopped. It is not sent later: the rights may have changed since. */
  async function taskOf(sessionId, messageId) {
    try {
      const events = ctx.sessions.get(sessionId)?.snapshotEvents() ?? (await storedLog(sessionId)).events
      return hasMessage(events, messageId) ? 'sent' : 'not-sent'
    } catch (error) {
      stopping.signal.throwIfAborted()
      warn(`the log of session ${sessionId} could not be searched for its task: ${error.message}`)
      return 'unknown'
    }
  }
  /** The complete log from the storage: `observeSession` adds events that are not stored yet. */
  async function storedLog(id) {
    const handle = await ctx.get('sessionPersistence').open(id, 'read', { signal: stopping.signal })
    try { return { header: handle.header, inherited: handle.inheritedEventCount, events: (await handle.read(0, undefined, { signal: stopping.signal })).events } } finally { await handle.close() }
  }

  /** Sessions that are being created with a task. They count before the task is in the inbox. */
  const starting = new Set()
  /** The last message that this plugin woke an open session with. dsh starts on it later if the session is busy with maintenance. */
  const woken = new WeakMap()
  /** The ids of the sessions that agents created and that work right now on this Host, or are about to. A message that only waits, as after a stop, starts nothing. */
  function running() {
    const ids = new Set(starting), created = new Set()
    for (const [, row] of operations.entries()) if (row.kind === 'create' && row.status !== 'rejected') created.add(row.sessionId)
    for (const agent of ctx.agents.list?.() ?? []) {
      if (!created.has(agent.id) && !recordOf(agent.session)) continue
      if (agent.status !== 'idle' || (agent.inbox.nextTurn.some(({ id }) => id === woken.get(agent)) && !ctx.workspaceRegistry.archivedSessionIds.includes(agent.id))) ids.add(agent.id)
    }
    return ids
  }
  /**
   * The places of `runningPerHost`. A check and what it admits, `hold` or the message itself, belong in one lock.
   */
  const places = {
    /** Whether there is no place for one more. */
    full: limit => running().size >= limit,
    /**
     * Whether a message must not go out, because it would start one more session that an agent created. A session that works
     * already has its place. The exception is a session that counts (`origin.counted`): it may always write to its creator.
     * The creator of its creator is a person's session (`childless`), which takes no place, or the creator is an ordinary one without
     * this exception. So each session that works wakes one more at most, and at most twice the limit work.
     * An ordinary session that a person asked for has depth 0 whatever created it, so chains of them have no end.
     */
    refuses(limit, senderId, targetId) {
      const from = rowOf(senderId)
      if (!places.created(targetId) || (from?.origin?.counted && from.sender === targetId)) return false
      const ids = running()
      return !ids.has(targetId) && ids.size >= limit
    },
    /** Keep a place for a new session until the returned function is called, which is when its task is in the inbox or was given up. */
    hold(sessionId) { starting.add(sessionId); return () => { starting.delete(sessionId) } },
    /** Call right after the message went into the inbox. */
    woke(agent, messageId) { woken.set(agent, messageId) },
    created: id => rowOf(id) !== undefined || Boolean(ctx.agents.get(id) && recordOf(ctx.agents.get(id).session)),
  }

  /** Give creations that a stop cut off their result. Nothing is created again. */
  async function settle() {
    const open = [...operations.entries()].filter(([, row]) => row.kind === 'create' && row.status === 'reserved')
    // Without the stored sessions, one that exists would look like one that does not.
    if (open.length === 0 || stopping.signal.aborted || ctx.get('sessionPersistence') === undefined) return
    const headers = await headersOf(open.map(([, row]) => row.sessionId))
    for (const [key, row] of open) {
      try {
        const exists = headers.has(row.sessionId) || attached(row.sessionId) || ctx.agents.get(row.sessionId) !== undefined
        stopping.signal.throwIfAborted()
        const taskId = row.origin?.taskMessageId, task = taskId === undefined ? undefined : exists ? await taskOf(row.sessionId, taskId) : 'not-sent'
        stopping.signal.throwIfAborted()
        // The message first: as long as the creation is open, the next start looks at both again.
        if (task) await tasks.settle(taskId, { sent: 'accepted', 'not-sent': 'rejected', unknown: 'unknown' }[task])
        await operations.put(key, { ...row, ...(task ? { task } : {}), ...(!exists ? { status: 'rejected', reason: 'session-not-created' }
          // The task goes last, so with it everything is done.
          : task === 'sent' ? { status: 'completed', created: true }
            : { status: 'unknown', reason: task === 'not-sent' ? 'task-not-sent' : 'stopped-during-creation', created: true }) })
      } catch (error) {
        if (stopping.signal.aborted) return
        warn(`the creation of session ${row.sessionId} could not be settled: ${error.message}`)
      }
    }
  }

  /**
   * The session list reads sessions that are not loaded from dsh's stored projections only. Write the missing ones again.
   */
  async function repairRows() {
    const cache = ctx.get('sessionProjectionCache')
    const counts = { children: 0, missing: 0, repaired: 0, unfinished: 0, failed: 0 }
    if (!cache || !ctx.get('sessionPersistence')) return counts
    const shown = new Set(ctx.workspaceRegistry.list().flatMap(workspace => workspace.sessionIds))
    for (const id of ctx.workspaceRegistry.archivedSessionIds) shown.delete(id)
    const ids = [...operations.entries()].map(([, row]) => row).filter(row => row.kind === 'create' && row.origin?.child && row.status !== 'rejected' && shown.has(row.sessionId)).map(row => row.sessionId)
    const headers = await headersOf(ids)
    for (const id of ids) {
      if (stopping.signal.aborted) return counts
      counts.children++
      try {
        if (ctx.sessions.get(id)) continue
        const header = headers.get(id)
        if (!header) throw Error('it is not in the storage')
        const parent = snapshot => snapshot?.values[ORIGIN_KEY]?.parentSessionId
        if (parent(cache.cachedSnapshot(header, [ORIGIN_KEY]))) continue
        counts.missing++
        const { header: own, inherited, events } = await storedLog(id)
        stopping.signal.throwIfAborted()
        // A session that was opened meanwhile writes its own row.
        if (ctx.sessions.get(id)) continue
        counts[parent(cache.coldSnapshot(own, inherited, events)) ? 'repaired' : 'unfinished']++
      } catch (error) {
        if (stopping.signal.aborted) return counts
        counts.failed++
        warn(`the parent of session ${id} could not be read again: ${error.message}`)
      }
    }
    if (counts.missing + counts.failed > 0) ctx.logger.info(`workspace-session-messenger: of ${counts.children} children, ${counts.missing} had no stored parent: ${counts.repaired} repaired, ${counts.unfinished} without a record; ${counts.failed} failed`)
    return counts
  }

  const quietly = async (what, run) => { try { return await run() } catch (error) { if (!stopping.signal.aborted) warn(`${what} failed: ${error.message}`) } }
  let settled = Promise.resolve(), repaired = Promise.resolve()
  return {
    recorded: session => recordOf(session) !== null,
    permissionsFor, finish, finishOpened, unfinished, depthOf, childless, madeByAgent, parentOf, below, above, requireUnchanged, confirmPermissions, places,
    /** Create or finish a session. `changed` is called if its creator does not have the reserved permissions any more, or nobody can tell. */
    async during(sessionId, changed, run) {
      creating.set(sessionId, changed)
      try { return await run() } finally { creating.delete(sessionId) }
    },
    /** Try to write the row that the session list shows once the session is not loaded. The next turn or start writes it otherwise. */
    async cacheRow(session) {
      try { await ctx.get('sessionProjectionCache')?.write(session) } catch (error) { warn(`the stored projection of session ${session.id} could not be written: ${error.message}`) }
    },
    /** Settle and repair what earlier stops left, after everything is loaded. The start of the plugin does not wait for it. */
    start() {
      // Unloading the plugin must not wait for a Host that never finishes loading.
      const stopped = new Promise(resolve => { stopping.signal.addEventListener('abort', resolve, { once: true }) })
      const loaded = quietly('waiting for the Host', () => Promise.race([ctx.root.get('loader')?.await(), stopped]))
      settled = loaded.then(() => quietly('settling creations', settle))
      repaired = settled.then(() => quietly('repairing stored projections', repairRows))
    },
    /** Resolves once creations of before the start have their result. It never rejects. */
    settled: () => settled,
    /** Resolves with the numbers of the repair. */
    repaired: () => repaired,
    async close() { stopping.abort(new Error('plugin-unloaded')); await repaired },
  }
}

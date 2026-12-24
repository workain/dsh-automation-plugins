import { actorsOf, listOnly, Refusal, vet } from './acting.js'
import { noPersonPolicy } from './policy-file.js'
import { causes, hadOneTask, MAX_SETTING_TURNS, MAX_STEPS, origins, turnAt } from './turn-state.js'

const session = id => ({ kind: 'session', id })
/**
 * What the Gateway would ask for the same thing done in the browser: action, resources and call arguments.
 * The arguments matter, a rule can depend on them.
 */
export const REQUESTS = {
  // The rows are decided one by one in `visible`; this is the call itself.
  list: () => ({ action: 'session/list', resources: [{ kind: 'global' }], args: { _request: {} } }),
  send: ({ sessionId }) => ({ action: 'session/prompt', resources: [session(sessionId)], args: { request: { sessionId } } }),
  // What the browser asks for before it shows a session.
  open: ({ sessionId }) => ({ action: 'session/follow', resources: [session(sessionId)], args: { request: { address: { kind: 'session', sessionId } } } }),
  stop: ({ sessionId }) => ({ action: 'session/cancel', resources: [session(sessionId)], args: { request: { sessionId } } }),
  create: ({ workspaceId }) => ({ action: 'session/create', resources: [{ kind: 'workspace', id: workspaceId }], args: { request: { workspaceId } } }),
  // Members archive through agents although the browser refuses them (operator, Q2). `memberArchive: false` ends that.
  archive: ({ sessionId }, policy) => policy.memberArchive ? REQUESTS.send({ sessionId })
    : { action: 'workspace/archiveSession', resources: [session(sessionId)], args: { request: { sessionId } } },
}
const LOG_EVERY = 10 * 60 * 1000
const LOG_KEYS = 1000
const LOOKUPS = 1000
/** Which limit of the queue a session has passed (turn-state.js). */
const LIMITS = { waiting: 'more than 1000 messages waited in one queue', removed: 'more than 256 messages and end notices of subagents left the queue unread',
  taken: 'one turn took more than 1000 messages and end notices of subagents without reading them' }
/** What helps if a person writes into a turn that also works for somebody who may not act any more. */
const NEW_TURN = 'This turn also works for somebody who may not act any more. Once it has ended, a new message from a person starts a turn without them.'
/** The refusals that are about the person's rights. Any other one can mean that the Host does not have its list of sessions yet: after a start that list grows for some seconds. */
const NO_RIGHT = new Set(['tenant-action-not-granted', 'tenant-read-only'])
const GONE = new Set(['person-stopped', 'person-not-a-member', 'person-absent', 'person-without-role', 'no-identity'])
// The policy has no operation of its own for a stop. Who may write in a session may stop it, as in the browser.
const OPERATION = { list: 'read', send: 'send', stop: 'send', create: 'create', archive: 'archive' }

/**
 * The rights check in front of every tool. It can only refuse; every other check of the messenger stays.
 * @param hostType answers `tenancy`, `single-owner` or `undefined`.
 * @param policies one reader of the current policy per type of Host.
 * @param readTurnState reads the turn state of a session.
 * @param receivedBy reads the ledger rows of the messages a session received, by message id.
 * @param recordsSetters whether this dsh records who sets a timer.
 * @param originOf reads the ledger row of the call that created a session.
 * @param recorded whether a session has an origin record of its own (children.js).
 */
export function createAccess(ctx, { hostType, policies, readTurnState, receivedBy, originOf, recorded = () => false, recordsSetters = () => false, now = Date.now }) {
  /** One decision. An empty list of resources would be allowed by `decide()`, so it is refused here. */
  function decide(principal, { action, resources, args }) {
    if (resources.length === 0) throw new Refusal('resource-invalid')
    const decision = ctx.remoteAccess.decide({ principal, action, resources, ...(args === undefined ? {} : { args }) })
    return decision.kind === 'allow' ? undefined : decision.reason ?? 'no-allow'
  }

  // What other logs say: the turn behind a queued message, and whether a subagent had one task only.
  const lookups = new Map()
  // The sessions whose passed limit is in the log already.
  const passed = new Set()
  // The agents whose active turn has more turns behind its timers than `prepare` reads.
  const cut = new WeakSet()
  const causeKey = ({ sessionId, turn }) => `turn ${sessionId}#${turn}`
  const childKey = (id, at) => `child ${id}@${at}`

  async function look(key, sessionId, signal, read) {
    let found = lookups.get(key)
    if (found?.final) {
      // Kept as the newest, so that the next lookup of the same check does not push it out.
      lookups.delete(key); lookups.set(key, found)
      return found.value
    }
    found = { value: null, final: false }
    try { found = await ctx.sessionQuery.inspectSession(sessionId, read, signal) } catch { signal?.throwIfAborted() }
    lookups.delete(key)
    if (lookups.size >= LOOKUPS) lookups.delete(lookups.keys().next().value)
    lookups.set(key, found)
    return found.value
  }

  /** The state of another turn, or `null`. */
  const lookTurn = (cause, signal) => look(causeKey(cause), cause.sessionId, signal, (session) => {
    // A subagent's turn does not say for whom it works.
    const at = session.header.origin === 'subagent' ? undefined : turnAt(session, cause.turn)
    return { value: at ? { ...at.state, recorded: recorded(session) } : null, final: at?.ended === true }
  })

  /**
   * Read everything from other logs that the active turn depends on. The checks that follow are synchronous, so this
   * runs once at the start of each tool call. Something that is not found is no error; `actorsOf` decides.
   */
  async function prepare(agent, signal) {
    const state = readTurnState(agent.session)
    if (state?.untraced && !passed.has(agent.id)) {
      if (passed.size >= LOG_KEYS) passed.delete(passed.keys().next().value)
      passed.add(agent.id)
      ctx.logger.warn(`workspace-session-messenger: session ${agent.id} passed a queue limit, ${LIMITS[state.untraced]}: messages of its subagents are not traced any more`)
    }
    if (!state?.active) return
    const seen = new Set(), asked = new Set()
    // There the people behind a timer are not checked, so nobody can be missing either.
    const single = hostType() === 'single-owner'
    let tooMany = false
    let level = [{ id: agent.id, log: state, node: state }]
    for (let step = 0; step < MAX_STEPS && level.length > 0; step++) {
      const next = []
      const go = (id, log, node) => {
        const key = `${id}#${node.turn}`
        if (!seen.has(key)) { seen.add(key); next.push({ id, log, node }) }
      }
      for (const { id, log, node } of level) {
        for (const author of node.authors) for (const cause of single && author.setBy !== undefined ? [] : causes(author)) {
          const asking = causeKey(cause)
          if (asked.has(asking)) continue
          // Only who set a timer can lead to so many turns.
          if (author.setBy !== undefined && asked.size >= MAX_SETTING_TURNS) { tooMany = true; continue }
          asked.add(asking)
          const found = await lookTurn(cause, signal)
          if (found) go(cause.sessionId, found, found)
        }
        for (const { turn, child, at } of origins(node)) {
          if (turn === null) continue
          if (child !== null) await look(childKey(child, at), child, signal, session => ({
            value: session.header.parentSession === id ? hadOneTask(session, at) : null, final: now() > at }))
          const record = log.kept.find(other => other.turn === turn)
          if (record) go(id, log, record)
        }
      }
      level = next
    }
    if (tooMany) cut.add(agent)
    else cut.delete(agent)
  }

  /** Who the active turn of this agent acts for, right now. Read again for every check; nothing is kept. */
  function resolve(agent) {
    const host = hostType()
    if (host === undefined) throw new Refusal('host-starting')
    const policy = policies[host]()
    // Through ctx.get each time: a kept reference would go on answering after the plugin was reloaded.
    const identity = ctx.get('workainIdentity')
    const state = readTurnState(agent.session)
    // What was left out counts as not found.
    const partial = cut.has(agent), missing = partial ? null : undefined
    const turn = actorsOf(state && { ...state, recorded: recorded(agent.session) }, { sessionId: agent.id, host, policy, identity, now: now(), recordsSetters: recordsSetters(),
      rowsOf: receivedBy, originOf, cut: partial,
      causeOf: cause => lookups.has(causeKey(cause)) ? lookups.get(causeKey(cause)).value : missing,
      oneTask: (child, at) => lookups.has(childKey(child, at)) ? lookups.get(childKey(child, at)).value ?? null : missing })
    const vetted = actor => about(actor, () => vet(actor, { policy, identity, now: now() }))
    const wrote = state.authors.filter(({ from }) => from === 'person').map(({ person }) => person.subjectId)
    const behind = turn.behind.map((actor) => {
      try { return vetted(actor) } catch (error) {
        // Without the identity plugin nobody is known, so a new message would not help either.
        if (!(error instanceof Refusal) || !GONE.has(error.code) || identity?.organizationId === undefined || wrote.length === 0 || wrote.includes(actor.subjectId)) throw error
        throw Object.assign(new Refusal(error.code, NEW_TURN), { who: error.who })
      }
    })
    const people = turn.actors.map(vetted)
    return { ...turn, host, policy, people, behind }
  }

  function check(agent, tool, target) {
    const acting = resolve(agent)
    const answers = acting.person ? [] : acting.sources.flatMap(source => acting.people.map(({ role }) =>
      noPersonPolicy(acting.policy, { source, operation: OPERATION[tool], role, workspaceId: target.workspaceId })))
    if (answers.includes('deny')) throw new Refusal(acting.policy.unknown ? 'policy-unavailable' : 'no-person-policy')
    // Nobody knows whose work this turn is (acting.js says why), so the agent may see which sessions there are, but not
    // act in the owner's name. The same holds for the turns that this one starts.
    if (acting.why.length > 0 && !acting.person && tool !== 'list') {
      for (const reason of acting.why) seldom('warn', `session ${agent.id} may only list sessions: ${reason}`)
      throw new Refusal(listOnly(acting.why))
    }
    for (const { principal, record } of acting.people) about(record, () => {
      const reason = decide(principal, REQUESTS[tool](target, acting.policy))
      if (reason !== undefined) throw new Refusal(reason)
    })
    return { ...acting, familyOnly: answers.includes('family') }
  }

  const nameOf = actor => actor.owner ? 'the owner' : `person ${actor.subjectId}`
  const who = people => people.map(({ record }) => nameOf(record)).join(', ')

  /** Note on a refusal whose rights it is about. */
  function about(actor, run) {
    try { return run() } catch (error) {
      if (error instanceof Refusal) error.who = nameOf(actor)
      throw error
    }
  }

  const written = new Map()
  /** Write a line at most once per period, with the number left out. An agent in a loop must not fill the log. */
  function seldom(level, line) {
    const time = now(), last = written.get(line)
    // A clock that was set back must not silence the line until it has caught up.
    if (last && time >= last.time && time - last.time < LOG_EVERY) { last.more++; return }
    written.delete(line)
    if (written.size >= LOG_KEYS) written.delete(written.keys().next().value)
    written.set(line, { time, more: 0 })
    ctx.logger[level](`workspace-session-messenger: ${line}${last?.more ? ` (and ${last.more} times before)` : ''}`)
  }

  function logged(agent, tool, run) {
    try { return run() } catch (error) {
      if (error instanceof Refusal) seldom('warn', `${tool} by session ${agent.id}${error.who ? ` for ${error.who}` : ''} refused: ${error.code}`)
      throw error
    }
  }

  return {
    prepare,
    /** Refuse a turn that acts for nobody before anything is said about the session it names. */
    identify: (agent, tool) => { logged(agent, tool, () => resolve(agent)) },
    /**
     * Admit one tool call.
     * @param first `false` for the repeated check right before the effect, which logs refusals only.
     * @throws {Refusal} with a named reason.
     */
    require(agent, tool, target, first = true) {
      const acting = logged(agent, tool, () => check(agent, tool, target))
      if (first && !acting.person) {
        const line = `${tool} by session ${agent.id} for ${who(acting.people)}, without a person (${acting.shows.join(', ')})`
        // Only reads have no rate limit. Every other action is written each time.
        if (tool === 'list') seldom('info', line)
        else ctx.logger.info(`workspace-session-messenger: ${line}`)
      }
      return acting
    },
    /** Whether `require` would admit this call now. For what a refusal of another tool may advise; nothing is logged. */
    allows(agent, tool, target) {
      try { check(agent, tool, target); return true } catch (error) { if (error instanceof Refusal) return false; throw error }
    },
    /**
     * Whether everybody this turn acts for, and everybody behind it, is known and may now open this session and write in it.
     * It decides what the frame of a message says, never whether the message is sent.
     */
    confirms(acting, sessionId) { return acting.confirmed === true && this.mayOpen(acting, sessionId) },
    /** The same for the people who are known, whether or not somebody else is behind the turn. */
    mayOpen(acting, sessionId) {
      try {
        return [...acting.people, ...acting.behind].every(({ principal }) =>
          // An error counts as no.
          [REQUESTS.open({ sessionId }), REQUESTS.send({ sessionId })].every(request => decide(principal, request) === undefined))
      } catch { return false }
    },
    /** The ids of the people who wrote in this turn; `undefined` if the turn is not found or somebody there has no id. For words only, never for a decision. */
    async writersOf(ref, signal) {
      const turn = ref.turn === undefined ? null : await lookTurn(ref, signal)
      const writers = turn?.authors.map(author => author.from === 'via' ? author.by ?? { from: 'stranger' } : author).filter(({ from }) => ['person', 'telegram', 'stranger', 'local'].includes(from))
      return writers?.every(({ from }) => from === 'person') ? [...new Set(writers.map(({ person }) => person.subjectId))] : undefined
    },
    /**
     * Whether a message that this session received could still be sent to it now, for the people in its ledger row: the test of `send`.
     * Somebody who was only not here for long counts as before.
     * @returns `state` is `ok`, `gone` or `unknown`; `final` says that waiting does not change it, `starting` that the Host itself is not ready to answer.
     */
    standing(sessionId, messageId) {
      const host = hostType()
      if (host === undefined) return { state: 'unknown', starting: true }
      const row = receivedBy(sessionId).get(messageId)
      // A Host of one owner has no members, so nobody can have left. Elsewhere a message without its people is nobody's.
      if (!row?.actors) return host === 'single-owner' ? { state: 'ok' } : { state: 'unknown', final: true }
      const policy = policies[host](), known = ctx.get('workainIdentity')
      // Neither the policy nor its last good copy can be read, so nobody knows who was stopped.
      if (policy.unknown) return { state: 'unknown' }
      const identity = known?.lastSeenAtMs && { organizationId: known.organizationId, currentRole: person => known.currentRole?.(person), lastSeenAtMs: () => now() }
      const test = actor => vet(actor, { policy, identity, now: now() })
      try {
        for (const actor of row.behind ?? []) test(actor)
        for (const actor of row.actors) {
          const refused = decide(test(actor).principal, REQUESTS.send({ sessionId }))
          if (refused !== undefined) return NO_RIGHT.has(refused) ? { state: 'gone', final: true } : { state: 'unknown', starting: true }
        }
        return { state: 'ok' }
      } catch (error) {
        if (!(error instanceof Refusal)) throw error
        // Where there is a member list, whoever is not on it has left, also if the Host has not seen them since its start.
        return error.code !== 'no-identity' && error.code !== 'identity-plugin-too-old' ? { state: 'gone', final: true }
          : identity?.organizationId === undefined ? { state: 'unknown', starting: true }
            : policy.members ? { state: 'gone', final: true } : { state: 'unknown' }
      }
    },
    /**
     * Refuse a turn that may not change a scheduled task of another session. `prepare` comes first.
     * @param sessionId the session the task belongs to; `null` if there is none, so that only the first rule can be asked.
     */
    mayEdit(agent, sessionId) {
      logged(agent, 'edit of a scheduled task', () => {
        const acting = resolve(agent)
        if (!acting.person) throw new Refusal('no-person-wrote')
        if (sessionId !== null) for (const { principal, record } of acting.people) about(record, () => {
          const reason = decide(principal, REQUESTS.send({ sessionId }))
          if (reason !== undefined) throw new Refusal(reason)
        })
      })
    },
    /** Whether everyone the turn acts for may see this one session. One decision per person and session. */
    visible: (acting, agentId, sessionId) => (!acting.familyOnly || sessionId === agentId)
      && acting.people.every(({ principal }) => decide(principal, { action: 'session/list', resources: [session(sessionId)] }) === undefined),
  }
}

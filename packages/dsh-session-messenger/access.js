import { actorsOf, Refusal, vet } from './acting.js'
import { noPersonPolicy } from './policy-file.js'

const session = id => ({ kind: 'session', id })
/**
 * What the Gateway would ask for the same thing done in the browser: action, resources and call arguments.
 * The arguments matter, a rule can depend on them.
 */
export const REQUESTS = {
  // The rows are decided one by one in `visible`; this is the call itself.
  list: () => ({ action: 'session/list', resources: [{ kind: 'global' }], args: { _request: {} } }),
  send: ({ sessionId }) => ({ action: 'session/prompt', resources: [session(sessionId)], args: { request: { sessionId } } }),
  create: ({ workspaceId }) => ({ action: 'session/create', resources: [{ kind: 'workspace', id: workspaceId }], args: { request: { workspaceId } } }),
  // Members archive through agents although the browser refuses them (operator, Q2). `memberArchive: false` ends that.
  archive: ({ sessionId }, policy) => policy.memberArchive ? REQUESTS.send({ sessionId })
    : { action: 'workspace/archiveSession', resources: [session(sessionId)], args: { request: { sessionId } } },
}
const OPERATION = { list: 'read', send: 'send', create: 'create', archive: 'archive' }

/**
 * The rights check in front of every tool. It can only refuse; every other check of the messenger stays.
 * @param hostType answers `tenancy`, `single-owner` or `undefined`.
 * @param policies one reader of the current policy per type of Host.
 * @param receivedBy reads the ledger rows of the messages a session received, by message id.
 * @param originOf lists whom the agent that created a session acted for.
 */
export function createAccess(ctx, { hostType, policies, readTurnState, receivedBy, originOf, now = Date.now }) {
  /** One decision. An empty list of resources would be allowed by `decide()`, so it is refused here. */
  function decide(principal, { action, resources, args }) {
    if (resources.length === 0) throw new Refusal('resource-invalid')
    const decision = ctx.remoteAccess.decide({ principal, action, resources, ...(args === undefined ? {} : { args }) })
    return decision.kind === 'allow' ? undefined : decision.reason ?? 'no-allow'
  }

  /** Who the active turn of this agent acts for, right now. Read again for every check; nothing is kept. */
  function resolve(agent) {
    const host = hostType()
    if (host === undefined) throw new Refusal('host-starting')
    const policy = policies[host]()
    // Through ctx.get each time: a kept reference would go on answering after the plugin was reloaded.
    const identity = ctx.get('workainIdentity')
    const state = readTurnState(agent.session)
    const rows = state?.relays.length ? receivedBy(agent.id) : new Map()
    const turn = actorsOf(state, { host, policy, organizationId: identity?.organizationId,
      rowOf: id => rows.get(id), origin: () => originOf(agent.id) })
    const people = turn.actors.map(actor => vet(actor, { policy, identity, now: now() }))
    return { ...turn, host, policy, people, relayIds: state.relays.map(relay => relay.id),
      rootTurns: rootTurnsOf(agent.id, state, rows) }
  }

  function check(agent, tool, target) {
    const acting = resolve(agent)
    const answers = acting.person ? [] : acting.sources.flatMap(source => acting.people.map(({ role }) =>
      noPersonPolicy(acting.policy, { source, operation: OPERATION[tool], role, workspaceId: target.workspaceId })))
    if (answers.includes('deny')) throw new Refusal(acting.policy.unknown ? 'policy-unavailable' : 'no-person-policy')
    for (const { principal } of acting.people) {
      const reason = decide(principal, REQUESTS[tool](target, acting.policy))
      if (reason !== undefined) throw new Refusal(reason)
    }
    return { ...acting, familyOnly: answers.includes('family') }
  }

  const who = people => people.map(({ record }) => record.owner ? 'the owner' : `person ${record.subjectId}`).join(', ')

  function logged(agent, tool, run) {
    try { return run() } catch (error) {
      if (error instanceof Refusal) ctx.logger.warn(`workspace-session-messenger: ${tool} by session ${agent.id} refused: ${error.code}`)
      throw error
    }
  }

  return {
    /** Refuse a turn that acts for nobody before anything is said about the session it names. */
    identify: (agent, tool) => { logged(agent, tool, () => resolve(agent)) },
    /**
     * Admit one tool call.
     * @param first `false` for the repeated check right before the effect, which logs refusals only.
     * @throws {Refusal} with a named reason.
     */
    require(agent, tool, target, first = true) {
      const acting = logged(agent, tool, () => check(agent, tool, target))
      if (first && !acting.person) ctx.logger.info(`workspace-session-messenger: ${tool} by session ${agent.id} for ${who(acting.people)}, without a person (${acting.sources.join(', ')})`)
      return acting
    },
    /** Whether everyone the turn acts for may see this one session. One decision per person and session. */
    visible: (acting, agentId, sessionId) => (!acting.familyOnly || sessionId === agentId)
      && acting.people.every(({ principal }) => decide(principal, { action: 'session/list', resources: [session(sessionId)] }) === undefined),
  }
}

/** The root turns a turn belongs to: those of the messages that started it, or itself. */
function rootTurnsOf(sessionId, state, rows) {
  const own = `${sessionId}#${state.turn}`
  const roots = new Set(state.relays.flatMap(relay => rows.get(relay.id)?.rootTurns ?? [own]))
  if (state.authors.length > 0 || roots.size === 0) roots.add(own)
  if (roots.size > 128) throw new Refusal('active-turn-unavailable-or-over-limit')
  return [...roots]
}

/** What a ledger row keeps of the people, sources and root turns behind it. */
export function recordOf(acting) {
  const actors = new Map(acting.people.map(({ record }) => [JSON.stringify(record), record]))
  return { actors: [...actors.values()], sources: acting.sources, rootTurns: acting.rootTurns }
}

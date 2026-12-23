import { MAX_STEPS } from './turn-state.js'

/** Who a turn acts for (design 3.1), and with which role (design 3.2). Nothing here reads tool arguments. */
export class Refusal extends Error {
  constructor(code) { super(`Session access: ${code}`); this.code = code }
}
const refuse = code => { throw new Refusal(code) }
const nobody = () => refuse('no-identity')

const OWNER = Object.freeze({ owner: true })
const RANK = { 'tenant-member': 1, 'tenant-admin': 2 }
const LISTED = { member: 'tenant-member', admin: 'tenant-admin' }
const DAY = 24 * 60 * 60 * 1000

/** Something this check needs from another log is not read yet, because it arrived meanwhile. Not a missing turn. */
function unread() {
  const error = new Refusal('active-turn-unavailable-or-over-limit')
  error.unread = true
  throw error
}

/** The chain behind a turn is longer than MAX_STEPS or goes round in a circle. The active turn then starts anew. */
class TooFar extends Error {}

/**
 * Find everyone the active turn acts for, and which root turns it belongs to.
 * @param state the turn state of the session `sessionId`.
 * @param facts `host`, `policy`, `identity`, `now`; `rowsOf(sessionId)` reads the ledger rows of the messages a session
 *   received, by message id; `originOf(sessionId)` lists whom the agent that created a session acted for;
 *   `causeOf(cause)` answers the turn state of another turn, `oneTask(child, at)` whether a subagent had one task only.
 *   Both answer `undefined` when nobody has looked yet.
 * @returns `actors`, the `sources` the policy is asked with, whether a `person` wrote in the turn, whether something
 *   of unknown origin is behind it (`readOnly`: it may only list), the `rootTurns`
 *   that a create counts for and the `messageRoots` that a message counts for, whether its messages are `counted`,
 *   what the log `shows`, and `notes` on what was not found.
 * @throws {Refusal} when one of the people cannot be determined: all must be known.
 */
export function actorsOf(state, { sessionId, host, policy, identity, now, rowsOf, originOf, causeOf, oneTask }) {
  if (!state?.active) refuse('no-active-turn')
  const single = host === 'single-owner'
  const notes = new Set(), busy = new Set(), done = new Map()

  /** The session's owner stands in, so with a member's rights at most: dsh does not record who caused the turn. */
  const capped = actors => single ? actors : actors.map(actor => ({ ...actor, cap: true }))
  const behindWebhook = (source) => {
    if (single) return [OWNER]
    const { webhook: people } = policy.identities
    const organizationId = identity?.organizationId
    if (source === null || organizationId === undefined || !Object.hasOwn(people, source)) nobody()
    // Nothing recorded a role for this person, so only the member list counts.
    return [{ tenantId: organizationId, subjectId: people[source], roles: null }]
  }
  const written = (author) => {
    if (author.from === 'person') return [author.person]
    if (single && author.from === 'telegram' && policy.ownerTelegramIds?.includes(author.id)) return [OWNER]
    return nobody()
  }
  /** The role this person has right now, whatever was recorded, or `undefined` if they may not act any more. */
  const roleNow = (actor) => {
    try { return vet(actor, { policy, identity, now }).role } catch (error) {
      if (error instanceof Refusal) return undefined
      throw error
    }
  }

  /** One turn: the active one, or one that it goes back to. `log` is the state that keeps the turns of its session. */
  function read(id, log, node, step) {
    const own = `${id}#${node.turn}`
    if (busy.has(own) || step > MAX_STEPS) throw new TooFar()
    busy.add(own)
    try {
      const result = done.get(own) ?? readTurn(id, log, node, step, own)
      if (step + result.steps > MAX_STEPS) throw new TooFar()
      done.set(own, result)
      return result
    } finally { busy.delete(own) }
  }

  function readTurn(id, log, node, step, own) {
    const known = new Map(), sources = new Set(), shows = new Set(), rootTurns = new Set(), messageRoots = new Set()
    let person = false, steps = 0, direct = false, counted = false, readOnly = false
    const add = (actors) => {
      if (!actors?.length) nobody()
      for (const actor of actors) {
        // Rows and logs can come from another type of Host.
        if ((actor.owner === true) !== single) nobody()
        known.set(JSON.stringify(actor), actor)
      }
    }
    const from = (source, shown = source) => { sources.add(source); shows.add(shown) }
    const root = (all, messages = all) => { for (const item of all) rootTurns.add(item); for (const item of messages) messageRoots.add(item) }
    const owner = () => {
      const { writer, local, webhook, via } = node.owner
      if (single) return local || writer === null ? [OWNER] : written(writer)
      if (writer) return capped(written(writer))
      const creator = originOf(id)
      if (creator?.length) return capped(creator)
      if (webhook !== null) return capped(behindWebhook(webhook))
      return via ? capped([via]) : nobody()
    }
    const tooFar = () => { if (step > 0) throw new TooFar() }
    /** The turn that `cause` names, if it and everyone behind it can be found. */
    const causing = (cause) => {
      if (cause === null) return undefined
      if (step === MAX_STEPS) return tooFar()
      const found = causeOf(cause)
      if (found === undefined) unread()
      if (found === null) return undefined
      try {
        return read(cause.sessionId, found, found, step + 1)
      } catch (error) {
        if (error instanceof TooFar) return tooFar()
        if (error instanceof Refusal && !error.unread) return undefined
        throw error
      }
    }
    /** The turn that started a job or a subagent. */
    const starting = ({ by, turn, child, at }) => {
      if (turn === null) return undefined
      if (step === MAX_STEPS) return tooFar()
      if (by === 'subagent') {
        const one = child === null ? false : oneTask(child, at)
        if (one === undefined) unread()
        if (!one) return undefined
      }
      if (turn === node.turn) return 'this turn'
      const record = log.kept.find(other => other.turn === turn)
      // The log keeps every turn that is not too far back.
      if (record === undefined) return tooFar()
      try { return read(id, log, record, step + 1) } catch (error) {
        if (error instanceof TooFar) return tooFar()
        throw error
      }
    }

    for (const author of node.authors) {
      if (author.from !== 'via' && author.from !== 'reply') direct = true
      switch (author.from) {
        case 'person': case 'telegram': case 'stranger': add(written(author)); person = true; break
        case 'via': {
          const cause = causing(author.cause)
          const people = author.by ? written(author.by) : owner()
          // The principal is a copy, so it brings no more than the turn that asked for the message had.
          const roles = cause?.actors.map(roleNow)
          add(roles?.every(role => role === 'admin') ? people : capped(people))
          counted = true
          if (cause) { root(cause.rootTurns, cause.messageRoots); readOnly ||= cause.readOnly; steps = Math.max(steps, cause.steps + 1) } else root([own])
          if (!cause || roles.includes(undefined)) {
            readOnly = true
            notes.add(`the turn behind a queued message of session ${id} ${cause ? 'is one of somebody who may not act any more' : 'was not found'}, so this turn may only list sessions`)
          }
          from('session-message')
          break
        }
        case 'webhook': add(behindWebhook(author.source)); from('webhook'); break
        case 'local':
          // On a tenancy Host this is `/plan`, a mod, ACP or the SDK: nobody signed it.
          add(owner())
          if (single) person = true
          else from('other')
          break
        case 'reply': break
        default: add(owner()); from(author.source)
      }
    }
    const rows = node.relays.length > 0 ? rowsOf(id) : undefined
    for (const relay of node.relays) {
      counted = true
      const row = rows.get(relay.id)
      // A row says for whom the sender acted. One from 0.3.2 does not, nor does a message of another plugin.
      if (row?.actors === undefined && relay.ledgered) nobody()
      add(row?.actors ?? owner())
      if (row === undefined) readOnly = true
      root(row ? row.rootTurns ?? [`message:${relay.id}`] : [own])
      from('session-message')
    }
    for (const item of node.started) {
      const start = starting(item)
      if (start === 'this turn') continue
      counted = true
      if (start) {
        add(start.actors)
        root(start.rootTurns, start.messageRoots)
        // Nobody wrote now, whoever wrote then. Without a person there either, both sources must be allowed.
        if (!start.person) for (const source of start.sources) sources.add(source)
        readOnly ||= start.readOnly
        steps = Math.max(steps, start.steps + 1)
      } else {
        // An agent can bring this about, so it must not lead out of a turn that may only read.
        add(owner()); root([own]); readOnly = true
        notes.add(`the turn that started a ${item.by} of session ${id} was not found, so the turn after it may only list sessions`)
      }
      from('session-message', item.by)
    }
    if (known.size === 0) {
      add(owner()); from('other')
      // Nothing but context, which starts no turn in the normal course. Only the answer to an agent's question does.
      if (!node.authors.some(author => author.from === 'reply')) readOnly = true
    }
    // Beyond the bound some identities are unknown. On a single-owner Host they could only be the owner.
    if (node.overflow && !(single && person)) refuse('active-turn-unavailable-or-over-limit')
    // A turn that a person, a timer or a webhook also started is a root turn: what it sends starts new counts.
    if (!counted) direct = true
    if (direct) { messageRoots.clear(); root([own]) }
    if (known.size > 64 || rootTurns.size > 128) refuse('active-turn-unavailable-or-over-limit')
    return { actors: [...known.values()], sources: [...sources], shows: [...shows], person, readOnly, steps, counted: !direct,
      rootTurns: [...rootTurns], messageRoots: [...messageRoots] }
  }

  return { ...read(sessionId, state, state, 0), notes: [...notes] }
}

/**
 * The one place that decides which current role counts (epic decision of 2026-12-23).
 * With a member list only listed people act. Without one, a role that is not known refuses.
 */
function currentRoles(listed, verified) {
  if (listed === undefined && verified === undefined) nobody()
  return [LISTED[listed], verified].filter(Boolean)
}

/**
 * The principal one actor is decided with: the lowest of the recorded and the current roles.
 * @throws {Refusal} when the person left, was stopped or is absent, or nothing says what they may do.
 */
export function vet(actor, { policy, identity, now }) {
  if (actor.owner === true) return { role: 'owner', principal: { kind: 'owner' }, record: OWNER }
  const { tenantId, subjectId } = actor
  if (identity?.organizationId === undefined || tenantId !== identity.organizationId) nobody()
  if (policy.stoppedPeople.includes(subjectId)) refuse('person-stopped')
  const verified = identity.currentRole?.({ tenantId, subjectId })
  const listed = policy.members && Object.hasOwn(policy.members, subjectId) ? policy.members[subjectId] : undefined
  if (policy.members && listed === undefined) refuse(verified === undefined ? 'no-identity' : 'person-not-a-member')
  // The person behind a webhook has no recorded role and needs the list.
  if (actor.roles === null && listed === undefined) nobody()
  const recorded = actor.roles === null ? [] : [actor.roles.reduce((best, role) => (RANK[role] ?? 0) > (RANK[best] ?? 0) ? role : best, undefined)]
  const roles = [...currentRoles(listed, verified), ...recorded, ...(actor.cap ? ['tenant-member'] : [])]
  // Someone without a role that these tools know gets nothing, reads included.
  if (roles.some(role => !Object.hasOwn(RANK, role ?? ''))) refuse('person-without-role')
  const role = roles.reduce((low, next) => RANK[next] < RANK[low] ? next : low)
  // Before 0.3.1 identity cannot say when somebody was last here.
  if (identity.lastSeenAtMs === undefined) refuse('identity-plugin-too-old')
  const seen = identity.lastSeenAtMs({ tenantId, subjectId })
  if (seen === undefined || now - seen > policy.absentDays * DAY) refuse('person-absent')
  return { role: role === 'tenant-admin' ? 'admin' : 'member', principal: { kind: 'tenant', tenantId, subjectId, roles: [role] },
    record: { tenantId, subjectId, roles: [role] } }
}

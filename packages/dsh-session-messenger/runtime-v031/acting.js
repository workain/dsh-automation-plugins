import { MAX_STEPS } from './turn-state.js'

/** Who a turn acts for (design 3.1), and with which role (design 3.2). Nothing here reads tool arguments. */
export class Refusal extends Error {
  constructor(code, hint) { super(`Session access: ${code}${hint ? `. ${hint}` : ''}`); this.code = code }
}
const keyOf = ({ sessionId, turn }) => `${sessionId}#${turn}`
/** What an agent can do that nobody stands behind. */
const NOBODY = 'No known person is behind this turn. That is so, for example, in a session that a timer opened and in which no person has written yet. Do not retry and do not look for a way around it; say so and wait until a person writes here.'
const refuse = code => { throw new Refusal(code, code === 'no-identity' ? NOBODY : undefined) }
const nobody = () => refuse('no-identity')

const OWNER = Object.freeze({ owner: true })
const RANK = { 'tenant-member': 1, 'tenant-admin': 2 }
const LISTED = { member: 'tenant-member', admin: 'tenant-admin' }
/** Why a turn may only list sessions. The log says it with these words, so that somebody can count them. */
const WHY = { row: 'message without a ledger row', kind: 'message of an unlisted kind', task: 'subagent with a second task', start: 'starting turn not found',
  cause: 'via without a usable cause', context: 'context only',
  owner: 'earlier owner of a turn unknown',
  answer: 'answer from an unknown person or without the asking turn', fork: 'fork where nobody wrote',
  old: 'row without the people behind it', limit: 'subagent message beyond a queue limit' }
/** The same for a timer. These are the codes that the tools answer with, too. */
const TIMER = { old: 'timer-from-older-build', lost: 'timer-people-not-found', host: 'timer-host-too-old', plugin: 'timer-plugin-too-old', nobody: 'timer-set-by-no-person' }
const TIMER_CODES = new Set(Object.values(TIMER))
/** The code for a turn that may only list sessions. */
export const listOnly = why => why.find(reason => TIMER_CODES.has(reason)) ?? 'message-without-record'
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
 * @param facts `host`, `policy`, `identity`, `now`; `recordsSetters` whether this dsh records who sets a timer;
 *   `rowsOf(sessionId)` reads the ledger rows of the messages a session received, by message id; `originOf(sessionId)` reads the row of the call that created a session;
 *   `causeOf(cause)` answers the turn state of another turn, `oneTask(child, at)` whether a subagent had one task only,
 *   `null` if that cannot be found. Both answer `undefined` when nobody has looked yet; `cut` whether some turns that set
 *   a timer were not looked for, because there are too many.
 * @returns `actors`, the people `behind` a queued message or a row, who must still be allowed to act too, the `sources` the policy
 *   is asked with, whether a `person` wrote in the turn, `why` it may only list sessions (empty if it may do more), the `rootTurns`
 *   that a create counts for and the `messageRoots` that a message counts for, whether its messages are `counted`,
 *   and what the log `shows`; `confirmed` says that nobody behind it is unknown, assumed or only stood in for an unsigned message. A turn is `ownerless` if an agent created its session and nobody knows any more for whom: the active one
 *   is refused then, and an earlier one counts as not found, except that the people it knows must still be allowed to act.
 * @throws {Refusal} when one of the people cannot be determined: all must be known.
 */
export function actorsOf(state, { sessionId, host, policy, identity, now, recordsSetters, rowsOf, originOf, causeOf, oneTask, cut = false }) {
  if (!state?.active) refuse('no-active-turn')
  const single = host === 'single-owner'
  const busy = new Set(), done = new Map()

  /**
   * Whether the ledger row of a message or a created session leaves open who is behind it. `other` says so (ledger.js).
   * A webhook is never certain: what it says comes from outside, whoever stands behind it. On a single-owner Host only a person or
   * another session's message is, because a timer that a webhook set also counts as the owner.
   */
  const unsure = ({ sources }) => sources === undefined || sources.includes('other') || sources.includes('webhook') || (single && sources.some(source => source !== 'session-message'))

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
      if (step + result.steps > MAX_STEPS && !result.ownerless) throw new TooFar()
      done.set(own, result)
      return result
    } finally { busy.delete(own) }
  }

  /** A turn of any session, if it and everyone behind it can be found. */
  function readRef(ref, step) {
    const found = causeOf(ref)
    if (found === undefined) unread()
    if (found === null) return undefined
    try { return read(ref.sessionId, found, found, step) } catch (error) {
      if (error instanceof Refusal && !error.unread) return undefined
      throw error
    }
  }

  function readTurn(id, log, node, step, own) {
    const known = new Map(), sources = new Set(), shows = new Set(), rootTurns = new Set(), messageRoots = new Set(), why = new Set(), behind = new Map(), setters = new Map()
    let person = false, steps = 0, direct = false, counted = false, ownerless = false, unproven = false
    const add = (actors) => {
      if (!actors?.length) nobody()
      for (const actor of actors) {
        // Rows and logs can come from another type of Host.
        if ((actor.owner === true) !== single) nobody()
        known.set(JSON.stringify(actor), actor)
      }
    }
    /** Who stood in while the first step ran. Somebody who wrote into the turn later is the owner by now. */
    const checkEarlier = () => {
      if (single || !node.earlierOwner) return
      try { check(standing(node.earlierOwner, () => why.add(WHY.owner))) } catch (error) {
        if (!(error instanceof Refusal)) throw error
        why.add(WHY.owner)
      }
    }
    const owner = () => { checkEarlier(); return standing(node.owner, () => { ownerless = true }) }
    const from = (source, shown = source) => { sources.add(source); shows.add(shown) }
    const root = (all, messages = all) => { for (const item of all) rootTurns.add(item); for (const item of messages) messageRoots.add(item) }
    /** @param lost is called when nobody knows whom the owner acts for. Then whoever is returned must be allowed to act, and no more. */
    const standing = ({ writer, local, webhook, via }, lost) => {
      if (single) return local || writer === null ? [OWNER] : written(writer)
      if (writer) return capped(written(writer))
      const creator = originOf(id)
      if (creator && unsure(creator)) unproven = true
      if (creator?.actors) { checkRow(creator); return capped(creator.actors) }
      // An agent created this session and nobody knows any more for whom. No later message without a person changes that.
      if (log.recorded) lost()
      // A fork copies the history, but not the row that says who is behind its source.
      if (log.session.inherited > 0) why.add(WHY.fork)
      if (webhook !== null) { unproven = true; return capped(behindWebhook(webhook)) }
      return via ? capped([via]) : nobody()
    }
    /** People for whom this turn does not act, but who asked for it. If one of them may not act any more, it may do nothing. */
    const check = (actors) => { for (const actor of actors) behind.set(JSON.stringify(actor), actor) }
    /** The same for the people whom a row names. One written before rows had them may leave somebody out. */
    const checkRow = (row) => { if (row.behind) check(row.behind); else why.add(WHY.old) }
    /** These people act because `asking` asked for it, so with no more than each of those may do now. */
    const askedBy = (asking, people) => asking.every(actor => roleNow(actor) === 'admin') ? people : capped(people)
    /** A turn that set a timer, `steps` before this one. `withSetters` reads it, each of them once. */
    const setBefore = (ref, steps) => {
      const key = keyOf(ref)
      if (!(setters.get(key)?.steps <= steps)) setters.set(key, { ref, steps })
    }
    /** What the turn before says about this one: how far back it goes, who must still be allowed to act, and why it may only list. */
    const pass = (before) => { steps = Math.max(steps, before.steps + 1); for (const reason of before.why) why.add(reason); check(before.behind)
      if (before.unproven) unproven = true
      for (const { ref, steps: far } of before.setters) setBefore(ref, far + 1) }
    // An ownerless turn counts as not found anyway, so it keeps the people it knows.
    const tooFar = () => { if (step > 0 && !ownerless) throw new TooFar() }
    /** The turn that `cause` names, if it and everyone behind it can be found. */
    const causing = (cause) => {
      if (cause === null) return undefined
      if (step === MAX_STEPS) return tooFar()
      let before
      try { before = readRef(cause, step + 1) } catch (error) {
        if (error instanceof TooFar) return tooFar()
        throw error
      }
      if (!before?.ownerless) return before
      // It counts as not found, but the people who are known must still be allowed to act.
      check(before.actors); check(before.behind)
      for (const { ref, steps: far } of before.setters) setBefore(ref, far + 1)
      return undefined
    }
    /** Everyone behind that turn must still be allowed to act. `false` if they cannot be found. */
    const checkTurn = (ref) => {
      // It adds nobody to itself.
      if (ref !== null && ref.sessionId === id && ref.turn === node.turn) return true
      const before = causing(ref)
      if (before) { pass(before); check(before.actors) }
      return before !== undefined
    }
    /** The people who set a timer. The owner stands in for them, so this only takes rights away. */
    const checkSetters = ({ setBy, unknown }) => {
      if (single) return
      if (unknown === 'unrecorded') why.add(recordsSetters ? TIMER.old : TIMER.host)
      else if (unknown === 'old-plugin') why.add(TIMER.plugin)
      else if (unknown !== null) why.add(unknown === 'older-build' ? TIMER.old : TIMER.lost)
      else if (setBy.length === 0) why.add(TIMER.nobody)
      for (const setter of setBy) {
        if (setter.person) check([setter.person])
        // It adds nobody to itself.
        else if (keyOf(setter) !== own) setBefore(setter, 1)
      }
    }
    /** Going on is a fresh decision of the person who answers, so only they are checked. Without one, the people behind the question count. */
    const checkAnswer = ({ signed, person, askedIn }) => {
      if (single) return
      if (person) check([person])
      else if (signed || !checkTurn(askedIn)) why.add(WHY.answer)
    }
    /** The turn that started a job or a subagent. */
    const starting = ({ by, turn, child, at }) => {
      if (turn === null) return undefined
      if (step === MAX_STEPS) return tooFar()
      if (by === 'subagent') {
        const one = child === null ? null : oneTask(child, at)
        if (one === undefined) unread()
        if (one === false) return 'second task'
        if (one === null) return undefined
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

    /** The turn after a job or a subagent, or one that a subagent wrote to, acts for the people of the turn that started it. */
    const follow = (item) => {
      const start = starting(item)
      // It adds nobody to the turn that started it.
      if (start === 'this turn') return
      counted = true
      if (start?.actors) {
        if (start.ownerless) ownerless = true
        add(start.actors); root(start.rootTurns, start.messageRoots); pass(start)
        // Nobody wrote now, whoever wrote then. Without a person there either, both sources must be allowed.
        if (!start.person) for (const source of start.sources) sources.add(source)
      } else {
        // An agent can bring this about, so it must not lead out of a turn that may only read.
        add(owner()); root([own]); why.add(start === 'second task' ? WHY.task : WHY.start)
      }
      from('session-message', item.by)
    }

    for (const author of node.authors) {
      if (author.from !== 'via' && author.from !== 'reply') direct = true
      switch (author.from) {
        case 'person': case 'telegram': case 'stranger': add(written(author)); person = true; break
        case 'via': {
          const cause = causing(author.cause)
          if (!author.by && !single) unproven = true
          const people = author.by ? written(author.by) : owner()
          // The principal is a copy, so it brings no more than the turn that asked for the message had.
          add(cause ? askedBy(cause.actors, people) : capped(people))
          counted = true
          if (cause) { root(cause.rootTurns, cause.messageRoots); pass(cause); check(cause.actors) } else { root([own]); why.add(WHY.cause) }
          from('session-message')
          break
        }
        case 'webhook': add(behindWebhook(author.source)); from('webhook'); unproven = true; break
        case 'local':
          // On a tenancy Host this is `/plan`, a mod, ACP or the SDK: nobody signed it.
          add(owner())
          if (single) person = true
          else { from('other'); unproven = true }
          break
        case 'reply': checkAnswer(author); if (!author.person && !single) unproven = true; break
        // On a single-owner Host nobody looks for who set it, and it can be the turn of a webhook.
        default: add(owner()); checkSetters(author); from(author.source); if (single) unproven = true
      }
    }
    if (node.earlierOwner?.alone) checkEarlier()
    const rows = node.relays.length > 0 ? rowsOf(id) : undefined
    for (const relay of node.relays) {
      const row = rows.get(relay.id)
      // The row says for whom the sender acted. One from 0.3.2 does not. A subagent's message has none, but dsh names the sender.
      if (row?.actors === undefined && relay.ledgered) nobody()
      if (row === undefined && relay.origin) { follow(relay.origin); continue }
      counted = true
      if (row && unsure(row)) unproven = true
      if (row?.actors) { checkRow(row); add(askedBy(row.behind ?? [], row.actors)) } else add(owner())
      if (row === undefined) why.add(relay.beyond ? WHY.limit : relay.known ? WHY.row : WHY.kind)
      const messages = row ? row.rootTurns ?? [`message:${relay.id}`] : [own]
      root(row?.createRootTurns ?? messages, messages)
      from('session-message')
    }
    for (const item of node.started) follow(item)
    if (known.size === 0) {
      add(owner()); from('other'); unproven = true
      // Nothing but context, which starts no turn in the normal course. Only the answer to an agent's question does.
      if (!node.authors.some(author => author.from === 'reply')) why.add(WHY.context)
    }
    // Beyond the bound some identities are unknown. On a single-owner Host they could only be the owner.
    if (node.overflow && !(single && person)) refuse('active-turn-unavailable-or-over-limit')
    // A turn that a person, a timer or a webhook also started is a root turn: what it sends starts new counts.
    if (!counted) direct = true
    if (direct) { messageRoots.clear(); root([own]) }
    if (known.size > 64 || behind.size > 64 || rootTurns.size > 128) refuse('active-turn-unavailable-or-over-limit')
    return { actors: [...known.values()], behind: [...behind.values()], setters: [...setters.values()], sources: [...sources], shows: [...shows], person, ownerless, unproven, why: [...why], steps, counted: !direct,
      rootTurns: [...rootTurns], messageRoots: [...messageRoots] }
  }

  /**
   * Add the people behind every turn that set a timer. A timer that changes itself names all its earlier turns, and each
   * of those names the ones before. So each turn is read once, at its shortest distance, and only that one has the limit
   * of MAX_STEPS. How many there can be is limited where the logs are read (access.js), which `cut` tells. This only takes rights away, so the way that leads to a turn does not matter, and a circle adds nobody.
   */
  function withSetters(active) {
    const people = new Map(active.behind.map(actor => [JSON.stringify(actor), actor])), why = new Set(active.why)
    const seen = new Set([keyOf({ sessionId, turn: state.turn })]), levels = []
    const plan = (setters, at) => { for (const { ref, steps } of setters) (levels[at + steps] ??= []).push(ref) }
    let lost = cut, unproven = active.unproven
    plan(active.setters, 0)
    // Every step goes back at least one turn, so a level is complete when its turn comes.
    for (const [at, refs] of levels.entries()) for (const ref of refs ?? []) {
      if (seen.has(keyOf(ref))) continue
      if (at > MAX_STEPS) { lost = true; continue }
      seen.add(keyOf(ref))
      let before
      try { before = readRef(ref, at) } catch (error) { if (!(error instanceof TooFar)) throw error }
      if (before === undefined) { lost = true; continue }
      if (before.unproven) unproven = true
      if (before.ownerless) lost = true
      else for (const reason of before.why) why.add(reason)
      for (const actor of [...before.behind, ...before.actors]) people.set(JSON.stringify(actor), actor)
      plan(before.setters, at)
    }
    if (lost) why.add(TIMER.lost)
    if (people.size > 64) refuse('active-turn-unavailable-or-over-limit')
    const { setters, ownerless, unproven: _, ...turn } = active
    return { ...turn, behind: [...people.values()], why: [...why], confirmed: !unproven && why.size === 0 }
  }

  const active = read(sessionId, state, state, 0)
  if (active.ownerless) nobody()
  return withSetters(active)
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
  // The one who set a timer comes without a recorded role, and that is no reason to refuse.
  const recorded = !actor.roles ? [] : [actor.roles.reduce((best, role) => (RANK[role] ?? 0) > (RANK[best] ?? 0) ? role : best, undefined)]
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

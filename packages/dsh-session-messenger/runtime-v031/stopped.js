/**
 * Sessions that somebody stopped. dsh writes at the end of a turn why it was aborted, so this holds after a restart too:
 * `user` for a person, on the page or through an agent, `parent` for an agent on its own (subtree.js).
 */

import { NOTICE_KIND } from './notice.js'

/** A rule that the product owner may still change. */
export const RULES = Object.freeze({
  /** A message from a turn in which a person wrote wakes a stopped session. */
  personWakes: true,
})

export const causeOf = acting => ({ kind: acting.person ? 'user' : 'parent' })

const byPerson = ({ source }) => source?.kind === 'user'
/**
 * The starts and ends of the turns of this session itself, and where one took a person's message. A turn that was `blocked` never got
 * to the model, for example a late report in an archived session, so it changes nothing about a stop before it.
 * `at` is the place in this session's own log.
 */
function turnsOf(session) {
  const list = []
  for (const [at, { type, data }] of session.snapshotEvents(session.inheritedEventCount).entries()) {
    if (type === 'turn/start') list.push({ type, at })
    else if (type === 'user/message' && byPerson(data)) list.push({ type })
    else if (type === 'turn/end') { if (data?.reason?.kind === 'blocked' && list.at(-1)?.type === 'turn/start') list.pop(); else list.push({ type, reason: data?.reason }) }
  }
  return list
}
/** A subagent is stopped by its own parent, which goes on with it as it likes. */
const whoEnded = (session, end) => session.header?.origin === 'subagent' || end?.reason?.kind !== 'aborted' ? undefined
  : { user: 'person', parent: 'agent' }[end.reason.reason?.kind]
/** Who stopped this session: `person`, `agent`, or `undefined` if its last turn ended in another way or still runs. A fork has no turn of its own yet. */
export function stoppedBy(session) {
  const last = turnsOf(session).at(-1)
  return last?.type === 'turn/end' ? whoEnded(session, last) : undefined
}

/**
 * Whether a session's message starts a turn there. A session that works takes it by itself afterwards, and one that is being
 * stopped right now must not start again because of it.
 * An agent on its own stops only sessions that have a creator. Another one with that reason was not stopped by anybody.
 * @param from the `id` of the sender, whether a `person` wrote in its turn, and the ids of the sessions `above` the target (children.js).
 */
export function wakes(target, { id, person, above }, rules = RULES) {
  if (target.status !== 'idle') return false
  const by = stoppedBy(target.session)
  return by === undefined || (person && rules.personWakes) || (by === 'agent' && (above.length === 0 || above.includes(id)))
}

/**
 * The last turn that somebody stopped: `of` says who, `justNow` whether it was the turn right before this one, and `open` whether no
 * person's message had a turn since. `until` is the place in the log where the first turn with such a message began.
 */
function lastStop(session) {
  let of, justNow = false, until = Infinity, start = 0
  for (const item of turnsOf(session)) {
    if (item.type === 'turn/start') start = item.at
    if (item.type === 'user/message') until = Math.min(until, start)
    if (item.type !== 'turn/end') continue
    const who = whoEnded(session, item)
    justNow = who !== undefined
    if (justNow) { of = who; until = Infinity }
  }
  return { of, justNow, until, open: of !== undefined && until === Infinity }
}
/** Whether one of these messages was in the queue before a person's message had its turn after the stop. The log says so after a restart too. */
function waitedOver(session, { of, until }, messages) {
  if (of === undefined) return false
  const ids = new Set(messages.map(({ id }) => id))
  return session.snapshotEvents(session.inheritedEventCount)
    .some(({ type, data }, at) => at < until && type === 'agent/inbox/spliced' && data.inserted?.some(({ id }) => ids.has(id)))
}

const NOTE = {
  person: 'A person stopped an earlier turn here. What that turn was doing is cancelled: do not take it up again and do not repeat its last step, unless a person asks for that here. A message of another session, a report or a timer does not ask for it. This also holds for the messages that waited meanwhile and come next.',
  agent: 'A session above this one stopped an earlier turn here: the one that created it, or the one that created that. What that turn was doing is cancelled: do not take it up again and do not repeat its last step, unless a person or a session above this one asks for it.',
}
const NEWER = ' A person has written a newer message here. It comes after the messages that waited before it, this one included. Do here only what this message itself needs, and start nothing bigger: what the person wants now is in their own message.'
const SINCE = ' A person has written here since the stop, in a turn before this one, and what they wrote counts. The message of this turn waited meanwhile. Do here only what this message itself needs, and start nothing bigger.'
/**
 * Say in the first turn after a stop that the earlier order is cancelled. Otherwise the model finds it unfinished in its history and
 * goes on with it, whatever started this turn. The messages that waited are read later than the person's (personFirst), so each of
 * their turns says it again. Those of other plugins can still run before it. The model cannot see it yet, so these turns say that it follows.
 */
export function noteStop(ctx, { createUserMessage, aboveOf }) {
  return ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || step !== 1 || messages.length === 0) return decision
    const stop = lastStop(agent.session), own = messages.some(byPerson)
    if (stop.of === undefined || (stop.of === 'agent' && aboveOf(agent.id).length === 0)) return decision
    const newer = stop.open && !own && [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(byPerson)
    const since = !stop.open && !own && waitedOver(agent.session, stop, messages)
    if (!stop.justNow && !newer && !since) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: NOTE[stop.of] + (newer ? NEWER : since ? SINCE : '') }],
      source: { kind: NOTICE_KIND, form: 'notice', summary: 'The earlier order was stopped' } })] }
  })
}

/**
 * After a stop a person's message gets its turn before the messages of sessions that waited. dsh takes one message for each turn from
 * the front of its queue, so without this the model reads them first, and goes on with the cancelled order in spite of the line above.
 *
 * Only messages of this plugin move, behind the last one of a person, and they keep their order. To move means to remove and to add
 * again: other plugins would take that for a cancelled message, and the page would take the person's own for one that failed.
 */
export function personFirst(ctx) {
  const order = ({ inbox, session }) => {
    const queue = inbox.nextTurn, last = queue.findLastIndex(byPerson)
    const waiting = queue.slice(0, Math.max(last, 0)).filter(({ source }) => source?.ledgered === true)
    if (waiting.length === 0) return
    const stop = lastStop(session)
    if (!stop.open && !waitedOver(session, stop, waiting)) return
    // Nothing may be awaited from here on. dsh writes both changes to the disk together.
    for (const { id } of waiting) inbox.remove(id)
    inbox.splice('next-turn', last + 1 - waiting.length, 0, waiting)
  }
  // Before the first turn takes a message, and also when the person wrote while the stop was still running.
  const starting = ctx.on('agent/status', ({ agent, status }) => { if (status === 'running') order(agent) })
  // A session that works takes the next message without a new start.
  const written = ctx.on('agent/inbox/inserted', ({ agent, message }) => { if (byPerson(message) && agent.status === 'running') order(agent) })
  return () => { starting(); written() }
}

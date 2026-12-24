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
 */
function turnsOf(session) {
  const list = []
  for (const { type, data } of session.snapshotEvents(session.inheritedEventCount)) {
    if (type === 'turn/start') list.push({ type })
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

/** Who stopped the last turn that somebody stopped, as long as no turn after it took a person's message, and whether that was the turn right before this one. */
function lastStop(session) {
  let by, justNow = false
  for (const item of turnsOf(session)) {
    if (item.type === 'user/message') by = undefined
    if (item.type !== 'turn/end') continue
    const who = whoEnded(session, item)
    justNow = who !== undefined
    by = who ?? by
  }
  return { by, justNow }
}

const NOTE = {
  person: 'A person stopped an earlier turn here. What that turn was doing is cancelled: do not take it up again and do not repeat its last step, unless a person asks for that here. A message of another session, a report or a timer does not ask for it. This also holds for the messages that waited meanwhile and come next.',
  agent: 'A session above this one stopped an earlier turn here: the one that created it, or the one that created that. What that turn was doing is cancelled: do not take it up again and do not repeat its last step, unless a person or a session above this one asks for it.',
}
const NEWER = ' A person has written a newer message here. It comes after the messages that waited before it, this one included. Do here only what this message itself needs, and start nothing bigger: what the person wants now is in their own message.'
/**
 * Say in the first turn after a stop that the earlier order is cancelled. Otherwise the model finds it unfinished in its history and
 * goes on with it, whatever started this turn. Messages that waited run before the message of a person who writes then. The model
 * cannot see that one yet, so each of these turns says it, and that a newer message follows.
 */
export function noteStop(ctx, { createUserMessage, aboveOf }) {
  return ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || step !== 1 || messages.length === 0) return decision
    const { by, justNow } = lastStop(agent.session)
    const newer = !messages.some(byPerson) && [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(byPerson)
    if (by === undefined || !(justNow || newer) || (by === 'agent' && aboveOf(agent.id).length === 0)) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: NOTE[by] + (newer ? NEWER : '') }],
      source: { kind: NOTICE_KIND, form: 'notice', summary: 'The earlier order was stopped' } })] }
  })
}

/**
 * Sessions that somebody stopped. dsh writes at the end of a turn why it was aborted, so this holds after a restart too:
 * `user` for a person, on the page or through an agent, `parent` for an agent on its own (subtree.js).
 */

import { NOTICE_KIND } from './notice.js'

/** Two rules that the product owner may still change; each works without the other. */
export const RULES = Object.freeze({
  /** A person's message runs before the messages that waited in the stopped session. */
  personFirst: true,
  /** A message from a turn in which a person wrote wakes a stopped session. */
  personWakes: true,
})

export const causeOf = acting => ({ kind: acting.person ? 'user' : 'parent' })

/**
 * The starts and ends of the turns of this session itself. A turn that was `blocked` never got to the model, for example
 * a late report in an archived session, so it changes nothing about a stop before it.
 */
function turnsOf(session) {
  const list = []
  for (const { type, data } of session.snapshotEvents(session.inheritedEventCount)) {
    if (type === 'turn/start') list.push({ type })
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
 * @param from the `id` of the sender, whether a `person` wrote in its turn, and the `creator` of the target.
 */
export function wakes(target, { id, person, creator }, rules = RULES) {
  if (target.status !== 'idle') return false
  const by = stoppedBy(target.session)
  return by === undefined || (person && rules.personWakes) || (by === 'agent' && (id === creator || creator === undefined))
}

/**
 * Put a person's message in a stopped session before the messages of others that wait there. Several of people keep their order.
 * One step replaces the whole queue, so that a stop of the Host loses nothing. Each message still gets a turn of its own.
 */
export function personFirst(ctx, rules = RULES) {
  return ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!rules.personFirst || message.source?.kind !== 'user' || agent.status !== 'idle') return
    const list = agent.inbox.nextTurn, byPerson = ({ source }) => source?.kind === 'user'
    // One that is to join the next step is not in this queue.
    if (!list.some(({ id }) => id === message.id) || stoppedBy(agent.session) === undefined) return
    const sorted = [...list.filter(byPerson), ...list.filter(item => !byPerson(item))]
    if (sorted.some(({ id }, index) => id !== list[index].id)) agent.inbox.splice('next-turn', 0, list.length, sorted)
  })
}

const NOTE = {
  person: 'A person stopped the turn before this one. What it was doing is cancelled: do not take it up again and do not repeat its last step, unless a person asks for that here. A message of another session, a report or a timer does not ask for it. This also holds for the messages that waited meanwhile and come next.',
  agent: 'The session that created this one stopped the turn before this one. What it was doing is cancelled: do not take it up again and do not repeat its last step, unless a person or that session asks for it.',
}
/**
 * Say once, in the first turn after a stop, that the earlier order is cancelled. Otherwise the model finds it unfinished in its history
 * and goes on with it, whatever started this turn. The line stays in the log, so the turns that follow have it too.
 */
export function noteStop(ctx, { createUserMessage, creatorOf }) {
  return ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || step !== 1 || messages.length === 0) return decision
    const by = whoEnded(agent.session, turnsOf(agent.session).findLast(({ type }) => type === 'turn/end'))
    if (by === undefined || (by === 'agent' && creatorOf(agent.id) === undefined)) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: NOTE[by] }],
      source: { kind: NOTICE_KIND, form: 'notice', summary: 'The earlier order was stopped' } })] }
  })
}

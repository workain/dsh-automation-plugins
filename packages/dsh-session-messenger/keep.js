/**
 * Messages of sessions that still wait when dsh closes their session: at a stop of the Host, or when it goes to sleep.
 *
 * dsh cancels everything that waits in a session right before it closes it. This puts the messages of this plugin back into the
 * same queue at that moment. The log of the session is still open then, so after the next start they lie there as before: the same
 * messages in the same order, and nothing starts because of them. There is no second copy that could be delivered twice. A dsh that
 * keeps the queue itself reports nothing as cancelled, and then this does nothing.
 *
 * dsh also forgets what a turn has taken out of the queue when the turn is cut before the message is in the history: while the prompt
 * or the request is prepared, or while a plugin like this one makes the turn wait. That goes back to the front of its queue.
 */

/**
 * Whether the owner of this one session closes it on purpose, and not because a plugin or the whole Host is unloaded. Then dsh's rule
 * is that its queue ends with it. dsh says this only in the text of the reason. With another text the messages stay.
 */
const onPurpose = (signal, id) => signal.reason?.message === `agent "${id}" lifecycle disposed`
/** The same for a session that dsh is closing. Without the signal nobody can tell, and then nothing is put back. */
const closedOnPurpose = ({ id, lifetimeSignal }) => typeof lifetimeSignal?.aborted !== 'boolean' || onPurpose(lifetimeSignal, id)

// Shared by all copies of this plugin: after a reload the listeners of the first one are still there.
const TAKEN = Symbol.for('workspace-session-messenger/taken')
/**
 * What the running turn of this agent took out of the queues, in order; the ids that were `withheld` from the model, whose receipts say
 * that they did not arrive; and whether the turn was `ended` by this plugin without a stop.
 */
export function takenBy(agent, turn) {
  if (agent[TAKEN]?.turn !== turn) agent[TAKEN] = { turn, messages: [], withheld: new Set(), ended: false }
  return agent[TAKEN]
}

/** Put back what a cut turn had taken and the history does not have. It starts nothing. */
function putBack(agent) {
  const { turn, messages, withheld, ended } = agent[TAKEN] ?? {}
  if (!messages?.length) return
  delete agent[TAKEN]
  const all = agent.session.snapshotEvents(), events = all.slice(all.findLastIndex(({ type, data }) => type === 'turn/start' && data.turn === turn) + 1)
  const reason = events.findLast(({ type }) => type === 'turn/end')?.data.reason
  if (!ended && reason?.kind !== 'aborted') return
  // An archive that stops the session drops its queue, and so does whoever closes this one session on purpose.
  // Asked through the session, because at a stop of the Host this plugin can be gone already.
  if (agent.ctx.get('workspaceRegistry')?.archivedSessionIds.includes(agent.id) || (reason.reason?.kind === 'disposed' && closedOnPurpose(agent))) return
  // The log names the queue of each message: what a turn takes is removed without an `outcome`.
  const taken = events.flatMap(({ type, data }, at) => type === 'agent/inbox/spliced' && data.removedCount > 0 && data.outcome === undefined ? Array(data.removedCount).fill({ target: data.target, at }) : [])
  // All that a step takes gets into the history at once. So whatever was taken before the last entry there is done with.
  // An entry that replaces older ones is the summary of a compaction. It is written before the step's own messages and says nothing about them.
  const read = events.findLastIndex(({ type, surfaceOp }) => type === 'user/message' && typeof surfaceOp !== 'object')
  // Counted from the end, because the plugin can be loaded in the middle of a turn.
  const cut = messages.map((message, index) => ({ message, ...taken.at(index - messages.length) })).filter(({ at }) => at > read)
  // A turn without a message of a session is left to dsh. In one with it, the person's own message goes back too. What belongs to
  // another plugin stays lost as before: a timer, for example, looks itself whether its prompt ran.
  if (!cut.some(({ message }) => message.source?.ledgered === true)) return
  const gone = new Set([...withheld, ...[...agent.inbox.nextTurn, ...agent.inbox.nextStep].map(({ id }) => id)])
  const back = cut.filter(({ message: { id, source } }) => !gone.has(id) && (source?.ledgered === true || source?.kind === 'user'))
  for (const target of ['next-step', 'next-turn']) {
    const own = back.filter(item => item.target === target).map(({ message }) => message)
    if (own.length > 0) agent.inbox.splice(target, 0, 0, own)
  }
}

/** @returns the function that ends it for sessions that are opened later. Those that are open keep it until they close. */
export function keepWaiting(ctx) {
  let warned = false
  const watch = ({ agent }) => {
    // Nobody sends to a subagent, and one that is started again must not begin with old messages.
    if (agent.session?.header?.origin === 'subagent') return
    agent.ctx.on('agent/inbox/claimed', ({ message, turn }) => {
      const { messages } = takenBy(agent, turn)
      if (!messages.includes(message)) messages.push(message)
    })
    // Right after the end of a cut turn is logged, before anything can start the next one and before the log is closed. While dsh
    // writes that end nobody may write to the log.
    agent.ctx.on('agent/status', ({ status }) => { if (status === 'idle') putBack(agent) })
    // Aborted before dsh clears the queue of a session that it closes, and by nothing else: a removed message, a stop and an archive
    // look the same in the event, but must not come back. dsh does not promise this field to plugins.
    const signal = agent.lifetimeSignal
    if (typeof signal?.aborted !== 'boolean') {
      if (!warned) ctx.logger.warn('workspace-session-messenger: this dsh does not show when it closes a session (agent.lifetimeSignal). Messages that wait in a session may be lost when the Host stops')
      warned = true
      return
    }
    // It belongs to the agent and not to the plugin: at a stop dsh unloads both in no fixed order, and the agent's own end comes after its queue.
    agent.ctx.on('agent/inbox/discarded', ({ message }) => {
      if (message.source?.ledgered !== true || !signal.aborted || onPurpose(signal, agent.id)) return
      // After a reload of the plugin there are two of these.
      if (!agent.inbox.nextTurn.some(({ id }) => id === message.id)) agent.send(message, 'next-turn', false)
    })
  }
  for (const agent of ctx.agents?.list?.() ?? []) watch({ agent })
  return ctx.on('agent/created', watch)
}

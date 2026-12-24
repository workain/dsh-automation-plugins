/**
 * Messages of sessions that still wait when dsh closes their session: at a stop of the Host, or when it goes to sleep.
 *
 * dsh cancels everything that waits in a session right before it closes it. This puts the messages of this plugin back into the
 * same queue at that moment. The log of the session is still open then, so after the next start they lie there as before: the same
 * messages in the same order, and nothing starts because of them. There is no second copy that could be delivered twice. A dsh that
 * keeps the queue itself reports nothing as cancelled, and then this does nothing.
 */

/**
 * Whether the owner of this one session closes it on purpose, and not because a plugin or the whole Host is unloaded. Then dsh's rule
 * is that its queue ends with it. dsh says this only in the text of the reason. With another text the messages stay.
 */
const onPurpose = (signal, id) => signal.reason?.message === `agent "${id}" lifecycle disposed`
/** The same for a session that dsh is closing. Without the signal nobody can tell, and then nothing is put back. */
export const closedOnPurpose = ({ id, lifetimeSignal }) => typeof lifetimeSignal?.aborted !== 'boolean' || onPurpose(lifetimeSignal, id)

/** @returns the function that ends it for sessions that are opened later. Those that are open keep it until they close. */
export function keepWaiting(ctx) {
  let warned = false
  const watch = ({ agent }) => {
    // Nobody sends to a subagent, and one that is started again must not begin with old messages.
    if (agent.session?.header?.origin === 'subagent') return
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

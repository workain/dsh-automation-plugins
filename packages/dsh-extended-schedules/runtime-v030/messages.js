/** What became of the messages that the plugin sent before the Host stopped. */

/** How long after its run a message is still looked for. Each start reads the log of every session concerned. */
export const LOOK_BACK_MS=7*86_400_000
export const LOST_NOTE='The message was lost when the Host stopped, before the session read it. It is not sent again.'

/**
 * Whether a message is gone for good: the session never read it, and it does not wait in its queue either. A clean stop
 * empties the queue of a busy session, and a kill can come before the message is on disk.
 * @param events the whole log of the session, in order.
 */
export function isLost(events,messageId) {
  const queues={}
  for(const {type,data}of events) {
    if(type==='user/message'&&data.id===messageId)return false
    if(type==='agent/inbox/spliced')(queues[data.target]??=[]).splice(data.start,data.removedCount??0,...data.inserted.map(message=>message.id))
  }
  return !Object.values(queues).flat().includes(messageId)
}

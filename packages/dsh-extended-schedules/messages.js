/** What became of the messages that the plugin sent before the Host stopped. */

/** How long after its run a message is still looked for. Each start reads the log of every session concerned. */
export const LOOK_BACK_MS=7*86_400_000
export const LOST_NOTE='The message was lost when the Host stopped, before the session read it. It is not sent again.'

/**
 * Whether a message is gone for good: the session never read it, and it does not wait in its queue either. A clean stop
 * empties the queue of a busy session, and a kill can come before the message is on disk.
 *
 * A message that a turn has just taken is not lost: dsh takes it out of the queue, waits for its hooks, and only then logs
 * it. After a kill in between it is lost all the same, because dsh ends the open turn of a session that nobody has open.
 * @param events the whole log of the session, in order.
 */
export function isLost(events,messageId) {
  const queues={}
  // Only inside a turn; a removal by the stop or by a person has an `outcome`.
  let taken
  for(const {type,data}of events) {
    if(type==='user/message'&&data.id===messageId)return false
    if(type==='turn/start')taken=[]
    if(type==='turn/end')taken=undefined
    if(type==='agent/inbox/spliced') {
      const removed=(queues[data.target]??=[]).splice(data.start,data.removedCount??0,...data.inserted.map(message=>message.id))
      if(!data.outcome)taken?.push(...removed)
    }
  }
  return ![...Object.values(queues).flat(),...taken??[]].includes(messageId)
}

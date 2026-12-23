/** What became of the messages that the plugin sent before the Host stopped. */

/** How long after its run a message is still looked for. Each start reads the log of every session concerned. */
export const LOOK_BACK_MS=7*86_400_000
export const LOST_NOTE='The message was lost when the Host stopped, before the session read it. It is not sent again.'

/**
 * Where a message is: `read`, `queued`, or `taken` by the open turn; undefined if it is nowhere.
 *
 * dsh takes a message out of the queue, waits for its hooks, and only then logs it. After a kill in between it is nowhere,
 * because dsh ends the open turn of a session that nobody has open.
 * @param events the whole log of the session, in order.
 */
export function whereIs(events,messageId) {
  const queues={}
  // Only inside a turn; a removal by the stop or by a person has an `outcome`.
  let taken
  for(const {type,data}of events) {
    if(type==='user/message'&&data.id===messageId)return 'read'
    if(type==='turn/start')taken=[]
    if(type==='turn/end')taken=undefined
    if(type==='agent/inbox/spliced') {
      const removed=(queues[data.target]??=[]).splice(data.start,data.removedCount??0,...data.inserted.map(message=>message.id))
      if(!data.outcome)taken?.push(...removed)
    }
  }
  return Object.values(queues).flat().includes(messageId)?'queued':taken?.includes(messageId)?'taken':undefined
}
/** Whether a message is gone for good. A clean stop empties the queue of a busy session, and a kill can come before the message is on disk. */
export const isLost=(events,messageId)=>!whereIs(events,messageId)

import { createHash } from 'node:crypto'
import { MAX_RECEIPTS, messageLimit, recordOfMessage } from './ledger.js'
import { composeMessage, LIMITS } from './service.js'

const fail = code => { throw new Error(`Session lifecycle: ${code}`) }
const keyOf = id => createHash('sha256').update(`task\0${id}`).digest('hex')

/**
 * The first message of a session that is created with a task. It is an ordinary session message with a row in the ledger of
 * messages, so it counts like one (not at all for a child), its turn acts for the people in that row, and the new session can answer it.
 * @param receipts the ledger of messages.
 * @param relations reads who is parent and child now (parentsAndChildren in ledger.js).
 */
export function createTasks({ receipts, relations = () => () => false, createUserMessage, freezeMessage }) {
  return {
    compose: (senderId, text) => composeMessage({ createUserMessage, freezeMessage }, senderId, text, { task: true }),
    /** Refuse a message that this request may not send any more. The task of a new `child` has no limit; the ledger does not name it yet. */
    requireRoom(acting, from, to, child) {
      if (child) return
      const related = relations()
      if ([...receipts.entries()].filter(([, row]) => !related(row.sender, row.target)).length >= MAX_RECEIPTS) fail('durable-ledger-full')
      const limit = messageLimit(receipts, acting, from, to, related)
      if (limit) fail(LIMITS[limit])
    },
    /** Whether there are receipts of messages between these two. */
    wrote: (a, b) => [...receipts.entries()].some(([, { sender, target }]) => (sender === a && target === b) || (sender === b && target === a)),
    reserve: (acting, { signature, sender, sessionId, workspaceId, incarnation, createdAt }, messageId) => receipts.put(keyOf(messageId), { signature, sender, target: sessionId,
      workspaceId, incarnation, messageId, status: 'reserved', createdAt, depth: 0, ...recordOfMessage(acting) }),
    /** Note what became of it. A refused one is given back to the limits, one with an unknown outcome is not. */
    async settle(messageId, status) {
      const row = receipts.get(keyOf(messageId))
      // A stop between the two ledgers leaves a session without this row.
      if (row?.status !== 'reserved') return
      const reason = { rejected: 'admission-changed-before-enqueue', unknown: 'delivery-or-persistence-not-confirmed' }[status]
      await receipts.put(keyOf(messageId), { ...row, status, ...(reason ? { reason } : {}) })
    },
  }
}

/** Whether a log has this message, in the queue or read. */
export const hasMessage = (events, id) => events.some(({ type, data }) => (type === 'user/message' && data.id === id)
  || (type === 'agent/inbox/spliced' && data.inserted?.some(message => message.id === id)))

import { setTimeout as sleep } from 'node:timers/promises'
import { takenBy } from './keep.js'

/**
 * A message of another session can wait for days. This looks again, right before its text gets to the model, whether the people behind
 * it may still write here, with the test that was made when it was sent (access.js). If not, the model gets a line instead of the text.
 */

/** How long a turn waits until the Host knows these people. */
const WAIT = 10000, EVERY = 200, PAUSE = 60000
/** How long it waits until the Host itself is ready to answer. After a start that takes up to 20 seconds, and a good message must not be lost to it. */
const STARTING = 60000
const LINES = {
  gone: id => `A message from session ${id} was withheld, because somebody it was sent for may no longer write in this session. Its text is not shown. There is nothing to do about it.`,
  unknown: id => `A message from session ${id} could not be checked and was withheld. Its text is not shown. If it matters, ask that session to send it again.`,
}

/**
 * @param access.standing answers `ok`, `gone` or `unknown`, `final` if waiting cannot change it, and `starting` if the Host is not ready to answer.
 * @param refused notes in the ledger that the message did not arrive.
 */
export function withholdMessages(ctx, { access, freezeMessage, refused, wait = WAIT, starting = STARTING }) {
  let unloaded = false
  // Several messages can wait for the same answer. After one has waited in vain, the next ones do not wait again for a minute.
  // Apart for the two reasons: a person who does not come says nothing about a Host that is still starting.
  const inVain = { person: -Infinity, host: -Infinity }
  /** The answers for all these messages from one look at all of them, so that none is old because another one had to wait. */
  async function standingOf(sessionId, ids, signal) {
    const start = performance.now()
    for (;;) {
      signal.throwIfAborted()
      if (unloaded) {
        // The ledger is closed, so nothing can be asked any more. At a stop of the Host this session is closed in a moment, too.
        await sleep(wait, undefined, { signal })
        throw Error('plugin unloaded')
      }
      const found = ids.map(id => access.standing(sessionId, id)), time = performance.now()
      let open = false
      for (const { state, final, starting: host } of found) {
        const kind = host ? 'host' : 'person'
        if (state === 'ok' || final || time - inVain[kind] < PAUSE) continue
        if (time - start >= (host ? starting : wait)) inVain[kind] = time
        else open = true
      }
      if (!open) return found.map(({ state }) => state)
      await sleep(Math.min(EVERY, wait), undefined, { signal })
    }
  }
  const stop = ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const ids = decision.messages.filter(({ source }) => source?.ledgered === true).map(({ id }) => id), withheld = new Map()
    if (ids.length === 0) return decision
    try {
      for (;;) {
        const open = ids.filter(id => !withheld.has(id)), states = open.length > 0 ? await standingOf(agent.id, open, signal) : []
        // Nothing may be awaited between the look at which all are fine and the end of this function.
        if (states.every(state => state === 'ok')) break
        for (const [index, id] of open.entries()) if (states[index] !== 'ok') {
          signal.throwIfAborted()
          withheld.set(id, states[index])
          // Its receipt says that it did not arrive, so a stop must not bring it back (keep.js).
          takenBy(agent, turn).withheld.add(id)
          ctx.logger.warn(`workspace-session-messenger: message ${id} for session ${agent.id} was withheld: ${states[index] === 'gone' ? 'somebody behind it may not write there any more' : 'the people behind it are not known'}`)
          try { await refused(id) } catch (error) { ctx.logger.warn(`workspace-session-messenger: the receipt of the withheld message ${id} could not be changed: ${error.message}`) }
        }
      }
      signal.throwIfAborted()
    } catch (error) {
      if (signal.aborted || !unloaded) throw error
      // The turn ends here without a stop, and what it had taken goes back to the queue (keep.js).
      takenBy(agent, turn).ended = true
      return { kind: 'reject' }
    }
    if (withheld.size === 0) return decision
    return { ...decision, messages: decision.messages.map((message) => {
      if (!withheld.has(message.id)) return message
      const { mayOpen, preview, bodyOffset, peerKind, replyTo, ...source } = message.source
      // The same message with another text, so that the turn still acts for the same people and is refused what they may not do.
      return freezeMessage({ ...message, source: { ...source, withheld: true }, content: [{ type: 'text', text: LINES[withheld.get(message.id)](source.senderSessionId) }] })
    }) }
  })
  return () => { unloaded = true; stop() }
}

/**
 * A message of another session can wait for days. This looks again, right before its text gets to the model, whether the people behind
 * it may still write here, with the test that was made when it was sent (access.js). If not, the model gets a line instead of the text.
 */

/** How long a turn waits until the Host knows these people. After a start that takes some seconds. */
const WAIT = 10000, EVERY = 200
const LINES = {
  gone: id => `A message from session ${id} was withheld, because somebody it was sent for may no longer write in this session. Its text is not shown. There is nothing to do about it.`,
  unknown: id => `A message from session ${id} could not be checked and was withheld. Its text is not shown. If it matters, ask that session to send it again.`,
}

/**
 * @param access.standing answers `ok`, `gone` or `unknown`, and `final` if waiting cannot change it.
 * @param refused notes in the ledger that the message did not arrive.
 */
export function withholdMessages(ctx, { access, freezeMessage, refused, wait = WAIT }) {
  // Several messages can wait for the same answer. After one has waited in vain, the next ones do not wait again for a minute.
  let inVain = -Infinity
  async function standingOf(sessionId, messageId, signal) {
    const start = performance.now()
    for (;;) {
      const found = access.standing(sessionId, messageId), time = performance.now()
      if (found.state === 'ok' || found.final) return found.state
      if (time - inVain < 6 * WAIT) return found.state
      if (time - start >= wait) { inVain = time; return found.state }
      await new Promise((resolve) => { setTimeout(resolve, Math.min(EVERY, wait)) })
      signal.throwIfAborted()
    }
  }
  return ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || !decision.messages.some(({ source }) => source?.ledgered === true)) return decision
    const messages = []
    for (const message of decision.messages) {
      const state = message.source?.ledgered === true ? await standingOf(agent.id, message.id, signal) : 'ok'
      if (state === 'ok') { messages.push(message); continue }
      const { mayOpen, ...source } = message.source
      // The same message with another text, so that the turn still acts for the same people and is refused what they may not do.
      messages.push(freezeMessage({ ...message, source, content: [{ type: 'text', text: LINES[state](source.senderSessionId) }] }))
      ctx.logger.warn(`workspace-session-messenger: message ${message.id} for session ${agent.id} was withheld: ${state === 'gone' ? 'somebody behind it may not write there any more' : 'the people behind it are not known'}`)
      try { await refused(message.id) } catch (error) { ctx.logger.warn(`workspace-session-messenger: the receipt of the withheld message ${message.id} could not be changed: ${error.message}`) }
    }
    return { ...decision, messages }
  })
}

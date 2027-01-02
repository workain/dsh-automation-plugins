import { NOTICE_KIND } from './notice.js'

const TEXT = 'An answer from another session has arrived. It waits in the queue of this session, and you can read it only after this turn ends; so can every further answer. Do not wait, sleep or check for answers. Finish only what does not depend on them, then end your turn: each answer starts a new one.'

/**
 * Tell an agent that still works that an answer lies in its queue. A model that waits for it inside its turn would wait for ever.
 * Once in a turn for each answer that came in, and without anything of its content. `isAnswer` says whether the message with this id answers one of this session.
 */
export function noticeAnswers(ctx, { isAnswer, createUserMessage }) {
  const told = new WeakMap()
  return ctx.on('agent/pre-step', async ({ agent, turn, step }, next) => {
    const decision = await next()
    // Before the first step the turn has not done anything yet, and the queue is what the turns after it are for.
    if (decision.kind === 'reject' || step === 1) return decision
    let seen = told.get(agent)
    if (!seen || seen.turn !== turn) told.set(agent, seen = { turn, ids: new Set() })
    const { ids } = seen
    const fresh = agent.inbox.nextTurn.filter(({ id }) => !ids.has(id) && isAnswer(id))
    if (fresh.length === 0) return decision
    for (const { id } of fresh) ids.add(id)
    return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: TEXT }],
      source: { kind: NOTICE_KIND, form: 'notice', summary: 'An answer waits for the end of this turn' } })] }
  })
}

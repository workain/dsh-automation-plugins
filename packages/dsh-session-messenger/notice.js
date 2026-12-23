import { firedTimers } from './turn-state.js'

/** The kind of this notice. The turn state takes it for context. */
export const NOTICE_KIND = 'session-messenger-notice'
/** Fixed words of this Host. Nothing of the timer may get in here. */
const NOUN = { schedule: 'timer', goal: 'goal', 'extended-schedule': 'scheduled job' }
const WHO = {
  'older-build': noun => `A ${noun} in this turn is from before this Host recorded who sets ${noun}s.`,
  'record-lost': noun => `It is not known who set a ${noun} in this turn.`,
  'old-plugin': noun => `The installed version of the dsh-extended-schedules plugin does not record who sets ${noun}s.`,
}
const AGAIN = noun => `a person has to ask for the ${noun} to be created again.`
const HELP = (noun, why) => `In this turn you may only list sessions. To restore this, ${why === 'old-plugin' ? 'the plugin has to be updated first. After that, ' : ''}${AGAIN(noun)}`

/**
 * Tell the agent at the start of a timer's turn that it may only list sessions, and what helps.
 * An organization's Host only: elsewhere such a timer keeps the owner's rights. On a dsh that records nobody a new
 * timer would not help, so there is no notice either.
 */
export function noticeOldTimers(ctx, { hostType, readTurnState, recordsSetters, createUserMessage }) {
  return ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || hostType() !== 'tenancy') return decision
    const { unknown, person } = firedTimers(readTurnState(agent.session), messages)
    const texts = [...new Set(unknown.flatMap(({ kind, unknown: why }) => {
      const who = WHO[why === 'unrecorded' && recordsSetters() ? 'older-build' : why]
      return who ? `${who(NOUN[kind])} ${HELP(NOUN[kind], why)}` : []
    }))]
    // With a person's message in the same turn the tools work.
    if (texts.length === 0 || person) return decision
    return { ...decision, messages: [...decision.messages, createUserMessage({ content: [{ type: 'text', text: texts.join('\n') }],
      source: { kind: NOTICE_KIND, form: 'notice', summary: 'This turn may only list sessions' } })] }
  })
}

import { Refusal } from './acting.js'
import { settersOf } from './turn-state.js'

/** How dsh begins a reminder: one of the first lines, then this second one (dsh, packages/schedule/schedule/src/domain.ts at build 54). */
const REMINDER = /^\[SCHEDULE REMINDER( BATCH)?\]\nThis is a scheduled message from the user\n/
const CHANGE = '[SCHEDULE CHANGE]\n'
/** More names than this do not help anybody. The last ones changed it last. */
const MAX_NAMES = 8
/** An id as JSON. JSON leaves three characters as they are that a reader may take for the end of a line. */
const escape = text => text.replace(/[\u0085\u2028\u2029]/g, end => `\\u${end.charCodeAt(0).toString(16).padStart(4, '0')}`)
const quoted = id => escape(JSON.stringify(id))
const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** One name for each setter: only ids, because people and agents can write titles and names. */
async function namesOf(setBy, { agent, single, writersOf, signal }) {
  const names = []
  for (const setter of setBy) {
    if (setter.person) { names.push(single ? 'the owner' : `person ${quoted(setter.person.subjectId)}`); continue }
    const by = setter.sessionId === agent.id ? 'the agent of this session' : `the agent of session ${quoted(setter.sessionId)}`
    // On a single-owner Host there is nobody else to name.
    const people = single ? [] : await writersOf(setter, signal)
    names.push(single ? by : people === undefined ? `${by}, for somebody this Host cannot name`
      : people.length === 0 ? `${by} in a turn in which no person wrote` : `${by} for ${list(people.map(id => `person ${quoted(id)}`))}`)
  }
  return [...new Set(names)]
}

/** dsh's text of a reminder with a second line that says who is behind it, instead of "a scheduled message from the user". */
async function reworded(text, source, facts) {
  const batch = REMINDER.exec(text)[1] !== undefined, { setBy, unknown } = settersOf(source)
  // Each name can need a look into another log, so only those that are shown are looked up.
  const shown = setBy.slice(-MAX_NAMES), names = await namesOf(shown, facts), more = setBy.length - shown.length
  const it = batch ? 'They were' : 'It was', them = batch ? 'them' : 'it'
  const who = names.length > 0 ? `${it} set or changed by ${more > 0 ? `${more} earlier ones, whose names are left out, and by ` : ''}${list(names)}.`
    : unknown === null || facts.single ? `${it} set or changed by the owner or by this Host itself.` : ''
  const missing = unknown === null || facts.single ? '' : who ? `Somebody else may have changed ${them} too: this Host does not know everybody.` : `This Host does not know who set or changed ${them}.`
  const line = [batch ? 'These are scheduled tasks for this session, sent by the clock and not written by a person now.' : 'This is a scheduled task for this session, sent by the clock and not written by a person now.',
    who, missing, `Carry ${them} out with the permissions of this session.`].filter(Boolean).join(' ')
  return escape(text.replace(REMINDER, () => `[SCHEDULE REMINDER${batch ? ' BATCH' : ''}]\n${line}\n`))
}

/**
 * Say in each reminder who set or changed the task, before the message gets into the log and to the model. dsh writes
 * "a scheduled message from the user", also if an agent of another session changed the text. The stored task stays as it is.
 * dsh's note about a change only gets its line ends escaped.
 */
export function nameSetters(ctx, { access, hostType, freezeMessage }) {
  return ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || !decision.messages.some(({ source }) => source?.kind === 'schedule')) return decision
    const messages = []
    for (const message of decision.messages) {
      const [block, ...more] = message.source?.kind === 'schedule' && Array.isArray(message.content) ? message.content : []
      const text = more.length === 0 && block?.type === 'text' ? block.text : undefined
      const next = text === undefined ? text : REMINDER.test(text) ? await reworded(text, message.source, { agent, signal, single: hostType() === 'single-owner', writersOf: access.writersOf })
        : text.startsWith(CHANGE) ? escape(text) : text
      if (message.source?.kind === 'schedule' && !text?.startsWith(CHANGE) && next === text) ctx.logger.warn(`workspace-session-messenger: a reminder for session ${agent.id} has an unknown form, so it does not say who set it`)
      messages.push(next === text ? message : freezeMessage({ ...message, content: [{ ...block, text: next }] }))
    }
    return { ...decision, messages }
  })
}

/** The session a task belongs to: where it is delivered, or, while that session does not exist, the one that set it. `null` if no session did. */
function ownerOf({ target, involvedSessionIds }) {
  if (target.kind === 'session') return target.sessionId
  const [first] = involvedSessionIds ?? []
  return first === undefined || first === target.sessionId ? null : first
}
const HOW = 'Nothing was changed. Do not retry and do not look for a way around it. A person can change the task themselves, or ask you for it in a message of their own.'

/**
 * dsh lets every agent change every task of the Host. Here an agent changes a task of another session only in a turn in
 * which a person wrote, and only if the people it acts for may write in that session. Its own tasks stay as they are.
 */
export function guardEdits(ctx, { access }) {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    // A call without an id is for dsh to refuse.
    if (exec.name !== 'schedule_edit' || typeof exec.arguments?.id !== 'string' || !exec.agent) return next()
    const task = await ctx.get('schedule').view({ id: exec.arguments.id })
    if (task.target === undefined) return next()
    const owner = ownerOf(task)
    if (owner === exec.agent.id) return next()
    try { await access.mayEdit(exec.agent, owner, exec.signal) } catch (error) {
      if (!(error instanceof Refusal)) throw error
      const of = owner === null ? 'This scheduled task was not set by this session.' : `This scheduled task belongs to session ${quoted(owner)}, not to this one.`
      const why = error.code === 'no-person-wrote' ? 'An agent may change it only in a turn in which a person wrote, and no person wrote in this one.'
        : 'The people this turn works for may not all write in that session.'
      return { kind: 'deny', reason: `${error.message}. ${of} ${why} ${HOW}` }
    }
    return next()
  })
}

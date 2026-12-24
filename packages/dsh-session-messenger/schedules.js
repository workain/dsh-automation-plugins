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
  const who = names.length > 0 ? `${it} set, changed or started by ${more > 0 ? `${more} earlier ones, whose names are left out, and by ` : ''}${list(names)}.`
    : unknown === null || facts.single ? `${it} set, changed or started by the owner or by this Host itself.` : ''
  const missing = unknown === null || facts.single ? '' : who ? `Somebody else may have set, changed or started ${them} too: this Host does not know everybody.` : `This Host does not know who set, changed or started ${them}.`
  const line = [batch ? 'These are scheduled tasks for this session, sent by this Host and not written by a person now.' : 'This is a scheduled task for this session, sent by this Host and not written by a person now.',
    who, missing, `Carry ${them} out with the permissions of this session.`].filter(Boolean).join(' ')
  return escape(text.replace(REMINDER, () => `[SCHEDULE REMINDER${batch ? ' BATCH' : ''}]\n${line}\n`))
}

/**
 * Say in each reminder who set, changed or started the task, before the message gets into the log and to the model.
 * "Started" and "this Host" are there for "Run now": dsh adds that person to the same list and does not say which one it was. dsh writes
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

/** Whether this session's log says that its agent set this task: dsh's answer to `schedule_create` holds the id. */
function setHere(session, id) {
  // dsh can repeat the id of a call, so the last call with it counts.
  const names = new Map()
  return session.snapshotEvents().some(({ type, data }) => {
    if (type === 'tool/call') names.set(data.callId, data.name)
    // The second one is a call inside `run_code`.
    const content = type === 'tool/result' && names.get(data.message.toolCallId) === 'schedule_create' ? data.message.content
      : type === 'tool/ptc-dispatch' && data.name === 'schedule_create' ? data.content : undefined
    if (content === undefined) return false
    // A refusal or a shortened answer is no JSON with this id.
    try { return JSON.parse(content.map(({ text }) => text ?? '').join('')).id === id } catch { return false }
  })
}

/**
 * Whether a task is this agent's own: it is delivered to its session; or it opens sessions of its own, this agent set it
 * and no other session ever had to do with it. dsh keeps no creator, only everybody involved, and a person is not in that list.
 * So the first one in it may be an agent that a person once let change the task.
 */
function isOwn({ target, involvedSessionIds = [] }, id, { id: self, session }) {
  if (target.kind === 'session') return target.sessionId === self
  return involvedSessionIds.every(one => one === self || one === target.sessionId) && setHere(session, id)
}
/** The session whose rights are asked for a task that is not the agent's own, or `null` if dsh names none. */
const askedFor = ({ target, involvedSessionIds = [] }) => target.kind === 'session' ? target.sessionId : involvedSessionIds.find(one => one !== target.sessionId) ?? null
const HOW = 'Nothing was changed. Do not retry and do not look for a way around it. A person can change the task themselves, or ask you for it in a message of their own.'

/**
 * dsh lets every agent change every task of the Host. Here an agent changes a task of another session only in a turn in
 * which a person wrote, and only if the people it acts for may write in that session. Its own tasks stay as they are.
 * The listener reads what the answer needs. The guard gives the same answer again right before the tool runs, because dsh
 * may have waited for an approval in between. A guard can only refuse.
 */
export function guardEdits(ctx, { access }) {
  // A call without an id is for dsh to refuse.
  const isEdit = ({ name, arguments: args, agent }) => name === 'schedule_edit' && typeof args?.id === 'string' && agent !== undefined
  /** For each call the session to ask for, or `undefined` if there is nothing to ask. */
  const read = new WeakMap()
  /** The reason to refuse, or `undefined`. */
  function refusal({ agent }, sessionId) {
    if (sessionId === undefined) return undefined
    try { access.mayEdit(agent, sessionId) } catch (error) {
      if (!(error instanceof Refusal)) throw error
      const of = sessionId === null || sessionId === agent.id ? 'This Host cannot tell that this scheduled task belongs to this session.'
        : `This scheduled task belongs to session ${quoted(sessionId)}, not to this one.`
      const why = error.code === 'no-person-wrote' ? 'An agent may change it only in a turn in which a person wrote, and no person wrote in this one.'
        : 'The people this turn works for may not all write in that session.'
      return `${error.message}. ${of} ${why} ${HOW}`
    }
    return undefined
  }
  const listener = ctx.on('tools/pre-execute', async (exec, next) => {
    // The others first, because they may wait. What they refuse stays refused.
    const decision = await next()
    if (!isEdit(exec) || decision.kind !== 'allow' && decision.kind !== 'ask') return decision
    const { id } = exec.arguments, task = await ctx.get('schedule').view({ id })
    const sessionId = task.target === undefined || isOwn(task, id, exec.agent) ? undefined : askedFor(task)
    if (sessionId !== undefined) await access.prepare(exec.agent, exec.signal)
    read.set(exec, sessionId)
    const reason = refusal(exec, sessionId)
    return reason === undefined ? decision : { kind: 'deny', reason }
  })
  const guard = ctx.tools.guard(exec => !isEdit(exec) ? undefined
    : read.has(exec) ? refusal(exec, read.get(exec)) : 'Session access: not-checked. Another plugin of this Host allowed the call before its rights were checked. Nothing was changed.')
  return () => { listener(); guard() }
}

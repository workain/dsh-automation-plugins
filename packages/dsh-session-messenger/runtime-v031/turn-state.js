/**
 * Who is behind the active turn, and who owns the session: a pure incremental fold over the session log.
 * It records facts only. What they mean on this Host is decided in acting.js.
 */
export const MAX_RELAYS = 64
export const MAX_AUTHORS = 64
/** How many people and turns that set timers one turn names. dsh names as many for one timer. */
export const MAX_SETTERS = 64
/** How many turns back the turn behind a job, a subagent or a queued message is looked for (design 3.1). */
export const MAX_STEPS = 20
/** Once a check has read this many turns, it reads no further ones that set a timer. A list has at most MAX_SETTERS, but each of them can name others. */
export const MAX_SETTING_TURNS = 256
const MAX_WORK = 256
/** How many waiting messages of one queue are followed. dsh has no limit of its own. */
const MAX_QUEUE = 1000
/** The longest queue after `counted`: MAX_WORK jobs, as many ends of subagents, and a count before, between and after them. */
const MAX_COUNTED = 4 * MAX_WORK + 1
const MAX_NAME = 256

/**
 * The message kinds that the messenger knows. A kind that is missing here gets the least: nobody can tell who wrote such
 * a message, so its turn may only list sessions. The README has this list with what each kind means; keep both equal.
 */
/** Context that dsh or a hook adds to a running turn. It names nobody and starts nothing by itself. */
const CONTEXT_KINDS = new Set(['action-cards', 'agent-instructions', 'compact-checkpoint', 'dsh-session-title-llm',
  'hooks-claude-code', 'hooks-codex', 'model-selection', 'plan-mode', 'ptc-mode', 'repeat-tool-reminder', 'runtime-context',
  'session-messenger-notice', 'session-reference', 'skill-catalog', 'skill-invocation', 'system-prompt', 'time-context', 'tmux-context', 'tool-goal',
  'tool-registry', 'user-approval', 'working-directory'])
const TIMERS = new Map([['schedule', 'schedule'], ['extended-schedule', 'schedule'], ['goal', 'goal']])
export const KNOWN_KINDS = [...CONTEXT_KINDS, ...TIMERS.keys(), 'user', 'retry', 'webhook', 'user-question-reply', 'tool-jobs', 'subagent-settled', 'agent-message']

const name = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME
const turnNumber = value => Number.isSafeInteger(value) && value >= 0
const idle = { active: false, turn: null, relays: [], authors: [], started: [], calls: [], overflow: false, earlierOwner: null }
/** dsh's names for the tool that starts a subagent. */
const startsSubagents = tool => typeof tool === 'string' && (tool === 'subagent' || tool.startsWith('subagent_'))

function tenantPerson(principal) {
  if (principal?.kind !== 'tenant' || !name(principal.tenantId) || !name(principal.subjectId)) return undefined
  const roles = Array.isArray(principal.roles) ? principal.roles.filter(name).slice(0, 8) : []
  return { tenantId: principal.tenantId, subjectId: principal.subjectId, roles }
}

/** Who a message of a person's kind names. */
function writerOf({ principal, rpcId }) {
  const person = tenantPerson(principal)
  if (person) return { from: 'person', person }
  if (principal?.kind === 'telegram-user') return { from: 'telegram', id: name(principal.id) ? principal.id : null }
  if (principal !== undefined) return { from: 'stranger' }
  // The Telegram bot marks its request ids, also where it does not know the sender.
  if (typeof rpcId === 'string' && /^telegram(-post)?:/.test(rpcId)) return { from: 'telegram', id: null }
  return { from: 'local' }
}

const turnOf = ({ sessionId, turn } = {}) => name(sessionId) && turnNumber(turn) ? { sessionId, turn } : undefined

/** A member of an organization without the recorded roles, for a check that only the roles of that moment decide. */
function personOnly(principal) {
  const { roles, ...person } = tenantPerson(principal) ?? {}
  return roles ? person : undefined
}

/**
 * Who set a timer, as dsh recorded it: turns of agents, and people who did it themselves. The roles recorded with these
 * people are left out, because only their roles at the moment of a check count.
 * `unknown` says why somebody may be missing: `older-build`, `record-lost`, or, where the message says nothing, `unrecorded`
 * for dsh's own timers and `old-plugin` for jobs, which dsh-extended-schedules sends.
 */
export function settersOf({ kind, setBy, settersUnknown }) {
  if (!Array.isArray(setBy)) return { setBy: [], unknown: kind === 'extended-schedule' ? 'old-plugin' : 'unrecorded' }
  const known = setBy.slice(0, MAX_SETTERS).flatMap((setter) => {
    const person = personOnly(setter?.principal)
    return person ? [{ person }] : turnOf(setter ?? undefined) ?? []
  })
  const complete = settersUnknown === undefined && known.length === setBy.length
  return { setBy: known, unknown: complete ? null : settersUnknown === 'older-build' ? 'older-build' : 'record-lost' }
}

/** Read one message source: `undefined` for context, which names nobody, `null` for a kind that says nothing about whose work it is. */
function authorOf(source) {
  const kind = source?.kind
  if (kind === 'user' || kind === 'retry') {
    const writer = writerOf(source)
    if (!Object.hasOwn(source, 'via')) return writer
    // Any value of `via` means that this person did not write the message themselves. `cause` is what a plugin says:
    // the turn whose agent asked for it.
    return { from: 'via', by: writer.from === 'local' ? null : writer, cause: turnOf(source.cause ?? undefined) ?? null }
  }
  if (kind === 'webhook') return { from: 'webhook', source: name(source.source) ? source.source : null }
  if (CONTEXT_KINDS.has(kind)) return undefined
  // The answer to an agent's question. With a principal a person gave it; `person` is `null` if it names no member.
  if (kind === 'user-question-reply') return { from: 'reply', signed: source.principal !== undefined, person: personOnly(source.principal) ?? null, askedIn: turnOf(source.askedIn ?? undefined) ?? null }
  return TIMERS.has(kind) ? { from: 'timer', source: TIMERS.get(kind), ...settersOf(source) } : null
}

const WRITERS = new Set(['person', 'telegram', 'stranger'])

/** Remember who may stand in as the owner. The meaning of each field is in acting.js. */
function remember(owner, author) {
  if (WRITERS.has(author.from)) return { ...owner, writer: author, local: false }
  if (author.from === 'local') return owner.local ? owner : { ...owner, local: true }
  if (author.from === 'webhook' && owner.webhook === null) return { ...owner, webhook: author.source }
  // Such a message never replaces the writer. Its person stands in only where nobody else is known.
  if (author.from === 'via' && author.by?.from === 'person') return { ...owner, via: author.by.person }
  return owner
}

/**
 * Keep who the owner was when the first step ended: it ran while they could stand in, and may have set a timer or started
 * a job. Whoever writes later becomes the owner, but is an author of the turn, so only the first one can get lost.
 * `alone` says that nobody else was behind the turn until then; otherwise acting.js finds out whether the owner stood in.
 */
function endStep(state) {
  if (!state.active || state.earlierOwner !== null) return state
  const alone = state.relays.length === 0 && state.authors.every(({ from }) => from === 'reply') && state.started.every(item => item.turn === state.turn)
  return { ...state, earlierOwner: { ...state.owner, alone } }
}

/** The jobs and subagents behind a turn: those whose end it was told, and those that wrote to it. */
export const origins = node => [...node.started, ...node.relays.flatMap(relay => relay.origin ? [relay.origin] : [])]

/** The turns that a message names: the one that asked for it, or those that set its timer. */
export const causes = author => [author.cause, author.askedIn, ...(author.setBy ?? []).filter(setter => setter.turn !== undefined)].filter(Boolean)

/** Whether a schedule's message is dsh's note about a change. A note never says who set the schedule, so one that does fired, also if `fired` has dropped it. */
const isNotice = (state, { id, source }) => source?.kind === 'schedule' && !state?.fired.includes(id) && source.setBy === undefined

/** Of the messages that a turn is about to read: the timers and goals that may leave out somebody who set them, and whether a person wrote one of them or earlier in this turn. */
export function firedTimers(state, messages) {
  const authors = messages.filter(message => !isNotice(state, message)).map(({ source }) => ({ kind: source?.kind, ...authorOf(source) }))
  return { unknown: authors.filter(({ unknown }) => unknown), person: [...state?.authors ?? [], ...authors].some(({ from }) => from === 'person') }
}

/** Keep the facts of a finished turn while a job or a subagent that it started can still report. */
function close(state) {
  // What a turn took and did not read, because something stopped it first.
  if (state.taken.length > 0) state = remove({ ...state, taken: [] }, state.taken)
  const all = new Map(state.kept.map(record => [record.turn, record]))
  if (state.active) {
    const { turn, relays, authors, started, overflow, owner, earlierOwner } = state
    all.set(turn, { turn, relays, authors, started, overflow, owner, earlierOwner })
  }
  const kept = new Map()
  // A job that ended without a notice on its way says no more. A subagent can end more than once.
  const work = state.work.filter(item => item.by === 'subagent' || !item.done || item.waiting)
  let level = work.map(item => item.turn)
  for (let step = 0; step < MAX_STEPS && level.length > 0; step++) {
    const records = [...new Set(level)].filter(turn => !kept.has(turn)).map(turn => all.get(turn)).filter(Boolean)
    for (const record of records) kept.set(record.turn, record)
    level = records.flatMap(record => origins(record).map(item => item.turn))
  }
  return { ...idle, session: state.session, owner: state.owner, work, queue: state.queue, taken: state.taken, removed: state.removed, untraced: state.untraced, fired: state.fired, kept: [...kept.values()] }
}

/** Remember which turn started this job or subagent; `null` when the log does not show it. The first record counts. */
function startWork(state, by, id, turn, facts) {
  if (!name(id) || state.work.some(item => item.by === by && item.id === id)) return state
  const work = [...state.work, { by, id, turn, ...facts }]
  // dsh registers every bash call as a job. Those that ended go first, so that they do not push out one that still runs.
  if (work.filter(item => item.by === by).length > MAX_WORK) {
    const ended = work.findIndex(item => item.by === by && item.done && !item.waiting)
    work.splice(ended === -1 ? work.findIndex(item => item.by === by) : ended, 1)
  }
  return { ...state, work }
}

/** Note something about a job or subagent that this session started. */
const mark = (state, by, id, facts) => state.work.some(item => item.by === by && item.id === id)
  ? { ...state, work: state.work.map(item => item.by === by && item.id === id ? { ...item, ...facts } : item) } : state

/** The id in the notice of a job. The notice has no field for it. Core writes it at the very start; what follows is the job's own text. */
function jobOf({ content }) {
  const [first] = Array.isArray(content) ? content : []
  return typeof first?.text === 'string' ? /^background job ([A-Za-z0-9_-]{1,256})(?![A-Za-z0-9_-])/.exec(first.text)?.[1] : undefined
}

/** What the queue showed of a message that was not read yet. An id is in one of the lists at most. */
const seen = (state, id) => [state.taken, state.removed, state.queue['next-turn'], state.queue['next-step']].flat().find(entry => entry.id === id)
/** Forget a message once a turn has read it. */
const forget = (state, id) => state.taken.some(entry => entry.id === id) ? { ...state, taken: state.taken.filter(entry => entry.id !== id) } : state
/** The first `places` of a queue, and the rest. An entry with a `count` stands for that many messages. */
function divide(queue, places) {
  let index = 0
  while (index < queue.length && places >= (queue[index].count ?? 1)) places -= queue[index++].count ?? 1
  const rest = queue.slice(index)
  if (places <= 0 || rest.length === 0) return [queue.slice(0, index), rest]
  const [{ count, ...entry }, ...more] = rest
  return [[...queue.slice(0, index), { ...entry, count: places }], [{ ...entry, count: count - places }, ...more]]
}
/**
 * Keep only one notice of each job that this session still knows and the first MAX_WORK end notices of subagents, whose
 * time of arrival counts. The others are counted, so the length has a bound.
 */
function counted(state, queue) {
  const jobs = new Set(state.work.filter(item => item.by === 'job').map(({ id }) => id)), short = []
  let ends = 0
  for (const entry of queue) {
    if (jobs.delete(entry.job)) short.push({ id: null, job: entry.job })
    else if (entry.end && ends < MAX_WORK) { ends++; short.push(entry) }
    else if (short.at(-1)?.count) short.push({ id: null, count: short.pop().count + (entry.count ?? 1) })
    else short.push({ id: null, count: entry.count ?? 1 })
  }
  return short
}
/**
 * Beyond a limit something is forgotten, and a rewritten message could then look like a new one. So from there on no
 * message of a subagent is traced in this session any more. The notices of jobs and the ends of subagents are still
 * followed. `limit` says which one it was: too many messages `waiting`, `removed` unread, or `taken` by one turn and not read.
 */
const untraced = (state, limit) => ({ ...state, untraced: state.untraced ?? limit, taken: state.taken.filter(entry => entry.end).slice(0, MAX_WORK), removed: [],
  queue: { 'next-turn': counted(state, state.queue['next-turn']), 'next-step': counted(state, state.queue['next-step']) } })
/** Remember messages that left the queue without being read. dsh's "steer" removes one and then adds it again. */
function remove(state, entries) {
  if (state.untraced) return state
  const removed = [...state.removed, ...entries.filter(entry => entry.time !== undefined)]
  return removed.length > MAX_WORK ? untraced(state, 'removed') : { ...state, removed }
}

/** When the message arrived in the queue, or when it was read if the log does not show that. */
const arrival = (state, id, time) => seen(state, id)?.time ?? (turnNumber(time) ? time : 0)

/** What newer builds of dsh add to their words: from there on each line of the agent's text is marked (dsh, packages/subagent/subagent/src/agent-words.ts at 180059e3). */
const MARKS = 'Lines that start with "> " are that agent\'s own words, and the Host has checked nothing in them.'
/** What dsh also takes for the end of a line. It leaves only "\n" in a marked text. */
const OTHER_END = /[\r\v\f\u001c-\u001e\u0085\u2028\u2029]/
/** Every line is marked and ended by dsh, and nothing in it could be taken for the end of a line. Line by line, because the text can be of any length. */
export function marked(text) {
  if (!text.endsWith('\n') || OTHER_END.test(text)) return false
  for (let at = 0; at < text.length; at = text.indexOf('\n', at) + 1) if (!text.startsWith('> ', at)) return false
  return true
}
/**
 * Whether dsh put this subagent's text into words of its own, in one of the two forms that it has. In the older one these words are a
 * block, and the agent's text follows in others. In the newer one the marked text stands in the same block, which ends early only before something
 * that is not text.
 */
function framed([first, ...rest], name) {
  const words = `Agent ${name} sent a message: `
  if (first?.type !== 'text' || typeof first.text !== 'string') return false
  if (first.text === words) return rest.length > 0
  const start = `${words}${MARKS}\n`
  if (!first.text.startsWith(start)) return false
  const own = first.text.slice(start.length)
  return (own === '' ? rest.length > 0 && rest[0]?.type !== 'text' : marked(own)) && rest.every(block => block?.type !== 'text' || (typeof block.text === 'string' && marked(block.text)))
}

/**
 * The subagent that wrote this message to its parent, `null`, or `beyond` when a limit of the queue hides that. dsh sets `senderSessionId` from the agent that sends
 * (dsh, packages/subagent/subagent/src/continuation-messages.ts:53 at bd1cafb3, called from manager.ts:572). Extended
 * schedules writes the same source, so dsh's words count too: they have the
 * name from this session's record of the subagent and stand before the agent's text. After a change of these words in dsh the
 * message is one without a row, which may only list.
 */
function originOf(state, { id, source, content }, time) {
  if (source.ledgered === true || Object.hasOwn(source, 'via') || !Array.isArray(content)) return null
  const item = state.work.find(entry => entry.by === 'subagent' && entry.id === source.senderSessionId)
  if (!item?.name || !framed(content, item.name)) return null
  if (state.untraced) return 'beyond'
  // A person can rewrite a message in the queue. It keeps its id and its source, but it is no longer the subagent's word.
  // One that the queue did not show could be such a message too.
  const entry = seen(state, id)
  return entry && !entry.again ? { by: 'subagent', turn: item.turn, child: item.id, at: arrival(state, id, time) } : null
}

/** The end of a job or a subagent, which names nobody itself: note the turn that started it. */
function noteEnd(state, message, time) {
  const { source } = message
  const by = source.kind === 'subagent-settled' ? 'subagent' : 'job'
  const id = by === 'job' ? jobOf(message) : name(source.senderSessionId) ? source.senderSessionId : undefined
  const at = by === 'job' ? null : arrival(state, message.id, time)
  const item = state.work.find(entry => entry.by === by && entry.id === id)
  // A job ends once.
  const next = by === 'job' ? { ...state, work: state.work.filter(other => other !== item) } : mark(state, by, id, { done: true })
  // A job that reports into the turn that started it adds nobody.
  if (by === 'job' && item && item.turn === state.turn) return next
  const entry = { by, turn: item?.turn ?? null, child: by === 'subagent' ? id ?? null : null, at }
  if (state.started.some(other => JSON.stringify(other) === JSON.stringify(entry))) return next
  if (state.started.length >= MAX_AUTHORS) return { ...next, overflow: true }
  return { ...next, started: [...state.started, entry] }
}

/** Follow dsh's queue by the ids of its messages, so that it is known which one left it and which one was put in again. */
function noteQueued(state, { data, time }) {
  const queue = state.queue[data?.target]
  if (!queue) return state
  const { target, start = 0, removedCount = 0, inserted = [], outcome } = data
  const [before, after] = divide(queue, start), [out, rest] = divide(after, removedCount)
  const entries = inserted.map((message) => {
    const id = name(message?.id) ? message.id : null, kind = message?.source?.kind
    if (kind === 'tool-jobs') return { id, job: jobOf(message) ?? null }
    if (kind !== 'agent-message' && kind !== 'subagent-settled') return { id }
    const known = seen(state, id)
    // A message that arrives takes no other one's place and was not there before.
    return { id, time: known?.time ?? (turnNumber(time) ? time : 0), ...(kind === 'subagent-settled' ? { end: true } : {}), ...(known || out.length > 0 ? { again: true } : {}) }
  })
  if (target === 'next-turn') {
    const fired = inserted.filter(message => message?.source?.kind === 'schedule' && name(message.id)).map(({ id }) => id)
    // After a restart dsh can queue the same reminder again.
    if (fired.length > 0) state = { ...state, fired: [...new Set([...state.fired, ...fired])].slice(-MAX_WORK) }
  }
  // The agent can also collect the result of a job itself; dsh then takes the notice back out.
  for (const { job } of out) if (job) state = mark(state, 'job', job, { waiting: false })
  // The notice of a job comes after the record of its end.
  for (const { job } of entries) if (job) state = mark(state, 'job', job, { waiting: true })
  const next = [...before, ...entries, ...rest], back = new Set(entries.map(({ id }) => id))
  if (state.untraced || next.length > MAX_QUEUE) {
    // The turn that takes an end notice reads it right after that.
    const ends = outcome === undefined ? out.filter(entry => entry.end) : []
    return untraced({ ...state, queue: { ...state.queue, [target]: next }, taken: [...state.taken, ...ends] }, 'waiting')
  }
  const gone = out.filter(entry => !back.has(entry.id))
  state = { ...state, queue: { ...state.queue, [target]: next }, removed: state.removed.filter(entry => !back.has(entry.id)) }
  // What a turn takes has no `outcome`. The turn reads it right after that.
  if (outcome !== undefined) return remove(state, gone)
  const taken = [...state.taken, ...gone.filter(entry => entry.time !== undefined)]
  return taken.length > MAX_QUEUE ? untraced({ ...state, taken }, 'taken') : { ...state, taken }
}

function openCall(state, seq, id, root, tool) {
  if (!state.active || !name(id) || !name(root) || state.calls.length >= MAX_WORK) return state
  return { ...state, calls: [...state.calls, { id, root, seq, subagents: startsSubagents(tool) }] }
}

/**
 * A call has its result. The result of dsh's subagent tool names the subagent that this call started, and dsh gives
 * no other child of the session that name. Workflows, schedules and other plugins start children of this session too,
 * also while such a call is open, so only this shows which turn a child belongs to.
 */
function closeCall(state, test, isError, meta) {
  const call = state.calls.find(test)
  if (!call) return state
  const next = { ...state, calls: state.calls.filter(other => other !== call && other.root !== call.id) }
  if (!call.subagents || isError !== false || meta?.kind !== 'activation' || !name(meta.name)) return next
  return { ...next, work: next.work.map(item => item.by === 'subagent' && item.name === meta.name && item.seq > call.seq
    ? { ...item, turn: state.turn } : item) }
}

export const turnStateDefinition = {
  key: 'workspaceSessionMessengerTurn',
  stateVersion: 9,
  init: (header, inherited = 0) => ({ ...idle, session: { id: header?.id ?? null, inherited }, work: [], queue: { 'next-turn': [], 'next-step': [] }, taken: [], removed: [], untraced: null, fired: [], kept: [],
    owner: { writer: null, local: false, webhook: null, via: null } }),
  apply(state, event) {
    const { type, data } = event
    switch (type) {
      case 'turn/start': return { ...close(state), active: true, turn: data?.turn ?? null }
      case 'turn/end': return close(state)
      case 'step/end': return endStep(state)
      case 'tool/call':
        return openCall(state, event.seq, data?.callId, data?.callId, data?.name)
      // A call inside `run_code`.
      case 'tool/ptc-dispatch-start': return openCall(state, event.seq, data?.subCallId, data?.rootCallId, data?.name)
      case 'tool/ptc-dispatch': return closeCall(state, call => call.id === data?.subCallId, data?.isError, data?.meta)
      case 'tool/result':
        // A shortened copy of an earlier result ends no call.
        if (typeof event.surfaceOp === 'object') return state
        return closeCall(state, call => call.id === data?.message?.toolCallId, data?.message?.isError, data?.meta)
      // Copied history is not this session's own work. The id of the call alone proves nothing: dsh can repeat ids.
      case 'job/registered':
        if (event.seq < state.session.inherited || data?.owner !== state.session.id) return state
        return startWork(state, 'job', data.jobId, state.calls.some(call => call.id === data.toolCall?.rootCallId) ? state.turn : null)
      case 'job/settled':
        if (event.seq < state.session.inherited || data?.owner !== state.session.id) return state
        return mark(state, 'job', data.jobId, { done: true })
      case 'subagent/catalog':
        if (event.seq < state.session.inherited) return state
        // The result of the call that started it adds the turn.
        return startWork(state, 'subagent', data?.childId, null, { name: data?.mode !== 'external' && name(data?.name) ? data.name : null, seq: event.seq })
      case 'agent/inbox/spliced': return noteQueued(state, event)
      case 'user/message': return forget(readMessage(state, event), data?.id)
      default: return state
    }
  },
}

/** A message that entered the history: who is behind it. */
function readMessage(state, event) {
  const { data } = event
  // A message that replaces an earlier one is a rewrite of the history, not somebody writing.
  if (typeof event.surfaceOp === 'object') return state
  const source = data?.source
  if (source?.kind === 'tool-jobs' || source?.kind === 'subagent-settled') return state.active ? noteEnd(state, data, event.time) : state
  // dsh's note that somebody changed a schedule has the same source as a schedule that fired. Only the latter is queued
  // for a turn of its own. The note goes into the next step and starts nothing, so it is context.
  if (isNotice(state, data)) return state
  let author = authorOf(source)
  if (author === undefined) return state
  // Beyond the bound nobody is dropped silently: such a timer counts as one whose record is lost. A repeated one takes no room.
  if (author?.setBy && !state.authors.some(other => JSON.stringify(other) === JSON.stringify(author)) && state.authors.reduce((sum, other) => sum + (other.setBy?.length ?? 0), author.setBy.length) > MAX_SETTERS) author = { ...author, setBy: [], unknown: 'record-lost' }
  if (author === null) {
    if (!state.active || state.overflow) return state
    if (state.relays.length >= MAX_RELAYS) return { ...state, overflow: true }
    const known = source?.kind === 'agent-message'
    const origin = known ? originOf(state, data, event.time) : null, beyond = origin === 'beyond'
    const relay = { id: data.id, ledgered: known && source.ledgered === true, known, origin: beyond ? null : origin, ...(beyond ? { beyond } : {}) }
    return { ...state, relays: [...state.relays, relay] }
  }
  const next = { ...state, owner: remember(state.owner, author) }
  if (!state.active) return next.owner === state.owner ? state : next
  const text = JSON.stringify(author)
  if (state.authors.some(other => JSON.stringify(other) === text)) return next.owner === state.owner ? state : next
  if (state.authors.length >= MAX_AUTHORS) return { ...next, overflow: true }
  return { ...next, authors: [...state.authors, author] }
}

/**
 * The state of one turn of a session, from its log.
 * @returns the state at the end of that turn and whether it has `ended`, or `undefined`.
 */
export function turnAt(session, turn) {
  let state = turnStateDefinition.init(session.header, session.inheritedEventCount)
  for (const event of session.snapshotEvents()) {
    if (state.active && state.turn === turn && (event.type === 'turn/end' || event.type === 'turn/start')) return { state, ended: true }
    state = turnStateDefinition.apply(state, event)
  }
  return state.active && state.turn === turn ? { state, ended: false } : undefined
}

/**
 * Whether a subagent got nothing but its first task until its end was reported. Its notice does not say which work has
 * ended, so after a second task nobody can tell for whom it worked.
 */
export function hadOneTask(session, at) {
  const seen = new Set()
  let tasks = 0
  for (const event of session.snapshotEvents(session.inheritedEventCount)) {
    if (event.time > at) continue
    const queued = event.type === 'agent/inbox/spliced' ? event.data.inserted
      : event.type === 'user/message' && typeof event.surfaceOp !== 'object' && !seen.has(event.data.id) ? [event.data] : []
    for (const message of queued) {
      seen.add(message.id)
      // Context and the end of one of its own jobs or subagents are no new work.
      const kind = message.source?.kind
      if (kind !== 'tool-jobs' && kind !== 'subagent-settled' && !CONTEXT_KINDS.has(kind)) tasks++
    }
  }
  return tasks === 1
}

/** The schema that guards the stored projection state. */
export function turnStateSchema(z) {
  const text = z.string().min(1).max(MAX_NAME)
  const person = z.object({ tenantId: text, subjectId: text, roles: z.array(text).max(8) }).strict()
  const writer = [
    z.object({ from: z.literal('person'), person }).strict(),
    z.object({ from: z.literal('telegram'), id: text.nullable() }).strict(),
    z.object({ from: z.literal('stranger') }).strict(),
  ]
  const ref = z.object({ sessionId: text, turn: z.number().int().nonnegative() }).strict()
  const author = z.union([...writer,
    z.object({ from: z.literal('via'), by: z.union(writer).nullable(),
      cause: ref.nullable() }).strict(),
    z.object({ from: z.literal('local') }).strict(),
    z.object({ from: z.literal('webhook'), source: text.nullable() }).strict(),
    z.object({ from: z.literal('timer'), source: z.enum(['schedule', 'goal']),
      setBy: z.array(z.union([ref, z.object({ person: person.omit({ roles: true }) }).strict()])).max(MAX_SETTERS),
      unknown: z.enum(['older-build', 'record-lost', 'unrecorded', 'old-plugin']).nullable() }).strict(),
    z.object({ from: z.literal('reply'), signed: z.boolean(), person: person.omit({ roles: true }).nullable(), askedIn: ref.nullable() }).strict()])
  const turn = z.number().int().nonnegative().nullable()
  const by = z.enum(['job', 'subagent']), seq = z.number().int().nonnegative()
  const origin = z.object({ by, turn, child: text.nullable(), at: z.number().int().nonnegative().nullable() }).strict()
  const owner = z.object({ writer: z.union(writer).nullable(), local: z.boolean(), webhook: text.nullable(), via: person.nullable() }).strict()
  const facts = {
    turn, overflow: z.boolean(),
    relays: z.array(z.object({ id: text, ledgered: z.boolean(), known: z.boolean(), origin: origin.nullable(), beyond: z.literal(true).optional() }).strict()).max(MAX_RELAYS),
    authors: z.array(author).max(MAX_AUTHORS),
    started: z.array(origin).max(MAX_AUTHORS),
    owner, earlierOwner: owner.extend({ alone: z.boolean() }).strict().nullable(),
  }
  const entry = z.object({ id: text.nullable(), time: seq.optional(), again: z.literal(true).optional(), job: text.nullable().optional(), end: z.literal(true).optional(), count: seq.optional() }).strict()
  return z.object({
    ...facts, active: z.boolean(),
    session: z.object({ id: text.nullable(), inherited: z.number().int().nonnegative() }).strict(),
    calls: z.array(z.object({ id: text, root: text, seq, subagents: z.boolean() }).strict()).max(MAX_WORK),
    work: z.array(z.object({ by, id: text, turn, name: text.nullable().optional(), seq: seq.optional(), done: z.boolean().optional(), waiting: z.boolean().optional() }).strict()).max(2 * MAX_WORK),
    queue: z.object({ 'next-turn': z.array(entry).max(MAX_COUNTED), 'next-step': z.array(entry).max(MAX_COUNTED) }).strict(),
    taken: z.array(entry).max(MAX_QUEUE), removed: z.array(entry).max(MAX_WORK), untraced: z.enum(['waiting', 'removed', 'taken']).nullable(),
    fired: z.array(text).max(MAX_WORK),
    kept: z.array(z.object(facts).strict()),
  }).strict()
}

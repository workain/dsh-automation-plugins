/**
 * Who is behind the active turn, and who owns the session: a pure incremental fold over the session log.
 * It records facts only. What they mean on this Host is decided in acting.js.
 */
export const MAX_RELAYS = 64
export const MAX_AUTHORS = 64
/** How many turns back the turn behind a job, a subagent or a queued message is looked for (design 3.1). */
export const MAX_STEPS = 20
const MAX_WORK = 256
const MAX_NAME = 256

/**
 * The message kinds that the messenger knows. A kind that is missing here gets the least: nobody can tell who wrote such
 * a message, so its turn may only list sessions. The README has this list with what each kind means; keep both equal.
 */
/** Context that dsh or a hook adds to a running turn. It names nobody and starts nothing by itself. */
const CONTEXT_KINDS = new Set(['action-cards', 'agent-instructions', 'compact-checkpoint', 'dsh-session-title-llm',
  'hooks-claude-code', 'hooks-codex', 'model-selection', 'plan-mode', 'ptc-mode', 'repeat-tool-reminder', 'runtime-context',
  'session-reference', 'skill-catalog', 'skill-invocation', 'system-prompt', 'time-context', 'tmux-context', 'tool-goal',
  'tool-registry', 'user-approval', 'working-directory'])
const TIMERS = new Map([['schedule', 'schedule'], ['extended-schedule', 'schedule'], ['goal', 'goal']])
export const KNOWN_KINDS = [...CONTEXT_KINDS, ...TIMERS.keys(), 'user', 'retry', 'webhook', 'user-question-reply', 'tool-jobs', 'subagent-settled', 'agent-message']

const name = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME
const turnNumber = value => Number.isSafeInteger(value) && value >= 0
const idle = { active: false, turn: null, relays: [], authors: [], started: [], calls: [], overflow: false }
/** The tools whose open call shows that a subagent was started here: dsh's names for it, and `run_code`, which can call them. */
const startsSubagents = tool => typeof tool === 'string' && (tool === 'subagent' || tool.startsWith('subagent_') || tool === 'run_code')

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

/** Read one message source: `undefined` for context, which names nobody, `null` for a kind that says nothing about whose work it is. */
function authorOf(source) {
  const kind = source?.kind
  if (kind === 'user' || kind === 'retry') {
    const writer = writerOf(source)
    if (!Object.hasOwn(source, 'via')) return writer
    // Any value of `via` means that this person did not write the message themselves. `cause` is what a plugin says:
    // the turn whose agent asked for it.
    const { sessionId, turn } = source.cause ?? {}
    return { from: 'via', by: writer.from === 'local' ? null : writer, cause: name(sessionId) && turnNumber(turn) ? { sessionId, turn } : null }
  }
  if (kind === 'webhook') return { from: 'webhook', source: name(source.source) ? source.source : null }
  if (CONTEXT_KINDS.has(kind)) return undefined
  // Somebody answered an agent's question. dsh does not record who.
  if (kind === 'user-question-reply') return { from: 'reply' }
  return TIMERS.has(kind) ? { from: 'timer', source: TIMERS.get(kind) } : null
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

/** Keep the facts of a finished turn while a job or a subagent that it started can still report. */
function close(state) {
  const all = new Map(state.kept.map(record => [record.turn, record]))
  if (state.active) {
    const { turn, relays, authors, started, overflow, owner } = state
    all.set(turn, { turn, relays, authors, started, overflow, owner })
  }
  const kept = new Map()
  let level = state.work.map(item => item.turn)
  for (let step = 0; step < MAX_STEPS && level.length > 0; step++) {
    const records = [...new Set(level)].filter(turn => !kept.has(turn)).map(turn => all.get(turn)).filter(Boolean)
    for (const record of records) kept.set(record.turn, record)
    level = records.flatMap(record => record.started.map(item => item.turn))
  }
  return { ...idle, session: state.session, owner: state.owner, work: state.work, arrived: state.arrived, fired: state.fired, kept: [...kept.values()] }
}

/** Remember which turn started this job or subagent; `null` when the log does not show it. The first record counts. */
function startWork(state, by, id, proven) {
  if (!name(id) || state.work.some(item => item.by === by && item.id === id)) return state
  return { ...state, work: [...state.work, { by, id, turn: state.active && proven ? state.turn : null }].slice(-MAX_WORK) }
}

/** The end of a job or a subagent, which names nobody itself: note the turn that started it. */
function noteEnd(state, message, time) {
  const { source, content } = message
  let by = 'job', id, at = null
  if (source.kind === 'subagent-settled') {
    by = 'subagent'; id = name(source.senderSessionId) ? source.senderSessionId : undefined
    at = state.arrived.find(item => item.id === message.id)?.time ?? (turnNumber(time) ? time : 0)
  } else {
    // The notice has no field for the id. Core writes it at the very start; what follows is the job's own text.
    const [first] = Array.isArray(content) ? content : []
    id = typeof first?.text === 'string' ? /^background job ([A-Za-z0-9_-]{1,256})(?![A-Za-z0-9_-])/.exec(first.text)?.[1] : undefined
  }
  const item = state.work.find(entry => entry.by === by && entry.id === id)
  // A job that reports into the turn that started it adds nobody.
  if (by === 'job' && item && item.turn === state.turn) return state
  const entry = { by, turn: item?.turn ?? null, child: by === 'subagent' ? id ?? null : null, at }
  if (state.started.some(other => JSON.stringify(other) === JSON.stringify(entry))) return state
  if (state.started.length >= MAX_AUTHORS) return { ...state, overflow: true }
  return { ...state, started: [...state.started, entry], arrived: state.arrived.filter(other => other.id !== message.id),
    // A job ends once. A subagent can get more work and end again.
    work: by === 'job' ? state.work.filter(other => other !== item) : state.work }
}

/** Note how the messages that need it were queued. */
function noteQueued(state, { data, time }) {
  const ids = kind => (data?.inserted ?? []).filter(message => message?.source?.kind === kind && name(message.id)).map(({ id }) => id)
  const ends = turnNumber(time) ? ids('subagent-settled').map(id => ({ id, time })) : []
  const fired = data?.target === 'next-turn' ? ids('schedule') : []
  if (ends.length + fired.length === 0) return state
  // After a restart dsh can queue the same reminder again.
  return { ...state, arrived: [...state.arrived, ...ends].slice(-MAX_WORK), fired: [...new Set([...state.fired, ...fired])].slice(-MAX_WORK) }
}

export const turnStateDefinition = {
  key: 'workspaceSessionMessengerTurn',
  stateVersion: 5,
  init: (header, inherited = 0) => ({ ...idle, session: { id: header?.id ?? null, inherited }, work: [], arrived: [], fired: [], kept: [],
    owner: { writer: null, local: false, webhook: null, via: null } }),
  apply(state, event) {
    const { type, data } = event
    switch (type) {
      case 'turn/start': return { ...close(state), active: true, turn: data?.turn ?? null }
      case 'turn/end': return close(state)
      case 'tool/call':
        if (!state.active || !name(data?.callId) || state.calls.length >= MAX_WORK) return state
        return { ...state, calls: [...state.calls, { id: data.callId, subagents: startsSubagents(data.name) }] }
      case 'tool/result': {
        const id = data?.message?.toolCallId
        return state.calls.some(call => call.id === id) ? { ...state, calls: state.calls.filter(call => call.id !== id) } : state
      }
      // Copied history is not this session's own work. The id of the call alone proves nothing: dsh can repeat ids.
      case 'job/registered':
        if (event.seq < state.session.inherited || data?.owner !== state.session.id) return state
        return startWork(state, 'job', data.jobId, state.calls.some(call => call.id === data.toolCall?.rootCallId))
      case 'subagent/catalog':
        if (event.seq < state.session.inherited) return state
        return startWork(state, 'subagent', data?.childId, data?.mode !== 'external' && state.calls.some(call => call.subagents))
      case 'agent/inbox/spliced': return noteQueued(state, event)
      case 'user/message': break
      default: return state
    }
    // A message that replaces an earlier one is a rewrite of the history, not somebody writing.
    if (typeof event.surfaceOp === 'object') return state
    const source = data?.source
    if (source?.kind === 'tool-jobs' || source?.kind === 'subagent-settled') return state.active ? noteEnd(state, data, event.time) : state
    // dsh's note that somebody changed a schedule has the same source as a schedule that fired. Only the latter is queued
    // for a turn of its own. The note goes into the next step and starts nothing, so it is context.
    if (source?.kind === 'schedule' && !state.fired.includes(data.id)) return state
    const author = authorOf(source)
    if (author === undefined) return state
    if (author === null) {
      if (!state.active || state.overflow) return state
      if (state.relays.length >= MAX_RELAYS) return { ...state, overflow: true }
      return { ...state, relays: [...state.relays, { id: data.id, ledgered: source?.kind === 'agent-message' && source.ledgered === true }] }
    }
    const next = { ...state, owner: remember(state.owner, author) }
    if (!state.active) return next.owner === state.owner ? state : next
    const text = JSON.stringify(author)
    if (state.authors.some(other => JSON.stringify(other) === text)) return next.owner === state.owner ? state : next
    if (state.authors.length >= MAX_AUTHORS) return { ...next, overflow: true }
    return { ...next, authors: [...state.authors, author] }
  },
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
      // Context and the end of one of its own jobs are no new work.
      if (message.source?.kind !== 'tool-jobs' && !CONTEXT_KINDS.has(message.source?.kind)) tasks++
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
  const author = z.union([...writer,
    z.object({ from: z.literal('via'), by: z.union(writer).nullable(),
      cause: z.object({ sessionId: text, turn: z.number().int().nonnegative() }).strict().nullable() }).strict(),
    z.object({ from: z.literal('local') }).strict(),
    z.object({ from: z.literal('webhook'), source: text.nullable() }).strict(),
    z.object({ from: z.literal('timer'), source: z.enum(['schedule', 'goal']) }).strict(),
    z.object({ from: z.literal('reply') }).strict()])
  const turn = z.number().int().nonnegative().nullable()
  const by = z.enum(['job', 'subagent'])
  const facts = {
    turn, overflow: z.boolean(),
    relays: z.array(z.object({ id: text, ledgered: z.boolean() }).strict()).max(MAX_RELAYS),
    authors: z.array(author).max(MAX_AUTHORS),
    started: z.array(z.object({ by, turn, child: text.nullable(), at: z.number().int().nonnegative().nullable() }).strict()).max(MAX_AUTHORS),
    owner: z.object({ writer: z.union(writer).nullable(), local: z.boolean(), webhook: text.nullable(), via: person.nullable() }).strict(),
  }
  return z.object({
    ...facts, active: z.boolean(),
    session: z.object({ id: text.nullable(), inherited: z.number().int().nonnegative() }).strict(),
    calls: z.array(z.object({ id: text, subagents: z.boolean() }).strict()).max(MAX_WORK),
    work: z.array(z.object({ by, id: text, turn }).strict()).max(MAX_WORK),
    arrived: z.array(z.object({ id: text, time: z.number().int().nonnegative() }).strict()).max(MAX_WORK),
    fired: z.array(text).max(MAX_WORK),
    kept: z.array(z.object(facts).strict()),
  }).strict()
}

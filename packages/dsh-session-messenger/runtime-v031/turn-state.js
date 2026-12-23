/**
 * Who is behind the active turn, and who owns the session: a pure incremental fold over the session log.
 * It records facts only. What they mean on this Host is decided in acting.js.
 */
export const MAX_RELAYS = 64
export const MAX_AUTHORS = 64
const MAX_NAME = 256

/**
 * Context that core or a plugin adds to a running turn. It starts nothing by itself, so it names nobody.
 * A turn that holds nothing else counts as one from an unknown source. A kind missing here does so too.
 */
const CONTEXT_KINDS = new Set(['action-cards', 'agent-instructions', 'compact-checkpoint', 'dsh-session-title-llm',
  'model-selection', 'plan-mode', 'ptc-mode', 'repeat-tool-reminder', 'runtime-context', 'session-reference',
  'skill-catalog', 'skill-invocation', 'system-prompt', 'time-context', 'tmux-context', 'tool-goal', 'tool-jobs',
  'tool-registry', 'user-approval', 'user-question-reply', 'working-directory'])
const TIMERS = new Map([['schedule', 'schedule'], ['extended-schedule', 'schedule'], ['goal', 'goal']])

const name = value => typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME
const idle = { active: false, turn: null, relays: [], authors: [], overflow: false }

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

/** Read one message source. `undefined` means context, which names nobody. */
function authorOf(source) {
  const kind = source?.kind
  if (kind === 'user' || kind === 'retry') {
    const writer = writerOf(source)
    // Any value of `via` means that this person did not write the message themselves.
    return Object.hasOwn(source, 'via') ? { from: 'via', by: writer.from === 'local' ? null : writer } : writer
  }
  if (kind === 'webhook') return { from: 'webhook', source: name(source.source) ? source.source : null }
  if (CONTEXT_KINDS.has(kind)) return undefined
  return { from: 'timer', source: TIMERS.get(kind) ?? 'other' }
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

export const turnStateDefinition = {
  key: 'workspaceSessionMessengerTurn',
  stateVersion: 3,
  init: () => ({ ...idle, owner: { writer: null, local: false, webhook: null, via: null } }),
  apply(state, event) {
    if (event.type === 'turn/start') return { ...idle, active: true, turn: event.data?.turn ?? null, owner: state.owner }
    if (event.type === 'turn/end') return { ...idle, owner: state.owner }
    // A message that replaces an earlier one is a rewrite of the history, not somebody writing.
    if (event.type !== 'user/message' || typeof event.surfaceOp === 'object') return state
    const source = event.data?.source
    if (source?.kind === 'agent-message') {
      if (!state.active || state.overflow) return state
      if (state.relays.length >= MAX_RELAYS) return { ...state, overflow: true }
      return { ...state, relays: [...state.relays, { id: event.data.id, ledgered: source.ledgered === true }] }
    }
    const author = authorOf(source)
    if (author === undefined) return state
    const next = { ...state, owner: remember(state.owner, author) }
    if (!state.active) return next.owner === state.owner ? state : next
    const text = JSON.stringify(author)
    if (state.authors.some(other => JSON.stringify(other) === text)) return next.owner === state.owner ? state : next
    if (state.authors.length >= MAX_AUTHORS) return { ...next, overflow: true }
    return { ...next, authors: [...state.authors, author] }
  },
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
    z.object({ from: z.literal('via'), by: z.union(writer).nullable() }).strict(),
    z.object({ from: z.literal('local') }).strict(),
    z.object({ from: z.literal('webhook'), source: text.nullable() }).strict(),
    z.object({ from: z.literal('timer'), source: z.enum(['schedule', 'goal', 'other']) }).strict()])
  return z.object({
    active: z.boolean(), turn: z.number().int().nonnegative().nullable(), overflow: z.boolean(),
    relays: z.array(z.object({ id: text, ledgered: z.boolean() }).strict()).max(MAX_RELAYS),
    authors: z.array(author).max(MAX_AUTHORS),
    owner: z.object({ writer: z.union(writer).nullable(), local: z.boolean(), webhook: text.nullable(), via: person.nullable() }).strict(),
  }).strict()
}

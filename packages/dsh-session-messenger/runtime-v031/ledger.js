/** What version 2 of both ledgers adds. Everything is optional, because rows of version 1 stay readable. Version 3 adds `origin` (children.js), version 4 tasks (tasks.js). */
export const LEDGER_VERSION = 4
export function addedFields(z) {
  const text = z.string().min(1).max(256)
  const person = z.object({ tenantId: text, subjectId: text, roles: z.array(text).max(8) }).strict()
  const actor = z.union([z.object({ owner: z.literal(true) }).strict(), person])
  return { actors: z.array(actor).min(1).max(64).optional(), behind: z.array(person).max(64).optional(), rootTurns: z.array(text).min(1).max(128).optional(),
    createRootTurns: z.array(text).min(1).max(128).optional(), counted: z.literal(true).optional(),
    sources: z.array(z.enum(['schedule', 'goal', 'webhook', 'session-message', 'other'])).max(5).optional() }
}

/**
 * What a ledger row keeps of the people, sources and root turns behind it. `behind` has those who are not among the
 * actors but must still be allowed to act, once each with the lowest role. It is there even if empty: a row without it
 * is older and may leave somebody out. `other` among the sources also says that somebody behind the turn is not known for
 * certain, so that every later turn of the chain knows it too. A turn with more than 64 such people is refused, so the list is always complete.
 */
function record(acting, rootTurns) {
  const actors = new Map(acting.people.map(({ record }) => [JSON.stringify(record), record])), behind = new Map()
  const keyOf = ({ owner, tenantId, subjectId }) => JSON.stringify([owner, tenantId, subjectId])
  const acts = new Set([...actors.values()].map(keyOf))
  for (const { role, record } of acting.behind) {
    const key = keyOf(record)
    if (!acts.has(key) && (role === 'member' || !behind.has(key))) behind.set(key, record)
  }
  return { actors: [...actors.values()], behind: [...behind.values()], sources: acting.confirmed === false ? [...new Set([...acting.sources, 'other'])] : acting.sources, rootTurns }
}
export const recordOfOperation = acting => record(acting, acting.rootTurns)
/**
 * `counted`: a session's message, or something that counts like one, started the turn that sent this message.
 * `createRootTurns`: a person or a timer that joins a request starts new counts for messages, but not for creates.
 */
export const recordOfMessage = acting => ({ ...record(acting, acting.messageRoots), ...(acting.counted ? { counted: true } : {}),
  ...(acting.rootTurns.some(root => !acting.messageRoots.includes(root)) ? { createRootTurns: acting.rootTurns } : {}) })

/** How many counted messages one root turn allows between two sessions, both directions together (design 3.6). */
export const MESSAGES_PER_PAIR = 4
/**
 * Tells of two sessions whether one created the other one with `child`, by the ledger of created sessions as it is now.
 * Messages between such two have no limit on their number: none per request, none per minute, and they count for nobody else either.
 */
export function parentsAndChildren(operations) {
  const parents = new Map([...operations.entries()].filter(([, row]) => row.kind === 'create' && row.origin?.child === true && row.status !== 'rejected')
    .map(([, row]) => [row.sessionId, row.sender]))
  return (a, b) => parents.get(a) === b || parents.get(b) === a
}

/**
 * Why this turn may not send to that session any more. A turn that a person, a timer or a webhook started is never
 * limited here. Rows whose outcome is unknown count, refused ones and those between a parent and its child do not.
 * @param related see parentsAndChildren.
 */
export function messageLimit(table, acting, from, to, related = () => false) {
  if (!acting.counted || related(from, to)) return undefined
  const total = new Map(acting.messageRoots.map(root => [root, 0])), pair = new Map(total)
  for (const [, row] of table.entries()) {
    if (!row.counted || row.status === 'rejected' || related(row.sender, row.target)) continue
    const between = (row.sender === from && row.target === to) || (row.sender === to && row.target === from)
    for (const root of row.rootTurns) if (total.has(root)) {
      total.set(root, total.get(root) + 1)
      if (between) pair.set(root, pair.get(root) + 1)
    }
  }
  if (Math.max(...pair.values()) >= MESSAGES_PER_PAIR) return 'pair-message-limit'
  return Math.max(...total.values()) >= acting.policy.limits.messagesPerRootTurn ? 'message-budget' : undefined
}

/** Whether one of the root turns behind this turn has used up its sessions. Archiving one gives nothing back. */
export function createLimitReached(table, acting) {
  const counts = new Map(acting.rootTurns.map(root => [root, 0]))
  for (const [, row] of table.entries()) {
    if (row.kind !== 'create' || row.status === 'rejected') continue
    for (const root of row.rootTurns ?? []) if (counts.has(root)) counts.set(root, counts.get(root) + 1)
  }
  return Math.max(...counts.values()) >= acting.policy.limits.createsPerRootTurn
}

/** Whether the session of a creation row is still in its workspace and not archived. */
export const inUse = (registry, row) => !registry.archivedSessionIds.includes(row.sessionId) && registry.get(row.workspaceId)?.sessionIds.includes(row.sessionId) === true

/**
 * The rows of the live children of this session. Without a person, a create without `child` counts too.
 * Creations run one at a time, so a row is `reserved` here only if a stop cut the creation off and it could not be settled since.
 * Nobody knows whether its session exists, so it counts.
 */
export const liveChildren = (table, registry, sender) => [...table.entries()].map(([, row]) => row).filter(row => row.kind === 'create'
  && row.sender === sender && row.origin?.counted && row.status !== 'rejected' && (row.status === 'reserved' || inUse(registry, row)))

/** Runs one reservation after the other: the check of the limits and the writing of what was reserved. */
export function createLock() {
  let tail = Promise.resolve()
  return (run) => { const result = tail.then(run); tail = result.catch(() => {}); return result }
}

const SETTLED = new Set(['accepted', 'completed', 'rejected'])

/** How many receipts of messages the ledger holds: this many between parents and their children, and this many of all others. */
export const MAX_RECEIPTS = 10000
/** More messages than can wait for one session, and be in its running turn, together (16 each). */
const MAY_BE_NEEDED = 32
/**
 * Whether there is a receipt free for a message between these two. Parents and children have receipts of their own, so they never use
 * up those of others. When theirs are used up, the oldest settled ones go, a tenth at a time. The newest ones of each recipient go
 * last, because its turn acts for the people in them. One without a sure outcome never goes.
 */
export async function receiptFree(table, related, from, to) {
  const own = related(from, to), rows = [...table.entries()].filter(([, row]) => related(row.sender, row.target) === own)
  if (rows.length < MAX_RECEIPTS || !own) return rows.length < MAX_RECEIPTS
  const newer = new Map(), first = [], last = []
  for (const [key, row] of rows.filter(([, row]) => SETTLED.has(row.status)).sort(([, a], [, b]) => b.createdAt - a.createdAt)) {
    const count = newer.get(row.target) ?? 0
    newer.set(row.target, count + 1)
    ;(count < MAY_BE_NEEDED ? last : first).unshift(key)
  }
  const old = [...first, ...last].slice(0, rows.length - MAX_RECEIPTS * 0.9)
  if (old.length > 0) await table.deleteMany(old)
  return rows.length - old.length < MAX_RECEIPTS
}

const EVERY = 60 * 60 * 1000
/**
 * Remove settled receipts that are older than the policy keeps them, at most once an hour.
 * An unsettled one stays, because its operation may have happened. The row of a created session also stays as long as the row of one
 * that it created: it says that an agent created the creator. That is one row more at most for each row that stays for itself.
 * @param keep says that an old row is still needed.
 */
export function createPruning(table, keep = () => false) {
  let last = -Infinity
  return async (days, now) => {
    if (now >= last && now - last < EVERY) return
    const before = now - days * 24 * EVERY
    const creators = new Set(), rest = []
    for (const [key, row] of table.entries()) {
      if (SETTLED.has(row.status) && row.createdAt < before && !keep(row)) rest.push([key, row])
      else if (row.kind === 'create') creators.add(row.sender)
    }
    const old = rest.filter(([, row]) => row.kind !== 'create' || !creators.has(row.sessionId)).map(([key]) => key)
    if (old.length > 0) await table.deleteMany(old)
    last = now
  }
}

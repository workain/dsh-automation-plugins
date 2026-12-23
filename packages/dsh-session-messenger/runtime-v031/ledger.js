/** What version 2 of both ledgers adds. Everything is optional, because rows of version 1 stay readable. */
export const LEDGER_VERSION = 2
export function addedFields(z) {
  const text = z.string().min(1).max(256)
  const actor = z.union([z.object({ owner: z.literal(true) }).strict(),
    z.object({ tenantId: text, subjectId: text, roles: z.array(text).max(8) }).strict()])
  return { actors: z.array(actor).min(1).max(64).optional(), rootTurns: z.array(text).min(1).max(128).optional(),
    sources: z.array(z.enum(['schedule', 'goal', 'webhook', 'session-message', 'other'])).max(5).optional() }
}

/** What a ledger row keeps of the people, sources and root turns behind it. */
export function recordOf(acting) {
  const actors = new Map(acting.people.map(({ record }) => [JSON.stringify(record), record]))
  return { actors: [...actors.values()], sources: acting.sources, rootTurns: acting.rootTurns }
}

const SETTLED = new Set(['accepted', 'completed', 'rejected'])
const EVERY = 60 * 60 * 1000
/**
 * Remove settled receipts that are older than the policy keeps them, at most once an hour.
 * An unsettled one stays, because its operation may have happened.
 * @param keep says that an old row is still needed.
 */
export function createPruning(table, keep = () => false) {
  let last = -Infinity
  return async (days, now) => {
    if (now - last < EVERY) return
    const before = now - days * 24 * EVERY
    const old = [...table.entries()].filter(([, row]) => SETTLED.has(row.status) && row.createdAt < before && !keep(row)).map(([key]) => key)
    if (old.length > 0) await table.deleteMany(old)
    last = now
  }
}

import { createReaders, Refused } from '../readers.js'

/** The check of who may read what, as on a Host of one person: there is nobody else to ask about. */
export const readers = createReaders({}, { hostType: () => 'single-owner' })
export const guard = readers.of({ executor: { kind: 'new' }, context: { sessionIds: [] }, actions: ['report'], report: {} }, { setBy: [] })

/** A check whose answer a test changes: set `on.verify` or `on.assert` to a function that says whether a right is gone at this call. */
export function switchable() {
  const on = {}, ask = name => { if (on[name]?.()) guard.refuse('no-right'); if (guard.refused) throw new Refused(guard.refused) }
  const guard = { refused: undefined, basis: 'checked', refuse(key) { guard.refused ??= key }, assert() { ask('assert') }, async verify() { ask('verify') } }
  return { on, guard, readers: { of: () => guard, waits: () => false, starting: () => false } }
}

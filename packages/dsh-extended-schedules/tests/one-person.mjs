import { createReaders } from '../readers.js'

/** The check of who may read what, as on a Host of one person: there is nobody else to ask about. */
export const readers = createReaders({}, { hostType: () => 'single-owner' })
export const guard = readers.of({ executor: { kind: 'new' }, context: { sessionIds: [] }, actions: ['report'], report: {} }, { setBy: [] })

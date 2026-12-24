/**
 * The real rights check on a single-owner Host, for tests that are about something else.
 * Stand-in: `decide()`, which allows everything, as it does for the owner.
 */
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dshInstallAnchor } from './dsh-install.mjs'

const require = createRequire(dshInstallAnchor())
const ours = new URL('../', import.meta.url).href
// The package is not installed here, so its imports resolve from the installed dsh.
registerHooks({ resolve: (specifier, context, next) => context.parentURL?.startsWith(ours) && (specifier === 'zod' || specifier.startsWith('@deepseek-ai/'))
  ? { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true } : next(specifier, context) })
const { createAccess } = await import('../access.js')
const { policyFromSettings } = await import('../policy-file.js')

export function ownerAccess(readTurnState, receipts) {
  const settings = policyFromSettings({})
  return createAccess({ get: () => undefined, logger: { info() {}, warn() {} }, remoteAccess: { decide: () => ({ kind: 'allow' }) } }, {
    hostType: () => 'single-owner', policies: { 'single-owner': () => settings }, readTurnState,
    receivedBy: sessionId => new Map([...receipts?.entries() ?? []].filter(([, row]) => row.target === sessionId).map(([, row]) => [row.messageId, row])),
    originOf: () => undefined })
}

/** The state of a turn; `person` says that the owner wrote in it, as in any turn that no other message started; `relays` are ids of session messages. */
export const turnOf = ({ relays = [], person = relays.length === 0, ...rest } = {}) => ({ active: true, turn: 1, overflow: false,
  started: [], kept: [], relays: relays.map(id => ({ id, ledgered: false })), authors: person ? [{ from: 'local' }] : [],
  owner: { writer: null, local: person, webhook: null, via: null }, ...rest })

/** Stand-in for children.js in tests that create no child: it only knows which sessions have a record. child-session.test.mjs has the real one. */
export function recordsOnly() {
  const recorded = new Set()
  return { settled: async () => {}, depthOf: () => 0, childless: async () => undefined, madeByAgent: () => false, below: () => [], places: { full: () => false, hold: () => () => {}, woke() {} }, during: (_id, _check, run) => run(), recorded: session => recorded.has(session.id), finish: async ({ id }) => { recorded.add(id) } }
}

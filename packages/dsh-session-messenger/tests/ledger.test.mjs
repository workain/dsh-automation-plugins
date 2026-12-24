// Ledger version 2: what it records, that version 1 stays readable, the way back, and pruning.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, byPerson, DAY, load, member, MEMBER, messenger, startHost } from './workain-host.mjs'

const { JsonStorageBackend } = await load('@deepseek-ai/dsh-storage-json')
const { DomainFacility } = await load('@deepseek-ai/dsh-storage-domain')
const { join } = await import('node:path')
const specs = [messenger.domainSpec, messenger.lifecycleDomainSpec]
const receipt = { signature: 'a'.repeat(64), sender: 'a', target: 'b', workspaceId: 'workspace-1', incarnation: 'x', messageId: 'message-1', status: 'accepted', createdAt: Date.now(), depth: 0 }
const operation = { kind: 'create', sender: 'a', sessionId: 'made', workspaceId: 'workspace-1', incarnation: 'x', signature: 'b'.repeat(64), createdAt: Date.now(), status: 'completed' }

async function withDomains(root, versions, run) {
  const backend = new JsonStorageBackend(join(root, 'storage'))
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { error() {}, warn() {} } }, { backend: 'json' })
  try { return await run(await Promise.all(specs.map(spec => facility.open(versions(spec))))) } finally { await facility.closeAll(); await backend.close() }
}
const old = ({ compatibleVersions, ...spec }) => ({ ...spec, version: 1 })

test('rows of 0.3.2 are read, new rows are added beside them, and 0.3.2 then refuses the ledger instead of misreading it', async (t) => {
  const first = await startHost(t); await first.stop()
  await withDomains(first.root, old, async ([receipts, operations]) => {
    await receipts.table('receipts').put('old', receipt); await operations.table('operations').put('old', operation)
  })
  const h = await startHost(t, { home: first.root })
  const a = h.session('a'); h.session('b'); h.request(MEMBER, 'member')
  assert.deepEqual(h.table('receipts').get('old'), receipt); assert.deepEqual(h.table('operations').get('old'), operation)
  h.turn(a, byPerson(member))
  assert.equal((await h.call(a, 'send', { sessionId: 'b', message: 'x' })).status, 'accepted')
  assert.equal((await h.call(a, 'create')).status, 'completed')
  await h.stop()
  await assert.rejects(withDomains(first.root, old, async () => {}), { code: 'version-mismatch' })
  await withDomains(first.root, spec => spec, async ([receipts]) => { assert.equal(receipts.table('receipts').size, 2) })
})

test('the way back from rows with `behind`: 0.3.2 and the code before that field refuse the ledger and leave it as it is', async (t) => {
  const first = await startHost(t), a = first.session('a'); first.session('b'); first.request(MEMBER, 'member')
  first.turn(a, byPerson(member))
  assert.equal((await first.call(a, 'send', { sessionId: 'b', message: 'x' })).status, 'accepted'); assert.equal((await first.call(a, 'create')).status, 'completed')
  const rows = host => ['receipts', 'operations'].map(name => [...host.table(name).entries()]), written = rows(first)
  assert.deepEqual(written.flat().map(([, row]) => row.behind), [[], []])
  await first.stop()
  const before = spec => ({ ...spec, tables: Object.fromEntries(Object.entries(spec.tables).map(([name, { valueSchema }]) => [name, { valueSchema: valueSchema.omit({ behind: true }) }])) })
  await assert.rejects(withDomains(first.root, old, async () => {}), { code: 'version-mismatch' })
  await assert.rejects(withDomains(first.root, before, async () => {}), { code: 'invalid-record' })
  assert.deepEqual(rows(await startHost(t, { home: first.root })), written, 'nothing is lost')
})

test('rows of version 3, before tasks, are read; that version then refuses the ledger and leaves it as it is', async (t) => {
  // The specs of the code before tasks: the same without the fields that came with them.
  const before = (spec) => {
    const { valueSchema } = spec.tables.operations ?? {}
    return { ...spec, version: 3, compatibleVersions: [1, 2], ...(valueSchema ? { tables: { operations: { valueSchema: valueSchema.omit({ task: true }) } } } : {}) }
  }
  const first = await startHost(t); await first.stop()
  const child = { ...operation, origin: { child: true, depth: 1, counted: true, operationId: 'x', preset: 'read-only', sandbox: 'read-only', never: true } }
  await withDomains(first.root, before, async ([receipts, operations]) => {
    await receipts.table('receipts').put('old', receipt); await operations.table('operations').put('old', child)
  })
  const h = await startHost(t, { home: first.root }), a = h.session('a'); h.session('b'); h.request(MEMBER, 'member')
  assert.deepEqual([h.table('receipts').get('old'), h.table('operations').get('old')], [receipt, child])
  h.turn(a, byPerson(member))
  assert.equal((await h.call(a, 'send', { sessionId: 'b', message: 'x' })).status, 'accepted'); assert.equal((await h.call(a, 'create')).status, 'completed')
  await h.stop()
  for (const index of [0, 1]) {
    const backend = new JsonStorageBackend(join(first.root, 'storage')), facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: { error() {}, warn() {} } }, { backend: 'json' })
    try { await assert.rejects(facility.open(before(specs[index])), { code: 'version-mismatch' }, 'each of the two files') } finally { await facility.closeAll(); await backend.close() }
  }
  await withDomains(first.root, spec => spec, async ([receipts, operations]) => { assert.deepEqual([receipts.table('receipts').size, operations.table('operations').size], [2, 2]) })
})

test('a row says for whom, from which source and in which root turn; a relayed one keeps those of its sender', async (t) => {
  const h = await startHost(t), a = h.session('a'), b = h.session('b')
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.turn(b, byPerson(admin)); h.turn(a, byPerson(member)); h.turn(a, { kind: 'schedule' })
  await h.call(a, 'send', { sessionId: 'b', message: 'x' })
  const [message] = b.inbox.nextTurn
  const person = { tenantId: '3', subjectId: MEMBER, roles: ['tenant-member'] }
  const fields = ({ actors, sources, rootTurns }) => ({ actors, sources, rootTurns })
  const row = id => fields([...h.table('receipts').entries()].map(([, value]) => value).find(value => value.messageId === id))
  assert.deepEqual(row(message.id), { actors: [person], sources: ['schedule'], rootTurns: ['a#2'] })
  h.turn(b, message)
  const reply = await h.call(b, 'send', { sessionId: 'a', message: 'done', replyTo: message.id })
  assert.deepEqual(row(reply.messageId), { actors: [person], sources: ['session-message'], rootTurns: ['a#2'] })
  h.turn(b, message, byPerson(admin))
  await h.call(b, 'create')
  assert.deepEqual(fields([...h.table('operations').entries()].at(-1)[1]).rootTurns, ['a#2', 'b#3'])
})

test('settled rows are pruned after receiptDays; unsettled ones and creators of sessions in use stay', async (t) => {
  const h = await startHost(t), a = h.session('a'); h.session('b'); h.session('made'); h.request(MEMBER, 'member')
  h.policy({ limits: { receiptDays: 10 } })
  const receipts = h.table('receipts'), operations = h.table('operations'), late = Date.now() - 11 * DAY
  for (const [key, change] of Object.entries({ young: {}, old: { createdAt: late }, rejected: { createdAt: late, status: 'rejected' }, unknown: { createdAt: late, status: 'unknown' } })) await receipts.put(key, { ...receipt, ...change })
  await operations.put('in-use', { ...operation, sender: 'maker', createdAt: late })
  // The creator of a session in use, which is not in use itself, and the creator of that one.
  await operations.put('creator', { ...operation, sessionId: 'maker', sender: 'above', createdAt: late }); await operations.put('above', { ...operation, sessionId: 'above', createdAt: late })
  await operations.put('gone', { ...operation, sessionId: 'gone', createdAt: late })
  h.turn(a, byPerson(member))
  await h.call(a, 'send', { sessionId: 'b', message: 'x' }); await h.call(a, 'create')
  assert.deepEqual([...receipts.keys()].filter(key => key.length < 20).sort(), ['unknown', 'young'])
  assert.deepEqual([...operations.keys()].filter(key => key.length < 20).sort(), ['creator', 'in-use'])
})

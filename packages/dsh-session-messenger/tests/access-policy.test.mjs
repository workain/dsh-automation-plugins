// The policy for turns without a person (design 3.8), and the matrix of design 8.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ADMIN, admin, all, byPerson, member, MEMBER, OTHER, outcomes, startHost, tenant } from './workain-host.mjs'

const { noPersonPolicy, policyFromSettings } = await import('../policy-file.js')
const LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, identities: { webhook: { hook: MEMBER } } }
const DENIED = all('no-person-policy')
/** Every source of the policy, as a message, and what it may do by default. */
const SOURCES = {
  schedule: [{ kind: 'schedule' }, all('ok')], goal: [{ kind: 'goal' }, all('ok')], other: [{ kind: 'user-question-reply', principal: member }, all('ok')],
  webhook: [{ kind: 'webhook', source: 'hook' }, all('ok')],
  'session-message': ['message', all('ok')],
}
const OPERATIONS = { read: 'list', send: 'send', create: 'create', archive: 'archive' }

/** One Host of each type. `set` changes the policy, `person` writes as the actor of the turns that follow. */
async function tenancyHost(t) {
  const h = await startHost(t)
  h.a = h.session('a'); h.b = h.session('b')
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.policy(LISTED)
  return Object.assign(h, { tenancy: true, set: value => h.policy({ ...LISTED, ...value }) })
}
async function ownerHost(t, config) {
  const h = await startHost(t, { tenancy: false, config })
  h.a = h.session('a'); h.b = h.session('b')
  h.turn(h.a, { kind: 'user' })
  return h
}
/** `message` is a real message: `b` sends it in a turn of the member, or of the owner. */
async function start(h, source) {
  if (source !== 'message') { h.turn(h.a, source); return }
  h.turn(h.b, h.tenancy ? byPerson(member) : { kind: 'user' })
  const policy = h.tenancy && readFileSync(h.policyFile, 'utf8')
  if (policy) h.policy(LISTED)
  // The messages of earlier cases would count for the limits.
  await h.table('receipts').deleteMany([...h.table('receipts').keys()])
  assert.equal((await h.call(h.b, 'send', { sessionId: 'a', message: 'x' })).status, 'accepted')
  if (policy) h.policy(policy)
  h.turn(h.a, h.a.inbox.nextTurn.pop())
}
const run = async (h, source) => { await start(h, source); return await outcomes(h, h.a, h.b) }

test('matrix, tenancy Host: every actor by every source and target, with the default policy', async (t) => {
  const h = await tenancyHost(t)
  h.request(OTHER, 'member')
  h.session('foreign', h.workspace('workspace-2'))
  const targets = async (expected) => {
    assert.deepEqual(await outcomes(h, h.a, h.b), expected)
    if (expected.send !== 'ok') return
    for (const [id, code] of [['foreign', 'target-not-in-current-workspace'], ['does-not-exist', 'tenant-object-not-in-scope']]) assert.equal((await h.call(h.a, 'send', { sessionId: id, message: 'x' })).refused, code)
    h.archived.push('b')
    assert.equal((await h.call(h.a, 'send', { sessionId: 'b', message: 'x' })).refused, 'target-archived')
    h.archived.length = 0
  }
  const people = [[admin, {}], [member, {}], [tenant(ADMIN), {}, 'person-without-role'], [tenant(OTHER, 'tenant-member'), {}, 'person-not-a-member'],
    [member, { stoppedPeople: [MEMBER] }, 'person-stopped'], [member, { absentDays: 1e-9 }, 'person-absent'], [{ kind: 'telegram-user', id: '5' }, {}, 'no-identity']]
  for (const [principal, policy, refused] of people) {
    h.set(policy)
    h.turn(h.a, byPerson(principal))
    await targets(refused ? all(refused) : all('ok'))
    for (const [name, [source, allowed]] of Object.entries(SOURCES)) {
      // The webhook and the message act for their own person, whoever owns the session.
      const own = name === 'webhook' || name === 'session-message' ? principal === member ? refused : undefined : refused
      await start(h, source)
      await targets(own ? all(own) : allowed)
    }
  }
})

test('matrix, single-owner Host: every source acts for the owner', async (t) => {
  const h = await ownerHost(t)
  assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  for (const [source, expected] of Object.values(SOURCES)) assert.deepEqual(await run(h, source), expected)
})

for (const type of ['tenancy', 'single-owner']) {
  test(`each answer for each source and operation, ${type} Host`, async (t) => {
    const fixed = type === 'tenancy' ? await tenancyHost(t) : undefined
    fixed?.turn(fixed.a, byPerson(member))
    for (const [name, [source, allowed]] of Object.entries(SOURCES)) for (const answer of ['deny', 'family']) {
      const rules = Object.keys(OPERATIONS).map(operation => ({ id: operation, source: name, operation, answer })).filter(rule => answer === 'deny' || rule.operation === 'read')
      if (answer === 'family') rules.push({ id: 'rest', source: name, answer })
      const h = fixed ?? await ownerHost(t, { noPerson: { rules } })
      fixed?.set({ noPerson: { rules } })
      assert.deepEqual(await run(h, source), answer === 'deny' ? DENIED : { ...DENIED, list: 'ok' }, `${name} ${answer}`)
      if (answer === 'family') {
        const { sessions, nextOffset } = await h.call(h.a, 'list', { limit: 1 })
        assert.deepEqual([sessions.map(row => row.sessionId), nextOffset], [['a'], null], 'only the session itself, and no hint of others')
      }
      const other = name === 'goal' ? 'schedule' : 'goal'
      assert.deepEqual(await run(h, SOURCES[other][0]), SOURCES[other][1], 'another source is not touched')
      if (!fixed) await h.stop()
    }
  })
}

test('a rule for one operation leaves the others alone', async (t) => {
  const h = await tenancyHost(t)
  h.turn(h.a, byPerson(member))
  for (const [operation, tool] of Object.entries(OPERATIONS)) {
    h.set({ noPerson: { rules: [{ id: 'r1', operation, answer: 'deny' }] } })
    assert.deepEqual(await run(h, { kind: 'schedule' }), { ...all('ok'), [tool]: 'no-person-policy' })
  }
})

test('a rule with a role, the first match, and a change without a restart', async (t) => {
  const h = await tenancyHost(t)
  h.set({ noPerson: { rules: [{ id: 'r1', role: 'member', answer: 'deny' }] } })
  h.turn(h.a, byPerson(member)); assert.deepEqual(await run(h, { kind: 'schedule' }), DENIED)
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await run(h, { kind: 'schedule' }), DENIED, 'the owner stands in as a member')
  h.turn(h.a, { kind: 'webhook', source: 'hook' }); assert.deepEqual(await outcomes(h, h.a, h.b), DENIED)
  h.set({ identities: { webhook: { hook: ADMIN } }, noPerson: { rules: [{ id: 'r1', role: 'member', answer: 'deny' }] } })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'an admin stands behind this one')
  h.turn(h.a, byPerson(member)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'a person wrote, so the policy is not asked')
  h.set({ noPerson: { rules: [{ id: 'r1', source: 'schedule', answer: 'allow' }, { id: 'r2', role: 'member', answer: 'deny' }] } })
  assert.deepEqual(await run(h, { kind: 'schedule' }), all('ok')); assert.deepEqual(await run(h, { kind: 'goal' }), DENIED)
  h.set({ noPerson: { default: 'deny', rules: [{ id: 'r1', workspaceId: 'workspace-1', answer: 'allow' }] } })
  assert.deepEqual(await run(h, { kind: 'goal' }), all('ok'))
  h.set({ noPerson: { default: 'deny', rules: [{ id: 'r1', workspaceId: 'workspace-2', answer: 'allow' }] } })
  assert.deepEqual(await run(h, { kind: 'goal' }), DENIED)
})

test('one refused source in the turn is enough', async (t) => {
  const h = await tenancyHost(t)
  h.turn(h.a, byPerson(member))
  h.set({ noPerson: { rules: [{ id: 'r1', source: 'webhook', answer: 'deny' }] } })
  h.turn(h.a, { kind: 'schedule' }, { kind: 'webhook', source: 'hook' })
  assert.deepEqual(await outcomes(h, h.a, h.b), DENIED)
})

test('memberArchive', async (t) => {
  const h = await tenancyHost(t)
  h.set({ memberArchive: false })
  h.turn(h.a, byPerson(member)); assert.deepEqual(await outcomes(h, h.a, h.b), { ...all('ok'), archive: 'tenant-admin-required' })
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
})

test('a broken, vanished or unresolved file keeps the last good values, until the next good one', async (t) => {
  const h = await tenancyHost(t)
  h.turn(h.a, byPerson(member))
  const strict = { noPerson: { default: 'deny' } }
  const bad = ['{', '[]', 'null', '', { ...LISTED, version: 2 }, { unresolved: true }, { ...LISTED, members: { constructor: 'admin' } }, ' '.repeat(4 * 1024 * 1024 + 1)]
  for (const value of bad) {
    h.set(strict); assert.deepEqual(await run(h, { kind: 'goal' }), DENIED)
    h.policy(value); assert.deepEqual(await run(h, { kind: 'goal' }), DENIED, String(JSON.stringify(value)).slice(0, 60))
  }
  h.set(strict); await h.call(h.a, 'list'); rmSync(h.policyFile)
  assert.deepEqual(await run(h, { kind: 'goal' }), DENIED, 'gone')
  h.turn(h.a, byPerson(member)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'people go on')
  h.set({}); assert.deepEqual(await run(h, { kind: 'goal' }), all('ok'), 'the next good file')
  h.policy({ ...LISTED, somethingNew: 1, limits: { depth: 3, liveChildren: 8 } }); assert.deepEqual(await run(h, { kind: 'goal' }), all('ok'), 'additions are no error')
})

test('broken without any good values: turns without a person are refused, people go on, but members cannot archive', async (t) => {
  for (const value of ['{', { unresolved: true }]) {
    const h = await startHost(t, { files: { 'agent-policy.json': typeof value === 'string' ? value : { version: 1, ...value } } })
    h.a = h.session('a'); h.b = h.session('b'); h.request(MEMBER, 'member')
    h.turn(h.a, byPerson(member)); assert.deepEqual(await outcomes(h, h.a, h.b), { ...all('ok'), archive: 'tenant-admin-required' })
    assert.deepEqual(await run(h, { kind: 'schedule' }), all('policy-unavailable'))
    h.policy(LISTED); assert.deepEqual(await run(h, { kind: 'schedule' }), all('ok'))
    await h.stop()
  }
})

test('no file: the defaults. A file that came and went counts as broken, also after the plugin was reloaded', async (t) => {
  const h = await startHost(t)
  h.a = h.session('a'); h.b = h.session('b'); h.request(MEMBER, 'member')
  h.turn(h.a, byPerson(member)); assert.deepEqual(await run(h, { kind: 'schedule' }), all('ok'))
  h.policy({ ...LISTED, noPerson: { default: 'deny' } }); assert.deepEqual(await run(h, { kind: 'schedule' }), DENIED)
  rmSync(h.policyFile)
  await h.plugin.restart()
  assert.deepEqual(await run(h, { kind: 'schedule' }), DENIED)
})

/**
 * A Host after a restart, with these files. The home is new, because this process remembers the last good values
 * of a home, which a restarted one does not.
 */
async function restarted(t, file, copy) {
  const h = await startHost(t, { files: { ...(file === undefined ? {} : { 'agent-policy.json': file }), ...(copy === undefined ? {} : { 'agent-policy.last-good.json': copy }) } })
  h.a = h.session('a'); h.b = h.session('b'); h.request(MEMBER, 'member')
  h.turn(h.a, byPerson(member))
  return h
}
const UNUSABLE = { damaged: '{"version":1,', unresolved: { version: 1, unresolved: true }, 'unknown version': { ...LISTED, version: 2 }, gone: undefined }

test('a restart with an unusable file keeps the restrictions of the last good one', async (t) => {
  for (const [strict, person, unattended] of [
    [{ memberArchive: false }, { ...all('ok'), archive: 'tenant-admin-required' }, { ...all('ok'), archive: 'tenant-admin-required' }],
    [{ stoppedPeople: [MEMBER] }, all('person-stopped'), all('person-stopped')],
    [{ noPerson: { default: 'deny' } }, all('ok'), DENIED]]) {
    const first = await tenancyHost(t)
    first.set(strict); await first.call(first.a, 'list')
    const path = join(dirname(first.policyFile), 'agent-policy.last-good.json')
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const copy = readFileSync(path, 'utf8')
    assert.deepEqual(JSON.parse(copy).members, LISTED.members)
    await first.stop()
    for (const [name, file] of Object.entries(UNUSABLE)) {
      const h = await restarted(t, file, copy)
      assert.deepEqual(await outcomes(h, h.a, h.b), person, name)
      assert.deepEqual(await run(h, { kind: 'schedule' }), unattended, name)
      assert.ok(h.logs.some(line => line.includes('the last good values stay in use')), name)
      h.set = value => h.policy({ ...LISTED, ...value }); h.set({}); assert.deepEqual(await run(h, { kind: 'schedule' }), all('ok'), 'the next good file')
      await h.stop()
    }
  }
})

test('a restart with an unusable file and no good copy: members cannot archive, turns without a person are refused', async (t) => {
  for (const copy of [undefined, '{', { version: 1, unresolved: true }]) for (const [name, file] of Object.entries(UNUSABLE)) {
    if (file === undefined && copy === undefined) continue // Never set: the defaults, tested above.
    const h = await restarted(t, file, copy)
    assert.deepEqual(await outcomes(h, h.a, h.b), { ...all('ok'), archive: 'tenant-admin-required' }, name)
    assert.deepEqual(await run(h, { kind: 'schedule' }), all('policy-unavailable'), name)
    h.request(ADMIN, 'admin'); h.turn(h.a, byPerson(admin)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'an admin may archive in the browser too')
    await h.stop()
  }
})

test('a copy that cannot be written is reported, and the policy still applies', async (t) => {
  const h = await tenancyHost(t)
  h.turn(h.a, byPerson(member))
  const path = join(dirname(h.policyFile), 'agent-policy.last-good.json')
  rmSync(path, { force: true }); mkdirSync(path)
  h.set({ noPerson: { default: 'deny' } })
  assert.deepEqual(await run(h, { kind: 'goal' }), DENIED)
  assert.equal(h.logs.filter(line => line.includes('could not be saved')).length, 1)
})

test('the same broken file is reported once', async (t) => {
  const h = await tenancyHost(t)
  h.turn(h.a, byPerson(member)); h.policy('{ "secret-content')
  for (let i = 0; i < 3; i++) await h.call(h.a, 'list')
  const lines = h.logs.filter(line => line.startsWith('workspace-session-messenger: the agent policy file'))
  assert.equal(lines.length, 1); assert.doesNotMatch(lines[0], /secret/)
})

test('settings: wrong ones stop the plugin, and family never allows more than a read', () => {
  assert.throws(() => policyFromSettings({ ownerTelegramId: ['5'] })); assert.throws(() => policyFromSettings({ ownerTelegramIds: ['@name'] }))
  assert.throws(() => policyFromSettings({ noPerson: { default: 'no' } }))
  const policy = policyFromSettings({ noPerson: { default: 'family' } })
  const answers = ['read', 'send', 'create', 'archive'].map(operation => noPersonPolicy(policy, { source: 'goal', operation }))
  assert.deepEqual(answers, ['family', 'deny', 'deny', 'deny'])
})

test('the create rate follows the policy', async (t) => {
  const h = await tenancyHost(t)
  h.set({ limits: { createsPerMinute: 2 } }); h.turn(h.a, byPerson(member))
  const results = await Promise.all([1, 2, 3].map(() => h.call(h.a, 'create')))
  assert.deepEqual(results.map(result => result.refused ?? result.status), ['completed', 'completed', 'rate-limit'])
})

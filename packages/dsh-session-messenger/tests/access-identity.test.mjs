// Who a turn acts for (design 3.1), with which role, and that nobody is taken for the owner too early (3.2, 8).
import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, all, byPerson, createUserMessage, DAY, member, MEMBER, OTHER, outcomes, startHost, tenant } from './workain-host.mjs'

const NOBODY = all('no-identity')
/** A message that no ledger row explains lets the agent read and nothing else. */
const READ_ONLY = { ...all('message-without-record'), list: 'ok' }
const telegram = id => ({ kind: 'user', principal: { kind: 'telegram-user', channel: 'telegram', id } })
const webhook = source => ({ kind: 'webhook', provider: 'github', source, deliveryId: 'd', ruleId: 'r', form: 'notice', summary: 's' })
const LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' } }
/** The people of the last ledger row, as `id:role`. */
const actedFor = (host) => host.logs.filter(line => line.includes('without a person')).at(-1)?.match(/ for (.+), without a person \((.+)\)/)?.slice(1)

async function ready(t, options) {
  const h = await startHost(t, options)
  h.a = h.session('a'); h.b = h.session('b')
  if (options?.tenancy !== false && options?.known !== false) { h.request(ADMIN, 'admin'); h.request(MEMBER, 'member') }
  return h
}

test('a person without a listed role is refused everywhere (0.3.2 lets them create, send and archive)', async (t) => {
  const h = await ready(t)
  h.policy({ members: { ...LISTED.members, [OTHER]: 'member' } })
  h.turn(h.a, byPerson(tenant(OTHER, 'something-else')))
  assert.deepEqual(await outcomes(h, h.a, h.b), all('person-without-role'))
  assert.deepEqual(h.calls, { create: [], archive: [] })
})

test('a message or a retry of an admin and of a member', async (t) => {
  const h = await ready(t)
  for (const principal of [admin, member]) for (const kind of ['user', 'retry']) {
    h.turn(h.a, { kind, rpcId: 'r', principal })
    assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), `${principal.subjectId} ${kind}`)
  }
  assert.equal(actedFor(h), undefined, 'a person wrote, so nothing is logged as unattended')
})

// Set by the admin, so that the turns before it do not matter.
const TIMER = { kind: 'schedule', setBy: [{ principal: admin }] }

test('turns in which nobody writes act for the session\'s owner', async (t) => {
  const h = await ready(t)
  const cases = [[{ kind: 'schedule' }, 'schedule'], [{ kind: 'extended-schedule', scheduleId: 's' }, 'schedule'], [{ kind: 'goal' }, 'goal'],
    [{ kind: 'user' }, 'other'], [{ kind: 'user-question-reply', callId: 'c', principal: member }, 'other']]
  for (const [source] of cases) { h.turn(h.a, source); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, source.kind) }
  h.turn(h.a, byPerson(admin)); h.turn(h.a, byPerson(member))
  for (const [source, name] of cases) {
    h.turn(h.a, source)
    assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), source.kind)
    assert.deepEqual(actedFor(h), [`person ${MEMBER}`, name], 'the last one who wrote')
  }
  h.turn(h.a, { kind: 'runtime-context', form: 'snapshot', sections: [] })
  assert.deepEqual(await outcomes(h, h.a, h.b), READ_ONLY, 'context alone')
  h.turn(h.a, { kind: 'never-heard-of' }); assert.deepEqual(await outcomes(h, h.a, h.b), READ_ONLY)
})

test('Telegram on a tenancy Host: nobody, and the session has no owner until a member writes', async (t) => {
  const h = await ready(t)
  h.policy({ ...LISTED, identities: { telegram: { 55: MEMBER } } })
  h.turn(h.a, byPerson(member))
  for (const source of [telegram('55'), telegram('66'), { kind: 'user', rpcId: 'telegram:1:2' }, { kind: 'user', rpcId: 'telegram-post:9' }]) {
    h.turn(h.a, source); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
    h.turn(h.a, { kind: 'schedule' }); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  }
  h.turn(h.a, byPerson(member)); h.turn(h.a, { kind: 'schedule' })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
})

test('Telegram on a single-owner Host: the owner only if listed', async (t) => {
  const h = await ready(t, { tenancy: false, config: { ownerTelegramIds: ['55'] } })
  h.turn(h.a, telegram('55')); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  h.turn(h.a, { kind: 'schedule' }); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  for (const source of [telegram('66'), { kind: 'schedule' }, { kind: 'user', rpcId: 'telegram-post:9' }]) {
    h.turn(h.a, source); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  }
  for (const source of [{ kind: 'user', rpcId: 'r' }, { kind: 'schedule' }, webhook('any')]) {
    h.turn(h.a, source); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  }
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, 'a principal of another type of Host')
})

test('a webhook acts for the person who stands behind it, with the listed role', async (t) => {
  const h = await ready(t)
  h.turn(h.a, webhook('github')); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, 'no file')
  h.policy({ ...LISTED, identities: { webhook: { github: MEMBER, gone: OTHER } } })
  h.turn(h.a, webhook('github')); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  assert.deepEqual(actedFor(h), [`person ${MEMBER}`, 'webhook'])
  h.turn(h.a, { kind: 'schedule' }); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'and owns the session it created')
  for (const source of ['nobody-set', 'gone', 'constructor']) { h.turn(h.b, webhook(source)); assert.deepEqual(await outcomes(h, h.b, h.a), NOBODY, source) }
  h.policy({ identities: { webhook: { github: MEMBER } } })
  h.turn(h.a, webhook('github')); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, 'a known role is no list')
})

test('a message from another session acts for whom that session acted, not for the owner here', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(admin))
  h.turn(h.a, byPerson(member))
  const receipt = await h.call(h.a, 'send', { sessionId: 'b', message: 'please' })
  const [message] = h.b.inbox.nextTurn
  assert.equal(message.id, receipt.messageId)
  h.turn(h.b, message)
  h.policy({ members: { [ADMIN]: 'admin' } })
  assert.deepEqual(await outcomes(h, h.b, h.a), all('person-not-a-member'), 'the member is checked, although an admin owns b')
  h.policy(LISTED)
  assert.deepEqual(await outcomes(h, h.b, h.a), all('ok'), 'it may do what a person asked for there')
  assert.equal((await h.call(h.b, 'send', { sessionId: 'a', message: 'done', replyTo: message.id })).status, 'accepted')
  assert.deepEqual(actedFor(h), [`person ${MEMBER}`, 'session-message'])
})

test('a session message without a usable row', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(member))
  const relay = { kind: 'agent-message', form: 'relay', senderSessionId: 'a' }
  h.turn(h.b, relay)
  assert.deepEqual(await outcomes(h, h.b, h.a), READ_ONLY, 'a subagent or another plugin: nobody knows whose work it is')
  h.turn(h.b, relay, byPerson(member))
  assert.deepEqual(await outcomes(h, h.b, h.a), all('ok'), 'a person also wrote')
  h.turn(h.b, { ...relay, ledgered: true })
  assert.deepEqual(await outcomes(h, h.b, h.a), NOBODY, 'ours, but the row is gone')
})

test('several identities in one turn: every one must be allowed', async (t) => {
  const h = await ready(t)
  h.policy(LISTED)
  h.turn(h.a, byPerson(admin), byPerson(tenant(OTHER, 'tenant-member')))
  assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  h.turn(h.a, byPerson(admin), telegram('66'))
  assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  h.turn(h.a, byPerson(admin), byPerson(member))
  assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
})

test('the exact message regulation-request queues, with the marker, is a turn without a person that may only list until it sends `cause`', async (t) => {
  const h = await ready(t)
  // packages/regulation-request/src/index.ts at 196aebb4, promptAsRequester, plus `via` (dsh-workain-plugins#29).
  const queued = (via, cause) => createUserMessage({ content: [{ type: 'text', text: 'request' }],
    source: { kind: 'user', rpcId: 'request-id', principal: admin, via, ...(cause ? { cause } : {}) } })
  h.turn(h.b, byPerson(admin)); const cause = { sessionId: h.b.id, turn: h.turns.get(h.b.id) }
  for (const via of ['agent', 'later-value', '', null, false]) {
    h.policy(LISTED)
    h.turn(h.a, queued(via)); assert.deepEqual(await outcomes(h, h.a, h.b), READ_ONLY, String(via))
    h.turn(h.a, queued(via, cause)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), String(via))
    assert.deepEqual(actedFor(h), [`person ${ADMIN}`, 'session-message'])
    h.policy({ ...LISTED, noPerson: { rules: [{ source: 'session-message', answer: 'deny' }] } })
    assert.deepEqual(await outcomes(h, h.a, h.b), all('no-person-policy'))
  }
  h.policy(LISTED)
  h.turn(h.a, TIMER); assert.equal((await h.call(h.a, 'create')).status, 'completed')
  assert.deepEqual(actedFor(h), [`person ${ADMIN}`, 'schedule'], 'nobody else wrote, so this person stands in')
  h.turn(h.a, byPerson(member)); h.turn(h.a, queued('agent')); h.turn(h.a, TIMER)
  await h.call(h.a, 'create'); assert.deepEqual(actedFor(h), [`person ${MEMBER}`, 'schedule'], 'it does not take the session over')
})

test('a session that an agent created acts for its creator until somebody writes in it', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member))
  const { sessionId } = await h.call(h.a, 'create')
  const child = h.agents.get(sessionId)
  h.turn(child, { kind: 'goal' }); assert.deepEqual(await outcomes(h, child, h.b), all('ok'))
  assert.deepEqual(actedFor(h), [`person ${MEMBER}`, 'goal'])
})

test('a fork inherits the last writer', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member))
  h.a.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const fork = h.session('fork', h.own, h.a.session)
  h.turns.set('fork', 0)
  fork.session.append('turn/start', { turn: 2 }); h.message(fork, TIMER)
  assert.equal((await h.call(fork, 'create')).status, 'completed')
  assert.deepEqual(actedFor(h), [`person ${MEMBER}`, 'schedule'])
})

test('the lower of the recorded and the current role counts', async (t) => {
  const h = await ready(t, { known: false })
  const archive = async () => (await outcomes(h, h.a, h.b)).archive
  const off = members => h.policy({ memberArchive: false, ...(members ? { members } : {}) })
  off()
  h.request(ADMIN, 'admin'); h.turn(h.a, byPerson(admin)); assert.equal(await archive(), 'ok')
  h.turn(h.a, byPerson(tenant(ADMIN, 'tenant-member'))); assert.equal(await archive(), 'tenant-admin-required', 'recorded as a member')
  h.turn(h.a, byPerson(admin)); h.request(ADMIN, 'member', Date.now() + 5000)
  assert.equal(await archive(), 'tenant-admin-required', 'demoted since')
  h.request(MEMBER, 'member'); off({ [MEMBER]: 'admin' })
  h.turn(h.a, byPerson(member)); assert.equal(await archive(), 'tenant-admin-required', 'a promotion does not raise what was recorded')
  off({ [ADMIN]: 'admin' }); h.turn(h.a, byPerson(member))
  assert.deepEqual(await outcomes(h, h.a, h.b), all('person-not-a-member'))
})

test('after a restart the member list decides, and without one nobody acts until their next request', async (t) => {
  const first = await ready(t)
  await first.stop()
  const h = await ready(t, { home: first.root, known: false })
  const archiveOf = async (principal) => { h.turn(h.a, byPerson(principal)); return outcomes(h, h.a, h.b) }
  assert.deepEqual(await archiveOf(admin), NOBODY, 'no file')
  h.request(ADMIN, 'admin'); assert.deepEqual(await archiveOf(admin), all('ok'), 'their next request makes the role known')
  assert.deepEqual(await archiveOf(member), NOBODY)
  for (const value of ['{', { unresolved: true }, { personSince: { [MEMBER]: Date.now() } }]) {
    h.policy(value); assert.deepEqual(await archiveOf(member), NOBODY, JSON.stringify(value))
  }
  h.policy({ memberArchive: false, members: { [MEMBER]: 'member' } })
  assert.deepEqual(await archiveOf(member), { ...all('ok'), archive: 'tenant-admin-required' })
})

test('after a restart: an admin on the list, an admin recorded as a member, and somebody removed meanwhile', async (t) => {
  const h = await ready(t, { known: false, files: { 'agent-policy.json': { version: 1, memberArchive: false, members: { [ADMIN]: 'admin' }, personSince: { [MEMBER]: 1 } } } })
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  h.turn(h.a, byPerson(tenant(ADMIN, 'tenant-member')))
  assert.deepEqual(await outcomes(h, h.a, h.b), { ...all('ok'), archive: 'tenant-admin-required' })
  h.turn(h.a, byPerson(member)); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  h.turn(h.a, byPerson(tenant(ADMIN))); assert.deepEqual(await outcomes(h, h.a, h.b), all('person-without-role'))
})

test('absent, stopped and foreign people', async (t) => {
  const old = Date.now() - 9 * DAY
  const h = await ready(t, { known: false, files: { 'last-seen.json': { v: 1, ws: '3', since: old, seen: { [MEMBER]: old } }, 'agent-policy.json': { version: 1, ...LISTED } } })
  h.turn(h.a, byPerson(member)); h.turn(h.a, { kind: 'schedule' })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('person-absent'))
  h.policy({ ...LISTED, absentDays: 10 }); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'the setting counts at once')
  h.policy({ ...LISTED, personSince: { [MEMBER]: Date.now() - DAY } }); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'added yesterday')
  h.policy({ ...LISTED, identities: { webhook: { github: MEMBER } } })
  h.turn(h.b, webhook('github')); assert.deepEqual(await outcomes(h, h.b, h.a), all('person-absent'), 'their webhooks as well')
  // No request for nine days, but they write over the connection they still have open.
  h.a.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [createUserMessage({ content: [{ type: 'text', text: 'x' }], source: byPerson(member) })] })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'writing makes them present')
  h.policy({ ...LISTED, stoppedPeople: [MEMBER] }); assert.deepEqual(await outcomes(h, h.a, h.b), all('person-stopped'))
  h.policy(LISTED); h.turn(h.a, byPerson({ ...member, tenantId: '4' })); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
})

test('load order: nobody is taken for the owner before the type of Host is known', async (t) => {
  const h = await ready(t, { tenancy: false, settle: false })
  h.turn(h.a, { kind: 'user' })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('host-starting'))
  await h.settle(); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'), 'a single-owner Host works once loading has settled')
})
test('load order: a tenancy Host at every step, also when a plugin fails or goes away', async (t) => {
  const h = await ready(t, { tenancy: false, settle: false, entries: [] })
  h.turn(h.a, { kind: 'user' })
  assert.deepEqual(await outcomes(h, h.a, h.b), all('host-starting'))
  const tenancy = h.mount.tenancy(); await tenancy
  assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, 'one sign is enough')
  await tenancy.dispose()
  await h.settle(); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY, 'and it does not switch back')
})
for (const name of ['@deepseek-ai/dsh-workain-identity', '@deepseek-ai/dsh-experimental-tenancy']) {
  test(`load order: ${name} is listed but failed to load`, async (t) => {
    const h = await ready(t, { tenancy: false, entries: [name] })
    h.turn(h.a, { kind: 'user' })
    assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  })
}

test('rights that end between the check and the effect: nothing happens', async (t) => {
  const h = await ready(t)
  const stop = () => { h.policy({ ...LISTED, stoppedPeople: [MEMBER] }) }
  const step = async (run) => { h.policy(LISTED); h.turn(h.a, byPerson(member)); return await run() }
  // While the recipient is looked up, before anything is reserved.
  const { sessionController, workspaceRegistry } = h.ctx, { resolveAgent } = sessionController
  sessionController.resolveAgent = async (id) => { stop(); return await resolveAgent(id) }
  assert.deepEqual(await step(() => h.call(h.a, 'send', { sessionId: 'b', message: 'x' })), { refused: 'person-stopped' })
  sessionController.resolveAgent = resolveAgent
  assert.equal([...h.table('receipts').entries()].length, 0)
  // While the reservation is written.
  for (const [table, name, args] of [['receipts', 'send', { sessionId: 'b', message: 'x' }], ['operations', 'create', {}], ['operations', 'archive', { sessionId: 'b' }]]) {
    const rows = h.table(table), { put } = rows
    rows.put = async (key, row) => { await put.call(rows, key, row); if (row.status === 'reserved') stop() }
    assert.equal((await step(() => h.call(h.a, name, args))).status, 'rejected', name)
    delete rows.put
  }
  // While the archive waits for the native activity check.
  const { archiveSession } = workspaceRegistry
  workspaceRegistry.archiveSession = async (id) => { stop(); await archiveSession(id) }
  assert.equal((await step(() => h.call(h.a, 'archive', { sessionId: 'b' }))).status, 'unknown')
  assert.deepEqual([h.b.inbox.nextTurn, h.calls, h.archived], [[], { create: [], archive: [] }, []])
})

test('more messages in one turn than are kept: refused, also when a person wrote', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(member))
  const relay = () => ({ kind: 'agent-message', form: 'relay', senderSessionId: 'a' })
  h.turn(h.b, byPerson(member), ...Array.from({ length: 65 }, relay))
  assert.deepEqual(await outcomes(h, h.b, h.a), all('active-turn-unavailable-or-over-limit'))
  h.turn(h.b, byPerson(member), relay())
  assert.deepEqual(await outcomes(h, h.b, h.a), all('ok'))
})

test('a `via` message of a Telegram sender names them, and later schedules still act for the owner', async (t) => {
  const queued = id => ({ ...telegram(id), via: 'agent' })
  const h = await ready(t)
  h.turn(h.a, byPerson(member))
  h.turn(h.a, queued('66')); assert.deepEqual(await outcomes(h, h.a, h.b), NOBODY)
  h.turn(h.a, TIMER); assert.deepEqual(await outcomes(h, h.a, h.b), all('ok'))
  const single = await ready(t, { tenancy: false, config: { ownerTelegramIds: ['55'] } })
  for (const [id, expected] of [['55', READ_ONLY], ['66', NOBODY]]) {
    single.turn(single.a, { kind: 'user' })
    single.turn(single.a, queued(id)); assert.deepEqual(await outcomes(single, single.a, single.b), expected, id)
    single.turn(single.a, { kind: 'schedule' }); assert.deepEqual(await outcomes(single, single.a, single.b), all('ok'))
  }
})

test('two people with different rights: the refusal of either one counts', async (t) => {
  const h = await ready(t)
  h.policy({ ...LISTED, memberArchive: false })
  h.turn(h.a, byPerson(admin)); assert.equal((await outcomes(h, h.a, h.b)).archive, 'ok')
  for (const people of [[admin, member], [member, admin]]) {
    h.turn(h.a, ...people.map(byPerson))
    assert.deepEqual(await outcomes(h, h.a, h.b), { ...all('ok'), archive: 'tenant-admin-required' })
  }
})

test('an identity plugin that cannot say who is absent is named as the reason', async () => {
  const { vet } = await import('../acting.js')
  const identity = { organizationId: '3', currentRole: () => 'tenant-member' }
  assert.throws(() => vet({ tenantId: '3', subjectId: MEMBER, roles: ['tenant-member'] }, { policy: { stoppedPeople: [], absentDays: 7 }, identity, now: 0 }), { code: 'identity-plugin-too-old' })
})

test('an agent in a loop does not fill the log', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member)); h.policy({ ...LISTED, stoppedPeople: [MEMBER] })
  for (let i = 0; i < 20; i++) await h.call(h.a, 'send', { sessionId: 'b', message: 'x' })
  await h.call(h.a, 'create')
  const refused = () => h.logs.filter(line => line.includes('refused:'))
  assert.deepEqual(refused().map(line => line.split(': ').slice(1).join(': ')), ['send by session a for person 8 refused: person-stopped', 'create by session a for person 8 refused: person-stopped'])
  h.policy(LISTED); h.turn(h.a, { kind: 'schedule' })
  for (let i = 0; i < 20; i++) await h.call(h.a, 'list')
  assert.equal(h.logs.filter(line => line.includes('list by session a')).length, 1)
})

test('a repeated refusal is written again after ten minutes, with the number left out', async () => {
  const { createAccess } = await import('../access.js')
  const lines = [], agent = id => ({ id, session: {} })
  let time = 1e12
  const access = createAccess({ logger: { warn: line => { lines.push(line) } } }, { hostType: () => undefined, now: () => time })
  const refuse = id => assert.throws(() => access.identify(agent(id), 'send'), { code: 'host-starting' })
  for (let i = 0; i < 5; i++) refuse('a')
  refuse('b'); time += 9 * 60000; refuse('a')
  assert.equal(lines.length, 2)
  time += 60000; refuse('a')
  assert.match(lines[2], /send by session a refused: host-starting \(and 5 times before\)$/)
  // The memory is bounded: old entries go, nothing fails.
  for (let i = 0; i < 1100; i++) refuse(`s-${i}`)
  assert.equal(lines.length, 1103)
})

test('no log line holds a name or message text', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(admin)); await outcomes(h, h.a, h.b)
  h.turn(h.a, { kind: 'schedule' }); await outcomes(h, h.a, h.b)
  h.turn(h.a, telegram('66')); await outcomes(h, h.a, h.b)
  assert.ok(h.logs.some(line => line.includes('refused: no-identity')))
  assert.ok(!h.logs.some(line => /not-for-logs|hello/.test(line)))
})

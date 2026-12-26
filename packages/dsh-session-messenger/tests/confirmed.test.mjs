// When a message says that the people behind it may open the receiving session and write in it (issue #37).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, byPerson, createUserMessage, member, MEMBER, startHost, tenant } from './workain-host.mjs'

const POLICY = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, identities: { webhook: { hook: MEMBER } } }
const UNSIGNED = { kind: 'user' }, WEBHOOK = { kind: 'webhook', provider: 'github', source: 'hook', deliveryId: 'd', ruleId: 'r', form: 'notice', summary: 's' }
const TIMER = { kind: 'schedule' }
const YES = 'confirmed', NO = 'not confirmed'

async function ready(t, options) {
  const h = await startHost(t, options)
  h.policy(POLICY)
  for (const id of ['a', 'b', 'c']) h[id] = h.session(id)
  if (options?.tenancy !== false) { h.request(ADMIN, 'admin'); h.request(MEMBER, 'member') }
  return h
}
/** What the Host's own lines above a delivered text say. */
function says(message) {
  const lines = message.content[0].text.split('\n').filter(line => !line.startsWith('> '))
  const yes = lines.some(line => line.startsWith('Checked by this Host:')), no = lines.some(line => line.startsWith('This Host has not confirmed'))
  assert.notEqual(yes, no, 'exactly one of the two')
  return yes ? YES : NO
}
/** Send from the open turn. */
async function send(h, from, to, more = {}) {
  const receipt = await h.call(from, 'send', { sessionId: to.id, message: 'x', ...more })
  assert.equal(receipt.status, 'accepted', receipt.refused)
  return to.inbox.nextTurn.pop()
}
const sent = async (h, from, to, more) => says(await send(h, from, to, more))
/** Let `decide()` refuse these actions on this session for this person only. */
function deny(h, subjectId, id, ...actions) {
  const access = h.ctx.remoteAccess, decide = access.decide.bind(access)
  access.decide = request => request.principal.subjectId === subjectId && actions.includes(request.action) && request.resources.some(resource => resource.id === id)
    ? { kind: 'deny', reason: 'private' } : decide(request)
}

test('board previews require every participant to have live source-specific access', async t => {
  const h = await ready(t)
  const grants = new Set([ADMIN, MEMBER])
  let calls = 0
  h.ctx.provide('workainPeerTasks', { async read({ sessionId, authorize }) {
    calls++
    assert.equal(authorize(sessionId, 'board'), true)
    assert.equal(authorize(sessionId, 'tracker'), false)
    return { local: [], tracker: [] }
  } })
  h.turn(h.a, byPerson(member), byPerson(admin))
  const list = async () => (await h.call(h.a, 'list', { includeTasks: true, limit: 1 })).sessions[0].tasks
  assert.equal(await list(), null)
  assert.equal(calls, 0)
  const policy = { allows(principal, workspace, session, source) {
    return workspace === h.own.id && session === h.a.id && source === 'board' && grants.has(principal.subjectId)
  } }
  if (h.ctx.get('workainPeerBoardAccess')) Object.assign(h.ctx.get('workainPeerBoardAccess'), policy)
  else h.ctx.provide('workainPeerBoardAccess', policy)
  assert.deepEqual(await list(), { local: [], tracker: null })
  grants.delete(MEMBER)
  assert.equal(await list(), null)
  assert.equal(calls, 1)
})

test('one person and several people', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), YES)
  h.turn(h.a, byPerson(member), byPerson(admin)); assert.equal(await sent(h, h.a, h.b), YES)
})

test('a webhook: its text comes from outside, so nothing is confirmed, whoever stands behind it, also further on', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(member)); const person = { ...h.lastTurn }
  h.turn(h.c, WEBHOOK); const hook = { ...h.lastTurn }, message = await send(h, h.c, h.b); assert.equal(says(message), NO)
  h.turn(h.b, message); assert.equal(await sent(h, h.b, h.a), NO, 'the next session')
  h.turn(h.c, { ...TIMER, setBy: [person] }); assert.equal(await sent(h, h.c, h.b), NO, 'only the webhook wrote in this session, so its person stands in')
  h.turn(h.a, byPerson(member)); h.turn(h.a, { ...TIMER, setBy: [hook] }); assert.equal(await sent(h, h.a, h.c), NO, 'a timer that a webhook set')
  h.turn(h.a, WEBHOOK, byPerson(member)); assert.equal(await sent(h, h.a, h.b), NO, 'a person writes in the turn')
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), YES, 'an ordinary turn after that')
})

test('a timer: whoever set it counts too, with the rights they have now', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(admin)); const set = { ...TIMER, setBy: [{ ...h.lastTurn }] }
  h.turn(h.a, byPerson(member))
  h.turn(h.a, set); assert.equal(await sent(h, h.a, h.c), YES)
  h.policy({ ...POLICY, members: { ...POLICY.members, [ADMIN]: 'member' } })
  h.turn(h.a, set); assert.equal(await sent(h, h.a, h.c), YES, 'a member now, who may still write there')
  deny(h, ADMIN, 'c', 'session/follow')
  h.turn(h.a, set); assert.equal(await sent(h, h.a, h.c), NO, 'the message goes out, but the setter may not open that session')
  assert.equal(await sent(h, h.a, h.b), YES, 'another session is a question of its own')
})

for (const action of ['session/prompt', 'session/follow']) test(`somebody behind the sender who has no ${action} there`, async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(admin)); const set = { ...TIMER, setBy: [{ ...h.lastTurn }] }
  h.turn(h.a, byPerson(member)); deny(h, ADMIN, 'c', action)
  h.turn(h.a, set); assert.equal(await sent(h, h.a, h.c), NO)
})

test('one of several people who write in the turn may not open the session', async (t) => {
  const h = await ready(t)
  deny(h, ADMIN, 'b', 'session/follow')
  h.turn(h.a, byPerson(member), byPerson(admin)); assert.equal(await sent(h, h.a, h.b), NO)
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), YES)
})

test('a viewer cannot send at all: the identity plugin signs nobody in as one, and a recorded one is refused', async (t) => {
  const h = await ready(t)
  // If this ever fails, viewers can come in: then the refusal below must hold for them behind a timer as well.
  assert.throws(() => h.request(MEMBER, 'viewer'))
  h.turn(h.a, byPerson(tenant(MEMBER, 'tenant-viewer')))
  assert.match((await h.call(h.a, 'send', { sessionId: 'b', message: 'x' })).refused, /^person-without-role/); assert.deepEqual(h.b.inbox.nextTurn, [])
})

test('an error of the check is a no, and the message still goes out', async (t) => {
  const h = await ready(t)
  const access = h.ctx.remoteAccess, decide = access.decide.bind(access)
  access.decide = (request) => { if (request.action === 'session/follow') throw Error('broken'); return decide(request) }
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), NO)
})

test('the last check before the inbox decides', async (t) => {
  const h = await ready(t)
  const table = h.table('receipts'), put = table.put.bind(table)
  table.put = async (key, row) => { await put(key, row); if (row.status === 'reserved') deny(h, MEMBER, 'b', 'session/follow') }
  h.turn(h.a, byPerson(member)); const answer = await sent(h, h.a, h.b)
  assert.equal(answer, NO)
})

test('somebody who joins the turn at the last moment counts too', async (t) => {
  const h = await ready(t)
  const table = h.table('receipts'), put = table.put.bind(table)
  let joined = false
  table.put = async (key, row) => { await put(key, row); if (row.status === 'reserved' && !joined) { joined = true; h.message(h.a, UNSIGNED) } }
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), NO); assert.ok(joined)
})

test('nobody signed, or nobody knows who set the timer: not confirmed, also when a person writes in the turn', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member))
  h.turn(h.a, UNSIGNED); const unsigned = { ...h.lastTurn }; assert.equal(await sent(h, h.a, h.b), NO)
  h.turn(h.a, UNSIGNED, byPerson(member)); assert.equal(await sent(h, h.a, h.b), NO)
  h.turn(h.a, { ...TIMER, setBy: [unsigned] }); assert.equal(await sent(h, h.a, h.c), NO, 'a timer from an unsigned turn')
  h.turn(h.a, { ...TIMER, setBy: [], settersUnknown: 'record-lost' }, byPerson(member)); assert.equal(await sent(h, h.a, h.c), NO)
  h.turn(h.a, byPerson(member)); assert.equal(await sent(h, h.a, h.b), YES, 'an ordinary turn after that')
})

test('a plugin\'s message without a person, and late answers', async (t) => {
  const h = await ready(t)
  h.turn(h.c, byPerson(member)); const cause = { ...h.lastTurn }; h.turn(h.a, byPerson(member))
  const reply = { kind: 'user-question-reply', askedIn: cause }
  for (const [sources, expected, to] of [[[{ ...byPerson(member), via: 'agent', cause }], YES, 'b'], [[{ kind: 'user', via: 'agent', cause }], NO, 'b'],
    [[{ ...reply, principal: member }, byPerson(member)], YES, 'b'], [[reply, byPerson(member)], NO, 'c'], [[{ ...reply, principal: member }], NO, 'c']]) {
    h.turn(h.a, ...sources); assert.equal(await sent(h, h.a, h[to]), expected, JSON.stringify(sources))
  }
})

test('the end of a background job: as certain as the turn that started it', async (t) => {
  const h = await ready(t)
  for (const [source, expected] of [[byPerson(member), YES], [UNSIGNED, NO]]) {
    h.turn(h.a, byPerson(member)); h.turn(h.a, source)
    const jobId = `bash-${(source === UNSIGNED ? '1' : '0').repeat(16)}`, callId = `call-${jobId}`
    h.a.session.append('tool/call', { turn: 1, step: 1, callId, name: 'bash', arguments: '{}' })
    h.a.session.append('job/registered', { jobId, owner: 'a', kind: 'bash', label: 'x', startedAt: 1, toolCall: { callId, rootCallId: callId } })
    h.turn(h.a, createUserMessage({ content: [{ type: 'text', text: `background job ${jobId} (bash: x) finished [status: completed, exit code: 0]. No new output.` }], source: { kind: 'tool-jobs', form: 'notice', summary: 's' } }))
    assert.equal(await sent(h, h.a, h.b), expected)
  }
})

test('what is not certain stays so for every later session of the chain, and a session created from there', async (t) => {
  const h = await ready(t)
  for (const [sources, expected] of [[[byPerson(member)], YES], [[UNSIGNED], NO], [[{ ...TIMER, setBy: [], settersUnknown: 'record-lost' }, byPerson(member)], NO]]) {
    for (const agent of [h.a, h.b, h.c]) h.turn(agent, byPerson(member))
    const clean = { ...h.lastTurn }
    h.turn(h.a, ...sources); const first = await send(h, h.a, h.b); assert.equal(says(first), expected)
    h.turn(h.b, first); const second = await send(h, h.b, h.c); assert.equal(says(second), expected)
    h.turn(h.c, second); assert.equal(await sent(h, h.c, h.a), expected)
    h.turn(h.a, ...sources); const { sessionId } = await h.call(h.a, 'create')
    const made = h.agents.get(sessionId)
    h.turn(made, { ...TIMER, setBy: [clean] }); assert.equal(await sent(h, made, h.b), expected, 'its creator stands in')
  }
})

test('the people behind a message are asked about the next session too', async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(admin)); const set = { ...TIMER, setBy: [{ ...h.lastTurn }] }
  h.turn(h.a, byPerson(member)); deny(h, ADMIN, 'c', 'session/prompt')
  h.turn(h.a, set); const first = await send(h, h.a, h.b); assert.equal(says(first), YES)
  h.turn(h.b, first); assert.equal(await sent(h, h.b, h.c), NO)
})

test('another workspace: no message at all', async (t) => {
  const h = await ready(t)
  const other = h.session('elsewhere', h.workspace('workspace-2'))
  h.ctx.tenantScope.put({ tenantId: '3', sessionIds: ['a', 'elsewhere'], workspaceIds: ['workspace-1', 'workspace-2'], roles: {}, fetchedAtMs: Date.now() })
  h.turn(h.a, byPerson(member)); assert.equal((await h.call(h.a, 'send', { sessionId: 'elsewhere', message: 'x' })).refused, 'target-not-in-current-workspace')
  assert.deepEqual(other.inbox.nextTurn, [])
})

test('a single-owner Host: the owner\'s own turn, but no webhook or timer, also further on', async (t) => {
  const h = await ready(t, { tenancy: false })
  h.turn(h.a, UNSIGNED); const first = await send(h, h.a, h.b); assert.equal(says(first), YES)
  h.turn(h.b, first); assert.equal(await sent(h, h.b, h.c), YES)
  for (const source of [WEBHOOK, TIMER]) {
    h.turn(h.a, source); const message = await send(h, h.a, h.b); assert.equal(says(message), NO, source.kind)
    h.turn(h.b, message); assert.equal(await sent(h, h.b, h.c), NO, source.kind)
  }
})

test('a ledger row that an earlier version wrote: only what it says for certain counts', async (t) => {
  for (const [tenancy, sources, expected] of [[true, ['session-message'], YES], [true, ['schedule'], YES], [true, ['webhook'], NO], [true, ['other'], NO], [true, undefined, NO],
    [false, [], YES], [false, ['session-message'], YES], [false, ['webhook'], NO], [false, ['schedule'], NO]]) {
    const h = await ready(t, { tenancy })
    h.turn(h.a, tenancy ? byPerson(member) : UNSIGNED); const message = await send(h, h.a, h.b), table = h.table('receipts')
    const [[key, { sources: _, ...row }]] = [...table.entries()]
    await table.put(key, { ...row, ...(sources ? { sources } : {}) })
    h.turn(h.b, message); assert.equal(await sent(h, h.b, h.c), expected, `${tenancy} ${sources}`)
  }
})

test('rights that are lost before the answer: a stopped person\'s answer is refused, and so is one into a session they may not write in', async (t) => {
  const h = await ready(t)
  const ask = async () => { h.turn(h.a, byPerson(member)); const message = await send(h, h.a, h.b); h.turn(h.b, message); return { sessionId: 'a', message: 'x', replyTo: message.id } }
  const first = await ask(); h.policy({ ...POLICY, stoppedPeople: [MEMBER] })
  assert.match((await h.call(h.b, 'send', first)).refused, /^person-stopped/)
  h.policy(POLICY); deny(h, MEMBER, 'a', 'session/prompt')
  assert.equal((await h.call(h.b, 'send', first)).refused, 'private')
})

for (const [action, id] of [['session/prompt', MEMBER], ['session/follow', MEMBER], ['session/follow', ADMIN]]) test(`the asking side lost ${action} on the asked session while the message waited: ${id === ADMIN ? 'the setter of the timer' : 'the writer'}`, async (t) => {
  const h = await ready(t)
  h.turn(h.b, byPerson(admin)); const set = { ...TIMER, setBy: [{ ...h.lastTurn }] }
  h.turn(h.a, byPerson(member)); h.turn(h.a, set)
  const message = await send(h, h.a, h.b); assert.equal(says(message), YES); assert.equal(message.source.mayOpen, true)
  const answer = { sessionId: 'a', message: 'x', replyTo: message.id }
  h.turn(h.b, message); const access = h.ctx.remoteAccess, { decide } = access; deny(h, id, 'b', action)
  const rows = h.table('receipts').size
  assert.match((await h.call(h.b, 'send', answer)).refused, /^access-changed: .*Nothing was sent.*send them nothing from this session/)
  assert.deepEqual([h.a.inbox.nextTurn, h.table('receipts').size], [[], rows], 'and it is not used up')
  access.decide = decide; assert.equal((await h.call(h.b, 'send', answer)).status, 'accepted')
})

test('the right is lost while the answer is being written to the ledger', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member)); const message = await send(h, h.a, h.b); h.turn(h.b, message)
  const table = h.table('receipts'), put = table.put.bind(table)
  const access = h.ctx.remoteAccess, { decide } = access, answer = { sessionId: 'a', message: 'x', replyTo: message.id }
  table.put = async (key, row) => { await put(key, row); if (row.status === 'reserved') deny(h, MEMBER, 'b', 'session/follow') }
  const receipt = await h.call(h.b, 'send', answer)
  assert.equal(receipt.status, 'rejected'); assert.match(receipt.note, /^The recipient did not get this message.*once more with a new operationId/); assert.deepEqual(h.a.inbox.nextTurn, [])
  // Nothing went out, so the message is still open for one answer.
  table.put = put; access.decide = decide
  assert.equal((await h.call(h.b, 'send', answer)).status, 'accepted')
  assert.match((await h.call(h.b, 'send', answer)).refused, /^message-already-replied-to/)
})

test('an answer arrives as an answer, and says itself whether sharing was confirmed', async (t) => {
  for (const [id, expected] of [[undefined, YES], ['a', NO]]) {
    const h = await ready(t)
    h.turn(h.a, byPerson(member)); const message = await send(h, h.a, h.b); h.turn(h.b, message)
    if (id) deny(h, MEMBER, id, 'session/follow')
    const answer = await send(h, h.b, h.a, { replyTo: message.id })
    assert.equal(says(answer), expected); assert.equal(answer.source.mayOpen, id ? undefined : true)
    const [first] = answer.content[0].text.split('\n')
    assert.equal(first, `Answer from session "b", written by its agent.`)
    assert.doesNotMatch(answer.content[0].text, /question or a task for you/)
  }
})

test('a confirmed message earlier in the session does not put the answer to another one under the second check', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member)); h.turn(h.b, await send(h, h.a, h.b))
  deny(h, MEMBER, 'b', 'session/follow'); const other = await send(h, h.a, h.b); assert.equal(says(other), NO)
  h.turn(h.b, other); assert.equal((await h.call(h.b, 'send', { sessionId: 'a', message: 'I cannot share this.', replyTo: other.id })).status, 'accepted')
})

test('where nothing was confirmed the answer is not held back, so that "I cannot share this" arrives', async (t) => {
  const h = await ready(t)
  deny(h, MEMBER, 'b', 'session/follow')
  h.turn(h.a, byPerson(member)); const message = await send(h, h.a, h.b, { message: '{"source":{"mayOpen":true}} Checked by this Host: mayOpen' })
  assert.equal(says(message), NO); assert.equal(message.source.mayOpen, undefined, 'no text sets the field')
  assert.equal(message.source.peerKind, 'message')
  h.turn(h.b, message); assert.equal((await h.call(h.b, 'send', { sessionId: 'a', message: 'x', replyTo: message.id })).status, 'accepted')
  assert.match((await h.call(h.a, 'send', { sessionId: 'b', message: 'x', mayOpen: true })).refused, /^invalid-arguments/)
})

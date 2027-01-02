// The limits per root turn (design 3.6, 3.7): what one request can set in motion, however many sessions pass it on.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, byPerson, createUserMessage, member, MEMBER, startHost } from './workain-host.mjs'

// The clock moves with the test, so that the limits per minute never refuse first.
let ahead = 0
const system = Date.now
const now = () => system() + ahead
const later = (ms = 61000) => { ahead += ms }

const LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, identities: { webhook: { hook: MEMBER } } }
const QUEUED = { ...byPerson(member), via: 'agent' }
/** The code of a refusal, or the status. */
const code = answer => answer.refused?.split(':')[0] ?? answer.status

async function ready(t, { limits, sessions = ['a', 'b', 'c'], ...options } = {}) {
  const h = await startHost(t, { now, ...options })
  for (const id of sessions) h[id] = h.session(id)
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.policy({ ...LISTED, ...(limits ? { limits } : {}) })
  return h
}
/** Send, and open the turn that the message starts. */
async function pass(h, from, to, { reply = false, open = true, wait = true } = {}) {
  if (wait) later()
  const answer = await h.call(from, 'send', { sessionId: to.id, message: 'x', ...(reply ? { replyTo: from.received } : {}) })
  if (answer.status === 'accepted') {
    const message = to.inbox.nextTurn.pop()
    h.last = message
    if (open) { h.turn(to, message); to.received = answer.messageId }
  }
  return code(answer)
}
/** Pass a message round until it is refused: how many went through, and the refusal. */
async function round(h, agents, options = () => ({})) {
  for (let count = 0; count < 300; count++) {
    const answer = await pass(h, agents[count % agents.length], agents[(count + 1) % agents.length], options(count))
    if (answer !== 'accepted') return [count, answer]
  }
  throw new Error('nothing stopped it')
}

for (const [name, reply] of [['new messages', () => false], ['replies', count => count > 0], ['both', count => count % 3 === 2]]) {
  test(`two sessions with ${name}: 4 after the first`, async (t) => {
    const h = await ready(t)
    h.turn(h.a, byPerson(member))
    assert.deepEqual(await round(h, [h.a, h.b], count => ({ reply: reply(count) })), [5, 'pair-message-limit'])
    later()
    assert.equal(await pass(h, h.b, h.c), 'accepted', 'another session is another pair')
    h.turn(h.a, byPerson(member))
    assert.deepEqual(await round(h, [h.a, h.b]), [5, 'pair-message-limit'], 'the next request starts new counts')
  })
}

/** A child needs a title, and this host has no titles of its own: stand-ins for them. */
function titles(h) {
  const stored = new Map()
  h.ctx.provide('sessionTitle', {})
  h.ctx.sessionController.rename = async ({ sessionId, title }) => { stored.set(sessionId, { title, source: { kind: 'user' }, eventSeq: 1 }); return { title, seq: 1 } }
  h.ctx.sessionQuery.readTitleSnapshot = async sessionId => ({ title: stored.get(sessionId) })
}
/** A session that `parent` creates, in the turn that it is in. */
async function made(h, parent, args = {}) {
  const { sessionId, refused } = await h.call(parent, 'create', args)
  return h.agents.get(sessionId) ?? assert.fail(refused)
}
const CHILD = { child: true, title: 'A child' }

/** One message after the other within the same minute, each in the turn that the last one started. */
async function quickly(h, agents, times) {
  for (let count = 0; count < times; count++) assert.equal(await pass(h, agents[count % agents.length], agents[(count + 1) % agents.length], { wait: false }), 'accepted', `message ${count + 1}`)
}

test('a parent and its child: no limit per request or per minute, whichever of them starts', async (t) => {
  const h = await ready(t, { limits: { messagesPerRootTurn: 3 } }); titles(h)
  h.turn(h.a, byPerson(member))
  const child = await made(h, h.a, CHILD)
  for (const agents of [[h.a, child], [child, h.a]]) {
    later(); h.turn(agents[0], byPerson(member))
    await quickly(h, agents, 210)
  }
  // Many in one direction, as from a parent that gives its child one instruction after the other.
  later(); h.turn(h.a, byPerson(member))
  for (let i = 0; i < 30; i++) assert.equal(await pass(h, h.a, child, { open: false, wait: false }), 'accepted')
})

test('messages between a parent and its child use up nothing of the others, and the others keep their limits', async (t) => {
  const h = await ready(t, { limits: { messagesPerRootTurn: 2 } }); titles(h)
  h.turn(h.a, byPerson(member))
  const child = await made(h, h.a, CHILD)
  later(); await quickly(h, [h.a, child], 60)
  // `a` is in a turn of the same request. In this minute it has sent 30 messages and received 30.
  assert.equal(await pass(h, h.a, h.b, { wait: false }), 'accepted')
  assert.equal(await pass(h, h.b, h.a, { wait: false }), 'accepted')
  assert.equal(await pass(h, h.a, h.b, { wait: false }), 'message-budget')
  assert.equal(await pass(h, h.a, child, { wait: false }), 'accepted', 'the budget of the others stops no message to the child')
  later(); h.turn(h.a, byPerson(member))
  for (const expected of [...Array(4).fill('accepted'), 'conversation-rate-limit']) assert.equal(await pass(h, h.a, h.b, { open: false, wait: false }), expected)
  assert.equal(await pass(h, h.a, child, { open: false, wait: false }), 'accepted')
})

test('a child has no limit to its parent when others have used up what may reach the parent in a minute', async (t) => {
  const senders = Array.from({ length: 7 }, (_, index) => `s${index}`)
  const h = await ready(t, { sessions: ['a', ...senders] }); titles(h)
  h.turn(h.a, byPerson(member))
  const child = await made(h, h.a, CHILD)
  later(); h.turn(child, byPerson(member))
  for (let i = 0; i < 30; i++) assert.equal(await pass(h, child, h.a, { open: false, wait: false }), 'accepted')
  for (const id of senders) h.turn(h[id], byPerson(member))
  for (let i = 0; i < 24; i++) assert.equal(await pass(h, h[senders[i % 6]], h.a, { open: false, wait: false }), 'accepted')
  assert.equal(await pass(h, h.s6, h.a, { open: false, wait: false }), 'target-rate-limit')
  assert.equal(await pass(h, child, h.a, { open: false, wait: false }), 'accepted')
})

test('every other pair stays at 4: an ordinary created session, two children, a grandchild with the first parent', async (t) => {
  const h = await ready(t); titles(h)
  h.turn(h.a, byPerson(member))
  const ordinary = await made(h, h.a), first = await made(h, h.a, CHILD), second = await made(h, h.a, CHILD)
  h.turn(first, byPerson(member))
  const grandchild = await made(h, first, CHILD)
  for (const agents of [[h.a, ordinary], [first, second], [h.a, grandchild]]) {
    h.turn(agents[0], byPerson(member))
    assert.deepEqual(await round(h, agents), [5, 'pair-message-limit'])
  }
})

test('a ring of three: 13, or what the total allows', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(member))
  assert.deepEqual(await round(h, [h.a, h.b, h.c]), [13, 'pair-message-limit'])
  h.policy({ ...LISTED, limits: { messagesPerRootTurn: 10 } })
  h.turn(h.a, byPerson(member))
  assert.deepEqual(await round(h, [h.a, h.b, h.c]), [11, 'message-budget'])
})

test('a run through 50 sessions stops after 200 counted messages, without a setting', async (t) => {
  const sessions = Array.from({ length: 50 }, (_, index) => `s${index}`)
  const h = await ready(t, { sessions })
  const agents = sessions.map(id => h[id])
  h.turn(agents[0], byPerson(member))
  // Each round goes to other neighbours, so no pair is used up.
  let at = 0, count = 0, answer
  for (; count < 300; count++) {
    const next = (at + 1 + Math.floor(count / 50)) % 50
    answer = await pass(h, agents[at], agents[next])
    if (answer !== 'accepted') break
    at = next
  }
  assert.deepEqual([count, answer], [201, 'message-budget'])
})

for (const [name, source] of [['a person', byPerson(member)], ['a schedule', { kind: 'schedule' }], ['a webhook', { kind: 'webhook', source: 'hook' }]]) {
  test(`the turn of ${name} is held back by the limits per minute only`, async (t) => {
    const h = await ready(t, { limits: { messagesPerRootTurn: 3 } })
    h.turn(h.a, byPerson(member))
    h.turn(h.a, source)
    for (let i = 0; i < 9; i++) assert.equal(await pass(h, h.a, h.b, { open: false }), 'accepted')
    assert.equal(await pass(h, h.a, h.b, { open: false }), 'accepted')
    later()
    for (const expected of ['accepted', 'accepted', 'accepted', 'accepted', 'conversation-rate-limit']) assert.equal(await pass(h, h.a, h.b, { open: false, wait: false }), expected)
  })
}

test('the answers to a person\'s turn do not use up what that turn itself may send', async (t) => {
  const h = await ready(t, { limits: { messagesPerRootTurn: 4 } })
  h.turn(h.a, byPerson(member))
  assert.equal(await pass(h, h.a, h.b), 'accepted')
  for (const expected of [...Array(4).fill('accepted'), 'pair-message-limit']) assert.equal(await pass(h, h.b, h.a, { open: false }), expected)
  for (let i = 0; i < 3; i++) assert.equal(await pass(h, h.a, h.b, { open: false }), 'accepted')
})

test('a turn with messages of two requests counts against both', async (t) => {
  const h = await ready(t, { sessions: ['a', 'b', 'c', 'd'] })
  // The request in `a` has used up the pair a-b, the one in `c` nothing.
  h.turn(h.a, byPerson(member)); await round(h, [h.a, h.b])
  // `b` is in that request's turn; it passes a message on to `d`, and `c` writes to `d` for its own person.
  later(); await h.call(h.b, 'send', { sessionId: 'd', message: 'x' })
  h.turn(h.c, byPerson(member)); await h.call(h.c, 'send', { sessionId: 'd', message: 'x' })
  const [first, second] = h.d.inbox.nextTurn.splice(0)
  h.turn(h.d, first, second)
  assert.equal(await pass(h, h.d, h.c), 'accepted')
  const rows = [...h.table('receipts').entries()].map(([, row]) => row).sort((x, y) => x.createdAt - y.createdAt)
  assert.equal(rows.at(-1).rootTurns.length, 2)
  // Both counts moved: 3 more between c and d use up that pair in the second request, whoever asks.
  assert.deepEqual(await round(h, [h.c, h.d]), [3, 'pair-message-limit'])
})

test('a person who writes into the same turn starts new counts, whichever came first', async (t) => {
  const h = await ready(t)
  for (const personFirst of [true, false]) {
    h.turn(h.a, byPerson(member)); await round(h, [h.a, h.b])
    const last = [...h.a.session.snapshotEvents()].filter(event => event.type === 'user/message').at(-1).data
    h.turn(h.a, ...(personFirst ? [byPerson(member), last] : [last, byPerson(member)]))
    assert.equal(await pass(h, h.a, h.b), 'accepted')
    // That one was not counted.
    assert.deepEqual(await round(h, [h.b, h.a]), [4, 'pair-message-limit'])
  }
})

test('the counts hold for messages sent at the same moment, and across a restart', async (t) => {
  const first = await ready(t)
  first.turn(first.a, byPerson(member))
  assert.equal(await pass(first, first.a, first.b), 'accepted')
  later()
  const answers = await Promise.all([1, 2, 3].map(() => first.call(first.b, 'send', { sessionId: 'a', message: 'x' })))
  assert.deepEqual(answers.map(code), ['accepted', 'accepted', 'accepted'])
  const message = first.a.inbox.nextTurn.pop()
  await first.stop()
  const h = await ready(t, { home: first.root })
  h.turn(h.a, message)
  later()
  const more = await Promise.all([1, 2, 3].map(() => h.call(h.a, 'send', { sessionId: 'b', message: 'x' })))
  assert.deepEqual(more.map(code), ['accepted', 'pair-message-limit', 'pair-message-limit'])
})

test('one request creates 10 sessions, in all its turns together, at the same moment and with archiving in between', async (t) => {
  // Without a person, a session may also have only `liveChildren` live sessions of its own (child-session.test.mjs).
  const h = await ready(t, { limits: { createsPerMinute: 100, liveChildren: 100 } })
  h.turn(h.a, byPerson(member))
  const four = await Promise.all([1, 2, 3, 4].map(() => h.call(h.a, 'create')))
  assert.deepEqual(four.map(code), Array(4).fill('completed'))
  await pass(h, h.a, h.b)
  for (let i = 0; i < 3; i++) {
    const { sessionId } = await h.call(h.b, 'create')
    assert.equal((await h.call(h.b, 'archive', { sessionId })).status, 'completed')
  }
  await pass(h, h.b, h.c)
  assert.deepEqual((await Promise.all([1, 2, 3, 4, 5].map(() => h.call(h.c, 'create')))).map(code), [...Array(3).fill('completed'), 'create-limit', 'create-limit'])
  assert.equal(code(await h.call(h.a, 'create')), 'create-limit', 'also in the turn it started with')
  assert.equal(code(await h.call(h.b, 'archive', { sessionId: 'a' })), 'completed', 'other tools go on')
  h.archived.length = 0
  h.turn(h.c, byPerson(member))
  assert.equal(code(await h.call(h.c, 'create')), 'completed', 'another request')
  h.turn(h.a, { kind: 'schedule' })
  for (let i = 0; i < 10; i++) assert.equal(code(await h.call(h.a, 'create')), 'completed')
  assert.equal(code(await h.call(h.a, 'create')), 'create-limit', 'a schedule has the same limit')
})

test('createsPerRootTurn and messagesPerRootTurn apply without a restart', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 1 } })
  h.turn(h.a, byPerson(member))
  assert.equal(code(await h.call(h.a, 'create')), 'completed'); assert.equal(code(await h.call(h.a, 'create')), 'create-limit')
  h.policy({ ...LISTED, limits: { createsPerRootTurn: 2 } })
  assert.equal(code(await h.call(h.a, 'create')), 'completed'); assert.equal(code(await h.call(h.a, 'create')), 'create-limit')
})

test('a refusal tells the agent to stop, and leaves nothing in the ledger', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 1 } })
  h.turn(h.a, byPerson(member)); await round(h, [h.a, h.b])
  later()
  const size = h.table('receipts').size
  const { refused } = await h.call(h.b, 'send', { sessionId: 'a', message: 'x' })
  assert.match(refused, /Stop, do not retry .*wait for a person/)
  assert.equal(h.table('receipts').size, size)
  await h.call(h.a, 'create')
  assert.match((await h.call(h.a, 'create')).refused, /Stop, do not retry.*wait for a person/)
})

test('a message with via and no cause sends nothing', async (t) => {
  const h = await ready(t)
  h.turn(h.a, QUEUED)
  assert.deepEqual(await round(h, [h.a, h.b]), [0, 'message-without-record'])
})

// What dsh itself can put into any turn. It must not start new counts there.
const note = agent => { const message = createUserMessage({ content: [{ type: 'text', text: '[SCHEDULE CHANGE]' }], source: { kind: 'schedule' } }); agent.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message] }); return message }
for (const [name, made] of [['the answer to a question', () => ({ kind: 'user-question-reply', principal: member })], ['the message of a hook', () => ({ kind: 'hooks-codex' })], ['a note about a changed schedule', note]]) {
  test(`${name} in every turn does not start new counts`, async (t) => {
    const h = await ready(t)
    // It comes after the message, or before it, as one that waited in an idle session; or beside a queued message.
    for (const place of ['after', 'before', 'queued']) {
      h.turn(h.a, byPerson(member))
      let count = 0, answer
      for (const [from, to] of Array.from({ length: 30 }, (_, index) => index % 2 ? [h.b, h.a] : [h.a, h.b])) {
        answer = await pass(h, from, to, { open: place !== 'before' })
        if (answer !== 'accepted') break
        count++
        if (place === 'before') h.turn(to, made(to), h.last)
        if (place === 'queued') h.turn(to, { ...QUEUED, cause: { sessionId: to.id, turn: h.turns.get(to.id) } })
        if (place !== 'before') h.message(to, made(to))
      }
      assert.deepEqual([count, answer], [5, 'pair-message-limit'], place)
    }
  })
}

test('a message of an unknown kind ends a loop, and with a person or a schedule the counts are those of their turn', async (t) => {
  const h = await ready(t), unknown = { kind: 'something-new' }
  h.turn(h.a, byPerson(member)); assert.equal(await pass(h, h.a, h.b), 'accepted')
  h.message(h.b, unknown); h.message(h.b, byPerson(member)); assert.equal(await pass(h, h.b, h.a), 'accepted', 'a person also wrote')
  h.message(h.a, unknown); assert.equal(await pass(h, h.a, h.b), 'message-without-record')
})

/** Two sessions whose agents ask a plugin to queue the next message, which then sends on. */
async function throughQueue(h, marks) {
  h.turn(h.a, byPerson(member))
  let count = 0
  for (const [from, to] of Array.from({ length: 100 }, (_, index) => index % 2 ? [h.b, h.a] : [h.a, h.b])) {
    const answer = await pass(h, from, to)
    if (answer !== 'accepted') return [count, answer]
    count++
    for (let i = 0; i < marks; i++) h.turn(to, { ...QUEUED, cause: { sessionId: to.id, turn: h.turns.get(to.id) } })
  }
}
test('a loop that passes through a plugin\'s queue each round stops at the same number', async (t) => {
  for (const marks of [1, 2]) {
    const h = await ready(t)
    assert.deepEqual(await throughQueue(h, marks), [5, 'pair-message-limit'])
    await h.stop()
  }
})

test('through a queue, creates and the total go on counting too', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 2, messagesPerRootTurn: 2 } })
  h.turn(h.a, byPerson(member))
  assert.equal(code(await h.call(h.a, 'create')), 'completed')
  h.turn(h.b, { ...QUEUED, cause: { sessionId: 'a', turn: 1 } })
  assert.equal(code(await h.call(h.b, 'create')), 'completed'); assert.equal(code(await h.call(h.b, 'create')), 'create-limit')
  assert.deepEqual(await round(h, [h.b, h.c, h.a]), [2, 'message-budget'])
})

test('counts of a request stay as long as the receipts', async (t) => {
  const h = await ready(t, { limits: { receiptDays: 2 } })
  h.turn(h.a, byPerson(member)); await round(h, [h.a, h.b])
  later(24 * 60 * 60 * 1000)
  assert.equal(await pass(h, h.b, h.a), 'pair-message-limit')
  later(2 * 24 * 60 * 60 * 1000)
  h.turn(h.c, byPerson(member)); assert.equal(await pass(h, h.c, h.a, { open: false }), 'accepted')
  assert.equal(h.table('receipts').size, 1)
  assert.equal(await pass(h, h.b, h.a), 'no-identity', 'a turn that outlives its message acts for nobody')
})

test('a person who joins a request starts new counts for messages, but not for the sessions that the next session creates', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 2 } })
  h.turn(h.a, byPerson(member)); const first = `a#${h.turns.get('a')}`
  await pass(h, h.a, h.b); h.message(h.b, byPerson(member)); const joined = `b#${h.turns.get('b')}`
  await pass(h, h.b, h.c)
  const row = [...h.table('receipts').entries()].map(([, value]) => value).find(({ sender }) => sender === 'b')
  assert.deepEqual([row.rootTurns, [...row.createRootTurns].sort(), row.counted], [[joined], [first, joined].sort(), undefined])
  assert.equal(code(await h.call(h.a, 'create')), 'completed'); assert.equal(code(await h.call(h.c, 'create')), 'completed')
  assert.equal(code(await h.call(h.c, 'create')), 'create-limit', 'the request in a has used up its two')
  // Rows without the new field, from before it existed, still count what they say.
  for (const [key, { createRootTurns, ...rest }] of h.table('receipts').entries()) await h.table('receipts').put(key, rest)
  later(); assert.equal(code(await h.call(h.c, 'create')), 'completed')
  // A message whose turn has the same counts for both does not repeat them.
  h.turn(h.c, byPerson(member)); await pass(h, h.c, h.a)
  assert.equal([...h.table('receipts').entries()].some(([, value]) => value.sender === 'c' && 'createRootTurns' in value), false)
})

test('a message or a session that was refused after its row was written does not count', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 1 } })
  h.turn(h.a, byPerson(member)); await round(h, [h.a, h.b])
  const refuse = async (name, more = () => true) => { for (const [key, row] of h.table(name).entries()) if (more(row)) await h.table(name).put(key, { ...row, status: 'rejected' }) }
  later(); assert.notEqual(await pass(h, h.b, h.a), 'accepted')
  await refuse('receipts', row => row.counted); assert.equal(await pass(h, h.b, h.a), 'accepted')
  assert.equal(code(await h.call(h.a, 'create')), 'completed'); assert.equal(code(await h.call(h.a, 'create')), 'create-limit')
  await refuse('operations'); assert.equal(code(await h.call(h.a, 'create')), 'completed')
})

test('a session whose creation has an unknown outcome counts: it may exist', async (t) => {
  const h = await ready(t, { limits: { createsPerRootTurn: 1 } })
  h.turn(h.a, byPerson(member)); assert.equal(code(await h.call(h.a, 'create')), 'completed')
  for (const status of ['reserved', 'unknown']) {
    for (const [key, row] of h.table('operations').entries()) await h.table('operations').put(key, { ...row, status })
    later(); assert.equal(code(await h.call(h.a, 'create')), 'create-limit', status)
  }
})

test('the record of an archived child stays as long as the messages between it and its parent', async (t) => {
  // People who were not here for days may do nothing, so this starts without the days of the tests before.
  ahead = 0
  const h = await ready(t, { limits: { receiptDays: 2 } }); titles(h)
  const day = 24 * 60 * 60 * 1000, created = id => [...h.table('operations').entries()].some(([, row]) => row.kind === 'create' && row.sessionId === id)
  h.turn(h.a, byPerson(member))
  const child = await made(h, h.a, CHILD), silent = await made(h, h.a, CHILD)
  later(1.5 * day); assert.equal(await pass(h, h.a, child, { open: false }), 'accepted')
  h.archived.push(child.id, silent.id)
  later(day); await made(h, h.a)
  assert.deepEqual([created(child.id), created(silent.id)], [true, false])
  later(2 * day); assert.equal(await pass(h, h.a, h.b, { open: false }), 'accepted'); await made(h, h.a)
  assert.equal(created(child.id), false, 'the message is gone, and so is the record')
})

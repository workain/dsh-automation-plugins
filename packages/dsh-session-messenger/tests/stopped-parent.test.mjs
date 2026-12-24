// What the plan for #45 rests on, shown on dsh's own agent loop (real-host.mjs): how a message waits in a stopped session.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, MEMBER, member } from './workain-host.mjs'

const PERSON = { kind: 'user' }, SESSION = { kind: 'agent-message', form: 'relay', senderSessionId: 'b' }
const message = (text, source = SESSION) => createUserMessage({ content: [{ type: 'text', text }], source })
const pause = (ms = 60) => new Promise(resolve => { setTimeout(resolve, ms) })
const stop = agent => { agent.cancel({ kind: 'user' }, { keepInbox: true }) }
const waits = (agent, text) => { agent.send(message(text), 'next-turn', false) }
const starts = (h, agent) => h.events(agent, 'turn/start').length
const pending = agent => agent.inbox.nextTurn.map(({ content }) => content[0].text)
const lastEnd = (h, agent) => h.events(agent, 'turn/end').at(-1)?.data.reason
/** The texts that each turn took, in order. */
const taken = (h, agent) => {
  const turns = []
  for (const { type, data } of h.events(agent)) { if (type === 'turn/start') turns.push([]); if (type === 'user/message' && ['user', 'agent-message'].includes(data.source.kind)) turns.at(-1).push(data.content[0].text) }
  return turns
}
async function working(t) {
  const h = await startRealHost(t, { tenancy: false }), a = await h.session('a')
  h.play('a', FOREVER); a.followup(message('work', PERSON))
  await until(() => h.model.requests.length === 1)
  return { h, a }
}
const idle = agent => until(() => agent.status === 'idle')

test('today: a message during a stop, or after it, starts the session again', async (t) => {
  for (const during of [true, false]) {
    const { h, a } = await working(t)
    stop(a); if (!during) await idle(a)
    a.followup(message('answer')); await until(() => starts(h, a) === 2)
    await idle(a); await h.stop()
  }
})

for (const [when, order] of Object.entries({
  'right before the stop': async (a) => { waits(a, 'answer'); stop(a) },
  'while the stop takes effect': async (a) => { stop(a); assert.equal(a.status, 'running'); waits(a, 'answer') },
  'a moment later': async (a) => { stop(a); await Promise.resolve(); waits(a, 'answer') },
  'after it': async (a) => { stop(a); await idle(a); waits(a, 'answer') },
})) test(`delivered without waking ${when}: it waits, and the log says that a person stopped the session`, async (t) => {
  const { h, a } = await working(t)
  await order(a); await idle(a); await pause()
  assert.deepEqual([starts(h, a), pending(a), a.status], [1, ['answer'], 'idle'])
  assert.deepEqual(lastEnd(h, a), { kind: 'aborted', reason: { kind: 'user' } })
})

test('delivered without waking into a turn that nobody stops: exactly as with waking, as long as the session works', async (t) => {
  const results = {}
  for (const [how, deliver] of Object.entries({ quiet: waits, waking: (agent, text) => { agent.followup(message(text)) } })) for (const moments of [1, 2, 3, 4, 5, 6, 8, 12]) {
    const h = await startRealHost(t, { tenancy: false }), a = await h.session('a'), found = []
    let early = true
    // The last moment inside a turn, and some moments after the end of the next one.
    h.ctx.on('agent/turn-stopping', () => { if (early) { early = false; deliver(a, 'early') } })
    h.ctx.on('session/event', async (session, { type }) => {
      if (session.id !== 'a' || type !== 'turn/end' || starts(h, a) !== 2) return
      for (let i = 0; i < moments; i++) await Promise.resolve()
      found.push(a.status); deliver(a, 'late')
    })
    a.followup(message('work', PERSON)); await until(() => found.length === 1); await pause(); await idle(a)
    ;(results[how] ??= []).push([moments, found[0], starts(h, a), pending(a).length])
    assert.deepEqual(taken(h, a).slice(0, 2), [['work'], ['early']])
    await h.stop()
  }
  for (const [how, list] of Object.entries(results)) t.diagnostic(`${how}: ${list.map(([moments, status, turns, waiting]) => `${moments} ${status} turns=${turns} waiting=${waiting}`).join('; ')}`)
  const working = list => list.filter(([, status]) => status === 'running')
  assert.deepEqual(working(results.quiet), working(results.waking))
})

test('after a restart it still waits, the session still counts as stopped, and each message comes once', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); for (const text of ['one', 'two']) waits(a, text)
  await h.ctx.sessions.flush(a.session)
  const later = await startRealHost(t, { tenancy: false, home: h.copy(), attached: ['a'] }), again = await later.session('a', true)
  await pause()
  assert.deepEqual([starts(later, again), pending(again), again.status], [1, ['one', 'two'], 'idle'])
  assert.deepEqual(lastEnd(later, again), { kind: 'aborted', reason: { kind: 'user' } })
  again.followup(message('go on', PERSON)); await until(() => starts(later, again) === 4); await idle(again)
  assert.deepEqual(taken(later, again).slice(1), [['one'], ['two'], ['go on']], 'dsh itself: the person comes last')
})

/** The person's message goes to the front in one step: the whole list is replaced by one event. */
const personFirst = (h) => {
  h.ctx.on('agent/inbox/inserted', ({ agent, message: added }) => {
    const list = agent.inbox.nextTurn
    if (added.source.kind !== 'user' || agent.status !== 'idle' || list.length < 2 || list[0].id === added.id) return
    agent.inbox.splice('next-turn', 0, list.length, [added, ...list.filter(({ id }) => id !== added.id)])
  })
}
test('the person\'s message can run first: one event puts it in front, and nothing is lost or doubled', async (t) => {
  const { h, a } = await working(t)
  personFirst(h); stop(a); await idle(a); for (const text of ['one', 'two']) waits(a, text)
  const before = h.events(a, 'agent/inbox/spliced').length
  a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 4); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['do X instead'], ['one'], ['two']])
  const [insert, move] = h.events(a, 'agent/inbox/spliced').slice(before).map(({ data }) => data)
  assert.deepEqual([insert.inserted.length, move.removedCount, move.inserted.length], [1, 3, 3], 'one event, so no moment without a message')
})

test('or all in one turn: waiting for the next step, they come before the person\'s message in the same turn', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); for (const text of ['one', 'two']) a.inject(message(text))
  await pause(); assert.equal(starts(h, a), 1)
  a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 2); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['one', 'two', 'do X instead']])
  assert.deepEqual(pending(a), [])
})

for (const first of [true, false]) test(`with the messenger's own messages each turn acts for the right people, ${first ? 'with the person\'s message in front' : 'all in one turn'}`, async (t) => {
  const h = await startRealHost(t), a = await h.session('a'), b = await h.session('b'); h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  const SEND = 'send_session_message', send = (to, id) => [[SEND, { operationId: id, sessionId: to, message: 'text' }]]
  h.play('a', FOREVER); a.followup(message('work', byPerson(member))); await until(() => h.model.requests.length === 1)
  stop(a); await idle(a)
  // The messenger wakes the session today. The stand-in for the new delivery does not.
  a.followup = input => { a.send(input, first ? 'next-turn' : 'next-step', false) }
  for (const id of ['one', 'two']) { h.play('b', send('a', id), 'done'); b.followup(message('x', byPerson(admin))); await until(() => h.answers(b, SEND).length === (id === 'one' ? 1 : 2)); await idle(b) }
  await pause(); assert.equal(starts(h, a), 1); delete a.followup
  if (first) personFirst(h)
  h.play('a', send('b', 'back-1'), 'done', ...(first ? [send('b', 'back-2'), 'done', send('b', 'back-3'), 'done'] : []))
  a.followup(message('do X instead', byPerson(member)))
  const turns = first ? 4 : 2
  await until(() => h.events(a, 'turn/end').length === turns); await idle(a)
  assert.deepEqual(h.answers(a, SEND).map(({ status, refused }) => status ?? refused), Array(turns - 1).fill('accepted'))
  const actors = [...h.table('receipts').entries()].map(([, row]) => row).filter(row => row.sender === 'a').map(row => row.actors.map(({ subjectId }) => subjectId).sort())
  assert.deepEqual(actors, first ? [[MEMBER], [ADMIN], [ADMIN]] : [[ADMIN, MEMBER].sort()])
})

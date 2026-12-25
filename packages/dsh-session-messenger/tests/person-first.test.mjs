// After a stop the person's message has its turn before the messages of sessions that waited (harness-control#3099), on dsh's own agent loop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, MEMBER, member } from './workain-host.mjs'

const SEND = 'send_session_message'
const say = (text, source = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source })
const relay = text => say(text, { kind: 'agent-message', form: 'relay', senderSessionId: 'b', ledgered: true })
const wait = (agent, ...texts) => { for (const text of texts) agent.send(relay(text), 'next-turn', false) }
const stop = (agent, kind = 'user') => { agent.cancel({ kind }, { keepInbox: true }) }
const idle = agent => until(() => agent.status === 'idle')
const quiet = agent => until(() => agent.status === 'idle' && agent.inbox.nextTurn.length + agent.inbox.nextStep.length === 0, 'an empty queue')
const pending = agent => agent.inbox.nextTurn.map(({ content }) => content[0].text)
const LINE = 'The earlier order was stopped'
/** What each turn took, in order; `+line`, `+newer` and `+since` are the three forms of the line about the stop. */
const turns = (h, agent) => {
  const list = []
  for (const { type, data } of h.events(agent)) {
    if (type === 'turn/start') list.push([])
    if (type !== 'user/message') continue
    const [{ text }] = data.content
    if (data.source.summary === LINE) list.at(-1).push(/newer message here/.test(text) ? '+newer' : /written here since/.test(text) ? '+since' : '+line')
    else if (['user', 'agent-message', 'extended-schedule'].includes(data.source.kind)) list.at(-1).push(/text \d+/.exec(text)?.[0] ?? text)
  }
  return list
}
async function working(t, options) {
  const h = await startRealHost(t, { tenancy: false, ...options }), a = await h.session('a')
  h.play('a', FOREVER); a.followup(say('order')); await until(() => h.model.requests.length === 1)
  return { h, a }
}
/** Every message is in the history once. */
const once = (h, agent) => { const ids = h.events(agent, 'user/message').map(({ data }) => data.id); assert.equal(new Set(ids).size, ids.length) }

test('"hello" after a stop: the person\'s turn is the first one, and the line is in it and in each turn of an answer that waited', async (t) => {
  const { h, a } = await working(t)
  // One that arrived before the stop, and two after it.
  wait(a, 'one'); stop(a); await idle(a); wait(a, 'two', 'three')
  a.followup(say('hello')); await quiet(a)
  assert.deepEqual(turns(h, a), [['order'], ['hello', '+line'], ['one', '+since'], ['two', '+since'], ['three', '+since']]); once(h, a)
  // What the model reads last in the turn of an answer.
  for (const { messages } of h.model.requests.slice(2)) assert.match(JSON.stringify(messages.at(-1)), /is cancelled: do not take it up again.*what they wrote counts/)
  // Later messages did not wait, so nothing is said there any more.
  a.followup(relay('later')); await quiet(a); a.followup(say('thanks')); await quiet(a)
  assert.deepEqual(turns(h, a).slice(5), [['later'], ['thanks']])
})

for (const moment of ['at once', 'a moment later']) test(`the person writes while the stop is still running, ${moment}: their turn is the first one`, async (t) => {
  const { h, a } = await working(t)
  wait(a, 'one'); stop(a); if (moment !== 'at once') await Promise.resolve()
  assert.equal(a.status, 'running'); a.followup(say('forget that')); wait(a, 'two'); await quiet(a)
  assert.deepEqual(turns(h, a).slice(1, 3), [['forget that', '+line'], ['one', '+since']])
  assert.deepEqual(turns(h, a).map(([text]) => text), ['order', 'forget that', 'one', 'two']); once(h, a)
})

test('the person wrote during the order already, then stops it and writes again: both messages come first, in order', async (t) => {
  const { h, a } = await working(t)
  wait(a, 'one'); a.followup(say('and this')); wait(a, 'two'); stop(a); await idle(a); a.followup(say('no, forget it')); await quiet(a)
  assert.deepEqual(turns(h, a), [['order'], ['and this', '+line'], ['no, forget it'], ['one', '+since'], ['two', '+since']]); once(h, a)
})

test('the person writes again while answers from before the stop still wait: that message comes before them too', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); wait(a, 'one', 'two'); let wrote = false
  h.ctx.on('agent/turn-stopping', () => { if (h.events(a, 'turn/start').length === 3 && !wrote) { wrote = true; wait(a, 'three'); a.followup(say('forget that')) } })
  a.followup(say('hello')); await quiet(a)
  // "one" had its turn already. "three" arrived later, and the messages of sessions keep their order.
  assert.deepEqual(turns(h, a), [['order'], ['hello', '+line'], ['one', '+since'], ['forget that'], ['two', '+since'], ['three']]); once(h, a)
})

test('the person\'s own turn is stopped again: the next one is the person\'s too, and the answers still wait', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); wait(a, 'one'); const asked = h.model.requests.length
  h.play('a', FOREVER); a.followup(say('do X')); await until(() => h.model.requests.length > asked); stop(a); await idle(a)
  assert.deepEqual(pending(a), ['one'])
  a.followup(say('do Y')); await quiet(a)
  assert.deepEqual(turns(h, a), [['order'], ['do X', '+line'], ['do Y', '+line'], ['one', '+since']]); once(h, a)
})

test('a restart of the Host with answers waiting, before the person writes and between their turn and the answers', async (t) => {
  let { h, a } = await working(t)
  stop(a); await idle(a); wait(a, 'one', 'two')
  const again = async () => { await h.stop(); h = await startRealHost(t, { tenancy: false, home: h.copy(), attached: ['a'] }); a = await h.session('a', true) }
  await again(); assert.deepEqual([pending(a), a.status], [['one', 'two'], 'idle'])
  h.play('a', 'done', FOREVER); a.followup(say('hello')); await until(() => h.model.requests.length === 2)
  // "one" is in the history already; "two" is not.
  await again(); assert.deepEqual([pending(a), a.status], [['two'], 'idle'])
  a.followup(say('and now?')); await quiet(a)
  const list = turns(h, a); assert.deepEqual(list.slice(0, 3), [['order'], ['hello', '+line'], ['one', '+since']])
  assert.deepEqual(list.slice(3).map(([text]) => text), ['and now?', 'two']); assert.ok(list.at(-1).includes('+since')); once(h, a)
})

test('two people write in the same session: their turns come first, in order, and each turn acts for its own people', async (t) => {
  const h = await startRealHost(t), a = await h.session('a'), b = await h.session('b'); h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  let calls = 0
  const send = async (source) => {
    const before = h.answers(b, SEND).length
    h.play('b', [[SEND, { operationId: `op-${++calls}`, sessionId: 'a', message: `text ${calls}` }]], 'done'); b.followup(say('x', source))
    await until(() => h.answers(b, SEND).length > before && b.status === 'idle'); return h.answers(b, SEND).at(-1)
  }
  // The first turn of `b` is the admin's, so what a timer sends from there acts for the admin.
  await send(byPerson(admin)); await quiet(a)
  const asked = h.model.requests.length; h.play('a', FOREVER); a.followup(say('order', byPerson(member))); await until(() => h.model.requests.length > asked)
  stop(a); await idle(a)
  const receipts = [await send(h.timer(b)), await send(h.timer(b))]; assert.deepEqual(receipts.map(({ status, waiting }) => [status, waiting]), [['accepted', true], ['accepted', true]])
  for (const n of [1, 2, 3, 4]) h.play('a', [[SEND, { operationId: `back-${n}`, sessionId: 'b', message: 'x' }]], 'done')
  // The second person writes before the first one's turn begins to work.
  h.ctx.on('agent/status', ({ agent, status }) => { if (agent === a && status === 'running' && !wrote) { wrote = true; a.followup(say('from the admin', byPerson(admin))) } }); let wrote = false
  a.followup(say('from the member', byPerson(member))); await quiet(a)
  assert.deepEqual(turns(h, a).slice(2).map(([text]) => text), ['from the member', 'from the admin', 'text 2', 'text 3']); once(h, a)
  const actors = [...h.table('receipts').entries()].map(([, row]) => row).filter(({ sender }) => sender === 'a').map(({ actors: list }) => list.map(({ subjectId }) => subjectId))
  assert.deepEqual(actors, [[MEMBER], [ADMIN], [ADMIN], [ADMIN]])
})

test('nobody stopped the session: dsh\'s order stays, and nothing in the queue is touched', async (t) => {
  const h = await startRealHost(t, { tenancy: false }), a = await h.session('a'); let first = true
  h.ctx.on('agent/turn-stopping', () => { if (first) { first = false; wait(a, 'one'); a.followup(say('two')) } })
  a.followup(say('order')); await quiet(a)
  assert.deepEqual(turns(h, a), [['order'], ['one'], ['two']])
  assert.ok(h.events(a, 'agent/inbox/spliced').every(({ data }) => data.outcome === undefined))
})

test('an agent stopped the session: a person who writes there comes first too', async (t) => {
  const { h, a } = await working(t)
  stop(a, 'parent'); await idle(a); wait(a, 'one'); a.followup(say('do X')); await quiet(a)
  // Nobody is above this session, so there is no line about a session above it.
  assert.deepEqual(turns(h, a), [['order'], ['do X'], ['one']]); once(h, a)
})

test('only messages of this plugin move: the prompt of a job keeps its place, and nobody is told that it or the person\'s message is gone', async (t) => {
  const { h, a } = await working(t), gone = []
  stop(a); await idle(a); wait(a, 'one')
  a.send(say('job', { kind: 'extended-schedule', scheduleId: 's', runId: 'r', targetSessionId: 'a' }), 'next-turn', false); wait(a, 'two')
  h.ctx.on('agent/inbox/discarded', ({ message }) => { gone.push(message.content[0].text) })
  a.followup(say('do X')); await quiet(a)
  // The known limit: the job still runs before the person's message.
  assert.deepEqual(turns(h, a), [['order'], ['job', '+newer'], ['do X'], ['one', '+since'], ['two', '+since']]); once(h, a)
  assert.deepEqual(gone, ['one', 'two'])
})

test('without the plugin the order is dsh\'s again', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); wait(a, 'one'); await h.plugin.dispose(); a.followup(say('do X')); await quiet(a)
  assert.deepEqual(turns(h, a), [['order'], ['one'], ['do X']])
})

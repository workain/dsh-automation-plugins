// How a message waits in a session that somebody stopped, on dsh's own agent loop (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { noteStop, personFirst, RULES, stoppedBy, wakes } from '../stopped.js'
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

test('dsh itself: a waking message during a stop, or after it, starts the session again', async (t) => {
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
  assert.deepEqual(taken(later, again).slice(1), [['go on'], ['one'], ['two']])
})

test('the person\'s message runs first: one event puts it in front, and nothing is lost or doubled', async (t) => {
  const { h, a } = await working(t)
  stop(a); await idle(a); for (const text of ['one', 'two']) waits(a, text)
  const before = h.events(a, 'agent/inbox/spliced').length
  a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 4); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['do X instead'], ['one'], ['two']])
  const [insert, move] = h.events(a, 'agent/inbox/spliced').slice(before).map(({ data }) => data)
  assert.deepEqual([insert.inserted.length, move.removedCount, move.inserted.length], [1, 3, 3], 'one event, so no moment without a message')
})

/** An agent whose queue changes like dsh's, for the rules alone. */
function queue({ reason = { kind: 'user' }, status = 'idle', waiting = [] } = {}) {
  let listener
  const events = [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: reason ? { kind: 'aborted', reason } : { kind: 'completed' } } }]
  const agent = { id: 'a', status, session: { inheritedEventCount: 0, snapshotEvents: (from = 0) => events.slice(from) },
    inbox: { nextTurn: waiting, nextStep: [], splice(_queue, at, count, items) { this.nextTurn = this.nextTurn.toSpliced(at, count, ...items) } } }
  const add = (added, rules) => { personFirst({ on: (_name, run) => { listener = run } }, rules); agent.inbox.nextTurn = [...agent.inbox.nextTurn, added]; listener({ agent, message: added }); return agent.inbox.nextTurn.map(({ id }) => id) }
  return { agent, add, events }
}
const item = (id, kind = 'agent-message') => ({ id, source: { kind } })
test('several messages of people keep their order; outside a stopped session nothing moves; the rule can be switched off', () => {
  const waiting = () => [item('one'), item('p1', 'user'), item('two')], person = item('p2', 'user')
  assert.deepEqual(queue({ waiting: waiting() }).add(person), ['p1', 'p2', 'one', 'two'])
  assert.deepEqual(queue({ waiting: waiting(), reason: { kind: 'parent' } }).add(person), ['p1', 'p2', 'one', 'two'])
  for (const options of [{ reason: null }, { reason: { kind: 'disposed' } }, { status: 'running' }]) assert.deepEqual(queue({ ...options, waiting: waiting() }).add(person), ['one', 'p1', 'two', 'p2'])
  assert.deepEqual(queue({ waiting: waiting() }).add(item('three')), ['one', 'p1', 'two', 'three'])
  assert.deepEqual(queue({ waiting: waiting() }).add(person, { ...RULES, personFirst: false }), ['one', 'p1', 'two', 'p2'])
})
test('the line about a stop: not in a subagent, and not where no agent can have stopped it', async () => {
  const ask = async ({ reason = { kind: 'parent' }, origin, creatorOf = () => 'c', messages = [item('x')], step = 1 }) => {
    const { agent } = queue({ reason }); let listener
    agent.session.header = { origin }
    noteStop({ on: (_name, run) => { listener = run } }, { createUserMessage, creatorOf })
    return (await listener({ agent, messages, step }, async () => ({ kind: 'enter', messages }))).messages.length - messages.length
  }
  assert.equal(await ask({}), 1); assert.equal(await ask({ reason: { kind: 'user' }, creatorOf: () => undefined }), 1)
  assert.equal(await ask({ origin: 'subagent' }), 0); assert.equal(await ask({ creatorOf: () => undefined }), 0); assert.equal(await ask({ messages: [] }), 0)
  assert.equal(await ask({ step: 2 }), 0, 'a message that joins a running turn')
})
test('who wakes a session', () => {
  const ask = (options, from, rules) => wakes(queue(options).agent, { id: 'x', person: false, creator: 'c', ...from }, rules)
  const byPersonStopped = {}, byAgentStopped = { reason: { kind: 'parent' } }, ended = { reason: null }
  assert.deepEqual([ask(ended), ask(byPersonStopped), ask(byAgentStopped)], [true, false, false])
  assert.deepEqual([ask(byPersonStopped, { id: 'c' }), ask(byAgentStopped, { id: 'c' })], [false, true], 'the creator wakes only what no person stopped')
  assert.deepEqual([ask(byPersonStopped, { person: true }), ask(byPersonStopped, { person: true }, { ...RULES, personWakes: false })], [true, false])
  assert.equal(ask({ ...ended, status: 'running' }), false, 'one that works takes it by itself')
  const { agent, events } = queue(); assert.equal(stoppedBy(agent.session), 'person')
  events.push({ type: 'turn/start' }); assert.equal(stoppedBy(agent.session), undefined)
  events.push({ type: 'turn/end', data: { reason: { kind: 'blocked' } } }); assert.equal(stoppedBy(agent.session), 'person', 'a turn that never got to the model')
  agent.session.inheritedEventCount = 4; assert.equal(stoppedBy(agent.session), undefined, 'a fork was not stopped')
})

const SEND = 'send_session_message', RECEIPT = ({ status, waiting, refused }) => refused ?? [status, waiting === true]
let calls = 0
async function send(h, from, to, source, args = {}) {
  const before = h.answers(from, SEND).length, call = [SEND, { operationId: `op-${++calls}`, sessionId: to, message: `text ${calls}`, ...args }]
  h.play(from.id, [call], 'done'); from.followup(message('x', source))
  await until(() => h.answers(from, SEND).length > before && from.status === 'idle')
  return { receipt: h.answers(from, SEND).at(-1), args: call[1] }
}
async function organization(t) {
  const h = await startRealHost(t), a = await h.session('a'), b = await h.session('b'); h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  return { h, a, b }
}
const BY = byPerson(member)
/** Start a turn that works until it is stopped. The model has been asked, so nothing of it is left for a later turn. */
async function works(h, agent) { const asked = h.model.requests.length; h.play(agent.id, FOREVER); agent.followup(message('work', BY)); await until(() => h.model.requests.length > asked) }
const timer = (h, agent) => h.timer(agent)

test('answers to a session that a person stopped wait, say so, and each turn after the person\'s message acts for the right people', async (t) => {
  const { h, a, b } = await organization(t)
  await send(h, b, 'a', byPerson(admin)); await until(() => starts(h, a) === 1 && a.status === 'idle')
  await works(h, a)
  stop(a); await idle(a)
  const first = await send(h, b, 'a', timer(h, b)), second = await send(h, b, 'a', timer(h, b))
  await pause(); assert.equal(starts(h, a), 2)
  for (const { receipt } of [first, second]) assert.deepEqual(RECEIPT(receipt), ['accepted', true])
  assert.match(first.receipt.note, /somebody stopped the recipient.*Do not send it again/)
  h.play('a', [[SEND, { operationId: 'back-1', sessionId: 'b', message: 'x' }]], 'done', [[SEND, { operationId: 'back-2', sessionId: 'b', message: 'x' }]], 'done')
  a.followup(message('do X instead', BY)); await until(() => h.events(a, 'turn/end').length === 5); await idle(a)
  const texts = taken(h, a).slice(2)
  assert.equal(texts[0][0], 'do X instead')
  for (const [index, { args }] of [first, second].entries()) assert.ok(texts[index + 1][0].includes(args.message), 'in order, one turn each')
  const actors = [...h.table('receipts').entries()].map(([, row]) => row).filter(row => row.sender === 'a').map(row => row.actors.map(({ subjectId }) => subjectId))
  assert.deepEqual(actors, [[MEMBER], [ADMIN]])
  // The receipt no longer says that it waits.
  assert.deepEqual(RECEIPT((await send(h, b, 'a', timer(h, b), first.args)).receipt), ['accepted', false])
})

const notes = (h, agent) => h.events(agent, 'user/message').filter(({ data }) => data.source.summary === 'The earlier order was stopped')
test('a stopped order is not taken up again: a child\'s answer starts nothing, and the first turn after the stop says once that it is cancelled', async (t) => {
  // As measured on a real Host: a person stops a running command, a child answers half a minute later, and the command ran again.
  const h = await startRealHost(t, { permissions: true }); h.request(MEMBER, 'member')
  const a = await h.session('a'), CREATE = 'create_workspace_session'
  h.play('a', [[CREATE, { operationId: 'child', child: true, title: 'A child' }]], [['bash', { command: 'sleep 80', description: 'the order' }]])
  a.followup(message('Create a child, then run sleep 80', BY))
  await until(() => h.events(a, 'tool/call').some(({ data }) => data.name === 'bash')); const c = h.agents.get(h.answers(a, CREATE)[0].sessionId)
  await pause(); stop(a); await idle(a)
  const ran = () => h.events(a, 'tool/call').filter(({ data }) => data.name === 'bash').length
  assert.equal((await send(h, c, 'a', BY)).receipt.status, 'accepted'); await until(() => starts(h, a) === 2 && a.status === 'idle')
  assert.equal(notes(h, a).length, 1, 'a person wrote in the child, so this one may start it')
  await works(h, a); stop(a); await idle(a)
  const before = [starts(h, a), h.model.requests.filter(({ sessionId }) => sessionId === 'a').length]
  assert.equal((await send(h, c, 'a', timer(h, a))).receipt.waiting, true); await pause(300)
  assert.deepEqual([starts(h, a), h.model.requests.filter(({ sessionId }) => sessionId === 'a').length, ran()], [...before, 1])
  // Two steps, and the line comes in the first only.
  h.play('a', [['list_workspace_sessions', {}]], 'done')
  a.followup(message('What did the child say?', BY)); await until(() => starts(h, a) === before[0] + 2 && a.status === 'idle')
  const [, note] = notes(h, a); assert.equal(notes(h, a).length, 2, 'once for each stop')
  assert.match(note.data.content[0].text, /^A person stopped the turn before this one\. .*do not take it up again/)
  assert.equal(ran(), 1)
  // The model has the line in the turn of the person and still in the one of the answer.
  for (const { messages } of h.model.requests.filter(({ sessionId }) => sessionId === 'a').slice(-2)) assert.ok(messages.some(({ id }) => id === note.data.id))
})

test('the same after a restart of the Host, with the stopped session not loaded', async (t) => {
  const { h, a, b } = await organization(t)
  await works(h, a); stop(a); await idle(a); b.followup(message('x', BY)); await until(() => starts(h, b) === 1 && b.status === 'idle')
  for (const { session } of [a, b]) await h.ctx.sessions.flush(session)
  const later = await startRealHost(t, { home: h.copy(), attached: ['a', 'b'] }); later.request(MEMBER, 'member')
  const from = await later.session('b', true)
  assert.equal(later.agents.get('a'), undefined)
  assert.deepEqual(RECEIPT((await send(later, from, 'a', timer(later, from))).receipt), ['accepted', true])
  await pause(); const target = later.agents.get('a')
  assert.deepEqual([starts(later, target), pending(target).length], [1, 1])
})

test('a session that only ended its turn is started, and a person who writes in the sender wakes a stopped one', async (t) => {
  const { h, a, b } = await organization(t)
  b.followup(message('x', BY)); await until(() => starts(h, b) === 1 && b.status === 'idle')
  a.followup(message('x', BY)); await until(() => starts(h, a) === 1 && a.status === 'idle')
  assert.deepEqual(RECEIPT((await send(h, b, 'a', timer(h, b))).receipt), ['accepted', false]); await until(() => starts(h, a) === 2); await idle(a)
  await works(h, a); stop(a); await idle(a)
  assert.deepEqual(RECEIPT((await send(h, b, 'a', BY)).receipt), ['accepted', false]); await until(() => starts(h, a) === 4); await idle(a)
})

test('a message sent while the session works waits only if that turn is stopped', async (t) => {
  for (const stopped of [true, false]) {
    const { h, a, b } = await organization(t)
    b.followup(message('x', BY)); await until(() => starts(h, b) === 1 && b.status === 'idle')
    let release; const held = new Promise((resolve) => { release = resolve })
    h.ctx.on('agent/turn-stopping', async ({ agent }) => { if (agent.id === 'a' && starts(h, a) === 1) await held })
    a.followup(message('work', BY)); await until(() => a.status === 'running')
    assert.equal((await send(h, b, 'a', timer(h, b))).receipt.status, 'accepted')
    if (stopped) stop(a)
    release(); await idle(a); await pause()
    assert.equal(starts(h, a), stopped ? 1 : 2)
    await h.stop()
  }
})

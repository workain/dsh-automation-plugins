// How a message waits in a session that somebody stopped, on dsh's own agent loop (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { noteStop, RULES, stoppedBy, wakes } from '../stopped.js'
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
  assert.deepEqual(taken(later, again).slice(1), [['one'], ['two'], ['go on']])
})

test('messages that are not of this plugin are neither moved nor removed: a person who writes in a stopped session comes after them, and nobody is told that a message is gone', async (t) => {
  const { h, a } = await working(t), discarded = []
  h.ctx.on('agent/inbox/discarded', ({ message }) => { discarded.push(message.id) })
  waits(a, 'one'); stop(a); await idle(a); waits(a, 'two')
  const before = h.events(a, 'agent/inbox/spliced').length
  a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 4); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['one'], ['two'], ['do X instead']])
  assert.deepEqual(discarded, [])
  // One insertion, and then dsh takes one message for each turn.
  assert.deepEqual(h.events(a, 'agent/inbox/spliced').slice(before).map(({ data }) => [data.inserted.length, data.removedCount ?? 0]), [[1, 0], [0, 1], [0, 1], [0, 1]])
})

test('messages of others that wait in a stopped session: a job\'s prompt, a goal round and an answer to a question run exactly as without the messenger', async (t) => {
  const FOREIGN = { job: { kind: 'extended-schedule', scheduleId: 's', runId: 'r', targetSessionId: 'a' }, round: { kind: 'goal', goalId: 'g', revision: 1, round: 1 }, reply: { kind: 'user-question-reply', callId: 'c', outcome: 'answered' } }
  const seen = []
  for (const installed of [true, false]) {
    const { h, a } = await working(t), log = []
    if (!installed) await h.plugin.dispose()
    assert.equal(h.tools.get('send_session_message') !== undefined, installed)
    // Everything that a plugin can learn about the queue, in order.
    for (const what of ['inserted', 'claimed', 'discarded']) h.ctx.on(`agent/inbox/${what}`, ({ message: { content }, turn }) => { log.push([what, content[0].text, turn]) })
    const [first, ...rest] = Object.entries(FOREIGN)
    a.send(message(first[0], first[1]), 'next-turn', false); stop(a); await idle(a)
    for (const [name, source] of rest) a.send(message(name, source), 'next-turn', false)
    a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 5); await idle(a)
    const queue = h.events(a, 'agent/inbox/spliced').map(({ data }) => [data.target, data.start, data.removedCount ?? 0, data.inserted.length, data.outcome])
    seen.push({ log, queue, turns: h.events(a, 'user/message').map(({ data }) => data.content[0].text).filter(text => ['work', 'do X instead', ...Object.keys(FOREIGN)].includes(text)) })
    await h.stop()
  }
  assert.deepEqual(seen[0], seen[1])
  assert.deepEqual(seen[0].turns, ['work', 'job', 'round', 'reply', 'do X instead'])
  assert.ok(seen[0].log.every(([what]) => what !== 'discarded'))
})

test('with the real dsh-extended-schedules: a run that waits in a session that a person stops and writes in is completed, not cancelled', async (t) => {
  const schedules = await import(new URL('../../dsh-extended-schedules/index.js', import.meta.url))
  // Stand-in: the clock, which never fires here. The run is started by hand.
  const h = await startRealHost(t, { tenancy: false, presets: { main: '' }, mount: async (ctx) => { ctx.provide('schedule', { registerTimedSource: () => ({ changed() {}, async dispose() {} }) }) } })
  const a = await h.session('a'); await h.ctx.plugin(schedules)
  const ask = async (operation, args) => JSON.parse(await h.ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } }, signal: new AbortController().signal } }).extendedSchedules.invoke(JSON.stringify({ operation, ownerSessionId: 'a', args })))
  h.play('a', FOREVER); a.followup(message('work', PERSON)); await until(() => h.model.requests.length === 1)
  const { id } = await ask('create', { operationId: 'create-1', spec: { title: 'x', instruction: 'x', rrule: 'DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY;INTERVAL=1', executor: { kind: 'existing', sessionId: 'a' } } })
  await ask('run', { id, expectedRevision: 1, operationId: 'run-1' })
  await until(() => a.inbox.nextTurn.some(({ source }) => source.kind === 'extended-schedule'), 'the prompt of the run')
  const status = async () => (await ask('history', { id })).runs[0].status
  stop(a); await idle(a); await pause()
  assert.equal(a.inbox.nextTurn.length, 1)
  a.followup(message('do X instead', PERSON)); await until(() => starts(h, a) === 3); await idle(a)
  await until(async () => !['reserved', 'starting', 'running', 'accepted'].includes(await status()), 'the end of the run')
  assert.equal(await status(), 'completed')
  assert.deepEqual(h.events(a, 'user/message').map(({ data }) => data.source.kind).filter(kind => ['user', 'extended-schedule'].includes(kind)), ['user', 'extended-schedule', 'user'])
})

/** An agent with one turn that has ended, for the rules alone. */
function queue({ reason = { kind: 'user' }, status = 'idle' } = {}) {
  const events = [{ type: 'turn/start' }, { type: 'turn/end', data: { reason: reason ? { kind: 'aborted', reason } : { kind: 'completed' } } }]
  const agent = { id: 'a', status, session: { inheritedEventCount: 0, snapshotEvents: (from = 0) => events.slice(from) }, inbox: { nextTurn: [], nextStep: [] } }
  return { agent, events }
}
const item = (id, kind = 'agent-message') => ({ id, source: { kind } })
test('the line about a stop: not in a subagent, and not where no agent can have stopped it', async () => {
  const ask = async ({ reason = { kind: 'parent' }, origin, aboveOf = () => ['c'], messages = [item('x')], step = 1 }) => {
    const { agent } = queue({ reason }); let listener
    agent.session.header = { origin }
    noteStop({ on: (_name, run) => { listener = run } }, { createUserMessage, aboveOf })
    return (await listener({ agent, messages, step }, async () => ({ kind: 'enter', messages }))).messages.length - messages.length
  }
  assert.equal(await ask({}), 1); assert.equal(await ask({ reason: { kind: 'user' }, aboveOf: () => [] }), 1)
  assert.equal(await ask({ origin: 'subagent' }), 0); assert.equal(await ask({ aboveOf: () => [] }), 0); assert.equal(await ask({ messages: [] }), 0)
  assert.equal(await ask({ step: 2 }), 0, 'a message that joins a running turn')
})
test('the line names a newer message of a person only where one follows, and stops once a person\'s message had its turn', async () => {
  const ask = async ({ messages, waiting = [], more = [] }) => {
    const { agent, events } = queue(); let listener
    events.push(...more); agent.inbox.nextTurn = waiting
    noteStop({ on: (_name, run) => { listener = run } }, { createUserMessage, aboveOf: () => [] })
    return (await listener({ agent, messages, step: 1 }, async () => ({ kind: 'enter', messages }))).messages.slice(messages.length).map(({ content }) => /newer message here/.test(content[0].text))
  }
  const other = [item('x')], person = [item('p', 'user')], turn = (...events) => [{ type: 'turn/start' }, ...events, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]
  assert.deepEqual([await ask({ messages: other }), await ask({ messages: other, waiting: person })], [[false], [true]])
  assert.deepEqual(await ask({ messages: person, waiting: [item('p2', 'user')] }), [false], 'their own turn, and they wrote twice')
  assert.deepEqual([await ask({ messages: other, more: turn() }), await ask({ messages: other, waiting: person, more: turn() })], [[], [true]])
  assert.deepEqual(await ask({ messages: other, waiting: person, more: turn({ type: 'user/message', data: { source: { kind: 'user' } } }) }), [], 'the stop is over')
})
test('who wakes a session', () => {
  const ask = (options, from, rules) => wakes(queue(options).agent, { id: 'x', person: false, above: ['c', 'b'], ...from }, rules)
  const byPersonStopped = {}, byAgentStopped = { reason: { kind: 'parent' } }, ended = { reason: null }
  assert.deepEqual([ask(ended), ask(byPersonStopped), ask(byAgentStopped)], [true, false, false])
  assert.deepEqual([ask(byPersonStopped, { id: 'c' }), ask(byAgentStopped, { id: 'c' }), ask(byAgentStopped, { id: 'b' }), ask(byAgentStopped, { above: [] })], [false, true, true, true], 'the sessions above wake only what no person stopped')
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

test('answers to a session that a person stopped wait, say so, and each turn after it acts for the right people', async (t) => {
  const { h, a, b } = await organization(t)
  await send(h, b, 'a', byPerson(admin)); await until(() => starts(h, a) === 1 && a.status === 'idle')
  await works(h, a)
  stop(a); await idle(a)
  const first = await send(h, b, 'a', timer(h, b)), second = await send(h, b, 'a', timer(h, b))
  await pause(); assert.equal(starts(h, a), 2)
  for (const { receipt } of [first, second]) assert.deepEqual(RECEIPT(receipt), ['accepted', true])
  assert.match(first.receipt.note, /somebody stopped the recipient.*Do not send it again/)
  // The person's turn is the first one, and each of the others comes after it.
  for (const n of [1, 2, 3]) h.play('a', [[SEND, { operationId: `back-${n}`, sessionId: 'b', message: 'x' }]], 'done')
  a.followup(message('do X instead', BY)); await until(() => h.events(a, 'turn/end').length === 5); await idle(a)
  const texts = taken(h, a).slice(2)
  assert.deepEqual(texts[0], ['do X instead'])
  for (const [index, { args }] of [first, second].entries()) assert.ok(texts[index + 1][0].includes(args.message), 'in order, one turn each')
  const actors = [...h.table('receipts').entries()].map(([, row]) => row).filter(row => row.sender === 'a').map(row => row.actors.map(({ subjectId }) => subjectId))
  assert.deepEqual(actors, [[MEMBER], [ADMIN], [ADMIN]])
  // The receipt no longer says that it waits.
  assert.deepEqual(RECEIPT((await send(h, b, 'a', timer(h, b), first.args)).receipt), ['accepted', false])
})

/** The line about the stop in each turn, or `undefined`. */
const linesOf = (h, agent) => {
  const turns = []
  for (const { type, data } of h.events(agent)) { if (type === 'turn/start') turns.push(undefined); if (type === 'user/message' && data.source.summary === 'The earlier order was stopped') turns[turns.length - 1] = data.content[0].text }
  return turns
}
test('a person stops and writes "do X instead" while three messages wait that are not of this plugin: every turn before theirs has the line and says that a newer message follows', async (t) => {
  for (const by of ['user', 'parent']) {
    const h = await startRealHost(t, { permissions: true }); h.request(MEMBER, 'member')
    const top = await h.session('a'), CREATE = 'create_workspace_session'
    h.play('a', [[CREATE, { operationId: 'child', child: true, title: 'A child' }]], 'done'); top.followup(message('x', BY))
    await until(() => h.answers(top, CREATE).length === 1 && top.status === 'idle')
    const a = h.agents.get(h.answers(top, CREATE)[0].sessionId)
    await works(h, a); waits(a, 'one'); a.cancel({ kind: by }, { keepInbox: true }); await idle(a); waits(a, 'two'); waits(a, 'three')
    a.followup(message('forget that, do X instead', BY)); await until(() => starts(h, a) === 5); await idle(a)
    assert.deepEqual(taken(h, a).slice(1), [['one'], ['two'], ['three'], ['forget that, do X instead']])
    const [, ...lines] = linesOf(h, a)
    for (const line of lines.slice(0, 3)) {
      assert.match(line, by === 'user' ? /^A person stopped an earlier turn here\. / : /^A session above this one stopped an earlier turn here/)
      assert.match(line, /do not take it up again.* A person has written a newer message here\. It comes after the messages that waited before it/)
    }
    assert.equal(lines[3], undefined, 'their own turn: its text is the order, and the lines are in the history')
    // The model has the line of its own turn at the end of what it reads.
    for (const { messages } of h.model.requests.filter(({ sessionId }) => sessionId === a.id).slice(1, 4)) assert.match(JSON.stringify(messages.slice(-3)), /A person has written a newer message here/)
    // Later turns are ordinary ones.
    a.followup(message('later')); await until(() => starts(h, a) === 6); await idle(a)
    assert.equal(linesOf(h, a).at(-1), undefined)
    await h.stop()
  }
})
test('the person writes only while a message that waited runs already: the turns after it say that a newer one follows', async (t) => {
  const { h, a } = await working(t)
  waits(a, 'one'); waits(a, 'two'); stop(a); await idle(a)
  h.play('a', 'done'); let wrote = false
  h.ctx.on('agent/turn-stopping', () => { if (starts(h, a) === 2 && !wrote) { wrote = true; a.followup(message('do X instead', PERSON)) } })
  a.followup(message('three')); await until(() => starts(h, a) === 5); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['one'], ['two'], ['three'], ['do X instead']])
  assert.deepEqual(linesOf(h, a).slice(1).map(line => line && /newer message here/.test(line)), [false, true, true, undefined])
})

const notes = (h, agent) => h.events(agent, 'user/message').filter(({ data }) => data.source.summary === 'The earlier order was stopped')
test('a stopped order is not taken up again: a child\'s answer starts nothing, and each turn of what waited says once that it is cancelled', async (t) => {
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
  const [, note, late] = notes(h, a); assert.equal(notes(h, a).length, 3, 'in the turn of the person, and once more in the one of the answer')
  assert.match(late.data.content[0].text, /do not take it up again.* A person has written here since the stop/)
  assert.match(note.data.content[0].text, /^A person stopped an earlier turn here\. .*do not take it up again/)
  assert.equal(ran(), 1)
  // The model has the first line in both turns.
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

// Messages that wait in a session when its Host stops or goes to sleep, on dsh's own agent loop and its log on disk.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { stoppedBy } from '../stopped.js'
import { keepWaiting, takenBy } from '../keep.js'
import * as copy from '../keep.js?copy'
import { ADMIN, admin, byPerson, createUserMessage, load, MEMBER, member, messenger } from './workain-host.mjs'

const { default: TokenMeter } = await load('@deepseek-ai/dsh-token-meter')
const { default: Compaction } = await load('@deepseek-ai/dsh-compaction-basic')

const say = (text, source = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source })
const relay = text => say(text, { kind: 'agent-message', form: 'relay', senderSessionId: 'b', ledgered: true })
const wait = (agent, ...texts) => { for (const text of texts) agent.send(relay(text), 'next-turn', false) }
const pending = agent => agent.inbox.nextTurn.map(({ content }) => content[0].text)
const count = (h, agent, type) => h.events(agent, type).length
const idle = agent => until(() => agent.status === 'idle')
/** The texts that each turn took, in order. */
const taken = (h, agent) => {
  const turns = []
  for (const { type, data } of h.events(agent)) { if (type === 'turn/start') turns.push([]); if (type === 'user/message' && ['user', 'agent-message'].includes(data.source.kind)) turns.at(-1).push(data.content[0].text) }
  return turns
}
const start = (t, options) => startRealHost(t, { tenancy: false, ...options })
/** The same Host after a stop, or after a kill, with the sessions that were in its workspace. */
async function again(t, h, { kill = false, ...options } = {}) {
  if (!kill) await h.stop()
  const next = await start(t, { ...options, home: h.copy(), attached: h.own.sessionIds })
  return { h: next, a: await next.session('a', true) }
}
/** Whether the installed dsh keeps a session's queue itself when it closes the session, as newer builds do. Seen in how it cancels at a stop. */
const keepsQueue = (seen) => (ctx) => { ctx.on('agent/created', ({ agent }) => {
  const { cancel } = agent
  agent.cancel = (cause, options) => { if (cause.kind === 'disposed') seen.push(options?.keepInbox === true); return cancel.call(agent, cause, options) }
}) }
async function working(t, options) {
  const h = await start(t, options), a = await h.session('a')
  h.play('a', FOREVER); a.followup(say('work')); await until(() => h.model.requests.length === 1)
  return { h, a }
}

test('messages in a stopped session survive many stops of the Host: once, in order, and nothing starts', async (t) => {
  let { h, a } = await working(t)
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  wait(a, 'one', 'two', 'three')
  const ids = a.inbox.nextTurn.map(({ id }) => id)
  for (let i = 1; i <= 5; i++) {
    // A kill clears nothing, so it must not add anything either.
    ({ h, a } = await again(t, h, { kill: i === 3 }))
    assert.deepEqual([a.inbox.nextTurn.map(({ id }) => id), a.status, count(h, a, 'turn/start'), stoppedBy(a.session)], [ids, 'idle', 1, 'person'], `after stop ${i}`)
  }
  a.followup(say('do X instead')); await until(() => count(h, a, 'turn/end') === 5); await idle(a)
  assert.deepEqual(taken(h, a).slice(1), [['one'], ['two'], ['three'], ['do X instead']])
  // What ran does not come back.
  ;({ h, a } = await again(t, h)); assert.deepEqual([pending(a), count(h, a, 'turn/start')], [[], 5])
})

test('after two stops each waiting message still acts for the people behind it, and its receipt counts once', async (t) => {
  const SEND = 'send_session_message', options = { tenancy: true }
  let h = await start(t, options), a = await h.session('a'), b = await h.session('b'), n = 0
  const people = () => { h.request(ADMIN, 'admin'); h.request(MEMBER, 'member') }
  const send = async (source) => {
    const before = h.answers(b, SEND).length
    h.play('b', [[SEND, { operationId: `op-${++n}`, sessionId: 'a', message: `text ${n}` }]], 'done'); b.followup(say('x', source))
    await until(() => h.answers(b, SEND).length > before && b.status === 'idle')
    return h.answers(b, SEND).at(-1)
  }
  people(); h.play('a', FOREVER); a.followup(say('work', byPerson(member))); await until(() => h.model.requests.length === 1)
  await send(byPerson(admin)); await send(byPerson(member))
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  for (let i = 0; i < 2; i++) { ({ h, a } = await again(t, h, options)); people() }
  const waiting = a.inbox.nextTurn.map(({ id }) => id)
  // The sender repeats its first call: the receipt is true, and nothing comes twice.
  b = await h.session('b', true); n = 0
  const receipt = await send(byPerson(admin))
  assert.deepEqual([receipt.status, receipt.duplicate, receipt.waiting, receipt.messageId], ['accepted', true, true, waiting[0]])
  assert.deepEqual(a.inbox.nextTurn.map(({ id }) => id), waiting)
  assert.equal(waiting.length, 2); assert.equal([...h.table('receipts').entries()].length, 2)
  for (const i of [1, 2, 3]) h.play('a', [[SEND, { operationId: `back-${i}`, sessionId: 'b', message: 'x' }]], 'done')
  a.followup(say('go on', byPerson(member))); await until(() => count(h, a, 'turn/end') === 4); await idle(a)
  const actors = [...h.table('receipts').entries()].map(([, row]) => row).filter(row => row.sender === 'a').map(row => row.actors.map(({ subjectId }) => subjectId))
  assert.deepEqual(actors, [[ADMIN], [MEMBER], [MEMBER]])
})

test('a repeated call after a stop of the Host says as long as the message waits that it does, and opens no session', async (t) => {
  const SEND = 'send_session_message'
  let h = await start(t), a = await h.session('a'), b = await h.session('b')
  const send = async (to = 'a') => {
    const before = h.answers(b, SEND).length
    h.play('b', [[SEND, { operationId: `op-${to}`, sessionId: to, message: `for ${to}` }]], 'done'); b.followup(say('x'))
    await until(() => h.answers(b, SEND).length > before && b.status === 'idle')
    const { status, duplicate, waiting, note } = h.answers(b, SEND).at(-1)
    return [status, duplicate, waiting, /somebody stopped/.test(note) ? 'stopped' : /no turn runs there now/.test(note) ? 'idle' : 'plain']
  }
  // `a` is stopped by a person. `c` works when the Host stops, and nobody stopped it.
  const c = await h.session('c')
  for (const agent of [a, c]) { h.play(agent.id, FOREVER); agent.followup(say('work')) }
  await until(() => h.model.requests.length === 2)
  for (const duplicate of [false, true]) assert.deepEqual([await send('a'), await send('c')], Array(2).fill(['accepted', duplicate, undefined, 'plain']), 'they work, so they read it by themselves')
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a); assert.deepEqual(await send('a'), ['accepted', true, true, 'stopped'])
  await h.stop()
  h = await start(t, { home: h.copy(), attached: h.own.sessionIds }); b = await h.session('b', true)
  assert.deepEqual([await send('a'), await send('c')], [['accepted', true, true, 'stopped'], ['accepted', true, true, 'idle']])
  assert.deepEqual([h.ctx.agents.get('a'), h.ctx.agents.get('c')].map(Boolean), [false, false], 'their logs were only read')
  a = await h.session('a', true); const open = await h.session('c', true)
  assert.deepEqual([await send('a'), await send('c')], [['accepted', true, true, 'stopped'], ['accepted', true, true, 'idle']], 'the same when they are open')
  for (const agent of [a, open]) { const turns = count(h, agent, 'turn/end'); agent.followup(say('go on')); await until(() => count(h, agent, 'turn/end') === turns + 2); await idle(agent) }
  assert.deepEqual([await send('a'), await send('c')], [['accepted', true, undefined, 'plain'], ['accepted', true, undefined, 'plain']], 'read')
  await h.stop()
  h = await start(t, { home: h.copy(), attached: h.own.sessionIds }); b = await h.session('b', true)
  assert.deepEqual(await send('a'), ['accepted', true, undefined, 'plain'], 'read, and not loaded')
})

test('a repeated call while the history of the recipient is compacted by hand: the message waits, and dsh starts the turn itself', async (t) => {
  const SEND = 'send_session_message', h = await start(t), a = await h.session('a'), b = await h.session('b'), done = Promise.withResolvers()
  const send = async () => {
    const before = h.answers(b, SEND).length
    h.play('b', [[SEND, { operationId: 'one', sessionId: 'a', message: 'text' }]], 'done'); b.followup(say('x'))
    await until(() => h.answers(b, SEND).length > before && b.status === 'idle'); return h.answers(b, SEND).at(-1)
  }
  // What dsh runs such a compaction in.
  const compaction = a.runMaintenance(() => done.promise); await send()
  const { waiting, note } = await send(); assert.deepEqual([a.status, waiting], ['idle', true])
  assert.match(note, /If its history is just being compacted, dsh may start that turn by itself afterwards; if dsh was restarted, a person starts it\. In both cases it is not yours to start/)
  done.resolve(); await compaction; await until(() => count(h, a, 'turn/end') === 1); await idle(a)
  assert.deepEqual([taken(h, a).length, (await send()).waiting], [1, undefined], 'read without anybody doing something')
})

/** A member's message waits in session `a` on a Host that was started again, and `a` is not open. `reads` lists whose log was read, `during` runs after a read. */
async function waitingUnopened(t, after) {
  const SEND = 'send_session_message', LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' } }, files = more => ({ 'agent-policy.json': { version: 1, ...LISTED, ...more } })
  let h = await start(t, { tenancy: true, files: files() }); h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  const call = async (operationId = 'one') => {
    const b = h.ctx.agents.get('b'), before = h.answers(b, SEND).length
    h.play('b', [[SEND, { operationId, sessionId: 'a', message: 'text' }]], 'done'); b.followup(say('x', byPerson(member)))
    await until(() => h.answers(b, SEND).length > before && b.status === 'idle'); return h.answers(b, SEND).at(-1)
  }
  const a = await h.session('a'); await h.session('b')
  h.play('a', FOREVER); a.followup(say('work', byPerson(admin))); await until(() => h.model.requests.length === 1)
  const { messageId } = await call(); await h.stop()
  h = await start(t, { tenancy: true, files: files(after), home: h.copy(), attached: h.own.sessionIds }); h.request(ADMIN, 'admin'); if (!after) h.request(MEMBER, 'member')
  const f = { h, call, messageId, reads: [], during() {}, stopMember: () => { h.policy({ ...LISTED, stoppedPeople: [MEMBER] }) } }
  const { sessionQuery } = h.ctx, { observeSession } = sessionQuery
  sessionQuery.observeSession = async function (id, ...rest) { const seen = await observeSession.call(this, id, ...rest); f.reads.push(id); f.during(); return seen }
  await h.session('b', true); return f
}
const saysNothing = (answer, code) => { assert.match(answer.refused, code); assert.doesNotMatch(JSON.stringify(answer), /waiting|messageId/) }

test('a repeated call about a session that was archived meanwhile is refused, and its log is not read', async (t) => {
  const f = await waitingUnopened(t), first = await f.call()
  assert.deepEqual([first.messageId, first.duplicate, first.waiting, f.h.ctx.agents.get('a'), f.reads], [f.messageId, true, true, undefined, ['a']])
  f.h.archived.push('a'); f.reads.length = 0
  saysNothing(await f.call(), /target-archived/); assert.deepEqual(f.reads, [])
})

test('a repeated call of a person who was stopped meanwhile gets the same answer as a new one, and no log is read', async (t) => {
  const f = await waitingUnopened(t, { stoppedPeople: [MEMBER] }), known = await f.call()
  saysNothing(known, /person|stopped/i); assert.deepEqual([await f.call('never-sent'), f.reads], [known, []])
})

for (const [what, change, code] of [
  ['the session is archived', (f) => { f.h.archived.push('a') }, /target-archived/],
  ['the person is stopped', (f) => { f.stopMember() }, /person|stopped/i],
]) test(`${what} while a repeated call reads its log: refused, and nothing is said about the message`, async (t) => {
  const f = await waitingUnopened(t); let done = false
  f.during = () => { if (!done) { done = true; change(f) } }
  saysNothing(await f.call(), code); assert.deepEqual(f.reads, ['a'])
})

test('a queue that is full stays exactly full', async (t) => {
  let h = await start(t), a = await h.session('a'), b
  a.followup(say('work')); await until(() => count(h, a, 'turn/end') === 1); await idle(a)
  const texts = Array.from({ length: 16 }, (_, i) => `message ${i}`); wait(a, ...texts.slice(0, 15))
  for (let i = 0; i < 2; i++) ({ h, a } = await again(t, h))
  assert.deepEqual(pending(a), texts.slice(0, 15)); wait(a, texts[15])
  ;({ h, a } = await again(t, h)); assert.deepEqual(pending(a), texts)
  b = await h.session('b')
  h.play('b', [['send_session_message', { operationId: 'one-more', sessionId: 'a', message: 'x' }]], 'done'); b.followup(say('x'))
  await until(() => h.answers(b, 'send_session_message').length === 1); assert.match(h.answers(b, 'send_session_message')[0].refused, /target-inbox-full/)
})

test('a session that works at the stop keeps what waited, but not the message that its turn had taken', async (t) => {
  let { h, a } = await working(t)
  a.followup(relay('taken')); a.followup(relay('waits'))
  const waiting = h.model.requests.length
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  h.play('a', FOREVER); a.followup(relay('last')); await until(() => h.model.requests.length === waiting + 1)
  ;({ h, a } = await again(t, h))
  assert.deepEqual([pending(a), a.status, taken(h, a)], [['waits', 'last'], 'idle', [['work'], ['taken']]])
  assert.equal(h.events(a, 'turn/end').at(-1).data.reason.reason.kind, 'disposed')
})

/** Other code of dsh or of a plugin that makes a turn wait at this place until it is cut, as long as `h.on` is set. */
const cut = (signal, h) => { h.asked = true; return new Promise((_, reject) => { signal.addEventListener('abort', () => { reject(signal.reason) }) }) }
const PLACES = {
  'while the prompt is built': (ctx, h) => { const { assemble } = ctx.systemPrompt; ctx.systemPrompt.assemble = function (context) { return h.on ? cut(context.signal, h) : assemble.call(this, context) } },
  'in the check of a plugin that comes before this one': (ctx, h) => { ctx.on('agent/pre-step', ({ signal }, next) => h.on ? cut(signal, h) : next()) },
  'in the check of a plugin that comes after this one': (ctx, h) => { ctx.on('agent/pre-step', async ({ signal }, next) => { const decision = await next(); if (h.on) await cut(signal, h); return decision }, { prepend: true }) },
  'while the request is prepared': (ctx, h) => { const { prepareCall } = ctx.llm; ctx.llm.prepareCall = function (config, signal) { return h.on ? cut(signal, h) : prepareCall.call(this, config, signal) } },
}
for (const [where, put] of Object.entries(PLACES)) test(`a turn that is cut ${where}: the message goes back to the front, starts nothing, and is read once`, async (t) => {
  const hold = { on: true }, options = { mount: ctx => put(ctx, hold) }
  let h = await start(t, options), a = await h.session('a')
  a.followup(relay('taken')); wait(a, 'waits')
  // The stop button, then a stop of the Host, then one with the plugin unloaded first.
  await until(() => hold.asked); a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  await new Promise(resolve => { setTimeout(resolve, 50) })
  assert.deepEqual([pending(a), a.status, count(h, a, 'turn/start'), stoppedBy(a.session)], [['taken', 'waits'], 'idle', 1, 'person'])
  for (const first of [false, true]) {
    hold.asked = false; a.followup(relay('last')); await until(() => hold.asked)
    if (first) await h.plugin.dispose()
    ;({ h, a } = await again(t, h, options))
    assert.deepEqual([pending(a), a.status], [['taken', 'waits', ...first ? ['last', 'last'] : ['last']], 'idle'])
  }
  hold.on = false; const turns = count(h, a, 'turn/end'); a.followup(say('go on')); await until(() => count(h, a, 'turn/end') === turns + 5); await idle(a)
  assert.deepEqual(taken(h, a).filter(turn => turn.length > 0), [['taken'], ['waits'], ['last'], ['last'], ['go on']])
})

/**
 * dsh's own compaction. It runs at the start of a turn that follows a long one, and dsh writes its summary into the log before the
 * message that this turn took. The turn then waits until it is cut, as long as `hold.on` is set.
 */
const compacting = hold => async (ctx) => {
  const { resolveModelInfo } = ctx.llm
  ctx.llm.resolveModelInfo = async function (...args) { return { ...await resolveModelInfo.apply(this, args), context: { contextWindow: 40000 } } }
  await ctx.plugin(TokenMeter, {}); await ctx.plugin(Compaction, { thresholdRatio: 0.5, headroomTokens: 100, retainTokens: 1, maxTokens: 100 })
  PLACES['while the request is prepared'](ctx, hold)
}
for (const stop of ['the stop button', 'a stop of the Host']) test(`a compaction at the start of the turn, then ${stop}: the message is back in the queue once`, async (t) => {
  const hold = {}, options = { mount: compacting(hold) }
  let h = await start(t, options), a = await h.session('a')
  a.followup(say('long '.repeat(20000))); await until(() => count(h, a, 'turn/end') === 1); await idle(a)
  h.play('a', 'the summary'); hold.on = true; a.followup(relay('taken')); wait(a, 'waits'); await until(() => hold.asked)
  const last = h.events(a, 'user/message').at(-1)
  assert.deepEqual([count(h, a, 'compaction/summary'), last.surfaceOp?.op], [1, 'replace'], `the summary is there, the message is not: ${h.logs.slice(-3)}`)
  if (stop === 'the stop button') { a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a); assert.deepEqual(pending(a), ['taken', 'waits']) }
  ;({ h, a } = await again(t, h, options)); assert.deepEqual([pending(a), a.status], [['taken', 'waits'], 'idle'])
  hold.on = false; const turns = count(h, a, 'turn/end'); a.followup(say('go on')); await until(() => count(h, a, 'turn/end') === turns + 3); await idle(a)
  assert.deepEqual(taken(h, a).filter(turn => turn.length > 0).slice(1), [['taken'], ['waits'], ['go on']])
})

test('a compaction at the start of the turn, then an archive with a stop: the message does not come back, also after a start of the Host', async (t) => {
  const hold = {}, options = { mount: compacting(hold) }
  let h = await start(t, options), a = await h.session('a')
  a.followup(say('long '.repeat(20000))); await until(() => count(h, a, 'turn/end') === 1); await idle(a)
  h.play('a', 'the summary'); hold.on = true; a.followup(relay('taken')); await until(() => hold.asked); assert.equal(count(h, a, 'compaction/summary'), 1)
  h.archived.push('a'); a.cancel({ kind: 'user' }); await idle(a); assert.deepEqual([a.inbox.nextStep.length, pending(a)], [0, []])
  hold.on = false; ({ h, a } = await again(t, h, options)); assert.deepEqual([a.inbox.nextStep.length, pending(a), a.status], [0, [], 'idle'])
})

test('what is in the history does not come back, and of a later step only what that step had taken', async (t) => {
  const hold = {}, options = { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }
  let h = await start(t, options), a = await h.session('a')
  // The model has the message and has not answered yet.
  h.play('a', FOREVER); a.followup(relay('read')); await until(() => h.model.requests.length === 1)
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a); assert.deepEqual(pending(a), [])
  // Another plugin drops one message from the first step. The second step takes one more and is cut.
  h.ctx.on('agent/pre-step', async (_, next) => { const decision = await next(); return { ...decision, messages: decision.messages.filter(({ content }) => content?.[0]?.text !== 'dropped') } })
  h.play('a', [['bash', { command: 'true', description: 'x' }]])
  a.send(relay('dropped'), 'next-step', false); a.followup(relay('first'))
  await until(() => h.events(a, 'user/message').some(({ data }) => data.content[0].text === 'first')); hold.on = true; a.send(relay('second'), 'next-step', false)
  await until(() => hold.asked); a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([a.inbox.nextStep.map(({ content }) => content[0].text), pending(a)], [['second'], []])
  ;({ h, a } = await again(t, h, options)); assert.deepEqual([...a.inbox.nextStep.map(({ content }) => content[0].text), ...pending(a)], ['second'])
})

test('a turn that a plugin refuses, or one that a kill ends, puts nothing back', async (t) => {
  const hold = {}, options = { mount: (ctx) => { PLACES['while the prompt is built'](ctx, hold); ctx.on('agent/pre-step', (_, next) => hold.refuse ? Promise.resolve({ kind: 'reject' }) : next()) } }
  let h = await start(t, options), a = await h.session('a')
  hold.refuse = true; a.followup(relay('refused')); await until(() => count(h, a, 'turn/end') === 1); await idle(a); assert.deepEqual(pending(a), [])
  // The next Host ends the open turn in the log. What it had taken is lost, as before this plugin (README).
  Object.assign(hold, { refuse: false, on: true }); a.followup(relay('taken')); wait(a, 'waits'); await until(() => hold.asked); await h.ctx.sessions.flush(a.session)
  ;({ h, a } = await again(t, h, { ...options, kill: true })); assert.deepEqual([pending(a), a.status], [['waits'], 'idle'])
})

test('the plugin loaded twice puts a message back once', async (t) => {
  const hold = { on: true }; let h = await start(t, { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }), a = await h.session('a')
  await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin
  a.followup(relay('taken')); await until(() => hold.asked); a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([pending(a), count(h, a, 'agent/inbox/spliced')], [['taken'], 3])
})

test('after a reload of the plugin a turn that had taken two messages: each is back once, in its own queue', async (t) => {
  const hold = { on: true }, options = { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }
  let h = await start(t, options), a = await h.session('a')
  await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin
  a.send(relay('for the step'), 'next-step', false); a.followup(relay('for the turn')); await until(() => hold.asked)
  const both = () => [a.inbox.nextStep.map(({ content }) => content[0].text), pending(a)]
  assert.deepEqual(both(), [[], []], 'the turn has taken both')
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a); assert.deepEqual(both(), [['for the step'], ['for the turn']])
  // Again at a stop of the Host, where each copy of the plugin hears that the queue is cleared.
  ;({ h, a } = await again(t, h, options)); assert.deepEqual(both().flat().sort(), ['for the step', 'for the turn'])
})

test('what is noted of one turn does not count for the next one', async (t) => {
  // This plugin ended the first turn itself. The second one starts right after it, and another plugin refuses it.
  const seen = [], h = await start(t, { mount: (ctx) => { ctx.on('agent/pre-step', ({ agent, turn }, next) => {
    if (!seen.includes(turn)) seen.push(turn)
    if (turn !== seen[0]) return Promise.resolve({ kind: 'reject' })
    takenBy(agent, turn).ended = true; return next()
  }) } }), a = await h.session('a')
  wait(a, 'first'); a.followup(relay('refused')); await until(() => count(h, a, 'turn/end') === 2); await idle(a)
  assert.deepEqual([seen.length, pending(a)], [2, []])
})

test('two copies of the code, as after an update without a new start, know the same: what one withheld the other does not put back', async (t) => {
  const hold = { on: true }, h = await start(t, { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }), a = await h.session('a')
  assert.notEqual(copy.keepWaiting, keepWaiting); copy.keepWaiting(h.ctx)
  a.send(relay('read later'), 'next-step', false); a.followup(relay('withheld')); await until(() => hold.asked)
  const { turn } = h.events(a, 'turn/start').at(-1).data, note = takenBy(a, turn)
  assert.equal(note.messages.length, 2, 'each noted once'); note.withheld.add(note.messages.find(({ content }) => content[0].text === 'withheld').id)
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([a.inbox.nextStep.map(({ content }) => content[0].text), pending(a)], [['read later'], []])
})

test('a message that somebody else has put back already is not put back again, and the others of that turn still are', async (t) => {
  const hold = { on: true }, h = await start(t, { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }), a = await h.session('a'), first = relay('first')
  a.send(first, 'next-step', false); a.send(relay('second'), 'next-step', false); a.followup(relay('start')); await until(() => hold.asked)
  assert.deepEqual([a.inbox.nextStep.length, pending(a)], [0, []], 'the turn has taken all three')
  a.send(first, 'next-step', false); a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([a.inbox.nextStep.map(({ content }) => content[0].text).sort(), pending(a)], [['first', 'second'], ['start']])
})

test('a cut turn in which only a person wrote is left to dsh', async (t) => {
  const hold = { on: true }, h = await start(t, { mount: ctx => PLACES['while the prompt is built'](ctx, hold) }), a = await h.session('a')
  a.followup(say('of a person')); await until(() => hold.asked); a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([pending(a), a.inbox.nextStep.length], [[], 0])
  // With a message of a session in the same turn the person's own one comes back too.
  hold.asked = false; a.send(relay('of a session'), 'next-step', false); a.followup(say('of a person')); await until(() => hold.asked)
  a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a)
  assert.deepEqual([a.inbox.nextStep.map(({ content }) => content[0].text), pending(a)], [['of a session'], ['of a person']])
})

test('what a person removed and what an archive with a stop dropped does not come back', async (t) => {
  let { h, a } = await working(t)
  wait(a, 'dropped'); a.cancel({ kind: 'user' }); await idle(a)
  wait(a, 'removed', 'stays'); a.inbox.remove(a.inbox.nextTurn[0].id)
  ;({ h, a } = await again(t, h)); assert.deepEqual(pending(a), ['stays'])
  // The last one of a queue: in the log this looks like the end of a session.
  a.inbox.remove(a.inbox.nextTurn[0].id); assert.deepEqual(pending(a), [])
  ;({ h, a } = await again(t, h)); assert.deepEqual(pending(a), [])
})

test('an archived session keeps its messages, and none of them runs', async (t) => {
  let h = await start(t), a = await h.session('a')
  wait(a, 'waits'); h.archived.push('a')
  ;({ h, a } = await again(t, h)); assert.deepEqual([pending(a), count(h, a, 'turn/start')], [['waits'], 0])
})

test('messages of others are left to dsh', async (t) => {
  const seen = []
  let h = await start(t, { mount: keepsQueue(seen) }), a = await h.session('a')
  a.send(say('of a person'), 'next-turn', false); wait(a, 'waits'); a.send(say('of another plugin', { kind: 'agent-message', form: 'relay', senderSessionId: 'b' }), 'next-turn', false)
  ;({ h, a } = await again(t, h)); assert.equal(seen.length, 1)
  assert.deepEqual(pending(a), seen[0] ? ['of a person', 'waits', 'of another plugin'] : ['waits'])
})

for (const [when, change] of Object.entries({
  'is unloaded before the sessions': async (h) => { await h.plugin.dispose() },
  'was loaded again': async (h) => { for (let i = 0; i < 2; i++) { await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin } },
})) test(`the same if the plugin ${when}`, async (t) => {
  let h = await start(t), a = await h.session('a')
  wait(a, 'one', 'two'); await change(h); assert.deepEqual(pending(a), ['one', 'two'], 'it alone changes nothing')
  const { logs } = h
  ;({ h, a } = await again(t, h)); assert.deepEqual(pending(a), ['one', 'two'])
  // dsh refuses the same message a second time, and says so only in the log.
  assert.deepEqual(logs.filter(line => /already pending/.test(line)), [])
})

test('a session that was open before the plugin was loaded for the first time keeps its messages too', async (t) => {
  let early
  const agentOptions = { provider: 'played', model: 'played' }
  let h = await start(t, { mount: async (ctx) => { early = (await ctx.agents.create({ sessionId: 'a', agentOptions })).agent } })
  h.own.sessionIds.push('a'); wait(early, 'one', 'two')
  const next = await again(t, h); assert.deepEqual(pending(next.a), ['one', 'two'])
})

test('a dsh that keeps the queue itself: nothing is put in again', async (t) => {
  let h = await start(t, { mount: (ctx) => { ctx.on('agent/created', ({ agent }) => { const { cancel } = agent; agent.cancel = (cause, options) => cancel.call(agent, cause, cause.kind === 'disposed' ? { ...options, keepInbox: true } : options) }) } }), a = await h.session('a')
  wait(a, 'one', 'two')
  ;({ h, a } = await again(t, h)); assert.deepEqual([pending(a), count(h, a, 'agent/inbox/spliced')], [['one', 'two'], 2])
})

test('a dsh without the signal: nothing is put back, and the log says it once', async (t) => {
  const LINE = /does not show when it closes a session/, seen = []
  let h = await start(t, { mount: (ctx) => { keepsQueue(seen)(ctx); ctx.on('agent/created', ({ agent }) => { delete agent.lifetimeSignal }) } }), a = await h.session('a'); await h.session('b')
  wait(a, 'one'); assert.equal(h.logs.filter(line => LINE.test(line)).length, 1)
  ;({ h, a } = await again(t, h)); assert.equal(seen.length, 2)
  assert.deepEqual(pending(a), seen[0] ? ['one'] : [], 'as this dsh leaves it'); assert.ok(!h.logs.some(line => LINE.test(line)))
})

for (const [what, meta, kept] of [['an ordinary session', {}, ['waits']], ['a subagent', { origin: 'subagent' }, []]]) test(`${what}: closed on purpose its queue ends, and at a stop of the Host ${kept.length ? 'it stays' : 'it ends too'}`, async (t) => {
  const agentOptions = { provider: 'played', model: 'played' }
  const h = await start(t), open = id => h.ctx.agents.resume({ resumeSessionId: id, agentOptions })
  for (const id of ['c', 'e']) {
    const { agent, dispose } = await h.ctx.agents.create({ sessionId: id, agentOptions, meta })
    wait(agent, 'waits')
    if (id === 'c') await dispose()
  }
  const closed = await open('c'); assert.deepEqual(pending(closed.agent), [])
  await h.stop()
  const next = await start(t, { home: h.copy() })
  assert.deepEqual(pending((await next.ctx.agents.resume({ resumeSessionId: 'e', agentOptions })).agent), kept)
})

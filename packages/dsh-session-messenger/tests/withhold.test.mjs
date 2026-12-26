// A message that waited, when the people behind it lost their access meanwhile. On dsh's own agent loop and an organization's Host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startRealHost, until } from './real-host.mjs'
import { keepWaiting } from '../keep.js'
import { withholdMessages } from '../withhold.js'
import { stoppedBy } from '../stopped.js'
import { ADMIN, admin, byPerson, createUserMessage, MEMBER, member, ORG } from './workain-host.mjs'
// After the host, whose resolver finds zod in the installed dsh.
const { createAccess } = await import('../access.js')
const { DEFAULT_POLICY } = await import('../policy-file.js')

const SEND = 'send_session_message', LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' } }, DAY = 24 * 60 * 60 * 1000
const say = (text, source = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source })
const idle = agent => until(() => agent.status === 'idle')
const ends = (h, agent) => h.events(agent, 'turn/end').length
/** What the model got in each turn of messages of people and sessions. */
const read = (h, agent) => h.events(agent, 'user/message').filter(({ data }) => ['user', 'agent-message'].includes(data.source.kind)).map(({ data }) => data.content[0].text)
let n = 0
async function send(h, from, source, message, args = {}) {
  const before = h.answers(from, SEND).length, call = { operationId: `op-${++n}`, sessionId: 'a', message, ...args }
  h.play(from.id, [[SEND, call]], 'done'); from.followup(say('x', source))
  await until(() => h.answers(from, SEND).length > before && from.status === 'idle')
  return { receipt: h.answers(from, SEND).at(-1), call }
}
/** Session `a` was stopped, and messages for the admin and for the member wait there. Then the Host stops and starts with this policy. */
async function waiting(t, { policy = LISTED, before = LISTED, files = {}, known = [], more = [] } = {}) {
  const old = await startRealHost(t, { files: { 'agent-policy.json': { version: 1, ...before } } }); old.request(ADMIN, 'admin'); old.request(MEMBER, 'member')
  const a = await old.session('a'), b = await old.session('b')
  a.followup(say('work', byPerson(admin))); await until(() => ends(old, a) === 1)
  a.session.append('turn/start', { turn: 2 }); a.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  const timer = { kind: 'schedule', setBy: [{ sessionId: 'b', turn: 1 }] }
  // Without a person in the turn the message does not start the session.
  await send(old, b, byPerson(member), 'SECRET zero', { sessionId: 'c-unknown' })
  const first = await send(old, b, timer, 'SECRET one')
  assert.equal(first.receipt.waiting, true)
  for (const text of more) await send(old, b, timer, text)
  await old.stop()
  const h = await startRealHost(t, { home: old.copy(), attached: old.own.sessionIds, files: { ...(policy ? { 'agent-policy.json': { version: 1, ...policy } } : {}), ...files } })
  for (const [id, role] of known) h.request(id, role)
  return { h, a: await h.session('a', true), first }
}
const WITHHELD = /^A message from session b was withheld, because somebody it was sent for may no longer write/, UNCHECKED = /^A message from session b could not be checked and was withheld\..*ask that session to send it again/
const wake = async (h, a) => { const before = ends(h, a); a.followup(say('go on', byPerson(admin))); await until(() => ends(h, a) === before + 2); await idle(a) }

for (const [what, options, line] of [
  ['may still write there', {}, null],
  ['was stopped', { policy: { ...LISTED, stoppedPeople: [MEMBER] } }, WITHHELD],
  ['is not a member any more', { policy: { members: { [ADMIN]: 'admin' } } }, WITHHELD],
  ['was not here for long', { files: { 'last-seen.json': { v: 1, ws: '3', since: Date.now() - 90 * DAY, seen: { [MEMBER]: Date.now() - 90 * DAY } } } }, null],
]) test(`the sender's person ${what}: the text ${line ? 'is withheld' : 'arrives'}, and the person's own message comes before it`, async (t) => {
  const { h, a, first } = await waiting(t, options), start = Date.now()
  await wake(h, a)
  const [, own, message] = read(h, a)
  if (line) { assert.match(message, line); assert.ok(!message.includes('SECRET')) } else assert.match(message, /SECRET one/)
  assert.equal(own, 'go on'); assert.ok(Date.now() - start < 5000, 'nothing to wait for')
  assert.ok(!h.model.requests.some(({ messages }) => line && JSON.stringify(messages).includes('SECRET')))
  const row = [...h.table('receipts').entries()].map(([, value]) => value).find(({ messageId }) => messageId === first.receipt.messageId)
  assert.equal(row.status, line ? 'rejected' : 'accepted')
})

test('a Host that does not know the people yet waits for them, and only a turn with a session message does', async (t) => {
  const { h, a } = await waiting(t, { before: {}, policy: null })
  a.followup(say('go on', byPerson(admin)))
  await new Promise(resolve => { setTimeout(resolve, 700) })
  assert.deepEqual([a.status, read(h, a).slice(1)], ['running', ['go on']], 'the person does not wait for this')
  const c = await h.session('c'); c.followup(say('hello', byPerson(admin))); await until(() => ends(h, c) === 1); assert.equal(read(h, a).length, 2, 'the other one still waits')
  h.request(MEMBER, 'member'); await until(() => read(h, a).length === 3)
  assert.match(read(h, a)[2], /SECRET one/)
})

const short = text => /SECRET \w+/.exec(text)?.[0] ?? text
const pending = ({ inbox }) => [inbox.nextStep, inbox.nextTurn].map(list => list.map(({ content }) => short(content[0].text)))
/** From now on the list of the organization's sessions does not have session `a`. @returns the function that ends this. */
function hold(h, scope = now => ({ sessionIds: ['other'], fetchedAtMs: now })) {
  // The real store and policy, with the list that org-scope publishes while it still reads the sessions.
  const store = h.ctx.tenantScope, put = store.put.bind(store), base = { tenantId: ORG, workspaceIds: [], roles: {} }
  store.put = () => {}; put({ ...base, ...scope(Date.now()) })
  return () => put({ ...base, sessionIds: ['a', 'b'], fetchedAtMs: Date.now() })
}
/** Wake `a` and wait until its turn has taken something. */
const begin = async (h, a, text) => { const turns = h.events(a, 'turn/start').length; a.followup(say(text, byPerson(admin))); await until(() => h.events(a, 'turn/start').length > turns && a.inbox.nextStep.length === 0); await new Promise(resolve => { setTimeout(resolve, 100) }); assert.equal(a.status, 'running') }
const press = async (a) => { a.cancel({ kind: 'user' }, { keepInbox: true }); await idle(a) }
/** The Host after a stop. */
async function restart(t, h) {
  await h.stop()
  const next = await startRealHost(t, { home: h.copy(), attached: h.own.sessionIds })
  return { h: next, a: await next.session('a', true) }
}

test('a stop while the turn waits: what it had taken goes back to the front, as often as it happens, and is read once', async (t) => {
  let { h, a } = await waiting(t, { more: ['SECRET two'] })
  const queue = ['SECRET one', 'SECRET two']
  hold(h)
  for (const text of ['go on', 'and now', 'again']) {
    // The person's message has its turn, and the one after it waits.
    await begin(h, a, text); assert.equal(read(h, a).at(-1), text); await press(a)
    assert.deepEqual([pending(a), a.status, stoppedBy(a.session)], [[[], queue], 'idle', 'person'])
  }
  // At a stop of the Host too.
  for (let i = 0; i < 2; i++) {
    await begin(h, a, 'and then'); ({ h, a } = await restart(t, h))
    assert.deepEqual([pending(a), a.status], [[[], queue], 'idle']); hold(h)
  }
  ;({ h, a } = await restart(t, h))
  // The turn of the message acts for the people behind it, as if nothing had happened.
  h.play('a', 'done', [[SEND, { operationId: 'back', sessionId: 'b', message: 'x' }]], 'done')
  const before = ends(h, a); a.followup(say('go on', byPerson(admin))); await until(() => ends(h, a) === before + 3); await idle(a)
  assert.deepEqual(read(h, a).slice(1).map(short), ['go on', 'and now', 'again', 'and then', 'and then', 'go on', 'SECRET one', 'SECRET two'])
  const row = [...h.table('receipts').entries()].map(([, value]) => value).find(({ sender }) => sender === 'a')
  assert.deepEqual(row.actors.map(({ subjectId }) => subjectId), [MEMBER])
  ;({ h, a } = await restart(t, h)); assert.deepEqual(pending(a), [[], []], 'what was read does not come back')
})

test("a person's own message that the turn had taken with it goes back too, each to its own queue", async (t) => {
  let { h, a } = await waiting(t)
  // The person writes into the next step (steer), so the same turn takes that and the first message that waits.
  const steer = async (text) => { const turns = h.events(a, 'turn/start').length; a.steer(say(text, byPerson(admin))); await until(() => h.events(a, 'turn/start').length > turns && a.inbox.nextStep.length === 0); await new Promise(resolve => { setTimeout(resolve, 100) }); assert.equal(a.status, 'running') }
  hold(h)
  // One of another plugin stays lost as before: it looks itself whether its prompt ran.
  a.send(say('of a timer', { kind: 'schedule' }), 'next-step', false)
  await steer('mine'); await press(a); assert.deepEqual(pending(a), [['mine'], ['SECRET one']])
  await steer('more'); ({ h, a } = await restart(t, h)); assert.deepEqual(pending(a), [['mine', 'more'], ['SECRET one']])
})

test('an archive that stops the session drops what the turn had taken, like the rest of the queue', async (t) => {
  const { h, a } = await waiting(t)
  // What dsh does: first the archive, then the stop.
  hold(h); await begin(h, a, 'go on'); h.archived.push('a'); a.cancel({ kind: 'user' }); await idle(a)
  assert.deepEqual(pending(a), [[], []])
})

test('the plugin is unloaded first, and then the Host stops: nothing that the turn had taken is lost', async (t) => {
  let { h, a } = await waiting(t)
  hold(h); await begin(h, a, 'go on'); await h.plugin.dispose(); await new Promise(resolve => { setTimeout(resolve, 300) })
  assert.equal(a.status, 'running')
  ;({ h, a } = await restart(t, h)); assert.deepEqual(pending(a), [[], ['SECRET one']])
})

for (const [what, scope] of [
  ['does not have this session in its list', now => ({ sessionIds: ['other'], fetchedAtMs: now })],
  ['has only an old list', now => ({ sessionIds: ['a', 'b'], fetchedAtMs: now - DAY })],
]) test(`a Host that ${what} yet takes nobody for refused: the turn waits, and the text arrives`, async (t) => {
  const { h, a, first } = await waiting(t), release = hold(h, scope)
  a.followup(say('go on', byPerson(admin)))
  await new Promise(resolve => { setTimeout(resolve, 700) })
  assert.deepEqual([a.status, read(h, a).slice(1)], ['running', ['go on']], 'the person does not wait for this')
  release()
  await until(() => read(h, a).length === 3); await idle(a)
  assert.match(read(h, a)[2], /SECRET one/)
  assert.equal([...h.table('receipts').entries()].map(([, value]) => value).find(({ messageId }) => messageId === first.receipt.messageId).status, 'accepted')
})

/** The listener alone, with a standing for each message. */
function listener(states, wait = 60, starting = wait, onRefused) {
  const asked = [], refused = [], logs = [], back = []
  let run
  // An agent that does what dsh's does with its queue and its log: take, end the turn, and only then be idle.
  const events = [], listeners = {}, emit = (type, payload) => { for (const listen of listeners[type] ?? []) listen(payload) }
  const agent = { id: 'a', ctx: { get: () => ({ archivedSessionIds: [] }), on: (type, listen) => { (listeners[type] ??= []).push(listen) } }, session: { snapshotEvents: () => events }, inbox: { nextTurn: [], nextStep: [], splice: (...args) => { back.push(args) } }, lifetimeSignal: new AbortController().signal }
  keepWaiting({ agents: { list: () => [agent] }, on() {} })
  const unload = withholdMessages({ on: (_, listen) => { run = listen; return () => {} }, logger: { warn: line => logs.push(line) } }, { wait, starting, freezeMessage: value => value, refused: async (id) => { refused.push(id); await onRefused?.(id) },
    access: { standing: (sessionId, id) => { asked.push(id); return states[id] } } })
  return { asked, refused, logs, back, agent, unload, run: async (messages, signal = new AbortController().signal, next = { kind: 'enter', messages }) => {
    const steps = messages.slice(0, -1), last = messages.slice(-1)
    events.push({ type: 'turn/start', data: { turn: 1 } })
    for (const [target, { length }] of [['next-step', steps], ['next-turn', last]]) if (length > 0) events.push({ type: 'agent/inbox/spliced', data: { target, start: 0, removedCount: length, inserted: [] } })
    for (const message of messages) emit('agent/inbox/claimed', { message, turn: 1 })
    let decision
    try { return decision = await run({ agent, turn: 1, messages, step: 1, signal }, async () => next) } finally {
      if (decision?.kind === 'enter') for (const message of decision.messages) events.push({ type: 'user/message', data: message })
      events.push({ type: 'turn/end', data: { turn: 1, reason: signal.aborted ? { kind: 'aborted', reason: signal.reason } : { kind: decision?.kind === 'reject' ? 'blocked' : 'completed' } } })
      emit('agent/status', { agent, status: 'idle' })
    }
  } }
}
const relay = id => ({ id, source: { kind: 'agent-message', senderSessionId: 'b', ledgered: true, mayOpen: true }, content: [{ type: 'text', text: `SECRET ${id}` }] })

test('only the affected message is withheld; the order, the others and their sources stay', async () => {
  const l = listener({ one: { state: 'ok' }, two: { state: 'gone', final: true }, three: { state: 'unknown', final: true } })
  const person = { id: 'person', source: { kind: 'user' }, content: [{ type: 'text', text: 'mine' }] }, messages = [relay('one'), relay('two'), person, relay('three')]
  const { messages: out } = await l.run(messages)
  assert.deepEqual(out.map(({ id }) => id), ['one', 'two', 'person', 'three'])
  assert.deepEqual([out[0], out[2]], [messages[0], person])
  assert.match(out[1].content[0].text, WITHHELD); assert.match(out[3].content[0].text, UNCHECKED)
  assert.deepEqual(out[1].source, { kind: 'agent-message', senderSessionId: 'b', ledgered: true, withheld: true })
  assert.deepEqual(l.refused, ['two', 'three']); assert.ok(!JSON.stringify(l.logs).includes('SECRET'))
  const before = l.asked.length; await l.run([person]); assert.equal(l.asked.length, before, 'nothing is looked up for a person')
})

test('who stays unknown is waited for once, not for every message', async () => {
  const states = { one: { state: 'unknown' }, two: { state: 'unknown' } }, l = listener(states), start = performance.now()
  const { messages } = await l.run([relay('one')]), first = performance.now() - start
  assert.ok(first >= 55); assert.match(messages[0].content[0].text, UNCHECKED)
  const before = l.asked.length, second = await l.run([relay('two')]); assert.equal(l.asked.length, before + 1)
  assert.match(second.messages[0].content[0].text, UNCHECKED); assert.deepEqual(l.refused, ['one', 'two'])
  // Only the waiting is left out: each message is looked up, and who is known by now is known.
  states.two = { state: 'ok' }; const later = [relay('two')]; assert.deepEqual((await l.run(later)).messages, later)
})

test('while the Host is still starting, a turn waits longer, also after a person was waited for in vain', async () => {
  const states = { one: { state: 'unknown' }, two: { state: 'unknown', starting: true } }, l = listener(states, 30, 60000)
  await l.run([relay('one')]); assert.deepEqual(l.refused, ['one'])
  setTimeout(() => { states.two = { state: 'ok' } }, 250)
  const good = [relay('two')]; assert.deepEqual((await l.run(good)).messages, good); assert.deepEqual(l.refused, ['one'])
  // It does not wait for ever, and the next one does not wait again.
  const late = listener({ one: states.one, two: { state: 'unknown', starting: true } }, 60000, 30), start = performance.now()
  assert.match((await late.run([relay('two')])).messages[0].content[0].text, UNCHECKED); assert.ok(performance.now() - start >= 25)
  const before = late.asked.length; await late.run([relay('two')]); assert.equal(late.asked.length, before + 1)
})

test('while one message has to wait, the people behind another one lose their access', async () => {
  const states = { one: { state: 'ok' }, two: { state: 'unknown', starting: true }, three: { state: 'ok' } }
  // And another one while the ledger notes that.
  const l = listener(states, 60000, 60000, (id) => { if (id === 'one') states.three = { state: 'gone', final: true } })
  setTimeout(() => { states.one = { state: 'gone', final: true }; states.two = { state: 'ok' } }, 100)
  const { messages } = await l.run([relay('one'), relay('two'), relay('three')])
  assert.deepEqual(messages.map(({ content }) => WITHHELD.test(content[0].text)), [true, false, true]); assert.deepEqual(l.refused, ['one', 'three'])
})

test('a step that another plugin refuses stays refused, and nobody is asked about its messages', async () => {
  const l = listener({ one: { state: 'unknown' } }), refusal = { kind: 'reject', reason: 'x' }
  assert.equal(await l.run([relay('one')], undefined, refusal), refusal); assert.deepEqual([l.asked, l.refused], [[], []])
})

test('the receipt of a withheld message cannot be written: the text stays withheld, the turn goes on, and the log says so', async () => {
  const l = listener({ one: { state: 'gone', final: true }, two: { state: 'ok' } }, 60, 60, async () => { throw Error('disk full') })
  const { kind, messages } = await l.run([relay('one'), relay('two')])
  assert.deepEqual([kind, messages.map(({ content }) => WITHHELD.test(content[0].text)), messages[1].content[0].text], ['enter', [true, false], 'SECRET two'])
  assert.ok(l.logs.some(line => /receipt of the withheld message one could not be changed: disk full/.test(line)), l.logs.join())
})

test('a stop after one message was withheld: only the others go back', async () => {
  const stop = new AbortController(), l = listener({ one: { state: 'gone', final: true }, two: { state: 'gone', final: true }, three: { state: 'ok' } }, 60, 60, () => { stop.abort(new Error('stopped')) })
  await assert.rejects(l.run([relay('one'), relay('two'), relay('three')], stop.signal), /stopped/)
  const back = list => list.map(([target, at, , messages]) => [target, at, messages.map(({ id }) => id)])
  assert.deepEqual([l.refused, back(l.back)], [['one'], [['next-step', 0, ['two']], ['next-turn', 0, ['three']]]])
  // The one from `next-turn` itself: the others keep their queue.
  const other = new AbortController(), m = listener({ one: { state: 'ok' }, two: { state: 'gone', final: true } }, 60, 60, () => { other.abort(new Error('stopped')) })
  await assert.rejects(m.run([relay('one'), relay('two')], other.signal), /stopped/)
  assert.deepEqual([m.refused, back(m.back)], [['two'], [['next-step', 0, ['one']]]])
})

test('whoever closes this one session on purpose ends its queue; a plugin that is loaded again does not', async () => {
  for (const [reason, count] of [['agent "a" lifecycle disposed', 0], ['the Host stops', 1]]) {
    const life = new AbortController(), stop = new AbortController(), l = listener({ one: { state: 'unknown' } }, 60000); l.agent.lifetimeSignal = life.signal
    const run = l.run([relay('one')], stop.signal); life.abort(new Error(reason)); stop.abort({ kind: 'disposed' })
    await assert.rejects(run); assert.equal(l.back.length, count, reason)
  }
  // A dsh without that signal: a person's stop is no closing.
  const stop = new AbortController(), without = listener({ one: { state: 'unknown' } }, 60000); delete without.agent.lifetimeSignal
  const cut = without.run([relay('one')], stop.signal); stop.abort({ kind: 'user' }); await assert.rejects(cut); assert.equal(without.back.length, 1)
  // Nobody can be asked any more, and no stop comes: the turn ends, and the message waits.
  const l = listener({ one: { state: 'unknown', starting: true } }, 50, 60000), run = l.run([relay('one')]); l.unload()
  assert.deepEqual(await run, { kind: 'reject' }); assert.equal(l.back.length, 1); assert.deepEqual(l.refused, [])
})

test('a stop ends the wait', async () => {
  const stop = new AbortController(), run = listener({ one: { state: 'unknown' } }, 60000).run([relay('one')], stop.signal)
  stop.abort(new Error('stopped')); await assert.rejects(run, /stopped/)
})

/** The question that `standing` answers, for one ledger row. */
function standing({ host = 'tenancy', row, policy = {}, roles = { [ADMIN]: 'tenant-admin', [MEMBER]: 'tenant-member' }, identity = {}, refuse = () => false }) {
  const rules = () => ({ ...DEFAULT_POLICY, ...policy }), asked = []
  const access = createAccess({ get: () => identity && { organizationId: ORG, currentRole: ({ subjectId }) => roles[subjectId], lastSeenAtMs: () => undefined, ...identity }, logger: {},
    remoteAccess: { decide: (request) => { asked.push(request); return refuse(request) ? { kind: 'deny', reason: refuse(request) } : { kind: 'allow' } } } },
  { hostType: () => host ?? undefined, policies: { tenancy: rules, 'single-owner': rules }, readTurnState() {}, originOf() {}, receivedBy: id => new Map(id === 'a' && row ? [['m', row]] : []) })
  return { ...access.standing('a', 'm'), asked }
}
const of = (subjectId, role) => ({ tenantId: ORG, subjectId, roles: [role] }), ROW = { actors: [of(MEMBER, 'tenant-member')], behind: [of(ADMIN, 'tenant-admin')] }
const OK = { state: 'ok' }, LEFT = { state: 'gone', final: true }, OPEN = { state: 'unknown' }, STARTING = { state: 'unknown', starting: true }, NOBODY = { state: 'unknown', final: true }
for (const [what, given, expected] of [
  ['everybody may write', { row: ROW }, OK],
  ['the one it acts for may not write in this session any more', { row: ROW, refuse: ({ principal }) => principal.subjectId === MEMBER && 'tenant-action-not-granted' }, LEFT],
  ['the one it acts for may only read', { row: ROW, refuse: () => 'tenant-read-only' }, LEFT],
  ['the list of the Host does not have this session yet', { row: ROW, refuse: () => 'tenant-object-not-in-scope' }, STARTING],
  ['the list of the Host is too old', { row: ROW, refuse: () => 'tenant-scope-stale' }, STARTING],
  ['a refusal of a kind that is not known here', { row: ROW, refuse: () => 'no' }, STARTING],
  ['somebody behind it was stopped', { row: ROW, policy: { stoppedPeople: [ADMIN] } }, LEFT],
  ['the one it acts for is not on the list, and the Host has not seen them', { row: ROW, policy: { members: { [ADMIN]: 'admin' } }, roles: {} }, LEFT],
  ['there is no list, and the Host has not seen them', { row: ROW, roles: {} }, OPEN],
  ['the plugin that knows people is not there yet', { row: ROW, identity: null, policy: { members: {} } }, STARTING],
  ['neither the policy nor its last good copy can be read', { row: ROW, policy: { unknown: true } }, OPEN],
  ['the type of the Host is not known yet', { row: ROW, host: undefined }, STARTING],
  ['the ledger does not have it any more', {}, NOBODY],
  ['the row is older than the names in it', { row: {} }, NOBODY],
  ['one owner', { host: 'single-owner', row: { actors: [{ owner: true }], behind: [] }, identity: null }, OK],
  ['one owner, and the ledger does not have it any more', { host: 'single-owner', identity: null }, OK],
]) test(`whether a message may still arrive: ${what}`, () => {
  const { asked, ...found } = standing('host' in given ? { ...given, host: given.host ?? null } : given)
  assert.deepEqual(found, expected)
  for (const { action, resources } of asked) assert.deepEqual([action, resources], ['session/prompt', [{ kind: 'session', id: 'a' }]], 'what is asked when it is sent')
})

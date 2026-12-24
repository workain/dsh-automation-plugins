// A message that waited, when the people behind it lost their access meanwhile. On dsh's own agent loop and an organization's Host.
import test from 'node:test'
import assert from 'node:assert/strict'
import { startRealHost, until } from './real-host.mjs'
import { withholdMessages } from '../withhold.js'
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
async function waiting(t, { policy = LISTED, before = LISTED, files = {}, known = [] } = {}) {
  const old = await startRealHost(t, { files: { 'agent-policy.json': { version: 1, ...before } } }); old.request(ADMIN, 'admin'); old.request(MEMBER, 'member')
  const a = await old.session('a'), b = await old.session('b')
  a.followup(say('work', byPerson(admin))); await until(() => ends(old, a) === 1)
  a.session.append('turn/start', { turn: 2 }); a.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  const timer = { kind: 'schedule', setBy: [{ sessionId: 'b', turn: 1 }] }
  // Without a person in the turn the message does not start the session.
  await send(old, b, byPerson(member), 'SECRET zero', { sessionId: 'c-unknown' })
  const first = await send(old, b, timer, 'SECRET one')
  assert.equal(first.receipt.waiting, true)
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
]) test(`the sender's person ${what}: the text ${line ? 'is withheld' : 'arrives'}, and the person's own message comes after it`, async (t) => {
  const { h, a, first } = await waiting(t, options), start = Date.now()
  await wake(h, a)
  const [, message, own] = read(h, a)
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
  assert.deepEqual([a.status, read(h, a).length], ['running', 1])
  const c = await h.session('c'); c.followup(say('hello', byPerson(admin))); await until(() => ends(h, c) === 1); assert.equal(read(h, a).length, 1, 'the other one still waits')
  h.request(MEMBER, 'member'); await until(() => read(h, a).length === 3)
  assert.match(read(h, a)[1], /SECRET one/)
})

for (const [what, scope] of [
  ['does not have this session in its list', now => ({ sessionIds: ['other'], fetchedAtMs: now })],
  ['has only an old list', now => ({ sessionIds: ['a', 'b'], fetchedAtMs: now - DAY })],
]) test(`a Host that ${what} yet takes nobody for refused: the turn waits, and the text arrives`, async (t) => {
  const { h, a, first } = await waiting(t), store = h.ctx.tenantScope, put = store.put.bind(store)
  // The real store and policy, with the list that org-scope publishes while it still reads the sessions.
  store.put = () => {}; put({ tenantId: ORG, workspaceIds: [], roles: {}, ...scope(Date.now()) })
  a.followup(say('go on', byPerson(admin)))
  await new Promise(resolve => { setTimeout(resolve, 700) })
  assert.deepEqual([a.status, read(h, a).length], ['running', 1])
  put({ tenantId: ORG, workspaceIds: [], roles: {}, sessionIds: ['a', 'b'], fetchedAtMs: Date.now() })
  await until(() => read(h, a).length === 3); await idle(a)
  assert.match(read(h, a)[1], /SECRET one/)
  assert.equal([...h.table('receipts').entries()].map(([, value]) => value).find(({ messageId }) => messageId === first.receipt.messageId).status, 'accepted')
})

/** The listener alone, with a standing for each message. */
function listener(states, wait = 60, starting = wait) {
  const asked = [], refused = [], logs = []
  let run
  withholdMessages({ on: (_, listen) => { run = listen }, logger: { warn: line => logs.push(line) } }, { wait, starting, freezeMessage: value => value, refused: async (id) => { refused.push(id) },
    access: { standing: (sessionId, id) => { asked.push(id); return states[id] } } })
  return { asked, refused, logs, run: (messages, signal = new AbortController().signal) => run({ agent: { id: 'a' }, signal }, async () => ({ kind: 'enter', messages })) }
}
const relay = id => ({ id, source: { kind: 'agent-message', senderSessionId: 'b', ledgered: true, mayOpen: true }, content: [{ type: 'text', text: `SECRET ${id}` }] })

test('only the affected message is withheld; the order, the others and their sources stay', async () => {
  const l = listener({ one: { state: 'ok' }, two: { state: 'gone', final: true }, three: { state: 'unknown', final: true } })
  const person = { id: 'person', source: { kind: 'user' }, content: [{ type: 'text', text: 'mine' }] }, messages = [relay('one'), relay('two'), person, relay('three')]
  const { messages: out } = await l.run(messages)
  assert.deepEqual(out.map(({ id }) => id), ['one', 'two', 'person', 'three'])
  assert.deepEqual([out[0], out[2]], [messages[0], person])
  assert.match(out[1].content[0].text, WITHHELD); assert.match(out[3].content[0].text, UNCHECKED)
  assert.deepEqual(out[1].source, { kind: 'agent-message', senderSessionId: 'b', ledgered: true })
  assert.deepEqual(l.refused, ['two', 'three']); assert.ok(!JSON.stringify(l.logs).includes('SECRET'))
  await l.run([person]); assert.equal(l.asked.length, 3, 'nothing is looked up for a person')
})

test('who stays unknown is waited for once, not for every message', async () => {
  const states = { one: { state: 'unknown' }, two: { state: 'unknown' } }, l = listener(states), start = performance.now()
  const { messages } = await l.run([relay('one')]), first = performance.now() - start
  assert.ok(first >= 55); assert.match(messages[0].content[0].text, UNCHECKED)
  const before = l.asked.length; await l.run([relay('two')]); assert.equal(l.asked.length, before + 1)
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

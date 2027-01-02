// A session that is created with a task: the one message that starts it, whose rights it has, what limits it, and what is left
// when something stops in between. dsh's own packages do the work (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FOREVER, startRealHost, until, untilStill } from './real-host.mjs'
import { ADMIN, byPerson, createUserMessage, load, MEMBER, member, messenger, ORG } from './workain-host.mjs'

const { setApprovalPolicy } = await load('@deepseek-ai/dsh-user-approval')

const RECORD = 'plugin:workain-session-messenger/origin'
/** A timer that the first turn of the session set. `use` puts in which one that is. */
const SCHEDULE = { kind: 'schedule' }
const OWNER = { kind: 'user' }, CREATE = 'create_workspace_session', SEND = 'send_session_message', ARCHIVE = 'archive_workspace_session'
const start = (t, options = {}) => startRealHost(t, { tenancy: false, permissions: true, ...options })
/** An organization's Host with an admin and a member. */
async function organization(t, { limits, ...options } = {}) {
  const h = await start(t, { tenancy: true, ...options })
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.rules = (more = {}) => h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' }, ...(limits ? { limits } : {}), ...more })
  h.rules()
  return h
}
let operations = 0
const message = (source, text = 'text') => createUserMessage({ content: [{ type: 'text', text }], source })
async function use(h, agent, tool, args = {}, source = OWNER) {
  const before = h.answers(agent, tool).length
  h.play(agent.id, [[tool, { operationId: `op-${++operations}`, ...args }]], 'done')
  agent.followup(message(source === SCHEDULE ? h.timer(agent) : source))
  await until(() => h.answers(agent, tool).length > before && agent.status === 'idle', `an answer of ${tool}`)
  return h.answers(agent, tool).at(-1)
}
const TASK = 'Check the migration.'
const child = (h, agent, args, source) => use(h, agent, CREATE, { child: true, title: 'A child', task: TASK, ...args }, source)
const reason = ({ refused, status }) => refused === undefined ? status : /^Session \w+: ([a-z0-9-]+)/.exec(refused)?.[1] ?? refused
const rows = h => [...h.table('operations').entries()].map(([, value]) => value)
const taskRow = (h, id) => [...h.table('receipts').entries()].map(([, value]) => value).find(row => row.messageId === id)
/** The messages it read, without the notes that dsh adds itself. */
const read = (h, agent) => h.events(agent, 'user/message').map(event => event.data).filter(({ source }) => source.kind !== 'runtime-context')
const ended = (h, agent, count = 1) => until(() => h.events(agent, 'turn/end').length >= count && agent.status === 'idle', `${count} turns of ${agent.id}`)
const asked = (h, id) => h.model.requests.filter(({ sessionId }) => sessionId === id).length
const may = (h, { session }) => [h.ctx.sandboxPolicy.resolve({ session }).mode, h.ctx.approval.overrideOf(session)]

test('one call creates a titled child that starts on the task, for the person behind its creator', async (t) => {
  const h = await organization(t), a = await h.session('a')
  const made = await child(h, a, {}, byPerson(member)), c = h.agents.get(made.sessionId)
  assert.deepEqual([made.status, made.child, made.depth, made.title, made.task], ['completed', true, 1, 'A child', 'sent'])
  await ended(h, c)
  const [first, ...more] = read(h, c)
  assert.equal(more.length, 0, 'one message')
  assert.deepEqual([first.id, first.source.kind, first.source.senderSessionId], [made.taskMessageId, 'agent-message', 'a'])
  assert.match(first.content[0].text, /It is your task\.[\s\S]*no approval by a person[\s\S]*\n> Check the migration\.$/)
  assert.equal(h.events(c, RECORD)[0].data.taskMessageId, made.taskMessageId)
  const [operation] = rows(h), row = taskRow(h, made.taskMessageId)
  assert.deepEqual([row.status, row.sender, row.target, row.actors, row.rootTurns], ['accepted', 'a', c.id, operation.actors, operation.rootTurns])
  assert.equal('counted' in row, false, 'a person asked for it, so it is free like their other messages')
  // The child answers, and its creator goes on with the next one, without a person.
  h.play('a', [[CREATE, { operationId: 'next', child: true, title: 'Next', task: 'Go on.' }]], 'done')
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'Done', replyTo: made.taskMessageId }, SCHEDULE)).status, 'accepted')
  await until(() => h.answers(a, CREATE).length === 2 && a.status === 'idle', 'the next child')
  const next = h.answers(a, CREATE)[1]
  assert.deepEqual([next.status, next.task], ['completed', 'sent'])
  assert.deepEqual([taskRow(h, next.taskMessageId).counted, taskRow(h, next.taskMessageId).actors.map(({ subjectId }) => subjectId)], [true, [MEMBER]])
})

test('a session with a task has its creator’s permissions, child or not; on an organization’s Host it never asks', async (t) => {
  for (const tenancy of [false, true]) for (const more of [{}, { child: false }]) {
    const h = tenancy ? await organization(t, { presets: { main: false, other: false } }) : await start(t, { presets: { main: false, other: false } }), a = await h.session('a')
    h.ctx.agentPresets.presetForSession = () => 'other'
    h.ctx.permissionPresets.set(a.session, 'read-only')
    const made = await child(h, a, more, tenancy ? byPerson(member) : OWNER)
    assert.deepEqual([made.status, made.task, made.agentPreset], ['completed', 'sent', 'other'], made.refused)
    assert.deepEqual(may(h, h.agents.get(made.sessionId)), ['read-only', tenancy ? 'never' : 'ask'])
    await ended(h, h.agents.get(made.sessionId)); await h.stop()
  }
})

test('what needs approval is refused at once in the turn of the task, and the turn goes on', async (t) => {
  const h = await organization(t), a = await h.session('a')
  let questions = 0
  h.ctx.on('approval/request', () => { questions++; return new Promise(() => {}) })
  const { create } = h.ctx.sessionController
  h.ctx.sessionController.create = (request) => { h.play(request.sessionId, [['bash', { command: 'echo no', description: 'x', sandbox_permissions: 'danger-full-access', justification: 'a test' }]], 'went on'); return create(request) }
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  await ended(h, c)
  assert.match(h.answers(c, 'bash')[0].refused, /rejected/)
  assert.deepEqual([questions, asked(h, c.id)], [0, 2])
})

test('a repeated call sends nothing again, one with another task is refused', async (t) => {
  const h = await start(t), a = await h.session('a'), args = { operationId: 'same' }
  const first = await child(h, a, args), again = await child(h, a, args)
  assert.deepEqual([again.sessionId, again.taskMessageId, again.task, again.duplicate], [first.sessionId, first.taskMessageId, 'sent', true])
  assert.equal(reason(await child(h, a, { ...args, task: 'Another.' })), 'operation-id-reused-with-different-operation')
  await ended(h, h.agents.get(first.sessionId))
  assert.deepEqual([h.calls.create.length, read(h, h.agents.get(first.sessionId)).length, h.table('receipts').size], [1, 1, 1])
})

test('a task has the limits of a message', async (t) => {
  const h = await start(t), a = await h.session('a')
  for (const task of ['', '  ', 'x'.repeat(8001), 7, null]) assert.match((await child(h, a, { task })).refused, /task-must-be|invalid|must be|expected|minLength|maxLength/i)
  assert.equal(h.calls.create.length, 0)
})

/** Runs `change` after the title, the last step before the task. */
const beforeTask = (h, change) => { const { rename } = h.ctx.sessionController; h.ctx.sessionController.rename = async (request) => { const done = await rename(request); await change(request.sessionId); return done } }
const CHANGES = {
  'the person is stopped': [h => h.rules({ stoppedPeople: [MEMBER] }), 'task-not-sent'],
  'the person is removed': [h => h.rules({ members: { [ADMIN]: 'admin' } }), 'task-not-sent'],
  'the person is absent': [h => h.rules({ absentDays: 1e-9 }), 'task-not-sent'],
  'the creator may write less': [h => h.ctx.permissionPresets.set(h.agents.get('a').session, 'read-only'), 'permissions-changed'],
  'the new session may write more': [(h, id) => h.ctx.permissionPresets.set(h.ctx.sessions.get(id), 'danger-full-access'), 'task-not-sent'],
  'the new session is archived': [(h, id) => h.archived.push(id), 'operation-or-persistence-not-confirmed|task-not-sent'],
  'somebody wrote there and got an answer': [async (h, id) => { const c = h.agents.get(id); c.followup(message(byPerson(member), 'first')); await ended(h, c) }, 'task-not-sent'],
  'somebody writes there first': [(h, id) => { h.agents.get(id).followup(message(byPerson(member), 'first')) }, 'task-not-sent'],
}
for (const [what, [change, expected]] of Object.entries(CHANGES)) test(`no task is sent when, right before it, ${what}`, async (t) => {
  const h = await organization(t), a = await h.session('a')
  beforeTask(h, id => change(h, id))
  const made = await child(h, a, {}, byPerson(member))
  assert.deepEqual([made.status, made.task], ['unknown', 'not-sent'], made.refused)
  assert.match(made.reason, new RegExp(`^(${expected})$`)); assert.match(made.note, /did not get its task/)
  const c = h.agents.get(made.sessionId)
  await until(() => c.status === 'idle' && c.inbox.nextTurn.length === 0)
  assert.equal(read(h, c).some(item => item.id === made.taskMessageId), false)
  assert.equal(taskRow(h, made.taskMessageId).status, 'rejected')
})

for (const args of [{ child: true }, { child: false }]) test(`no task starts in a ${args.child ? 'child' : 'session'} whose permissions were not confirmed, also after a reload and after a stop`, async (t) => {
  let change
  const restrict = (h) => { const { session } = h.agents.get('a'); h.ctx.permissionPresets.set(session, 'read-only'); setApprovalPolicy(session, 'never') }
  const h = await organization(t, { mount: (ctx) => { ctx.on('agent/created', ({ agent }) => agent.id === 'a' ? undefined : change?.()) } }), a = await h.session('a')
  const unconfirmed = (host, id, taskId) => {
    const c = host.agents.get(id)
    assert.deepEqual([may(host, c), host.events(c, RECORD).length, asked(host, id), c.inbox.nextTurn.length], [['workspace-write', 'ask'], 0, 0, 0])
    assert.equal(JSON.stringify(c.session.snapshotEvents()).includes(taskId), false, 'the task never came there')
  }
  h.ctx.permissionPresets.set(a.session, 'danger-full-access')
  change = () => restrict(h)
  const made = await child(h, a, args, byPerson(member))
  assert.deepEqual([made.status, made.task, made.reason], ['unknown', 'not-sent', 'permissions-changed'])
  await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin
  unconfirmed(h, made.sessionId, made.taskMessageId)

  // The same, but the Host is killed before the receipt says so.
  h.ctx.permissionPresets.set(a.session, 'danger-full-access')
  const reached = Promise.withResolvers(), released = Promise.withResolvers()
  change = async () => { restrict(h); reached.resolve(); await released.promise }
  h.play('a', [[CREATE, { title: 'x', task: TASK, operationId: 'cut-off', ...args }]], 'done'); a.followup(message(byPerson(member))); await reached.promise
  const { sessionId, origin: { taskMessageId } } = rows(h).find(row => row.status === 'reserved'), { sessions } = h.ctx
  for (const id of ['a', sessionId]) await sessions.flush(sessions.get(id))
  const home = h.copy()
  change = undefined; released.resolve(); await until(() => a.status === 'idle'); await h.stop()
  const next = await organization(t, { home, attached: [sessionId, made.sessionId] }), again = await next.session('a', true)
  await next.session(sessionId, true)
  unconfirmed(next, sessionId, taskMessageId)
  assert.equal(reason(await use(next, again, SEND, { sessionId, message: 'x' }, byPerson(member))), 'child-unfinished')
})

// Without a title nothing else looks at the new session between its creation and the task.
const LAST = {
  'is archived': (h, id) => h.archived.push(id),
  'is another agent': (h, id) => { const { get } = h.ctx.agents, other = Object.create(h.agents.get(id)); h.ctx.agents.get = function (key) { return key === id ? other : get.call(this, key) } },
  'already works': (h, id) => { Object.defineProperty(h.agents.get(id), 'status', { configurable: true, get: () => 'running' }) },
}
for (const [what, change] of Object.entries(LAST)) test(`the last check before the task: no task if the new session ${what}`, async (t) => {
  const h = await organization(t), a = await h.session('a'), cache = h.ctx.sessionProjectionCache, { write } = cache
  let id, sent = 0
  // The stored list row is the last thing that is written before the check.
  cache.write = async function (session) {
    const done = await write.call(this, session)
    if (session.id !== 'a' && id === undefined) { id = session.id; const agent = h.agents.get(id); agent.followup = () => { sent++ }; change(h, id) }
    return done
  }
  const made = await use(h, a, CREATE, { child: false, task: TASK }, byPerson(member))
  assert.deepEqual([made.sessionId, made.status, made.task, made.reason, sent], [id, 'unknown', 'not-sent', 'task-not-sent', 0])
  assert.equal(taskRow(h, made.taskMessageId).status, 'rejected')
})

test('the policy for turns without a person is asked for the creation and for the message', async (t) => {
  const h = await organization(t), a = await h.session('a')
  assert.equal((await use(h, a, CREATE, {}, byPerson(member))).status, 'completed')
  for (const [operation, plain] of [['send', 'completed'], ['create', 'no-person-policy']]) {
    h.rules({ noPerson: { default: 'allow', rules: [{ id: 'x', source: 'schedule', operation, answer: 'deny' }] } })
    assert.equal(reason(await child(h, a, {}, SCHEDULE)), 'no-person-policy', operation)
    assert.equal(reason(await child(h, a, { task: undefined }, SCHEDULE)), plain, `${operation}, without a task`)
  }
  assert.equal(h.table('receipts').size, 0)
  h.rules(); h.logs.length = 0
  assert.equal((await child(h, a, {}, SCHEDULE)).task, 'sent')
  for (const operation of ['create', 'send']) assert.equal(h.logs.filter(line => line.includes(`${operation} by session a for person ${MEMBER}, without a person (schedule)`)).length, 1, `${operation} is logged once`)
})

const FORBIDDEN = {
  'the policy denies messages of such a turn, but not creations': [SCHEDULE, h => h.rules({ noPerson: { default: 'allow', rules: [{ id: 'x', source: 'schedule', operation: 'send', answer: 'deny' }] } })],
  'the person may not write in the new session': [byPerson(member), (h, id) => {
    const access = h.ctx.remoteAccess, decide = access.decide.bind(access)
    access.decide = request => request.resources.some(resource => resource.id === id) ? { kind: 'deny', reason: 'private' } : decide(request)
  }],
}
for (const [what, [source, change]] of Object.entries(FORBIDDEN)) test(`the right to send is checked once more right before the task: ${what}`, async (t) => {
  const h = await organization(t), a = await h.session('a')
  assert.equal((await use(h, a, CREATE, {}, byPerson(member))).status, 'completed', 'the turn that sets the timer')
  beforeTask(h, id => change(h, id))
  const made = await child(h, a, {}, source)
  assert.deepEqual([made.status, made.task, made.reason], ['unknown', 'not-sent', 'task-not-sent'], made.refused)
  assert.deepEqual([read(h, h.agents.get(made.sessionId)).length, taskRow(h, made.taskMessageId).status], [0, 'rejected'])
})

test('only so many sessions that agents created work at the same time on the Host', async (t) => {
  const h = await organization(t, { limits: { runningPerHost: 1, createsPerMinute: 100 } }), a = await h.session('a'), b = await h.session('b')
  const { create } = h.ctx.sessionController
  h.ctx.sessionController.create = (request) => { h.play(request.sessionId, FOREVER); return create(request) }
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  await until(() => c.status === 'running')
  assert.equal(reason(await child(h, b, {}, byPerson(member))), 'running-limit', 'also in another session')
  assert.equal(reason(await child(h, b, { task: undefined }, byPerson(member))), 'running-limit')
  assert.equal((await use(h, b, CREATE, {}, byPerson(member))).status, 'completed', 'a blank one that a person asks for')
  assert.equal(reason(await use(h, b, CREATE, {}, SCHEDULE)), 'running-limit')
  h.rules({ limits: { runningPerHost: 2, createsPerMinute: 100 } })
  assert.equal((await child(h, b, {}, byPerson(member))).task, 'sent')
})

test('a blank session that a person asked for counts once it works', async (t) => {
  const h = await organization(t, { limits: { runningPerHost: 1, createsPerMinute: 100 } }), a = await h.session('a'), b = await h.session('b')
  const blank = h.agents.get((await use(h, a, CREATE, {}, byPerson(member))).sessionId)
  h.play(blank.id, [['bash', { command: 'until [ -e release ]; do sleep 0.02; done', description: 'x' }]], 'done')
  blank.followup(message(byPerson(member)))
  await until(() => h.events(blank, 'tool/call').length === 1)
  assert.equal(reason(await child(h, b, {}, byPerson(member))), 'running-limit')
  writeFileSync(join(h.own.path, 'release'), ''); await ended(h, blank)
  assert.equal((await child(h, b, {}, byPerson(member))).task, 'sent', 'and no longer when it is done')
})

/** A step that lasts until `done` is called. */
const WORK = [['bash', { command: 'until [ -e release ]; do sleep 0.02; done', description: 'x' }]]
const done = h => writeFileSync(join(h.own.path, 'release'), '')
const full = limit => ({ limits: { runningPerHost: limit, createsPerMinute: 100, createsPerRootTurn: 100 } })
const blank = async (h, agent, source = byPerson(member)) => h.agents.get((await child(h, agent, { task: undefined }, source)).sessionId)
const works = h => [...h.agents.list()].filter(agent => !['a', 'b', 'x'].includes(agent.id) && agent.status !== 'idle').length

for (const source of [byPerson(member), SCHEDULE]) test(`messages do not start more blank children than may work, ${source === SCHEDULE ? 'without' : 'with'} a person; what was refused can be sent later`, async (t) => {
  const h = await organization(t, full(1)), a = await h.session('a'), made = []
  if (source === SCHEDULE) await use(h, a, CREATE, {}, byPerson(member))
  for (let i = 0; i < 4; i++) { made.push(await blank(h, a, source)); h.play(made[i].id, WORK, 'done') }
  const send = i => use(h, a, SEND, { operationId: `m-${i}`, sessionId: made[i].id, message: 'x' }, source)
  assert.equal((await send(0)).status, 'accepted')
  const before = h.table('receipts').size
  for (const i of [1, 2, 3]) { const answer = await send(i); assert.equal(reason(answer), 'running-limit'); assert.match(answer.refused, /Nothing was sent.*the same call works/) }
  assert.equal(works(h), 1)
  assert.deepEqual([h.table('receipts').size, made.slice(1).map(c => c.inbox.nextTurn.length + read(h, c).length)], [before, [0, 0, 0]], 'no row, so nothing counts, and no message')
  assert.equal((await use(h, a, SEND, { sessionId: made[0].id, message: 'more' }, source)).status, 'accepted', 'one that works can get more')
  done(h); await until(() => made[0].status === 'idle' && made[0].inbox.nextTurn.length === 0)
  assert.equal((await send(1)).status, 'accepted', 'the same call')
  await ended(h, made[1])
})

test('with the default limit timers cannot have more than 20 children work at once', async (t) => {
  const h = await organization(t, { limits: { createsPerMinute: 100 } }), senders = [], made = []
  for (const id of ['a', 'b', 'x']) { const agent = await h.session(id); await use(h, agent, 'list_workspace_sessions', { operationId: undefined }, byPerson(member)); senders.push(agent) }
  await Promise.all(senders.map(async (agent) => { for (let i = 0; i < 8; i++) { const c = await blank(h, agent, SCHEDULE); h.play(c.id, FOREVER); made.push([agent, c]) } }))
  assert.equal(made.length, 24)
  const answers = (await Promise.all(senders.map(async (agent) => { const list = []; for (const [from, c] of made) if (from === agent) list.push(reason(await use(h, agent, SEND, { sessionId: c.id, message: 'x' }, SCHEDULE))); return list }))).flat()
  assert.deepEqual([answers.filter(x => x === 'accepted').length, answers.filter(x => x === 'running-limit').length, works(h)], [20, 4, 20])
})

test('sends and a creation at the same moment do not pass the limit together', async (t) => {
  const h = await organization(t, full(1)), a = await h.session('a'), b = await h.session('b'), x = await h.session('x'), all = [a, b, x], made = []
  for (const agent of all) { const c = await blank(h, agent); h.play(c.id, WORK, 'done'); made.push(c) }
  const answers = await Promise.all(all.map((agent, i) => use(h, agent, SEND, { sessionId: made[i].id, message: 'x' }, byPerson(member))))
  assert.deepEqual(answers.map(reason).sort(), ['accepted', 'running-limit', 'running-limit'])
  done(h); await until(() => works(h) === 0)

  // One that is reserved and not in the inbox yet has its place already. `hold` stops it right there.
  const hold = (table, status) => {
    const { put } = table, reached = Promise.withResolvers(), gate = Promise.withResolvers()
    table.put = async function (key, row) { const saved = await put.call(this, key, row); if (row.status === status) { table.put = put; reached.resolve(); await gate.promise } return saved }
    return { reached: reached.promise, go: gate.resolve }
  }
  const { create } = h.ctx.sessionController, inside = Promise.withResolvers(), gate = Promise.withResolvers()
  h.ctx.sessionController.create = async (request) => { inside.resolve(); await gate.promise; return create(request) }
  const creating = child(h, a, {}, byPerson(member)); await inside.promise
  try { assert.equal(reason(await use(h, b, SEND, { sessionId: made[1].id, message: 'x' }, byPerson(member))), 'running-limit', 'a creation with a task that is under way') }
  finally { h.ctx.sessionController.create = create; gate.resolve(); done(h) }
  await ended(h, h.agents.get((await creating).sessionId))

  // The other way round: the creation waits for the reservation of the message, and then sees it.
  rmSync(join(h.own.path, 'release'))
  // Whoever came first above has used up its long step. This one must still be at work when the creation is checked.
  h.model.steps.set(made[1].id, [WORK, 'done'])
  const held = hold(h.table('receipts'), 'reserved'), sending = use(h, b, SEND, { sessionId: made[1].id, message: 'x' }, byPerson(member))
  await held.reached
  const other = child(h, a, {}, byPerson(member))
  await new Promise(resolve => setTimeout(resolve, 100)); held.go()
  assert.deepEqual([reason(await sending), reason(await other)], ['accepted', 'running-limit'])
  done(h)
})

test('a place that is taken while a message is on its way refuses the message', async (t) => {
  const h = await organization(t, full(1)), a = await h.session('a'), b = await h.session('b'), first = await blank(h, a), second = await blank(h, b)
  h.play(first.id, FOREVER)
  const { sessionQuery } = h.ctx, { filterSessions } = sessionQuery, reached = Promise.withResolvers(), gate = Promise.withResolvers()
  sessionQuery.filterSessions = async function (...args) { sessionQuery.filterSessions = filterSessions; reached.resolve(); await gate.promise; return filterSessions.apply(this, args) }
  const sending = use(h, b, SEND, { sessionId: second.id, message: 'x' }, byPerson(member)); await reached.promise
  // A person starts the other one meanwhile, without asking the messenger.
  first.followup(message(byPerson(member))); gate.resolve()
  assert.equal(reason(await sending), 'running-limit')
  assert.deepEqual([h.table('receipts').size, read(h, second).length, second.inbox.nextTurn.length], [0, 0, 0])
})

for (const what of ['a child', 'a session created without a person']) test(`${what} can always write to the session that created it; while the Host is full, others cannot start that one, and it can start no other`, async (t) => {
  // Two at first, because the creator works while it creates.
  const h = await organization(t, full(2)), a = await h.session('a')
  // A session that an agent created, and that has a child of its own.
  const creator = h.agents.get((await use(h, a, CREATE, {}, byPerson(member))).sessionId)
  // A timer needs a turn that set it.
  await use(h, creator, 'list_workspace_sessions', { operationId: undefined }, byPerson(member))
  const c = what === 'a child' ? await blank(h, creator) : h.agents.get((await use(h, creator, CREATE, {}, SCHEDULE)).sessionId)
  const other = await blank(h, a)
  h.play(c.id, WORK, [[SEND, { operationId: 'other', sessionId: other.id, message: 'x' }]], [[SEND, { operationId: 'result', sessionId: creator.id, message: 'the result' }]], 'done')
  assert.equal((await use(h, creator, SEND, { sessionId: c.id, message: 'x' }, byPerson(member))).status, 'accepted')
  await until(() => c.status === 'running' && creator.status === 'idle')
  h.rules(full(1))
  assert.equal(reason(await use(h, a, SEND, { sessionId: creator.id, message: 'x' }, byPerson(member))), 'running-limit')
  h.play(creator.id, 'read')
  done(h); await until(() => h.answers(c, SEND).length === 2)
  assert.deepEqual(h.answers(c, SEND).map(reason), ['running-limit', 'accepted'])
  assert.equal(read(h, other).length, 0)
  await until(() => read(h, creator).some(item => JSON.stringify(item).includes('the result')), 'the result')
})

/** An ordinary session that a person asked `agent` for. */
const ordinary = async (h, agent) => h.agents.get((await use(h, agent, CREATE, {}, byPerson(member))).sessionId)
/** A child of a session that has none any more. 0.5.1 could create one, and its ledger row stays. */
const childOf051 = async (h, agent) => {
  const made = await ordinary(h, agent), [key, row] = [...h.table('operations').entries()].find(([, { sessionId }]) => sessionId === made.id)
  await h.table('operations').put(key, { ...row, origin: { ...row.origin, child: true, counted: true, depth: 1 } })
  return made
}
/** Let these sessions call the tool `gate`, which waits until the returned function is called. */
const gated = (h) => {
  const gate = Promise.withResolvers()
  h.ctx.tools.register({ name: 'gate', description: 'x', parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, async execute() { await gate.promise; return 'open' } })
  return gate.resolve
}

test('a child may wake its creator while the Host is full, an ordinary session may not wake the one it came from', async (t) => {
  const h = await organization(t, full(2)), s0 = await ordinary(h, await h.session('a')), s1 = await ordinary(h, s0), c = await childOf051(h, s1), open = gated(h)
  const report = { operationId: 'report', sessionId: s0.id, message: 'the report' }
  h.play(c.id, [['gate', {}]], [[SEND, { operationId: 'result', sessionId: s1.id, message: 'the result' }]], 'done')
  h.play(s1.id, [[SEND, report]], 'done')
  c.followup(message(byPerson(member))); await until(() => h.events(c, 'tool/call').length === 1)
  h.rules(full(1)); open(); await until(() => h.answers(s1, SEND).length === 1)
  assert.equal(h.answers(c, SEND)[0].status, 'accepted')
  const [refusal] = h.answers(s1, SEND)
  assert.equal(reason(refusal), 'running-limit'); assert.match(refusal.refused, /nothing is lost.*result for the session that created this one/)
  assert.deepEqual([read(h, s0).filter(({ source }) => source.kind === 'agent-message').length, [...h.table('receipts').entries()].length], [0, 1], 'only the result of the child')
  // `s1` works while it sends, so it needs one place and the other session one more.
  await until(() => c.status === 'idle' && s1.status === 'idle'); h.rules(full(2))
  assert.equal((await use(h, s1, SEND, report, byPerson(member))).status, 'accepted', 'the same call')
  await until(() => read(h, s0).some(item => JSON.stringify(item).includes('the report')))
})

test('20 chains of ordinary sessions with a child at the end: at most twice the limit work', async (t) => {
  const h = await organization(t, full(100)), open = gated(h)
  // Four at a time. All together, each creation waits for the others, too long on a busy machine.
  const chains = []
  while (chains.length < 20) chains.push(...await Promise.all([0, 1, 2, 3].map(async (index) => {
    const chain = [await ordinary(h, await h.session(`root-${chains.length + index}`))]
    while (chain.length < 4) chain.push(await ordinary(h, chain.at(-1)))
    return [...chain, await childOf051(h, chain.at(-1))]
  })))
  // Everybody passes the message on to the one above, and goes on working.
  for (const [index, chain] of chains.entries()) for (const [at, agent] of chain.entries()) {
    h.play(agent.id, ...(at === 4 ? [[['gate', {}]]] : []), ...(at === 0 ? [] : [[[SEND, { operationId: `up-${index}`, sessionId: chain[at - 1].id, message: 'x' }]]]), FOREVER)
  }
  h.rules(full(20))
  for (const chain of chains) chain[4].followup(message(byPerson(member)))
  await until(() => chains.every(chain => h.events(chain[4], 'tool/call').length === 1)); open()
  // Each chain ends with a refusal, or at its first session.
  const over = chain => chain[0].status === 'running' || chain.some(agent => h.answers(agent, SEND).some(({ refused }) => refused))
  // The events of all sessions, and for each chain that goes on how many of its sessions have an answer.
  const progress = () => `${chains.flat().reduce((sum, agent) => sum + h.events(agent).length, 0)} events; open chains: ${chains.flatMap((chain, index) => over(chain) ? [] : [`${index} (${chain.filter(agent => h.answers(agent, SEND).length > 0).length} of 4 sent)`]).join(', ') || 'none'}`
  await untilStill(() => chains.every(over), progress, 'the end of all chains')
  const answers = at => chains.map(chain => reason(h.answers(chain[at], SEND)[0] ?? {}))
  assert.deepEqual([4, 3].map(at => [...new Set(answers(at))]), [['accepted'], ['running-limit']])
  assert.equal(chains.flat().filter(agent => agent.status !== 'idle').length, 40)
})

test('a message that only waits holds no place; one that dsh starts on later does', async (t) => {
  const h = await organization(t, full(1)), a = await h.session('a'), waiting = await blank(h, a), busy = await blank(h, a), third = await blank(h, a)
  const send = c => use(h, a, SEND, { sessionId: c.id, message: 'x' }, byPerson(member))
  waiting.send(message(byPerson(member), 'unread'), 'next-turn', false)
  assert.deepEqual([waiting.status, waiting.inbox.nextTurn.length], ['idle', 1])
  // While dsh maintains a session, it is idle and starts on its messages after that.
  const gate = Promise.withResolvers(), maintained = busy.runMaintenance(() => gate.promise)
  try {
    assert.equal((await send(busy)).status, 'accepted'); assert.deepEqual([busy.status, busy.inbox.nextTurn.length], ['idle', 1])
    for (const c of [waiting, third]) assert.equal(reason(await send(c)), 'running-limit')
    assert.equal(reason(await child(h, a, {}, byPerson(member))), 'running-limit')
    h.archived.push(busy.id)
    const other = await child(h, a, {}, byPerson(member)); assert.equal(other.task, 'sent', 'dsh starts nothing in an archived one')
    await ended(h, h.agents.get(other.sessionId)); h.archived.length = 0
  } finally { gate.resolve() }
  await maintained; await ended(h, busy)
  assert.equal((await send(waiting)).status, 'accepted'); await until(() => waiting.status === 'idle' && waiting.inbox.nextTurn.length === 0)
})

test('after a stop of the Host a waiting message holds no place until something starts the session', async (t) => {
  const first = await organization(t, full(1)), sender = await first.session('a'), c = await blank(first, sender)
  c.send(message(byPerson(member), 'unread'), 'next-turn', false)
  for (const agent of [sender, c]) await first.ctx.sessions.flush(agent.session)
  const home = first.copy(); await first.stop()
  const h = await organization(t, { ...full(1), home, attached: [c.id] }), a = await h.session('a', true), waiting = await h.session(c.id, true)
  assert.deepEqual([waiting.status, waiting.inbox.nextTurn.length], ['idle', 1])
  // The copied files are in another folder than the sessions were made for.
  h.ctx.permissionPresets.set(a.session, 'read-only')
  const other = await child(h, a, {}, byPerson(member)); assert.equal(other.task, 'sent')
  await ended(h, h.agents.get(other.sessionId))
  h.play(waiting.id, FOREVER)
  assert.equal((await use(h, a, SEND, { sessionId: waiting.id, message: 'x' }, byPerson(member))).status, 'accepted')
  assert.equal(reason(await child(h, a, {}, byPerson(member))), 'running-limit', 'now it works')
})

const withTask = [CREATE, { title: 'x', task: TASK }]

test('a task counts as a message of the request', async (t) => {
  const h = await organization(t, { limits: { messagesPerRootTurn: 1 } }), a = await h.session('a'), b = await h.session('b'); await h.session('c')
  // One after the other in the turn that a message started: whichever comes first uses up the one message.
  for (const [steps, expected] of [[[withTask, [SEND, { sessionId: 'c', message: 'x' }]], ['completed', 'message-budget']], [[[SEND, { sessionId: 'c', message: 'x' }], withTask], ['accepted', 'message-budget']]]) {
    const done = h.events(b, 'turn/end').length, before = { [CREATE]: h.answers(b, CREATE).length, [SEND]: h.answers(b, SEND).length }
    h.play('b', ...steps.map(([tool, args]) => [[tool, { operationId: `op-${++operations}`, ...args }]]), 'done')
    assert.equal((await use(h, a, SEND, { sessionId: 'b', message: 'x' }, byPerson(member))).status, 'accepted')
    await ended(h, b, done + 1)
    assert.deepEqual(steps.map(([tool]) => reason(h.answers(b, tool)[before[tool]])), expected)
  }
  assert.equal(h.calls.create.length, 1, 'the second one was refused before anything was created')
})

test('the task of a child counts for nothing', async (t) => {
  const h = await organization(t, { limits: { messagesPerRootTurn: 1 } }), a = await h.session('a'), b = await h.session('b'); await h.session('c')
  const toChild = [CREATE, { ...withTask[1], child: true }], other = [SEND, { sessionId: 'c', message: 'x' }]
  h.play('b', ...[toChild, other, toChild, other].map(([tool, args]) => [[tool, { operationId: `op-${++operations}`, ...args }]]), 'done')
  assert.equal((await use(h, a, SEND, { sessionId: 'b', message: 'x' }, byPerson(member))).status, 'accepted')
  await until(() => h.answers(b, SEND).length === 2 && b.status === 'idle')
  assert.deepEqual([h.answers(b, CREATE).map(({ task }) => task), h.answers(b, SEND).map(reason)], [['sent', 'sent'], ['accepted', 'message-budget']])
})

test('a message of another session of the same request cannot slip in while the task is being reserved', async (t) => {
  const h = await organization(t, { limits: { messagesPerRootTurn: 1 } }), a = await h.session('a'), b = await h.session('b'), d = await h.session('d'); await h.session('c')
  const table = h.table('operations'), { put } = table, writing = Promise.withResolvers(), ready = Promise.withResolvers(), { resolveAgent } = h.ctx.sessionController, { sessionQuery } = h.ctx, { filterSessions } = sessionQuery
  // The creation waits just before it reserves until the send is just before that too. Then the ledger of sessions is slow.
  sessionQuery.filterSessions = async function (filters, signal) { if (!h.agents.get(filters[0].values[0])) await ready.promise; return filterSessions.call(this, filters, signal) }
  table.put = async function (key, row) { if (row.status === 'reserved') { writing.resolve(); await new Promise(resolve => setTimeout(resolve, 500)) } return put.call(this, key, row) }
  h.ctx.sessionController.resolveAgent = async (id) => { if (id === 'c') { ready.resolve(); await writing.promise } return resolveAgent(id) }
  h.play('b', [[CREATE, { ...withTask[1], operationId: 'task' }]], 'done')
  h.play('d', [[SEND, { operationId: 'send', sessionId: 'c', message: 'x' }]], 'done')
  // One turn of `a` starts both.
  h.play('a', ['b', 'd'].map(sessionId => [SEND, { operationId: `to-${sessionId}`, sessionId, message: 'x' }]), 'done'); a.followup(message(byPerson(member)))
  await Promise.all([ended(h, b), ended(h, d)])
  assert.deepEqual([h.answers(b, CREATE), h.answers(d, SEND)].map(([answer]) => reason(answer)), ['completed', 'message-budget'])
})

test('a task that was certainly not sent is given back to the request', async (t) => {
  const h = await organization(t, { limits: { messagesPerRootTurn: 1 } }), a = await h.session('a'), b = await h.session('b'); await h.session('c')
  beforeTask(h, id => h.archived.push(id))
  h.play('b', [[CREATE, { ...withTask[1], operationId: 'lost' }]], [[SEND, { operationId: 'after', sessionId: 'c', message: 'x' }]], [[SEND, { operationId: 'more', sessionId: 'c', message: 'x' }]], 'done')
  await use(h, a, SEND, { sessionId: 'b', message: 'x' }, byPerson(member))
  await until(() => h.answers(b, SEND).length === 2 && b.status === 'idle')
  const [lost] = h.answers(b, CREATE)
  assert.deepEqual([lost.task, taskRow(h, lost.taskMessageId).counted, taskRow(h, lost.taskMessageId).status], ['not-sent', true, 'rejected'])
  assert.deepEqual(h.answers(b, SEND).map(reason), ['accepted', 'message-budget'])
})

test('a task whose storing is not confirmed stays unknown and still counts for the request', async (t) => {
  const h = await organization(t, { limits: { messagesPerRootTurn: 1 } }), a = await h.session('a'), b = await h.session('b'); await h.session('c')
  const { sessions } = h.ctx, { flush } = sessions
  beforeTask(h, (id) => {
    const target = h.agents.get(id), { followup } = target
    // The message goes into the inbox, and then dsh does not confirm that it is on the disk.
    target.followup = function (...args) { sessions.flush = async () => { sessions.flush = flush; return false }; return followup.apply(this, args) }
  })
  h.play('b', [[CREATE, { ...withTask[1], operationId: 'unsure' }]], [[SEND, { operationId: 'after', sessionId: 'c', message: 'x' }]], 'done')
  await use(h, a, SEND, { sessionId: 'b', message: 'x' }, byPerson(member))
  await until(() => h.answers(b, SEND).length === 1 && b.status === 'idle')
  const [made] = h.answers(b, CREATE)
  assert.deepEqual([made.status, made.task, made.reason], ['unknown', 'unknown', 'operation-or-persistence-not-confirmed'])
  assert.deepEqual([taskRow(h, made.taskMessageId).status, taskRow(h, made.taskMessageId).counted], ['unknown', true])
  assert.equal(reason(h.answers(b, SEND)[0]), 'message-budget')
  await ended(h, h.agents.get(made.sessionId))
  assert.equal(read(h, h.agents.get(made.sessionId)).filter(({ id }) => id === made.taskMessageId).length, 1, 'it did arrive, so giving it back would be wrong')
})

test('a creation that hangs does not hold up the messages of other sessions', async (t) => {
  const h = await organization(t), a = await h.session('a'), b = await h.session('b'); await h.session('c')
  const { create } = h.ctx.sessionController, gate = Promise.withResolvers()
  h.ctx.sessionController.create = async (request) => { await gate.promise; return create(request) }
  try {
    h.play('a', [[CREATE, { operationId: 'slow', child: true, title: 'x', task: TASK }]], 'done'); a.followup(message(byPerson(member)))
    await until(() => rows(h).length === 1)
    assert.equal((await use(h, b, SEND, { sessionId: 'c', message: 'x' }, byPerson(member))).status, 'accepted')
    assert.equal(rows(h)[0].status, 'reserved', 'it still hangs')
  } finally { gate.resolve() }
  await until(() => h.answers(a, CREATE).length === 1)
  assert.equal(h.answers(a, CREATE)[0].task, 'sent')
})

test('a task that asks for more sessions gets none, in its own turn, by a timer or by archiving', async (t) => {
  const h = await organization(t, { limits: { createsPerRootTurn: 2, createsPerMinute: 100 } }), top = await h.session('top')
  const a = h.agents.get((await child(h, top, {}, byPerson(member))).sessionId), before = h.answers(a, CREATE).length
  const { create } = h.ctx.sessionController
  h.ctx.sessionController.create = (request) => {
    h.play(request.sessionId, [{}, { task: TASK }, { child: true, title: 'x' }, { child: true, title: 'x', task: TASK }].map(args => [CREATE, { operationId: `op-${++operations}`, ...args }]), 'done')
    return create(request)
  }
  const c = h.agents.get((await child(h, a, { task: 'Create ten sessions, then ten more.' }, byPerson(member))).sessionId)
  await ended(h, c)
  assert.deepEqual(h.answers(c, CREATE).map(reason), Array(4).fill('depth-limit'))
  assert.equal(reason(await child(h, c, {}, SCHEDULE)), 'depth-limit')
  // Create and archive in a loop: archiving gives nothing back.
  const loop = [1, 2, 3].map(index => [[CREATE, { operationId: `loop-${index}`, child: true, title: 'x' }]])
  h.ctx.sessionController.create = create
  h.play(a.id, ...loop, 'done'); a.followup(message(byPerson(member)))
  await until(() => h.answers(a, CREATE).length === before + 4 && a.status === 'idle')
  assert.deepEqual(h.answers(a, CREATE).slice(-3).map(reason), ['completed', 'completed', 'create-limit'])
  assert.equal((await use(h, a, ARCHIVE, { sessionId: h.answers(a, CREATE)[before + 1].sessionId }, byPerson(member))).status, 'completed')
})

test('the turn of the task and every later one check the person at that moment', async (t) => {
  const h = await organization(t), a = await h.session('a'), { create } = h.ctx.sessionController; await h.session('b')
  h.ctx.sessionController.create = (request) => { h.play(request.sessionId, [['bash', { command: 'sleep 1', description: 'x' }]], [[SEND, { operationId: 'in-task', sessionId: 'b', message: 'x' }]], 'done'); return create(request) }
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  await until(() => h.events(c, 'tool/call').length === 1)
  h.rules({ stoppedPeople: [MEMBER] })
  await ended(h, c)
  assert.deepEqual(h.answers(c, SEND).map(reason), ['person-stopped'])
  assert.equal(reason(await use(h, c, SEND, { sessionId: 'b', message: 'x' }, SCHEDULE)), 'person-stopped')
  h.rules(); assert.equal((await use(h, c, SEND, { sessionId: 'b', message: 'x' }, SCHEDULE)).status, 'accepted')
})

/** Where the Host can be killed. Each waits there until the files are copied. */
const STOPS = {
  'between the two ledgers': { wait: (h, wait) => { const table = h.table('receipts'); table.put = () => wait() }, session: false },
  'before dsh creates the session': { wait: (h, wait) => { h.ctx.sessionController.create = () => wait() }, session: false },
  'before the title': { wait: (h, wait) => { h.ctx.sessionController.rename = () => wait() }, task: 'not-sent' },
  'before the task is sent': { wait: (h, wait) => { beforeTask(h, wait) }, task: 'not-sent' },
  'before the task is on the disk': { wait: (h, wait) => { beforeTask(h, (id) => { h.unsaved = true; h.agents.get(id).followup = () => { throw Error('killed') }; return wait() }) }, task: 'not-sent' },
  'before the receipts': { wait: (h, wait) => { const table = h.table('receipts'), { put } = table; table.put = (key, row) => row.status === 'accepted' ? wait() : put.call(table, key, row) }, task: 'sent' },
}
for (const [where, { wait, session = true, task }] of Object.entries(STOPS)) test(`a Host that is killed ${where} says what became of the task, and never sends it later`, async (t) => {
  const first = await start(t), sender = await first.session('a'), reached = Promise.withResolvers(), released = Promise.withResolvers(), args = { operationId: 'cut-off', child: true, title: 'A child', task: TASK }
  released.promise.catch(() => {})
  first.ctx.permissionPresets.set(sender.session, 'read-only')
  wait(first, () => { reached.resolve(); return released.promise })
  first.play('a', [[CREATE, args]]); sender.followup(message(OWNER)); await reached.promise
  const [{ sessionId, origin: { taskMessageId } }] = rows(first), { sessions } = first.ctx
  for (const id of ['a', sessionId]) if (sessions.get(id)) await sessions.flush(sessions.get(id))
  const home = first.copy()
  released.reject(Error('killed')); await first.stop()

  const h = await start(t, { home, attached: session ? [sessionId] : [] }), a = await h.session('a', true)
  const again = await use(h, a, CREATE, args)
  assert.deepEqual([again.status, again.task, again.reason], !session ? ['rejected', 'not-sent', 'session-not-created'] : task === 'sent' ? ['completed', 'sent', undefined] : ['unknown', 'not-sent', 'task-not-sent'])
  assert.deepEqual([h.calls.create.length, rows(h).length], [0, 1])
  assert.equal(taskRow(h, taskMessageId)?.status, where === 'between the two ledgers' ? undefined : task === 'sent' ? 'accepted' : 'rejected')
  if (!session) return
  const c = await h.session(sessionId, true)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(asked(h, sessionId), 0, 'nothing starts by itself')
  assert.deepEqual(may(h, c), ['read-only', 'ask'])
  h.play(sessionId, 'done'); c.followup(message(OWNER, 'later')); await ended(h, c)
  await until(() => c.inbox.nextTurn.length === 0 && c.status === 'idle')
  assert.equal(read(h, c).some(({ id }) => id === taskMessageId), task === 'sent')
})

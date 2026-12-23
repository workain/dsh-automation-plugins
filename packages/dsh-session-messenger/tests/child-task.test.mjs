// A session that is created with a task: the one message that starts it, whose rights it has, what limits it, and what is left
// when something stops in between. dsh's own packages do the work (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, byPerson, createUserMessage, load, MEMBER, member, messenger, ORG } from './workain-host.mjs'

const { setApprovalPolicy } = await load('@deepseek-ai/dsh-user-approval')

const RECORD = 'plugin:workain-session-messenger/origin'
const OWNER = { kind: 'user' }, SCHEDULE = { kind: 'schedule' }, CREATE = 'create_workspace_session', SEND = 'send_session_message', ARCHIVE = 'archive_workspace_session'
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
  agent.followup(message(source))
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
  assert.match(first.content[0].text, /NOT a human instruction[\s\S]*Check the migration\.$/)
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

test('an idle session with an unread message holds a place, and the refusal says so; an archived one holds none', async (t) => {
  const h = await organization(t, { limits: { runningPerHost: 1, createsPerMinute: 100 } }), a = await h.session('a')
  const c = h.agents.get((await child(h, a, { task: undefined }, byPerson(member))).sessionId)
  const wait = () => { c.send(message(byPerson(member), 'unread'), 'next-turn', false); assert.deepEqual([c.status, c.inbox.nextTurn.length], ['idle', 1]) }
  wait()
  const { refused } = await child(h, a, {}, byPerson(member))
  assert.match(refused, /running-limit: .* all 1 places .* 0 working, 1 idle with an unread message.*when a person archives it/)
  // The two ways out that the refusal names.
  h.archived.push(c.id)
  const next = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId); await ended(h, next)
  h.archived.length = 0
  assert.equal(reason(await child(h, a, {}, byPerson(member))), 'running-limit')
  assert.equal((await use(h, a, SEND, { sessionId: c.id, message: 'x' }, byPerson(member))).status, 'accepted')
  await until(() => c.status === 'idle' && c.inbox.nextTurn.length === 0, 'both messages read')
  assert.equal((await child(h, a, {}, byPerson(member))).task, 'sent')
})

test('the limit of working sessions stops creations, not the messages that wake a blank child', async (t) => {
  const h = await organization(t, { limits: { runningPerHost: 1, createsPerMinute: 100 } }), a = await h.session('a'), made = []
  for (let i = 0; i < 2; i++) made.push(h.agents.get((await child(h, a, { task: undefined }, byPerson(member))).sessionId))
  for (const { id } of made) { h.play(id, FOREVER); assert.equal((await use(h, a, SEND, { sessionId: id, message: 'x' }, byPerson(member))).status, 'accepted') }
  await until(() => made.every(({ status }) => status === 'running'))
  const { refused } = await child(h, a, {}, byPerson(member))
  assert.match(refused, /running-limit: .* 2 working, 0 idle/); assert.doesNotMatch(refused, /archives it/)
})

const withTask = [CREATE, { child: true, title: 'x', task: TASK }]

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
  const h = await organization(t, { limits: { createsPerRootTurn: 2, createsPerMinute: 100 } }), a = await h.session('a')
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
  h.play('a', ...loop, 'done'); a.followup(message(byPerson(member)))
  await until(() => h.answers(a, CREATE).length === 4 && a.status === 'idle')
  assert.deepEqual(h.answers(a, CREATE).slice(-3).map(reason), ['completed', 'completed', 'create-limit'])
  assert.equal((await use(h, a, ARCHIVE, { sessionId: h.answers(a, CREATE)[1].sessionId }, byPerson(member))).status, 'completed')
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

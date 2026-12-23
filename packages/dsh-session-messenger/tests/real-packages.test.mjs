// What the messenger relies on in dsh: run on dsh's own agent loop, bash, jobs, subagents and session files.
// Only the model is a stand-in. If one of these fails after an update of dsh, turn-state.js reads the log wrongly.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync } from 'node:fs'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, member, MEMBER } from './workain-host.mjs'

const LISTED = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, memberArchive: false }
const SUBAGENT = ['subagent', { description: 'a subagent', prompt: 'do it' }]
/** The files as a crash leaves them: a Host that stops in good order empties its queues. */
async function crash(host, ...agents) {
  for (const agent of agents) await host.ctx.sessions.flush(agent.session)
  const home = `${host.root}-after`
  cpSync(host.root, home, { recursive: true })
  await host.stop()
  return home
}
let operation = 0
const send = (to, message = 'x') => ['send_session_message', { sessionId: to, message, operationId: `real-${++operation}` }]
const archive = id => ['archive_workspace_session', { sessionId: id, operationId: `real-${++operation}` }]
const archived = (h, agent) => h.answers(agent, 'archive_workspace_session').map(answer => answer.status ?? answer.refused)
const REFUSED = 'Session access: tenant-admin-required'

async function ready(t, options) {
  const h = await startRealHost(t, options)
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.policy(LISTED)
  return h
}
const say = (agent, principal, more) => { agent.followup(createUserMessage({ content: [{ type: 'text', text: 'text' }], source: { ...byPerson(principal), ...more } })) }
/** The turn that the end of a job or a subagent starts, after `count` turns. */
const ended = async (h, agent, count) => { await turns(h, agent, count); await h.release(agent); await turns(h, agent, count + 1) }
const from = (h, agent, kind) => h.events(agent, 'user/message').filter(event => event.data.source.kind === kind)
/** Wait until this many turns of the session have ended, and nothing runs. */
const turns = (h, agent, count) => until(() => h.events(agent, 'turn/end').length >= count && agent.status === 'idle', `${count} turns of ${agent.id}`)

test('contract: a job is registered in the turn and call that started it, and its notice begins with its id', async (t) => {
  const h = await ready(t), a = await h.session('a')
  h.play('a', [h.job])
  say(a, admin)
  await ended(h, a, 1)
  const log = h.events(a), at = type => log.findIndex(event => event.type === type)
  const { data } = log[at('job/registered')], call = log[at('tool/call')].data
  assert.equal(data.owner, 'a'); assert.equal(data.toolCall.rootCallId, call.callId)
  assert.ok(at('turn/start') < at('tool/call') && at('tool/call') < at('job/registered') && at('job/registered') < at('tool/result') && at('tool/result') < at('turn/end'))
  const [notice] = from(h, a, 'tool-jobs')
  assert.ok(notice.data.content[0].text.startsWith(`background job ${data.jobId} (bash: until `))
  assert.deepEqual(Object.keys(notice.data.source).sort(), ['form', 'kind', 'summary'], 'a field with the id would be better than the text')
})

test('contract: with a small output limit the notice still begins with the id, with a tiny one it has none', async (t) => {
  const h = await ready(t), a = await h.session('a')
  await h.session('b')
  let finish
  h.ctx.tools.register({ name: 'limited_job', description: 'x', parameters: { type: 'object', additionalProperties: false, required: ['bytes'], properties: { bytes: { type: 'integer' } } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ bytes }, exec) {
      return h.ctx.jobs.start({ kind: 'test', label: 'label', owner: exec.agent.id, outputLimitBytes: bytes,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId }, run: () => ({ done: new Promise((resolve) => { finish = () => { resolve({ status: 'completed', result: 'result '.repeat(100) }) } }), cancel() {} }) })
    } })
  const lost = () => h.logs.some(line => line.includes('the turn that started a job of session a was not found'))
  for (const [index, [bytes, pattern]] of [[80, /^background job test-[0-9a-f]{16} \(test:\n/], [45, /^background job ended; use job_list for id\.$/]].entries()) {
    h.play('a', [['limited_job', { bytes }]], 'done', [send('b')])
    say(a, member); await turns(h, a, index * 2 + 1)
    finish(); await turns(h, a, index * 2 + 2)
    assert.match(from(h, a, 'tool-jobs').at(-1).data.content[0].text, pattern)
    assert.equal(h.answers(a, 'send_session_message').at(-1).status, 'accepted')
    assert.equal(lost(), index === 1)
  }
})

test('contract: a subagent is in its parent\'s log while the call that started it is open, and its notice has the same id', async (t) => {
  const h = await ready(t), a = await h.session('a')
  h.play('a', [SUBAGENT])
  say(a, admin)
  await ended(h, a, 1)
  const log = h.events(a), at = type => log.findIndex(event => event.type === type)
  assert.ok(at('tool/call') < at('subagent/catalog') && at('subagent/catalog') < at('tool/result'))
  const { childId, mode } = log[at('subagent/catalog')].data
  assert.notEqual(mode, 'external')
  assert.equal(from(h, a, 'subagent-settled')[0].data.source.senderSessionId, childId)
  await h.ctx.sessionQuery.inspectSession(childId, (session) => {
    assert.equal(session.header.parentSession, 'a'); assert.equal(session.header.origin, 'subagent')
  })
})

for (const [kind, start, noticeKind] of [['job', h => h.job, 'tool-jobs'], ['subagent', () => SUBAGENT, 'subagent-settled']]) {
  test(`a member's session writes to an admin's, where the agent starts a ${kind}: the turns after it act for the member`, async (t) => {
    const h = await ready(t), a = await h.session('a'), b = await h.session('b')
    await h.session('old')
    // The admin owns `a`. Their own message can archive, which nothing below may.
    h.play('a', [archive('old')])
    say(a, admin); await turns(h, a, 1)
    assert.deepEqual(archived(h, a), ['completed'])
    h.archived.length = 0
    h.play('b', [send('a')])
    // The turn of the message starts one; the turn after its end tries to archive and starts a second one.
    h.play('a', [start(h)], 'done', [archive('old'), start(h)], 'done', [archive('old')], 'done')
    say(b, member)
    await ended(h, a, 2); await ended(h, a, 3)
    assert.equal(from(h, a, noticeKind).length, 2)
    assert.deepEqual(archived(h, a).slice(1), [REFUSED, REFUSED])
    assert.equal(h.logs.some(line => line.includes('was not found')), false)
    h.play('a', [archive('old')])
    say(a, admin); await turns(h, a, 5)
    assert.equal(archived(h, a).at(-1), 'completed', 'the admin\'s own next message')
  })

  test(`a ${kind} started in a person's own turn: the turn after it is not that person's action`, async (t) => {
    const h = await ready(t), a = await h.session('a')
    await h.session('b')
    h.play('a', [start(h)], 'done', [send('b')])
    say(a, member); await ended(h, a, 1)
    assert.equal(h.answers(a, 'send_session_message')[0].status, 'accepted')
    assert.ok(h.logs.some(line => line.endsWith(`send by session a for person ${MEMBER}, without a person (${kind})`)))
    h.policy({ ...LISTED, noPerson: { rules: [{ id: 'r', source: 'session-message', answer: 'deny' }] } })
    h.play('a', [start(h)], 'done', [send('b')])
    say(a, member); await ended(h, a, 3)
    assert.equal(h.answers(a, 'send_session_message')[1].refused, 'Session access: no-person-policy')
  })
}

test('the provider repeats a call id: the job belongs to the turn where it was started, not to the first call with that id', async (t) => {
  const h = await ready(t), a = await h.session('a')
  await h.session('old')
  h.play('a', [['bash', { command: 'true', description: 'x' }, 'call-0']])
  say(a, admin); await turns(h, a, 1)
  h.play('a', [[...h.job, 'call-0']], 'done', [archive('old')])
  say(a, member); await ended(h, a, 2)
  assert.deepEqual(archived(h, a), [REFUSED])
})

test('real agents that answer each other forever stop after 5 messages', async (t) => {
  const h = await ready(t), a = await h.session('a'), b = await h.session('b')
  for (let i = 0; i < 5; i++) { h.play('a', [send('b')], 'done'); h.play('b', [send('a')], 'done') }
  say(a, member)
  const answers = () => [...h.answers(a, 'send_session_message'), ...h.answers(b, 'send_session_message')]
  await until(() => answers().some(answer => answer.refused), 'a refusal')
  assert.equal(answers().filter(answer => answer.status === 'accepted').length, 5)
  assert.match(answers().find(answer => answer.refused).refused, /pair-message-limit/)
})

test('via and cause are unchanged after the session was stored and loaded again, and still count', async (t) => {
  const first = await ready(t)
  const a = await first.session('a'), b = await first.session('b')
  await first.session('old')
  first.play('b', [archive('old')])
  say(b, admin); await turns(first, b, 1); first.archived.length = 0
  say(a, member); await turns(first, a, 1)
  const marker = { via: 'agent', cause: { sessionId: 'a', turn: 1 } }
  // One message was read, one still waits in the queue when the Host stops.
  say(b, admin, marker); await turns(first, b, 2)
  first.play('b', FOREVER)
  say(b, admin); await until(() => b.status === 'running')
  say(b, admin, marker)
  await until(() => b.inbox.nextTurn.length === 1)
  const before = from(first, b, 'user')[1].data
  const h = await ready(t, { home: await crash(first, a, b) })
  await h.session('a', true); await h.session('old')
  h.play('b', [archive('old')])
  const loaded = await h.session('b', true)
  assert.deepEqual(from(h, loaded, 'user')[1].data, before)
  assert.deepEqual(from(h, loaded, 'user')[1].data.source, { ...byPerson(admin), ...marker })
  assert.deepEqual(loaded.inbox.nextTurn.map(message => message.source), [{ ...byPerson(admin), ...marker }])
  // A turn with it: the member behind `cause` limits the admin's name.
  const state = h.events(loaded, 'turn/end').length
  if (loaded.status === 'idle' && loaded.inbox.nextTurn.length > 0) say(loaded, admin, marker)
  await turns(h, loaded, state + 1)
  assert.deepEqual(archived(h, loaded).slice(1), [REFUSED])
})

test('a subagent that ends after a restart in between still works for the person of its starting turn', async (t) => {
  const first = await ready(t), a = await first.session('a')
  await first.session('old')
  first.play('a', 'done')
  say(a, admin); await turns(first, a, 1)
  // The notice waits in the queue while the Host stops: the admin's turn is still running then.
  first.play('a', [SUBAGENT], 'done', FOREVER)
  say(a, member); await turns(first, a, 2)
  say(a, admin); await until(() => a.status === 'running')
  first.model.released.resolve()
  await until(() => [...a.inbox.nextTurn, ...a.inbox.nextStep].some(message => message.source.kind === 'subagent-settled'), 'the notice')
  const h = await ready(t, { home: await crash(first, a) })
  await h.session('old')
  h.play('a', [archive('old')])
  const loaded = await h.session('a', true)
  // dsh waits for the next message before it reads the queue. This one names nobody.
  loaded.followup(createUserMessage({ content: [{ type: 'text', text: 'text' }], source: { kind: 'time-context' } }))
  await until(() => archived(h, loaded).length > 0, 'the archive call')
  assert.deepEqual(archived(h, loaded), [REFUSED])
  assert.equal(h.logs.some(line => line.includes('was not found')), false)
})

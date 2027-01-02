// What an agent is told about answers that it cannot read before its turn ends, on dsh's own agent loop (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage } from './workain-host.mjs'

const SUMMARY = 'An answer waits for the end of this turn'
const say = (agent, text) => { agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: byPerson(admin) })) }
const ask = (to, n) => ['send_session_message', { sessionId: to, message: `question ${n}`, operationId: `ask-${n}` }]
const wait = file => ['bash', { command: `until [ -e ${file} ]; do sleep 0.02; done`, description: 'wait for the answer' }]
const open = file => ['bash', { command: `touch ${file}`, description: 'go on' }]
const notices = (h, agent) => h.events(agent, 'user/message').filter(({ data }) => data.source.summary === SUMMARY)
const received = (h, agent) => h.events(agent, 'user/message').filter(({ data }) => data.source.kind === 'agent-message')
const idle = (h, agent, count) => until(() => h.events(agent, 'turn/end').length >= count && agent.status === 'idle', `${count} turns of ${agent.id}`)

async function ready(t) {
  const h = await startRealHost(t)
  h.request(ADMIN, 'admin'); h.policy({ members: { [ADMIN]: 'admin' } })
  return { h, a: await h.session('a'), b: await h.session('b') }
}
/** Let `b` answer the message that it got as number `n`. */
async function answer(h, b, n, text) {
  const { data } = await until(() => received(h, b)[n], `message ${n} in b`)
  return ['send_session_message', { sessionId: 'a', message: text, operationId: `answer-${n}`, replyTo: data.id }]
}

test('an agent that waits inside its turn is told once for each answer, without its content, and reads the answers after the turn', async (t) => {
  const { h, a, b } = await ready(t)
  h.play('a', [ask('b', 1)], [wait('one')], [['list_workspace_sessions', {}]], [ask('b', 2)], [wait('two')], [['list_workspace_sessions', {}]], 'ended')
  say(a, 'ask b and wait for the answers')
  await idle(h, b, 1)
  assert.equal(notices(h, a).length, 0, 'nothing came in yet')
  h.play('b', [await answer(h, b, 0, 'SECRET-1')], [open('one')]); say(b, 'answer')
  await idle(h, b, 3)
  assert.equal(notices(h, a).length, 1, 'not again at the next steps')
  h.play('b', [await answer(h, b, 1, 'SECRET-2')], [open('two')]); say(b, 'answer')
  await idle(h, a, 3)
  const log = h.events(a), firstEnd = log.findIndex(({ type }) => type === 'turn/end')
  const inFirst = log.slice(0, firstEnd).filter(({ type, data }) => type === 'user/message' && data.source.summary === SUMMARY)
  assert.equal(inFirst.length, 2, 'one for each answer')
  for (const { data } of notices(h, a)) assert.doesNotMatch(data.content[0].text, /SECRET/)
  assert.ok(log.findIndex(({ type, data }) => type === 'user/message' && data.source.kind === 'agent-message') > firstEnd)
  assert.equal(received(h, a).length, 2)
})

test('a turn that has nothing to wait for, and a message that is no answer, get no such line', async (t) => {
  const { h, a, b } = await ready(t)
  h.play('a', [wait('go')], [['list_workspace_sessions', {}]], 'ended'); say(a, 'work')
  await until(() => h.events(a, 'tool/call').length === 1)
  h.play('b', [ask('a', 1)], [open('go')]); say(b, 'ask a')
  await idle(h, a, 2)
  assert.equal(notices(h, a).length, 0)
})

test('the receipt says that the recipient is busy only if it is', async (t) => {
  const { h, a, b } = await ready(t)
  h.play('b', [wait('free')]); say(b, 'work')
  await until(() => h.events(b, 'tool/call').length === 1)
  h.play('a', [ask('b', 1)], [open('free')]); say(a, 'ask')
  await idle(h, a, 1); await idle(h, b, 2)
  h.play('a', [ask('b', 2)]); say(a, 'ask again')
  await idle(h, a, 2)
  const [busy, free] = h.answers(a, 'send_session_message')
  assert.equal(busy.status, 'accepted'); assert.equal(busy.busy, true); assert.match(busy.note, /in the middle of a turn.*end your turn/)
  assert.equal(free.status, 'accepted'); assert.equal('busy' in free, false); assert.doesNotMatch(free.note, /in the middle/); assert.match(free.note, /end your turn/)
})

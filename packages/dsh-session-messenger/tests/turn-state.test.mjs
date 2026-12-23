import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_AUTHORS, MAX_RELAYS, turnStateDefinition as p } from '../turn-state.js'

const start = (state = p.init(), turn = 1) => p.apply(state, { type: 'turn/start', data: { turn } })
const say = (state, source, id = 'message', more = {}) => p.apply(state, { type: 'user/message', data: { id, source }, ...more })
const relay = { kind: 'agent-message', form: 'relay', senderSessionId: 'sender' }
const signed = (subjectId, more = {}) => ({ kind: 'user', principal: { kind: 'tenant', tenantId: '3', subjectId, roles: ['tenant-member'] }, ...more })
const person = subjectId => ({ tenantId: '3', subjectId, roles: ['tenant-member'] })

test('turn projection tracks only current-turn relays and preserves identity for ignored events', () => {
  const initial = p.init()
  assert.equal(p.apply(initial, { type: 'tool/result' }), initial)
  const started = start(initial)
  const got = say(started, relay, 'message1')
  assert.deepEqual(got, { ...initial, active: true, turn: 1, relays: [{ id: 'message1', ledgered: false, known: true, origin: null }] })
  assert.deepEqual(started.relays, [])
  const mixed = say(got, { kind: 'user' })
  assert.deepEqual(mixed.authors, [{ from: 'local' }]); assert.deepEqual(mixed.relays, got.relays); assert.deepEqual(got.authors, [])
  const ended = p.apply(got, { type: 'turn/end' })
  assert.deepEqual(ended, initial)
  assert.equal(say(ended, relay), ended)
  assert.deepEqual(start(got, 2), { ...initial, active: true, turn: 2 })
})

test('relay state is bounded, signals overflow, and recovers only on a new turn', () => {
  let state = start()
  for (let i = 0; i <= MAX_RELAYS; i++) state = say(state, relay, `m${i}`)
  assert.equal(state.relays.length, MAX_RELAYS)
  assert.equal(state.overflow, true)
  assert.equal(say(state, relay, 'more'), state)
  assert.equal(start(state, 2).overflow, false)
})

test('authors are listed once each, and too many of them overflow', () => {
  let state = say(say(start(), signed('1')), signed('1'))
  assert.deepEqual(state.authors, [{ from: 'person', person: person('1') }])
  for (let i = 2; i <= MAX_AUTHORS + 1; i++) state = say(state, signed(String(i)))
  assert.equal(state.authors.length, MAX_AUTHORS)
  assert.equal(state.overflow, true)
})

test('`via` with any value is not a person writing, context names nobody, a replacing message is ignored', () => {
  for (const via of [undefined, null, false, '', 'session', {}]) {
    assert.deepEqual(say(start(), signed('1', { via })).authors, [{ from: 'via', by: { from: 'person', person: person('1') }, cause: null }])
  }
  const started = start()
  assert.equal(say(started, { kind: 'runtime-context' }), started)
  assert.equal(say(started, signed('1'), 'x', { surfaceOp: { replace: 1 } }), started)
  // A kind that is not on the list is like an agent's message that no row explains, whatever it says about a row.
  for (const more of [{}, { ledgered: true }]) assert.deepEqual(say(started, { kind: 'something-new', ...more }).relays, [{ id: 'message', ledgered: false, known: false, origin: null }])
  assert.deepEqual(say(started, { kind: 'user-question-reply' }).authors, [{ from: 'reply' }])
})

test('a `via` message keeps the kind of its principal, and the owner stays', () => {
  const owned = say(start(), signed('1'))
  for (const [source, by] of [[{ principal: { kind: 'telegram-user', id: '5' } }, { from: 'telegram', id: '5' }], [{ rpcId: 'telegram:1:2' }, { from: 'telegram', id: null }],
    [{ principal: { kind: 'owner' } }, { from: 'stranger' }], [{ principal: null }, { from: 'stranger' }], [{ principal: { kind: 'tenant' } }, { from: 'stranger' }], [{}, null]]) {
    const state = say(start(owned, 2), { kind: 'user', ...source, via: 'agent' })
    assert.deepEqual(state.authors, [{ from: 'via', by, cause: null }]); assert.equal(state.owner, owned.owner)
  }
})

test('the last person who wrote owns the session, across turns and also between them', () => {
  let state = p.apply(say(start(), signed('1')), { type: 'turn/end' })
  state = say(start(state, 2), { kind: 'goal' })
  assert.deepEqual(state.owner.writer, { from: 'person', person: person('1') })
  state = say(p.apply(state, { type: 'turn/end' }), signed('2'))
  assert.deepEqual(state.authors, [])
  assert.deepEqual(state.owner.writer, { from: 'person', person: person('2') })
})

test('a schedule that fired is told from the note about a change by the queue it came through', () => {
  const queue = (target, state = p.init()) => p.apply(state, { type: 'agent/inbox/spliced', data: { target, inserted: [{ id: 'm', source: { kind: 'schedule' } }] } })
  const authors = state => say(start(state), { kind: 'schedule' }, 'm').authors
  assert.deepEqual(authors(queue('next-turn')), [{ from: 'timer', source: 'schedule' }])
  // Taken out and queued again, as after a restart.
  assert.deepEqual(queue('next-turn', queue('next-turn')).fired, ['m'])
  for (const state of [queue('next-step'), queue(undefined), p.init()]) assert.deepEqual(authors(state), [], 'the note, or nobody knows')
  let state = queue('next-turn')
  for (let i = 0; i < 300; i++) state = p.apply(state, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ id: `n${i}`, source: { kind: 'schedule' } }] } })
  assert.deepEqual(authors(state), [{ from: 'timer', source: 'schedule' }], 'notes do not push it out')
})

test('copied history starts no work of this session', () => {
  const events = [[3, 'job/registered', { jobId: 'bash-1', owner: 'a', toolCall: { rootCallId: 'c' } }], [4, 'subagent/catalog', { childId: 'child', mode: 'continuable' }]]
  for (const [inherited, expected] of [[5, 0], [3, 2]]) {
    const open = p.apply(start(p.init({ id: 'a' }, inherited)), { type: 'tool/call', seq: 2, data: { callId: 'c', name: 'subagent' } })
    assert.equal(events.reduce((state, [seq, type, data]) => p.apply(state, { seq, type, data }), open).work.length, expected)
  }
})

test('a shortened copy of an earlier result ends no call that is open', () => {
  const open = p.apply(start(), { type: 'tool/call', seq: 2, data: { callId: 'c', name: 'subagent' } }), data = { message: { toolCallId: 'c', isError: false } }
  assert.equal(p.apply(open, { type: 'tool/result', seq: 3, data, surfaceOp: { replace: 1 } }), open)
  assert.deepEqual(p.apply(open, { type: 'tool/result', seq: 3, data, surfaceOp: 'append' }).calls, [])
})

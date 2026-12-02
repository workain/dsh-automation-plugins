import test from 'node:test'
import assert from 'node:assert/strict'
import { turnStateDefinition as p } from '../turn-state.js'

test('turn projection tracks only current-turn relays and preserves identity for ignored events', () => {
  const initial = p.init()
  assert.equal(p.apply(initial, { type: 'tool/result' }), initial)
  const started = p.apply(initial, { type: 'turn/start' })
  const source = { kind: 'agent-message', form: 'relay', senderSessionId: 'sender' }
  const got = p.apply(started, { type: 'user/message', data: { id: 'message1', source } })
  assert.deepEqual(got, { active: true, human:false, relayIds: ['message1'], overflow: false })
  assert.deepEqual(started.relayIds, [])
  const mixed=p.apply(got, { type: 'user/message', data: { id: 'human', source: { kind: 'user' } } })
  assert.equal(mixed.human,true);assert.deepEqual(mixed.relayIds,['message1']);assert.equal(got.human,false)
  const ended = p.apply(got, { type: 'turn/end' })
  assert.deepEqual(ended, initial)
  assert.equal(p.apply(ended, { type: 'user/message', data: { id: 'not-active', source } }), ended)
  assert.deepEqual(p.apply(got, { type: 'turn/start' }), { active: true, human:false, relayIds: [], overflow: false })
})

test('relay state is bounded, signals overflow, and recovers only on a new turn', () => {
  let state = p.apply(p.init(), { type: 'turn/start' })
  for (let i = 0; i < 65; i++) state = p.apply(state, { type: 'user/message', data: { id: `m${i}`, source: { kind: 'agent-message' } } })
  assert.equal(state.relayIds.length, 64)
  assert.equal(state.overflow, true)
  assert.equal(p.apply(state, { type: 'user/message', data: { id: 'more', source: { kind: 'agent-message' } } }), state)
  assert.equal(p.apply(state, { type: 'turn/start' }).overflow, false)
})

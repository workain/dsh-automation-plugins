import { dshInstallDir } from './dsh-install.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { createMessagingService } from '../service.js'
import { turnStateDefinition } from '../turn-state.js'
import { ownerAccess } from './owner-access.mjs'

const logOf = new WeakMap()

const anchor = dshInstallDir()
const require = createRequire(join(anchor, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { Session } = await load('@deepseek-ai/dsh-session')
const factories = await load('@deepseek-ai/dsh-llm/message')
const loopRoot = dirname(require.resolve('@deepseek-ai/dsh-agent-loop/package.json'))
// Run the installed loop's actual TypeScript sources with Node's own transformer.
// This is an isolated contract test, not a second production runtime or a DOM mock.
const hook = registerHooks({ load(url, context, nextLoad) {
  if (url.startsWith(pathToFileURL(loopRoot + '/src/').href) && url.endsWith('.ts')) {
    return { format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
  }
  return nextLoad(url, context)
} })
const { ReactLoopInbox, inboxProjectionDefinition } = await import(pathToFileURL(join(loopRoot, 'src/inbox.ts')).href)
const { ReactLoopAgent } = await import(pathToFileURL(join(loopRoot, 'src/agent.ts')).href)

function makeAgent(id) {
  const session = Session.create(id)
  const events = [], append = session.append.bind(session)
  // Observe only this detached test Session's validated append return values.
  logOf.set(session, events)
  session.append = (...args) => { const result = append(...args); events.push(...(Array.isArray(result) ? result : [result])); return result }
  const agent = Object.create(ReactLoopAgent.prototype)
  agent.id = id; agent.session = session
  agent.phase = { kind: 'idle', lastTurn: 0 }
  agent.wakes = 0
  // Deliberately stop at the wake boundary: no model/provider is called in tests.
  agent.wakeDriver = () => { agent.wakes++ }
  const state = () => logOf.get(session).reduce((s, event) => inboxProjectionDefinition.apply(s, event), inboxProjectionDefinition.init())
  agent.inbox = new ReactLoopInbox(state, session, { emit() {} })
  return agent
}
function openTurn(agent, message = factories.createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } })) {
  const turn = 1
  agent.phase = { kind: 'running', turn, step: 1, abort: new AbortController() }
  agent.session.append('turn/start', { turn })
  agent.session.append('step/start', { turn, step: 1 })
  agent.session.append('user/message', message, { surfaceOp: 'append' })
}

test('two isolated real Sessions exchange messages through actual loop followup/send and durable Inbox', async () => {
  const alice = makeAgent('integration-alice'), bob = makeAgent('integration-bob')
  openTurn(alice)
  const agents = new Map([[alice.id, alice], [bob.id, bob]])
  const rows = new Map()
  const table = { get: key => rows.get(key), entries: () => rows.entries(), get size() { return rows.size }, async put(k, v) { rows.set(k, structuredClone(v)) } }
  const storedLogs = new Map()
  const ctx = {
    agents: { get: id => agents.get(id) },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: 'integration-workspace', createdAt: '2026-11-25T00:00:00Z', sessionIds: [...agents.keys()] }] },
    remoteAccess: { allows: () => true },
    sessionQuery: { async filterSessions(filters) { return filters[0].values.map(id => ({ header: agents.get(id).session.header, formatStatus: 'current' })) } },
    sessionController: { async resolveAgent(id) { return { agent: agents.get(id) } } },
    sessions: { async flush(session) { storedLogs.set(session.id, JSON.stringify(logOf.get(session))); return true } },
  }
  const service = createMessagingService(ctx, { table, ...factories,
    access: ownerAccess(session => logOf.get(session).reduce(turnStateDefinition.apply, turnStateDefinition.init()), table) })
  const exec = agent => ({ agent, signal: new AbortController().signal })
  try {
    const first = await service.send({ sessionId: bob.id, message: 'Test question', operationId: 'integration-question' }, exec(alice))
    assert.equal(first.status, 'accepted')
    assert.equal(bob.wakes, 1)
    assert.equal(bob.inbox.nextStep.length, 0)
    assert.equal(bob.inbox.nextTurn.length, 1)
    assert.equal(bob.inbox.nextTurn[0].source.senderSessionId, alice.id)
    const queued = JSON.parse(storedLogs.get(bob.id)).find(e => e.type === 'agent/inbox/spliced')
    assert.equal(queued.data.target, 'next-turn')
    assert.equal(queued.data.inserted[0].id, first.messageId)
    // The ordinary Session validator and real Inbox projection restore the exact queue.
    const restoredEvents = JSON.parse(storedLogs.get(bob.id))
    const restored = Session.create(bob.id, restoredEvents, bob.session.header)
    const restoredInbox = new ReactLoopInbox(() => restoredEvents.reduce((s, e) => inboxProjectionDefinition.apply(s, e), inboxProjectionDefinition.init()), restored, { emit() {} })
    assert.equal(restoredInbox.nextTurn[0].id, first.messageId)
    const received = bob.inbox.claim('next-turn', 1)[0]
    openTurn(bob, received)
    const reply = await service.send({ sessionId: alice.id, message: 'Test answer', operationId: 'integration-answer', replyTo: first.messageId }, exec(bob))
    assert.equal(reply.status, 'accepted'); assert.equal(reply.depth, 1)
    assert.equal(alice.wakes, 0, 'a session that works takes the message by itself; waking it would undo a stop')
    assert.equal(alice.status, 'running')
    assert.equal(alice.inbox.nextStep.length, 0)
    assert.equal(alice.inbox.nextTurn[0].source.senderSessionId, bob.id)
    const duplicate = await service.send({ sessionId: alice.id, message: 'Test answer', operationId: 'integration-answer', replyTo: first.messageId }, exec(bob))
    assert.equal(duplicate.duplicate, true)
    assert.equal(alice.inbox.nextTurn.length, 1)
  } finally { await service.close() }
})

test.after(() => hook.deregister())

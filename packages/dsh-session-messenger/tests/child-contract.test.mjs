// What a child session relies on in dsh: plugin records, stored projections, stored logs and permissions, on dsh's own packages.
// Nothing here calls the messenger's tools. If one of these fails after an update of dsh, children are created or shown wrongly.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { startRealHost, until } from './real-host.mjs'
import { createUserMessage, load } from './workain-host.mjs'

const { z } = await load('zod')
const { appendPluginRecord, buildForkSeed, pluginRecordOf } = await load('@deepseek-ai/dsh-session')
const { setApprovalPolicy } = await load('@deepseek-ai/dsh-user-approval')
const RECORD = 'plugin:workain-session-messenger/contract', KEY = 'contract/origin'
const say = (agent, text = 'text') => { agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })) }
const turns = (h, agent, count) => until(() => h.events(agent, 'turn/end').length >= count && agent.status === 'idle', `${count} turns of ${agent.id}`)

/** A projection of the record that leaves out what a fork inherited. */
const unit = { key: KEY, stateVersion: 1, stateSchema: z.object({ inherited: z.number(), parent: z.string().nullable() }).strict(),
  init: (_header, inherited = 0) => ({ inherited, parent: null }),
  apply: (state, event) => pluginRecordOf(event)?.type === RECORD && event.seq >= state.inherited ? { ...state, parent: event.data.parent } : state,
  wire: { viewSchema: z.object({ parent: z.string() }).nullable(), view: ({ parent }) => parent === null ? null : { parent } } }
const start = (t, options = {}) => startRealHost(t, { tenancy: false, permissions: true, ...options, mount: async (ctx) => { await ctx.sessionProjections.register(unit); await options.mount?.(ctx) } })
/** The files as a kill leaves them, for a new Host. */
async function killed(t, h, change = () => {}) {
  const home = `${h.root}-after`
  cpSync(h.root, home, { recursive: true })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  await h.stop(); await change(home)
  return home
}
/** What the session list reads for a session that is not loaded. */
async function row(h, id) {
  assert.equal(h.ctx.sessions.get(id), undefined, 'not loaded')
  const [{ header }] = await h.ctx.sessionQuery.filterSessions([{ kind: 'id', values: [id] }])
  return h.ctx.sessionProjectionCache.cachedSnapshot(header, [KEY])?.values[KEY]
}
async function stored(h, id) {
  const handle = await h.ctx.get('sessionPersistence').open(id, 'read')
  try { const { events } = await handle.read(0); return { header: handle.header, inherited: handle.inheritedEventCount, events } } finally { await handle.close() }
}
const clearCache = home => rmSync(join(home, 'storage', 'session_projcache'), { recursive: true })

test('contract: a plugin record is stored, and a cache row written right after it is there after a kill', async (t) => {
  const h = await start(t), a = await h.session('a')
  const seq = appendPluginRecord(a.session, RECORD, { parent: 'p' })
  await h.ctx.sessionProjectionCache.write(a.session)
  const next = await start(t, { home: await killed(t, h) })
  assert.deepEqual(await row(next, 'a'), { parent: 'p' })
  const event = (await stored(next, 'a')).events[seq]
  assert.deepEqual([event.type, event.ignorable, event.data], [RECORD, true, { parent: 'p' }])
  assert.equal((await next.session('a', true)).id, 'a', 'and it can be opened')
})

test('contract: a killed Host leaves a session without a row, and the stored log with coldSnapshot brings it back', async (t) => {
  const h = await start(t), a = await h.session('a')
  await h.ctx.sessionProjectionCache.write(a.session)
  appendPluginRecord(a.session, RECORD, { parent: 'p' })
  assert.equal(await h.ctx.sessions.flush(a.session), true)
  const home = await killed(t, h), next = await start(t, { home })
  assert.equal(await row(next, 'a') ?? null, null, 'the row is older than the record')
  const { header, inherited, events } = await stored(next, 'a')
  next.ctx.sessionProjectionCache.coldSnapshot(header, inherited, events)
  await until(async () => (await row(next, 'a'))?.parent === 'p', 'the row')
  assert.equal(next.ctx.agents.get('a'), undefined, 'nothing was started')
  const last = await start(t, { home: await killed(t, next, clearCache) })
  assert.equal(await row(last, 'a'), undefined, 'the cache was cleared')
  const again = await stored(last, 'a')
  last.ctx.sessionProjectionCache.coldSnapshot(again.header, again.inherited, again.events)
  await until(async () => (await row(last, 'a'))?.parent === 'p', 'the row')
})

test('contract: after a kill in a turn observeSession adds events that are not stored, the stored log does not', async (t) => {
  const h = await start(t), a = await h.session('a')
  a.session.append('turn/start', { turn: 1 })
  await h.ctx.sessions.flush(a.session)
  const next = await start(t, { home: await killed(t, h) })
  const { events } = await stored(next, 'a')
  assert.equal(events.at(-1).type, 'turn/start')
  const seen = await next.ctx.sessionQuery.observeSession('a')
  try { assert.ok(seen.events.length > events.length); assert.equal(seen.events.at(-1).type, 'turn/end') } finally { seen[Symbol.dispose]() }
})

test('contract: a fork has the record in its inherited part only', async (t) => {
  const h = await start(t), a = await h.session('a')
  appendPluginRecord(a.session, RECORD, { parent: 'p' })
  h.play('a', 'done'); say(a); await turns(h, a, 1)
  const events = a.session.snapshotEvents(), boundary = events.length - 1
  const { agent } = await h.ctx.agents.create({ sessionId: 'fork', seed: buildForkSeed(events, boundary), inheritedEventCount: boundary + 1, meta: { isSeeded: true }, agentOptions: { provider: 'played', model: 'played' } })
  assert.ok(agent.session.snapshotEvents().some(event => event.type === RECORD))
  const view = session => h.ctx.sessionProjections.snapshot(session, [KEY]).values[KEY]
  assert.deepEqual([view(a.session), view(agent.session)], [{ parent: 'p' }, null])
})

test('contract: a preset with approval never keeps its sandbox and reads as custom, unless it never asks', async (t) => {
  const h = await start(t), presets = h.ctx.permissionPresets, seen = {}
  for (const name of ['read-only', 'workspace-write', 'danger-full-access']) {
    const { session } = await h.session(name)
    presets.set(session, name); setApprovalPolicy(session, 'never')
    seen[name] = [presets.current(session), h.ctx.sandboxPolicy.resolve({ session }).mode, h.ctx.approval.overrideOf(session)]
  }
  assert.deepEqual(seen, { 'read-only': ['custom', 'read-only', 'never'], 'workspace-write': ['custom', 'workspace-write', 'never'], 'danger-full-access': ['danger-full-access', 'danger-full-access', 'never'] })
  // Stand-in: the review plugin, which only announces the preset here.
  presets.registerAuto(() => {})
  const { session } = await h.session('auto')
  presets.set(session, 'auto'); setApprovalPolicy(session, 'never')
  assert.deepEqual([presets.current(session), h.ctx.sandboxPolicy.resolve({ session }).mode, h.ctx.approval.overrideOf(session)], ['auto', 'danger-full-access', 'never'])
})

test('contract: with approval never an operation that needs approval is refused at once and the turn goes on', async (t) => {
  const h = await start(t)
  let asked = 0
  h.ctx.on('approval/request', () => { asked++; return new Promise(() => {}) })
  const wider = ['bash', { command: 'echo no', description: 'x', sandbox_permissions: 'danger-full-access', justification: 'a test' }]
  const never = await h.session('never'), ask = await h.session('ask')
  for (const { session } of [never, ask]) h.ctx.permissionPresets.set(session, 'workspace-write')
  setApprovalPolicy(never.session, 'never')
  h.play('never', [wider], 'went on'); say(never); await turns(h, never, 1)
  assert.match(h.answers(never, 'bash')[0].refused, /the user rejected escalating/)
  assert.equal(h.model.requests.filter(({ sessionId }) => sessionId === 'never').length, 2, 'the model got the refusal')
  assert.equal(asked, 0)
  h.play('ask', [wider]); say(ask)
  await until(() => asked === 1, 'the question')
  assert.equal(ask.status, 'running', 'with ask the turn waits')
})

test('contract: a message that waits in the queue when the Host is killed does not start a turn by itself', async (t) => {
  const h = await start(t), a = await h.session('a')
  a.send(createUserMessage({ content: [{ type: 'text', text: 'waits' }], source: { kind: 'user' } }), 'next-turn', false)
  await h.ctx.sessions.flush(a.session)
  const next = await start(t, { home: await killed(t, h) }), again = await next.session('a', true)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.deepEqual([again.status, again.inbox.nextTurn.length, next.events(again, 'turn/start').length], ['idle', 1, 0])
  next.play('a', 'done'); say(again, 'next'); await turns(next, again, 1)
  assert.equal(next.events(again, 'user/message').length >= 1, true)
})

import { dshInstallDir } from './dsh-install.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createLifecycleService } from '../lifecycle.js'
import { splitTitleSegs } from '../group-grammar.js'
import { ownerAccess, recordsOnly, turnOf } from './owner-access.mjs'

const anchor = dshInstallDir()
const require = createRequire(join(anchor, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { Session } = await load('@deepseek-ai/dsh-session')
const { SessionTitleService, normalizeSessionTitle, foldSessionTitle, titleProjectionDefinition } = await load('@deepseek-ai/dsh-session-title')
const { SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { SessionQueryEngine } = await load('@deepseek-ai/dsh-session-query')

// Real: Cordis Context/fibers, Session validation/replay, SessionTitleService,
// normalization, SessionQueryEngine's title snapshots and title projection.
// Fake: controller creation (detached Sessions only), registry/access/agents,
// active-turn/ledger, and store flush (plain temp JSON, NOT native JSONL backend).
// No profile, production session store, model, provider or Agent loop is loaded.
async function fixture(t, { senderTitle, senderSource = 'user', dropRename = false, flushOK = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-native-naming-'))
  const ctx = new Context(), sessions = new Map(), agents = new Map(), calls = []
  const rows = new Map(), workspace = { id: 'naming-workspace', createdAt: '2026-11-25T00:00:00Z', sessionIds: [] }
  const store = {
    get: id => sessions.get(id), list: () => [...sessions.values()],
    async flush(session) {
      calls.push(['flush', session.id])
      if (!flushOK) return false
      await writeFile(join(directory, `${session.id}.json`), JSON.stringify({ header: session.header, events: session.snapshotEvents() }))
      return true
    },
  }
  ctx.provide('sessions', store)
  ctx.provide('agents', { get: id => agents.get(id) })
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 128, maxTitleBytes: 512 }).await()
  await ctx.plugin(SessionQueryEngine).await()
  const readSnapshot = ctx.sessionQuery.readTitleSnapshot.bind(ctx.sessionQuery)
  ctx.sessionQuery.readTitleSnapshot = async (...args) => { calls.push(['snapshot', args[0]]); return readSnapshot(...args) }
  function add(id) {
    const session = Session.create(id)
    sessions.set(id, session)
    workspace.sessionIds.push(id)
    const agent = { id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup() { assert.fail('must not prompt') } }
    agents.set(id, agent)
    return agent
  }
  const sender = add('naming-sender')
  if (senderTitle) {
    if (senderSource === 'user') ctx.sessionTitle.rename(sender.session, senderTitle)
    else sender.session.append('session/title', { title: senderTitle, messageSeqs: [], source: { kind: senderSource } })
  }
  ctx.provide('workspaceRegistry', { archivedSessionIds: [], list: () => [workspace], get: id => id === workspace.id ? workspace : undefined })
  ctx.provide('remoteAccess', { allows: () => true })
  ctx.provide('sessionController', {
    async create(options) {
      calls.push(['create', options]); add(options.sessionId)
      return { sessionId: options.sessionId, agentPreset: 'test-native-default' }
    },
    async rename(options) {
      calls.push(['rename', options])
      if (!dropRename) {
        const accepted = ctx.sessionTitle.rename(sessions.get(options.sessionId), options.title)
        return { title: accepted.title, seq: accepted.eventSeq }
      }
      // A lying controller acknowledgement must fail actual query readback.
      return { title: options.title, seq: 0 }
    },
  })
  const table = { get: key => rows.get(key), entries: () => rows.entries(), get size() { return rows.size }, async put(key, value) { rows.set(key, structuredClone(value)) } }
  let n = 0
  const service = createLifecycleService(ctx, { table, mint: () => `naming-created-${++n}`,
    access: ownerAccess(() => turnOf()), children: recordsOnly(),
    normalizeTitle: input => normalizeSessionTitle(input, Number.MAX_SAFE_INTEGER) })
  t.after(async () => {
    await service.close()
    await ctx.fiber.dispose()
    // directory is the exact mkdtemp-owned absolute path, never a profile path.
    assert.ok(directory.startsWith(join(tmpdir(), 'dsh-native-naming-')))
    await rm(directory, { recursive: true, force: true })
  })
  return { ctx, calls, sessions, sender, service,
    run: args => service.execute('create', { operationId: `native-op-${n + 1}`, ...args }, { agent: sender, signal: new AbortController().signal }),
    async restored(id) {
      const saved = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8'))
      return Session.create(id, saved.events, saved.header)
    },
  }
}

async function assertNamed(f, receipt, group, leaf) {
  assert.equal(receipt.status, 'completed')
  const id = receipt.sessionId
  const snapshot = (await f.ctx.sessionQuery.readTitleSnapshot(id)).title
  assert.equal(snapshot.source.kind, 'user')
  assert.deepEqual(splitTitleSegs(snapshot.title), [...group, leaf])
  const session = f.sessions.get(id), events = session.snapshotEvents()
  assert.deepEqual(events.map(event => event.type), ['session/title'])
  const projection = events.reduce(titleProjectionDefinition.apply, titleProjectionDefinition.init())
  assert.equal(projection, snapshot.title)
  assert.equal(f.ctx.sessionProjections.snapshot(session, ['title']).values.title, snapshot.title)
  const restored = await f.restored(id)
  assert.deepEqual(foldSessionTitle(restored.snapshotEvents()), snapshot)
  assert.equal(f.ctx.sessionTitle.get(restored).source.kind, 'user')
  assert.equal(f.calls.filter(([kind]) => kind === 'rename').length, 1)
  assert.ok(f.calls.findIndex(([kind]) => kind === 'rename') > f.calls.findIndex(([kind]) => kind === 'create'))
  assert.ok(f.calls.findIndex(([kind]) => kind === 'flush') > f.calls.findIndex(([kind]) => kind === 'rename'))
  return snapshot
}

test('native named/grouped creation persists user source and exact quoted slash segments', async t => {
  const f = await fixture(t)
  await assertNamed(f, await f.run({ title: 'Leaf / literal', targetGroup: ['“Team / literal”', 'Nested'] }), ['“Team / literal”', 'Nested'], '“Leaf / literal”')
})

test('unrepresentable raw slash group fails before native creation', async t => {
  const f = await fixture(t)
  await assert.rejects(async () => f.run({ title: 'Leaf', targetGroup: ['Team / literal'] }))
  assert.equal(f.calls.some(([kind]) => kind === 'create'), false)
})

test('native normalization is applied before verifying accepted user title', async t => {
  const f = await fixture(t)
  await assertNamed(f, await f.run({ title: '  \u001b[31mHello\u001b[0m\n  world  ', targetGroup: ['Team'] }), ['Team'], 'Hello world')
})

test('title-only does not inherit sender user-title group', async t => {
  const f = await fixture(t, { senderTitle: 'Parent / Existing' })
  await assertNamed(f, await f.run({ title: 'Independent' }), [], 'Independent')
})

test('inheritGroup copies exact parsed sender USER-title group', async t => {
  const f = await fixture(t, { senderTitle: '"Parent / literal" / Nested / Existing' })
  await assertNamed(f, await f.run({ title: 'New / leaf', inheritGroup: true }), ['"Parent / literal"', 'Nested'], '“New / leaf”')
})

test('inheritGroup does not copy a non-user fallback title hierarchy', async t => {
  const f = await fixture(t, { senderTitle: 'Auto / Guessed', senderSource: 'fallback' })
  await assertNamed(f, await f.run({ title: 'Independent', inheritGroup: true }), [], 'Independent')
})

test('true inheritance and explicit group are mutually exclusive before native create', async t => {
  const f = await fixture(t)
  await assert.rejects(async () => f.run({ title: 'Leaf', inheritGroup: true, targetGroup: [] }))
  assert.equal(f.calls.some(([kind]) => kind === 'create'), false)
})

test('explicit root group overrides sender grouping and group-only remains optional', async t => {
  const f = await fixture(t, { senderTitle: 'Parent / Existing' })
  await assertNamed(f, await f.run({ targetGroup: [] }), [], 'Untitled')
})

test('group-only creation can use Untitled without requiring a title field', async t => {
  const f = await fixture(t)
  await assertNamed(f, await f.run({ targetGroup: ['Group'] }), ['Group'], 'Untitled')
})

for (const args of [{}, { inheritGroup: false }]) test(`absent naming preserves blank native creation: ${JSON.stringify(args)}`, async t => {
  const f = await fixture(t, { senderTitle: 'Parent / Existing' })
  const receipt = await f.run(args)
  assert.equal(receipt.status, 'completed')
  assert.deepEqual(f.calls.find(([kind]) => kind === 'create')[1], { sessionId: receipt.sessionId, workspaceId: 'naming-workspace' })
  assert.equal(f.calls.some(([kind]) => kind === 'rename'), false)
  assert.equal((await f.ctx.sessionQuery.readTitleSnapshot(receipt.sessionId)).title, undefined)
  assert.deepEqual((await f.restored(receipt.sessionId)).snapshotEvents().map(event => event.type), ['session/end-seed'])
})

test('reported completion requires native rename actually appearing in snapshot', async t => {
  const f = await fixture(t, { dropRename: true })
  assert.notEqual((await f.run({ title: 'Requested', targetGroup: ['Group'] })).status, 'completed')
})

test('reported completion requires acknowledged title persistence', async t => {
  const f = await fixture(t, { flushOK: false })
  assert.notEqual((await f.run({ title: 'Requested' })).status, 'completed')
})

test('native byte truncation cannot silently complete a different requested title', async t => {
  const f = await fixture(t)
  const receipt = await f.run({ title: '界'.repeat(200) })
  assert.notEqual(receipt.status, 'completed')
  const accepted = (await f.ctx.sessionQuery.readTitleSnapshot(receipt.sessionId)).title
  assert.equal(accepted.source.kind, 'user')
  assert.ok(Buffer.byteLength(accepted.title, 'utf8') <= 512)
  assert.notEqual(accepted.title, '界'.repeat(200))
})

test('automatic human-message title handling cannot overwrite a native USER rename', async t => {
  const f = await fixture(t)
  const receipt = await f.run({ title: 'Pinned', targetGroup: ['Group'] })
  const before = await assertNamed(f, receipt, ['Group'], 'Pinned')
  const session = f.sessions.get(receipt.sessionId)
  const event = session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Automatic title candidate' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
  // Explicit dispatch at the detached-store boundary: no Agent/model runs.
  await f.ctx.parallel('session/event', session, event)
  assert.deepEqual(f.ctx.sessionTitle.get(session), before)
  assert.equal(session.snapshotEvents().filter(e => e.type === 'session/title').length, 1)
})

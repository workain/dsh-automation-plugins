// What is left of a child when its creation or its Host stops half way: the receipt, the permissions, who may use it, for whom it
// acts, and whether the session list still knows its parent. dsh's own packages do the work (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, load, MEMBER, member, messenger, ORG } from './workain-host.mjs'

const { setApprovalPolicy } = await load('@deepseek-ai/dsh-user-approval')

const KEY = 'workainSession/origin', RECORD = 'plugin:workain-session-messenger/origin'
const OWNER = { kind: 'user' }, CREATE = 'create_workspace_session', SEND = 'send_session_message'
const start = (t, options = {}) => startRealHost(t, { tenancy: false, permissions: true, ...options })
let operations = 0
const message = (source, text = 'text') => createUserMessage({ content: [{ type: 'text', text }], source })
async function use(h, agent, tool, args = {}, source = OWNER) {
  const before = h.answers(agent, tool).length
  h.play(agent.id, [[tool, { operationId: `op-${++operations}`, ...args }]], 'done')
  agent.followup(message(source))
  await until(() => h.answers(agent, tool).length > before && agent.status === 'idle', `an answer of ${tool}`)
  return h.answers(agent, tool).at(-1)
}
const child = (h, agent, args, source) => use(h, agent, CREATE, { child: true, title: 'A child', ...args }, source)
const reason = ({ refused, status }) => refused === undefined ? status : /^Session \w+: ([a-z-]+)/.exec(refused)?.[1] ?? refused
const rows = h => [...h.table('operations').entries()].map(([, value]) => value)
const records = (h, agent) => h.events(agent, RECORD).length
const may = (h, { session }) => [h.ctx.sandboxPolicy.resolve({ session }).mode, h.ctx.approval.overrideOf(session)]
const stored = async (h, id) => (await h.ctx.sessionQuery.filterSessions([{ kind: 'id', values: [id] }]))[0]?.header
/** What the session list reads for a session that is not loaded. */
async function listed(h, id) {
  assert.equal(h.ctx.sessions.get(id), undefined, 'not loaded')
  return h.ctx.sessionProjectionCache.cachedSnapshot(await stored(h, id), [KEY])?.values[KEY] ?? null
}
const report = h => h.logs.find(line => line.includes('had no stored parent'))
/** The numbers of the repair at the start, or `undefined` if nothing was missing. */
const counts = h => /of (\d+) children, (\d+) had no stored parent: (\d+) repaired, (\d+) without a record; (\d+) failed/.exec(report(h) ?? '')?.slice(1).map(Number)
const clearCache = home => rmSync(join(home, 'storage', 'session_projcache'), { recursive: true })

/** Where a creation can stop. Each one waits there until the test has copied the files, and fails after that. The first and the third leave no log. */
const STOPS = {
  'before dsh creates the session': (h, wait) => { h.ctx.sessionController.create = () => wait() },
  'before the child has its permissions': (h, wait) => { h.before = wait },
  'before the record is on the disk': (h, wait) => { const { flush } = h.ctx.sessions; h.ctx.sessions.flush = session => session.id === 'a' ? flush.call(h.ctx.sessions, session) : wait() },
  'before the row of the session list': (h, wait) => { h.ctx.sessionProjectionCache.write = () => wait() },
  'before the title': (h, wait) => { h.ctx.sessionController.rename = () => wait() },
  'after the title': (h, wait) => { const { rename } = h.ctx.sessionController; h.ctx.sessionController.rename = async (request) => { await rename(request); return wait() } },
}
const NO_LOG = ['before dsh creates the session', 'before the record is on the disk']
const people = (h) => { h.request(MEMBER, 'member'); h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' } }) }
/** The files of a Host that was killed while a session created a child. `meanwhile` happens before that, during the creation. */
async function cutOffFiles(t, where, { creator = 'read-only', meanwhile, ...options } = {}) {
  let h
  h = await start(t, { ...options, mount: (ctx) => { ctx.on('agent/created', async ({ agent }) => { if (agent.id !== 'a') await h?.before?.() }) } })
  const a = await h.session('a'), reached = Promise.withResolvers(), released = Promise.withResolvers()
  released.promise.catch(() => {})
  h.ctx.permissionPresets.set(a.session, creator)
  const { sessions } = h.ctx, flush = sessions.flush, onDisk = !NO_LOG.includes(where)
  STOPS[where](h, () => { reached.resolve(); return released.promise })
  const args = { operationId: 'cut-off', child: true, title: 'A child' }
  if (options.tenancy) people(h)
  h.play('a', [[CREATE, args]]); a.followup(message(options.tenancy ? byPerson(member) : OWNER))
  await reached.promise
  const [{ sessionId }] = rows(h)
  assert.equal(rows(h)[0].status, 'reserved')
  await meanwhile?.(h, a)
  await flush.call(sessions, a.session)
  // dsh writes a log in batches. This is the state after one of them, or before the first.
  if (onDisk) assert.equal(await flush.call(sessions, sessions.get(sessionId)), true)
  const home = h.copy()
  released.reject(Error('killed')); await h.stop()
  return { home, id: sessionId, args, onDisk }
}
async function cutOff(t, where) {
  const { home, id, args, onDisk } = await cutOffFiles(t, where)
  const h = await start(t, { home, attached: onDisk ? [id] : [] })
  return { h, a: await h.session('a', true), id, args }
}
for (const where of Object.keys(STOPS)) test(`a Host that stops ${where} leaves a settled receipt and no wider permissions`, async (t) => {
  const { h, a, id, args } = await cutOff(t, where)
  const again = await use(h, a, CREATE, args)
  const exists = await stored(h, id) !== undefined
  assert.deepEqual([again.status, again.reason, again.sessionId], [...exists ? ['unknown', 'stopped-during-creation'] : ['rejected', 'session-not-created'], id])
  assert.equal(exists, !NO_LOG.includes(where))
  assert.deepEqual([h.calls.create.length, rows(h).length], [0, 1], 'nothing is created again')
  assert.equal(reason(await use(h, a, CREATE, { ...args, title: 'Another' })), 'operation-id-reused-with-different-operation')
  if (!exists) return
  // Only the send opens the child here, as nobody else does.
  assert.equal((await use(h, a, SEND, { sessionId: id, message: 'x' })).status, 'accepted')
  const c = h.agents.get(id)
  assert.deepEqual([may(h, c), records(h, c)], [['read-only', 'ask'], 1])
})

test('a repeated call waits until the creation of before the stop has its result', async (t) => {
  const { home, id, args } = await cutOffFiles(t, 'after the title'), gate = Promise.withResolvers()
  const h = await start(t, { home, attached: [id], mount: (ctx) => {
    const { filterSessions } = ctx.sessionQuery
    ctx.sessionQuery.filterSessions = async function (filters, signal) { if (filters[0].values.includes(id)) await gate.promise; return filterSessions.call(this, filters, signal) }
  } })
  const a = await h.session('a', true), before = h.answers(a, CREATE).length
  h.play('a', [[CREATE, args]], 'done'); a.followup(message(OWNER))
  try {
    await until(() => h.model.requests.some(({ sessionId }) => sessionId === 'a'), 'the call')
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(h.answers(a, CREATE).length, before, 'no answer before the result is known')
  } finally { gate.resolve() }
  await until(() => h.answers(a, CREATE).length > before && a.status === 'idle', 'the answer')
  assert.equal(h.answers(a, CREATE).at(-1).reason, 'stopped-during-creation')
})

test('a child whose creation cannot be finished is refused to agents until a person writes there', async (t) => {
  const { h, a, id } = await cutOff(t, 'before the child has its permissions')
  const { installAnchor } = h.ctx.profileContext
  h.ctx.profileContext.installAnchor = '/nowhere/package.json'
  const send = () => use(h, a, SEND, { sessionId: id, message: 'x' })
  const refused = await send()
  assert.equal(reason(refused), 'child-unfinished'); assert.match(refused.refused, /a person can write in it/)
  const c = h.agents.get(id)
  assert.deepEqual([c.inbox.nextTurn.length, may(h, c)[0], h.table('receipts').size], [0, 'workspace-write', 0], 'it has the wider default')
  h.play(id, 'done'); c.followup(message(OWNER)); await until(() => h.events(c, 'turn/end').length === 1 && c.status === 'idle')
  h.ctx.profileContext.installAnchor = installAnchor
  assert.equal((await send()).status, 'accepted')
  assert.equal(may(h, c)[0], 'workspace-write', 'the person has seen it so')
})

/** What can happen to the creator while its child is created. In the first case the child gets its permissions later, in the others never. */
const custom = (h, a) => { h.ctx.permissionPresets.set(a.session, 'read-only'); setApprovalPolicy(a.session, 'never') }
const MEANWHILE = {
  nothing: undefined,
  'an ordinary preset': (h, a) => { h.ctx.permissionPresets.set(a.session, 'read-only') },
  'settings of its own': custom,
}
for (const tenancy of [false, true]) for (const [name, meanwhile] of Object.entries(MEANWHILE)) test(`after a stop a child is finished with what its creator has then: ${name}, ${tenancy ? 'organization' : 'single owner'}`, async (t) => {
  const { home, id } = await cutOffFiles(t, 'before the child has its permissions', { creator: 'danger-full-access', meanwhile, tenancy })
  // Whoever opens the child first: its creator may be loaded or not.
  for (const loaded of [true, false]) {
    const own = `${home}-${loaded}`
    cpSync(home, own, { recursive: true }); t.after(() => rmSync(own, { recursive: true, force: true }))
    const h = await start(t, { home: own, attached: [id], tenancy })
    if (tenancy) people(h)
    if (loaded) await h.session('a', true)
    const c = await h.session(id, true), a = h.agents.get('a') ?? await h.session('a', true)
    const sent = reason(await use(h, a, SEND, { sessionId: id, message: 'x' }, tenancy ? byPerson(member) : OWNER))
    assert.deepEqual([sent, may(h, c), records(h, c)], meanwhile ? ['child-unfinished', ['workspace-write', 'ask'], 0] : ['accepted', ['workspace-write', tenancy ? 'never' : 'ask'], 1], `creator loaded: ${loaded}`)
    await h.stop()
  }
})

test('a child stays unfinished if its creator cannot be read, or has another agent preset', async (t) => {
  const { home, id } = await cutOffFiles(t, 'before the child has its permissions')
  const h = await start(t, { home, attached: [id], presets: { main: false, other: false } })
  const { inspectSession } = h.ctx.sessionQuery, { presetForSession } = h.ctx.agentPresets, attempts = []
  const open = async () => { const c = h.agents.get(id) ?? await h.session(id, true); attempts.push([may(h, c)[0], records(h, c)]) }
  h.ctx.sessionQuery.inspectSession = async () => { throw Error('damaged') }
  await open()
  h.ctx.sessionQuery.inspectSession = inspectSession
  h.ctx.agentPresets.presetForSession = session => session.id === id ? 'main' : 'other'
  const again = async () => { await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin }
  await again(); await open()
  h.ctx.agentPresets.presetForSession = presetForSession
  await again(); await open()
  assert.deepEqual(attempts, [['workspace-write', 0], ['workspace-write', 0], ['read-only', 1]])
})

test('a second messenger finishes a child that is open already', async (t) => {
  const { h, id } = await cutOff(t, 'before the child has its permissions')
  await h.plugin.dispose()
  const c = await h.session(id, true)
  assert.deepEqual([may(h, c)[0], records(h, c)], ['workspace-write', 0], 'without the messenger nothing finishes it')
  await h.ctx.plugin(messenger, {})
  assert.deepEqual([may(h, c), records(h, c)], [['read-only', 'ask'], 1])
})

/** An organization's Host where a member's session created a child. */
async function withChild(t, { limits, ...options } = {}) {
  const h = await start(t, { tenancy: true, ...options })
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.rules = () => h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' }, absentDays: 30, ...(limits ? { limits } : {}) })
  h.rules()
  const a = await h.session('a'), b = await h.session('b')
  const { sessionId } = await child(h, a, {}, byPerson(member))
  return { h, a, b, c: h.agents.get(sessionId), id: sessionId }
}
test('a child that lost its ledger row acts for nobody until a person writes there', async (t) => {
  const { h, a, b, c } = await withChild(t)
  const write = async () => { h.play('b', 'done'); b.followup(message(byPerson(admin))); await until(() => h.events(b, 'turn/end').length === 1 && b.status === 'idle') }
  await write()
  for (const [key, row] of h.table('operations').entries()) if (row.sessionId === c.id) await h.table('operations').deleteMany([key])
  const depth = h.ctx.sessionProjections.snapshot(c.session, [KEY]).values[KEY]
  assert.deepEqual(depth, { parentSessionId: 'a', depth: 1 }, 'the parent is in the log')
  const timer = () => use(h, c, SEND, { sessionId: 'a', message: 'x' }, h.timer(c, 'a'))
  assert.equal(reason(await timer()), 'no-identity')
  // Such a message acts for the person it names, as in every session. The turns after it do not.
  const queued = { ...byPerson(admin), via: 'x', cause: { sessionId: 'b', turn: 1 } }
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, queued)).status, 'accepted')
  assert.equal(reason(await timer()), 'no-identity', 'after a message that a plugin queued')
  // Such a turn seen from another session, where a timer fires that it set. Its own timer is known, only its owner is not.
  assert.equal(reason(await use(h, c, SEND, { sessionId: 'a', message: 'x' }, h.timer(a))), 'no-identity')
  const [{ data: { turn: setting } }] = h.events(c, 'turn/start').slice(-1)
  assert.equal(reason(await use(h, b, SEND, { sessionId: 'a', message: 'x' }, { kind: 'schedule', setBy: [{ sessionId: c.id, turn: setting }] })), 'timer-people-not-found')
  h.play(c.id, 'done'); c.followup(message({ kind: 'webhook', channel: 'x' })); await until(() => c.status === 'idle')
  assert.equal(reason(await timer()), 'no-identity', 'after a webhook')
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, byPerson(member))).status, 'accepted')
  const [{ data: { turn } }] = h.events(c, 'turn/start').slice(-1)
  assert.equal(reason(await timer()), 'timer-people-not-found', 'a timer that was set while the child acted for nobody')
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, { kind: 'schedule', setBy: [{ sessionId: c.id, turn }] })).status, 'accepted', 'for the person who wrote')
  assert.equal(reason(await child(h, c, {}, byPerson(member))), 'origin-unclear')
})

test('whoever a child without its ledger row still knows must be allowed to act, also where its turns lead', async (t) => {
  const { h, c } = await withChild(t), d = await h.session('d')
  for (const [key, row] of h.table('operations').entries()) if (row.sessionId === c.id) await h.table('operations').deleteMany([key])
  // The only trace of the admin is a message that a plugin queued in the child in their name.
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, { ...byPerson(admin), via: 'x', cause: { sessionId: 'a', turn: 1 } })).status, 'accepted')
  assert.equal(reason(await use(h, c, SEND, { sessionId: 'a', message: 'x' }, OWNER)), 'no-identity', 'a turn that nobody signed')
  const [{ data: { turn } }] = h.events(c, 'turn/start').slice(-1), from = { sessionId: c.id, turn }
  assert.equal((await use(h, d, SEND, { sessionId: 'a', message: 'x' }, byPerson(member))).status, 'accepted')
  const timer = tool => use(h, d, tool, tool === SEND ? { sessionId: 'a', message: 'x' } : { operationId: undefined }, { kind: 'schedule', setBy: [from] })
  const queued = tool => use(h, d, tool, tool === SEND ? { sessionId: 'a', message: 'x' } : { operationId: undefined }, { ...byPerson(member), via: 'x', cause: from })
  const LIST = 'list_workspace_sessions'
  assert.deepEqual([reason(await timer(SEND)), reason(await queued(SEND))], ['timer-people-not-found', 'message-without-record'])
  assert.deepEqual([(await timer(LIST)).refused, (await queued(LIST)).refused], [undefined, undefined])
  h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' }, stoppedPeople: [ADMIN] })
  for (const act of [timer, queued]) for (const tool of [LIST, SEND]) assert.equal(reason(await act(tool)), 'person-stopped')
})

test('the turn after a job of a child without its ledger row acts for nobody either', async (t) => {
  const { h, c } = await withChild(t)
  for (const [key, row] of h.table('operations').entries()) if (row.sessionId === c.id) await h.table('operations').deleteMany([key])
  // Its log names the admin, whom a plugin wrote for. That is not enough to act for them.
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, { ...byPerson(admin), via: 'x', cause: { sessionId: 'a', turn: 1 } })).status, 'accepted')
  h.play(c.id, [h.job], 'started', [[SEND, { operationId: 'after-the-job', sessionId: 'a', message: 'x' }]], 'done')
  c.followup(message(OWNER)); await until(() => h.events(c, 'turn/end').length === 2 && c.status === 'idle', 'the turn that starts the job')
  writeFileSync(join(h.own.path, 'release'), '')
  await until(() => h.answers(c, SEND).length === 2 && c.status === 'idle', 'the turn after the job')
  assert.equal(h.events(c, 'user/message').at(-1).data.source.kind, 'tool-jobs')
  assert.equal(reason(h.answers(c, SEND)[1]), 'no-identity')
})

test('a child that is archived longer than receipts are kept and then restored has lost its row', async (t) => {
  let ahead = 0
  const system = Date.now, { h, a, c, id } = await withChild(t, { now: () => system() + ahead, limits: { receiptDays: 7 } })
  h.archived.push(id)
  ahead = 8 * 24 * 3600 * 1000
  const another = await use(h, a, CREATE, {}, byPerson(member)); assert.equal(another.status, 'completed', another.refused)
  assert.equal(rows(h).some(row => row.sessionId === id), false, 'the row went with the old receipts')
  h.archived.length = 0
  assert.equal(reason(await use(h, c, SEND, { sessionId: 'a', message: 'x' }, h.timer(c, 'a'))), 'no-identity')
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'x' }, byPerson(member))).status, 'accepted')
})

test('forward again after a return to an older version: with its files a child has nobody, with the files that were set aside it has its people', async (t) => {
  const { h, a, b, id } = await withChild(t)
  assert.equal((await use(h, a, SEND, { sessionId: b.id, message: 'x' }, byPerson(member))).status, 'accepted')
  await until(() => b.status === 'idle')
  const both = ['workspace_session_lifecycle.json', 'workspace_session_messenger.json'], aside = h.copy(), older = h.copy()
  // What the older version leaves: its own files, in its own version, without anything of the time before.
  for (const name of both) {
    const path = join(older, 'storage', name), file = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(file.unit.version, 4)
    writeFileSync(path, JSON.stringify({ ...file, unit: { ...file.unit, version: 2 }, tables: {} }))
  }
  const set = h.timer(a)
  await h.stop()
  for (const [home, expected] of [[older, 'no-identity'], [aside, 'accepted']]) {
    const next = await start(t, { tenancy: true, home, attached: [b.id, id] })
    assert.deepEqual(await listed(next, id), { parentSessionId: 'a', depth: 1 })
    next.request(MEMBER, 'member')
    const c = await next.session(id, true)
    await next.session('b', true)
    const timer = () => use(next, c, SEND, { sessionId: b.id, message: 'x' }, set)
    assert.equal(reason(await timer()), expected)
    assert.equal((await use(next, c, SEND, { sessionId: b.id, message: 'x' }, byPerson(member))).status, 'accepted')
    assert.equal(reason(await timer()), 'accepted')
    await next.stop()
  }
})

/** A Host with this many children, and what its files are after `change`. */
async function family(t, count, change) {
  const h = await start(t, { config: { limits: { liveChildren: 100, createsPerMinute: 100, createsPerRootTurn: 100 } } }), a = await h.session('a')
  await change.before?.(h)
  const ids = []
  for (let i = 0; i < count; i++) ids.push((await child(h, a)).sessionId)
  assert.ok(ids.every(Boolean))
  await change.work?.(h, ids)
  let home
  if (change.kill) { home = h.copy(); await h.stop() } else { await h.stop(); home = h.copy() }
  change.files?.(home, ids)
  return { home, ids }
}
const COLD = {
  'a normal restart': { missing: 0 },
  'a kill right after the creation': { kill: true, missing: 0 },
  'a kill during the first turn of each': { kill: true, missing: 0, work: async (h, ids) => {
    for (const id of ids) {
      h.play(id, FOREVER); h.agents.get(id).followup(message(OWNER))
      await until(() => h.model.requests.some(({ sessionId }) => sessionId === id), 'the first turn')
      await h.ctx.sessions.flush(h.ctx.sessions.get(id))
    }
  } },
  'a kill between the record and the row of the list': { kill: true, missing: 5, before: (h) => { h.ctx.sessionProjectionCache.write = async () => {} } },
  'a cleared cache': { missing: 5, files: clearCache },
}
for (const [name, { missing, ...change }] of Object.entries(COLD)) test(`after ${name} ${missing} of 5 children lack their parent, and the repair brings that to 0`, async (t) => {
  const { home, ids } = await family(t, 5, change)
  const h = await start(t, { home, attached: ids, settle: false })
  const lacking = (await Promise.all(ids.map(id => listed(h, id)))).filter(value => value === null).length
  // Until the repair the list reads such a child as a session without a parent. It is no error.
  await h.settle()
  if (missing) await until(() => report(h), 'the repair')
  await until(async () => (await Promise.all(ids.map(id => listed(h, id)))).every(value => value?.parentSessionId === 'a' && value.depth === 1), 'every parent')
  t.diagnostic(`${name}: ${lacking} of ${ids.length} children without a parent after the start, 0 after the repair`)
  assert.equal(lacking, missing)
  assert.deepEqual(counts(h), missing ? [5, missing, missing, 0, 0] : undefined)
  assert.equal(ids.some(id => h.agents.get(id)), false, 'nothing was started')
})

test('the repair leaves out archived children, and one that is opened while its log is read', async (t) => {
  const { home, ids } = await family(t, 3, { files: clearCache }), [archived, opened, other] = ids, cold = []
  let h
  h = await start(t, { home, attached: ids, settle: false, mount: (ctx) => {
    ctx.workspaceRegistry.archivedSessionIds.push(archived)
    const { open } = ctx.sessionPersistence, { coldSnapshot } = ctx.sessionProjectionCache
    ctx.sessionProjectionCache.coldSnapshot = function (header, ...rest) { cold.push(header.id); return coldSnapshot.call(this, header, ...rest) }
    ctx.sessionPersistence.open = async function (id, mode, ...rest) {
      const handle = await open.call(this, id, mode, ...rest)
      if (id !== opened || mode !== 'read' || h.agents.get(opened)) return handle
      const { close } = handle
      handle.close = async function () { await close.call(this); await h.session(opened, true) }
      return handle
    }
  } })
  await h.settle(); await until(() => report(h), 'the repair')
  assert.ok(h.agents.get(opened), 'it was opened meanwhile')
  assert.deepEqual([counts(h), cold], [[2, 2, 1, 0, 0], [other]])
  assert.equal(await listed(h, archived), null, 'if it is restored now, the list does not know its parent')
})

test('a creation that could not be settled counts as a live child', async (t) => {
  const { home, args } = await cutOffFiles(t, 'before dsh creates the session')
  const h = await start(t, { home, config: { limits: { liveChildren: 1 } }, mount: (ctx) => {
    const { filterSessions } = ctx.sessionQuery
    ctx.sessionQuery.filterSessions = async function () { ctx.sessionQuery.filterSessions = filterSessions; throw Error('not readable') }
  } })
  const a = await h.session('a', true)
  assert.equal(reason(await child(h, a)), 'child-limit')
  assert.deepEqual(rows(h).map(row => [row.origin.operationId, row.status]), [[args.operationId, 'reserved']])
})

test('a child without a record cannot create children', async (t) => {
  const { h, id } = await cutOff(t, 'before the child has its permissions')
  h.ctx.profileContext.installAnchor = '/nowhere/package.json'
  const c = await h.session(id, true)
  assert.equal(records(h, c), 0)
  assert.equal(reason(await child(h, c)), 'origin-unclear')
})

test('a damaged log does not stop the repair of the others, or the start', async (t) => {
  const { home, ids } = await family(t, 3, { files: clearCache })
  const [file] = readdirSync(join(home, 'sessions'), { recursive: true }).map(String).filter(name => name.includes(ids[0]) && name.includes('.jsonl'))
  writeFileSync(join(home, 'sessions', file), 'not a log')
  const h = await start(t, { home, attached: ids })
  await until(() => report(h), 'the repair')
  const [children, , repaired, , failed] = counts(h)
  assert.deepEqual([children, repaired, failed], [3, 2, 1])
  for (const id of ids.slice(1)) await until(async () => (await listed(h, id))?.parentSessionId === 'a', 'the parent')
})

test('while nobody knows yet which type of Host this is, a child gets the narrower permissions and agents have no tools', async (t) => {
  const { home, id } = await cutOffFiles(t, 'before the child has its permissions')
  const h = await start(t, { home, attached: [id], settle: false }), a = await h.session('a', true)
  const c = await h.session(id, true)
  assert.deepEqual([may(h, c), records(h, c)], [['read-only', 'ask'], 1])
  assert.equal(reason(await use(h, a, SEND, { sessionId: id, message: 'x' })), 'host-starting')
  assert.equal(reason(await child(h, a)), 'host-starting')
})

test('a message that nobody signed is a person on a single-owner Host only', async (t) => {
  // It decides whether an unfinished child is open to agents. The same files, once as either type of Host, and once before that is known.
  for (const [options, expected] of [[{}, 'accepted'], [{ tenancy: true }, 'child-unfinished'], [{ settle: false }, 'host-starting']]) {
    const { home, id } = await cutOffFiles(t, 'before the child has its permissions')
    const h = await start(t, { home, attached: [id], ...options }), a = await h.session('a', true), { installAnchor } = h.ctx.profileContext
    if (options.tenancy) people(h)
    h.ctx.profileContext.installAnchor = '/nowhere/package.json'
    const c = await h.session(id, true)
    h.play(id, 'done'); c.followup(message(OWNER)); await until(() => h.events(c, 'turn/end').length === 1 && c.status === 'idle')
    h.ctx.profileContext.installAnchor = installAnchor
    assert.equal(reason(await use(h, a, SEND, { sessionId: id, message: 'x' }, options.tenancy ? byPerson(member) : OWNER)), expected)
    await h.stop()
  }
})

test('the plugin starts and stops while the Host is still loading', async (t) => {
  const { home, ids } = await family(t, 1, { files: clearCache })
  const h = await start(t, { home, attached: ids, settle: false })
  assert.equal(report(h), undefined)
  await h.stop()
})

test('ledgers of 0.3.2 and of the unreleased 0.4.0 load, and their sessions work', async (t) => {
  for (const version of [1, 2]) {
    const { home, ids } = await family(t, 1, { files: (root) => {
      const files = readdirSync(join(root, 'storage'), { recursive: true }).map(String).filter(name => /workspace_session_\w+.*\.json$/.test(name))
      assert.ok(files.length > 0)
      for (const file of files) {
        const path = join(root, 'storage', file), text = readFileSync(path, 'utf8')
        assert.match(text, /"version":\s*4\b/)
        writeFileSync(path, text.replace(/("version":\s*)4\b/, `$1${version}`).replace(/,\s*"origin":\s*\{[^}]*\}/g, ''))
      }
    } })
    const h = await start(t, { home, attached: ids }), a = await h.session('a', true)
    // The copied files are in another folder than the session was made for.
    h.ctx.permissionPresets.set(a.session, 'read-only')
    assert.equal(rows(h).length, 1); assert.equal(rows(h)[0].origin, undefined, `the row is as version ${version} wrote it`)
    assert.equal((await use(h, a, SEND, { sessionId: ids[0], message: 'x' })).status, 'accepted')
    assert.equal((await child(h, a)).status, 'completed')
    await h.stop()
  }
})

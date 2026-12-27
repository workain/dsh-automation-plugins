/**
 * A Host made of the real packages: cordis, sessions, projections, storage, remote access, and the Workain
 * identity, tenancy and org-scope plugins from their TypeScript source. Stand-ins are named where they are made.
 *
 * DSH_INSTALL_DIR      the installed @deepseek-ai/dsh package
 * WORKAIN_PLUGINS_DIR  a checkout of workain/dsh-workain-plugins that has identity 0.3.1
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dshInstallAnchor } from './dsh-install.mjs'

const plugins = process.env.WORKAIN_PLUGINS_DIR
if (!plugins || !isAbsolute(plugins) || !existsSync(join(plugins, 'packages/identity/src/people.ts'))) {
  throw new Error('Set WORKAIN_PLUGINS_DIR to the absolute path of a workain/dsh-workain-plugins checkout with identity 0.3.1 or later (packages/identity/src/people.ts).')
}
const require = createRequire(dshInstallAnchor())
const SOURCES = { '@deepseek-ai/dsh-experimental-tenancy': 'tenancy/src/index.ts', '@deepseek-ai/dsh-experimental-tenancy/types': 'tenancy/src/principal.ts',
  '@deepseek-ai/dsh-workain-identity': 'identity/src/index.ts' }
const installed = pathToFileURL(join(require.resolve('@deepseek-ai/dsh-client-connection/package.json'), '..') + '/').href
const pluginRoot = pathToFileURL(join(plugins, 'packages') + '/').href
// Packages resolve from the installed dsh, so everything shares one copy of each. The plugins run from source.
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(SOURCES, specifier)) return { url: pluginRoot + SOURCES[specifier], shortCircuit: true }
    const ours = context.parentURL?.startsWith(pluginRoot) || context.parentURL?.startsWith(installed) || context.parentURL?.includes('/dsh-session-messenger/') || (process.env.MESSENGER_DIR && context.parentURL?.startsWith(pathToFileURL(process.env.MESSENGER_DIR).href))
    if (ours && !/^(\.|node:|file:)/.test(specifier)) return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (!(url.startsWith(pluginRoot) || url.startsWith(installed)) || !url.endsWith('.ts')) return next(url, context)
    return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }) }
  },
})
export const load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { default: SessionStore } = await load('@deepseek-ai/dsh-session')
const { default: SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
const { default: RemoteAccessService } = await load('@deepseek-ai/dsh-api-remote-access')
const { JsonStorageBackend } = await load('@deepseek-ai/dsh-storage-json')
const { DomainFacility } = await load('@deepseek-ai/dsh-storage-domain')
export const { createUserMessage } = await load('@deepseek-ai/dsh-llm/message')
/** The connection's own Peer, which its package does not export. */
export const { Peer } = await import(installed + 'src/peer.ts')
export const identityPlugin = await import(pluginRoot + 'identity/src/index.ts')
export const tenancyPlugin = await import(pluginRoot + 'tenancy/src/index.ts')
export const orgScopePlugin = await import(pluginRoot + 'org-scope/src/index.ts')
// MESSENGER_DIR runs the same tests on another version of the package, for example 0.3.2, to see them fail there.
export const messenger = await import(process.env.MESSENGER_DIR ? pathToFileURL(join(process.env.MESSENGER_DIR, 'runtime-v031/index.js')).href : '../runtime-v031/index.js')

let operation = 0
export const DAY = 24 * 60 * 60 * 1000
export const ORG = '3', ADMIN = '7', MEMBER = '8', OTHER = '9'
const KEY = Buffer.alloc(32, 5)
export const tenant = (subjectId, ...roles) => ({ kind: 'tenant', tenantId: ORG, subjectId, roles, displayName: 'not-for-logs' })
export const admin = tenant(ADMIN, 'tenant-admin'), member = tenant(MEMBER, 'tenant-member')
/** What the session controller records for a prompt of this person. */
export const byPerson = principal => ({ kind: 'user', rpcId: 'request-1', principal })

/**
 * @param options.tenancy mounts the Workain plugins; `false` is a single-owner Host.
 * @param options.settle `false` leaves the loader loading until `host.settle()`.
 * @param options.files files for `DSH_HOME/.workain`, written before anything starts.
 * @param options.stack mounts the real agent loop, tools and storage instead of the stand-ins (real-host.mjs).
 * @param options.now the messenger's own clock, so that a test can move it without making the other plugins' data stale.
 * @param options.home an existing home: the same Host after a restart.
 */
export async function startHost(t, { tenancy = true, settle = true, entries, config, home, more, stack, now, files = {} } = {}) {
  const root = home ?? mkdtempSync(join(tmpdir(), 'messenger-host-'))
  const dir = join(root, '.workain')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'identity.key'), JSON.stringify({ v: 1, ws: Number(ORG), hgen: 2, key: KEY.toString('base64url') }))
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  const ctx = new Context(), logs = []
  for (const level of ['debug', 'info', 'warn', 'error']) ctx.logger[level] = (...args) => { logs.push(args.map(String).join(' ')) }
  let settleLoader
  const settled = new Promise((resolve) => { settleLoader = resolve })
  if (settle) settleLoader()
  // Stand-in: the loader, reduced to what the plugins read of it.
  const names = entries ?? (tenancy ? ['@deepseek-ai/dsh-workain-identity', '@deepseek-ai/dsh-experimental-tenancy'] : ['@local/dsh-session-messenger'])
  ctx.provide('loader', { entries: () => names.map(name => ({ options: { name } })), await: () => settled })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(RemoteAccessService)
  const backend = new JsonStorageBackend(join(root, 'storage'))
  const facility = new DomainFacility({ storage: { backend: { get: () => backend } }, emit() {}, logger: ctx.logger }, { backend: 'json' })
  ctx.provide('storageDomain', facility)
  // Stand-in: the connection keeps the resolver that identity registers, so `request` is a real admission.
  let resolver
  ctx.provide('connection', { endPeers() {}, registerPrincipalResolver: (value) => { resolver = value; return () => {} }, fetch: { registerAdmission: () => () => {} } })
  // Stand-ins: the workspace registry, the agents, the queries and the controller, without a model or a loop.
  let agents = new Map()
  const workspaces = [], calls = { create: [], archive: [] }, stoppedWith = []
  let registryTail = Promise.resolve()
  const archived = []
  const workspace = (id) => {
    const value = { id, createdAt: '2026-12-01T00:00:00Z', path: join(root, id), sessionIds: [] }
    workspaces.push(value)
    return value
  }
  const own = workspace('workspace-1')
  let session = (id, place = own, seed) => {
    const value = ctx.sessions.create(id, seed === undefined ? {} : { seed: seed.snapshotEvents() })
    const agent = { id, session: value, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup(message) { this.inbox.nextTurn.push(message) }, send(message) { this.inbox.nextTurn.push(message) } }
    agents.set(id, agent)
    place.sessionIds.push(id)
    return agent
  }
  if (!stack) {
    ctx.provide('agents', { get: id => agents.get(id) })
    // Stand-ins: one permission preset, which every session has and which has no folder. real-host.mjs can mount dsh's own.
    const overrideOf = session => session.snapshotEvents().findLast(({ type }) => type === 'approval/policy')?.data.policy, preset = { sandbox: 'read-only', approval: 'ask' }
    ctx.provide('approval', { overrideOf })
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: preset.sandbox, workspaceRoot: own.path }) })
    ctx.provide('permissionPresets', { resolve: () => preset, set() {}, current: session => overrideOf(session) === undefined ? 'reading' : 'custom' })
  }
  ctx.provide('workspaceRegistry', { list: () => workspaces, get: id => workspaces.find(item => item.id === id), archivedSessionIds: archived, pinnedSessionIds: [],
    // As in dsh: one operation at a time, a refusal while something works, and with `stopActivity` first the archive and then the stop.
    archiveSession(sessionId, { stopActivity = false } = {}) {
      const run = registryTail.then(async () => {
        if (archived.includes(sessionId)) return
        const activity = stopActivity ? [] : await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
        if (activity.length > 0) throw Object.assign(new Error(`session "${sessionId}" is active`), { name: 'WorkspaceActiveSessionError', activity })
        calls.archive.push(sessionId); archived.push(sessionId)
        if (stopActivity) { stoppedWith.push(sessionId); await ctx.parallel('workspace/session-stop', { sessionId }) }
      })
      registryTail = run.catch(() => {})
      return run
    } })
  if (!stack) ctx.provide('sessionQuery', {
    async listSessions() { return [...agents.values()].map(agent => ({ header: agent.session.header })) },
    async filterSessions([{ values }]) { return values.filter(id => agents.has(id)).map(id => ({ header: agents.get(id).session.header, formatStatus: 'current' })) },
    // Like the real one, which also reads sessions that are not loaded.
    async inspectSession(id, read) {
      const session = agents.get(id)?.session ?? ctx.sessions.get(id)
      if (!session) throw Error('unknown session')
      return read(session)
    },
    async readTitleSnapshots(ids) { return ids.map(id => ({ status: 'fulfilled', value: { session: agents.get(id).session.header, title: { title: `Title ${id}` } } })) },
    async observeSession(id) { return { header: agents.get(id).session.header, projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } }, [Symbol.dispose]() {} } },
  })
  if (!stack) ctx.provide('systemPrompt', { getSectionOrder: () => 1, section: () => () => {} })
  let tools = new Map()
  const guards = new Set()
  if (!stack) ctx.provide('tools', { register: (tool) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) }, guard: (check) => { guards.add(check); return () => guards.delete(check) } })
  ctx.provide('profileContext', { home: root, installAnchor: dshInstallAnchor() })
  if (stack) ({ agents, session, tools } = await stack({ ctx, root, own, calls }))
  else if (more) await more({ ctx, agents, session, own })
  else ctx.provide('sessionController', {
    async resolveAgent(id) { return { agent: agents.get(id) } },
    async create(request) { calls.create.push(request); session(request.sessionId); return { sessionId: request.sessionId, agentPreset: 'default' } },
  })
  // Without a persistence plugin nothing acknowledges a flush.
  if (!stack) ctx.sessions.flush = async () => true

  const mount = {
    identity: () => ctx.plugin(identityPlugin, { keyFile: join(dir, 'identity.key') }),
    tenancy: () => ctx.plugin(tenancyPlugin, {}),
    orgScope: () => ctx.plugin(orgScopePlugin, { refreshMs: 10000, workspaceRoots: [] }),
  }
  if (tenancy) { await mount.identity(); await mount.tenancy(); await mount.orgScope() }
  const systemClock = Date.now
  // The messenger takes its clock while it starts.
  if (now) Date.now = now
  let plugin
  try { plugin = await ctx.plugin(messenger, config ?? {}) } finally { Date.now = systemClock }
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await ctx.fiber.dispose(); await facility.closeAll(); await backend.close()
  }
  // The folder goes last: while it stops, the Host still writes.
  t.after(async () => { try { await stop() } finally { rmSync(root, { recursive: true, force: true }) } })


  const policyFile = join(dir, 'agent-policy.json')
  const host = {
    ctx, root, logs, calls, stoppedWith, agents, own, workspace, archived, mount, plugin, stop, policyFile, tools, guards, session,
    settle: async () => { settleLoader(); await new Promise(resolve => setImmediate(resolve)) },
    /** Write the policy the way harness-control does: a new file that replaces the old one. */
    policy(value) {
      const temporary = `${policyFile}.tmp`
      writeFileSync(temporary, typeof value === 'string' ? value : JSON.stringify({ version: 1, ...value }))
      renameSync(temporary, policyFile)
    },
    /** One verified request of this person, as the front door makes it. */
    request(subjectId, role, at = Date.now()) {
      const iat = Math.floor(at / 1000)
      const text = Buffer.from(JSON.stringify({ uid: Number(subjectId), username: 'not-for-logs', ws: Number(ORG), role, iat, exp: iat + 60, hgen: 2 })).toString('base64url')
      const result = resolver({ headers: { 'x-workain-assertion': `v1.${text}.${createHmac('sha256', KEY).update(text, 'ascii').digest('base64url')}` } })
      assert.equal(result.rejection, undefined)
      return result.principal
    },
    table: name => facility.get(name === 'receipts' ? 'workspace_session_messenger' : 'workspace_session_lifecycle').table(name),
    turns: new Map(),
    /** The agent turn that a test's timer was set in, unless the test says something else about it: the one before, or the last one elsewhere. */
    lastTurn: undefined,
    /** Open a turn that these message sources started. */
    turn(agent, ...sources) {
      const turn = (host.turns.get(agent.id) ?? 0) + 1
      if (turn > 1) agent.session.append('turn/end', { turn: turn - 1, reason: { kind: 'completed' } })
      host.turns.set(agent.id, turn)
      agent.session.append('turn/start', { turn })
      const before = turn > 1 ? { sessionId: agent.id, turn: turn - 1 } : host.lastTurn
      host.lastTurn = { sessionId: agent.id, turn }
      return sources.map(source => host.message(agent, !source.id && ['schedule', 'extended-schedule', 'goal'].includes(source.kind) && !('setBy' in source) && before
        ? { ...source, setBy: [before] } : source))
    },
    message(agent, source) {
      const message = source.id ? source : createUserMessage({ content: [{ type: 'text', text: 'text' }], source })
      // A schedule that fired is queued for a turn of its own. A test that means dsh's note about a change queues it itself.
      if (source.kind === 'schedule' && !source.id) agent.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      return message
    },
    /** Call one tool; answers its result, or the code it was refused with. */
    async call(agent, name, args = {}) {
      const key = ['send', 'create', 'archive'].includes(name) ? { operationId: `operation-${++operation}` } : {}
      const tool = tools.get({ list: 'list_workspace_sessions', send: 'send_session_message', create: 'create_workspace_session', archive: 'archive_workspace_session', stop: 'stop_workspace_session' }[name])
      try {
        return JSON.parse(await tool.execute({ ...key, ...args }, { agent, signal: new AbortController().signal }))
      } catch (error) {
        const code = /^Session (access|lifecycle|messenger): ([\s\S]+)$/.exec(error.message)?.[2]
        if (code === undefined) throw error
        // This one tells the agent what to do instead (access-identity.test.mjs has the text).
        return { refused: code.startsWith('no-identity. ') ? 'no-identity' : code }
      }
    },
  }
  return host
}

/** Every tool once, on `target`: the reason each was refused with, or `ok`. */
export async function outcomes(host, agent, target) {
  const result = {}, tables = [host.table('receipts'), host.table('operations')]
  const before = tables.map(table => new Set(table.keys()))
  for (const [name, args] of [['list', {}], ['send', { sessionId: target.id, message: 'hello' }], ['create', {}], ['archive', { sessionId: target.id }]]) {
    const answer = await host.call(agent, name, args)
    result[name] = answer.refused ?? (['accepted', 'completed', undefined].includes(answer.status) ? 'ok' : answer.status)
    if (name === 'send') target.inbox.nextTurn.length = 0
    if (name === 'archive') host.archived.length = 0
  }
  // Take these calls back out of the ledger, or the rate limits would answer the next question.
  for (const [index, table] of tables.entries()) await table.deleteMany([...table.keys()].filter(key => !before[index].has(key)))
  return result
}
export const all = value => ({ list: value, send: value, create: value, archive: value })

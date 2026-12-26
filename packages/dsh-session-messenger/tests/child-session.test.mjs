// A session that an agent creates as a child of its own: what it is called, what it may do, how many there can be, and what the
// session list learns about it. dsh's own packages do the work (real-host.mjs); what happens after a stop is in child-recovery.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, load, MEMBER, member, messenger, ORG, OTHER, tenant } from './workain-host.mjs'

const { buildForkSeed } = await load('@deepseek-ai/dsh-session')
const { setApprovalPolicy } = await load('@deepseek-ai/dsh-user-approval')
const KEY = 'workainSession/origin', RECORD = 'plugin:workain-session-messenger/origin'
const OWNER = { kind: 'user' }, CREATE = 'create_workspace_session', LIST = 'list_workspace_sessions', SEND = 'send_session_message'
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
/** One turn with one call of a tool, as the model would make it. Answers what the tool said. */
async function use(h, agent, tool, args = {}, source = OWNER) {
  const before = h.answers(agent, tool).length
  h.play(agent.id, [[tool, { operationId: `op-${++operations}`, ...args }]], 'done')
  agent.followup(message(source))
  await until(() => h.answers(agent, tool).length > before && agent.status === 'idle', `an answer of ${tool}`)
  return h.answers(agent, tool).at(-1)
}
const child = (h, agent, args, source) => use(h, agent, CREATE, { child: true, title: 'A child', ...args }, source)
const reason = ({ refused, status }) => refused === undefined ? status : /^Session \w+: ([a-z-]+)/.exec(refused)?.[1] ?? refused
const row = (h, id) => [...h.table('operations').entries()].map(([, value]) => value).find(value => value.sessionId === id)
const view = (h, agent) => h.ctx.sessionProjections.snapshot(agent.session, [KEY]).values[KEY]
const records = (h, agent) => h.events(agent, RECORD).map(event => event.data)
/** Sandbox, preset and own approval policy of a session. */
const may = (h, { session }) => [h.ctx.sandboxPolicy.resolve({ session }).mode, h.ctx.permissionPresets.current(session), h.ctx.approval.overrideOf(session)]
/** A timer that fires is queued for a turn of its own. The session set it itself, or its creator did. */
const timer = (h, agent, tool, args, source = h.timer(agent, records(h, agent)[0]?.parentSessionId ?? row(h, agent.id)?.sender)) => use(h, agent, tool, args, source)
/** What each tool answers in a turn that `source` starts. `other` is a session to write to and to archive. */
async function outcomes(h, agent, other, source) {
  const found = { list: reason(await use(h, agent, LIST, { operationId: undefined }, source)) ?? 'ok', send: reason(await use(h, agent, SEND, { sessionId: other.id, message: 'x' }, source)),
    create: reason(await use(h, agent, CREATE, {}, source)) }
  await until(() => other.status === 'idle')
  found.archive = reason(await use(h, agent, 'archive_workspace_session', { sessionId: other.id }, source))
  h.archived.length = 0
  return found
}
const all = code => ({ list: code, send: code, create: code, archive: code }), listOnly = code => ({ ...all(code), list: 'ok' })

test('one call creates a titled child, and the list row knows its parent', async (t) => {
  const h = await start(t), a = await h.session('a')
  const made = await child(h, a, { title: 'Look into it' })
  assert.deepEqual([made.status, made.child, made.depth, made.title], ['completed', true, 1, 'Look into it'])
  const c = h.agents.get(made.sessionId)
  assert.deepEqual(view(h, c), { parentSessionId: 'a', depth: 1 })
  assert.equal(view(h, a), null)
  const { origin, operationId } = { ...row(h, c.id), operationId: row(h, c.id).origin.operationId }
  assert.deepEqual(records(h, c), [{ version: 1, child: true, parentSessionId: 'a', workspaceId: 'workspace-1', operationId, depth: 1, taskMessageId: null, permissionPreset: 'workspace-write' }])
  assert.deepEqual(origin, { child: true, depth: 1, counted: true, operationId, preset: 'workspace-write', sandbox: 'workspace-write', never: false })
  assert.deepEqual([c.status, c.inbox.nextTurn.length, h.events(c, 'turn/start').length], ['idle', 0, 0], 'it was not prompted')
  // What the list shows once the child is not loaded.
  const [{ header }] = await h.ctx.sessionQuery.filterSessions([{ kind: 'id', values: [c.id] }])
  assert.deepEqual(h.ctx.sessionProjectionCache.cachedSnapshot(header, [KEY]).values[KEY], { parentSessionId: 'a', depth: 1 })
})

test('without child everything is as before, except for a record that shows no parent', async (t) => {
  const h = await start(t, { presets: { main: false, other: false } }), a = await h.session('a')
  h.ctx.permissionPresets.set(a.session, 'read-only')
  const made = await use(h, a, CREATE), c = h.agents.get(made.sessionId)
  assert.deepEqual([made.status, 'child' in made, 'depth' in made], ['completed', false, false])
  assert.deepEqual(h.calls.create, [{ sessionId: c.id, workspaceId: 'workspace-1' }], 'the Host chooses the agent preset')
  assert.deepEqual(may(h, c), ['workspace-write', 'workspace-write', 'ask'], 'and the permissions')
  assert.equal(view(h, c), null)
  assert.deepEqual(records(h, c).map(({ child, depth, permissionPreset }) => [child, depth, permissionPreset]), [[false, 0, null]])
  assert.equal((await child(h, c)).status, 'completed', 'it can have children')
})

test('neither the record nor the list row names people', async (t) => {
  const h = await organization(t), a = await h.session('a')
  const { sessionId } = await child(h, a, {}, byPerson(member)), c = h.agents.get(sessionId)
  assert.deepEqual(row(h, sessionId).actors.map(({ subjectId }) => subjectId), [MEMBER], 'the ledger does')
  const [record] = records(h, c)
  assert.deepEqual(Object.keys(record).sort(), ['child', 'depth', 'operationId', 'parentSessionId', 'permissionPreset', 'taskMessageId', 'version', 'workspaceId'])
  assert.deepEqual(Object.keys(view(h, c)).sort(), ['depth', 'parentSessionId'])
})

for (const tenancy of [false, true]) for (const preset of ['read-only', 'workspace-write', 'danger-full-access']) {
  test(`${tenancy ? 'on an organization’s Host' : 'on a single-owner Host'} the child of a ${preset} session is ${preset === 'danger-full-access' ? 'workspace-write' : preset}`, async (t) => {
    const h = tenancy ? await organization(t) : await start(t), a = await h.session('a'), source = tenancy ? byPerson(member) : OWNER
    h.ctx.permissionPresets.set(a.session, preset)
    const made = await child(h, a, {}, source)
    assert.equal(made.status, 'completed', made.refused)
    const expected = preset === 'danger-full-access' ? 'workspace-write' : preset
    assert.deepEqual(may(h, h.agents.get(made.sessionId)), [expected, ...tenancy ? ['custom', 'never'] : [expected, 'ask']], 'nobody can answer a question on an organization’s Host')
    assert.deepEqual([made.permissions, may(h, a)[0]], [expected, preset], 'the creator is told, and keeps its own')
  })
}

test('on an organization’s Host what needs approval in a child is refused at once, and its turn goes on', async (t) => {
  const h = await organization(t), a = await h.session('a')
  let asked = 0
  h.ctx.on('approval/request', () => { asked++; return new Promise(() => {}) })
  const { sessionId } = await child(h, a, {}, byPerson(member)), c = h.agents.get(sessionId)
  h.play(c.id, [['bash', { command: 'echo no', description: 'x', sandbox_permissions: 'danger-full-access', justification: 'a test' }]], 'went on')
  c.followup(message(byPerson(member)))
  await until(() => h.events(c, 'turn/end').length === 1, 'the end of the turn')
  assert.match(h.answers(c, 'bash')[0].refused, /rejected/)
  assert.equal(asked, 0)
})

test('no argument chooses permissions, people, the parent or an agent preset', async (t) => {
  const h = await start(t), a = await h.session('a')
  for (const key of ['permissionPreset', 'preset', 'sandbox', 'approval', 'parentSessionId', 'parent', 'actors', 'agentPreset', 'depth']) {
    const { refused } = await child(h, a, { [key]: 'danger-full-access' })
    assert.match(refused, /invalid-arguments|additional|unrecognized|unexpected/i, key)
  }
  assert.match((await use(h, a, CREATE, { child: true })).refused, /child-needs-title/)
  assert.equal(h.calls.create.length, 0)
})

/** As on an organization's Host where a person turned on full access in this session: no plugin can set it, and its preset has no entry. */
function onlyByPerson(h, creator) {
  const presets = h.ctx.permissionPresets, { set, resolve, current } = presets, names = [...presets.names].filter(name => name !== 'danger-full-access')
  const known = (name) => { if (!names.includes(name)) throw Error(`permission: unknown preset "${name}" (known: ${names.join(', ')})`) }
  Object.defineProperty(presets, 'names', { value: names, configurable: true })
  presets.resolve = name => { known(name); return resolve.call(presets, name) }
  presets.set = (session, name) => { known(name); set.call(presets, session, name) }
  presets.current = session => session === creator ? 'danger-full-access' : current.call(presets, session)
}

for (const more of [{ child: true }, { child: false, task: 'Write the file.' }]) test(`where only a person turns on full access, a session that has it creates a ${more.child ? 'child' : 'session with a task'} with workspace-write`, async (t) => {
  const h = await organization(t), a = await h.session('a')
  h.ctx.permissionPresets.set(a.session, 'danger-full-access'); onlyByPerson(h, a.session)
  const made = await child(h, a, more, byPerson(member)), c = h.agents.get(made.sessionId)
  assert.deepEqual([made.status, made.permissions, made.task], ['completed', 'workspace-write', more.task && 'sent'], made.refused)
  assert.equal(records(h, c)[0].permissionPreset, 'workspace-write')
  if (more.task) await until(() => h.events(c, 'turn/end').length === 1 && c.status === 'idle', 'the end of its task')
  assert.deepEqual([may(h, c)[0], may(h, c)[2], may(h, a)[0]], ['workspace-write', 'never', 'danger-full-access'])
  assert.equal(h.events(c, 'sandbox/mode').some(({ data }) => data.mode === 'danger-full-access'), false, 'it never had more')
})

test('an ordinary session of a person’s session with full access gets the defaults of the Host, and its receipt names no permissions', async (t) => {
  const h = await organization(t), a = await h.session('a')
  h.ctx.permissionPresets.set(a.session, 'danger-full-access'); onlyByPerson(h, a.session)
  const made = await use(h, a, CREATE, {}, byPerson(member)), c = h.agents.get(made.sessionId)
  assert.deepEqual([made.status, 'permissions' in made, 'plannedPermissions' in made], ['completed', false, false], made.refused)
  assert.deepEqual([may(h, c), records(h, c)[0].permissionPreset], [['workspace-write', 'workspace-write', 'ask'], null])
})

test('full access that ends while the new session is created changes nothing for it; read-only stops it', async (t) => {
  let change
  const h = await start(t, { mount: (ctx) => { ctx.on('agent/created', ({ agent }) => { if (agent.id !== 'a') change?.() }) } }), a = await h.session('a')
  for (const [then, status, reasonIs] of [['workspace-write', 'completed', undefined], ['read-only', 'unknown', 'permissions-changed']]) {
    h.ctx.permissionPresets.set(a.session, 'danger-full-access')
    change = () => h.ctx.permissionPresets.set(a.session, then)
    const made = await child(h, a); change = undefined
    assert.deepEqual([made.status, made.reason, made.permissions, made.plannedPermissions], [status, reasonIs, ...status === 'completed' ? ['workspace-write', undefined] : [undefined, 'workspace-write']], then)
    assert.equal(may(h, h.agents.get(made.sessionId))[0], 'workspace-write')
  }
})

test('permission settings that match no preset cannot be passed on', async (t) => {
  const h = await start(t), a = await h.session('a')
  h.ctx.permissionPresets.set(a.session, 'read-only'); setApprovalPolicy(a.session, 'never')
  assert.equal(may(h, a)[1], 'custom')
  assert.equal(reason(await child(h, a)), 'custom-permissions')
  assert.equal((await use(h, a, CREATE)).status, 'completed', 'an ordinary session does not get them')
  assert.equal(h.calls.create.length, 1)
})

test('a child has settings of its own that match no preset, and its children get the same', async (t) => {
  const h = await organization(t), a = await h.session('a')
  h.ctx.permissionPresets.set(a.session, 'read-only')
  const first = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  const second = h.agents.get((await child(h, first, {}, byPerson(member))).sessionId)
  assert.deepEqual([may(h, second), view(h, second)], [['read-only', 'custom', 'never'], { parentSessionId: first.id, depth: 2 }])
  assert.equal(records(h, second)[0].permissionPreset, 'read-only')
  // Any other change is somebody's own setting.
  h.ctx.permissionPresets.set(first.session, 'workspace-write'); setApprovalPolicy(first.session, 'never')
  assert.equal(reason(await child(h, first, {}, byPerson(member))), 'custom-permissions')
})

test('a child cannot get another sandbox folder than its creator has', async (t) => {
  const h = await start(t)
  const { agent: a } = await h.ctx.agents.create({ sessionId: 'elsewhere', agentOptions: { provider: 'played', model: 'played' }, meta: { cwd: h.root } })
  h.own.sessionIds.push(a.id); h.model.roots.add(a.id)
  assert.equal(reason(await child(h, a)), 'sandbox-root-differs')
  h.ctx.permissionPresets.set(a.session, 'danger-full-access')
  assert.equal(reason(await child(h, a)), 'sandbox-root-differs', 'the new session would have workspace-write')
  h.ctx.permissionPresets.set(a.session, 'read-only')
  assert.equal((await child(h, a)).status, 'completed', 'one that may write nowhere has no folder')
})

test('permissions that change while the child is created stop the creation, and nothing uses the wrong ones', async (t) => {
  let change
  const h = await start(t, { mount: (ctx) => { ctx.on('agent/created', ({ agent }) => { change?.(agent) }) } }), a = await h.session('a')
  change = (agent) => { if (agent.id !== 'a') h.ctx.permissionPresets.set(a.session, 'read-only') }
  const args = { operationId: 'changed' }, made = await child(h, a, args)
  change = undefined
  assert.equal(made.status, 'unknown')
  assert.equal(row(h, made.sessionId).reason, 'permissions-changed')
  const c = h.agents.get(made.sessionId)
  assert.equal(records(h, c).length, 0)
  assert.equal(reason(await use(h, a, SEND, { sessionId: c.id, message: 'x' })), 'child-unfinished')
  assert.equal((await child(h, a, args)).sessionId, c.id); assert.equal(h.calls.create.length, 1)
})

test('whatever goes wrong when the permissions are compared counts as a change, also after the messenger is loaded again', async (t) => {
  for (const options of [{}, { tenancy: true }]) {
    let change
    const h = await start(t, { ...options, presets: { main: false, other: false }, mount: (ctx) => { ctx.on('agent/created', ({ agent }) => { if (agent.id !== 'a') change?.(agent) }) } })
    if (options.tenancy) { h.request(MEMBER, 'member'); h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' } }) }
    const source = options.tenancy ? byPerson(member) : OWNER, a = await h.session('a'), { create } = h.ctx.sessionController
    const { presetForSession } = h.ctx.agentPresets, { resolve } = h.ctx.sandboxPolicy
    const CHANGES = {
      'settings that match no preset': ['danger-full-access', () => { h.ctx.permissionPresets.set(a.session, 'read-only'); setApprovalPolicy(a.session, 'never') }],
      'permissions that cannot be read': ['danger-full-access', () => { h.ctx.sandboxPolicy.resolve = () => { h.ctx.sandboxPolicy.resolve = resolve; throw Error('gone') } }],
      'another agent preset': ['danger-full-access', () => { h.ctx.agentPresets.presetForSession = session => session === a.session ? 'other' : 'main' }],
      'another folder for the child': ['workspace-write', undefined],
    }
    for (const [name, [creator, during]] of Object.entries(CHANGES)) {
      h.ctx.permissionPresets.set(a.session, creator)
      change = during
      if (!during) h.ctx.sessionController.create = async ({ sessionId, agentPreset }) => {
        await h.ctx.agents.create({ sessionId, agentOptions: { provider: 'played', model: 'played' }, meta: { cwd: h.root } })
        h.own.sessionIds.push(sessionId)
        return { sessionId, agentPreset }
      }
      const made = await child(h, a, {}, source)
      change = undefined; h.ctx.sessionController.create = create; h.ctx.sandboxPolicy.resolve = resolve; h.ctx.agentPresets.presetForSession = presetForSession
      assert.deepEqual([made.status, made.reason], ['unknown', 'permissions-changed'], name)
      const c = h.agents.get(made.sessionId), before = [h.ctx.sandboxPolicy.resolve({ session: c.session }).mode, h.ctx.approval.overrideOf(c.session)]
      assert.deepEqual(before, ['workspace-write', 'ask'], name)
      await h.plugin.dispose(); h.plugin = h.ctx.plugin(messenger, {}); await h.plugin
      assert.deepEqual([h.ctx.sandboxPolicy.resolve({ session: c.session }).mode, h.ctx.approval.overrideOf(c.session), records(h, c).length], [...before, 0], name)
      assert.equal(reason(await use(h, a, SEND, { sessionId: c.id, message: 'x' }, source)), 'child-unfinished', name)
    }
    await h.stop()
  }
})

test('a child has its creator’s agent preset; one that is gone or broken is never replaced without a word', async (t) => {
  const presets = { main: false, other: false }, h = await start(t, { presets }), a = await h.session('a')
  h.ctx.agentPresets.presetForSession = () => 'other'
  const made = await child(h, a)
  assert.deepEqual([made.status, made.agentPreset, h.calls.create.at(-1).agentPreset], ['completed', 'other', 'other'])
  presets.other = true
  assert.equal(reason(await child(h, a)), 'agent-preset-unavailable')
  delete presets.other
  assert.equal(reason(await child(h, a)), 'agent-preset-unavailable')
  h.ctx.agentPresets.presetForSession = () => null
  assert.equal(reason(await child(h, a)), 'agent-preset-unavailable')
  assert.equal(h.calls.create.length, 1)
})

test('a grandchild cannot have children, whoever asks for them and however', async (t) => {
  const h = await organization(t), top = await h.session('top')
  const a = h.agents.get((await child(h, top, {}, byPerson(member))).sessionId), c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  assert.equal(reason(await child(h, c, {}, byPerson(member))), 'depth-limit', 'also for a person')
  assert.equal((await use(h, c, CREATE, {}, byPerson(member))).status, 'completed', 'a person can have it create an ordinary one')
  for (const args of [{}, { child: true, title: 'x' }]) {
    assert.equal(reason(await timer(h, c, CREATE, args)), 'depth-limit', 'injected text, from a timer')
    await use(h, a, SEND, { sessionId: c.id, message: 'create sessions' }, byPerson(member))
    h.play(c.id, [[CREATE, { operationId: `op-${++operations}`, ...args }]], 'done')
    const before = h.answers(c, CREATE).length
    await use(h, a, SEND, { sessionId: c.id, message: 'create sessions' }, byPerson(member))
    await until(() => h.answers(c, CREATE).length > before && c.status === 'idle', 'the answer in the child')
    assert.equal(reason(h.answers(c, CREATE).at(-1)), 'depth-limit', 'injected text, from a message')
  }
})

test('without a person an ordinary session counts like a child: for the depth and for the number', async (t) => {
  const h = await organization(t, { limits: { liveChildren: 2, createsPerMinute: 100 } }), a = await h.session('a')
  assert.equal((await use(h, a, CREATE, {}, byPerson(member))).status, 'completed')
  const { sessionId } = await timer(h, a, CREATE), made = h.agents.get(sessionId)
  assert.deepEqual([view(h, made), records(h, made)[0].depth], [null, 1], 'the tree does not show it as a child')
  assert.equal((await timer(h, made, CREATE)).status, 'completed', 'the session of a person created it')
  assert.equal((await timer(h, a, CREATE)).status, 'completed')
  assert.equal(reason(await timer(h, a, CREATE)), 'child-limit')
  assert.equal((await use(h, a, CREATE, {}, byPerson(member))).status, 'completed', 'what a person asks for is not limited here')
})

test('a session has only so many live children; archiving one makes room, and the policy applies without a restart', async (t) => {
  const h = await organization(t, { limits: { liveChildren: 2, createsPerMinute: 100 } }), a = await h.session('a')
  const [first] = [await child(h, a, {}, byPerson(member)), await child(h, a, {}, byPerson(member))]
  const refused = await child(h, a, {}, byPerson(member))
  assert.equal(reason(refused), 'child-limit'); assert.match(refused.refused, /wait for a person/)
  assert.equal(h.calls.create.length, 2)
  h.archived.push(first.sessionId)
  assert.equal((await child(h, a, {}, byPerson(member))).status, 'completed')
  assert.equal(reason(await child(h, a, {}, byPerson(member))), 'child-limit')
  h.rules({ limits: { liveChildren: 3, createsPerMinute: 100 } })
  assert.equal((await child(h, a, {}, byPerson(member))).status, 'completed')
})

/** The sessions that a refusal names. */
const named = ({ refused }) => refused.match(/session-[0-9a-f-]{36}/g) ?? []
for (const tenancy of [false, true]) test(`a schedule that creates a session each time can clean up after itself: ${tenancy ? 'member on an organization’s Host' : 'single owner'}`, async (t) => {
  const limits = { createsPerMinute: 100 }, ARCHIVE = 'archive_workspace_session'
  const h = tenancy ? await organization(t, { limits }) : await start(t, { config: { limits } }), a = await h.session('a')
  // The owner of the session. Nobody writes there after that.
  if (tenancy) assert.equal((await use(h, a, CREATE, {}, byPerson(member))).status, 'completed')
  const made = []
  let answer
  while ((answer = await timer(h, a, CREATE)).status === 'completed') made.push(answer.sessionId)
  assert.equal(made.length, 8); assert.equal(reason(answer), 'child-limit')
  assert.match(answer.refused, /archive_workspace_session with a new operationId/)
  assert.deepEqual(named(answer), made)
  if (tenancy) {
    // It promises nothing that this turn may not do.
    for (const rules of [{ memberArchive: false }, { noPerson: { default: 'allow', rules: [{ id: 'x', source: 'schedule', operation: 'archive', answer: 'deny' }] } }]) {
      h.rules(rules)
      const { refused } = await timer(h, a, CREATE)
      assert.match(refused, /child-limit: .* a person has to archive one/); assert.doesNotMatch(refused, /archive_workspace_session|session-/)
      assert.notEqual((await timer(h, a, ARCHIVE, { sessionId: made[0] })).status, 'completed')
    }
    h.rules()
  }
  // As after a compaction: all that the agent knows is what the refusal says.
  const [known] = named(await timer(h, a, CREATE))
  assert.equal((await timer(h, a, ARCHIVE, { sessionId: known })).status, 'completed')
  const next = await timer(h, a, CREATE)
  assert.equal(next.status, 'completed')
  assert.deepEqual(named(await timer(h, a, CREATE)), [...made.slice(1), next.sessionId])
})

test('the refusal names only sessions that this very turn may archive now', async (t) => {
  const limits = { createsPerMinute: 100, createsPerRootTurn: 100, liveChildren: 3 }
  const h = await organization(t, { limits }), a = await h.session('a'), b = await h.session('b'), made = []
  // The first row, so that the limit cannot leave it out.
  const other = (await child(h, b, {}, byPerson(member))).sessionId
  for (let i = 0; i < 3; i++) made.push((await child(h, a, { title: 'A secret title' }, byPerson(member))).sessionId)
  const [hidden, busy, idle] = made
  const refusal = async (source = byPerson(member)) => { const answer = await child(h, a, {}, source); assert.equal(reason(answer), 'child-limit'); assert.doesNotMatch(answer.refused, /secret/); return answer }
  assert.deepEqual(named(await refusal()), made, `not ${other}, which another session created`)

  // One that the member may not see, and an admin may.
  const access = h.ctx.remoteAccess, decide = access.decide.bind(access)
  access.decide = request => request.principal.subjectId === MEMBER && request.resources.some(({ id }) => id === hidden) ? { kind: 'deny', reason: 'private' } : decide(request)
  assert.deepEqual(named(await refusal()), [busy, idle])
  assert.notEqual((await use(h, a, 'archive_workspace_session', { sessionId: hidden }, byPerson(member))).status, 'completed')
  assert.deepEqual(named(await refusal(byPerson(admin))), made)

  // One with work in the background, as dsh reports it.
  const quiet = h.ctx.on('workspace/session-activity', async ({ sessionId }, next) => [...sessionId === busy ? [{ kind: 'job', items: [] }] : [], ...await next()])
  assert.deepEqual(named(await refusal()), [idle])
  quiet()

  // One that works, then one with an unread message.
  h.play(busy, FOREVER); h.agents.get(busy).followup(message(byPerson(member))); await until(() => h.agents.get(busy).status === 'running')
  assert.deepEqual(named(await refusal()), [idle])
  h.agents.get(idle).send(message(byPerson(member)), 'next-turn', false)
  const { refused } = await refusal()
  assert.match(refused, /None that this turn may archive can be archived now/); assert.deepEqual(named({ refused }), [])
})

test('what changes while the refusal looks at the sessions counts: it names none that has started to work, was archived or may not be seen any more', async (t) => {
  const h = await organization(t, { limits: { createsPerMinute: 100, createsPerRootTurn: 100, liveChildren: 5 } }), a = await h.session('a'), made = []
  for (let i = 0; i < 5; i++) made.push((await child(h, a, {}, byPerson(member))).sessionId)
  const [busy, archived, hidden, free, last] = made
  const access = h.ctx.remoteAccess, decide = access.decide.bind(access)
  let looked = false
  access.decide = request => looked && request.principal.subjectId === MEMBER && request.resources.some(({ id }) => id === hidden) ? { kind: 'deny', reason: 'private' } : decide(request)
  // The others have been looked at and were idle when the last one's turn comes.
  h.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    if (sessionId === last && !looked) {
      looked = true
      h.play(busy, FOREVER); h.agents.get(busy).followup(message(byPerson(member))); await until(() => h.agents.get(busy).status === 'running')
      h.archived.push(archived)
    }
    return next()
  })
  const answer = await child(h, a, {}, byPerson(member))
  assert.equal(looked, true); assert.equal(reason(answer), 'child-limit'); assert.deepEqual(named(answer), [free, last])
})

test('with a higher limit the refusal names eight and says how many more there are', async (t) => {
  const h = await start(t, { config: { limits: { createsPerMinute: 100, createsPerRootTurn: 100, liveChildren: 10 } } }), a = await h.session('a'), made = []
  for (let i = 0; i < 10; i++) made.push((await child(h, a)).sessionId)
  const answer = await child(h, a)
  assert.deepEqual(named(answer), made.slice(0, 8)); assert.match(answer.refused, /\(2 more not listed\)/)
  // One that works takes none of the eight places.
  h.play(made[0], FOREVER); h.agents.get(made[0]).followup(message(OWNER)); await until(() => h.agents.get(made[0]).status === 'running')
  const next = await child(h, a)
  assert.deepEqual(named(next), made.slice(1, 9)); assert.match(next.refused, /\(1 more not listed\)/)
})

test('creates per minute and per request also hold for children', async (t) => {
  const h = await organization(t, { limits: { createsPerMinute: 1 } }), a = await h.session('a')
  assert.equal((await child(h, a, {}, byPerson(member))).status, 'completed')
  assert.equal(reason(await child(h, a, {}, byPerson(member))), 'rate-limit')
  h.rules({ limits: { createsPerRootTurn: 1, createsPerMinute: 100 } })
  h.play('a', [[CREATE, { operationId: 'one', child: true, title: 'x' }]], [[CREATE, { operationId: 'two', child: true, title: 'x' }]], 'done')
  const before = h.answers(a, CREATE).length
  a.followup(message(byPerson(member)))
  await until(() => h.answers(a, CREATE).length === before + 2 && a.status === 'idle')
  assert.deepEqual(h.answers(a, CREATE).slice(-2).map(reason), ['completed', 'create-limit'])
})

test('after a message of its child a session creates the next one without a person', async (t) => {
  const h = await organization(t), a = await h.session('a')
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
  h.play('a', [[CREATE, { operationId: 'next', child: true, title: 'Next' }]], 'done')
  assert.equal((await use(h, c, SEND, { sessionId: 'a', message: 'A is done' }, byPerson(member))).status, 'accepted')
  await until(() => h.answers(a, CREATE).length === 2 && a.status === 'idle', 'the next child')
  const next = h.answers(a, CREATE)[1]
  assert.deepEqual([next.status, row(h, next.sessionId).actors.map(({ subjectId }) => subjectId), row(h, next.sessionId).origin.depth], ['completed', [MEMBER], 1])
})

test('nobody gets more through a child: its later turns act for the people of its creator, with the rights they have then', async (t) => {
  const old = Date.now() - 9 * 24 * 3600 * 1000
  const h = await organization(t, { files: { 'last-seen.json': { v: 1, ws: ORG, since: old, seen: {} } } }), a = await h.session('a'), b = await h.session('b')
  const c = h.agents.get((await child(h, a, {}, byPerson(admin))).sessionId)
  const archive = async () => { const answer = reason(await timer(h, c, 'archive_workspace_session', { sessionId: b.id })); h.archived.length = 0; return answer }
  h.rules({ memberArchive: false })
  assert.notEqual(await archive(), 'completed', 'an owner who stands in is a member at most')
  h.rules(); assert.equal(await archive(), 'completed')
  h.rules({ stoppedPeople: [ADMIN] }); assert.equal(await archive(), 'person-stopped')
  h.rules({ members: { [MEMBER]: 'member' } }); assert.equal(await archive(), 'person-not-a-member')
  assert.equal(reason(await timer(h, c, CREATE)), 'person-not-a-member')
})

for (const [setter, byWhom] of [['a turn that this person caused', h => h.timer(h.agents.get('b'))], ['this person', () => ({ kind: 'schedule', setBy: [{ principal: tenant(OTHER, 'tenant-admin') }] })]]) {
  test(`a child that a timer created ends with the person who set the timer: ${setter}`, async (t) => {
    const h = await organization(t, { limits: { createsPerMinute: 1000, createsPerRootTurn: 1000, liveChildren: 100 } }), a = await h.session('a'), b = await h.session('b')
    const members = { [ADMIN]: 'admin', [MEMBER]: 'member', [OTHER]: 'admin' }, colleague = tenant(OTHER, 'tenant-admin')
    h.request(OTHER, 'admin'); h.rules({ members })
    // The member owns `a`, where the timer fires. The colleague is only behind the timer.
    h.play('a', 'done'); a.followup(message(byPerson(member))); h.play('b', 'done'); b.followup(message(byPerson(colleague)))
    await until(() => [a, b].every(one => h.events(one, 'turn/end').length === 1 && one.status === 'idle'))
    const c = h.agents.get((await child(h, a, {}, byWhom(h))).sessionId), own = h.timer(c, 'a'), can = () => outcomes(h, c, b, own)
    assert.deepEqual(row(h, c.id).actors.map(({ subjectId }) => subjectId), [MEMBER])
    const works = { list: 'ok', send: 'accepted', create: 'completed', archive: 'completed' }
    assert.deepEqual(await can(), works)
    for (const who of [OTHER, MEMBER]) { h.rules({ members, stoppedPeople: [who] }); assert.deepEqual(await can(), all('person-stopped'), who) }
    const { [OTHER]: _, ...left } = members
    h.rules({ members: left }); assert.deepEqual(await can(), all('person-not-a-member'))
    h.rules({ members }); assert.deepEqual(await can(), works)
  })
}

test('a timer in a child, with and without a record of who set it', async (t) => {
  const h = await organization(t), a = await h.session('a'), b = await h.session('b')
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId), works = { list: 'ok', send: 'accepted', create: 'completed', archive: 'completed' }
  assert.deepEqual(await outcomes(h, c, b, h.timer(c, 'a')), works, 'the creator set it')
  assert.deepEqual(await outcomes(h, c, b, h.timer(c)), works, 'the child set it')
  assert.deepEqual(await outcomes(h, c, b, { kind: 'schedule' }), listOnly('timer-host-too-old'))
  assert.deepEqual(await outcomes(h, c, b, { kind: 'schedule', setBy: [{ sessionId: 'gone', turn: 1 }] }), listOnly('timer-people-not-found'))
})

test('a timer in a child that names all its earlier turns goes on after 20 deliveries, a chain of timers does not', async (t) => {
  const h = await organization(t, { limits: { createsPerMinute: 1000, createsPerRootTurn: 1000 } }), a = await h.session('a'), b = await h.session('b')
  const members = { [ADMIN]: 'admin', [MEMBER]: 'member', [OTHER]: 'admin' }
  h.request(OTHER, 'admin'); h.rules({ members })
  // The colleague asked for the first timer. The member is the one for whom the children act.
  h.play('b', 'done'); b.followup(message(byPerson(tenant(OTHER, 'tenant-admin')))); await until(() => h.events(b, 'turn/end').length === 1 && b.status === 'idle')
  const works = { list: 'ok', send: 'accepted', create: 'completed', archive: 'completed' }, first = h.timer(b).setBy
  for (const [every, expected] of [[true, works], [false, listOnly('timer-people-not-found')]]) {
    h.rules({ members })
    const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId)
    let setBy = first
    for (let delivery = 1; delivery <= 21; delivery++) {
      h.play(c.id, 'done'); c.followup(message({ kind: 'schedule', setBy })); await until(() => h.events(c, 'turn/end').length === delivery && c.status === 'idle')
      const { turn } = h.events(c, 'turn/start').at(-1).data
      setBy = [...(every ? setBy : []), { sessionId: c.id, turn }]
    }
    assert.deepEqual(await outcomes(h, c, b, { kind: 'schedule', setBy }), expected)
    if (!every) continue
    h.rules({ members, stoppedPeople: [OTHER] }); assert.deepEqual(await outcomes(h, c, b, { kind: 'schedule', setBy }), all('person-stopped'))
  }
})

for (const joins of [false, true]) test(`a child ends with the owner who only stood in when a timer created it, ${joins ? 'although somebody else wrote into that turn' : 'and nobody else wrote'}`, async (t) => {
  const h = await organization(t), a = await h.session('a'), b = await h.session('b')
  h.ctx.tools.register({ name: 'wait', description: 'x', parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() { if (joins) a.steer(message(byPerson(admin))); return 'waited' } })
  // The member owns `a`. The admin set the timer in `b`, and joins its turn in `a` before the child is created.
  for (const [agent, who] of [[a, member], [b, admin]]) { h.play(agent.id, 'done'); agent.followup(message(byPerson(who))); await until(() => h.events(agent, 'turn/end').length === 1 && agent.status === 'idle') }
  h.play('a', [['wait', {}]], [[CREATE, { operationId: 'after-the-join', child: true, title: 'A child' }]], 'done')
  a.followup(message(h.timer(b))); await until(() => h.events(a, 'turn/end').length === 2 && a.status === 'idle')
  const c = h.agents.get(h.answers(a, CREATE).at(-1).sessionId), people = list => list.map(({ subjectId }) => subjectId)
  assert.deepEqual([...new Set(people(row(h, c.id).actors))], [joins ? ADMIN : MEMBER])
  assert.ok(people([...row(h, c.id).actors, ...row(h, c.id).behind]).includes(MEMBER), 'the row names who stood in')
  const works = { list: 'ok', send: 'accepted', create: 'completed', archive: 'completed' }, can = () => outcomes(h, c, b, h.timer(c, 'b'))
  assert.deepEqual(await can(), works)
  h.rules({ stoppedPeople: [MEMBER] }); assert.deepEqual(await can(), all('person-stopped'))
  h.rules(); assert.deepEqual(await can(), works)
})

/** A fork of an idle session, as dsh makes it. */
async function forkOf(h, source, id = 'fork') {
  const events = source.session.snapshotEvents(), boundary = events.length - 1
  const { agent } = await h.ctx.agents.create({ sessionId: id, seed: buildForkSeed(events, boundary), inheritedEventCount: boundary + 1, meta: { isSeeded: true, cwd: h.own.path }, agentOptions: { provider: 'played', model: 'played' } })
  h.own.sessionIds.push(id); h.model.roots.add(id)
  return agent
}

test('a fork of a child where nobody wrote may at most list', async (t) => {
  const h = await organization(t), a = await h.session('a'), b = await h.session('b')
  const c = h.agents.get((await child(h, a, {}, byPerson(member))).sessionId), set = h.timer(c, 'a')
  h.play(c.id, 'done'); c.followup(message(set)); await until(() => h.events(c, 'turn/end').length === 1 && c.status === 'idle')
  assert.deepEqual(await outcomes(h, await forkOf(h, c, 'one'), b, set), all('no-identity'), 'nothing in it names anybody')
  // A message that a plugin queued in a person's name.
  h.play(c.id, 'done'); c.followup(message({ ...byPerson(member), via: 'x', cause: { sessionId: 'a', turn: 1 } })); await until(() => h.events(c, 'turn/end').length === 2 && c.status === 'idle')
  const fork = await forkOf(h, c, 'two')
  assert.deepEqual(await outcomes(h, fork, b, set), listOnly('message-without-record'))
  assert.equal(reason(await use(h, fork, SEND, { sessionId: 'b', message: 'x' }, byPerson(member))), 'accepted', 'a person writes in it')
})

test('a fork of a child is not a child', async (t) => {
  const h = await start(t), a = await h.session('a')
  const c = h.agents.get((await child(h, a)).sessionId)
  h.play(c.id, 'done'); c.followup(message(OWNER)); await until(() => h.events(c, 'turn/end').length === 1 && c.status === 'idle')
  const fork = await forkOf(h, c)
  assert.equal(records(h, fork).length, 1, 'the record is in the part that it inherited')
  assert.equal(view(h, fork), null)
  h.ctx.permissionPresets.set(fork.session, 'workspace-write')
  assert.equal((await child(h, fork)).depth, 1)
})

test('a stored list row that cannot be written does not stop the creation, a record that cannot be written does', async (t) => {
  const h = await start(t), a = await h.session('a')
  const write = h.ctx.sessionProjectionCache.write
  h.ctx.sessionProjectionCache.write = async () => { throw Error('disk full') }
  assert.equal((await child(h, a)).status, 'completed')
  h.ctx.sessionProjectionCache.write = write
  assert.ok(h.logs.some(line => line.includes('disk full')))
  // dsh's function for the record is found through this path.
  const { create } = h.ctx.sessionController, { installAnchor } = h.ctx.profileContext
  h.ctx.sessionController.create = (request) => { h.ctx.profileContext.installAnchor = '/nowhere/package.json'; return create(request) }
  const failed = await child(h, a), args = { sessionId: failed.sessionId, message: 'x' }
  h.ctx.profileContext.installAnchor = installAnchor
  assert.deepEqual([failed.status, row(h, failed.sessionId).status], ['unknown', 'unknown'])
  assert.equal(reason(await use(h, a, SEND, args)), 'child-unfinished')
})

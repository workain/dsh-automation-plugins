// Differential: the tool's check decides like the real Gateway does for the same person and target.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, byPerson, load, member, MEMBER, OTHER, Peer, startHost, tenant } from './workain-host.mjs'

// After the host, whose resolver finds zod in the installed dsh.
const { createAccess, REQUESTS } = await import('../access.js')
const { DEFAULT_POLICY } = await import('../policy-file.js')
const { turnStateDefinition } = await import('../turn-state.js')
const { default: TypertRegistry } = await load('@deepseek-ai/dsh-typert-registry')
const { default: Gateway } = await load('@deepseek-ai/dsh-api-gateway')
const { SessionController } = await load('@deepseek-ai/dsh-api-session-controller')
const { default: WorkspaceController } = await load('@deepseek-ai/dsh-api-workspace-controller')
const viewer = tenant(OTHER)

/** `hidden` and `hidden-archived` are sessions of the workspace that are not in the organization's scope. */
async function gatewayHost(t) {
  const h = await startHost(t, { async more({ ctx }) {
    // Stand-ins: what the controllers need for work these tests never reach.
    for (const name of ['agentDefaultModel', 'attachments', 'fs', 'llm']) ctx.provide(name, {})
    ctx.provide('fileUploads', { registerAgentResolver: () => () => {} })
    await ctx.plugin(TypertRegistry); await ctx.plugin(Gateway, {})
    await ctx.plugin(SessionController, {}); await ctx.plugin(WorkspaceController, {})
  } })
  const caller = h.session('caller')
  for (const id of ['target', 'hidden', 'hidden-archived']) h.session(id)
  h.session('elsewhere', h.workspace('workspace-2'))
  h.ctx.tenantScope.put({ tenantId: '3', sessionIds: ['caller', 'target', 'elsewhere'], workspaceIds: ['workspace-1', 'workspace-2'], roles: {}, fetchedAtMs: Date.now() })
  const invoke = (principal, action, args) => {
    const [namespace, method] = action.split('/')
    return h.ctx.typertGateway.invoke({ namespace, method, args, peer: new Peer(h.ctx, { principal }) })
  }
  /** Only the Gateway's decision: whatever happens after it was allowed is not compared. */
  const gateway = async (principal, action, args) => {
    try { await invoke(principal, action, args) } catch (error) {
      if (error.code === 'remote-access/denied') return error.details.reason
      assert.doesNotMatch(String(error.code), /^gateway\/(?!internal)/, error.message)
    }
    return 'allow'
  }
  const accessOf = (principal, policy = {}) => {
    const events = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: { source: byPerson(principal) } }]
    const state = events.reduce(turnStateDefinition.apply, turnStateDefinition.init())
    return createAccess(h.ctx, { hostType: () => 'tenancy', policies: { tenancy: () => ({ ...DEFAULT_POLICY, ...policy }) },
      readTurnState: () => state, receivedBy: () => new Map(), originOf: () => undefined })
  }
  const tool = (principal, name, target, policy) => {
    try { accessOf(principal, policy).require(caller, name, target); return 'allow' } catch (error) { return error.code }
  }
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  return { ...h, caller, invoke, gateway, accessOf, tool }
}
// Complete arguments, as a browser sends them.
const BROWSER = {
  send: sessionId => ['session/prompt', { request: { sessionId, requestId: 'r', content: [{ type: 'text', text: 'x' }], mode: 'followup' } }],
  create: workspaceId => ['session/create', { request: { workspaceId } }],
  archive: sessionId => ['workspace/archiveSession', { request: { sessionId } }],
}
const PLACES = { send: ['target', 'hidden', 'elsewhere', 'unknown'], create: ['workspace-1', 'workspace-2', 'unknown'], archive: ['target', 'hidden', 'elsewhere', 'unknown'] }
const targetOf = (name, id) => name === 'create' ? { workspaceId: id } : { workspaceId: 'workspace-1', sessionId: id }

test('send, create and, without memberArchive, archive decide like the Gateway, reason included', async (t) => {
  const h = await gatewayHost(t), seen = new Set()
  for (const principal of [admin, member]) for (const [name, ids] of Object.entries(PLACES)) for (const id of ids) {
    const expected = await h.gateway(principal, ...BROWSER[name](id))
    assert.equal(h.tool(principal, name, targetOf(name, id), { memberArchive: false }), expected, `${principal.roles} ${name} ${id}`)
    seen.add(expected)
  }
  assert.deepEqual([...seen].sort(), ['allow', 'tenant-admin-required', 'tenant-object-not-in-scope'])
})

test('the known difference: a member archives through the tool what the browser refuses', async (t) => {
  const h = await gatewayHost(t)
  assert.equal(await h.gateway(member, ...BROWSER.archive('target')), 'tenant-admin-required')
  assert.equal(h.tool(member, 'archive', targetOf('archive', 'target')), 'allow')
  assert.equal(h.tool(admin, 'archive', targetOf('archive', 'target')), 'allow')
  for (const id of ['hidden', 'unknown']) assert.equal(h.tool(member, 'archive', targetOf('archive', id)), 'tenant-object-not-in-scope')
})

test('somebody without a role: decide() answers like the Gateway, and the tools refuse before asking it', async (t) => {
  const h = await gatewayHost(t)
  for (const [name, ids] of Object.entries(PLACES)) for (const id of ids) {
    const decision = h.ctx.remoteAccess.decide({ principal: viewer, ...REQUESTS[name](targetOf(name, id), { memberArchive: false }) })
    assert.equal(decision.reason ?? 'allow', await h.gateway(viewer, ...BROWSER[name](id)), `${name} ${id}`)
    assert.equal(h.tool(viewer, name, targetOf(name, id), { members: { [OTHER]: 'member' } }), 'person-without-role')
  }
})

test('the arguments decide: a rule that reads them gives the tool the same answer as the Gateway', async (t) => {
  const h = await gatewayHost(t)
  h.ctx.effect(() => h.ctx.tenantBindings.register(() => [{ role: { name: 'test', resource: 'session', actions: ['workspace/archiveSession'] },
    resource: { kind: 'session', id: 'target' },
    condition: ({ args }) => args?.request?.sessionId === 'target' ? { kind: 'allow' } : { kind: 'deny', reason: 'no-arguments' } }]))
  assert.equal(await h.gateway(member, ...BROWSER.archive('target')), 'allow')
  assert.equal(h.tool(member, 'archive', targetOf('archive', 'target'), { memberArchive: false }), 'allow')
  const { args, ...bare } = REQUESTS.archive({ sessionId: 'target' }, { memberArchive: false })
  assert.notEqual(h.ctx.remoteAccess.decide({ principal: member, ...bare }).kind, 'allow')
})

test('list_workspace_sessions returns exactly the sessions the Gateway returns to the same person', async (t) => {
  const h = await gatewayHost(t)
  for (const principal of [admin, member]) {
    h.turn(h.caller, byPerson(principal))
    const browser = (await h.invoke(principal, 'session/list', { _request: {} })).items.map(item => item.sessionId)
    assert.ok(browser.includes('elsewhere') && !browser.includes('hidden'))
    // The tool lists one workspace, the browser all of them.
    const expected = browser.filter(id => h.own.sessionIds.includes(id)).sort()
    const answer = await h.call(h.caller, 'list')
    assert.deepEqual(answer.sessions.map(row => row.sessionId).sort(), expected)
    assert.deepEqual(expected, ['caller', 'target'])
    // The hidden one is not counted either: the two visible rows fill the page and nothing follows.
    assert.equal((await h.call(h.caller, 'list', { limit: 2 })).nextOffset, null)
  }
})

test('list: two people see only what both may see', async (t) => {
  const h = await gatewayHost(t), access = h.ctx.remoteAccess, decide = access.decide.bind(access)
  // Stand-in: a session that the member may not see. Today everyone in an organization sees the same ones.
  access.decide = request => request.principal.subjectId === MEMBER && request.resources[0].id === 'target' ? { kind: 'deny', reason: 'private' } : decide(request)
  for (const [people, expected] of [[[admin], ['caller', 'target']], [[member], ['caller']], [[admin, member], ['caller']], [[member, admin], ['caller']]]) {
    h.turn(h.caller, ...people.map(byPerson))
    assert.deepEqual((await h.call(h.caller, 'list')).sessions.map(row => row.sessionId), expected)
  }
})

test('list: a session that leaves the scope while the titles load is not returned', async (t) => {
  const h = await gatewayHost(t), query = h.ctx.sessionQuery, { readTitleSnapshots } = query
  h.turn(h.caller, byPerson(member))
  query.readTitleSnapshots = async (ids) => {
    assert.ok(ids.includes('target'))
    h.ctx.tenantScope.put({ tenantId: '3', sessionIds: ['caller'], workspaceIds: ['workspace-1'], roles: {}, fetchedAtMs: Date.now() })
    return await readTitleSnapshots(ids)
  }
  assert.deepEqual((await h.call(h.caller, 'list')).sessions.map(row => row.sessionId), ['caller'])
})

test('a hidden session, a hidden archived one and an unknown id give the same answer', async (t) => {
  const h = await gatewayHost(t)
  h.archived.push('hidden-archived')
  for (const policy of [{}, { memberArchive: false }]) for (const principal of [admin, member]) {
    h.policy({ members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, ...policy })
    h.turn(h.caller, byPerson(principal))
    for (const [name, args] of [['send', { message: 'x' }], ['send', { message: 'x', replyTo: 'some-message' }], ['archive', {}]]) {
      const [hidden, ...others] = await Promise.all(['hidden', 'hidden-archived', 'unknown'].map(sessionId => h.call(h.caller, name, { sessionId, ...args })))
      assert.match(hidden.refused, /^tenant-/)
      for (const other of others) assert.deepEqual(other, hidden, `${name} ${principal.subjectId}`)
    }
  }
})

test('decide() allows an empty list of resources, so the check refuses it first', async (t) => {
  const h = await gatewayHost(t)
  assert.equal(h.ctx.remoteAccess.decide({ principal: member, action: 'session/prompt', resources: [] }).kind, 'allow')
  const { send } = REQUESTS
  t.after(() => { REQUESTS.send = send })
  REQUESTS.send = target => ({ ...send(target), resources: [] })
  assert.equal(h.tool(member, 'send', targetOf('send', 'target')), 'resource-invalid')
})

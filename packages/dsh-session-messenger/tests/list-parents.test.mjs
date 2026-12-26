// What the list of sessions says about the parent of a child: whose it is, for whom it is named, and why it is missing.
// dsh's own packages do the work (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, MEMBER, member, ORG } from './workain-host.mjs'

const LIST = 'list_workspace_sessions', BY = byPerson(member), KEYS = ['agentPreset', 'goal', 'self', 'sessionId', 'status', 'tasks', 'title', 'todos']
let operations = 0
async function use(h, agent, tool, args = {}, source = BY) {
  const before = h.answers(agent, tool).length
  h.play(agent.id, [[tool, args]], 'done')
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'text' }], source }))
  await until(() => h.answers(agent, tool).length > before && agent.status === 'idle', `an answer of ${tool}`)
  return h.answers(agent, tool).at(-1)
}
async function child(h, agent) {
  const { sessionId, refused } = await use(h, agent, 'create_workspace_session', { operationId: `op-${++operations}`, child: true, title: 'A child' })
  return h.agents.get(sessionId) ?? assert.fail(refused)
}
async function start(t, options = {}) {
  const h = await startRealHost(t, { tenancy: true, permissions: true, ...options })
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.rules = (more = {}) => h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, noPerson: { default: 'allow' }, ...more })
  h.rules()
  return h
}
/** A session `a`, its child `c`, the child `g` of that, and `b`, which has no relatives. */
async function family(t) {
  const h = await start(t), a = await h.session('a'), b = await h.session('b'), c = await child(h, a), g = await child(h, c)
  return { h, a, b, c, g }
}
/** The rows by session, reduced to what they say about a parent. */
const relations = ({ sessions, refused }) => Object.fromEntries((sessions ?? assert.fail(refused)).map(({ sessionId, title, self, status, agentPreset, goal, tasks, todos, ...rest }) => [sessionId, rest]))
/** Stand-in: these people may not see this session. Today everyone in an organization sees the same ones. Answers the ids that were asked about. */
function hide(h, id, ...people) {
  const access = h.ctx.remoteAccess, decide = access.decide.bind(access), asked = []
  access.decide = (request) => {
    if (request.action === 'session/list' && request.resources[0].kind === 'session') asked.push(request.resources[0].id)
    return people.includes(request.principal?.subjectId) && request.resources[0].id === id ? { kind: 'deny', reason: 'private' } : decide(request)
  }
  return asked
}

test('a child and a grandchild name their parents, and every other row is as before', async (t) => {
  const { h, b, c, g } = await family(t), answer = await use(h, b, LIST)
  assert.deepEqual(relations(answer), { a: {}, b: {}, [c.id]: { child: true, parentSessionId: 'a', depth: 1 }, [g.id]: { child: true, parentSessionId: c.id, depth: 2 } })
  for (const row of answer.sessions.slice(0, 2)) assert.deepEqual(Object.keys(row).sort(), KEYS)
})

test('after a restart the list knows the parents of sessions that are not loaded, and loads none', async (t) => {
  const { h, a, b, c, g } = await family(t), before = relations(await use(h, b, LIST))
  for (const { session } of [a, b, c, g]) { await h.ctx.sessions.flush(session); await h.ctx.sessionProjectionCache.write(session) }
  const home = h.copy(), ids = [a, b, c, g].map(({ id }) => id); await h.stop()
  const next = await start(t, { home, attached: ids }), caller = (await next.ctx.sessionController.resolveAgent('b')).agent
  const answer = await use(next, caller, LIST)
  assert.deepEqual(relations(answer), before)
  assert.deepEqual(ids.map(id => next.ctx.sessions.get(id) !== undefined), [false, true, false, false])
  assert.deepEqual(answer.sessions.map(({ status }) => status === 'inactive'), [true, false, true, true])
})

test('a parent that one of the people may not see is not named, wherever it is', async (t) => {
  const { h, b, c, g } = await family(t), asked = hide(h, 'a', MEMBER)
  const seen = { [c.id]: { child: true, parentSessionId: 'a', depth: 1 }, [g.id]: { child: true, parentSessionId: c.id, depth: 2 } }
  assert.deepEqual(relations(await use(h, b, LIST, {}, byPerson(admin))), { a: {}, b: {}, ...seen })
  const hidden = { b: {}, ...seen, [c.id]: { child: true } }
  let answer = await use(h, b, LIST)
  assert.deepEqual(relations(answer), hidden); assert.ok(!JSON.stringify(answer).includes('"a"'))
  h.archived.push('a'); assert.deepEqual(relations(await use(h, b, LIST)), hidden, 'archived')
  h.archived.length = 0; h.own.sessionIds.splice(h.own.sessionIds.indexOf('a'), 1)
  assert.deepEqual(relations(await use(h, b, LIST)), hidden, 'in no workspace')
  h.workspace('workspace-2').sessionIds.push('a')
  assert.deepEqual(relations(await use(h, b, LIST)), hidden, 'in another workspace')
  assert.ok(asked.includes('a'))
})

test('a parent that is archived, in another workspace or in none is named with the reason', async (t) => {
  const { h, b, c } = await family(t), other = h.workspace('workspace-2'), row = async () => relations(await use(h, b, LIST))
  h.archived.push('a')
  let found = await row()
  assert.equal('a' in found, false); assert.deepEqual(found[c.id], { child: true, parentSessionId: 'a', depth: 1, parentMissing: 'archived' })
  h.archived.length = 0; h.own.sessionIds.splice(h.own.sessionIds.indexOf('a'), 1)
  assert.deepEqual((await row())[c.id], { child: true, parentSessionId: 'a', depth: 1, parentMissing: 'not-found' })
  other.sessionIds.push('a'); found = await row()
  assert.equal('a' in found, false); assert.deepEqual(found[c.id], { child: true, parentSessionId: 'a', depth: 1, parentMissing: 'other-workspace' })
  assert.ok(!JSON.stringify(found).includes('workspace-2'))
})

test('pages have the sessions they had, and a parent on another page is not missing', async (t) => {
  const { h, b, c, g } = await family(t), pages = []
  for (let offset = 0; offset !== null;) { const page = await use(h, b, LIST, { offset, limit: 1 }); pages.push(...page.sessions); offset = page.nextOffset }
  assert.deepEqual(pages.map(({ sessionId }) => sessionId), h.own.sessionIds)
  assert.deepEqual(relations({ sessions: pages }), { a: {}, b: {}, [c.id]: { child: true, parentSessionId: 'a', depth: 1 }, [g.id]: { child: true, parentSessionId: c.id, depth: 2 } })
})

test('a turn that may see only its own session does not learn the id of its parent', async (t) => {
  const { h, c } = await family(t)
  h.rules({ noPerson: { default: 'family' } })
  assert.deepEqual(relations(await use(h, c, LIST, {}, h.timer(c, 'a'))), { [c.id]: { child: true } })
})

test('a relation that cannot be read leaves the row as it was, and the list works', async (t) => {
  const { h, b, c, g } = await family(t), { sessionProjections } = h.ctx, snapshot = sessionProjections.snapshot
  sessionProjections.snapshot = function (session, keys) { if (session.id === c.id) throw Error('broken'); return snapshot.call(this, session, keys) }
  assert.deepEqual(relations(await use(h, b, LIST)), { a: {}, b: {}, [c.id]: {}, [g.id]: { child: true, parentSessionId: c.id, depth: 2 } })
  assert.ok(h.logs.some(line => line.includes(`the parent of session ${c.id} could not be read: broken`)))
})

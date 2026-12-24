// Stopping and archiving a session with the ones below it, on two levels. dsh's own agent loop, jobs and log (real-host.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { FOREVER, startRealHost, until } from './real-host.mjs'
import { ADMIN, admin, byPerson, createUserMessage, MEMBER, member, ORG } from './workain-host.mjs'

const CREATE = 'create_workspace_session', SEND = 'send_session_message', ARCHIVE = 'archive_workspace_session', STOP = 'stop_workspace_session'
const BY = byPerson(member), LIMITS = { createsPerMinute: 1000, createsPerRootTurn: 1000 }
const message = (source, text = 'text') => createUserMessage({ content: [{ type: 'text', text }], source })
const pause = (ms = 60) => new Promise(resolve => { setTimeout(resolve, ms) })
const idle = agent => until(() => agent.status === 'idle', `${agent.id} to be idle`)
const starts = (h, agent) => h.events(agent, 'turn/start').length
const lastEnd = (h, agent) => h.events(agent, 'turn/end').at(-1)?.data.reason
const reason = ({ refused, status }) => refused === undefined ? status : /^Session \w+: ([a-z-]+)/.exec(refused)?.[1] ?? refused
let operations = 0
const operation = () => `op-${++operations}`
async function use(h, agent, tool, args = {}, source = BY) {
  const before = h.answers(agent, tool).length
  h.play(agent.id, [[tool, args]], 'done'); agent.followup(message(source))
  await until(() => h.answers(agent, tool).length > before && agent.status === 'idle', `an answer of ${tool}`)
  return h.answers(agent, tool).at(-1)
}
async function works(h, agent, source = BY) {
  const asked = h.model.requests.length
  h.play(agent.id, FOREVER); agent.followup(message(source, 'work'))
  await until(() => h.model.requests.length > asked)
}
const rows = h => [...h.table('operations').entries()].map(([key, row]) => ({ key, ...row }))
const archives = h => rows(h).filter(({ kind }) => kind === 'archive').map(({ sessionId, status }) => [sessionId, status])
/** The names the tests use for the sessions, instead of ids. */
async function family(t, options = {}) {
  const h = await startRealHost(t, { permissions: true, ...options })
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.rules = (more = {}) => h.policy({ workspaceId: ORG, owner: ADMIN, members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, limits: LIMITS, ...more }); h.rules()
  const boss = await h.session('boss'), a = await h.session('a')
  const child = async (from, title) => h.agents.get((await use(h, from, CREATE, { operationId: operation(), child: true, title })).sessionId)
  const c = await child(a, 'Child C'), d = await child(a, 'Child D'), g = await child(c, 'Grandchild G')
  const names = new Map(Object.entries({ boss, a, c, d, g }).map(([name, agent]) => [agent.id, name]))
  h.name = id => names.get(id) ?? id
  h.archivedNames = () => h.archived.map(h.name)
  return { h, boss, a, c, d, g, child }
}
const archive = (h, from, target, args = {}, source = BY) => use(h, from, ARCHIVE, { operationId: 'archive-1', sessionId: target.id, ...args }, source)
const stop = (h, from, target, args = {}, source = BY) => use(h, from, STOP, { sessionId: target.id, ...args }, source)

test('nothing works: the whole subtree goes, the lowest first, with one receipt each, and an ordinary session stays', async (t) => {
  const { h, boss, a, c, d, g } = await family(t)
  const ordinary = (await use(h, a, CREATE, { operationId: operation() })).sessionId
  const receipt = await archive(h, boss, a)
  assert.equal(receipt.status, 'completed')
  assert.deepEqual(receipt.archivedDescendants.map(h.name).sort(), ['c', 'd', 'g'])
  assert.deepEqual(h.archivedNames(), ['g', 'd', 'c', 'a'])
  assert.ok(!h.archived.includes(ordinary)); assert.deepEqual(h.stoppedWith, [])
  assert.deepEqual(archives(h).map(([id, status]) => [h.name(id), status]), [['g', 'completed'], ['d', 'completed'], ['c', 'completed'], ['a', 'completed']])
  const again = await archive(h, boss, a)
  assert.deepEqual([again.duplicate, again.archivedDescendants.length, h.archived.length], [true, 3, 4])
  for (const agent of [c, d, g]) assert.equal(agent.status, 'idle')
})

test('running sessions of both levels are listed first and nothing changes; naming exactly them stops and archives everything', async (t) => {
  const { h, boss, a, c, d, g } = await family(t)
  await works(h, c); await works(h, g)
  const asked = await archive(h, boss, a)
  assert.equal(asked.status, 'needs-confirmation')
  assert.deepEqual(asked.activeDescendants.map(({ sessionId, parentSessionId, title, active }) => [h.name(sessionId), h.name(parentSessionId), title, active]), [['c', 'a', 'Child C', ['turn']], ['g', 'c', 'Grandchild G', ['turn']]])
  assert.deepEqual([c.status, g.status, h.archived.length, archives(h).length], ['running', 'running', 0, 0])
  // One of the two is not enough, and still nothing changes.
  assert.equal((await archive(h, boss, a, { stopChildren: [c.id] })).status, 'needs-confirmation')
  assert.equal(c.status, 'running')
  const done = await archive(h, boss, a, { stopChildren: [c.id, g.id] })
  assert.equal(done.status, 'completed'); assert.deepEqual(h.archivedNames(), ['g', 'd', 'c', 'a'])
  assert.deepEqual([c.status, g.status], ['idle', 'idle'])
  for (const agent of [c, g]) assert.deepEqual(lastEnd(h, agent), { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(starts(h, d), 0)
})

test('the set changed meanwhile: one more session works, so the new list comes back and nothing is stopped', async (t) => {
  const { h, boss, a, c, d } = await family(t)
  await works(h, c); assert.equal((await archive(h, boss, a)).activeDescendants.length, 1)
  await works(h, d)
  const again = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.deepEqual([again.status, again.activeDescendants.map(({ sessionId }) => h.name(sessionId))], ['needs-confirmation', ['c', 'd']])
  assert.deepEqual([c.status, d.status, h.archived.length], ['running', 'running', 0])
  // One that has ended by itself needs no new question.
  c.cancel({ kind: 'user' }, { keepInbox: true }); await idle(c)
  assert.equal((await archive(h, boss, a, { stopChildren: [c.id, d.id] })).status, 'completed')
})

test('a background job counts as work, and is stopped with its session without starting it again', async (t) => {
  const { h, boss, a, c } = await family(t)
  h.play(c.id, [h.job], 'done'); c.followup(message(BY)); await until(() => h.events(c, 'turn/end').length > 0 && c.status === 'idle')
  const asked = await archive(h, boss, a)
  assert.deepEqual(asked.activeDescendants.map(({ sessionId, active }) => [h.name(sessionId), active]), [['c', ['job']]])
  const before = h.events(c, 'assistant/message').length
  assert.equal((await archive(h, boss, a, { stopChildren: [c.id] })).status, 'completed')
  await pause(200)
  assert.deepEqual(h.stoppedWith.map(h.name), ['c'])
  assert.equal(h.events(c, 'assistant/message').length, before, 'no model call after the stop')
})

test('unread messages in a session below are named, and stay in it', async (t) => {
  const { h, boss, a, c } = await family(t)
  c.send(message(BY, 'unread'), 'next-turn', false)
  assert.deepEqual((await archive(h, boss, a)).activeDescendants.map(({ active }) => active), [['unread-message']])
  assert.equal((await archive(h, boss, a, { stopChildren: [c.id] })).status, 'completed')
  assert.equal(c.inbox.nextTurn.length, 1)
})

test('who may not archive one session cannot do it through the one above: it stays with everything above it, and is named', async (t) => {
  const { h, boss, a, c, d, g } = await family(t)
  const decide = h.ctx.remoteAccess.decide.bind(h.ctx.remoteAccess), closed = new Set([g.id])
  h.ctx.remoteAccess.decide = request => request.action === 'session/prompt' && request.resources.some(({ id }) => closed.has(id)) ? { kind: 'deny', reason: 'not-yours' } : decide(request)
  await works(h, d); await works(h, c)
  const asked = await archive(h, boss, a)
  assert.deepEqual([asked.activeDescendants.map(({ sessionId }) => h.name(sessionId)), asked.notArchivable.map(({ sessionId, reason }) => [h.name(sessionId), reason])],
    [['d'], [['g', 'not-yours'], ['c', 'descendant-not-archived'], ['a', 'descendant-not-archived']]])
  const partly = await archive(h, boss, a, { stopChildren: [d.id] })
  assert.equal(partly.status, 'incomplete')
  assert.deepEqual(partly.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason]), [['g', 'not-yours'], ['c', 'descendant-not-archived'], ['a', 'descendant-not-archived']])
  assert.deepEqual([h.archivedNames(), c.status], [['d'], 'running'], 'what stays is not stopped')
  closed.clear()
  const done = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.deepEqual([done.status, h.archivedNames()], ['completed', ['d', 'g', 'c', 'a']], 'the same operationId goes on')
})

test('a person without the right to stop cannot stop through an archive or with children', async (t) => {
  const { h, boss, a, c, d } = await family(t)
  const decide = h.ctx.remoteAccess.decide.bind(h.ctx.remoteAccess)
  h.ctx.remoteAccess.decide = request => request.action === 'session/cancel' && request.resources.some(({ id }) => id === d.id) ? { kind: 'deny', reason: 'not-yours' } : decide(request)
  await works(h, c); await works(h, d)
  const asked = await archive(h, boss, a)
  assert.deepEqual([asked.activeDescendants.map(({ sessionId }) => h.name(sessionId)), asked.notArchivable.map(({ sessionId, reason }) => [h.name(sessionId), reason])], [['c'], [['d', 'not-yours'], ['a', 'descendant-not-archived']]])
  const archived = await archive(h, boss, a, { stopChildren: [c.id, d.id] })
  assert.deepEqual([archived.status, h.archivedNames(), d.status], ['incomplete', ['g', 'c'], 'running'])
  const answer = await stop(h, boss, a, { withChildren: true })
  assert.deepEqual([answer.status, answer.notStopped.map(({ sessionId, reason }) => [h.name(sessionId), reason])], ['incomplete', [['d', 'not-yours']]])
  assert.equal(reason(await stop(h, boss, d)), 'not-yours'); assert.equal(d.status, 'running')
})

test('somebody writes in a stopped session before it is archived: it goes on, and stays with everything above it', async (t) => {
  const { h, boss, a, c, d } = await family(t), registry = h.ctx.workspaceRegistry, native = registry.archiveSession
  await works(h, c)
  registry.archiveSession = async (id, options) => { await native.call(registry, id, options); if (id === d.id) await works(h, c) }
  const partly = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.deepEqual([partly.status, partly.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason])], ['incomplete', [['c', 'target-active'], ['a', 'descendant-not-archived']]])
  assert.deepEqual([c.status, h.archivedNames()], ['running', ['g', 'd']])
})

test('a stop of the Host in the middle: the same call finishes the rest and archives nothing twice', async (t) => {
  const { h, boss, a, c, d, g } = await family(t), ids = { boss, a, c, d, g }
  await works(h, c)
  // The Host is cut off right after the grandchild is in the archive.
  const registry = h.ctx.workspaceRegistry, native = registry.archiveSession
  const cut = Promise.withResolvers(), never = Promise.withResolvers()
  registry.archiveSession = async (id, options) => { if (id !== g.id) { cut.resolve(); return never.promise } return native.call(registry, id, options) }
  h.play('boss', [[ARCHIVE, { operationId: 'archive-1', sessionId: 'a', stopChildren: [c.id] }]], 'done'); boss.followup(message(BY)); await cut.promise
  assert.deepEqual(h.archivedNames(), ['g'])
  for (const agent of Object.values(ids)) await h.ctx.sessions.flush(agent.session)
  const home = h.copy()
  // Only so that the first Host can stop. The second one runs on the files of before.
  never.reject(new Error('the Host is gone')); await idle(boss)
  const later = await startRealHost(t, { permissions: true, home, attached: Object.values(ids).map(({ id }) => id) }); later.request(MEMBER, 'member')
  later.name = h.name; later.archived.push(g.id)
  const again = await later.session('boss', true)
  const done = await archive(later, again, a, { stopChildren: [c.id] })
  assert.deepEqual([done.status, later.calls.archive.map(h.name)], ['completed', ['d', 'c', 'a']])
  assert.deepEqual(archives(later).map(([id, status]) => [h.name(id), status]).sort(), ['a', 'c', 'd', 'g'].map(name => [name, 'completed']))
})

test('a session below cannot archive the one above it, and ids that do not belong there are refused', async (t) => {
  const { h, boss, a, g } = await family(t)
  assert.equal(reason(await archive(h, g, a)), 'caller-below-target')
  assert.equal(reason(await archive(h, boss, a, { stopChildren: ['boss'] })), 'not-a-descendant')
  assert.equal(reason(await archive(h, boss, a, { stopChildren: 'all' })), 'invalid-arguments')
  assert.equal(h.archived.length, 0)
})

test('archived children give their places back, and a whole subtree counts as one archive per minute', async (t) => {
  const { h, boss, a, child } = await family(t)
  h.rules({ limits: { ...LIMITS, liveChildren: 2 } })
  assert.equal(reason(await use(h, a, CREATE, { operationId: operation(), child: true, title: 'x' })), 'child-limit')
  const [c, d] = rows(h).filter(({ sender }) => sender === 'a').map(({ sessionId }) => h.agents.get(sessionId))
  assert.equal((await archive(h, a, c, { operationId: 'one' })).status, 'completed')
  assert.ok(await child(a, 'next'))
  for (let n = 0; n < 11; n++) { h.archived.splice(h.archived.indexOf(d.id), h.archived.includes(d.id) ? 1 : 0); assert.equal((await archive(h, boss, d, { operationId: `more-${n}` })).status, 'completed', String(n)) }
  assert.equal((await archive(h, boss, a, { operationId: 'last' })).status, 'completed')
  assert.equal(rows(h).filter(({ kind, sender }) => kind === 'archive' && sender === 'boss').length, 13, 'eleven, the parent and its other child')
  h.archived.length = 0
  assert.equal(reason(await archive(h, boss, d, { operationId: 'too-many' })), 'rate-limit')
})

test('stopping a session leaves its children running and names them; with children it reaches both levels', async (t) => {
  const { h, boss, a, c, d, g } = await family(t)
  for (const agent of [a, c, g]) await works(h, agent)
  const alone = await stop(h, boss, a)
  assert.deepEqual([alone.status, alone.stopped, alone.childrenStillRunning.map(h.name)], ['completed', ['a'], ['c', 'g']])
  assert.deepEqual([a.status, c.status, g.status], ['idle', 'running', 'running'])
  c.send(message(BY, 'unread'), 'next-turn', false)
  const all = await stop(h, boss, a, { withChildren: true })
  assert.equal(c.inbox.nextTurn.length, 1, 'what waits there stays')
  assert.deepEqual([all.stopped.map(h.name), all.notRunning.map(h.name), all.notStopped], [['c', 'g'], ['a', 'd'], []])
  assert.deepEqual([c.status, g.status, d.status], ['idle', 'idle', 'idle'])
  for (const agent of [a, c, g]) assert.deepEqual(lastEnd(h, agent), { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(h.archived.length, 0)
})

test('without a person an agent stops only sessions below its own; then its message starts them again, and nobody else\'s', async (t) => {
  const { h, boss, a, c, d, g } = await family(t), quiet = agent => h.timer(agent)
  boss.followup(message(BY)); await until(() => starts(h, boss) === 1 && boss.status === 'idle')
  for (const agent of [c, g]) await works(h, agent)
  assert.equal(reason(await stop(h, boss, c, {}, quiet(boss))), 'stop-not-own')
  assert.equal(c.status, 'running')
  d.followup(message(BY)); await until(() => starts(h, d) === 1 && d.status === 'idle')
  const answer = await stop(h, a, c, { withChildren: true }, quiet(a))
  assert.deepEqual(answer.stopped.map(h.name), ['c', 'g'])
  assert.deepEqual(lastEnd(h, c), { kind: 'aborted', reason: { kind: 'parent' } })
  const say = (from, to) => use(h, from, SEND, { operationId: operation(), sessionId: to.id, message: 'x' }, quiet(from)), before = starts(h, c)
  assert.equal((await say(d, c)).waiting, true); await pause(); assert.equal(starts(h, c), before)
  assert.equal((await say(a, c)).waiting, undefined); await until(() => starts(h, c) > before)
  // The session above both stopped the lower one, so its own message starts that one, and the line there does not name another as the one that did.
  assert.equal((await say(a, g)).waiting, undefined); await until(() => h.events(g, 'user/message').some(({ data }) => data.source.kind === 'session-messenger-notice'))
  const line = h.events(g, 'user/message').findLast(({ data }) => data.source.kind === 'session-messenger-notice').data.content[0].text
  assert.match(line, /^A session above this one stopped an earlier turn here: the one that created it, or the one that created that\. /)
})

test('without a person an archive stops only what is below the caller: anything else that works stays with everything above it', async (t) => {
  const { h, boss, a, c, d, g } = await family(t), quiet = agent => h.timer(agent)
  boss.followup(message(BY)); await until(() => starts(h, boss) === 1 && boss.status === 'idle')
  await works(h, g); d.send(message(BY, 'unread'), 'next-turn', false)
  const expected = [['g', 'stop-not-own'], ['c', 'descendant-not-archived'], ['a', 'descendant-not-archived']], left = list => list.map(({ sessionId, reason }) => [h.name(sessionId), reason])
  const asked = await archive(h, boss, a, {}, quiet(boss))
  assert.deepEqual([asked.status, asked.activeDescendants.map(({ sessionId }) => h.name(sessionId)), left(asked.notArchivable)], ['needs-confirmation', ['d'], expected])
  // Naming it does not help. The one with a message only is not stopped, so it goes, as an idle one does.
  const partly = await archive(h, boss, a, { stopChildren: [d.id, g.id] }, quiet(boss))
  assert.deepEqual([partly.status, left(partly.notArchived), g.status, h.archivedNames()], ['incomplete', expected, 'running', ['d']])
  // The session above it may.
  assert.equal((await archive(h, a, c, { operationId: 'own', stopChildren: [g.id] }, quiet(a))).status, 'completed')
  assert.deepEqual(h.archivedNames(), ['d', 'g', 'c'])
})

for (const [when, start] of Object.entries({
  'while the others are being stopped': async ({ h, c, d }) => { await works(h, c); const cancel = c.cancel; c.cancel = function (...args) { h.play(d.id, FOREVER); d.followup(message(BY, 'work')); return cancel.apply(this, args) } },
  'after the stop, with a job': async ({ h, c, d }) => { await works(h, c); const registry = h.ctx.workspaceRegistry, native = registry.archiveSession; registry.archiveSession = async (id, options) => { await native.call(registry, id, options); if (id === h.last) { h.play(d.id, [h.job], 'done'); d.followup(message(BY)); await until(() => h.events(d, 'turn/end').length > 0 && d.status === 'idle') } } },
})) test(`work that begins ${when} is not stopped without a new question`, async (t) => {
  const f = await family(t), { h, boss, a, c, d, g } = f
  h.last = g.id
  await start(f)
  const partly = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.equal(partly.status, 'incomplete')
  assert.ok(partly.notArchived.some(({ sessionId }) => sessionId === a.id)); assert.ok(!h.archived.includes(a.id))
  assert.ok(!h.stoppedWith.includes(d.id))
  assert.ok(partly.notArchived.some(({ sessionId, reason }) => sessionId === d.id && reason === 'target-active'))
})

test('the right is asked again for each session after the stop: one that this person may no longer archive stays with everything above it', async (t) => {
  const { h, boss, a, c, g } = await family(t)
  await works(h, c)
  const decide = h.ctx.remoteAccess.decide.bind(h.ctx.remoteAccess)
  h.ctx.remoteAccess.decide = request => request.action === 'session/prompt' && request.resources.some(({ id }) => id === g.id) && lastEnd(h, c)?.kind === 'aborted' ? { kind: 'deny', reason: 'gone' } : decide(request)
  const answer = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.deepEqual([answer.status, answer.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason]), h.archivedNames()], ['incomplete', [['g', 'gone'], ['c', 'descendant-not-archived'], ['a', 'descendant-not-archived']], ['d']])
})

// The right to stop is asked when the tool looks, right before the turns are stopped, and once more before an archive ends a job.
for (const [when, work, gone] of [
  ['right before the stop', works, (h, { g }) => request => { if (request.resources.some(({ id }) => id === g.id)) h.looked = true; return h.looked }],
  ['right before the archive', async (h, c) => { h.play(c.id, [h.job], 'done'); c.followup(message(BY)); await until(() => h.events(c, 'turn/end').length > 1 && c.status === 'idle') }, (h, { g }) => () => h.archived.includes(g.id)],
]) test(`the right to stop goes ${when}: that session is not stopped, and stays with everything above it`, async (t) => {
  const f = await family(t), { h, boss, a, c } = f
  await work(h, c)
  const before = [c.status, h.events(c, 'turn/end').length], lost = gone(h, f), decide = h.ctx.remoteAccess.decide.bind(h.ctx.remoteAccess)
  h.ctx.remoteAccess.decide = request => lost(request) && request.action === 'session/cancel' && request.resources.some(({ id }) => id === c.id) ? { kind: 'deny', reason: 'gone' } : decide(request)
  const answer = await archive(h, boss, a, { stopChildren: [c.id] })
  assert.deepEqual([answer.status, answer.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason])], ['incomplete', [['c', 'gone'], ['a', 'descendant-not-archived']]])
  assert.deepEqual([c.status, h.events(c, 'turn/end').length], before); assert.deepEqual([h.stoppedWith, h.archivedNames()], [[], ['g', 'd']])
})

test('a child that somebody took out of the archive stays there, also when a call that was not complete goes on', async (t) => {
  const { h, boss, a, d, g } = await family(t)
  const decide = h.ctx.remoteAccess.decide.bind(h.ctx.remoteAccess), closed = new Set([g.id])
  h.ctx.remoteAccess.decide = request => request.action === 'session/prompt' && request.resources.some(({ id }) => closed.has(id)) ? { kind: 'deny', reason: 'not-yours' } : decide(request)
  assert.equal((await archive(h, boss, a)).status, 'incomplete'); assert.deepEqual(h.archivedNames(), ['d'])
  h.archived.length = 0; closed.clear()
  const again = await archive(h, boss, a)
  assert.deepEqual([again.status, again.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason])], ['incomplete', [['d', 'restored-from-archive'], ['a', 'descendant-not-archived']]])
  assert.deepEqual(h.archivedNames(), ['g', 'c'])
  assert.match(again.note, /unless a person asks for it; then use a new operationId/)
  assert.equal((await archive(h, boss, a, { operationId: 'anew' })).status, 'completed')
  assert.deepEqual(h.archivedNames(), ['g', 'c', 'd', 'a'])
})

test('a child that is in another workspace by now is named, and neither tool says that everything is done', async (t) => {
  const { h, boss, a, c, d, g } = await family(t), other = h.workspace('workspace-2')
  h.own.sessionIds.splice(h.own.sessionIds.indexOf(g.id), 1); other.sessionIds.push(g.id)
  await works(h, g)
  const stopped = await stop(h, boss, a, { withChildren: true })
  assert.deepEqual([stopped.status, stopped.notStopped.map(({ sessionId, reason }) => [h.name(sessionId), reason]), g.status], ['incomplete', [['g', 'in-another-workspace']], 'running'])
  const answer = await archive(h, boss, a)
  assert.deepEqual([answer.status, answer.notArchived.map(({ sessionId, reason }) => [h.name(sessionId), reason])], ['incomplete', [['g', 'in-another-workspace'], ['c', 'descendant-not-archived'], ['a', 'descendant-not-archived']]])
  assert.deepEqual([h.archivedNames(), c.status, d.status], [['d'], 'idle', 'idle'])
  // One that belongs to no workspace any more is gone.
  other.sessionIds.length = 0
  assert.equal((await archive(h, boss, a)).status, 'completed')
})

test('twelve archive calls in a minute, also those that only list what works; a subtree with its rows counts once', async (t) => {
  const { h, boss, a, c, d } = await family(t)
  await works(h, c)
  for (let n = 0; n < 10; n++) assert.equal((await archive(h, boss, a, { operationId: `look-${n % 2}` })).status, 'needs-confirmation', String(n))
  assert.equal((await archive(h, boss, a, { operationId: 'look-0', stopChildren: [c.id] })).status, 'completed')
  assert.equal((await archive(h, boss, a, { operationId: 'look-0' })).duplicate, true, 'reading a receipt costs nothing')
  h.archived.length = 0
  assert.equal((await archive(h, boss, d, { operationId: 'twelfth' })).status, 'completed')
  h.archived.length = 0
  assert.equal(reason(await archive(h, boss, d, { operationId: 'thirteenth' })), 'rate-limit')
  assert.equal((await archive(h, a, d, { operationId: 'other' })).status, 'completed', 'each session has its own')
})

test('a session cannot stop itself, an archived one or one of another workspace', async (t) => {
  const { h, boss, a, c } = await family(t)
  assert.equal(reason(await stop(h, a, a)), 'self-stop-not-allowed')
  assert.equal(reason(await stop(h, boss, { id: 'unknown' })), 'tenant-object-not-in-scope', 'like one that this person may not see')
  h.archived.push(c.id); assert.equal(reason(await stop(h, boss, c)), 'target-archived')
  assert.equal(reason(await stop(h, boss, a, { withChildren: 'yes' })), 'invalid-arguments')
})

test('twelve stops in a minute, and a message that only waits takes no place of the Host', async (t) => {
  const { h, boss, a, c, d } = await family(t)
  boss.followup(message(BY)); await until(() => starts(h, boss) === 1 && boss.status === 'idle')
  h.rules({ limits: { ...LIMITS, runningPerHost: 1 } })
  await works(h, c); assert.deepEqual((await stop(h, boss, c)).stopped, [c.id])
  await works(h, d)
  const say = to => use(h, boss, SEND, { operationId: operation(), sessionId: to.id, message: 'x' }, h.timer(boss))
  assert.equal((await say(c)).waiting, true)
  assert.equal(reason(await use(h, boss, SEND, { operationId: operation(), sessionId: c.id, message: 'x' })), 'running-limit', 'a person\'s would start it')
  for (let n = 0; n < 11; n++) assert.equal((await stop(h, boss, a)).status, 'completed')
  assert.equal(reason(await stop(h, boss, a)), 'rate-limit')
})

test('a child whose own turn asks to stop the one above, with children: all but itself', async (t) => {
  const { h, a, c, d } = await family(t)
  await works(h, a); await works(h, d)
  const answer = await stop(h, c, a, { withChildren: true })
  assert.deepEqual([answer.stopped.map(h.name), answer.notStopped.map(({ sessionId, reason }) => [h.name(sessionId), reason])], [['a', 'd'], [['c', 'calling-session']]])
})

test('an archive that is not from this tool, as on the page: dsh is told which sessions below work, on both levels, by name', async (t) => {
  const { h, a, c, g } = await family(t), registry = h.ctx.workspaceRegistry
  await works(h, g)
  await assert.rejects(registry.archiveSession('a'), ({ activity }) => { assert.deepEqual(activity, [{ kind: 'child-session', items: [{ id: g.id, label: 'Grandchild G' }] }]); return true })
  await assert.rejects(registry.archiveSession(c.id), ({ activity }) => activity[0].items.length === 1)
  assert.equal(h.archived.length, 0)
  // Messages alone are no reason to ask. If there is one, their number is named, those of the session itself included.
  for (const agent of [a, c, c]) agent.send(message(BY, 'waits'), 'next-turn', false)
  await assert.rejects(registry.archiveSession('a'), ({ activity }) => { assert.deepEqual(activity.map(({ kind, items }) => [kind, items.length]), [['child-session', 1], ['waiting-message', 3]]); return true })
  g.cancel({ kind: 'user' }, { keepInbox: true }); await idle(g)
  await registry.archiveSession('a'); assert.deepEqual(h.archivedNames(), ['a'])
})

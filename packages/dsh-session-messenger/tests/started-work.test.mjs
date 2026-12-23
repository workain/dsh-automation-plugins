// Who a turn acts for that nobody wrote (design 3.1): after a job or a subagent, after a message that a plugin queued,
// and where the session's owner stands in. In every test a member and an admin have to be told apart.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMIN, admin, byPerson, createUserMessage, load, member, MEMBER, outcomes, startHost } from './workain-host.mjs'

const { buildForkSeed } = await load('@deepseek-ai/dsh-session')
const POLICY = { members: { [ADMIN]: 'admin', [MEMBER]: 'member' }, memberArchive: false, identities: { webhook: { hook: MEMBER } }, limits: { createsPerRootTurn: 1000, createsPerMinute: 1000 } }
const REFUSED = 'tenant-admin-required'
// The messenger writes a line at most once in ten minutes, so its clock moves on before each check.
let ahead = 0
const system = Date.now, now = () => system() + ahead
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms) })
const text = (value, source) => createUserMessage({ content: [{ type: 'text', text: value }], source })
const queued = (principal, cause) => ({ ...byPerson(principal), via: 'agent', ...(cause === undefined ? {} : { cause }) })

/** `a` is the admin's session, `b` the member's. Nobody has written in `c`. */
async function ready(t, options) {
  if (options?.home === undefined) ahead = 0
  const h = await startHost(t, { now, ...options })
  for (const id of ['a', 'b', 'c', 'old']) h[id] = h.session(id)
  if (options?.tenancy === false) return h
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member')
  h.policy(POLICY)
  h.turn(h.a, byPerson(admin)); h.turn(h.b, byPerson(member))
  return h
}
/** For whom the open turn acts: whether it can archive, the people, and what the log calls the turn. */
async function acts(h, agent) {
  h.logs.length = 0
  ahead += 11 * 60 * 1000
  const { archive, create } = await outcomes(h, agent, h.old)
  if (create !== 'ok') return [create]
  const line = h.logs.filter(item => item.includes('create by session')).at(-1)
  const [, who, shows] = / for (.+), without a person \((.+)\)/.exec(line) ?? [undefined, 'a person wrote']
  return [archive, who, ...(shows ? [shows] : [])]
}
const notFound = h => h.logs.some(line => line.includes('not found'))
/** The member's session writes to `a`, and the turn that this starts is open. */
async function memberWrites(h, to = h.a) {
  assert.equal((await h.call(h.b, 'send', { sessionId: to.id, message: 'x' })).status, 'accepted')
  h.turn(to, to.inbox.nextTurn.pop())
  // Take it out of the limits per minute. The row stays, because it says for whom the message was sent.
  for (const [key, row] of h.table('receipts').entries()) await h.table('receipts').put(key, { ...row, createdAt: 1 + row.createdAt - 120000 })
}

let ids = 0
const call = (agent, id, name) => { agent.session.append('tool/call', { turn: 1, step: 1, callId: id, name, arguments: '{}' }) }
const result = (agent, id) => {
  agent.session.append('tool/result', { turn: 1, step: 1, message: { role: 'tool', id: `result-${++ids}`, source: { kind: 'tool', callId: id }, toolCallId: id, content: [{ type: 'text', text: 'ok' }], isError: false } }, { surfaceOp: 'append' })
}
const JOB = {
  name: 'job',
  /** What the log has after a tool started a job. */
  start(h, agent, { callId = `call-${++ids}`, rootCallId = callId, owner = agent.id, registered = true, answered = false } = {}) {
    const id = `bash-${(++ids).toString(16).padStart(16, '0')}`
    call(agent, callId, 'bash')
    if (answered) result(agent, callId)
    if (registered) agent.session.append('job/registered', { jobId: id, owner, kind: 'bash', label: 'x', startedAt: 1, toolCall: { callId, rootCallId } })
    if (!answered) result(agent, callId)
    return id
  },
  notice: (h, agent, id) => text(`background job ${id} (bash: x) finished [status: completed, exit code: 0]. No new output.`, { kind: 'tool-jobs', form: 'notice', summary: 's' }),
}
const SUBAGENT = {
  name: 'subagent',
  start(h, agent, { mode = 'continuable', catalog = true, tool = 'subagent', open = true, parent = agent.id } = {}) {
    const id = `child-${++ids}`, callId = `call-${++ids}`
    const session = h.ctx.sessions.create(id, { meta: { parentSession: parent, origin: 'subagent' } })
    SUBAGENT.queue(session, text('the task', { kind: 'agent-message', form: 'relay', senderSessionId: agent.id }))
    call(agent, callId, tool)
    if (!open) result(agent, callId)
    if (catalog) agent.session.append('subagent/catalog', { version: 3, childId: id, childCreatedAt: 1, mode, label: 'x', name: 'agent-1' })
    if (open) result(agent, callId)
    return id
  },
  queue(session, message) { session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] }) },
  notice(h, agent, id) {
    const message = text('Background subagent agent-1 finished.', { kind: 'subagent-settled', form: 'notice', summary: 's', stopReason: 'end', senderSessionId: id })
    SUBAGENT.queue(agent.session, message)
    return message
  },
}
/** Start one in the open turn, and open the turn that its end starts. */
const through = (h, agent, kind, options) => { h.turn(agent, kind.notice(h, agent, kind.start(h, agent, options))) }

test('the owner stands in as a member at most, and everything that turn starts keeps that', async (t) => {
  const first = await ready(t)
  const standIn = shown => [REFUSED, `person ${ADMIN}`, shown]
  let h = first
  assert.deepEqual(await acts(h, h.a), ['ok', 'a person wrote'])
  const schedule = () => { h.turn(h.a, { kind: 'schedule' }) }
  schedule(); assert.deepEqual(await acts(h, h.a), standIn('schedule'))
  h.turn(h.a, { kind: 'goal' }); assert.deepEqual(await acts(h, h.a), standIn('goal'), 'a timer that this turn set')
  // A message to another session, which goes on from there.
  schedule(); await h.call(h.a, 'send', { sessionId: 'c', message: 'x' }); h.turn(h.c, h.c.inbox.nextTurn.pop())
  assert.deepEqual(await acts(h, h.c), standIn('session-message'))
  await h.call(h.c, 'send', { sessionId: 'a', message: 'x' }); const waiting = h.a.inbox.nextTurn.pop()
  // A session it creates.
  schedule()
  const { sessionId } = await h.call(h.a, 'create'), made = h.agents.get(sessionId)
  h.turn(made, { kind: 'schedule' }); assert.deepEqual(await acts(h, made), standIn('schedule'))
  for (const kind of [JOB, SUBAGENT]) {
    schedule(); through(h, h.a, kind); assert.deepEqual(await acts(h, h.a), standIn(kind.name))
    through(h, h.a, kind); assert.deepEqual(await acts(h, h.a), standIn(kind.name), 'a second one from there')
  }
  // A plugin's message with the admin's own principal.
  schedule()
  const cause = { sessionId: 'a', turn: h.turns.get('a') }
  h.turn(h.a, queued(admin, cause)); assert.deepEqual(await acts(h, h.a), standIn('session-message')); assert.equal(notFound(h), false)
  h.turn(h.a, queued(admin)); assert.deepEqual(await acts(h, h.a), standIn('session-message')); assert.equal(notFound(h), true)
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await acts(h, h.a), ['ok', 'a person wrote'], 'the admin\'s own next message')
  await first.stop()

  h = await ready(t, { home: first.root })
  h.turn(h.a, waiting); assert.deepEqual(await acts(h, h.a), standIn('session-message'), 'after a restart')
  const again = h.session(sessionId)
  h.turn(again, { kind: 'schedule' }); assert.deepEqual(await acts(h, again), standIn('schedule'), 'after a restart, in the created session')
})

test('a row of 0.3.2 names nobody, so the owner stands in as a member at most', async (t) => {
  const h = await ready(t)
  await memberWrites(h)
  for (const [key, { actors, sources, rootTurns, counted, ...row }] of h.table('receipts').entries()) await h.table('receipts').put(key, row)
  // 0.3.2 did not mark its messages either.
  const { ledgered, ...source } = h.a.session.snapshotEvents().filter(event => event.type === 'user/message').at(-1).data.source
  const old = createUserMessage({ content: [{ type: 'text', text: 'x' }], source })
  for (const [key, row] of h.table('receipts').entries()) await h.table('receipts').put(key, { ...row, messageId: old.id })
  h.turn(h.a, old)
  assert.deepEqual(await acts(h, h.a), [REFUSED, `person ${ADMIN}`, 'session-message'])
})

test('a queued message has at most the role of the turn that asked for it', async (t) => {
  const h = await ready(t)
  h.turn(h.c, queued(admin, { sessionId: 'a', turn: 1 }))
  assert.deepEqual(await acts(h, h.c), ['ok', `person ${ADMIN}`, 'session-message'], 'the admin wrote there')
  h.turn(h.c, queued(admin, { sessionId: 'b', turn: 1 }))
  assert.deepEqual(await acts(h, h.c), [REFUSED, `person ${ADMIN}`, 'session-message'], 'a member wrote there')
  // One of several people is enough.
  h.turn(h.b, byPerson(admin), byPerson(member))
  h.turn(h.c, queued(admin, { sessionId: 'b', turn: 2 })); assert.equal((await acts(h, h.c))[0], REFUSED)
  // Through another marked message, back to the member.
  h.turn(h.a, queued(admin, { sessionId: 'b', turn: 1 }))
  h.turn(h.c, queued(admin, { sessionId: 'a', turn: 2 })); assert.equal((await acts(h, h.c))[0], REFUSED); assert.equal(notFound(h), false)
  // An admin's turn does not lift a member's own message.
  h.turn(h.c, queued(member, { sessionId: 'a', turn: 1 })); assert.deepEqual(await acts(h, h.c), [REFUSED, `person ${MEMBER}`, 'session-message'])
})

test('a cause that cannot be used: a member at most, counts of its own, a line in the log, and nothing fails', async (t) => {
  const h = await ready(t)
  h.ctx.sessions.create('sub', { meta: { parentSession: 'a', origin: 'subagent' } }).append('turn/start', { turn: 1 })
  const bad = { missing: undefined, null: null, text: 'a#1', 'no turn': { sessionId: 'a' }, 'no session': { turn: 1 }, 'turn as text': { sessionId: 'a', turn: '1' }, 'negative turn': { sessionId: 'a', turn: -1 },
    'empty id': { sessionId: '', turn: 1 }, 'long id': { sessionId: 'x'.repeat(300), turn: 1 }, 'a list': ['a', 1], 'unknown session': { sessionId: 'nowhere', turn: 1 }, 'unknown turn': { sessionId: 'a', turn: 99 }, 'a subagent': { sessionId: 'sub', turn: 1 } }
  for (const [name, cause] of Object.entries(bad)) {
    const { turns } = h
    h.turn(h.c, queued(admin, cause))
    assert.deepEqual([await acts(h, h.c), notFound(h)], [[REFUSED, `person ${ADMIN}`, 'session-message'], true], name)
    await h.call(h.c, 'send', { sessionId: 'b', message: 'x' })
    const row = [...h.table('receipts').entries()].at(-1)[1]
    assert.deepEqual([row.rootTurns, row.counted], [[`c#${turns.get('c')}`], true], name)
    await h.table('receipts').deleteMany([...h.table('receipts').keys()]); h.b.inbox.nextTurn.length = 0
  }
})

test('a chain of queued messages is followed for 20 steps, and a circle ends', async (t) => {
  const h = await ready(t)
  // Turn 1 of `a` is the admin's own. Every further turn names the one before.
  for (let turn = 2; turn <= 21; turn++) h.turn(h.a, queued(admin, { sessionId: 'a', turn: turn - 1 }))
  assert.deepEqual([(await acts(h, h.a))[0], notFound(h)], ['ok', false], '20 steps')
  h.turn(h.a, queued(admin, { sessionId: 'a', turn: 21 }))
  assert.deepEqual([(await acts(h, h.a))[0], notFound(h)], [REFUSED, true], '21 steps')
  h.turn(h.c, queued(admin, { sessionId: 'c', turn: 1 }))
  assert.deepEqual([(await acts(h, h.c))[0], notFound(h)], [REFUSED, true], 'a turn that names itself')
  h.turn(h.c, queued(admin, { sessionId: 'c', turn: 3 })); h.turn(h.c, queued(admin, { sessionId: 'c', turn: 2 }))
  assert.deepEqual([(await acts(h, h.c))[0], notFound(h)], [REFUSED, true], 'two that name each other')
})

for (const kind of [JOB, SUBAGENT]) {
  const { name } = kind
  test(`${name}: the turn after it acts for the people of the turn that started it`, async (t) => {
    const h = await ready(t)
    await memberWrites(h)
    through(h, h.a, kind)
    assert.deepEqual([await acts(h, h.a), notFound(h)], [[REFUSED, `person ${MEMBER}`, name], false])
    through(h, h.a, kind)
    assert.deepEqual([await acts(h, h.a), notFound(h)], [[REFUSED, `person ${MEMBER}`, name], false], 'a second one, started from that turn')
    // The admin's own turn may archive, and so may what it starts.
    h.turn(h.a, byPerson(admin)); through(h, h.a, kind)
    assert.deepEqual(await acts(h, h.a), ['ok', `person ${ADMIN}`, name])
    // Two that end in one turn: both people count.
    const one = kind.start(h, h.a); await memberWrites(h); const other = kind.start(h, h.a)
    h.turn(h.a, kind.notice(h, h.a, one), kind.notice(h, h.a, other))
    assert.deepEqual(await acts(h, h.a), [REFUSED, `person ${ADMIN}, person ${MEMBER}`, name])
    h.policy({ ...POLICY, stoppedPeople: [MEMBER] })
    assert.deepEqual(await acts(h, h.a), ['person-stopped'])
  })

  test(`${name}: it is never a person's turn, and both sources of the policy are asked`, async (t) => {
    const h = await ready(t)
    const deny = (...sources) => { h.policy({ ...POLICY, noPerson: { rules: sources.map(source => ({ id: source, source, answer: 'deny' })) } }) }
    h.turn(h.a, byPerson(member)); through(h, h.a, kind)
    deny('session-message'); assert.deepEqual(await acts(h, h.a), ['no-person-policy'])
    deny('schedule', 'goal', 'webhook', 'other'); assert.deepEqual(await acts(h, h.a), [REFUSED, `person ${MEMBER}`, name])
    h.turn(h.a, { kind: 'webhook', source: 'hook' }); h.policy(POLICY); through(h, h.a, kind)
    assert.deepEqual(await acts(h, h.a), [REFUSED, `person ${MEMBER}`, name])
    for (const source of ['webhook', 'session-message']) { deny(source); assert.deepEqual(await acts(h, h.a), ['no-person-policy'], source) }
    deny('schedule'); through(h, h.a, kind); assert.deepEqual(await acts(h, h.a), [REFUSED, `person ${MEMBER}`, name])
    deny('webhook'); assert.deepEqual(await acts(h, h.a), ['no-person-policy'], 'also a second step away from it')
  })

  test(`${name}: what the turn after it does counts for the request, also one that a person made`, async (t) => {
    const h = await ready(t)
    h.policy({ ...POLICY, limits: { createsPerRootTurn: 2 } })
    h.turn(h.a, byPerson(member)); const turn = h.turns.get('a')
    assert.equal((await h.call(h.a, 'create')).status, 'completed')
    through(h, h.a, kind)
    assert.equal((await h.call(h.a, 'create')).status, 'completed')
    assert.match((await h.call(h.a, 'create')).refused, /^create-limit/)
    const send = async (from, to) => {
      const answer = await h.call(from, 'send', { sessionId: to.id, message: 'x' })
      for (const [key, row] of h.table('receipts').entries()) if (row.createdAt > Date.now() - 60000) await h.table('receipts').put(key, { ...row, createdAt: row.createdAt - 120000 })
      return answer.refused?.split(':')[0] ?? answer.status
    }
    // A loop that goes through one each round: 4, because no person's turn sent the first.
    let count = 0, answer
    for (const [from, to] of Array.from({ length: 20 }, (_, index) => index % 2 ? [h.c, h.a] : [h.a, h.c])) {
      answer = await send(from, to)
      if (answer !== 'accepted') break
      count++
      h.turn(to, to.inbox.nextTurn.pop()); through(h, to, kind)
    }
    assert.deepEqual([count, answer], [4, 'pair-message-limit'])
    assert.ok([...h.table('receipts').entries()].every(([, row]) => row.counted && row.rootTurns.join() === `a#${turn}`))
  })

  test(`${name}: one that ends into the running turn does not change it`, async (t) => {
    const h = await ready(t)
    h.turn(h.a, byPerson(admin))
    h.message(h.a, kind.notice(h, h.a, kind.start(h, h.a)))
    assert.deepEqual(await acts(h, h.a), ['ok', 'a person wrote'])
    await memberWrites(h)
    h.message(h.a, kind.notice(h, h.a, kind.start(h, h.a)))
    assert.equal((await acts(h, h.a))[1], `person ${MEMBER}`)
    // One of an earlier turn that ends into a person's turn brings its people along.
    const id = kind.start(h, h.a)
    h.turn(h.a, byPerson(admin), kind.notice(h, h.a, id))
    assert.equal((await acts(h, h.a))[0], REFUSED)
  })

  test(`${name}: 20 steps back are found, 21 are not`, async (t) => {
    const h = await ready(t)
    await memberWrites(h)
    for (let step = 1; step <= 20; step++) through(h, h.a, kind)
    assert.deepEqual([await acts(h, h.a), notFound(h)], [[REFUSED, `person ${MEMBER}`, name], false])
    through(h, h.a, kind)
    assert.deepEqual([await acts(h, h.a), notFound(h)], [[REFUSED, `person ${ADMIN}`, name], true])
    // Steps of both sorts add up.
    await memberWrites(h)
    for (let step = 1; step <= 10; step++) through(h, h.a, kind)
    h.turn(h.c, queued(admin, { sessionId: 'a', turn: h.turns.get('a') }))
    for (let step = 1; step <= 9; step++) through(h, h.c, kind)
    await acts(h, h.c); assert.equal(notFound(h), false)
    through(h, h.c, kind); await acts(h, h.c); assert.equal(notFound(h), true)
  })
}

/** Not found: the admin, who owns the session, stands in as a member at most, with counts of the turn's own. */
async function lost(h, agent, kind, name) {
  assert.deepEqual([await acts(h, agent), notFound(h)], [[REFUSED, `person ${ADMIN}`, kind.name], true], name)
  h.policy({ ...POLICY, noPerson: { rules: [{ id: 'r', source: 'session-message', answer: 'deny' }] } })
  assert.deepEqual(await acts(h, agent), ['no-person-policy'], name); h.policy(POLICY)
  await h.call(agent, 'send', { sessionId: 'c', message: 'x' }); h.c.inbox.nextTurn.length = 0
  const row = [...h.table('receipts').entries()].map(([, value]) => value).find(value => value.sender === agent.id && value.target === 'c')
  assert.deepEqual([row.rootTurns, row.counted], [[`${agent.id}#${h.turns.get(agent.id)}`], true], name)
  await h.table('receipts').deleteMany([...h.table('receipts').entries()].filter(([, value]) => value.target === 'c').map(([key]) => key))
}

test('job: when the turn that started it is not found', async (t) => {
  const h = await ready(t)
  const job = (options, message = id => JOB.notice(h, h.a, id)) => { const id = JOB.start(h, h.a, options); h.turn(h.a, message(id)) }
  const notice = value => text(value, { kind: 'tool-jobs', form: 'notice', summary: 's' })
  const cases = {
    'no job/registered': () => job({ registered: false }),
    'no such tool call in the turn': () => job({ rootCallId: 'another' }),
    'the call was answered already': () => job({ answered: true }),
    'a record of another session': () => job({ owner: 'b' }),
    'the id of another session\'s job': () => { const id = JOB.start(h, h.b); h.turn(h.a, JOB.notice(h, h.a, id)) },
    'the id only in the label or the output': () => job({}, id => notice(`background job ended (bash: background job ${id}) finished. Output:\nbackground job ${id}`)),
    'a longer id that begins like it': () => job({}, id => notice(`background job ${id}0 (bash: x) finished`)),
    'text before it': () => job({}, id => notice(`the background job ${id} finished`)),
    'the id in the second block': () => job({}, id => createUserMessage({ content: [{ type: 'text', text: 'x' }, { type: 'text', text: `background job ${id} finished` }], source: { kind: 'tool-jobs', form: 'notice', summary: 's' } })),
    'no id, as with a very small limit': () => job({}, () => notice('background job ended; use job_list for id.')),
    'no content': () => job({}, () => createUserMessage({ content: [], source: { kind: 'tool-jobs', form: 'notice', summary: 's' } })),
    'registered between two turns': () => {
      h.a.session.append('turn/end', { turn: h.turns.get('a'), reason: { kind: 'completed' } })
      const id = JOB.start(h, h.a)
      h.turns.set('a', h.turns.get('a') + 1); const turn = h.turns.get('a')
      h.a.session.append('turn/start', { turn }); h.message(h.a, JOB.notice(h, h.a, id))
    },
    'reported a second time': () => { const id = JOB.start(h, h.a); h.turn(h.a, JOB.notice(h, h.a, id)); h.turn(h.a, JOB.notice(h, h.a, id)) },
  }
  for (const [name, run] of Object.entries(cases)) { await memberWrites(h); run(); await lost(h, h.a, JOB, name) }
})

test('job: two calls with the same id belong to different turns', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(admin)); call(h.a, 'call-0', 'bash'); result(h.a, 'call-0')
  await memberWrites(h)
  through(h, h.a, JOB, { callId: 'call-0' })
  assert.deepEqual([await acts(h, h.a), notFound(h)], [[REFUSED, `person ${MEMBER}`, 'job'], false])
  // And the other way round: a member's earlier call does not take rights from the admin's job.
  h.turn(h.a, byPerson(admin)); through(h, h.a, JOB, { callId: 'call-0' })
  assert.equal((await acts(h, h.a))[0], 'ok')
})

test('subagent: when the turn that started it is not found', async (t) => {
  const h = await ready(t)
  const child = (options, change = () => {}) => {
    const id = SUBAGENT.start(h, h.a, options)
    change(h.ctx.sessions.get(id))
    h.turn(h.a, SUBAGENT.notice(h, h.a, id))
  }
  const more = source => session => { SUBAGENT.queue(session, text('more', source)) }
  const cases = {
    'no subagent/catalog': () => child({ catalog: false }),
    'outside dsh': () => child({ mode: 'external' }),
    'no open call, as in a converted log': () => child({ open: false }),
    'an open call that starts no subagents': () => child({ tool: 'bash' }),
    'the child of another session': () => child({ parent: 'b' }),
    'a second task from its parent': () => child({}, more({ kind: 'agent-message', form: 'relay', senderSessionId: 'a' })),
    'a person wrote to it': () => child({}, more(byPerson(admin))),
    'a person\'s retry': () => child({}, session => { session.append('turn/start', { turn: 1 }); session.append('user/message', text('again', { kind: 'retry', rpcId: 'r', principal: admin }), { surfaceOp: 'append' }) }),
    'its log cannot be read': () => { child({}); const { inspectSession } = h.ctx.sessionQuery; h.ctx.sessionQuery.inspectSession = async (id, read) => { if (id.startsWith('child-')) throw Error('gone'); return inspectSession(id, read) } },
  }
  for (const [name, run] of Object.entries(cases)) { await memberWrites(h); run(); await lost(h, h.a, SUBAGENT, name) }
})

test('subagent: the notice of its own job is no new task, and a message after its end changes nothing', async (t) => {
  const h = await ready(t)
  await memberWrites(h)
  const id = SUBAGENT.start(h, h.a), session = h.ctx.sessions.get(id)
  const own = JOB.notice(h, h.a, 'bash-0')
  SUBAGENT.queue(session, own); session.append('turn/start', { turn: 1 }); session.append('user/message', own, { surfaceOp: 'append' })
  const notice = SUBAGENT.notice(h, h.a, id)
  await sleep(5)
  h.turn(h.a, notice)
  const expected = [[REFUSED, `person ${MEMBER}`, 'subagent'], false]
  assert.deepEqual([await acts(h, h.a), notFound(h)], expected)
  SUBAGENT.queue(session, text('more', byPerson(admin)))
  assert.deepEqual([await acts(h, h.a), notFound(h)], expected)
  // The same when the message is there before anybody looks.
  await memberWrites(h)
  const second = SUBAGENT.start(h, h.a), end = SUBAGENT.notice(h, h.a, second)
  await sleep(5)
  SUBAGENT.queue(h.ctx.sessions.get(second), text('more', byPerson(admin)))
  h.turn(h.a, end)
  assert.deepEqual([await acts(h, h.a), notFound(h)], expected)
})

test('a fork does not take over the jobs and subagents of its source', async (t) => {
  const h = await ready(t)
  await memberWrites(h)
  const ends = [JOB, SUBAGENT].map(kind => [kind, kind.start(h, h.a)])
  const events = h.a.session.snapshotEvents()
  for (const [kind, id] of ends) {
    const session = h.ctx.sessions.create(`fork-${kind.name}`, { seed: buildForkSeed(events, events.length - 1), inheritedEventCount: events.length, meta: { isSeeded: true, parentSession: 'a' } })
    const agent = { id: session.id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
    h.agents.set(session.id, agent); h.own.sessionIds.push(session.id); h.turns.set(session.id, h.turns.get('a') + 1)
    session.append('turn/start', { turn: h.turns.get(session.id) }); h.message(agent, kind.notice(h, agent, id))
    await lost(h, agent, kind, kind.name)
  }
})

test('on a single-owner Host the end of a job or a subagent acts for the owner, under the same policy', async (t) => {
  for (const kind of [JOB, SUBAGENT]) for (const denied of [false, true]) {
    const h = await ready(t, { tenancy: false, config: denied ? { noPerson: { rules: [{ id: 'r', source: 'session-message', answer: 'deny' }] } } : {} })
    h.turn(h.a, { kind: 'user' }); through(h, h.a, kind)
    assert.deepEqual(await acts(h, h.a), denied ? ['no-person-policy'] : ['ok', 'the owner', kind.name])
    h.turn(h.a, queued(admin)) // A principal has no meaning here.
    assert.deepEqual(await acts(h, h.a), ['no-identity'])
    await h.stop()
  }
})

/** A message that no ledger row explains: a subagent's own message to its parent, or one of another plugin. */
const bare = { kind: 'agent-message', form: 'relay', senderSessionId: 'nobody-we-know' }
const readOnly = h => async agent => { assert.deepEqual(await outcomes(h, agent, h.old), { list: 'ok', send: 'message-without-record', create: 'message-without-record', archive: 'message-without-record' }) }

test('a message without a row in the turn of an end notice: read only, whichever came first', async (t) => {
  const h = await ready(t), check = readOnly(h)
  for (const kind of [JOB, SUBAGENT]) for (const first of [true, false]) {
    h.turn(h.a, byPerson(admin))
    const notice = kind.notice(h, h.a, kind.start(h, h.a))
    h.turn(h.a, ...(first ? [bare, notice] : [notice, bare]))
    await check(h.a)
    h.turn(h.a, kind.notice(h, h.a, kind.start(h, h.a)))
    await check(h.a)
  }
  h.turn(h.a, byPerson(admin)); through(h, h.a, SUBAGENT)
  assert.deepEqual(await acts(h, h.a), ['ok', `person ${ADMIN}`, 'subagent'], 'the notice alone')
})

for (const kind of [JOB, SUBAGENT]) test(`${kind.name}: started in a turn with a message without a row, the turns after it are read only too`, async (t) => {
  const h = await ready(t), check = readOnly(h)
  h.turn(h.a, bare); await check(h.a)
  through(h, h.a, kind); await check(h.a)
  through(h, h.a, kind); await check(h.a)
  h.turn(h.a, byPerson(admin)); assert.deepEqual(await acts(h, h.a), ['ok', 'a person wrote'], 'until a person writes')
  // A person in the starting turn does not explain the message once they are gone.
  h.turn(h.a, bare, byPerson(admin)); assert.deepEqual((await outcomes(h, h.a, h.old)).create, 'ok')
  through(h, h.a, kind); await check(h.a)
})

test('a queued message whose cause is a turn with a message without a row is read only too', async (t) => {
  const h = await ready(t), check = readOnly(h)
  h.turn(h.a, bare)
  const cause = agent => ({ sessionId: agent.id, turn: h.turns.get(agent.id) })
  h.turn(h.c, queued(admin, cause(h.a))); await check(h.c)
  h.turn(h.c, queued(admin, cause(h.c))); await check(h.c)
  for (const kind of [JOB, SUBAGENT]) { through(h, h.c, kind); await check(h.c) }
  h.turn(h.a, bare, byPerson(admin)); h.turn(h.c, queued(admin, cause(h.a))); await check(h.c)
  h.turn(h.c, queued(admin, cause(h.c)), byPerson(admin)); assert.equal((await outcomes(h, h.c, h.old)).create, 'ok', 'a person also wrote')
})

test('a person who writes beside a message without a row: the owner still stands in, as a member at most', async (t) => {
  const h = await ready(t)
  for (const sources of [[bare, byPerson(admin)], [byPerson(admin), bare]]) {
    h.turn(h.a, ...sources)
    assert.deepEqual(await outcomes(h, h.a, h.old), { list: 'ok', send: 'ok', create: 'ok', archive: 'tenant-admin-required' })
  }
  // `b` is the member's session. Who writes in it now owns it from then on, so the member is not asked any more.
  h.policy({ ...POLICY, stoppedPeople: [MEMBER] })
  h.turn(h.b, bare); assert.equal((await outcomes(h, h.b, h.old)).create, 'person-stopped')
  h.turn(h.b, bare, byPerson(admin))
  assert.deepEqual(await outcomes(h, h.b, h.old), { list: 'ok', send: 'ok', create: 'ok', archive: 'tenant-admin-required' })
})

test('a message without a row on a single-owner Host: read only as well, and passed on', async (t) => {
  const h = await ready(t, { tenancy: false }), check = readOnly(h)
  h.turn(h.a, { kind: 'user' }); h.turn(h.a, bare); await check(h.a)
  for (const kind of [JOB, SUBAGENT]) { through(h, h.a, kind); await check(h.a) }
  h.turn(h.a, bare, { kind: 'user' })
  assert.deepEqual(await outcomes(h, h.a, h.old), { list: 'ok', send: 'ok', create: 'ok', archive: 'ok' }, 'the owner also wrote')
})

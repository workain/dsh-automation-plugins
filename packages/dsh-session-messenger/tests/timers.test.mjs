// Whoever set a timer or a goal must still be allowed to act when it fires (workain/harness-control#2878).
// Bob is the first admin and owns the sessions; Alice, the second one, is only behind the turns.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { ADMIN, admin, all, byPerson, createUserMessage, DAY, load, member, MEMBER, OTHER, outcomes, startHost, tenant } from './workain-host.mjs'
import { MAX_SETTERS, MAX_SETTING_TURNS, turnStateDefinition, turnStateSchema } from '../turn-state.js'

const { buildForkSeed } = await load('@deepseek-ai/dsh-session')
const { z } = await import((await import('node:url')).pathToFileURL((await import('node:module')).createRequire((await import('./dsh-install.mjs')).dshInstallAnchor()).resolve('zod')).href)
const alice = tenant(OTHER, 'tenant-admin')
const POLICY = { members: { [ADMIN]: 'admin', [OTHER]: 'admin' }, memberArchive: false, limits: { createsPerRootTurn: 1000, createsPerMinute: 1000 } }
/** What a turn may do in which the owner stands in, and one that may only list. */
const STANDS_IN = { ...all('ok'), archive: 'tenant-admin-required' }
const listOnly = code => ({ ...all(code), list: 'ok' })
const OLD = 'timer-from-older-build', NOT_FOUND = 'timer-people-not-found', HOST = 'timer-host-too-old', PLUGIN = 'timer-plugin-too-old', NOBODY = 'timer-set-by-no-person'
const KINDS = ['schedule', 'goal', 'extended-schedule']
/** What a refusal adds if a person wrote in a turn that somebody else is behind who may not act any more. */
const NEW_TURN = '. This turn also works for somebody who may not act any more. Once it has ended, a new message from a person starts a turn without them.'
const byAlice = [{ principal: alice }], byBob = [{ principal: admin }]
const here = (h, agent) => ({ sessionId: agent.id, turn: h.turns.get(agent.id) })
/** A message that a plugin queued in Bob's name, because Alice's turn asked for it. */
const because = (h, agent) => ({ ...byPerson(admin), via: 'agent', cause: here(h, agent) })

/** Alice wrote in `a`, Bob in `b`, nobody in `c`. `records` is what dsh says about itself, as from build 53 on. */
async function ready(t, { records = true, tenancy = true, ...options } = {}) {
  const h = await startHost(t, { tenancy, ...options })
  if (records !== null) h.ctx.provide('schedule', { recordsSetters: records })
  for (const id of ['a', 'b', 'c', 'old']) h[id] = h.session(id)
  if (!tenancy) return h
  h.request(ADMIN, 'admin'); if (!options.files) h.request(OTHER, 'admin')
  h.policy(POLICY)
  h.turn(h.a, byPerson(alice)); h.turn(h.b, byPerson(admin))
  return h
}
const can = (h, agent) => outcomes(h, agent, h.old)

for (const kind of KINDS) for (const [where, id] of [['Bob has written', 'b'], ['nobody ever wrote', 'c']]) {
  test(`${kind}: set in a turn that Alice caused, where ${where}: it ends with her`, async (t) => {
    const h = await ready(t), agent = h[id]
    h.turn(agent, because(h, h.a)); const setBy = [here(h, agent)]
    h.turn(agent, { kind, setBy }); assert.deepEqual(await can(h, agent), STANDS_IN, 'as before while she may act')
    h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, agent), all('person-stopped'))
    h.policy({ ...POLICY, members: { [ADMIN]: 'admin' } }); assert.deepEqual(await can(h, agent), all('person-not-a-member'))
    h.policy({ ...POLICY, members: { [ADMIN]: 'admin', [OTHER]: 'member' } }); assert.deepEqual(await can(h, agent), STANDS_IN, 'demoted')
    h.policy(POLICY); assert.deepEqual(await can(h, agent), STANDS_IN)
    // One that this turn sets, and a message that it sends.
    h.turn(agent, { kind, setBy: [here(h, agent)] }); h.turn(h.old, because(h, agent))
    h.policy({ ...POLICY, stoppedPeople: [OTHER] })
    assert.deepEqual(await can(h, agent), all('person-stopped'), 'a further one'); assert.deepEqual(await outcomes(h, h.old, h.b), all('person-stopped'))
  })
}

test('a timer that Alice\'s own turn set for another session ends with her, and with nobody else', async (t) => {
  const h = await ready(t)
  for (const agent of [h.b, h.c]) {
    // In `c` only a message in Bob's name came in, so he stands in.
    if (agent === h.c) h.turn(h.c, because(h, h.b))
    h.turn(agent, { kind: 'schedule', setBy: [here(h, h.a)] }); assert.deepEqual(await can(h, agent), STANDS_IN)
    h.policy({ ...POLICY, stoppedPeople: [MEMBER] }); assert.deepEqual(await can(h, agent), STANDS_IN)
    h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, agent), all('person-stopped'))
    h.turn(agent, byPerson(admin)); assert.deepEqual(await can(h, agent), all('ok'), 'Bob\'s own next message')
    h.policy(POLICY)
  }
})

test('a timer whose turn has the same number as the one that set it, in another session', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byPerson(alice)); const setter = here(h, h.a)
  h.turn(h.b, { kind: 'schedule', setBy: [setter] }); assert.equal(here(h, h.b).turn, setter.turn)
  assert.deepEqual(await can(h, h.b), STANDS_IN)
  h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
})

test('somebody who set a timer and was not seen for too long', async (t) => {
  let ahead = 0
  const system = Date.now, h = await ready(t, { now: () => system() + ahead })
  h.turn(h.b, { kind: 'schedule', setBy: byAlice }); assert.deepEqual(await can(h, h.b), STANDS_IN)
  h.policy({ ...POLICY, absentDays: 30 }); ahead = 31 * DAY
  assert.deepEqual(await can(h, h.b), all('person-absent'))
})

test('an admin when they set the timer, a member now: the role of today counts, and the recorded one never does', async (t) => {
  const h = await ready(t)
  const timer = roles => ({ kind: 'schedule', setBy: [{ principal: tenant(OTHER, ...roles) }] })
  // In Alice's own session, where she also stands in as the owner.
  for (const roles of [['tenant-admin'], ['tenant-member'], [], ['a-role-from-somewhere']]) {
    h.turn(h.a, timer(roles)); assert.deepEqual(await can(h, h.a), STANDS_IN, String(roles))
  }
  h.turn(h.a, timer(['tenant-admin']))
  h.policy({ ...POLICY, members: { [ADMIN]: 'admin', [OTHER]: 'member' } }); assert.deepEqual(await can(h, h.a), STANDS_IN)
  // A message in Bob's name from there brings a member's rights too.
  h.turn(h.b, because(h, h.a)); assert.deepEqual(await can(h, h.b), STANDS_IN)
  // The recorded admin role helps nobody whose role of today is unknown.
  h.policy({ ...POLICY, members: { [ADMIN]: 'admin' } }); assert.deepEqual(await can(h, h.a), all('person-not-a-member'))
})

test('without a member list and with a role that nobody knows, a recorded admin role gives nothing', async (t) => {
  const h = await ready(t)
  // Carol never came, so identity knows no role for her.
  h.policy({ ...POLICY, members: undefined })
  h.turn(h.b, { kind: 'schedule', setBy: [{ principal: tenant('55', 'tenant-admin') }] })
  assert.deepEqual(await can(h, h.b), all('no-identity'))
})

test('several people and several timers in one turn: each of them counts', async (t) => {
  const h = await ready(t)
  h.turn(h.b, { kind: 'schedule', setBy: [...byBob, ...byAlice] }); h.turn(h.c, because(h, h.b), { kind: 'schedule', setBy: byBob }, { kind: 'goal', setBy: byAlice })
  assert.deepEqual([await can(h, h.c)], [STANDS_IN])
  h.policy({ ...POLICY, stoppedPeople: [OTHER] })
  assert.deepEqual(await can(h, h.c), all('person-stopped'))
  h.turn(h.b, { kind: 'schedule', setBy: [...byBob, ...byAlice] }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
  h.turn(h.b, { kind: 'schedule', setBy: byBob }, { kind: 'schedule', setBy: byAlice }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
  h.turn(h.b, { kind: 'schedule', setBy: byBob }); assert.deepEqual(await can(h, h.b), STANDS_IN)
})

test('more waiting timers than this plugin remembers: the people behind the first one still count', async (t) => {
  const h = await ready(t)
  h.policy({ ...POLICY, stoppedPeople: [OTHER] })
  for (const [first, expected] of [[{ setBy: byAlice }, 'person-stopped'], [{ setBy: [], settersUnknown: 'record-lost' }, null]]) for (const count of [255, 256, 300]) {
    const waiting = [first, ...Array.from({ length: count }, () => ({ setBy: byBob }))]
      .map(facts => createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'schedule', ...facts } }))
    h.b.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: waiting })
    h.turn(h.b, ...waiting); assert.deepEqual(await can(h, h.b), expected ? all(expected) : listOnly(NOT_FOUND), `${count} later ones`)
  }
})

const UNKNOWN = {
  'dsh says that an older build created it': [{ setBy: [], settersUnknown: 'older-build' }, OLD],
  'an older build sent it': [{}, OLD],
  'the record is lost': [{ setBy: byBob, settersUnknown: 'record-lost' }, NOT_FOUND],
  'a word that this version does not know': [{ setBy: byBob, settersUnknown: 'later' }, NOT_FOUND],
  'the turn is not in the log': [{ setBy: [{ sessionId: 'b', turn: 77 }] }, NOT_FOUND],
  'the session is gone': [{ setBy: [{ sessionId: 'gone', turn: 1 }] }, NOT_FOUND],
  'an agent without an open turn': [{ setBy: [{ sessionId: 'b' }] }, NOT_FOUND],
  'somebody who is no member of an organization': [{ setBy: [{ principal: { kind: 'telegram-user', id: '5' } }] }, NOT_FOUND],
  'entries that say nothing': [{ setBy: [null, {}, 'x', { principal: null }] }, NOT_FOUND],
  'only code in the Host': [{ setBy: [] }, NOBODY],
}
for (const [what, [facts, expected]] of Object.entries(UNKNOWN)) test(`nobody can tell who set it (${what}): list only, and ${expected}`, async (t) => {
  const h = await ready(t)
  for (const kind of KINDS) {
    // A job comes from the plugin, so not dsh's version counts but the plugin's.
    const code = kind === 'extended-schedule' && !('setBy' in facts) ? PLUGIN : expected
    // Queued as it is, without what the test host fills in.
    const open = (...more) => { h.turn(h.b); h.message(h.b, { kind, ...facts }); for (const source of more) h.message(h.b, source) }
    open(); assert.deepEqual(await can(h, h.b), listOnly(code), kind)
    // One that this turn sets, and one with a complete record beside it.
    h.turn(h.b, { kind, setBy: [here(h, h.b)] }); assert.deepEqual(await can(h, h.b), listOnly(code), `${kind}, passed on`)
    open({ kind: 'schedule', setBy: byBob }); assert.deepEqual(await can(h, h.b), listOnly(code), `${kind}, with another one`)
    open(byPerson(admin)); assert.deepEqual(await can(h, h.b), STANDS_IN, `${kind}, with a person`)
  }
  assert.ok(h.logs.some(line => line.endsWith(`session b may only list sessions: ${expected}`)))
  // Elsewhere there is one owner, and nothing changes.
  const single = await ready(t, { tenancy: false })
  single.turn(single.b); single.message(single.b, { kind: 'schedule', ...facts }); assert.deepEqual(await can(single, single.b), all('ok'))
})

test('a dsh that records nobody, or that has no timer service: a reason of its own', async (t) => {
  for (const records of [false, null]) {
    const h = await ready(t, { records })
    h.turn(h.b); h.message(h.b, { kind: 'schedule' }); assert.deepEqual(await can(h, h.b), listOnly(HOST))
    // The jobs of dsh-extended-schedules can have a record there too, or a plugin that is too old.
    h.turn(h.b); h.message(h.b, { kind: 'extended-schedule' }); assert.deepEqual(await can(h, h.b), listOnly(PLUGIN))
    h.turn(h.b, { kind: 'extended-schedule', setBy: byBob }); assert.deepEqual(await can(h, h.b), STANDS_IN)
  }
})

test('after a restart the same people count', async (t) => {
  const first = await ready(t)
  first.turn(first.b, because(first, first.a)); const timer = { kind: 'schedule', setBy: [here(first, first.b)] }
  await first.stop()
  const h = await ready(t, { home: first.root })
  // This Host keeps no logs, so the turn is made again. The record travels in the message.
  h.turn(h.b, because(h, h.a)); h.turn(h.b, timer); assert.deepEqual(await can(h, h.b), STANDS_IN)
  h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
})

test('a fork where nobody wrote may only list, because it does not know who is behind its source', async (t) => {
  const h = await ready(t)
  const fork = (source) => {
    const events = source.session.snapshotEvents(), id = `fork-of-${source.id}`
    const session = h.ctx.sessions.create(id, { seed: buildForkSeed(events, events.length - 1), inheritedEventCount: events.length, meta: { isSeeded: true, parentSession: source.id } })
    const agent = { id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
    h.agents.set(id, agent); h.own.sessionIds.push(id); h.turns.set(id, h.turns.get(source.id))
    return agent
  }
  h.turn(h.c, because(h, h.a)); const { sessionId } = await h.call(h.c, 'create'), made = h.agents.get(sessionId)
  h.turn(made, because(h, h.a)); const copy = fork(made), timer = { kind: 'schedule', setBy: byBob }
  h.turn(copy, timer); assert.deepEqual(await can(h, copy), listOnly('message-without-record'))
  assert.ok(h.logs.some(line => line.endsWith(`session ${copy.id} may only list sessions: fork where nobody wrote`)))
  h.turn(copy, byPerson(admin)); h.turn(copy, timer); assert.deepEqual(await can(h, copy), STANDS_IN, 'Bob wrote in it')
  h.turn(made, timer); assert.deepEqual(await can(h, made), STANDS_IN, 'the source has its row')
  const other = fork(h.b); h.turn(other, timer); assert.deepEqual(await can(h, other), STANDS_IN, 'the last writer is copied')
})

test('an answer to an agent\'s question that no person gave: the people behind the question count', async (t) => {
  const h = await ready(t), reply = { kind: 'user-question-reply', callId: 'c', outcome: 'answered' }
  h.turn(h.b, because(h, h.a)); const askedIn = here(h, h.b)
  h.message(h.b, { ...reply, askedIn }); assert.deepEqual(await can(h, h.b), all('ok'), 'in the turn that asked it adds nobody')
  h.turn(h.b, { ...reply, askedIn }); assert.deepEqual(await can(h, h.b), STANDS_IN)
  h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
  h.turn(h.b, { kind: 'schedule', setBy: byBob }, { ...reply, askedIn }); assert.deepEqual(await can(h, h.b), all('person-stopped'), 'in another turn')
  h.turn(h.b, { ...reply, askedIn, principal: admin }); assert.deepEqual(await can(h, h.b), STANDS_IN, 'the owner of the session answers in it and decides anew')
  for (const unknown of [{}, { askedIn: null }, { askedIn: {} }, { askedIn: { sessionId: 'b', turn: 77 } }]) {
    h.turn(h.b, { ...reply, ...unknown }); assert.deepEqual(await can(h, h.b), listOnly('message-without-record'))
  }
  const single = await ready(t, { tenancy: false })
  single.turn(single.b, reply); assert.deepEqual(await can(single, single.b), all('ok'))
})

test('a person who answers an agent\'s question must be allowed to act now, and brings no rights', async (t) => {
  let ahead = 0
  const system = Date.now, h = await ready(t, { now: () => system() + ahead })
  h.turn(h.b, byPerson(admin)); const askedIn = here(h, h.b)
  const reply = principal => ({ kind: 'user-question-reply', callId: 'c', outcome: 'answered', askedIn, principal })
  const demoted = { ...POLICY, members: { [ADMIN]: 'member', [OTHER]: 'admin' } }
  for (const agent of [h.b, h.a]) {
    h.turn(agent, reply(alice)); assert.deepEqual(await can(h, agent), STANDS_IN, 'allowed, and an admin adds nothing')
    h.policy(demoted); assert.deepEqual(await can(h, agent), STANDS_IN); h.policy(POLICY)
  }
  h.turn(h.b, reply(alice)); const answered = here(h, h.b)
  h.policy({ ...POLICY, stoppedPeople: [OTHER] }); assert.deepEqual(await can(h, h.b), all('person-stopped'))
  h.turn(h.c, { ...byPerson(admin), via: 'agent', cause: answered }); assert.deepEqual(await can(h, h.c), all('person-stopped'), 'also in what this turn starts')
  h.turn(h.b, reply(admin)); assert.deepEqual(await can(h, h.b), STANDS_IN, 'another person answers')
  // Into the turn that asked, which Bob started himself.
  h.turn(h.b, byPerson(admin)); h.message(h.b, reply(alice)); assert.deepEqual(await can(h, h.b), all(`person-stopped${NEW_TURN}`))
  h.turn(h.b, reply(alice))
  h.policy({ ...POLICY, members: { [ADMIN]: 'admin' } }); assert.deepEqual(await can(h, h.b), all('person-not-a-member'))
  h.policy({ ...POLICY, members: { [ADMIN]: 'admin', [OTHER]: 'member' } }); assert.deepEqual(await can(h, h.b), STANDS_IN, 'the role of today, not the recorded one')
  h.policy(POLICY); h.turn(h.b, reply({ kind: 'telegram-user', id: '5' })); assert.deepEqual(await can(h, h.b), listOnly('message-without-record'), 'nobody of this organization')
  h.turn(h.b, reply(alice)); h.policy({ ...POLICY, absentDays: 30 }); ahead = 31 * DAY; assert.deepEqual(await can(h, h.b), all('person-absent'))
  const single = await ready(t, { tenancy: false })
  single.turn(single.b, reply({ kind: 'telegram-user', id: '5' })); assert.deepEqual(await can(single, single.b), all('ok'))
})

/** Every turn so far of these agents, as a timer names them that each of these turns changed. */
const turnsOf = (h, ...agents) => agents.flatMap(agent => Array.from({ length: h.turns.get(agent.id) ?? 0 }, (_, index) => ({ sessionId: agent.id, turn: index + 1 })))
const stop = (h, ...people) => h.policy({ ...POLICY, stoppedPeople: people })

for (const kind of KINDS) test(`${kind}: one that changes itself goes on after more than 20 deliveries, also when somebody writes in between`, async (t) => {
  const h = await ready(t)
  // Alice asked for the first one, and Bob owns the session.
  h.turn(h.c, because(h, h.a)); const setBy = [here(h, h.c)]
  for (let delivery = 1; delivery <= 30; delivery++) {
    h.turn(h.c, { kind, setBy: [...setBy] }); setBy.push(here(h, h.c))
    if (delivery % 9 === 0) h.turn(h.c, byPerson(admin))
    if (delivery === 19 || delivery === 21) assert.deepEqual(await can(h, h.c), STANDS_IN, `delivery ${delivery}`)
  }
  assert.deepEqual(await can(h, h.c), STANDS_IN)
  stop(h, OTHER); assert.deepEqual(await can(h, h.c), all('person-stopped'))
})

// The lists as dsh writes them from workain/deepseek-harness#92 on: the setters of the timer before, and the turn that it
// started. That turn is left out if only timers came in since an earlier one that the list names.
for (const between of [true, false]) test(`each delivery creates the next timer, ${between ? 'and somebody writes before each' : 'and nobody writes'}: 30 deliveries`, async (t) => {
  const h = await ready(t)
  h.turn(h.b, because(h, h.a)); let setBy = [here(h, h.b)]
  for (let delivery = 1; delivery <= 30; delivery++) {
    if (between) h.turn(h.b, byPerson(admin))
    h.turn(h.b, { kind: 'schedule', setBy })
    if (between || delivery === 1) setBy = [...setBy, here(h, h.b)]
    if (![1, 20, 21, 30].includes(delivery)) continue
    assert.deepEqual(await can(h, h.b), STANDS_IN, `delivery ${delivery}`)
    stop(h, OTHER); assert.deepEqual(await can(h, h.b), all('person-stopped'), `delivery ${delivery}`); h.policy(POLICY)
  }
  assert.equal(setBy.length, between ? 31 : 2)
})

test('two sessions that change each other\'s timers for more than 20 deliveries', async (t) => {
  const h = await ready(t)
  // Alice asked for the timer of `b`, Bob for the one of `c`. Each delivery changes the other one.
  h.turn(h.b, because(h, h.a)); const forB = [here(h, h.b)]
  h.turn(h.c, byPerson(admin)); const forC = [here(h, h.c)]
  for (let delivery = 1; delivery <= 30; delivery++) {
    h.turn(h.b, { kind: 'schedule', setBy: [...forB] }); forC.push(here(h, h.b))
    h.turn(h.c, { kind: 'schedule', setBy: [...forC] }); forB.push(here(h, h.c))
  }
  for (const agent of [h.b, h.c]) {
    h.policy(POLICY); assert.deepEqual(await can(h, agent), STANDS_IN)
    stop(h, OTHER); assert.deepEqual(await can(h, agent), all('person-stopped'))
  }
})

test('a list of 64 setters: somebody behind the last one is found, over one path or two', async (t) => {
  const h = await ready(t)
  // 63 turns of Bob, and one that Alice is behind: directly, or behind a turn that a timer of hers started.
  for (let turn = 0; turn < 70; turn++) h.turn(h.b, byPerson(admin))
  const bobs = turnsOf(h, h.b).slice(0, 63)
  h.turn(h.old, byPerson(admin)); h.turn(h.old, { kind: 'schedule', setBy: [here(h, h.a)] }); const far = here(h, h.old)
  h.turn(h.old, { kind: 'schedule', setBy: [far] }); const farther = here(h, h.old)
  for (const [name, setBy] of [['entry 21', [...bobs.slice(0, 20), here(h, h.a)]], ['entry 64', [...bobs, here(h, h.a)]], ['two turns further', [...bobs, farther]], ['two paths', [...bobs.slice(0, 62), farther, far]]]) {
    h.policy(POLICY); h.turn(h.b, { kind: 'schedule', setBy }); assert.deepEqual(await can(h, h.b), STANDS_IN, name)
    stop(h, MEMBER); assert.deepEqual(await can(h, h.b), STANDS_IN, name)
    stop(h, OTHER); assert.deepEqual(await can(h, h.b), all('person-stopped'), name)
    h.policy({ ...POLICY, members: { [ADMIN]: 'admin' } }); assert.deepEqual(await can(h, h.b), all('person-not-a-member'), name)
  }
})

test('a chain in which each timer sets the next one ends after 20 steps, and the shortest way counts', async (t) => {
  const h = await ready(t), first = here(h, h.b)
  const next = (...more) => h.turn(h.b, { kind: 'schedule', setBy: [here(h, h.b), ...more] })
  for (let step = 1; step <= 20; step++) next()
  assert.deepEqual(await can(h, h.b), STANDS_IN, '20 steps')
  next(); assert.deepEqual(await can(h, h.b), listOnly(NOT_FOUND), '21 steps')
  // One that also names an early turn has a short way to all the others.
  next({ ...first, turn: 12 }); assert.deepEqual(await can(h, h.b), STANDS_IN, 'a short way')
  // The same turn twice, 20 steps before the first one: named by the timer, and behind a message that came in as well.
  h.turn(h.old, byPerson(admin)); for (let step = 1; step <= 19; step++) h.turn(h.old, { kind: 'schedule', setBy: [here(h, h.old)] })
  const far = here(h, h.old); h.turn(h.a, { kind: 'schedule', setBy: [far] })
  h.turn(h.b, { kind: 'schedule', setBy: [far] }, because(h, h.a)); assert.equal((await outcomes(h, h.b, h.c)).send, 'ok', 'the shorter one of two')
  // The first check of a chain that is too long already: nothing of it has been read before.
  h.turn(h.c, byPerson(admin)); for (let step = 1; step <= 21; step++) h.turn(h.c, { kind: 'schedule', setBy: [here(h, h.c)] })
  assert.deepEqual(await can(h, h.c), listOnly(NOT_FOUND), '21 steps at once')
})

test('a message behind a setting turn still has 20 steps together with it', async (t) => {
  const h = await ready(t)
  // Turn n of `a` is n - 1 messages away from Alice's first one.
  for (let turn = 2; turn <= 21; turn++) h.turn(h.a, because(h, h.a))
  h.turn(h.b, { kind: 'schedule', setBy: [{ sessionId: 'a', turn: 20 }] }); assert.deepEqual(await can(h, h.b), STANDS_IN, '1 + 19 steps')
  h.turn(h.b, { kind: 'schedule', setBy: [{ sessionId: 'a', turn: 21 }] }); assert.deepEqual(await can(h, h.b), listOnly(NOT_FOUND), '1 + 20 steps')
})

test('timers that were set in a circle: everybody in it counts', async (t) => {
  const h = await ready(t)
  // Two running turns, each with a message from its person and a timer that the other one set.
  h.message(h.a, { kind: 'schedule', setBy: [here(h, h.b)] }); h.message(h.b, { kind: 'schedule', setBy: [here(h, h.a)] })
  h.turn(h.c, byPerson(admin)); h.turn(h.c, { kind: 'schedule', setBy: [here(h, h.b)] })
  assert.deepEqual(await can(h, h.c), STANDS_IN)
  stop(h, OTHER); assert.deepEqual(await can(h, h.c), all('person-stopped'), 'Alice, behind the turn that set it')
  h.policy(POLICY); h.turn(h.c, { kind: 'schedule', setBy: [here(h, h.b), { sessionId: 'c', turn: 3 }] }); assert.deepEqual(await can(h, h.c), STANDS_IN, 'one that names itself')
})

test('more setting turns than one check reads: list only, until a person writes', async (t) => {
  const h = await ready(t)
  // Lists of 64 that name others: 4 + 4 * 63 = 256 turns, and one more.
  for (let turn = 1; turn <= 253; turn++) h.turn(h.a, byPerson(alice))
  h.turn(h.b, byPerson(admin))
  const lists = Array.from({ length: 4 }, (_, index) => { h.turn(h.b, { kind: 'schedule', setBy: turnsOf(h, h.a).slice(index * 63, index * 63 + 63) }); return here(h, h.b) })
  h.turn(h.b, { kind: 'schedule', setBy: lists }); assert.deepEqual(await can(h, h.b), STANDS_IN, `${MAX_SETTING_TURNS} turns`)
  stop(h, OTHER); assert.deepEqual(await can(h, h.b), all('person-stopped')); h.policy(POLICY)
  // Another check may have read that one, so it is not missing.
  h.turn(h.c, byPerson(admin)); h.turn(h.c, { kind: 'schedule', setBy: [{ sessionId: 'a', turn: 253 }] }); assert.deepEqual(await can(h, h.c), STANDS_IN)
  h.turn(h.b, { kind: 'schedule', setBy: [...lists, { sessionId: 'a', turn: 253 }] }); assert.deepEqual(await can(h, h.b), listOnly(NOT_FOUND), 'one more')
  h.turn(h.b, { kind: 'schedule', setBy: [{ sessionId: 'a', turn: 253 }, { sessionId: 'a', turn: 1000 }] }); const unread = here(h, h.b)
  h.turn(h.b, { kind: 'schedule', setBy: [...lists, unread] }); assert.deepEqual(await can(h, h.b), listOnly(NOT_FOUND), 'ones that nobody has read')
  h.message(h.b, byPerson(admin)); assert.equal((await can(h, h.b)).send, 'ok', 'Bob wrote in this turn')
  h.turn(h.b, { kind: 'schedule', setBy: lists }); assert.deepEqual(await can(h, h.b), STANDS_IN, 'the next turn is checked anew')
})

test('at the bound: a turn that a `cause` names is still read', async (t) => {
  const h = await ready(t)
  for (let turn = 1; turn <= 252; turn++) h.turn(h.a, byPerson(alice))
  h.turn(h.b, byPerson(admin)); h.turn(h.c, byPerson(admin)); const cause = here(h, h.c)
  // 4 + 252 turns that set a timer, and in the last of the 4 lists a message with a `cause`.
  const lists = Array.from({ length: 4 }, (_, index) => { h.turn(h.b, { kind: 'schedule', setBy: turnsOf(h, h.a).slice(index * 63, index * 63 + 63) }, ...index === 3 ? [{ ...byPerson(admin), via: 'agent', cause }] : []); return here(h, h.b) })
  h.turn(h.b, { kind: 'schedule', setBy: lists }); assert.deepEqual(await can(h, h.b), STANDS_IN)
})

test('more than 64 people behind several setting turns: every tool is refused, listing too', async (t) => {
  const h = await ready(t), people = Array.from({ length: 64 }, (_, index) => ({ principal: tenant(String(100 + index), 'tenant-member') }))
  h.turn(h.b, byPerson(admin)); const lists = [people.slice(0, 40), people.slice(40)].map((setBy) => { h.turn(h.b, { kind: 'schedule', setBy }); return here(h, h.b) })
  // Bob owns the session, so he is one of them.
  h.turn(h.b, { kind: 'schedule', setBy: lists }); assert.deepEqual(await can(h, h.b), all('active-turn-unavailable-or-over-limit'), '65')
  h.turn(h.b, { kind: 'schedule', setBy: people.slice(1, 41) }); const fewer = here(h, h.b)
  h.turn(h.b, { kind: 'schedule', setBy: [fewer, lists[1]] }); assert.deepEqual(await can(h, h.b), all('no-identity'), '64 or fewer: the first of them is checked, and identity does not know them')
})

test('a setting turn behind a `cause` is one step further away', async (t) => {
  const h = await ready(t)
  h.turn(h.c, byPerson(admin)); for (let step = 1; step <= 19; step++) h.turn(h.c, { kind: 'schedule', setBy: [here(h, h.c)] })
  const at = (turn) => { h.turn(h.a, { kind: 'schedule', setBy: [{ sessionId: 'c', turn }] }); h.turn(h.b, because(h, h.a)); return can(h, h.b) }
  assert.equal((await at(19)).send, 'ok', '1 + 1 + 18 steps'); assert.deepEqual(await at(20), listOnly(NOT_FOUND), '1 + 1 + 19 steps')
})

test('a single-owner Host: no limit stops a timer, and nothing that cannot be found', async (t) => {
  const h = await ready(t, { tenancy: false }), local = { kind: 'user', rpcId: 'request-1' }
  const query = h.ctx.get('sessionQuery'), read = query.inspectSession
  let reads = 0
  query.inspectSession = (...args) => { reads++; return read.apply(query, args) }
  for (let turn = 1; turn <= 260; turn++) h.turn(h.a, local)
  const lists = Array.from({ length: 5 }, (_, index) => { h.turn(h.b, { kind: 'schedule', setBy: turnsOf(h, h.a).slice(index * 52, index * 52 + 52) }); return here(h, h.b) })
  h.turn(h.b, { kind: 'schedule', setBy: lists }); assert.deepEqual(await can(h, h.b), all('ok'), `more than ${MAX_SETTING_TURNS} turns`)
  assert.equal(reads, 0, 'nobody behind a timer is checked, so none of these turns is read')
  // A message whose `cause` such a turn is.
  h.turn(h.c, { ...local, via: 'agent', cause: here(h, h.b) }); assert.deepEqual(await can(h, h.c), all('ok'), 'behind a `cause`')
  for (let step = 1; step <= 25; step++) h.turn(h.c, { kind: 'schedule', setBy: [here(h, h.c)] })
  assert.deepEqual(await can(h, h.c), all('ok'), 'a long chain')
  for (const kind of KINDS) for (const more of [{ setBy: [{ sessionId: 'gone', turn: 1 }] }, { setBy: [], settersUnknown: 'record-lost' }, { setBy: [], settersUnknown: 'older-build' }, { setBy: null }, { setBy: [] }]) {
    h.turn(h.c, { kind, ...more }); assert.deepEqual(await can(h, h.c), all('ok'), `${kind} ${JSON.stringify(more)}`)
  }
  h.turn(h.c, { kind: 'user-question-reply', callId: 'c', outcome: 'answered', askedIn: { sessionId: 'gone', turn: 1 } }); assert.deepEqual(await can(h, h.c), all('ok'), 'a late answer')
})

test('one check reads each turn once and stops at the bound, and what it has read stays for it', async (t) => {
  const h = await ready(t), query = h.ctx.get('sessionQuery'), read = query.inspectSession
  let reads = 0
  // Count turn lookups separately from the page's projection reads.
  const projections = h.ctx.sessionProjections, snapshot = projections.snapshot
  query.inspectSession = (...args) => { reads++; return read.apply(query, args) }
  projections.snapshot = (...args) => {
    if (args[1]?.includes('agentPreset')) reads--
    return snapshot.apply(projections, args)
  }
  const list = async (agent, setBy) => { h.turn(agent, { kind: 'schedule', setBy }); reads = 0; return (await h.call(agent, 'list', {})).refused ?? 'ok' }
  for (let turn = 1; turn <= 1000; turn++) h.turn(h.a, byPerson(alice))
  h.turn(h.b, byPerson(admin)); h.turn(h.c, byPerson(admin)); h.turn(h.old, byPerson(admin))
  const turns = turnsOf(h, h.a)
  /** Turns of `agent` that name these turns between them. */
  const lists = (agent, refs) => Array.from({ length: Math.ceil(refs.length / 60) }, (_, index) => { h.turn(agent, { kind: 'schedule', setBy: refs.slice(index * 60, index * 60 + 60) }); return here(h, agent) })
  assert.equal(await list(h.b, turns.slice(0, 50)), 'ok'); assert.equal(reads, 50)
  assert.equal(await list(h.b, [...turns.slice(0, 50), turns[0]]), 'ok'); assert.equal(reads, 0, 'kept')
  // Turns that are gone are looked for again by every check, but once each.
  const gone = Array.from({ length: 30 }, (_, index) => ({ sessionId: 'gone', turn: index + 1 }))
  const twice = [gone, gone].map((setBy) => { h.turn(h.c, { kind: 'schedule', setBy }); return here(h, h.c) })
  await list(h.c, twice); assert.equal(reads, 32)
  const far = lists(h.c, turns.slice(50, 550)); await list(h.c, far); assert.equal(reads, MAX_SETTING_TURNS)
  // Fill what the plugin keeps for all sessions, 1000 turns. Meanwhile `b` goes on needing its 50 old ones and a new one.
  for (let from = 300; from < 900; from += 200) await list(h.old, lists(h.old, turns.slice(from, from + 200)))
  for (const ref of turns.slice(900, 980)) assert.equal(await list(h.b, [...turns.slice(0, 50), ref]), 'ok', 'a new one does not push out the old ones of the same check')
})

// Alice owns `a`, and only stands in there when a timer fires. Then somebody else writes into that turn while it runs.
const byBobsTimer = { kind: 'schedule', setBy: byBob }
/** Between two steps of the open turn: what is read from here on has joined it. */
const step = (h, agent) => { agent.session.append('step/end', { turn: h.turns.get(agent.id), step: 1 }) }
const joins = (h, agent, principal) => { step(h, agent); h.message(agent, byPerson(principal)) }

for (const gone of ['stopped', 'removed', 'absent']) test(`somebody writes into a turn that set a timer: the owner who stood in before is ${gone}`, async (t) => {
  // Alice was here 20 days ago, Bob today.
  const old = Date.now() - 20 * DAY, h = await ready(t, gone === 'absent' ? { files: { 'last-seen.json': { v: 1, ws: '3', since: old, seen: { [OTHER]: old } } } } : {})
  const PRESENT = { ...POLICY, absentDays: 30 }
  const [change, reason] = { stopped: [{ stoppedPeople: [OTHER] }, 'person-stopped'], removed: [{ members: { [ADMIN]: 'admin' } }, 'person-not-a-member'], absent: [{ absentDays: 10 }, 'person-absent'] }[gone]
  h.turn(h.a, byBobsTimer); const alone = here(h, h.a)
  h.turn(h.a, byPerson(alice)); h.turn(h.a, byBobsTimer); joins(h, h.a, admin); const joined = here(h, h.a)
  for (const [name, ref] of [['nobody joined', alone], ['Bob joined', joined]]) for (const kind of KINDS) for (const agent of [h.a, h.b]) {
    const where = `${kind}, ${name}, fires in ${agent.id}`
    h.policy(PRESENT); h.turn(agent, { kind, setBy: [ref] }); assert.deepEqual(await can(h, agent), STANDS_IN, where)
    h.policy({ ...PRESENT, ...change }); assert.deepEqual(await can(h, agent), all(reason), where)
  }
})

test('two people join one after the other: each of them and the one who stood in before count', async (t) => {
  const h = await ready(t), members = { ...POLICY.members, [MEMBER]: 'member' }
  h.request(MEMBER, 'member'); h.policy({ ...POLICY, members })
  h.turn(h.a, byBobsTimer); joins(h, h.a, admin); joins(h, h.a, member); joins(h, h.a, admin)
  h.turn(h.b, { kind: 'schedule', setBy: [here(h, h.a)] }); assert.deepEqual(await can(h, h.b), STANDS_IN)
  for (const who of [OTHER, ADMIN, MEMBER]) { h.policy({ ...POLICY, members, stoppedPeople: [who] }); assert.deepEqual(await can(h, h.b), all('person-stopped'), who) }
  h.policy({ ...POLICY, members, stoppedPeople: ['77'] }); assert.deepEqual(await can(h, h.b), STANDS_IN)
})

test('somebody writes into a turn whose earlier owner may not act any more: refused, and told that a new message helps', async (t) => {
  const h = await ready(t)
  h.turn(h.a, byBobsTimer); stop(h, OTHER); assert.deepEqual(await can(h, h.a), all('person-stopped'), 'nobody has written, so nobody needs the sentence')
  joins(h, h.a, admin); assert.deepEqual(await can(h, h.a), all(`person-stopped${NEW_TURN}`))
  assert.ok(h.logs.some(line => line.endsWith(`send by session a for person ${OTHER} refused: person-stopped`)), 'the log keeps the code alone')
  h.policy({ ...POLICY, members: { [ADMIN]: 'admin' } }); assert.deepEqual(await can(h, h.a), all(`person-not-a-member${NEW_TURN}`))
  stop(h, OTHER); h.turn(h.a, byPerson(admin)); assert.deepEqual(await can(h, h.a), all('ok'), 'the next message')
  // One that arrives together with a waiting timer has joined nothing: no step ran before it.
  h.turn(h.a, byPerson(alice)); h.turn(h.a, byBobsTimer, byPerson(admin)); assert.deepEqual(await can(h, h.a), STANDS_IN)
  joins(h, h.a, admin); assert.deepEqual(await can(h, h.a), STANDS_IN)
  // Whoever is stopped and wrote in the turn is told nothing else than before.
  h.turn(h.b, { kind: 'schedule', setBy: byAlice }); joins(h, h.b, alice); assert.deepEqual(await can(h, h.b), all('person-stopped'))
  h.turn(h.b, byPerson(alice)); assert.deepEqual(await can(h, h.b), all('person-stopped'))
})

test('the log names the person of a refusal that carries the sentence', async (t) => {
  const h = await ready(t)
  // The first refusal of this session, because the log leaves out a line that it had a moment ago.
  h.turn(h.a, byBobsTimer); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await can(h, h.a), all(`person-stopped${NEW_TURN}`))
  assert.ok(h.logs.some(line => line.endsWith(`send by session a for person ${OTHER} refused: person-stopped`)))
})

test('without the identity plugin a refusal does not say that a new message helps', async (t) => {
  const h = await startHost(t, { tenancy: false, entries: ['@deepseek-ai/dsh-workain-identity', '@deepseek-ai/dsh-experimental-tenancy'] }), identity = h.mount.identity()
  await identity; await h.mount.tenancy(); await h.mount.orgScope()
  h.ctx.provide('schedule', { recordsSetters: true }); h.a = h.session('a'); h.old = h.session('old')
  h.request(ADMIN, 'admin'); h.request(OTHER, 'admin'); stop(h, OTHER)
  h.turn(h.a, byPerson(alice)); h.turn(h.a, byBobsTimer); joins(h, h.a, admin)
  assert.deepEqual(await can(h, h.a), all(`person-stopped${NEW_TURN}`))
  await identity.dispose(); assert.deepEqual(await can(h, h.a), all('no-identity'))
  await h.mount.identity(); h.request(ADMIN, 'admin'); assert.deepEqual(await can(h, h.a), all(`person-stopped${NEW_TURN}`), 'and it is back')
})

test('the earlier owner counts only where they stood in', async (t) => {
  const h = await ready(t), late = (agent) => { const setBy = [here(h, agent)]; h.turn(h.b, byPerson(admin)); h.turn(h.b, { kind: 'schedule', setBy }); return can(h, h.b) }
  const again = () => { h.policy(POLICY); h.turn(h.a, byPerson(alice)) }
  const { messageId } = await (async () => { again(); return h.call(h.b, 'send', { sessionId: 'a', message: 'x' }) })()
  assert.ok(messageId)
  // A message of Bob's session acts for Bob, and one in his name too. Alice is behind neither.
  h.turn(h.a, h.a.inbox.nextTurn.at(-1)); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await late(h.a), STANDS_IN, 'a message with a row')
  again(); h.turn(h.a, because(h, h.b)); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await late(h.a), STANDS_IN, 'a message in Bob\'s name')
  // She stands in where an answer or nothing but context started the turn.
  again(); h.turn(h.a, { kind: 'user-question-reply', callId: 'c', outcome: 'answered', principal: admin }); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await late(h.a), all('person-stopped'), 'an answer')
  again(); h.turn(h.a, { kind: 'plan-mode' }); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await late(h.a), all('person-stopped'), 'context')
  // Not only a person can join: a message of Bob's session, one in his name, and a timer.
  for (const [name, join] of [['a message with a row', async () => { await h.call(h.b, 'send', { sessionId: 'a', message: 'x' }); return h.a.inbox.nextTurn.at(-1) }], ['one in his name', () => because(h, h.b)]]) {
    again(); h.turn(h.b, byPerson(admin)); const message = await join()
    h.turn(h.a, { kind: 'user-question-reply', callId: 'c', outcome: 'answered', principal: admin }); step(h, h.a); h.message(h.a, message)
    assert.deepEqual(await late(h.a), STANDS_IN, name); stop(h, OTHER); assert.deepEqual(await can(h, h.b), all('person-stopped'), name)
  }
  // Her own message makes her an author, as before.
  again(); joins(h, h.a, admin); stop(h, OTHER); assert.deepEqual(await late(h.a), all('person-stopped'), 'her own message')
})

test('nobody ever wrote: whoever stood in for that reason counts too, and if nobody can be named the later turn may only list', async (t) => {
  const h = await ready(t), made = async () => h.agents.get((await h.call(h.c, 'create')).sessionId)
  const later = async (agent) => { const setBy = [here(h, agent)]; h.turn(agent, { kind: 'schedule', setBy }); return can(h, agent) }
  // Created in a turn that Alice asked for.
  h.turn(h.c, because(h, h.a)); const child = await made()
  h.turn(child, byBobsTimer); joins(h, child, admin); assert.deepEqual(await later(child), STANDS_IN)
  stop(h, OTHER); assert.deepEqual(await can(h, child), all('person-stopped'), 'the people of the call that created the session'); h.policy(POLICY)
  // Only a message in Alice's name had come in, then one in Bob's name joins.
  const d = h.session('d'); h.turn(d, { ...byPerson(alice), via: 'agent', cause: here(h, h.b) }); h.turn(d, byBobsTimer); step(h, d); h.message(d, because(h, h.b))
  assert.deepEqual(await later(d), STANDS_IN); stop(h, OTHER); assert.deepEqual(await can(h, d), all('person-stopped'), 'a message in somebody\'s name'); h.policy(POLICY)
  const e = h.session('e'); h.turn(e, byBobsTimer); assert.deepEqual(await can(h, e), all('no-identity')); joins(h, e, admin); assert.equal((await can(h, e)).send, 'ok')
  assert.deepEqual(await later(e), listOnly('message-without-record')); assert.ok(h.logs.some(line => line.endsWith('session e may only list sessions: earlier owner of a turn unknown')))
})

test('a single-owner Host: somebody who joins a turn changes nothing', async (t) => {
  const h = await ready(t, { tenancy: false }), local = { kind: 'user', rpcId: 'request-1' }
  h.turn(h.a, local); h.turn(h.a, byBobsTimer); step(h, h.a); h.message(h.a, local); assert.deepEqual(await can(h, h.a), all('ok'))
  h.turn(h.a, { kind: 'schedule', setBy: [here(h, h.a)] }); assert.deepEqual(await can(h, h.a), all('ok'))
  // Somebody unknown wrote last, then the owner joins.
  h.turn(h.a, byPerson({ kind: 'telegram-user', id: '5' })); h.turn(h.a, byBobsTimer); step(h, h.a); h.message(h.a, local)
  h.turn(h.b, { ...local, via: 'agent', cause: here(h, h.a) }); assert.deepEqual(await can(h, h.b), all('ok'))
})

const SETTERS = new URL('../../dsh-extended-schedules/setters.js', import.meta.url)
test('contract: the record that dsh-extended-schedules keeps of its jobs', { skip: existsSync(SETTERS) ? false : 'setters.js comes with dsh-automation-plugins#16' }, async (t) => {
  const { openSetters, RECORDED_PREFIX } = await import(SETTERS), { principalOf } = await load('@deepseek-ai/dsh-typert-protocol')
  const h = await ready(t)
  const running = { currentInitiator: () => undefined, turnBoundaryOf: session => ({ openTurnStartSeq: 1, lastTurn: h.turns.get(session.id) }) }
  const setters = await openSetters({ storageDomain: h.ctx.get('storageDomain'), logger: h.ctx.logger, agents: running }, { z, principalOf })
  t.after(() => setters.close())
  const job = { id: `${RECORDED_PREFIX}-1`, revision: 1 }, stop = who => { h.policy({ ...POLICY, stoppedPeople: who }) }
  const fires = async (of, runBy) => { h.turn(h.b); h.message(h.b, { ...setters.attribution(of, runBy), kind: 'extended-schedule', scheduleId: of.id }); return can(h, h.b) }
  // Set in a turn that Alice caused, then edited by a member in a browser.
  h.turn(h.b, because(h, h.a)); await setters.create(job, setters.acting({ agent: h.b }))
  assert.deepEqual(await fires(job), STANDS_IN); stop([OTHER]); assert.deepEqual(await fires(job), all('person-stopped'))
  h.policy({ ...POLICY, members: { ...POLICY.members, [MEMBER]: 'member' } }); h.request(MEMBER, 'member')
  const edited = { ...job, revision: 2 }, caller = setters.acting({ invocation: { peer: { principal: member } } })
  await (await setters.edit(job, caller, false))(2); assert.deepEqual(await fires(edited), STANDS_IN)
  h.policy({ ...POLICY, members: { ...POLICY.members, [MEMBER]: 'member' }, stoppedPeople: [MEMBER] }); assert.deepEqual(await fires(edited), all('person-stopped'))
  h.policy(POLICY)
  assert.deepEqual(await fires({ ...job, revision: 3 }), listOnly(NOT_FOUND), 'edited by the version before')
  assert.deepEqual(await fires({ id: 'extended-job-1', revision: 1 }), listOnly(OLD), 'created by the version before')
  // Somebody who only runs it by hand counts for that run.
  const own = { id: `${RECORDED_PREFIX}-2`, revision: 1 }
  await setters.create(own, { turn: [], caller: byBob[0] }); stop([OTHER])
  assert.deepEqual(await fires(own, { turn: [], caller: byAlice[0] }), all('person-stopped')); assert.deepEqual(await fires(own), STANDS_IN)
})

/** What the messenger adds to the messages of a turn's first step. */
async function notices(h, agent, sources, { target = 'next-turn', decision } = {}) {
  const messages = sources.map(source => createUserMessage({ content: [{ type: 'text', text: 'SECRET of the timer' }], source: { title: 'SECRET', ...source } }))
  agent.session.append('agent/inbox/spliced', { target, start: 0, inserted: messages })
  const result = await h.ctx.waterfall('agent/pre-step', { agent, messages }, async () => decision ?? { kind: 'enter', messages })
  return (result.messages ?? []).slice(messages.length)
}
test('the notice: only for a timer that nobody can be named for, in fixed words, and only where it helps', async (t) => {
  const h = await ready(t), old = { setBy: [], settersUnknown: 'older-build' }, lost = { setBy: byBob, settersUnknown: 'record-lost' }
  const words = async (...args) => (await notices(h, h.b, ...args)).map(({ content }) => content[0].text)
  const END = noun => `In this turn you may only list sessions. To restore this, a person has to ask for the ${noun} to be created again.`
  const OF = noun => `A ${noun} in this turn is from before this Host recorded who sets ${noun}s. ${END(noun)}`
  h.turn(h.b)
  assert.deepEqual(await words([{ kind: 'schedule', ...old }]), [OF('timer')])
  assert.deepEqual(await words([{ kind: 'schedule' }]), [OF('timer')], 'sent by an older build')
  assert.deepEqual(await words([{ kind: 'goal', ...old }]), [OF('goal')])
  assert.deepEqual(await words([{ kind: 'extended-schedule', ...old }]), [OF('scheduled job')])
  assert.deepEqual(await words([{ kind: 'extended-schedule' }]), ['The installed version of the dsh-extended-schedules plugin does not record who sets scheduled jobs. '
    + 'In this turn you may only list sessions. To restore this, the plugin has to be updated first. After that, a person has to ask for the scheduled job to be created again.'])
  assert.deepEqual(await words([{ kind: 'schedule', ...lost }]), [`It is not known who set a timer in this turn. ${END('timer')}`])
  assert.deepEqual(await words([{ kind: 'schedule', ...old }, { kind: 'schedule', ...old }]), [OF('timer')], 'once')
  const [notice] = await notices(h, h.b, [{ kind: 'schedule', ...old }])
  assert.doesNotMatch(JSON.stringify(notice), /SECRET/)
  assert.deepEqual(notice.source, { kind: 'session-messenger-notice', form: 'notice', summary: 'This turn may only list sessions' })
  // It is context for the messenger itself.
  h.turn(h.b, { kind: 'schedule', setBy: byBob }, notice.source); assert.deepEqual(await can(h, h.b), STANDS_IN)

  for (const [what, ...args] of [['a complete record', [{ kind: 'schedule', setBy: byBob }]], ['only code in the Host', [{ kind: 'schedule', setBy: [] }]], ['a person', [byPerson(admin)]],
    ['a person beside it', [{ kind: 'schedule', ...old }, byPerson(admin)]], ['dsh\'s note about a change', [{ kind: 'schedule' }], { target: 'next-step' }],
    ['a refused step', [{ kind: 'schedule', ...old }], { decision: { kind: 'reject', reason: 'x' } }]]) assert.deepEqual(await words(...args), [], what)
  // The tools work in a turn that a person started, so nothing may say otherwise when an old timer comes in later.
  h.turn(h.b, byPerson(admin)); assert.deepEqual(await words([{ kind: 'goal', ...old }]), [], 'a person earlier in this turn')
  h.message(h.b, { kind: 'goal', ...old }); assert.deepEqual(await can(h, h.b), STANDS_IN)
  h.turn(h.b, { kind: 'schedule', setBy: byBob }); assert.deepEqual(await words([{ kind: 'goal', ...old }]), [OF('goal')], 'a person in an earlier turn')
  const before = await ready(t, { records: false }); before.turn(before.b); assert.deepEqual(await notices(before, before.b, [{ kind: 'schedule' }]), [], 'creating it again would not help')
  assert.equal((await notices(before, before.b, [{ kind: 'extended-schedule' }])).length, 1, 'updating the plugin helps on any dsh')
  const single = await ready(t, { tenancy: false }); single.turn(single.b); assert.deepEqual(await notices(single, single.b, [{ kind: 'schedule', ...old }]), [], 'nothing is taken away')
  await h.stop()
})

test('what a turn remembers of those who set its timers has a bound, and holds no role', () => {
  const schema = turnStateSchema(z), { init, apply } = turnStateDefinition
  const people = (from, count) => Array.from({ length: count }, (_, index) => ({ principal: tenant(String(from + index), 'tenant-admin') }))
  const read = (...lists) => lists.reduce((state, setBy) => apply(state, { type: 'user/message', data: { id: 'm', source: { kind: 'goal', setBy } }, surfaceOp: 'append' }), apply(init({ id: 'b' }), { type: 'turn/start', data: { turn: 1 } })).authors
  const said = authors => authors.map(({ setBy, unknown }) => [setBy.length, unknown])
  assert.deepEqual(said(read(people(1, MAX_SETTERS))), [[MAX_SETTERS, null]])
  assert.deepEqual(said(read(people(1, MAX_SETTERS + 1))), [[MAX_SETTERS, 'record-lost']])
  assert.deepEqual(said(read(people(1, MAX_SETTERS), people(100, 1), people(200, 1))), [[MAX_SETTERS, null], [0, 'record-lost']])
  assert.deepEqual(said(read(people(1, 33), people(1, 33))), [[33, null]], 'two runs of one job')
  assert.doesNotMatch(JSON.stringify(read(people(1, 2))), /role|admin|not-for-logs/)
  const state = apply(apply(init({ id: 'b' }), { type: 'turn/start', data: { turn: 1 } }), { type: 'user/message', data: { id: 'm', source: { kind: 'goal', setBy: [...people(1, 1), { sessionId: 'b', turn: 0 }] } }, surfaceOp: 'append' })
  assert.deepEqual(schema.parse(state), state)
})

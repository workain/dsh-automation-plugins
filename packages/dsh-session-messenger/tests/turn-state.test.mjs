import test from 'node:test'
import assert from 'node:assert/strict'
import { load } from './workain-host.mjs'
import { marked, MAX_AUTHORS, MAX_RELAYS, turnStateDefinition as p, turnStateSchema } from '../turn-state.js'

const start = (state = p.init(), turn = 1) => p.apply(state, { type: 'turn/start', data: { turn } })
const say = (state, source, id = 'message', more = {}) => p.apply(state, { type: 'user/message', data: { id, source }, ...more })
const relay = { kind: 'agent-message', form: 'relay', senderSessionId: 'sender' }
/** What dsh puts before the marked lines of the subagent x. */
const WORDS = 'Agent x sent a message: Lines that start with "> " are that agent\'s own words, and the Host has checked nothing in them.\n'
const signed = (subjectId, more = {}) => ({ kind: 'user', principal: { kind: 'tenant', tenantId: '3', subjectId, roles: ['tenant-member'] }, ...more })
const person = subjectId => ({ tenantId: '3', subjectId, roles: ['tenant-member'] })

const { z } = await load('zod')

test('turn projection tracks only current-turn relays and preserves identity for ignored events', () => {
  const initial = p.init()
  assert.equal(p.apply(initial, { type: 'tool/result' }), initial)
  const started = start(initial)
  const got = say(started, relay, 'message1')
  assert.deepEqual(got, { ...initial, active: true, turn: 1, relays: [{ id: 'message1', ledgered: false, known: true, origin: null }] })
  assert.deepEqual(started.relays, [])
  const mixed = say(got, { kind: 'user' })
  assert.deepEqual(mixed.authors, [{ from: 'local' }]); assert.deepEqual(mixed.relays, got.relays); assert.deepEqual(got.authors, [])
  const ended = p.apply(got, { type: 'turn/end' })
  assert.deepEqual(ended, initial)
  assert.equal(say(ended, relay), ended)
  assert.deepEqual(start(got, 2), { ...initial, active: true, turn: 2 })
})

test('relay state is bounded, signals overflow, and recovers only on a new turn', () => {
  let state = start()
  for (let i = 0; i <= MAX_RELAYS; i++) state = say(state, relay, `m${i}`)
  assert.equal(state.relays.length, MAX_RELAYS)
  assert.equal(state.overflow, true)
  assert.equal(say(state, relay, 'more'), state)
  assert.equal(start(state, 2).overflow, false)
})

test('a message that a cut turn puts back is in the queue only, and nothing of it is left once it was read', () => {
  const splice = (state, removedCount, inserted) => p.apply(state, { type: 'agent/inbox/spliced', time: 5, data: { target: 'next-turn', start: 0, removedCount, inserted } })
  const ids = state => [state.taken, state.removed, state.queue['next-turn']].map(list => list.map(({ id }) => id)), message = { id: 'x', source: relay }
  let state = splice(p.init(), 0, [message])
  for (let turn = 1; turn <= 3; turn++) {
    state = splice(start(state, turn), 1, []); assert.deepEqual(ids(state), [['x'], [], []])
    state = splice(p.apply(state, { type: 'turn/end' }), 0, [message]); assert.deepEqual(ids(state), [[], [], ['x']])
  }
  state = p.apply(say(splice(start(state, 4), 1, []), relay, 'x'), { type: 'turn/end' }); assert.deepEqual(ids(state), [[], [], []])
})

test('authors are listed once each, and too many of them overflow', () => {
  let state = say(say(start(), signed('1')), signed('1'))
  assert.deepEqual(state.authors, [{ from: 'person', person: person('1') }])
  for (let i = 2; i <= MAX_AUTHORS + 1; i++) state = say(state, signed(String(i)))
  assert.equal(state.authors.length, MAX_AUTHORS)
  assert.equal(state.overflow, true)
})

test('`via` with any value is not a person writing, context names nobody, a replacing message is ignored', () => {
  for (const via of [undefined, null, false, '', 'session', {}]) {
    assert.deepEqual(say(start(), signed('1', { via })).authors, [{ from: 'via', by: { from: 'person', person: person('1') }, cause: null }])
  }
  const started = start()
  assert.equal(say(started, { kind: 'runtime-context' }), started)
  assert.equal(say(started, signed('1'), 'x', { surfaceOp: { replace: 1 } }), started)
  // A kind that is not on the list is like an agent's message that no row explains, whatever it says about a row.
  for (const more of [{}, { ledgered: true }]) assert.deepEqual(say(started, { kind: 'something-new', ...more }).relays, [{ id: 'message', ledgered: false, known: false, origin: null }])
  assert.deepEqual(say(started, { kind: 'user-question-reply' }).authors, [{ from: 'reply', signed: false, person: null, askedIn: null }])
})

test('a `via` message keeps the kind of its principal, and the owner stays', () => {
  const owned = say(start(), signed('1'))
  for (const [source, by] of [[{ principal: { kind: 'telegram-user', id: '5' } }, { from: 'telegram', id: '5' }], [{ rpcId: 'telegram:1:2' }, { from: 'telegram', id: null }],
    [{ principal: { kind: 'owner' } }, { from: 'stranger' }], [{ principal: null }, { from: 'stranger' }], [{ principal: { kind: 'tenant' } }, { from: 'stranger' }], [{}, null]]) {
    const state = say(start(owned, 2), { kind: 'user', ...source, via: 'agent' })
    assert.deepEqual(state.authors, [{ from: 'via', by, cause: null }]); assert.equal(state.owner, owned.owner)
  }
})

test('the last person who wrote owns the session, across turns and also between them', () => {
  let state = p.apply(say(start(), signed('1')), { type: 'turn/end' })
  state = say(start(state, 2), { kind: 'goal' })
  assert.deepEqual(state.owner.writer, { from: 'person', person: person('1') })
  state = say(p.apply(state, { type: 'turn/end' }), signed('2'))
  assert.deepEqual(state.authors, [])
  assert.deepEqual(state.owner.writer, { from: 'person', person: person('2') })
})

test('a schedule that fired is told from the note about a change by the queue it came through', () => {
  const queue = (target, state = p.init()) => p.apply(state, { type: 'agent/inbox/spliced', data: { target, inserted: [{ id: 'm', source: { kind: 'schedule' } }] } })
  const authors = state => say(start(state), { kind: 'schedule' }, 'm').authors
  assert.deepEqual(authors(queue('next-turn')), [{ from: 'timer', source: 'schedule', setBy: [], unknown: 'unrecorded' }])
  // Taken out and queued again, as after a restart.
  assert.deepEqual(queue('next-turn', queue('next-turn')).fired, ['m'])
  for (const state of [queue('next-step'), queue(undefined), p.init()]) assert.deepEqual(authors(state), [], 'the note, or nobody knows')
  let state = queue('next-turn')
  for (let i = 0; i < 300; i++) state = p.apply(state, { type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [{ id: `n${i}`, source: { kind: 'schedule' } }] } })
  assert.deepEqual(authors(state), [{ from: 'timer', source: 'schedule', setBy: [], unknown: 'unrecorded' }], 'notes do not push it out')
})

test('what is remembered of the queue is bounded, and beyond that no subagent message is traced any more', () => {
  const schema = turnStateSchema(z)
  let count = 0
  const report = id => ({ id, source: { kind: 'agent-message', senderSessionId: 'child' }, content: [{ type: 'text', text: `${WORDS}> done\n` }] })
  const splice = (state, target, start, removedCount, inserted, outcome) => p.apply(state, { type: 'agent/inbox/spliced', time: 5, data: { target, start, removedCount, inserted, ...(outcome ? { outcome } : {}) } })
  const add = (state, n, target = 'next-step') => splice(state, target, 0, 0, Array.from({ length: n }, () => report(`m${++count}`)))
  const known = { ...p.init({ id: 'a' }), work: [{ by: 'subagent', id: 'child', turn: 0, name: 'x', seq: 1 }] }
  // One more arrives, a turn takes it and reads it.
  const traced = (state) => {
    schema.parse(state)
    const queued = splice(start(state, 9), 'next-turn', 0, 0, [report('new')]), taken = splice(queued, 'next-turn', 0, 1, [])
    const { relays, taken: left } = p.apply(taken, { type: 'user/message', time: 6, data: report('new') })
    assert.deepEqual(left.filter(entry => entry.id === 'new'), [], 'read, so forgotten')
    return relays[0].origin !== null
  }
  assert.equal(traced(known), true)
  assert.equal(traced(add(known, 1000)), true); assert.equal(traced(add(known, 1001)), false, 'waiting in one queue')
  assert.equal(add(add(known, 1000), 1000, 'next-turn').untraced, null, 'each queue has its own limit')
  const removed = n => splice(add(known, n), 'next-step', 0, n, [], 'canceled')
  assert.equal(traced(removed(256)), true); assert.equal(traced(removed(257)), false, 'removed without being read')
  // Taken by turns that something stopped before they read it.
  const stopped = n => p.apply(splice(start(add(known, n)), 'next-step', 0, n, []), { type: 'turn/end' })
  assert.equal(traced(stopped(256)), true); assert.equal(traced(stopped(257)), false)
  const over = [1, 2].reduce(state => splice(add(state, 600), 'next-step', 0, 600, []), start(known))
  assert.equal(traced(over), false, 'taken by one turn and not read'); assert.equal(over.untraced, 'taken')
  // Other messages are followed too, but nothing of them stays.
  const others = Array.from({ length: 900 }, (_, index) => ({ id: `o${index}`, source: { kind: 'user' } }))
  assert.equal(traced(splice(splice(known, 'next-step', 0, 0, others), 'next-step', 0, 900, [], 'canceled')), true)
  // The log gives places, not ids, so messages of every kind count.
  const second = splice(splice(known, 'next-step', 0, 0, [others[0], report('x'), report('y')]), 'next-step', 1, 1, [], 'canceled')
  assert.deepEqual([second.removed.map(({ id }) => id), second.queue['next-step'].map(({ id }) => id)], [['x'], ['o0', 'y']])
  // One that takes the place of another is a rewrite, also under an id of its own. dsh's edit keeps the id.
  const other = splice(splice(known, 'next-step', 0, 0, [report('x')]), 'next-step', 0, 1, [report('y')], 'canceled')
  const read = p.apply(splice(start(other), 'next-step', 0, 1, []), { type: 'user/message', time: 6, data: report('y') })
  assert.deepEqual([other.queue['next-step'][0].again, read.relays[0].origin], [true, null])
  // One that was taken but not read, and is put back, is no new one.
  const back = splice(p.apply(splice(start(splice(known, 'next-step', 0, 0, [report('x')])), 'next-step', 0, 1, []), { type: 'turn/end' }), 'next-step', 0, 0, [report('x')])
  assert.equal(back.queue['next-step'][0].again, true)
})

test('beyond the limits of the queue jobs are still followed, wherever their notices wait', () => {
  const schema = turnStateSchema(z), apply = (state, type, data) => p.apply(state, { type, data, time: 5, seq: 1 })
  const splice = (state, start, removedCount, inserted, outcome) => apply(state, 'agent/inbox/spliced', { target: 'next-step', start, removedCount, inserted, ...(outcome ? { outcome } : {}) })
  const notice = id => ({ id: `n-${id}`, source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: `background job ${id} (bash: x) finished` }] })
  const job = (state, id) => apply(apply(state, 'tool/call', { callId: `c-${id}`, name: 'bash' }), 'job/registered', { jobId: id, owner: 'a', toolCall: { rootCallId: `c-${id}` } })
  const settle = (state, id) => apply(state, 'job/settled', { jobId: id, owner: 'a' }), answer = (state, id) => apply(state, 'tool/result', { message: { toolCallId: `c-${id}`, isError: false } })
  const report = index => ({ id: `r${index}`, source: { kind: 'agent-message', senderSessionId: 'child' } }), many = n => Array.from({ length: n }, (_, index) => report(index))
  const limits = {
    'too many removed': [0, state => splice(splice(state, 0, 0, many(257)), 0, 257, [], 'canceled')],
    'too many waiting': [1001, state => splice(state, 0, 0, many(1001))],
  }
  for (const [what, [waiting, over]] of Object.entries(limits)) for (const count of [200, 255, 256, 300]) {
    // One notice waits since before the limit, behind everything else.
    let state = settle(job(job(start(p.init({ id: 'a' })), 'long'), 'early'), 'early')
    state = over(splice(state, 0, 0, [notice('early')])); assert.equal(state.untraced, waiting ? 'waiting' : 'removed', what)
    for (let i = 0; i < count; i++) {
      state = answer(settle(job(state, `j${i}`), `j${i}`), `j${i}`)
      // In the middle of the others. `job_output` takes it back out.
      const at = Math.min(waiting, 500)
      state = splice(splice(state, at, 0, [notice(`j${i}`)]), at, 1, [], 'canceled')
    }
    const unknown = splice(state, 0, 0, Array.from({ length: 700 }, (_, index) => notice(`unknown${index}`)))
    for (const { queue } of [state, unknown]) assert.ok(queue['next-step'].length <= 3, 'the others are only counted, and so are the notices of jobs that nobody knows')
    schema.parse(state); assert.equal(state.untraced, waiting ? 'waiting' : 'removed', 'the first limit stays named')
    assert.deepEqual(state.work.filter(item => item.waiting).map(({ id }) => id), ['early'], `${what}, ${count}`)
    // Both ends are told in a later turn, and it is known which turn started the jobs.
    state = splice(settle(apply(state, 'turn/end'), 'long'), 0, 0, [notice('long')]); state = start(state, 2)
    state = splice(splice(state, 1 + waiting, 1, []), 0, 1, [])
    for (const id of ['long', 'early']) state = apply(state, 'user/message', notice(id))
    assert.deepEqual([state.started, state.work], [[{ by: 'job', turn: 1, child: null, at: null }], []], `${what}, ${count}`)
  }
})

test('beyond the limits the time when a subagent\'s end arrived is kept, for 256 of them in each queue', () => {
  const schema = turnStateSchema(z), end = id => ({ id, source: { kind: 'subagent-settled', senderSessionId: 'child' } })
  const splice = (state, time, start, removedCount, inserted, outcome) => p.apply(state, { type: 'agent/inbox/spliced', time, data: { target: 'next-step', start, removedCount, inserted, ...(outcome ? { outcome } : {}) } })
  const ends = (n, name) => Array.from({ length: n }, (_, index) => end(`${name}${index}`)), others = Array.from({ length: 1001 }, (_, index) => ({ id: `o${index}`, source: { kind: 'user' } }))
  const known = { ...p.init({ id: 'a' }), work: [{ by: 'subagent', id: 'child', turn: 0, name: 'x', seq: 1 }] }
  // The turn takes everything up to the message `at` and reads that one much later.
  const arrived = (state, at, id) => p.apply(splice(start(state, 9), 90, 0, at + 1, []), { type: 'user/message', time: 99, data: end(id) }).started[0].at
  for (const over of [state => splice(splice(state, 6, 0, 0, ends(257, 'gone')), 7, 0, 257, [], 'canceled'), state => splice(splice(state, 6, 1, 0, others), 7, 1, 1001, [], 'canceled')]) {
    const before = over(splice(known, 5, 0, 0, [end('x')])); assert.notEqual(before.untraced, null)
    assert.equal(arrived(before, 0, 'x'), 5, 'it waited already')
    const after = splice(before, 8, 1, 0, ends(400, 'e')); schema.parse(after)
    assert.ok(after.queue['next-step'].length <= 257)
    assert.deepEqual([arrived(after, 255, 'e254'), arrived(after, 256, 'e255')], [8, 99], 'beyond 256 the time when it is read counts')
  }
})

test('beyond the limits the counted places add up to the real length of the queue', () => {
  // The log gives places, not ids. One place too many or too few, and a notice would be taken for another message.
  const apply = (state, start, removedCount, inserted) => p.apply(state, { type: 'agent/inbox/spliced', time: 5, data: { target: 'next-step', start, removedCount, inserted, ...(removedCount ? { outcome: 'canceled' } : {}) } })
  let id = 0
  const other = () => ({ id: `o${++id}`, source: { kind: 'user' } }), end = () => ({ id: `e${++id}`, source: { kind: 'subagent-settled', senderSessionId: 'child' } })
  let real = Array.from({ length: 1001 }, other), state = apply({ ...p.init({ id: 'a' }), work: [{ by: 'subagent', id: 'child', turn: 0, name: 'x', seq: 1 }] }, 0, 0, real)
  assert.equal(state.untraced, 'waiting')
  // [start, how many leave, what comes in]: inside a counted run, at its edges, across an end notice, and several at once.
  for (const [start, gone, ...come] of [[500, 0, end()], [200, 0, other(), other(), other()], [503, 1], [503, 0, end()], [100, 300, other()], [0, 1], [150, 100, end(), other(), end()], [0, 0, end(), other()],
    [700, 5, other(), other()], [1, 1], [0, 40, other()], [300, 200, end()], [10, 0, ...Array.from({ length: 30 }, other)]]) {
    real = real.toSpliced(start, gone, ...come); state = apply(state, start, gone, come)
    const queue = state.queue['next-step'], what = `after ${start}, ${gone}, ${come.length}`
    assert.equal(queue.reduce((sum, entry) => sum + (entry.count ?? 1), 0), real.length, what)
    // And the end notices are at their real places.
    let place = 0
    const places = queue.flatMap((entry) => { const at = place; place += entry.count ?? 1; return entry.end ? [`${entry.id}@${at}`] : [] })
    assert.deepEqual(places, real.flatMap((entry, index) => entry.source.kind === 'subagent-settled' ? [`${entry.id}@${index}`] : []), what)
  }
})

test('beyond the limits the longest state that can arise still fits its schema', () => {
  const schema = turnStateSchema(z), apply = (state, type, data) => p.apply(state, { type, data, time: 5, seq: 1 })
  const notice = (id, job) => ({ id, source: { kind: 'tool-jobs' }, content: [{ type: 'text', text: `background job ${job} (bash: x) finished` }] })
  let state = start(p.init({ id: 'a' }))
  for (let i = 0; i < 300; i++) state = apply(state, 'job/registered', { jobId: `j${i}`, owner: 'a' })
  const jobs = state.work.map(({ id }) => id); assert.equal(jobs.length, 256)
  // Nothing next to each other can be counted together: other, job, other, end, and so on.
  const other = id => ({ id, source: { kind: 'user' } })
  const worst = name => [...jobs.flatMap((job, i) => [other(`${name}a${i}`), notice(`${name}j${i}`, job), other(`${name}b${i}`), { id: `${name}e${i}`, source: { kind: 'subagent-settled', senderSessionId: 'child' } }]), other(`${name}z`)]
  for (const target of ['next-step', 'next-turn']) {
    state = apply(state, 'agent/inbox/spliced', { target, start: 0, inserted: worst(target) })
    assert.equal(state.untraced, 'waiting'); assert.equal(state.queue[target].length, 1025); schema.parse(state)
    // More of all three kinds, also a second notice of the same jobs, makes it no longer.
    const more = apply(state, 'agent/inbox/spliced', { target, start: 1025, inserted: worst(`${target}2`) })
    assert.equal(more.queue[target].length, 1025); schema.parse(more)
  }
})

test('copied history starts no work of this session', () => {
  const events = [[3, 'job/registered', { jobId: 'bash-1', owner: 'a', toolCall: { rootCallId: 'c' } }], [4, 'subagent/catalog', { childId: 'child', mode: 'continuable' }]]
  for (const [inherited, expected] of [[5, 0], [3, 2]]) {
    const open = p.apply(start(p.init({ id: 'a' }, inherited)), { type: 'tool/call', seq: 2, data: { callId: 'c', name: 'subagent' } })
    assert.equal(events.reduce((state, [seq, type, data]) => p.apply(state, { seq, type, data }), open).work.length, expected)
  }
})

test('a shortened copy of an earlier result ends no call that is open', () => {
  const open = p.apply(start(), { type: 'tool/call', seq: 2, data: { callId: 'c', name: 'subagent' } }), data = { message: { toolCallId: 'c', isError: false } }
  assert.equal(p.apply(open, { type: 'tool/result', seq: 3, data, surfaceOp: { replace: 1 } }), open)
  assert.deepEqual(p.apply(open, { type: 'tool/result', seq: 3, data, surfaceOp: 'append' }).calls, [])
})

test('marked lines: checked one by one with the same answers as the rule in one expression', () => {
  const rule = text => /^(?:> [^\r\v\f\u001c-\u001e\u0085\u2028\u2029\n]*\n)+$/u.test(text)
  const ENDS = ['\r', '\v', '\f', '\u001c', '\u001d', '\u001e', '\u0085', '\u2028', '\u2029']
  const yes = ['> \n', '> x\n', '> x\n> \n> > y\n', '> ж\n', '> \u{1f600}\n', '> \ud800\n', '> \t\u001f\u0000\n'], no = ['', '\n', '>', '> ', '> x', '>\n', '>x\n', 'x\n', ' > x\n', '> x\n\n', '\n> x\n', '> x\ny\n', '> x\n> y', '> x\n>\n',
    ...ENDS.flatMap(end => [end, `> ${end}`, `> x${end}y\n`, `> x${end}\n`, `> x\n${end}`, `> x${end}> y\n`, `${end}> x\n`])]
  for (const [answer, texts] of [[true, yes], [false, no]]) for (const text of texts) assert.deepEqual([marked(text), rule(text)], [answer, answer], JSON.stringify(text))
  // Every text of up to six of these pieces.
  const pieces = ['> ', '>', ' ', 'ж', '\n', '\u2028']
  let texts = [''], count = 0
  for (let length = 0; length < 6; length++) { texts = texts.flatMap(text => pieces.map(piece => text + piece)); for (const text of texts) { count++; if (marked(text) !== rule(text)) assert.fail(JSON.stringify(text)) } }
  assert.equal(count, 55986)
})

test('the form of dsh before build 60, its words in a block of their own, names no subagent', () => {
  const known = { ...p.init({ id: 'a' }), work: [{ by: 'subagent', id: 'child', turn: 0, name: 'x', seq: 1 }] }
  const read = (...texts) => {
    const message = { id: 'm', source: { kind: 'agent-message', senderSessionId: 'child' }, content: texts.map(text => ({ type: 'text', text })) }
    const queued = p.apply(known, { type: 'agent/inbox/spliced', time: 5, data: { target: 'next-step', start: 0, inserted: [message] } })
    return p.apply(p.apply(queued, { type: 'turn/start', data: { turn: 1 } }), { type: 'user/message', time: 6, data: message }).relays[0].origin
  }
  assert.equal(read(`${WORDS}> done\n`).by, 'subagent')
  assert.equal(read('Agent x sent a message: ', 'done'), null); assert.equal(read('Agent x sent a message: ', '> done\n'), null)
})

test('marked lines: a very long text gets an answer, in one line and in many', () => {
  // The rule in one expression gives up at this length.
  const line = `> ${'ж'.repeat(9_000_000)}\n`, many = '> ж\n'.repeat(4_000_000)
  assert.deepEqual([line, `${line}x\n`, line.slice(0, -1), `${line}> \u2028\n`].map(marked), [true, false, false, false])
  assert.deepEqual([many, `${many}x\n`, `${many}> x`, `${many}> \r\n`, `${many}\n`].map(marked), [true, false, false, false, false])
  // The same in the message of a subagent.
  const known = { ...p.init({ id: 'a' }), work: [{ by: 'subagent', id: 'child', turn: 0, name: 'x', seq: 1 }] }
  const read = (text) => {
    const message = { id: 'long', source: { kind: 'agent-message', senderSessionId: 'child' }, content: [{ type: 'text', text }] }
    const queued = p.apply(known, { type: 'agent/inbox/spliced', time: 5, data: { target: 'next-step', start: 0, inserted: [message] } })
    return p.apply(p.apply(queued, { type: 'turn/start', data: { turn: 1 } }), { type: 'user/message', time: 6, data: message }).relays[0]
  }
  assert.equal(read(WORDS + line).origin.by, 'subagent'); assert.equal(read(`${WORDS}${line}x\n`).origin, null)
})

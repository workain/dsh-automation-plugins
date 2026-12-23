// Single rules that this version does not understand, and the last good copy on disk (design 3.8).
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, admin, all, byPerson, member, MEMBER, OTHER, outcomes, startHost, tenant } from './workain-host.mjs'

const { noPersonPolicy, policyFileReader, policyFromSettings } = await import('../policy-file.js')
const NAMES = { file: 'agent-policy.json', copy: 'agent-policy.last-good.json' }
const MISUNDERSTOOD = /has parts that this version does not understand \(noPerson: (.+)\); an earlier version of the rule or a refusal applies in their place/

/** The policy files of one Host, without the Host. */
function files(t, { file, copy } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'messenger-policy-')), warnings = []
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  const paths = { file: join(dir, NAMES.file), copy: join(dir, NAMES.copy) }
  const f = { ...paths, dir, warnings, time: 1e12,
    write(value, path = paths.file) {
      writeFileSync(`${path}.new`, typeof value === 'string' ? value : JSON.stringify({ version: 1, ...value })); renameSync(`${path}.new`, path)
    },
    rules(...rules) { f.write({ noPerson: { rules } }); return f.read() },
    copied: () => JSON.parse(readFileSync(paths.copy, 'utf8')),
    /** The same files in a process that has not seen them before. */
    restarted(change = {}) {
      const next = files(t)
      for (const name of ['file', 'copy']) if (existsSync(paths[name])) copyFileSync(paths[name], next[name])
      for (const [name, value] of Object.entries(change)) if (value === null) rmSync(next[name], { force: true }); else next.write(value, next[name])
      return next
    } }
  if (file !== undefined) f.write(file)
  if (copy !== undefined) f.write(copy, paths.copy)
  const read = policyFileReader(paths.file, line => { warnings.push(line) }, () => f.time)
  f.read = read
  f.answer = (question = {}) => noPersonPolicy(read(), { source: 'schedule', operation: 'send', role: 'member', workspaceId: 'w', ...question })
  return f
}
const DENY_SCHEDULE = { id: 'r', source: 'schedule', answer: 'deny' }, ALLOW_SCHEDULE = { ...DENY_SCHEDULE, answer: 'allow' }
const later = { onlyOnMondays: true }

test('an allow that is not understood: the earlier version with its id applies, or a refusal', (t) => {
  const f = files(t)
  // An earlier allow for sends only. The new one wants to say more, in words this version does not know.
  f.write({ noPerson: { default: 'deny', rules: [{ ...ALLOW_SCHEDULE, operation: 'send' }] } }); assert.equal(f.answer(), 'allow')
  f.write({ noPerson: { default: 'deny', rules: [{ ...ALLOW_SCHEDULE, ...later }] } })
  assert.deepEqual([f.answer(), f.answer({ operation: 'create' })], ['allow', 'deny'], 'the earlier version, not more')
  assert.match(f.warnings.at(-1), MISUNDERSTOOD); assert.match(f.warnings.at(-1), /rule 1\)/)
  const again = f.restarted(); assert.deepEqual([again.answer(), again.answer({ operation: 'create' })], ['allow', 'deny'], 'also after a restart')
  // Without an earlier version it denies where the parts it knows match, and nowhere else.
  const fresh = files(t); fresh.rules({ ...ALLOW_SCHEDULE, id: 'new', operation: 'send', ...later })
  assert.deepEqual([fresh.answer(), fresh.answer({ operation: 'create' }), fresh.answer({ source: 'goal' })], ['deny', 'allow', 'allow'])
  // An earlier deny also goes on.
  f.rules(DENY_SCHEDULE); f.rules({ ...ALLOW_SCHEDULE, ...later }); assert.equal(f.answer(), 'deny')
})

test('anything else that is not understood denies at once, and an older allow never comes back', (t) => {
  for (const [name, rule] of Object.entries({ deny: { ...DENY_SCHEDULE, ...later }, 'family with a new key': { ...DENY_SCHEDULE, answer: 'family', ...later }, 'family for sends': { ...DENY_SCHEDULE, answer: 'family', operation: 'send' },
    'an unknown answer': { ...DENY_SCHEDULE, answer: 'ask' }, 'no answer': { id: 'r', source: 'schedule' } })) {
    const f = files(t)
    f.rules(ALLOW_SCHEDULE); assert.equal(f.answer(), 'allow')
    f.rules(rule)
    assert.deepEqual([f.answer(), f.answer({ source: 'goal' })], ['deny', 'allow'], name)
    assert.equal(f.restarted().answer(), 'deny', `${name}, after a restart`)
    assert.equal(f.restarted({ file: '{' }).answer(), 'deny', `${name}, from the copy`)
    f.rules({ ...ALLOW_SCHEDULE, ...later }); assert.equal(f.answer(), 'deny', `${name}, then an allow that is not understood either`)
    assert.equal(f.restarted().answer(), 'deny')
    f.rules({ ...ALLOW_SCHEDULE, source: 'goal', ...later }); assert.deepEqual([f.answer(), f.answer({ source: 'goal' })], ['allow', 'deny'], `${name}, then one for something else`)
    f.rules(ALLOW_SCHEDULE); assert.equal(f.answer(), 'allow', `${name}, then one that is understood`)
  }
})

test('an unknown value of a condition matches everything there', (t) => {
  const f = files(t)
  f.rules({ ...DENY_SCHEDULE, role: 'guest', operation: 'send' })
  assert.deepEqual([f.answer({ role: 'admin' }), f.answer(), f.answer({ operation: 'read' })], ['deny', 'deny', 'allow'])
  f.rules({ id: 'r', source: 'mail', answer: 'deny' }); assert.equal(f.answer({ source: 'goal' }), 'deny')
  for (const odd of [null, 5, 'text', [], {}]) { f.rules(odd); assert.equal(f.answer(), 'deny', JSON.stringify(odd)) }
})

test('rules without an id, or with one that is not their own, deny and are never an earlier version', (t) => {
  const f = files(t)
  f.rules({ source: 'schedule', answer: 'allow' }); assert.deepEqual([f.answer(), f.answer({ source: 'goal' })], ['deny', 'allow'])
  f.rules(ALLOW_SCHEDULE, { id: 'r', source: 'goal', answer: 'allow' })
  assert.deepEqual([f.answer(), f.answer({ source: 'goal' }), f.answer({ source: 'webhook' })], ['deny', 'deny', 'allow'])
  f.rules({ ...ALLOW_SCHEDULE, ...later }); assert.equal(f.answer(), 'deny')
  for (const id of ['', 5, null, 'x'.repeat(257)]) { f.rules({ ...ALLOW_SCHEDULE, id }); assert.equal(f.answer(), 'deny', String(id).slice(0, 5)) }
})

test('the rules before and after one that is not understood work as written, in their order', (t) => {
  const f = files(t)
  f.rules({ id: 'first', source: 'schedule', operation: 'read', answer: 'allow' }, { ...DENY_SCHEDULE, ...later }, { id: 'last', source: 'goal', answer: 'deny' }, { id: 'never', source: 'schedule', answer: 'allow' })
  assert.deepEqual([f.answer({ operation: 'read' }), f.answer(), f.answer({ source: 'goal' }), f.answer({ source: 'webhook' })], ['allow', 'deny', 'deny', 'allow'])
})

test('the default: missing allows, unknown denies, whatever the copy says', (t) => {
  const f = files(t)
  f.write({ noPerson: { rules: [] } }); assert.equal(f.answer(), 'allow')
  f.write({ noPerson: { default: 'ask', rules: [ALLOW_SCHEDULE] } })
  assert.deepEqual([f.answer(), f.answer({ source: 'goal' })], ['allow', 'deny']); assert.match(f.warnings.at(-1), /the default/)
  assert.equal(f.restarted({ file: '{' }).answer({ source: 'goal' }), 'deny', 'the copy holds what applied')
  f.write({ noPerson: { default: null } }); assert.equal(f.answer(), 'deny')
  f.write({}); assert.equal(f.answer(), 'allow')
})

test('noPerson that cannot be read as a whole denies everything, and the rest of the file applies', (t) => {
  for (const noPerson of [[], 'deny', 5, null, { rules: {} }, { default: 'allow', rules: null }, { rules: [], new: 1 }, { rules: Array(1001).fill(DENY_SCHEDULE) }]) {
    const f = files(t, { file: { stoppedPeople: ['8'], noPerson } })
    assert.deepEqual([f.answer(), f.answer({ operation: 'read' }), f.read().stoppedPeople], ['deny', 'deny', ['8']], JSON.stringify(noPerson)?.slice(0, 40))
  }
})

test('rules that are null do not lift the rules before them, also after a restart with an unusable file', (t) => {
  const f = files(t)
  f.rules({ id: 'r', answer: 'deny' }); assert.equal(f.answer(), 'deny')
  f.write({ noPerson: { default: 'allow', rules: null } })
  assert.equal(f.answer(), 'deny'); assert.match(f.warnings.at(-1), /noPerson: all/); assert.equal(f.copied().noPerson.default, 'deny')
  const next = f.restarted({ file: 'broken' }); assert.equal(next.answer(), 'deny')
  f.write({ noPerson: { default: 'allow' } }); assert.equal(f.answer(), 'allow', 'missing rules are no rules')
  assert.throws(() => policyFromSettings({ noPerson: { rules: null } }))
})

test('family: for reads, also without an operation and as the default; everything else is refused', (t) => {
  const f = files(t), every = ['read', 'send', 'create', 'archive']
  f.rules({ id: 'r', source: 'schedule', answer: 'family' })
  assert.deepEqual(every.map(operation => f.answer({ operation })), ['family', 'deny', 'deny', 'deny'])
  f.write({ noPerson: { default: 'family' } })
  assert.deepEqual(every.map(operation => f.answer({ operation })), ['family', 'deny', 'deny', 'deny'])
  assert.deepEqual(f.warnings, [])
})

test('a file with one rule that is not understood still removes and stops people at once', async (t) => {
  const LISTED = { [ADMIN]: 'admin', [MEMBER]: 'member', [OTHER]: 'member' }
  const h = await startHost(t), a = h.session('a'), b = h.session('b'), c = h.session('c'), goal = h.session('goal')
  h.request(ADMIN, 'admin'); h.request(MEMBER, 'member'); h.request(OTHER, 'member')
  h.turn(a, byPerson(member)); h.turn(b, byPerson(tenant(OTHER, 'tenant-member')))
  h.turn(goal, byPerson(admin)); h.turn(goal, { kind: 'goal' })
  for (const [earlier, rule, expected] of [[{ id: 'r', source: 'goal', answer: 'allow' }, { id: 'r', source: 'goal', answer: 'allow', ...later }, 'ok'],
    [undefined, { id: 'r', source: 'goal', answer: 'allow', ...later }, 'no-person-policy'], [{ id: 'r', source: 'goal', answer: 'allow' }, { id: 'r', source: 'goal', answer: 'deny', ...later }, 'no-person-policy']]) {
    h.policy({ members: LISTED, noPerson: { rules: earlier ? [earlier] : [] } })
    for (const agent of [a, b, goal]) assert.deepEqual(await outcomes(h, agent, c), all('ok'))
    const { [OTHER]: removed, ...left } = LISTED
    h.policy({ members: left, stoppedPeople: [MEMBER], stopSessions: [{ requestId: 'x', sessionId: 'a' }], noPerson: { rules: [rule] } })
    assert.deepEqual([await outcomes(h, a, c), await outcomes(h, b, c), await outcomes(h, goal, c)], [all('person-stopped'), all('person-not-a-member'), all(expected)])
  }
})

test('limits: missing ones have the defaults, wrong ones make the file unusable', (t) => {
  const f = files(t, { file: {} })
  assert.deepEqual([f.read().limits.createsPerRootTurn, f.read().limits.messagesPerRootTurn], [10, 200])
  for (const limits of [{ messagesPerRootTurn: 0 }, { messagesPerRootTurn: 1.5 }, { createsPerRootTurn: '5' }]) { f.write({ limits }); assert.equal(f.read().limits.messagesPerRootTurn, 200); assert.match(f.warnings.at(-1), /not valid at limits/) }
})

// The leftover findings of part 1.
const STRICT = { noPerson: { default: 'deny' } }

test('a copy that is deleted, replaced or readable for others while the Host runs is put right within 30 seconds', (t) => {
  const f = files(t, { file: STRICT }); f.read()
  const good = readFileSync(f.copy, 'utf8'), mode = () => statSync(f.copy).mode & 0o777
  const wait = () => { f.time += 30000; f.read() }
  rmSync(f.copy); f.read(); assert.equal(existsSync(f.copy), false, 'not on every call'); wait(); assert.equal(readFileSync(f.copy, 'utf8'), good); assert.equal(mode(), 0o600)
  chmodSync(f.copy, 0o644); wait(); assert.equal(mode(), 0o600)
  writeFileSync(join(f.dir, 'other'), 'not ours', { mode: 0o600 }); rmSync(f.copy); symlinkSync(join(f.dir, 'other'), f.copy); wait()
  assert.equal(readFileSync(f.copy, 'utf8'), good); assert.equal(readFileSync(join(f.dir, 'other'), 'utf8'), 'not ours')
  assert.deepEqual(readdirSync(f.dir).sort(), [NAMES.file, NAMES.copy, 'other'], 'no temporary files stay')
  // Whoever deletes the policy file and then the copy wants the defaults after a restart.
  rmSync(f.file); f.read(); rmSync(f.copy); wait(); wait(); assert.equal(existsSync(f.copy), false)
  assert.equal(f.answer(), 'deny', 'until then nothing changes'); assert.equal(f.restarted().answer(), 'allow')
})

test('the timer of a running Host does the same without a tool call', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let ahead = 0
  const system = Date.now, h = await startHost(t, { now: () => system() + ahead, files: { [NAMES.file]: { version: 1, ...STRICT } } })
  const copy = join(h.root, '.workain', NAMES.copy)
  assert.equal(existsSync(copy), true)
  rmSync(copy); ahead += 31000; t.mock.timers.tick(30000)
  assert.equal(existsSync(copy), true)
})

test('an existing copy with the wrong mode is repaired at the start', (t) => {
  const f = files(t, { file: STRICT, copy: STRICT }); chmodSync(f.copy, 0o644)
  f.read(); assert.equal(statSync(f.copy).mode & 0o777, 0o600)
})

test('a failed write is tried again, says what is at stake, and is reported once an hour', (t) => {
  const f = files(t, { file: STRICT }); mkdirSync(f.copy)
  const lines = () => f.warnings.filter(line => line.includes('could not be saved'))
  for (let i = 0; i < 5; i++) { f.read(); f.time += 30000 }
  assert.equal(lines().length, 1); assert.match(lines()[0], /an older policy, which may be looser, or none would apply/)
  f.time += 60 * 60 * 1000; f.read(); assert.equal(lines().length, 2)
  rmSync(f.copy, { recursive: true }); f.time += 30000; f.read(); assert.equal(f.copied().noPerson.default, 'deny')
})

test('a link planted where the temporary file goes is not followed', (t) => {
  const f = files(t, { file: STRICT }), other = join(f.dir, 'other')
  writeFileSync(other, 'not ours'); symlinkSync(other, `${f.copy}.${process.pid}.tmp`)
  f.read(); assert.equal(readFileSync(other, 'utf8'), 'not ours'); assert.equal(f.copied().noPerson.default, 'deny')
})

test('a second good file is saved at once, not after 30 seconds', (t) => {
  const f = files(t, { file: STRICT }); f.read()
  f.write({ stoppedPeople: ['8'] }); f.read(); assert.deepEqual(f.copied().stoppedPeople, ['8'])
})

test('a link to nothing and a copy that cannot be read are not "never there"', (t) => {
  const f = files(t); symlinkSync(join(f.dir, 'nowhere'), f.file)
  assert.equal(f.answer(), 'deny'); assert.match(f.warnings[0], /unreadable \(ENOENT\)/)
  const g = files(t); symlinkSync(join(g.dir, 'nowhere'), g.copy)
  assert.equal(g.answer(), 'deny', 'there was a policy once'); assert.match(g.warnings[0], /gone; no last good values are known/)
  const d = files(t); mkdirSync(d.copy); assert.equal(d.answer(), 'deny')
})

test('a clock that is set back delays nothing', async (t) => {
  const f = files(t, { file: STRICT }); f.read()
  rmSync(f.copy); f.time -= 24 * 60 * 60 * 1000; f.read(); assert.equal(existsSync(f.copy), true)
  f.write('{'); f.read(); const count = f.warnings.length
  f.time -= 24 * 60 * 60 * 1000; f.read(); assert.equal(f.warnings.length, count + 1)
  const { createAccess } = await import('../access.js'), lines = []
  let time = 1e12
  const access = createAccess({ logger: { warn: line => { lines.push(line) } } }, { hostType: () => undefined, now: () => time })
  const refuse = () => assert.throws(() => access.identify({ id: 'a', session: {} }, 'send'))
  refuse(); refuse(); time -= 1000; refuse(); assert.equal(lines.length, 2)
  const { createPruning } = await import('../ledger.js'), rows = new Map([['old', { status: 'accepted', createdAt: 0 }]]), deleted = []
  const prune = createPruning({ entries: () => rows.entries(), deleteMany: async (keys) => { deleted.push(...keys) } })
  await prune(1, 1e12); await prune(1, 1e12 - 1000); assert.equal(deleted.length, 2)
})

test('a single-owner Host does not read, report or copy a file that lies there', async (t) => {
  for (const content of ['{', { version: 1, noPerson: { default: 'deny' } }]) {
    const h = await startHost(t, { tenancy: false, files: { [NAMES.file]: content } }), a = h.session('a'), b = h.session('b')
    h.turn(a, { kind: 'user' }); h.turn(a, { kind: 'schedule' })
    assert.deepEqual(await outcomes(h, a, b), all('ok'))
    assert.equal(h.logs.some(line => line.includes('policy')), false); assert.deepEqual(readdirSync(join(h.root, '.workain')).sort(), [NAMES.file, 'identity.key'])
    await h.stop()
  }
})

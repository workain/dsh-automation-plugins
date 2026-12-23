// Compares who a turn acts for with an earlier version of acting.js, on random histories (workain/harness-control#2878).
// Not a test of the suite, because it needs the earlier commit:
//   node tests/compare-acting.mjs <commit> [seed] [histories]
// It checks two things:
// - Where the earlier version did not end at its limit of 20 steps or in a circle, both answer the same.
// - A turn that may do more than list names everybody who can be reached from it. A search of its own finds them.
// Queued messages without a ledger row, webhooks and forks are left out. It ends with code 1 on a difference.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { actorsOf as after } from '../acting.js'

const folder = mkdtempSync(join(tmpdir(), 'compare-acting-'))
let before
try {
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}')
  for (const name of ['acting.js', 'turn-state.js']) {
    const code = execFileSync('git', ['show', `${process.argv[2]}:./${name}`], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
    // The earlier version tells nobody that it went too far.
    const told = code.replace('class TooFar extends Error {}', 'class TooFar extends Error { constructor() { super(); globalThis.tooFar++ } }')
    if (name === 'acting.js' && told === code) throw Error('TooFar not found in the earlier version')
    writeFileSync(join(folder, name), told)
  }
  ({ actorsOf: before } = await import(pathToFileURL(join(folder, 'acting.js')).href))
} finally { rmSync(folder, { recursive: true }) }
let s = Number(process.argv[3] ?? 1); const N = Number(process.argv[4] ?? 20000)
const rnd = () => { s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
const int = n => Math.floor(rnd() * n), some = p => rnd() < p
const person = i => ({ tenantId: '3', subjectId: String(i), roles: ['tenant-admin'] })
const key = r => `${r.sessionId}#${r.turn}`
const tally = {}, bump = k => { tally[k] = (tally[k] ?? 0) + 1 }
const canon = r => JSON.stringify({ ...r, actors: r.actors.map(a => JSON.stringify(a)).sort(), behind: r.behind.map(a => JSON.stringify(a)).sort(), why: [...r.why].sort(),
  sources: [...r.sources].sort(), shows: [...r.shows].sort(), rootTurns: [...r.rootTurns].sort(), messageRoots: [...r.messageRoots].sort(), steps: 0, setters: 0 })
let done = 0
for (; done < N; done++) {
  // A history: turns in time order over a few sessions. `late` lets a running turn name a later one, which gives circles.
  const sessions = 1 + int(3), long = some(.4), size = long ? 15 + int(60) : 2 + int(14), late = some(.15) ? .1 : 0, recent = some(.6), mostlyTimers = some(.6)
  const turns = [], nodes = new Map(), last = {}, own = {}
  for (let i = 0; i < size; i++) { const id = 's' + int(sessions); last[id] = (last[id] ?? 0) + 1; turns.push({ sessionId: id, turn: last[id] }) }
  const gap = some(.1) ? .03 : 0, writerOf = id => own[id] ??= some(.8) ? { from: 'person', person: person(int(3)) } : null
  turns.forEach((ref, i) => {
    const pick = () => some(late) ? turns[int(size)] : turns[Math.max(0, i - 1 - (recent ? int(3) : int(i + 1)))]
    const authors = [], started = [], n = 1 + (some(.2) ? 1 : 0)
    for (let k = 0; k < n; k++) {
      const x = i === 0 ? 0 : rnd()
      if (x < (mostlyTimers ? .05 : .25)) authors.push({ from: 'person', person: person(int(6)) })
      else if (x < (mostlyTimers ? .75 : .45)) {
        const setBy = Array.from({ length: some(.3) ? 0 + int(9) : 1 + int(2) }, () => some(.12) ? { person: { tenantId: '3', subjectId: String(int(8)) } } : { ...pick() })
        authors.push({ from: 'timer', source: 'schedule', setBy, unknown: some(.03) ? 'record-lost' : some(.02) ? 'older-build' : null })
      } else if (x < (mostlyTimers ? .87 : .75)) authors.push({ from: 'via', by: { from: 'person', person: person(int(6)) }, cause: some(.04) ? null : { ...pick() } })
      else if (x < (mostlyTimers ? .92 : .85)) authors.push({ from: 'reply', signed: some(.4), person: null, askedIn: { ...pick() } })
      else {
        const same = turns.slice(0, i).filter(t => t.sessionId === ref.sessionId)
        if (same.length) started.push({ by: 'job', turn: some(.05) ? null : same[Math.max(0, same.length - 1 - int(3))].turn, child: null, at: null })
        else authors.push({ from: 'local' })
      }
      if (authors.at(-1)?.signed && some(.7)) authors.at(-1).person = { tenantId: '3', subjectId: String(int(8)) }
    }
    nodes.set(key(ref), { active: true, session: { inherited: 0 }, owner: { writer: writerOf(ref.sessionId), local: false, webhook: null, via: null }, turn: ref.turn, relays: [], authors, started, overflow: false })
  })
  for (const [k, node] of nodes) node.kept = turns.filter(t => t.sessionId === k.split('#')[0]).map(t => nodes.get(key(t)))
  const active = turns.at(-1), missing = new Set(turns.slice(0, -1).filter(() => some(gap)).map(key))
  const facts = { sessionId: active.sessionId, host: 'tenancy', policy: { identities: { webhook: {} }, members: Object.fromEntries([...Array(8).keys()].map(i => [i, i % 3 ? 'admin' : 'member'])), stoppedPeople: [], absentDays: 30 },
    identity: { organizationId: '3', currentRole: () => undefined, lastSeenAtMs: () => 0 }, now: 1, recordsSetters: true, rowsOf: () => new Map(), originOf: () => undefined,
    causeOf: ref => missing.has(key(ref)) ? null : nodes.get(key(ref)) ?? null, oneTask: () => true }
  const run = f => { try { return { r: f(nodes.get(key(active)), facts) } } catch (e) { if (!e.code) throw e; return { e: e.code } } }
  globalThis.tooFar = 0
  const a = run(before), far = globalThis.tooFar > 0, b = run(after)
  const acts = x => x.r !== undefined && (x.r.person || x.r.why.length === 0)
  if (!far) {
    if (a.e !== b.e || a.r && canon(a.r) !== canon(b.r)) { bump('DIFFERENT without the limit'); if (tally['DIFFERENT without the limit'] < 3) console.log(a.e, b.e, a.r && canon(a.r), b.r && canon(b.r)) } else bump('same')
  } else bump(acts(b) ? acts(a) ? 'limit: both act' : 'limit: only new acts' : acts(a) ? 'limit: ONLY OLD ACTS' : 'limit: neither')
  // Independent of the code: whoever is reachable over any edge must be named, if the turn may do more than list.
  if (b.r && b.r.why.length === 0) {
    const named = new Set([...b.r.actors, ...b.r.behind].map(p => p.subjectId)), seen = new Set(), todo = [active]
    while (todo.length) {
      const ref = todo.pop(); if (seen.has(key(ref))) continue; seen.add(key(ref))
      const node = nodes.get(key(ref)); 
      for (const w of node.authors) {
        for (const p of [w.from === 'person' && w.person, w.from === 'via' && w.by.person, w.from === 'reply' && w.person, ...(w.setBy ?? []).map(x => x.person)]) if (p && !named.has(p.subjectId)) bump('PERSON NOT NAMED')
        if (w.unknown) bump('UNKNOWN IGNORED')
        for (const next of [w.cause, w.from === 'reply' && !w.signed && w.askedIn, ...(w.setBy ?? []).filter(x => x.turn !== undefined)]) if (next) { if (missing.has(key(next)) && key(next) !== key(ref)) bump('MISSING TURN IGNORED'); todo.push(next) }
      }
      for (const w of node.started) if (w.turn !== null) todo.push({ sessionId: ref.sessionId, turn: w.turn })
    }
    bump('complete list checked'); if (far) bump('  of these with the old limit')
  }
}
console.log(done, tally)
const wrong = ['DIFFERENT without the limit', 'limit: ONLY OLD ACTS', 'PERSON NOT NAMED', 'MISSING TURN IGNORED', 'UNKNOWN IGNORED'].filter(name => tally[name])
if (wrong.length > 0) process.exitCode = 1

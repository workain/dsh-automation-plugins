/**
 * Who has to be allowed to do what before a job may carry text from one session to another. The rule alone, with stand-ins
 * for the organization layer; report-rights.test.mjs runs it with the real one, real agents and a played model.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { membersReader } from '../members.js';
import { afterRefusal, createReaders, refusalNotice, refusalOf, Refused, sessionGone } from '../readers.js';
import { normalizeSpec } from '../schema.js';
import { diskHost } from './disk-host.mjs';
import { guard as passes } from './one-person.mjs';
import { dshInstallAnchor } from './dsh-install.mjs';

const { z } = await import(pathToFileURL(createRequire(dshInstallAnchor()).resolve('zod')).href);
const ORG = '3', ANN = '7', BOB = '8';
const principal = (subjectId, tenantId = ORG) => ({ kind: 'tenant', tenantId, subjectId, roles: ['tenant-admin'] });
const by = (...ids) => ({ setBy: ids.map(id => ({ principal: principal(id) })) });
const KEYS = ['setter-unknown', 'setter-gone', 'role-unknown', 'no-right', 'session-gone', 'unchecked'];
const job = more => ({ ...normalizeSpec({ title: 'T', instruction: 'I', rrule: 'R', executor: { kind: 'existing', sessionId: 'a' }, context: { sessionIds: ['a'] }, report: { sessionId: 'b' }, actions: ['report'], ...more }), id: 'job', ownerSessionId: 'a', workspaceId: 'w', cursorBySession: {} });
const HERE = { report: { sessionId: 'a' } };

function home(t) {
  const root = mkdtempSync(join(tmpdir(), 'extended-readers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.workain'));
  const file = join(root, '.workain', 'agent-policy.json');
  return { root, file, policy(value) { writeFileSync(`${file}.tmp`, typeof value === 'string' ? value : JSON.stringify({ version: 1, ...value })); renameSync(`${file}.tmp`, file); } };
}
/** @param options.roles what the identity plugin has verified since the start. @param options.members the list in the policy file. */
function host(t, { type = 'tenancy', roles = {}, members = { [ANN]: 'admin', [BOB]: 'member' }, stoppedPeople = [], policy = true, begun = 0 } = {}) {
  const place = home(t), logs = new Map(), asked = [];
  if (policy) place.policy({ members, stoppedPeople });
  const h = { ...place, type, roles: { ...roles }, fresh: true, denied: () => false, now: begun, asked, warned: [], broken: false, reads: 0 };
  const identity = { organizationId: ORG, currentRole: ({ tenantId, subjectId }) => tenantId === ORG ? h.roles[subjectId] : undefined };
  const services = { get workainIdentity() { return h.identity === false ? undefined : identity; }, tenantScope: { isFresh: id => id === ORG && h.fresh } };
  const ctx = { get: name => services[name], profileContext: { home: place.root }, logger: { warn: text => h.warned.push(text) },
    remoteAccess: { decide(call) {
      asked.push(call); const { principal: who, action, resources: [{ id }] } = call;
      assert.equal(who.roles.length, 1);
      return { kind: h.fresh && ['tenant-admin', 'tenant-member'].includes(who.roles[0]) && !h.denied({ who: who.subjectId, role: who.roles[0], action, id }) ? 'allow' : 'deny' };
    } },
    sessionQuery: {
      async inspectSession(id, read, signal) { signal?.throwIfAborted(); h.reads++; if (h.broken || !logs.has(id)) throw new Error('cannot read'); return read({ snapshotEvents: () => logs.get(id) }); },
      async filterSessions([{ values }]) { if (h.broken === 'all') throw new Error('cannot read'); return values.filter(id => logs.has(id)).map(id => ({ header: { id } })); },
    } };
  const readers = createReaders(ctx, { hostType: () => h.type, z, now: () => h.now });
  /** One turn with messages of these sources in the log of session `id`. */
  h.turn = (id, turn, sources, ended = true) => {
    const log = logs.get(id) ?? []; logs.set(id, log);
    log.push({ type: 'turn/start', data: { turn } }, ...sources.map((source, index) => ({ type: 'user/message', seq: index, data: { id: `m${log.length}-${index}`, source } })), ...(ended ? [{ type: 'turn/end', data: { turn } }] : []));
  };
  h.forget = id => logs.delete(id);
  h.guard = (attribution, more, options) => readers.of(job(more), attribution, options);
  /** `undefined`, or the key of the refusal. */
  h.check = async (attribution, more, options) => { try { await h.guard(attribution, more, options).verify(); } catch (error) { assert.ok(error instanceof Refused, error.stack); assert.equal(refusalOf(error.message), error.refusal); return error.refusal; } };
  return Object.assign(h, { readers });
}
const user = id => ({ kind: 'user', principal: principal(id) });

test('everybody who set the job needs every right, with the role of this moment', async t => {
  const h = host(t);
  assert.equal(await h.check(by(ANN)), undefined); assert.equal(await h.check(by(ANN, BOB)), undefined);
  // A recorded role is never used: both principals say admin.
  assert.deepEqual([...new Set(h.asked.map(({ principal: who }) => `${who.subjectId} ${who.roles}`))].sort(), ['7 tenant-admin', '8 tenant-member']);
  const more = { executor: { kind: 'existing', sessionId: 'x' }, context: { sessionIds: ['s1', 's2'] } };
  const needs = [['session/page', 's1'], ['session/page', 's2'], ['session/page', 'x'], ['session/prompt', 'x'], ['session/page', 'b'], ['session/prompt', 'b'], ['session/prompt', 'a'], ['session/list', 's2']];
  for (const [action, id] of needs) for (const who of [ANN, BOB]) {
    h.denied = call => call.who === who && call.action === action && call.id === id;
    assert.equal(await h.check(by(ANN, BOB), more), 'no-right', `${action} ${id}`);
  }
  // Writing in a session that is only read is not asked for.
  h.denied = call => call.action === 'session/prompt' && ['s1', 's2'].includes(call.id);
  assert.equal(await h.check(by(ANN), more), undefined);
  h.denied = call => call.id === 'old';
  assert.equal(await h.check(by(ANN), {}, { past: ['old'] }), 'no-right', 'a source that was taken out of the job, but is still in its session');
  assert.equal(await h.check(by(ANN), { executor: { kind: 'new_once', provider: 'p', model: 'm' } }), undefined);
  h.denied = call => call.action === 'session/create';
  assert.equal(await h.check(by(ANN), { executor: { kind: 'new', provider: 'p', model: 'm' } }), 'no-right');
});

test('who is stopped, removed or unknown', async t => {
  const h = host(t, { roles: { [ANN]: 'tenant-admin', [BOB]: 'tenant-member' } });
  assert.equal(await h.check(by(ANN, BOB)), undefined);
  h.policy({ members: { [ANN]: 'admin', [BOB]: 'member' }, stoppedPeople: [BOB] });
  assert.equal(await h.check(by(BOB)), 'setter-gone', 'the stop wins over the list and over the verified role'); assert.equal(await h.check(by(ANN, BOB)), 'setter-gone'); assert.equal(await h.check(by(ANN)), undefined);
  h.policy({ members: { [ANN]: 'admin' } });
  assert.equal(await h.check(by(BOB)), 'setter-gone', 'removed, although a role is still in memory');
  assert.equal(await h.check({ setBy: [{ principal: principal(ANN, '4') }] }), 'setter-unknown', 'another organization');
  for (const attribution of [{ setBy: [] }, { setBy: [], settersUnknown: 'older-build' }, { ...by(ANN), settersUnknown: 'record-lost' }, { setBy: [{ principal: { kind: 'owner' } }] }, { setBy: [{ sessionId: 'a' }] }]) {
    assert.equal(await h.check(attribution), 'setter-unknown', JSON.stringify(attribution));
  }
  // `constructor` is no member.
  assert.equal(await h.check(by('constructor')), 'setter-gone');
});

test('after a restart nobody has a verified role: the member list counts, and without it nobody passes', async t => {
  const listed = host(t); assert.equal(await listed.check(by(BOB)), undefined);
  const never = host(t, { policy: false }); assert.equal(await never.check(by(BOB)), 'role-unknown');
  never.roles[BOB] = 'tenant-member'; assert.equal(await never.check(by(BOB)), undefined, 'opened DSH');
  never.roles[BOB] = 'tenant-viewer'; assert.equal(await never.check(by(BOB)), 'role-unknown');
  // Of two roles that differ for a moment the lower one counts.
  for (const [list, verified] of [['admin', 'tenant-member'], ['member', 'tenant-admin']]) {
    const h = host(t, { members: { [ANN]: list }, roles: { [ANN]: verified } }); await h.check(by(ANN));
    assert.ok(h.asked.length > 0 && h.asked.every(({ principal: who }) => who.roles[0] === 'tenant-member'));
  }
});

test('a job set in the turn of an agent: the people who wrote in that turn', async t => {
  const h = host(t), at = turn => ({ setBy: [{ sessionId: 'a', turn }] });
  h.turn('a', 1, [user(ANN)]); h.turn('a', 2, [user(BOB)]); h.turn('a', 3, [user(ANN), user(BOB)]);
  h.turn('a', 4, [{ kind: 'agent-message', form: 'relay', senderSessionId: 'x' }]); h.turn('a', 5, [user(ANN), { kind: 'agent-message', form: 'relay', senderSessionId: 'x' }]);
  h.turn('a', 6, [{ kind: 'user' }]); h.turn('a', 7, [user(ANN), { kind: 'user', principal: principal(BOB, '4') }, { kind: 'user', principal: { kind: 'owner' } }]);
  h.turn('a', 8, [{ kind: 'user', rpcId: 'telegram:1' }, user(ANN)]); h.turn('a', 9, [{ ...user(ANN), via: 'plugin' }]); h.turn('a', 10, []);
  assert.deepEqual(await Promise.all([1, 2, 3, 5].map(turn => h.check(at(turn)))), [undefined, undefined, undefined, undefined]);
  for (const turn of [4, 6, 7, 8, 9, 10, 11]) assert.equal(await h.check(at(turn)), 'setter-unknown', `turn ${turn}`);
  h.policy({ members: { [ANN]: 'admin', [BOB]: 'member' }, stoppedPeople: [BOB] });
  assert.equal(await h.check(at(1)), undefined); assert.equal(await h.check(at(2)), 'setter-gone'); assert.equal(await h.check(at(3)), 'setter-gone', 'one of two');
  // The one who set the job on the page does not stand in for the one who wrote to the agent.
  assert.equal(await h.check({ setBy: [{ principal: principal(ANN) }, { sessionId: 'a', turn: 2 }] }), 'setter-gone');
});

test('somebody who joins the setting turn after the job was set counts too, until the turn has ended', async t => {
  const h = host(t, { stoppedPeople: [BOB] }), log = [user(ANN)];
  h.turn('a', 1, log, false);
  const guard = h.guard({ setBy: [{ sessionId: 'a', turn: 1 }] });
  await guard.verify(); await guard.verify(); assert.equal(h.reads, 2, 'read again while the turn is open');
  h.forget('a'); h.turn('a', 1, [user(ANN), user(BOB)]);
  await assert.rejects(guard.verify(), { refusal: 'setter-gone' });
  const ended = h.guard({ setBy: [{ sessionId: 'a', turn: 1 }] }), before = h.reads;
  h.policy({ members: { [ANN]: 'admin', [BOB]: 'member' } });
  await ended.verify(); await ended.verify(); assert.equal(h.reads, before + 1, 'an ended turn does not change');
});

test('a setting turn that cannot be read: gone for good, or only now', async t => {
  const h = host(t), attribution = { setBy: [{ sessionId: 'gone', turn: 1 }] };
  assert.equal(await h.check(attribution), 'setter-unknown', 'the session does not exist any more');
  h.turn('a', 1, [user(ANN)]);
  for (const broken of [true, 'all']) { h.broken = broken; assert.equal(await h.check({ setBy: [{ sessionId: 'a', turn: 1 }] }), 'unchecked'); }
  const stopped = AbortSignal.abort(new Error('stop'));
  await assert.rejects(h.guard({ setBy: [{ sessionId: 'a', turn: 1 }] }).verify(stopped), { message: 'stop' });
});

test('the Host cannot answer: not yet known which it is, no organization, an old list of sessions, a lost store', async t => {
  const h = host(t);
  h.type = undefined; assert.equal(await h.check(by(ANN)), 'unchecked'); h.type = 'tenancy';
  h.fresh = false; assert.equal(await h.check(by(ANN)), 'unchecked'); h.fresh = true;
  h.identity = false; assert.equal(await h.check(by(ANN)), 'unchecked'); h.identity = true;
  assert.equal(await h.check({ setBy: [] }, {}, { lost: true }), 'unchecked', 'the store of the setters may open the next time');
  assert.equal(await h.check(by(ANN)), undefined);
  // The list gets old between two questions: the "no" is not taken for a missing right.
  let count = 0; h.denied = () => { if (++count === 2) h.fresh = false; return false; };
  assert.equal(await h.check(by(ANN)), 'unchecked');
});

test('a refusal is final for its run, and the check before a delivery sees a change at once', async t => {
  const h = host(t), guard = h.guard(by(ANN));
  assert.throws(() => h.guard({ setBy: [{ sessionId: 'a', turn: 1 }] }).assert(), { refusal: 'unchecked' }, 'nobody has read the turn');
  await guard.verify(); guard.assert(); assert.equal(guard.basis, 'checked');
  h.policy({ members: {}, stoppedPeople: [ANN] });
  assert.throws(() => guard.assert(), { code: 'run-refused', refusal: 'setter-gone' }); assert.equal(guard.refused, 'setter-gone');
  h.policy({ members: { [ANN]: 'admin' } });
  assert.throws(() => guard.assert(), { refusal: 'setter-gone' }); await assert.rejects(guard.verify(), { refusal: 'setter-gone' });
  const other = h.guard(by(ANN)); other.refuse('session-gone'); other.refuse('no-right'); assert.throws(() => other.assert(), { refusal: 'session-gone' });
});

test('a job that stays in one session goes on when something is not known, but not after a known "no"', async t => {
  const h = host(t);
  assert.equal(h.guard({ setBy: [] }, HERE).basis, 'stays');
  for (const more of [HERE, { ...HERE, context: { sessionIds: [] } }, { actions: [], report: { sessionId: 'a' } }]) {
    assert.equal(await h.check({ setBy: [], settersUnknown: 'older-build' }, more), undefined);
    assert.equal(await h.check({ setBy: [] }, more, { lost: true }), undefined); assert.equal(await h.check(by(ANN), more), undefined);
  }
  h.fresh = false; assert.equal(await h.check(by(ANN), HERE), undefined); h.fresh = true;
  h.type = undefined; assert.equal(await h.check(by(ANN), HERE), undefined); h.type = 'tenancy';
  h.denied = ({ action }) => action === 'session/prompt'; assert.equal(await h.check(by(ANN), HERE), 'no-right'); h.denied = () => false;
  h.policy({ members: { [BOB]: 'member' } });
  assert.equal(await h.check(by(ANN), HERE), 'setter-gone'); assert.equal(await h.check({ ...by(ANN), settersUnknown: 'record-lost' }, HERE), 'setter-gone');
  h.policy({ members: { [ANN]: 'admin' }, stoppedPeople: [ANN] }); assert.equal(await h.check(by(ANN), HERE), 'setter-gone');
  // Each of these takes text out of the session, or from another one into it.
  for (const [more, options] of [[{}], [{ ...HERE, context: { sessionIds: ['a', 's'] } }], [{ ...HERE, executor: { kind: 'new_once', provider: 'p', model: 'm' } }], [{ ...HERE, executor: { kind: 'subagent', parentSessionId: 'a', provider: 'p', model: 'm' } }], [HERE, { past: ['s'] }]]) {
    assert.equal(h.guard({ setBy: [] }, more, options).basis, 'checked'); assert.equal(await h.check({ setBy: [] }, more, options), 'setter-unknown', JSON.stringify([more, options]));
  }
});

test('a Host of one person asks nobody', async t => {
  const h = host(t, { type: 'single-owner', policy: false });
  for (const attribution of [{ setBy: [] }, { setBy: [], settersUnknown: 'older-build' }, { setBy: [{ sessionId: 'a', turn: 1 }] }]) assert.equal(await h.check(attribution, {}, { lost: true }), undefined);
  assert.equal(h.guard({ setBy: [] }).basis, 'single-owner'); assert.deepEqual([h.reads, h.asked.length], [0, 0]);
});

test('right after a start a due job waits, but not for ever', async t => {
  const h = host(t);
  assert.equal(h.readers.waits(job()), false);
  h.fresh = false; assert.equal(h.readers.waits(job()), true); assert.equal(h.readers.starting(), true); assert.equal(h.readers.waits(job(HERE)), false);
  h.now = 120000; assert.equal(h.readers.waits(job()), false, 'then it is refused, which people can see'); assert.equal(h.readers.starting(), false);
});

test('every refusal says why and what helps, in both languages, and names nobody', () => {
  const base = { ...job(), title: 'T"\nReason: none', active: true, nextAt: 86400000 }, run = { id: 'run-1', startedAt: 0 };
  for (const key of KEYS) {
    const next = afterRefusal(base, run, key), text = new Refused(key).message;
    assert.equal(refusalOf(text), key); assert.equal(refusalOf(next.lastIssue), key); assert.ok(next.lastIssue.length <= 512); assert.ok(next.lastIssue.startsWith('Refused: '));
    assert.equal(next.active, !['setter-unknown', 'setter-gone'].includes(key));
    for (const late of [false, true]) {
      const lines = refusalNotice(next, run, key, late).split('\n');
      assert.equal(lines.length, 11); assert.match(lines[2], /^Reason: \S.*\.$/); assert.match(lines[8], /^Причина: [А-ЯЁ].*\.$/);
      assert.match(lines[1], late ? /did not deliver the report/ : /refused a run/); assert.match(lines[7], late ? /не доставил отчёт/ : /отклонил запуск/);
      assert.match(lines[3], next.active ? /stays on.*1970-01-02/ : /^The task is off\.$/); assert.match(lines[9], next.active ? /остаётся включённым/ : /^Задание выключено\.$/);
      assert.match(lines[4], late ? /^The order of this run is over\. Do not take it up/ : /^The order of this run is cancelled\. Do not take it up/); assert.match(lines[10], late ? /^Поручение этого запуска завершено\. Не выполняйте/ : /^Поручение этого запуска отменено\. Не выполняйте/);
    }
  }
  assert.equal(refusalOf(undefined), undefined); assert.equal(refusalOf('Not refused'), undefined); assert.equal(refusalOf('constructor'), undefined);
  assert.deepEqual([{ code: 'session-unavailable' }, { code: 'other' }, undefined].map(sessionGone), [true, false, false]);
  // Switched off by a person before the refusal: it stays off.
  assert.equal(afterRefusal({ ...base, active: false }, run, 'no-right').active, false);
});

test('the policy file: never written, broken, gone, and good again', t => {
  const place = home(t), warned = [], read = membersReader(place.file, { z, warn: text => warned.push(text) });
  assert.deepEqual(read(), { stoppedPeople: [] }); assert.equal(warned.length, 0);
  place.policy({ members: { 7: 'admin' }, stoppedPeople: ['8'], unknownField: 1 });
  assert.deepEqual([read().members, read().stoppedPeople], [{ 7: 'admin' }, ['8']]); assert.equal(read(), read(), 'an unchanged file is not read again');
  for (const broken of ['{', '{"version":2,"members":{}}', '{"version":1,"unresolved":true}', '{"version":1,"members":{"7":"owner"}}', '{"version":1,"stoppedPeople":["x"]}', `{"version":1,"x":"${'a'.repeat(4 * 1024 * 1024)}"}`]) {
    place.policy(broken); assert.deepEqual(read().stoppedPeople, ['8'], broken.slice(0, 40)); assert.equal(read().unknown, undefined);
  }
  rmSync(place.file); assert.deepEqual(read().stoppedPeople, ['8'], 'gone after it was there: the last good values');
  place.policy({ members: { 9: 'member' } }); assert.deepEqual([read().members, read().stoppedPeople], [{ 9: 'member' }, []]);
  assert.ok(warned.length >= 3 && warned.every(text => !/[789]"|aaaa/.test(text)), 'no content of the file in the log');
  assert.deepEqual(readdirSync(join(place.root, '.workain')), ['agent-policy.json'], 'this plugin writes nothing there');
  // A new process with a broken file: from the messenger's copy, or nobody has a role.
  const other = home(t), next = membersReader(other.file, { z, warn() {} });
  other.policy('{'); assert.equal(next().unknown, true);
  const third = home(t), third_ = membersReader(third.file, { z, warn() {} });
  writeFileSync(join(third.root, '.workain', 'agent-policy.last-good.json'), JSON.stringify({ version: 1, members: { 7: 'admin' }, stoppedPeople: ['8'] }));
  assert.deepEqual(third_().stoppedPeople, ['8'], 'gone, but the copy says that there was one');
  const link = home(t); symlinkSync('nowhere', link.file); assert.equal(membersReader(link.file, { z, warn() {} })().unknown, true, 'a link to nothing');
});

test('with an unusable policy file nobody passes, also not with a verified role', async t => {
  const h = host(t, { policy: false, roles: { [ANN]: 'tenant-admin' } }); h.policy('{');
  assert.equal(await h.check(by(ANN)), 'role-unknown'); assert.equal(h.warned.length, 1);
  h.policy({ members: { [ANN]: 'admin' } }); assert.equal(await h.check(by(ANN)), undefined);
});

test('a "new_once" job: a source that was taken out of the job is still asked about, because its text is in the session', async t => {
  const root = mkdtempSync(join(tmpdir(), 'extended-readers-past-')), asked = [], limits = { timeoutSeconds: 300, maxSteps: 1, maxOutputTokens: 128, cooldownSeconds: 60 };
  const readers = { of(job, _attribution, { past }) { asked.push([job.context.sessionIds, past]); return passes; }, waits: () => false, starting: () => false };
  const disk = await diskHost(root, { readers }); t.after(async () => { await disk.close(); rmSync(root, { recursive: true, force: true }); });
  const id = await disk.create({ executor: { kind: 'new_once', provider: 'p', model: 'm' }, context: { sessionIds: ['manager'] }, limits });
  const run = await disk.begin(id); await disk.finish(id);
  await disk.until(() => !['none', 'reserved'].includes(disk.runs.get(run.id).reportState));
  await disk.runs.put(run.id, { ...disk.runs.get(run.id), context: { text: '', watermarks: { manager: {} }, cursorBySession: {} } });
  await disk.change('edit', id, { patch: { context: { sessionIds: [], maxEvents: 1, maxChars: 1000 } } });
  await disk.begin(id); await disk.finish(id);
  assert.deepEqual(asked, [[['manager'], []], [[], ['manager']]]);
});

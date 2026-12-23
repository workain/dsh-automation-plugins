import { dshInstallAnchor } from './dsh-install.mjs'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildClock } from '../build-clock.mjs';
import { clockModuleSource, loadClockModule, apply } from '../clock-loader.js';
const anchor = process.env.CLOCK_INSTALL_ANCHOR || dshInstallAnchor();
const mod = await loadClockModule(anchor, { test: true });
const nativeFile = realpathSync(createRequire(anchor).resolve('@deepseek-ai/dsh-schedule'));
const canonical = await import(pathToFileURL(nativeFile).href);
const snapshot = () => readFileSync(nativeFile, 'utf8');
// Expected installed ESM targets, independent of the loader's resolver.
const nativeRequire = createRequire(nativeFile);
const specifiers = [...new Set([...snapshot().matchAll(/from "([^"]+)"/g)].map(match => match[1]))];
const importPaths = { '@deepseek-ai/schemastery': 'index.mjs', '@js-temporal/polyfill': 'index.esm.js', zod: 'index.js' };
const esmURLs = Object.fromEntries(specifiers.map(specifier => {
  if (specifier.startsWith('node:')) return [specifier, specifier];
  const requireFile = nativeRequire.resolve(specifier);
  const expected = importPaths[specifier] ? resolve(dirname(requireFile), importPaths[specifier]) : requireFile;
  return [specifier, pathToFileURL(realpathSync(expected)).href];
}));
const Runtime = mod.TestScheduleRuntime;
const flush = async runtime => { while (runtime.running) { await runtime.running; await Promise.resolve(); await Promise.resolve(); } };
function fixture(tasks = []) {
  const warnings = [], cleanups = [];
  let chain = Promise.resolve(), inTransaction = false;
  const transact = work => {
    const result = chain.then(async () => { inTransaction = true; try { return await work(); } finally { inTransaction = false; } });
    chain = result.catch(() => {}); return result;
  };
  const ctx = { agents: { withoutInitiator: work => work() }, logger: { warn: message => warnings.push(message) } };
  const runtime = new Runtime(ctx, () => tasks, transact, async task => { tasks[tasks.findIndex(t => t.record.id === task.record.id)] = task; }, () => {}, { retention: { days: 30, records: 100 }, newSessionIntervalMs: 60000 }, () => {}, () => ({ setBy: [] }));
  return { runtime, warnings, transact, tasks, owner: { effect: work => cleanups.push(work()) }, cleanups, inTransaction: () => inTransaction };
}
const remoteFaceFixture={typert:{register:()=>()=>{}},effect:fn=>fn()};
const task = (id, at, status = 'active') => ({ status, record: { id, scheduledAt: new Date(at).toISOString() }, target: { kind: 'new' } });

test('fingerprints, canonical errors, native exports, host-only API and unchanged decorators', async () => {
  assert.throws(() => buildClock(snapshot() + '\n'), /Unsupported/);
  assert.throws(() => clockModuleSource('/tmp/nonexistent-clock-anchor'), /ENOENT/);
  assert.equal(mod.ScheduleInputError, canonical.ScheduleInputError);
  assert.equal(mod.ScheduleLogError, canonical.ScheduleLogError);
  assert.deepEqual(Object.keys(await loadClockModule(anchor)).sort(), Object.keys(canonical).sort());
  assert.equal(typeof mod.ScheduleService.prototype.registerTimedSource, 'function');
  assert.equal(buildClock(snapshot()).match(/__esDecorate\(/g).length, snapshot().match(/__esDecorate\(/g).length);
  for (const key of Object.keys(canonical.ScheduleService.Config.dict)) {
    assert.deepEqual(mod.ScheduleService.Config.dict[key].meta, canonical.ScheduleService.Config.dict[key].meta);
  }
  assert.equal(mod.ScheduleService.prototype.remoteCreate.toString(), canonical.ScheduleService.prototype.remoteCreate.toString());
  const config = { deliveryHistoryDays: 17, deliveryHistoryRecords: 88, newSessionIntervalSeconds: 123 };
  let mounted;
  await apply({ ...remoteFaceFixture, profileContext: { installAnchor: anchor }, plugin: (provider, actual) => { mounted = { provider, actual }; } }, config);
  assert.equal(mounted.actual, config);
  assert.equal(mounted.provider, (await loadClockModule(anchor)).default);
});

test('all rewritten entries match native ESM imports and share Temporal, Config and Zod identities', async () => {
  const rewritten = [...clockModuleSource(anchor).matchAll(/from "([^"]+)"/g)].map(match => match[1]);
  for (const specifier of specifiers) assert.ok(rewritten.includes(esmURLs[specifier]), specifier);
  assert.ok(rewritten.includes(pathToFileURL(nativeFile).href));
  const { Temporal } = await import(esmURLs['@js-temporal/polyfill']);
  const { default: Schema } = await import(esmURLs['@deepseek-ai/schemastery']);
  const { z } = await import(esmURLs.zod);
  assert.equal(mod.weeklyTime('12:34:56').constructor, canonical.weeklyTime('12:34:56').constructor);
  assert.equal(mod.weeklyTime('12:34:56').constructor, Temporal.PlainTime);
  assert.equal(mod.ScheduleService.Config.constructor, canonical.ScheduleService.Config.constructor);
  // Schemastery schemas are callable: .constructor is merely Function.
  // Their actual schema prototype distinguishes the import and require branches.
  for (const config of [mod.ScheduleService.Config, canonical.ScheduleService.Config]) {
    assert.equal(Object.getPrototypeOf(config), Schema.prototype);
    assert.equal(Object.getPrototypeOf(config.dict.deliveryHistoryDays), Schema.prototype);
  }
  const schema = mod.scheduleDomain.tables.tasks.valueSchema;
  const originalSchema = canonical.scheduleDomain.tables.tasks.valueSchema;
  assert.equal(schema.constructor, originalSchema.constructor);
  assert.equal(Object.getPrototypeOf(schema), Object.getPrototypeOf(originalSchema));
  assert.ok(schema instanceof z.ZodType);
  assert.ok(originalSchema instanceof z.ZodType);
  assert.notEqual(Temporal.PlainTime, nativeRequire('@js-temporal/polyfill').Temporal.PlainTime);
  assert.notEqual(Schema.prototype, nativeRequire('@deepseek-ai/schemastery').default?.prototype ?? nativeRequire('@deepseek-ai/schemastery').prototype);
  // Zod's Symbol.hasInstance uses traits across copies; compare real prototypes.
  const requireSchema = nativeRequire('zod').z.unknown().transform(value => value);
  assert.notEqual(schema.constructor, requireSchema.constructor);
  assert.notEqual(Object.getPrototypeOf(schema), Object.getPrototypeOf(requireSchema));
});

test('loader activation awaits the nested native service before reporting readiness', async () => {
  let began,release,settled=false;
  const started=new Promise(resolve=>{began=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  const ready=apply({...remoteFaceFixture,profileContext:{installAnchor:anchor},plugin(){began();return gate;}}).then(()=>{settled=true;});
  await started;assert.equal(settled,false);
  release();await ready;assert.equal(settled,true);
});

test('one timer selects min(native, source); existing paused/ended rows untouched', async () => {
  const now = Date.now(), tasks = [task('native', now + 60000), task('paused', now - 1000, 'paused'), task('ended', now - 1000, 'ended')];
  const original = JSON.stringify(tasks), f = fixture(tasks);
  const reg = f.runtime.registerTimedSource(f.owner, { id: 'source', nextAt: () => now + 20000, runDue: async () => {} });
  await flush(f.runtime);
  assert.ok(f.runtime.timer._idleTimeout > 19000 && f.runtime.timer._idleTimeout <= 20000);
  const first = f.runtime.timer;
  await reg.dispose(); await flush(f.runtime);
  assert.equal(first._destroyed, true);
  assert.ok(f.runtime.timer._idleTimeout > 59000);
  assert.equal(JSON.stringify(tasks), original);
  await f.runtime.dispose(); assert.equal(f.runtime.timer, undefined);
});

test('source admission reenters management FIFO without deadlock and overdue sources do not spin', async () => {
  const f = fixture(); let calls = 0;
  f.runtime.registerTimedSource(f.owner, { id: 'source', nextAt: () => 0, runDue: async ({ maxAdmissions }) => {
    assert.equal(f.inTransaction(), false); assert.equal(maxAdmissions, 32);
    await f.transact(() => { calls++; f.runtime.requestDrive(); });
  } });
  await flush(f.runtime);
  assert.equal(calls, 1); assert.equal(f.runtime.timer, undefined);
  await f.runtime.dispose();
});

test('partial 33-job admission preserves stalled-run deadlines on the single timer', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const f = fixture(), jobs = Array.from({length:33}, () => ({admitted:false, expired:false}));
  t.after(() => f.runtime.dispose());
  f.runtime.registerTimedSource(f.owner, {id:'partial-batch', nextAt() {
    const deadlines=jobs.filter(j=>!j.expired).map(j=>j.admitted?j.deadline:0);
    return deadlines.length?Math.min(...deadlines):undefined;
  }, async runDue({maxAdmissions}) {
    let count=0,expired=0;
    for(const job of jobs) {
      if(job.admitted&&job.deadline<=now&&!job.expired){job.expired=true;expired++;}
      else if(!job.admitted&&count<maxAdmissions){job.admitted=true;job.deadline=now+1000;count++;}
    }
    return {progressed:count+expired>0};
  }});
  await flush(f.runtime);
  assert.equal(jobs.filter(j=>j.admitted).length,32);
  assert.ok(f.runtime.timer && f.runtime.timer._idleTimeout<=25);
  now+=25;f.runtime.requestDrive();await flush(f.runtime);
  assert.equal(jobs.filter(j=>j.admitted).length,33);
  assert.ok(f.runtime.timer && f.runtime.timer._idleTimeout<=1000);
  now=101001;f.runtime.requestDrive();await flush(f.runtime);
  assert.equal(jobs.filter(j=>j.expired).length,32);
  now=101026;f.runtime.requestDrive();await flush(f.runtime);
  assert.equal(jobs.filter(j=>j.expired).length,33);
  assert.equal(f.runtime.timer,undefined);
});

test('invalidation received during pending admission yields a bounded continuation, not suppression', async t => {
  let now=100000,release,began,calls=0;
  t.mock.method(Date,'now',()=>now);
  const started=new Promise(resolve=>{began=resolve;});
  const f=fixture();t.after(()=>f.runtime.dispose());
  const reg=f.runtime.registerTimedSource(f.owner,{id:'pending-change',nextAt:()=>0,async runDue(){
    calls++;if(calls===1){began();await new Promise(resolve=>{release=resolve;});}
  }});
  await started;reg.changed();release();await flush(f.runtime);
  assert.equal(calls,1);assert.ok(f.runtime.timer && f.runtime.timer._idleTimeout<=25);
  now+=25;f.runtime.requestDrive();await flush(f.runtime);
  assert.equal(calls,2);assert.equal(f.runtime.timer,undefined);
});

test('source failures and invalid nextAt cannot suppress native work; failed native exclusions preserved', async () => {
  const now = Date.now(), f = fixture([task('due', now - 1), task('later', now + 30000)]);
  const deliveries = [];
  f.runtime.deliverDue = async group => { deliveries.push(group[0].record.id); return group.map(t => t.record.id); };
  f.runtime.registerTimedSource(f.owner, { id: 'fault', nextAt: () => 0, runDue: async () => { throw new Error('fault'); } });
  f.runtime.registerTimedSource(f.owner, { id: 'invalid', nextAt: () => NaN, runDue: async () => assert.fail() });
  await flush(f.runtime);
  assert.ok(deliveries.includes('due')); assert.equal(f.warnings.length, 2);
  assert.ok(f.runtime.timer._idleTimeout > 29000);
  await f.runtime.dispose();
});

test('unregister removes eligibility before abort/drain and stale completion cannot suppress replacement', async () => {
  const f = fixture(); let release, started, oldSignal, replacementCalls = 0;
  const began = new Promise(resolve => { started = resolve; });
  const old = f.runtime.registerTimedSource(f.owner, { id: 'same', nextAt: () => 0, runDue: async ({ signal }) => { oldSignal = signal; started(); await new Promise(resolve => { release = resolve; }); } });
  await began;
  const drain = old.dispose(); assert.equal(oldSignal.aborted, true); assert.equal(f.runtime.sources.has('same'), false);
  f.runtime.registerTimedSource(f.owner, { id: 'same', nextAt: () => 0, runDue: async () => { replacementCalls++; } });
  old.changed(); release(); await drain; await flush(f.runtime);
  assert.equal(replacementCalls, 1);
  await Promise.all(f.cleanups.map(cleanup => cleanup()));
  assert.equal(f.runtime.sources.size, 0); await f.runtime.dispose();
});

test('shutdown aborts and drains callback, rejects new registration and clears timer', async () => {
  const f = fixture(); let began; const started = new Promise(resolve => { began = resolve; }); let aborted = false;
  f.runtime.registerTimedSource(f.owner, { id: 'stop', nextAt: () => 0, runDue: async ({ signal }) => { began(); await new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true })); } });
  await started; await f.runtime.dispose();
  assert.equal(aborted, true); assert.equal(f.runtime.sources.size, 0); assert.equal(f.runtime.timer, undefined);
  assert.throws(() => f.runtime.registerTimedSource(f.owner, { id: 'late' }), /stopping/);
});

test('native recurring batch delivery, receipt/history and one-shot advancement still work with faulty source', async () => {
  const now = Date.now();
  const make = (id, recurring) => ({
    record: recurring ? mod.createEveryScheduleRecord(id, 'native prompt ' + id, 60, now - 120000, 'Native ' + id) : mod.createAfterScheduleRecord(id, 'native once', 1, now - 2000, 'Native once'),
    status: 'active', target: { kind: 'session', sessionId: 'session-native' }, involvedSessionIds: ['session-native'],
    deliveryHistory: { records: [], earlierRecordsUnavailable: false, earlierRecordsPruned: false },
  });
  const f = fixture([make('a', true), make('b', true), make('once', false)]);
  const sent = []; const pendingExecution = new Promise(() => {});
  const agent = { session: {}, followup: message => sent.push(message), whenIdle: () => pendingExecution };
  f.runtime.ctx.get = () => undefined;
  f.runtime.ctx.waterfall = async () => agent;
  f.runtime.ctx.sessions = { flush: async () => true };
  f.runtime.registerTimedSource(f.owner, { id: 'bad', nextAt: () => 0, runDue: async () => { throw Error('bad'); } });
  await flush(f.runtime);
  assert.equal(sent.length, 2, 'two recurring tasks share one message, one-shot has its own');
  assert.equal(f.tasks.find(t => t.record.id === 'once').status, 'ended');
  const [a, b] = f.tasks;
  assert.equal(a.lastDelivery.messageId, b.lastDelivery.messageId);
  for (const native of f.tasks) {
    assert.equal(native.deliveryHistory.records.length, 1);
    assert.equal(native.deliveryHistory.records[0].prompt, native.record.prompt);
  }
  assert.ok(Date.parse(a.record.scheduledAt) > now);
  assert.equal(f.warnings.length, 1);
  await f.runtime.dispose();
});

test('duplicate IDs, throwing nextAt, explicit retry invalidation and idempotent owner cleanup', async () => {
  const f = fixture(); let calls = 0;
  const source = { id: 'retry', nextAt: () => 0, runDue: async () => { calls++; throw Error('retry'); } };
  const reg = f.runtime.registerTimedSource(f.owner, source);
  assert.throws(() => f.runtime.registerTimedSource(f.owner, source), /Duplicate/);
  f.runtime.registerTimedSource(f.owner, { id: 'throw', nextAt: () => { throw Error('next'); }, runDue: async () => assert.fail() });
  await flush(f.runtime); assert.equal(calls, 1);
  f.runtime.requestDrive(); await flush(f.runtime); assert.equal(calls, 1);
  reg.changed(); await flush(f.runtime); assert.equal(calls, 2);
  const disposal = reg.dispose(); assert.equal(disposal, reg.dispose()); await disposal;
  await f.runtime.dispose();
});

test('requestDrive preserves wakeup arriving between loop exit and finalizer', async () => {
  const f = fixture(); let passes = 0;
  const nativeDrive = f.runtime.drive.bind(f.runtime);
  f.runtime.drive = async () => { passes++; return nativeDrive(); };
  f.runtime.requestDrive();
  const first = f.runtime.running;
  first.then(() => { assert.equal(f.runtime.running, first); f.runtime.requestDrive(); });
  await flush(f.runtime);
  assert.equal(passes, 2);
  await f.runtime.dispose();
});

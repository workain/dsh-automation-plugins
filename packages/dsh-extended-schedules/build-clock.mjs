import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
export const NATIVE_VERSION = '0.2.2-rc.5';
// Our own DSH build (workain) versions the same rc.5 sources 0.2.2-rc.5-workain.N.
// The artifact fingerprints below, not the version string, decide compatibility.
export const isNativeVersion = version => version === NATIVE_VERSION || /^0\.2\.2-rc\.5-workain\.(?:0|[1-9]\d*)$/.test(version);
export const NATIVE_HASH = 'f06a57f6fd5d7b0d2666b4d1b1a27d96aa3035a66de40ad2fc9cef3eba580040';
// The closed list of compiled schedule files this transform was tested with, never a pattern: the first for core
// builds up to 52, the second for build 53, where a timer records who set it (harness-control#2878), the third for build
// 54, where a turn that only reminders started is recorded too.
export const NATIVE_HASHES = [
  NATIVE_HASH,
  'c4a8ef73d5101b893fc2e7e2f48b8b92c310730313328a2fe8257ba75405e2fb',
  '71079bfc843afd8bd7282784219df7f9f2914b57e9decf1b4c704de502b3a44c',
];
// The generated Remote face of the same builds; builds 53 and 54 share one. It holds source line numbers, so an edit of
// the service's own source file changes it.
export const NATIVE_FACE_HASHES = [
  '2ae54ae911cf1e454873f15c95c7e4162f21588703acdc6c7275847e5667f831',
  '64af0dbf9c8e3b86827431ba328f89caef0970f2a944db1b71db7e3d77331263',
];
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const snapshot = () => readFileSync(new URL('./clock-source.js', import.meta.url), 'utf8');

// Each replacement is unique and anchored to the fingerprinted compiled input.
export function buildClock(input = snapshot(), { test = false } = {}) {
  if (!NATIVE_HASHES.includes(sha256(input))) throw new Error('Unsupported native schedule artifact');
  let code = input;
  const replace = (before, after) => {
    if (code.split(before).length !== 2) throw new Error(`Ambiguous clock transform: ${before.slice(0, 80)}`);
    code = code.replace(before, after);
  };
  const errorsStart = code.indexOf('/** Error from malformed or transition-invalid durable Schedule data. */');
  const errorsEnd = code.indexOf('/**\n* Brand a raw task id', errorsStart);
  replace(code.slice(errorsStart, errorsEnd), 'import { ScheduleInputError, ScheduleLogError } from "@deepseek-ai/dsh-schedule";\n');
  replace('\trequested = false;\n\t/**', `\trequested = false;
  sources = new Map();
  sourceCursor = 0;
  registerTimedSource(ownerCtx, source) {
    if (this.stopping) throw new Error('Schedule runtime is stopping');
    if (!source || typeof source.id !== 'string' || !source.id.trim() || typeof source.nextAt !== 'function' || typeof source.runDue !== 'function') throw new TypeError('Invalid timed source');
    if (typeof ownerCtx?.effect !== 'function') throw new TypeError('Timed source needs an owner context');
    if (this.sources.has(source.id)) throw new Error('Duplicate timed source: ' + source.id);
    const entry = { source, controller: new AbortController(), blockedThrough: -Infinity, continuationAt: undefined, version: 0, failed: false, pending: undefined };
    this.sources.set(source.id, entry);
    let drain;
    const dispose = () => {
      if (drain) return drain;
      if (this.sources.get(source.id) === entry) this.sources.delete(source.id);
      entry.controller.abort();
      this.requestDrive();
      drain = Promise.resolve(entry.pending).then(() => undefined);
      return drain;
    };
    try { ownerCtx.effect(() => dispose); } catch (error) { void dispose(); throw error; }
    this.requestDrive();
    return {
      changed: () => {
        if (this.sources.get(source.id) !== entry) return;
        entry.version++;
        entry.failed = false;
        if (!entry.pending) { entry.blockedThrough = -Infinity; entry.continuationAt = undefined; }
        this.requestDrive();
      },
      dispose,
    };
  }
  sourceDeadline(entry) {
    if (this.sources.get(entry.source.id) !== entry || entry.failed) return;
    try {
      const at = entry.source.nextAt();
      if (at === undefined) return;
      if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) throw new TypeError('Invalid source deadline');
      if (at > entry.blockedThrough) return at;
      if (entry.continuationAt !== undefined) return Math.max(at, entry.continuationAt);
    } catch (error) {
      entry.failed = true;
      this.ctx.logger.warn('schedule: timed source nextAt failed: ' + String(error));
    }
  }
  async driveSources() {
    const entries = [...this.sources.values()];
    if (!entries.length) return;
    const offset = this.sourceCursor++ % entries.length;
    for (let i = 0; i < entries.length && !this.stopping; i++) {
      const entry = entries[(offset + i) % entries.length];
      const at = this.sourceDeadline(entry);
      const now = Date.now();
      if (at === undefined || at > now) continue;
      // Defer invocation until pending is installed, including synchronous reentry.
      const version = entry.version;
      entry.pending = Promise.resolve().then(async () => {
        if (this.stopping || this.sources.get(entry.source.id) !== entry) return;
        try {
          return await entry.source.runDue({ now, signal: entry.controller.signal, maxAdmissions: 32 });
        } catch (error) {
          entry.failed = true;
          this.ctx.logger.warn('schedule: timed source admission failed: ' + String(error));
        }
      });
      const result = await entry.pending;
      // Notifications while admission awaited must not be lost. Continuations
      // yield through the SAME native timer; unchanged no-progress sources stop.
      const invalidated = entry.version !== version;
      if (invalidated) entry.failed = false;
      // An old generation never mutates a replacement's suppression state.
      entry.pending = undefined;
      entry.blockedThrough = now;
      entry.continuationAt = result?.progressed === true || invalidated ? Date.now() + 25 : undefined;
    }
  }
  nextSourceAt() {
    let next;
    for (const entry of this.sources.values()) {
      const at = this.sourceDeadline(entry);
      if (at !== undefined) next = next === undefined ? at : Math.min(next, at);
    }
    return next;
  }
\t/**`);
  replace(`\t\t\t\t\tawait this.transact(async () => {
\t\t\t\t\t\tawait this.drive();
\t\t\t\t\t});`, `          const failed = await this.transact(() => this.drive());
          await this.driveSources();
          const sourceAt = this.nextSourceAt();
          await this.transact(() => this.armTimer(failed, sourceAt));`);
  replace('\t\tthis.stopping = true;\n\t\tthis.clearTimer();\n\t\tawait this.running?.catch(() => void 0);', `\t\tthis.stopping = true;
    const entries = [...this.sources.values()];
    this.sources.clear();
    for (const entry of entries) entry.controller.abort();
\t\tthis.clearTimer();
\t\tawait this.running?.catch(() => void 0);
    await Promise.all(entries.map(entry => entry.pending));`);
  replace('\t\tif (this.stopping) return;\n\t\tconst next = this.tasks().filter', `    return failed;
  }
  armTimer(failed = new Set(), sourceAt) {
    this.clearTimer();
\t\tif (this.stopping) return;
\t\tlet next = this.tasks().filter`);
  replace('\t\tif (next !== void 0) {\n\t\t\tthis.timer = setTimeout', `    if (sourceAt !== undefined) next = next === undefined ? sourceAt : Math.min(next, sourceAt);
\t\tif (next !== void 0) {
\t\t\tthis.timer = setTimeout`);
  replace('\t\tdeliveryLimits() {', `    // Host-only: deliberately absent from standard Remote decorators and schemas.
    registerTimedSource(ownerCtx, source) {
      if (this.stopping || !this.runtime) throw new Error('Schedule service is not ready');
      return this.runtime.registerTimedSource(ownerCtx, source);
    }
\t\tdeliveryLimits() {`);
  // JSON leaves three characters as they are that a reader may take for the end of a line. The session messenger escapes
  // them too; after this there is nothing left for it to escape.
  replace('const SCHEDULED_MESSAGE_FRAMING =', `const lineEndsEscaped = (text) => text.replace(/[\\u0085\\u2028\\u2029]/g, (end) => "\\\\u" + end.charCodeAt(0).toString(16).padStart(4, "0"));
const SCHEDULED_MESSAGE_FRAMING =`);
  const escaped = (first, last) => {
    const start = code.indexOf(first), end = code.indexOf(last, start) + last.length;
    if (start < 0 || end < last.length || code.indexOf(first, start + 1) >= 0) throw new Error(`Ambiguous clock text: ${first}`);
    const body = code.slice(start, end), from = body.indexOf('['), join = '].join("\\n")';
    if (body.split(join).length !== 2) throw new Error(`Ambiguous clock text: ${first}`);
    replace(body, body.slice(0, from) + 'lineEndsEscaped(' + body.slice(from).replace(join, join + ')'));
  };
  escaped('return [\n\t\t"[SCHEDULE REMINDER]",', '.join("\\n")');
  escaped('return [\n\t\t"[SCHEDULE REMINDER BATCH]",', '.join("\\n")');
  escaped('const text = [\n\t\t\t\t"[SCHEDULE CHANGE]",', '.join("\\n")');
  if (test) code += '\nexport { ScheduleRuntime as TestScheduleRuntime };\n';
  return code;
}

// Review the generated provider without writing another deployment artifact.
if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  if (process.argv[2] !== '--print') throw new Error('Usage: node build-clock.mjs --print');
  process.stdout.write(buildClock());
}

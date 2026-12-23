# Native schedule timer seam

This is a bounded local fork of `@deepseek-ai/dsh-schedule` **0.2.2-rc.5**.
`clock-source.js` is the byte-for-byte original compiled `lib/index.js`, SHA-256
`f06a57f6fd5d7b0d2666b4d1b1a27d96aa3035a66de40ad2fc9cef3eba580040`.
`LICENSE.upstream` is its original MIT license, SHA-256
`ebb4f09972aee8608be255debaf78451a68e95c290f55c240dec2ecfa16ea6be`.

## Supported core builds

The clock transforms the **installed** schedule file, not `clock-source.js`, which is only the review copy of the
first build below. It accepts exactly these files, never a pattern:

| Core build | `lib/index.js` (`NATIVE_HASHES`) | `lib/typert.host.js` (`NATIVE_FACE_HASHES`) |
|---|---|---|
| 0.2.2-rc.5 and workain builds up to 52 | `f06a57f6fd5d7b0d2666b4d1b1a27d96aa3035a66de40ad2fc9cef3eba580040` | `2ae54ae911cf1e454873f15c95c7e4162f21588703acdc6c7275847e5667f831` |
| workain build 53 (a task records who set it) | `c4a8ef73d5101b893fc2e7e2f48b8b92c310730313328a2fe8257ba75405e2fb` | `64af0dbf9c8e3b86827431ba328f89caef0970f2a944db1b71db7e3d77331263` |
| workain build 54 (a turn that only reminders started is recorded too) | `71079bfc843afd8bd7282784219df7f9f2914b57e9decf1b4c704de502b3a44c` | the same as build 53 |

The Remote face holds source line numbers, so almost every edit of `src/index.ts` changes both files; an edit of
another source file changes only the first. For a new
build, put both into `tests/fixtures/`, add their hashes in `build-clock.mjs`, copy the changed files to
`runtime-v030/`, and run the clock tests.

On any other build the clock does not start. dsh's own scheduler is disabled by this package, so **no scheduled task
runs**; the log then has one error that begins with `NO SCHEDULED TASK RUNS ON THIS HOST`. Stored tasks are kept.
Upstream: https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/schedule/schedule

Read-only input installation:
`@deepseek-ai/dsh-schedule/lib/index.js` from DSH 0.2.2-rc.5.
The original source extraction was read-only. Deployment uses the profile plugin manager; it does not create, enable or migrate user tasks, modify installed native files, or start a replacement server.

## Strict Remote face preservation

The original entry's removal withdraws its generated Typert contribution. Once an endpoint has had a strict definition, Gateway deliberately refuses permissive SRC fallback (`gateway/definition-unavailable`). The replacement now owns a registration of the exact canonical `@deepseek-ai/dsh-schedule/typert` manifest for its lifetime; its artifact is fingerprinted (see Supported core builds). Native argument/result schemas and endpoint/resource semantics are retained, not re-created. A real isolated Registry/Gateway/Peer/JSON-domain test verifies withdrawal, catalog RPC, input validation and remount, with no Session/model activation or storage mutation. A mount notification refreshes already-open failed catalogs.

## Bootstrap and deployment integration

The scheduler replacement entry is `clock-loader.js`. It injects `profileContext` and `typert`,
uses `createRequire(realpathSync(ctx.profileContext.installAnchor))` to locate the
original provider, then resolves dependencies from that provider's location. It
verifies the native version and compiled artifact hash, verifies fingerprints of
every direct runtime import, rewrites imports to canonical installed ESM file URLs, and imports the
transformed module through a data URL. It mounts precisely one inner native
provider using `ctx.plugin`; there is no patch to a private live object. Imports
reuse host Cordis, decorators, brands, time evaluators, and error classes. The
canonical original ScheduleInputError and ScheduleLogError are imported rather
than redefined. Transitive dependencies retain their installed package resolution.
Nothing scans node_modules recursively or falls back to companion dependencies.
Unsupported versions/artifacts fail before the inner provider is mounted.

`createRequire().resolve()` alone selects the wrong branch for three dual packages.
The loader explicitly validates their ordered root export maps and selects these
pinned import targets (SHA-256):

| Package | ESM entry | SHA-256 |
| --- | --- | --- |
| `@deepseek-ai/schemastery` | `lib/index.mjs` | `cfcbe46c7416bdb35ce891c252152bbf519e08199bede5930dd7cb880c65f1ef` |
| `@js-temporal/polyfill` | `dist/index.esm.js` | `21f067c54fa5f532f20a8e85e3d2401a3ae1cf60d85fafea6502f621dc93b167` |
| `zod` | `index.js` | `32e7efd49a94a765f6d10a1a0a3c02c50c246def17c80c6f0225f85525d98505` |

All other pinned entries, including Cordis and the `dsh-llm/brand` subpath, must
retain their ordered `types`/`default` export shape; the loader selects `default`.
This is a bounded resolver for the inspected installation, not a general package
exports implementation. It does not support custom Node conditions such as
`--conditions=@zod/source`, `--conditions=types`, or alternate symlink semantics.
The polyfill's unexported manifest is read relative to its resolved require entry;
the require entry itself is never imported by the production loader.

The integrating bundle owner must disable the existing Loader row by ID `schedule`
and its **asserted original name**, then insert exactly one replacement loader row
and the companion plugin. Loader name override is an assertion, never a rename.
This implementation does not edit those rows. Native web-app config is absent;
there is no schedule override in the profile patch. Forward the existing effective
configuration to this loader's row when applicable. The loader forwards the config
object unchanged to the native provider; its original Config and constructor
preserve defaults: deliveryHistoryDays=30, deliveryHistoryRecords=200,
newSessionIntervalSeconds=60. No hardcoded effective values replace user settings.

The native storage domain, schema version, RPC methods, standard decorator output,
native task union, and wire types are unchanged. The copied provider's domain
descriptor is structurally identical; it is a new object and must be the only
mounted native domain owner. The companion must store extended records separately.
Use a controlled restart for deployment and rollback. Rollback selects the
original native provider and removes the companion/replacement rows; retain both
stores. Verify final Loader composition and inactive live task inventory before
any separately authorized deployment. The reported 218 existing records were not
read or hashed here, so preservation on a real restart remains unverified.

## Host contract

Import `clock-types.d.ts` for host declaration augmentation; it adds no Remote API.
After native service initialization:

```js
const registration = ctx.schedule.registerTimedSource(ownerCtx, {
  id: 'extended-schedules',
  nextAt: () => cachedEarliestEligibleEpochMs,
  async runDue({ now, signal, maxAdmissions }) {
    // Recheck eligibility and durably reserve at most maxAdmissions occurrences.
    // Launch execution under companion ownership and return after admission.
  },
});
// After durable eligibility changes or asynchronous execution settlement:
registration.changed();
// Explicit unload; also registered automatically with ownerCtx.effect:
await registration.dispose();
```

IDs are unique per runtime. nextAt must be cheap, synchronous, side-effect-free,
and return undefined or a finite epoch within JavaScript's Date range. Sources
run outside the management FIFO and may await native management methods. Each due
source receives one admission turn with maxAdmissions=32, with rotating order.
Native delivery/batching/history is unchanged and runs before source admission.
The final native transaction rereads task state, retains failed native dispatch
exclusions, and arms one timer for min(native deadline, eligible source deadline).
The original requestDrive coalescing/finalizer lost-wakeup protection is retained.
No timer exists in a companion plugin.

A throwing nextAt/runDue suppresses that source until changed(). A callback may
return `{progressed:true}` after durable partial admission. Remaining overdue
obligations then continue after 25ms through the same native timer, including when
model/context work has not settled. Notifications received while admission awaits
are versioned and preserved with the same bounded continuation. Successful callbacks
with neither progress nor invalidation suppress unchanged overdue timestamps,
preventing busy loops. Future deadlines remain eligible. This seam does not replay
unknown admissions or claim exactly-once external execution.

Unregister first deletes eligibility, then aborts, then drains the in-flight
callback. ID reuse creates a new generation; old changed/dispose/completion cannot
modify the replacement. Runtime shutdown removes all eligibility and aborts all
sources before draining drive work, after which native service cleanup drains its
management/notification queues and closes storage.

Cancellation is cooperative. A callback that ignores abort or awaits model
completion can stall this sequential clock and shutdown. Never await your own
registration.dispose() or scheduler shutdown from inside your callback; that would
await your own drain. Disposal cannot undo an already committed admission. Native
backlogs retain native all-due batching semantics, so there is no hard external
latency bound. maxAdmissions is a source contract, not enforcement against hostile
or non-cooperative plugin code.

## Reproduction, review, and tests

No compiler or dependency installation is needed. Standard native decorator
helpers, initializers and remote method bodies remain compiled exactly as shipped.
`buildClock()` checks the full original fingerprint and every textual anchor for
uniqueness. `node build-clock.mjs --print` prints the patched provider. Review with:

```sh
node build-clock.mjs --print > /tmp/clock-generated.js
diff -u clock-source.js /tmp/clock-generated.js
node --test tests/clock.test.mjs
node --test --test-isolation=none tests/clock.test.mjs
node tests/clock.test.mjs
```

Set CLOCK_INSTALL_ANCHOR to another **matching** installed package.json for tests.
The default is the actual local installation anchor above. Both production and
fixture imports use the same canonical resolver and validation. The test-only
factory option `loadClockModule(anchor, {test:true})` exposes TestScheduleRuntime;
the production module exports exactly the native export names and has no runtime
export or Remote seam. Tests exercise isolated in-memory tasks and mocked host
services, including real native delivery/framing/history logic. No model executes.
All nine existing cases are retained. An additional regression checks every
rewritten entry against the expected installed ESM target and compares the
replacement with the imported **original** native provider: `weeklyTime()` returns
the identical `Temporal.PlainTime` constructor, Config shares the ESM Schemastery
prototype, and the public task `valueSchema` shares its Zod constructor/prototype.
Config's public `.constructor` equality is also checked, but it is merely
`Function`; its schema prototype is the meaningful identity check. Zod's
`instanceof` accepts traits across copies, so constructor/prototype comparisons
also distinguish the require branch. The regression imports CommonJS counterparts
only as negative controls. Direct execution and `--test-isolation=none` report all
twelve cases individually.

The copied compiled input contains no source map reference. No misleading map is
emitted for the patched data URL; runtime stack traces therefore refer to generated
code. Installed `src/runtime.ts`, `src/index.ts`, and `lib/index.js` are provenance
references, not editable build inputs. Line-level source mapping and full host
restart/transport/browser integration verification remain outside this bounded
implementation. The following delta is generated from the pinned input; URL
rewrites are machine-specific and are performed only in memory by the loader.

## Generated source delta

```diff
--- clock-source.js
+++ clock-generated.js
@@ -22,35 +22,7 @@
 /** Maximum stored task title length. */
 const MAX_TITLE_LENGTH = 120;
 const LOCAL_CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?$/;
-/** Error from malformed or transition-invalid durable Schedule data. */
-var ScheduleLogError = class extends Error {
-	/** Stable machine-readable error code. */
-	code = "corrupt_schedule_log";
-	/**
-	* Construct a durable-log failure.
-	* @param message - Package-specific violated invariant.
-	*/
-	constructor(message) {
-		super(message);
-		this.name = "ScheduleLogError";
-	}
-};
-/** Error from a model-supplied Schedule rule or target Session that cannot become a record. */
-var ScheduleInputError = class extends Error {
-	/** Stable public Schedule input code. */
-	code;
-	/**
-	* Construct a stable input failure.
-	* @param code - Public Schedule error discriminator.
-	* @param message - Stable public diagnostic.
-	* @param options - Optional contained implementation cause.
-	*/
-	constructor(code, message, options) {
-		super(message, options);
-		this.name = "ScheduleInputError";
-		this.code = code;
-	}
-};
+import { ScheduleInputError, ScheduleLogError } from "@deepseek-ai/dsh-schedule";
 /**
 * Brand a raw task id without changing its runtime value.
 * @param value - Raw task id.
@@ -1121,6 +1093,89 @@
 	executing = /* @__PURE__ */ new Set();
 	stopping = false;
 	requested = false;
+  sources = new Map();
+  sourceCursor = 0;
+  registerTimedSource(ownerCtx, source) {
+    if (this.stopping) throw new Error('Schedule runtime is stopping');
+    if (!source || typeof source.id !== 'string' || !source.id.trim() || typeof source.nextAt !== 'function' || typeof source.runDue !== 'function') throw new TypeError('Invalid timed source');
+    if (typeof ownerCtx?.effect !== 'function') throw new TypeError('Timed source needs an owner context');
+    if (this.sources.has(source.id)) throw new Error('Duplicate timed source: ' + source.id);
+    const entry = { source, controller: new AbortController(), blockedThrough: -Infinity, continuationAt: undefined, version: 0, failed: false, pending: undefined };
+    this.sources.set(source.id, entry);
+    let drain;
+    const dispose = () => {
+      if (drain) return drain;
+      if (this.sources.get(source.id) === entry) this.sources.delete(source.id);
+      entry.controller.abort();
+      this.requestDrive();
+      drain = Promise.resolve(entry.pending).then(() => undefined);
+      return drain;
+    };
+    try { ownerCtx.effect(() => dispose); } catch (error) { void dispose(); throw error; }
+    this.requestDrive();
+    return {
+      changed: () => {
+        if (this.sources.get(source.id) !== entry) return;
+        entry.version++;
+        entry.failed = false;
+        if (!entry.pending) { entry.blockedThrough = -Infinity; entry.continuationAt = undefined; }
+        this.requestDrive();
+      },
+      dispose,
+    };
+  }
+  sourceDeadline(entry) {
+    if (this.sources.get(entry.source.id) !== entry || entry.failed) return;
+    try {
+      const at = entry.source.nextAt();
+      if (at === undefined) return;
+      if (!Number.isFinite(at) || Math.abs(at) > 8.64e15) throw new TypeError('Invalid source deadline');
+      if (at > entry.blockedThrough) return at;
+      if (entry.continuationAt !== undefined) return Math.max(at, entry.continuationAt);
+    } catch (error) {
+      entry.failed = true;
+      this.ctx.logger.warn('schedule: timed source nextAt failed: ' + String(error));
+    }
+  }
+  async driveSources() {
+    const entries = [...this.sources.values()];
+    if (!entries.length) return;
+    const offset = this.sourceCursor++ % entries.length;
+    for (let i = 0; i < entries.length && !this.stopping; i++) {
+      const entry = entries[(offset + i) % entries.length];
+      const at = this.sourceDeadline(entry);
+      const now = Date.now();
+      if (at === undefined || at > now) continue;
+      // Defer invocation until pending is installed, including synchronous reentry.
+      const version = entry.version;
+      entry.pending = Promise.resolve().then(async () => {
+        if (this.stopping || this.sources.get(entry.source.id) !== entry) return;
+        try {
+          return await entry.source.runDue({ now, signal: entry.controller.signal, maxAdmissions: 32 });
+        } catch (error) {
+          entry.failed = true;
+          this.ctx.logger.warn('schedule: timed source admission failed: ' + String(error));
+        }
+      });
+      const result = await entry.pending;
+      // Notifications while admission awaited must not be lost. Continuations
+      // yield through the SAME native timer; unchanged no-progress sources stop.
+      const invalidated = entry.version !== version;
+      if (invalidated) entry.failed = false;
+      // An old generation never mutates a replacement's suppression state.
+      entry.pending = undefined;
+      entry.blockedThrough = now;
+      entry.continuationAt = result?.progressed === true || invalidated ? Date.now() + 25 : undefined;
+    }
+  }
+  nextSourceAt() {
+    let next;
+    for (const entry of this.sources.values()) {
+      const at = this.sourceDeadline(entry);
+      if (at !== undefined) next = next === undefined ? at : Math.min(next, at);
+    }
+    return next;
+  }
 	/**
 	* @param ctx - Host services used to resume and enqueue.
 	* @param tasks - Current durable tasks.
@@ -1153,9 +1208,10 @@
 			run = this.ctx.agents.withoutInitiator(async () => {
 				while (this.requested && !this.stopping) {
 					this.requested = false;
-					await this.transact(async () => {
-						await this.drive();
-					});
+          const failed = await this.transact(() => this.drive());
+          await this.driveSources();
+          const sourceAt = this.nextSourceAt();
+          await this.transact(() => this.armTimer(failed, sourceAt));
 				}
 			});
 		} catch (error) {
@@ -1175,8 +1231,12 @@
 	/** Stop the timer and drain an accepted delivery before storage closes. */
 	async dispose() {
 		this.stopping = true;
+    const entries = [...this.sources.values()];
+    this.sources.clear();
+    for (const entry of entries) entry.controller.abort();
 		this.clearTimer();
 		await this.running?.catch(() => void 0);
+    await Promise.all(entries.map(entry => entry.pending));
 	}
 	/**
 	* Queue one manual execution without consuming or moving its scheduled occurrence.
@@ -1255,11 +1315,16 @@
 			for (const member of group) handled.add(member.record.id);
 			for (const id of await this.deliverDue(group, session !== void 0)) failed.add(id);
 		}
+    return failed;
+  }
+  armTimer(failed = new Set(), sourceAt) {
+    this.clearTimer();
 		if (this.stopping) return;
-		const next = this.tasks().filter((task) => task.status === "active" && !failed.has(task.record.id) && !this.executing.has(task.record.id)).reduce((at, task) => {
+		let next = this.tasks().filter((task) => task.status === "active" && !failed.has(task.record.id) && !this.executing.has(task.record.id)).reduce((at, task) => {
 			const target = Math.max(Date.parse(task.record.scheduledAt), this.nextAdmissionAt(task));
 			return at === void 0 ? target : Math.min(at, target);
 		}, void 0);
+    if (sourceAt !== undefined) next = next === undefined ? sourceAt : Math.min(next, sourceAt);
 		if (next !== void 0) {
 			this.timer = setTimeout(() => {
 				this.timer = void 0;
@@ -2204,6 +2269,11 @@
 		/** Read effective delivery limits without loading or activating a task.
 		* @returns The configured minimum spacing between deliveries that each create a Session, in seconds.
 		*/
+    // Host-only: deliberately absent from standard Remote decorators and schemas.
+    registerTimedSource(ownerCtx, source) {
+      if (this.stopping || !this.runtime) throw new Error('Schedule service is not ready');
+      return this.runtime.registerTimedSource(ownerCtx, source);
+    }
 		deliveryLimits() {
 			return { newSessionIntervalSeconds: this.limits.newSessionIntervalMs / 1e3 };
 		}
```

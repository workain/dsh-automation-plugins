# Executor integration report

Owned implementation files: `executors.js`, `context.js`, `policies.js`, and
`tests/executors.test.mjs`. No engine, clock, schema, UI, profile, installed
package, live task, or secret was changed. No dependency installation, network
request, or model start was performed.

## Exact exported interface

```js
createExecutors(ctx, deps) // => { preflight, collectContext, start, close }
await preflight(job, signal) // validates; no scheduled input delivered
await collectContext(job, signal)
// { text, watermarks: { [id]: { throughSeq, lastUserSeq, lastAssistantSeq, createdAt } },
//   cursorBySession: { [id]: seq } }
await start(job, reservedRun, capturedContext, signal, attribution)
// { sessionId, messageId?, completion: Promise<{ output, reason, usage?, diagnostic? }>,
//   cancel: async () => ({ disposition }) }
await close()
```

`reservedRun.id` is required. The engine reserves durably before calling start.
No state-description adapter or other exported executor methods were added.
The three other modules export implementation helpers only.

## Host dependencies (integration additions)

Contract dependencies remain `createUserMessage`, `freezeMessage`,
`assertScope(job, sessionId, signal)`, `recordUpdate(runId, patch)`,
`guardOf(runId)` (the check of the setters' rights, `readers.js`), and
`requestChanged()`. The last four are required at construction.
Canonical message functions and `installModelSelection` may be passed directly;
otherwise they are imported using Node `createRequire` rooted at the trusted
absolute `ctx.profileContext.installAnchor`. The installed **main** LLM export
is used: this installation advertises an unmaterialized `llm/message` subpath.
No profile directory is searched and no duplicate framework implementation is
loaded. These functions and Host services must come from the same installation.

Additional dependencies are deliberately explicit and fail closed:

| Dependency | Required behavior |
| --- | --- |
| `assertAdmission(job, sessionId, signal)` | Validate exact identity/creation time, workspace/verified ancestry, session origin and archive state before each admission/read. Reject inappropriate subagent-owned existing roots. The binding below must preserve archive/ancestry checks at pre-step time, including changes after preflight. Newly reserved scheduler identities must be admitted through the engine's owned-session membership bookkeeping. |
| `workerReady(job, signal)` | Return `{tools:true,maxSteps:true,maxOutputTokens:true,preStepGates:true}` only if the host can actually enforce each condition. Existing roots additionally require `scheduledTurn:true`. Unsupported/absent flags reject before input. |
| `bindWorker(agent, run, job, context, policy)` | Install restrictions and worker-tool bindings; return `{dispose():void\|Promise<void>}`. The fifth argument is described below. Setup failures must roll back partial hook resources. No input may be driven inside this hook. |
| `resolveAgent(sessionId, signal)` | Ordinary-session controller adapter returning its native `{agent}` / `{error}` result, e.g. `ApiSessionAgentController.resolveAgent`. Preserve its ordinary-session ownership and cold-resume gates. The executor checks both Agent and Session IDs. Never implement this by blindly returning a subagent from the registry. |
| `readModelPolicy(parent, job, signal)` | Return `{enabled:boolean,routes?:[{provider,model}]}` from the **actual configured selection-enabled setting** and the registered `subagentModelSelectionPolicy` projection, read with the native `subagentModelSelectionPolicy(handle,parent.session)` semantics. Do not derive authorization from job text or provider catalogs. Missing projection state means absent routes, not unrestricted selection. Required for owned routes. |
| `resolveCwd(job, parent, signal)` | Canonicalize and authorize an absolute cwd independently of permissions; required for owned routes. It must preserve approved directory boundaries and must not infer permission from cwd alone. |
| `getOwnedSession(job, signal)` | Required for `new_once`; return persisted `{sessionId,agentPreset,cwd,createdAt}` or `undefined`. Read prior durable `ownedSession` run patches. Within one module lifetime a cached descriptor is also retained. `new` always allocates a fresh identity. |
| `assertOwnedSession(job, descriptor, signal)` | Required on reuse. Verify exclusive scheduler ownership, exact creation time, ordinary origin, archive/lineage, approved cwd and recorded preset; reject foreign/pending work and conflicting live owners. A changed preset or cwd is rejected, requiring a separately created session. |
| `sessionFacts(job, sessionId, signal)` | Optional plain JSON authorized runtime facts, e.g. actual status, inbox summary, goal and recent turn error. Read only through trusted host services; no prompts or model calls. Source scope/admission is checked first. Absence/undefined leaves message-only capture valid. Facts consume the same global event/character budgets and are labeled UNTRUSTED; they confer no action authority. |
| `maxDepth` | Optional configured absolute child depth cap; default `1`, validated by native `resolveMaxDepth`. |
| `installModelSelection(agentCtx)` | Optional canonical function dependency; otherwise imported from the trusted installation's `dsh-agent` main export. |

The executor uses `ctx.agents`, `ctx.agentPresets`, `ctx.llm`, `ctx.subagents`,
`ctx.sessionQuery`, and the public `ctx.on` event bus. `ctx` must be the
persistent host owner, independent of an initiating agent's disposal. A temporary
`withoutInitiator()` scope alone does not provide resource ownership.

The fifth `bindWorker` argument contains:

```js
{
  scope: 'scheduled-turn' | 'owned', runId,
  tools: ['extended_schedule_read_context', 'extended_schedule_action'],
  actions: job.actions ?? ['report'], maxSteps, maxOutputTokens, context,
  sessionId, messageId?,
  // native child only:
  initialSource: 'user', admission: 'native-initial'
}
```

The first four hook arguments match the requested integration seam exactly.
The added fifth argument provides the identified message before input for roots.
Bindings must constrain schema visibility **and execution**, including locally
mounted preset tools, PTC/code transport, descendant creation, filesystem/network
capabilities, model/lifecycle/scheduling mutations, and alternate tool registries.
The two worker tools expose only captured authorized facts/targets and proposals
for engine-controlled report/ping/correct actions. A report-only worker does not
receive arbitrary write tools. Bindings must preserve user authority: human
steering supersedes scheduled actions/restrictions and cannot grant job-control
authority to the worker. The engine remains responsible for action freshness,
identity/archive/activity/approval/input/cooldown checks and receipt idempotency.

Native `agent.ctx.tools.restrict()` alone is insufficient: it masks global tools
but exempts the scope's own registrations. A stronger owner/default preset must
never expand the host envelope. `workerReady` must reject unless the binding
actually covers all capabilities. This module supplies the fail-closed seam;
it does not claim these host policies are already installed by the native API.

For existing roots, restrictions and output/step caps must match **only** this
message's identified scheduled turn, with a claim-based association available
before pre-step. Never apply a global temporary restriction to a shared Agent.
If the installed host cannot support that, return `scheduledTurn:false` and the
executor rejects the job. Owned root setup runs canonical model-selection
installation, mounts the exact approved preset, selects the explicit route
(without the user-default-mutating controller endpoint), then awaits binding
before factory publication. For child startup the reserved string SessionId is
matched in an awaited `agent/created` listener and bound before native input.
No unsupported child `setup` or `toolFilter` options are sent.

## Execution, updates and lifetime

Existing roots enqueue a canonical identified message with source
`{kind:'extended-schedule',scheduleId,runId,targetSessionId,setBy,settersUnknown?}`.
`setBy` and `settersUnknown` come from `attribution` (see `setters.js`); without
that argument the source says `record-lost`. No model selection is performed. Observers are installed before delivery and require the exact
Agent, matching `agent/inbox/claimed` message ID and its turn's `turn/end` event.
Native turn reasons are preserved verbatim as objects (`{kind:'completed'}`,
`{kind:'error',error:...}`, `{kind:'aborted',reason:...}`, etc.), including all
failure/cancellation detail. Synthetic discard/disposal reasons use
`{kind:'discarded'}` / `{kind:'disposed'}`. Discard and Agent disposal settle as well; no user/message event is required,
so pre-step rejection is handled. Output is collected only inside that turn.
`whenIdle()` is never used for message completion.

Owned roots retain exact AgentHandles. `new_once` reuses verified identities with
`agents.resume`, rather than the controller's blank-session create/reuse API.
It explicitly selects the scheduled route because persisted selection overrides
factory options. Handles are released after settlement; reusable identities and
history persist. Every binding exists before the first model step.

Children use exactly `startActivation({provider:'spawn',parent,childId,label,
prompt,agentOptions,cwd,maxDepth,delivery:'caller',signal})`. Only fresh local
spawn with route/depth support is accepted. A cold ordinary parent is resolved through the trusted controller, with no
input delivered merely to preflight. The resulting exact live parent and provider
object are rechecked after asynchronous route resolution and before admission.
Route authorization mirrors tool-subagent: selection must be enabled; an exact
recorded allowlist is enforced; absent policy permits only the parent's effective
request route; explicit provider/model are mandatory; omitted effort uses the
selected model's default. `resolveCallConfig` validates the effective route and
effort without a fallback. Host pre-step gates must also cover registration or
policy changes after preflight; native preflight does not pin later adapters.

Native child initial input **hardcodes source `{kind:'user'}`**. There is no
source override, so the child's message does not say who set the job. The prompt explicitly labels scheduler automation, the label
begins `Scheduled:`, and the durable admitting patch records
`initialSource:'user'`. This is a truthful limitation, not source impersonation.
The receipt's child completion is the exact **activation result**, potentially
including further admitted child turns; it is not a claim of exact initial-child
message completion. Caller delivery prevents duplicate native settlement notices.
The managed result is unwrapped using its native `{output:ContentBlock[],
stopReason,diagnostic?}` contract; `stopReason` is a string, distinct from root
turn reason objects. Diagnostic failure detail is retained. Rejected capture
promises still release the exact activation and binding. This module does not
send parent reports or enqueue parent input. The controller may cold-resume a
parent to resolve its ordinary Agent identity.

Durable patches are additive: `{sessionId,messageId?,phase:'admitting',
initialSource?}` before the external delivery boundary, plus
`{sessionId,ownedSession:{sessionId,agentPreset,cwd,createdAt}}` for owned roots.
The engine must persist and reconcile all these fields, including child
`initialSource`, root `messageId`, and the complete `ownedSession` descriptor.
Captured `watermarks` and `cursorBySession` retain their existing return shapes;
the engine owns their durable capture/checkpoint policy. A delivery-boundary error
has `error.executionUnknown=true`; a root followup throw also carries
`error.receipt` so the matched message can still be observed/cancelled. Unknown
admissions must never automatically retry. Native activation errors after the
start call begins are conservatively marked unknown even if admission cannot be
proven. Cleanup errors are attached as `error.cleanupError` when start fails.

Cancellation dispositions are `removed-pending`, `cannot-cancel-safely`,
`already-settled`, or `cancelled-owned`. Existing roots remove only the specific
pending message. A claimed shared message retains its observer/binding and
completion lease until the actual turn ends; no blanket `agent.cancel` occurs.
Owned cancellation disposes only the retained handle/activation, idempotently.
Activation disposal does not imply recursive descendant cancellation; nested
spawn must be blocked by the host envelope unless separately owned/tracked.

`close()` aborts and drains starts, then cancels receipts. Claimed shared work
continues safely with its observer/binding retained until settlement; the host
must preserve that observer owner and active lease while draining/unloading.
Close errors aggregate rejected cancellation/disposal operations. Receipt
completion releases bindings and calls `requestChanged()`. Startup signals own
startup; after return the engine uses `cancel()` for deadlines. There is no job
timer here: the root engine/shared clock owns request deadlines.

## Context and limits

Context uses `sessionQuery.observeSession(...,{projectionMode:'none'})` for an
exact header/cursor lease and `filterEvents` for current semantic user/assistant
documents. It never reads `Session.events`, observation event arrays, or
`snapshotEvents`. A second observation rejects changed cuts. Every source passes
scope/admission checks; observation leases release in `finally`.

The attachment has at most `maxEvents` total message excerpts plus runtime-fact
records and `maxChars` total JS characters, including every UNTRUSTED label,
`> ` line mark, fact and omission/truncation marker. Bounds are validated at 1–100 events and
1,000–24,000 characters; fan-out is limited to 100 IDs. Slots are distributed
round-robin across targets and characters are shared equally across targets
with slots. If attribution itself cannot fit a target's share, it is deferred
without advancing its message cursor; the global omission marker explains
unrendered targets/entries. Very small budgets may defer all target bodies.

First capture (cursor absent / `-1`) selects the latest messages in each target's
allocated slots and explicitly marks the number of older messages intentionally
omitted. Subsequent captures consume messages after the saved cursor in ascending
order and mark later deferred messages. Facts share slots with excerpts when
space permits. Every excerpt carries session, sequence and type attribution.
Oversized bodies receive an explicit truncation marker: their remaining tails
are **intentionally omitted**, and that document's cursor advances. A document
that cannot fit attribution plus its truncation marker is never consumed. This
policy prevents repeatedly rereading an oversized document while making the lost
tail explicit; it is not lossless pagination. Cursors advance through the cut
only after all pending message documents are consumed (or intentionally omitted).
All initial leases remain held until every source/fact read and exact-cut recheck
finishes, so mutations in an earlier source during a later target's read reject.

Watermarks include the full captured cut and current user/assistant
sequence metadata. `lastUserSeq` counts synthetic user-role messages too; it is
conservative and is **not** a verified latest-human revision. The engine must
use its own human-revision/progress projections for action authorization.

The installed semantic filter API can internally prepare/scan the complete log
and returns all matching semantic documents; the **attachment** is bounded,
not the runtime's preparation cost. Existing and reused sessions retain their
own history, so a bounded attachment is not a bound on total model context.
Native full-history fork is deliberately unsupported.

Output is capped at 24,000 JS characters; root usage sums numeric accounting
fields when present. Native activation results expose no usage field. Limits
validate the contract's ranges. Only `existing` allows an explicit
`limits.maxOutputTokens:null`: inherit the root's current output controls, with
no request/model override. Omitted/undefined is invalid; owned roots and children
require a finite integer cap. Bindings must interpret null as inheritance, never
as disabling controls. Finite `maxOutputTokens` for owned execution becomes native per-request
`maxTokens` plus the required host output cap; `maxSteps` requires host policy.
Neither establishes a total currency/token/cost hard cap. Total cost budgets,
atomic claimed-message cancellation, per-message model changes for shared
roots, bounded reused total history, and offline durable report delivery are
not supplied by these native APIs.

## Verification

Executed only executor-owned tests:

```sh
node --test --test-isolation=none tests/executors.test.mjs
```

All tests passed. Tests cover all execution modes, exact-message observation,
pre-step rejection, output bounds, pending/claimed cancellation, route allowlists
and absent-policy defaults, factory setup order, preset/cwd reuse gates, native
managed activation options/child identity, provider replacement, abort/unknown
admission cleanup, context bounds/incremental cursors/cut changes, and canonical
installed message + pure Session APIs. Source-backed tests import installed core
exports, use the actual in-memory Session and SessionQueryEngine services, and
reject a real concurrent append; they start no Agents or
models. Mock policy hooks verify ordering and fail-closed behavior, not deployed
host enforcement. Live host integration remains the engine owner's work.

Installed source anchor inspected:
the DSH 0.2.2-rc.5 installation.
Relevant source contracts: `dsh-agent/src/index.ts` (create/resume/setup/handles),
`runtime-types.ts` (claim/discard/created), `dsh-subagent/src/types.ts`
(activation/childId), `dsh-tool-subagent/src/model-selection.ts`,
`model-selection-state.ts`, and `index.ts` (policy/route preflight sequence),
`dsh-session-query/src/index.ts` and `observation.ts` (public reads/leases), and
`dsh-tools/src/index.ts` (scope-local restrictions limitation).

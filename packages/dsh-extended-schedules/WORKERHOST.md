`worker-host.js` exports `createWorkerHost(ctx, deps)` and returns exactly these
adapter hooks: `assertAdmission`, `workerReady`, `bindWorker`, `resolveAgent`,
`readModelPolicy`, `resolveCwd`, `getOwnedSession`, `assertOwnedSession`, `models`,
and `close`. It edits no engine, executor, policy, schema, installation, or profile
files. `ctx` must be a persistent Host owner.

Dependencies are `{engine, authority, jobs, runs, policyProjection, native}` as in
WORKERHOST-CONTRACT.md. Construction requires `engine.supersede`; the lead must
supply the durable operation that supersedes scheduled authority without cancelling
human work. `engine.recordUpdate` must persist `sessionId` as `executorSessionId`
and the exact `ownedSession` descriptor. The model projection must be registered
under native `subagentModelSelectionPolicy`, state version 1, with array/null
state. The host reads that handle and never creates a separate policy store.
`jobs` and `runs` expose `entries()`. `native` may provide canonical `Context`,
`ToolsService`, and `scopeOf`; missing imports resolve only through the trusted
absolute `ctx.profileContext.installAnchor`.

For shared roots the binding remains inactive until the exact scheduled message
is claimed. It validates the scheduler source identity, restricts the actual
Agent-scoped registry to the two global helper definitions, and installs a native
monotonic guard. The guard also denies scoped additions and helper shadowing;
a permissive pre-execute waterfall cannot override it. Locally registered
capabilities that survive native `restrict()` cause step rejection. The ordinary
controller supplies root resolution and its native ownership/cold-resume gates.
Bindings never blindly resolve arbitrary registry Agents.

All listeners, guards, and restrictions are registered through `agent.ctx`, so
unloading the constructing plugin does not remove protection from a claimed
shared turn. A direct human claim in the same turn restores tools immediately,
disables worker actions, and calls `engine.supersede`. A human claimed earlier
in the same batch has the same effect. A native child's
prompt is written by dsh as a user message under an id that is known only after
it was sent. So it carries a one-time secret (`prompts.js`), and only a message
whose whole text equals it is the run's admitted initial automation. Any other
user claim supersedes it, before or after, also one that quotes the prompt;
messages of dsh or of other agents have their own source and do not. No Agent
cancellation occurs here. Matching shared turn-end removes the binding. Owned
turn-end restores tools and disables actions but retains a gate rejecting later
automated turns until the executor releases its binding; direct human steering
continues normally. Agent disposal and explicit binding disposal are idempotent.
`close()` disposes unclaimed bindings and retains claimed Agent-owned hooks until
settlement/disposal. Call executor close/cancellation before host close.

Before requests, the host checks run revision/abort/ownership, exact published
Agent and session incarnation, workspace incarnation, archive state, and native
catalog/header ancestry including intermediate ancestors. Owned explicit routes
are authorized by the exact provider/model selection in a human-authored job,
validated against the registered adapter and native resolveCallConfig. Every
pre-step remains pinned to that stored route. The native subagent allowlist is
not changed or used as the scheduler's catalog. models() uses the full native
listProviders/listModels directory, preserves IDs and display names, and never
activates an owner merely to browse the catalog. Automated/relay turns cannot
create or expand jobs, and workers cannot change their route.

The step counter counts entered model steps, rejecting before the next request
once the job limit is reached. Human supersession bypasses that counter.
`maxOutputTokens:null` explicitly inherits existing-root controls. Finite caps
require known explicit native controls no larger than the requested cap, both in
factory options and any saved request header. Saved adapter-derived maxTokens
are rejected because they can be re-resolved. This deliberately checks both
possible states of the native loop's private `requestHeaderLogged` boundary.
Owned roots/children require finite factory caps; resume cannot silently accept
an unbounded saved header. The host never mutates Agent options and never adds
the deprecated per-request listener.

`new` always creates a fresh identity. Only `new_once` reads `job.reusedSessionId`
and matching previous durable `run.ownedSession` descriptors. Reuse requires
exact timestamp/preset/cwd, ordinary unseeded origin, no foreign job/run owner,
no live binding/activity, empty live and projected durable inboxes, and a closed
projected turn. Missing projections reject reuse. Cwd authorization uses the
owner's exact authoritative canonical workspace directory, independently of tool
permissions. Owned ordinary setup records the descriptor against the reserved
run and attaches that exact session using `resolveByPath(cwd).attachSession(id)`
before ordinary admission. Native children are never attached as ordinary
workspace members; their reserved execution ID, origin, direct parent, and
subsequent catalog ancestry are checked.

The installed source anchor inspected was
the DSH 0.2.2-rc.5 installation.
Relevant bounded source reads were `dsh-tools/src/index.ts` (restrict, resolve,
schemas, guard, executor selection), `dsh-agent-loop/src/agent.ts` and `inbox.ts`
(claim-before-assembly, pre-step, output controls), `dsh-agent/src/runtime-types.ts`
and `dispatch.ts`, `dsh-tool-subagent/src/index.ts` and
`model-selection-state.ts`, `dsh-subagent/src/list-children.ts` and `types.ts`,
`dsh-api-session-controller/src/agent.ts`, `dsh-workspace/src/entity.ts` and
`index.ts`, `dsh-agent-preset-registry/src/index.ts`, the native/PTC executor `describe`
methods, and Cordis service/scope
contracts. Standard native preset generations are ancestor scopes, so their
tools are masked by the Agent restriction. Own-scope additions and alternate
Tools/SystemPrompt isolation fail closed.

Remaining source limits are precise:

- Native `restrict()` cannot hide the Agent's own registered tools. Such presets
  are rejected before a model request; the monotonic guard still denies their
  dispatch. Helpers must be globally registered, without Agent-local shadowing.
- Native pre-step receives no copy of the already assembled schema list. The
  adapter checks actual registry schemas and performs a public prompt assembly
  probe before allowing the step. This rejects native PTC `run_code` presentation
  and ordinary extra schema providers. Supported compositions use the standard
  deterministic native presentation providers. Arbitrary stateful schema
  providers that return different schemas between assemblies are unsupported;
  this API does not prove isolation against hostile same-process plugins.
  The probe also means prompt providers run an extra time per scheduled step.
- Native child initial input hardcodes user source, with no scheduler override.
  Child admission trusts the executor's awaited created-listener seam for the
  first claim; no live child activation was started during verification.
- Native caps bound each request's output. They do not bound aggregate tokens,
  money, retained session history, or retries within a step. Trusted deployment
  request middleware can still change controls; no listener introspection or
  private runtime patching is attempted. Finite-cap deployments must preserve
  native factory/saved controls.
- The executor supplies the reserved ordinary session ID via the binding policy;
  it is checked against the Agent and any already-recorded execution ID. The
  host persists it before attaching. Engine admission and helper actions remain
  responsible for durable freshness, approval, target authorization, cooldown,
  receipts, and membership bookkeeping. Attachment cannot be rolled back by
  this module if later setup fails; no model input has been delivered then.
- Claimed shared-message cancellation remains non-atomic. This module has no
  timer and does not cancel human work. Retained hooks cannot survive destruction
  of the Agent's own context or removal of core Host services.

Verification: `node --test --test-isolation=none tests/worker-host.test.mjs`.
The focused tests use installed canonical Context, Scope, SystemPrompt,
ToolsService, NativeToolExecutor, and in-memory Session implementations. Real
native dispatch proves guard behavior in these isolated contexts. Agents,
controller/query/authority services, and engine persistence are fixture adapters;
there is no native Agent loop/model request or deployed isolation claim. No
network, tasks, server, profile, secrets, or installation operations were used.

# UI contract (lead owns Host implementation)

Own only `client.js`, `UI.md`, optional `tests/client-syntax.test.mjs`. Client file ModuleLoader id `@local/dsh-extended-schedules`, plain JS (no build needed). Baseline React require only; do not import Harness UI packages. Inject services `slots`, `remote`, `locale`. Register `settings.section` with id `extended-schedules`, localized label, `locale:'extended-schedules'`; module-level stable component identity. Render styles inside own component using only DSH theme tokens. No document.body/head mutation, no custom renderer/browser launch. No polling timer: refresh button and refresh after actions. It is Extended tasks page, not native tasks or Tracker.

Host service namespace `extendedSchedules`. One unary Remote endpoint `invoke(payload:string):Promise<string>` (second AbortSignal argument auto server injected only if needed). Use `ctx.remote.$mount` manual descriptors as dsh-codex-oauth client does: package sameplugin; service+namespace `extendedSchedules`, method invoke, invocation direct, parameter `payload` source json strict standard string schema, result src-json. `ctx.get('remote.extendedSchedules').invoke(JSON.stringify(request))` returns Remote `{ok,value}`; unwrap and JSON.parse(value) to result. JSON request `{operation,ownerSessionId?,args:{...}}`. Host selects human actor from authenticated Remote invocation, never from payload role. Handle unavailable service with error/retry, Promise cleanup correctly.

Callers: kind `owner` may do everything. For kind `tenant` the Host asks `remoteAccess.decide()` about the job's sessions in every call (`rights.js`, table in README.md); every other kind gets `extended-schedules/owner-required`. Codes: `access-denied`, and `job-not-found` for a job in a session that the person may not see. A Job may carry `restricted: true` (this person may stop it, but not start or change it) and `interruption: {kind: 'continues'|'off'|'paused'|'older', runId, startedAt}`. A Run with `withheld: true` has only its state and times.

Operations:
- `bootstrap` no owner required => `{workspaces:[{id,title,sessions:[{sessionId,title,status}]}],nativeClock:{extended:true},limits:{...}}`; counts/pages may be bounded. Owner selector chooses ordinary nonarchived session by exact ID (no invented IDs). Manual owner ID field allowed if more than shown.
- `list` owner required, args `{offset?,limit?}` => `{jobs:[Job],total,nextOffset}` current authoritative workspace only.
- `view` args `{id}` => `{job:Job,activeRun?:Run}`.
- `list`, `view` and `catalog` add `waiting` (a text; in the catalog `true`) to a due job whose session is busy with another job, unless the person may not see that session.
- An error of `create`, `edit`, `run`, `cancel` or `delete` carries `details.refused: true` if nothing was written. Without it the outcome is unknown and the request must be kept. On a repeated request the flag speaks only about the repeat, so the page keeps the request then too.
- `create` args `{operationId,spec}` => mutation `{status:'completed'|'unknown',job?:Job,id?,duplicate?,note?}`. Jobs default inactive; spec does NOT accept owner/workspace/id/revision, those are server-derived.
- `edit` args `{id,expectedRevision,operationId,patch}` => same mutation; patch is subset of spec fields.
- `run` args `{id,expectedRevision,operationId}` => mutation `{status,runId?,job?,note?}`; does not enable recurrence. May consume tokens, state clearly. `session-busy-with-another-task` is a refusal that wrote nothing.
- `cancel` args `{id,expectedRevision,operationId}` => mutation with disposition (cannot safely interrupt shared root is possible).
- `delete` args `{id,expectedRevision,operationId}` only inactive/not running, preserve run history => mutation.
- `history` args `{id,offset?,limit?}` => `{runs:[Run],total,nextOffset}`.
- `models` args `{provider?}` => `{providers:[{id,name}],models?:[{id,name}],...}` authorized routes only. Need provider selected for model fetch; errors surfaced, no fake defaults.

Job spec shape:
```
{title, instruction, rrule, active:false,
 executor: {kind:'existing',sessionId} | {kind:'new'|'new_once',agentPreset,provider,model,reasoningEffort?} | {kind:'subagent',parentSessionId,provider,model,reasoningEffort?},
 context:{sessionIds:[],maxEvents:40,maxChars:12000},
 actions:['report'],
 report:{sessionId?:string,wake:true},
 limits:{timeoutSeconds:300,maxSteps:10,maxOutputTokens:1024,cooldownSeconds:300}}
```
Scopes targets same workspace / verified children only; default report-only. Existing-root model is its own, do not show selected model override. Owned roots require the fixed read-only 'extended-schedule-worker' preset; managed subagents use it too. Parent selected for subagent. Show model-catalog-assisted inputs (datalist/dropdown), no fake model alias. Context target IDs chosen or pasted with per-ID chips/list. Report absent sessionId=history only. actions subset report,ping,correct; checkbox opt-in for ping/correct with clear warning not approvals/user instructions. Limits real time/step/per-request output controls, NOT a promised currency cap.

Job includes `{id,title,instruction,rrule,active,revision,nextAt:number|null,executor,context,actions,report,limits,ownerSessionId,workspaceId,activeRunId?,createdAt,updatedAt}`. Run includes `{id,jobId,status,startedAt?,finishedAt?,executorSessionId?,output?,reason?,actions?}`; show accepted vs completed vs timeout without claiming all shared running work was stopped. Titles/history/outputs untrusted React strings, never HTML.

User flows: choose owner; refresh/list; create/edit form; explicit save; pause/resume via edit.patch.active; run now; cancel active; history; delete inactive only. Prevent stale CAS by expectedRevision, show conflict and refresh without auto retry writes. Each intentional write gets stable unique operationId retained for exact retry after unknown/network failure. Show 'Read receipt / Проверить результат' using IDENTICAL request, do not mint a new key while uncertain. Disable changing form/owner for unresolved write unless user explicitly abandons it without automatic resend. Human operation grants only via actual controls. Error/empty/loading states and accessible input labels. No client can fabricate creation success.

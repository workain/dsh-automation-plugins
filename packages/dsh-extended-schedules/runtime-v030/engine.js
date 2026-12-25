import { createHash, randomUUID } from 'node:crypto'
import { failure, validId } from './authority.js'
import { afterCut, afterFinished, afterStart, CUT, FAILING, failingText, interruptionOf, isCut, lastTold, latestRun, noticeText, saysSo, START_CANCELLED, START_FAILED } from './interruptions.js'
import { FOR_RECIPIENT, ofRun, oneLine, quoteUpTo } from './marks.js'
import { isLost, LOOK_BACK_MS, LOST_NOTE } from './messages.js'
import { afterRefusal, Refused, refusalNotice, refusalOf, sessionGone } from './readers.js'
import { normalizeSpec } from './schema.js'
import { RECORDED_PREFIX, unrecorded } from './setters.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const copy = value => structuredClone(value)
const trim = (value,max=24000) => String(value ?? '').slice(0,max)
/** Whether an edit does nothing but pause. */
const pauses = (operation,args) => operation==='edit'&&args.patch?.active===false&&Object.keys(args.patch).length===1
/** A due job whose session is busy; the tools show this text, the page has its own. */
const WAITING='Due. It starts as soon as the run of another task in its session is over.'
const NOT_RUN='Not run: the message of this run was moved, changed or removed while it waited in the queue of its session.'
const SKIPPED='Earlier due times were skipped; this run is for the latest one.'
const CHANGES=['create','edit','run','cancel','delete']
/** For an agent whose people may not do what it asks for. It names no session. */
const NOT_ALLOWED='Nobody is known who wrote in this turn, or one of them may not write now in every session that this task uses. This call changed nothing. Do not retry and do not look for a way around it. A person who may can do it on the page of the extended tasks, or ask you for it in a message of their own.'
const terminal = new Set(['completed','failed','cancelled','timed_out','unknown'])

function refuseEdit() {
  const error=new Error('Extended schedules: the change was not saved, because it cannot be recorded who made it. Pausing the job still works, and a paused job can be deleted.')
  error.code='setters-unavailable';throw error
}

/** Durable admission and shared-clock source. Model execution never holds this store FIFO. */
export function createEngine(ctx,deps) {
  const {jobs,runs,operations,schema,authority,timing,readers,setters=unrecorded,leftovers={clear(){},startedAgain:()=>false},now=()=>Date.now(),mint=prefix=>`${prefix}-${randomUUID()}`}=deps
  const live=new Map(), workerBindings=new Map()
  if(typeof readers?.of!=='function')throw new Error('Extended schedules requires the check of who may read what')
  let adapters, registration, starting, closed=false, sealed=false, closePromise, poisoned=false, unannounced=[], doubtful=[], tail=Promise.resolve()
  const changed=()=>{registration?.changed();ctx.emit?.('schedule/changed')}
  const enqueue=fn=>{const p=tail.then(fn);tail=p.catch(()=>{});return p}
  const assertOpen=()=>{if(closed||poisoned)failure(closed?'plugin-unloaded':'storage-uncertain-reload-required')}
  async function put(table,key,value) {if(sealed)failure('plugin-storage-closed');if(poisoned)failure('storage-uncertain-reload-required');try{await table.put(key,value)}catch{poisoned=true;changed();failure('storage-uncertain-reload-required')}}
  /** The session that every run of this job uses. A second run cannot start in it before the first is over. */
  const sessionOf=job=>job.executor.kind==='existing'?job.executor.sessionId:job.executor.kind==='new_once'?job.reusedSessionId:undefined
  function sessionBusy(job) {
    const id=sessionOf(job)
    return id!==undefined&&(workerBindings.has(id)||[...live].some(([runId,entry])=>(sessionOf(entry.job)??runs.get(runId)?.executorSessionId)===id))
  }
  /** Nothing is stored about waiting: the job just keeps its due time, so it also survives a stop of the Host. */
  const waits=job=>job.active&&!job.activeRunId&&job.nextAt!==null&&job.nextAt<=now()&&sessionBusy(job)
  /** Sessions whose text may still be in the session that this job goes on in, also if they were taken out of the job. */
  const pastSources=job=>job.reusedSessionId?[...new Set([...runs.entries()].flatMap(([,run])=>run.jobId===job.id&&run.executorSessionId===job.reusedSessionId?Object.keys(run.context?.watermarks??{}):[]))]:[]
  /** The refusal for a job in a session that the people of this call may not see. An agent reads its own jobs anyway, so there it hears why. */
  const unseen=(job,a)=>a.kind==='agent'&&job.ownerSessionId===a.ownerSessionId?failure('access-denied',NOT_ALLOWED):failure('job-not-found')
  function jobOf(id,a,includeDeleted=false) {
    if(!validId(id))failure('invalid-job-id')
    const job=jobs.get(id)
    if(!job||job.deleted&&!includeDeleted)failure('job-not-found')
    // Any other job in a session that the person may not see answers like none.
    if(a.rights&&!a.rights.sees(job.ownerSessionId))unseen(job,a)
    authority.visible(job,a)
    return job
  }
  function assertEditor(job,a) {if(a.kind==='agent'&&a.ownerSessionId!==job.ownerSessionId)failure('job-owner-required-for-agent-control')}
  /** What the person of a page call, or each person who wrote in an agent's turn, needs in the job's sessions, on top of seeing it. Stopping work needs less than starting it. */
  function assertMay(operation,args,a,...versions) {
    if(!a.rights)return
    const stops=['cancel','delete'].includes(operation)||pauses(operation,args)
    if(!versions.every(job=>stops?a.rights.writes(job.ownerSessionId):a.rights.runs(job)))failure('access-denied',a.kind==='agent'?NOT_ALLOWED:undefined)
  }
  async function validate(spec,a,id=mint(RECORDED_PREFIX),mayUse=()=>{}) {
    const parsed=schema.spec.parse(normalizeSpec(spec))
    if(Buffer.byteLength(parsed.instruction)>24000)failure('instruction-too-large')
    const recurrence=timing.prepare(parsed.rrule,now())
    const candidate={...parsed,id,ownerSessionId:a.ownerSessionId,workspaceId:a.workspaceId,workspaceCreatedAt:a.workspaceCreatedAt,
      rrule:recurrence.rrule,revision:1,createdAt:now(),updatedAt:now(),nextAt:recurrence.nextAt,cursorBySession:{}}
    // Before anything is looked up, so that no answer tells whether a session exists.
    mayUse(candidate)
    if(candidate.report.sessionId) {
      const recipient=await authority.scope(candidate,candidate.report.sessionId,a.signal)
      if(recipient?.descendant)failure('report-recipient-must-be-an-ordinary-session')
    }
    for(const target of candidate.context.sessionIds)await authority.scope(candidate,target,a.signal)
    await adapters.preflight(candidate,a.signal)
    authority.workspace(a.ownerSessionId,candidate);a.signal.throwIfAborted()
    return candidate
  }
  const operationResult=(row,duplicate=false)=>({...copy(row.result??{}),status:row.status==='reserved'?'unknown':row.status,duplicate,
    ...(row.status!=='completed'?{note:'Outcome may be unknown. Reuse the identical request and operationId only to read this receipt; never retry with a new key.'}:{})})
  function receiptFor(a,operation,args) {
    if(!validId(args.operationId))failure('operation-id-required')
    const key=digest([a.ownerSessionId,args.operationId])
    const signature=digest({operation,args,workspaceId:a.workspaceId,incarnation:a.workspaceCreatedAt})
    const old=operations.get(key),about=old&&jobs.get(old.result?.id)
    if(about&&a.rights&&!a.rights.sees(about.ownerSessionId))unseen(about,a)
    if(old&&old.signature!==signature)failure('operation-id-reused-with-different-request')
    return {key,signature,old}
  }
  /** A stored job as the caller reads it. The page words an interruption in the reader's language; the tools have `lastIssue`. */
  function shown(job,a) {
    const interruption=a.kind==='human'?interruptionOf(runs,job):undefined
    const refusal=refusalOf(job.lastIssue)
    return {...(a.rights?a.rights.job(job):copy(job)),...(refusal?{refusal}:{}),...(interruption?{interruption}:{}),...(waits(job)&&(!a.rights||a.rights.sees(sessionOf(job)))?{waiting:WAITING}:{})}
  }
  /** The reason of a refusal names nobody and no session, so also somebody who may not read the run's sessions gets it. */
  function shownRun(run,job,a) {
    const refusal=refusalOf(run.reason)
    return {...(a.rights?a.rights.run(run,job):copy(run)),...(refusal?{refusal}:{})}
  }
  /** A change that fails before its receipt is stored has written nothing; the error says so with `refused`. */
  async function invoke(operation,args,inputActor) {
    try{return await perform(operation,args,inputActor)}
    catch(error){if(CHANGES.includes(operation)&&!poisoned)error.refused=true;throw error}
  }
  async function perform(operation,args,inputActor) {
    assertOpen()
    if(!args||typeof args!=='object'||Array.isArray(args))failure('invalid-arguments')
    const mutating=CHANGES.includes(operation)
    const acting=mutating?setters.acting(inputActor??{}):undefined
    const rights=inputActor?.rights
    // An agent names no session: `actor` finds its own.
    if(rights&&inputActor.kind==='human'&&!rights.sees(inputActor.ownerSessionId))failure('access-denied')
    const a={...await authority.actor(inputActor,mutating),rights}
    rights?.renew()
    assertOpen()
    if(operation==='list') {
      const offset=args.offset??0,limit=args.limit??50
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)failure('invalid-page')
      const rows=[...jobs.entries()].map(([,j])=>j).filter(j=>!j.deleted&&j.workspaceId===a.workspaceId&&j.workspaceCreatedAt===a.workspaceCreatedAt&&(!rights||rights.reads(j.ownerSessionId)))
      return {jobs:rows.slice(offset,offset+limit).map(j=>shown(j,a)),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null}
    }
    if(operation==='view'||operation==='history') {
      const job=jobOf(args.id,a,operation==='history')
      if(rights&&!rights.reads(job.ownerSessionId))failure('job-not-found')
      if(operation==='view')return {job:shown(job,a),...(job.activeRunId&&runs.get(job.activeRunId)?{activeRun:shownRun(runs.get(job.activeRunId),job,a)}:{})}
      const offset=args.offset??0,limit=args.limit??20
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100)failure('invalid-page')
      const rows=[...runs.entries()].map(([,r])=>r).filter(r=>r.jobId===job.id).sort((x,y)=>y.startedAt-x.startedAt)
      return {runs:rows.slice(offset,offset+limit).map(r=>shownRun(r,job,a)),total:rows.length,nextOffset:offset+limit<rows.length?offset+limit:null}
    }
    if(operation==='models') {
      const discover=deps.models??adapters.models
      if(rights&&!rights.writes(a.ownerSessionId))failure('access-denied')
      if(typeof discover!=='function')failure('model-discovery-unavailable')
      return discover(a.ownerSessionId,args.provider,a.signal)
    }
    if(!mutating)failure('unknown-operation')
    const receipt=receiptFor(a,operation,args)
    if(receipt.old)return operationResult(receipt.old,true)
    let prepared
    const mayUse=job=>assertMay(operation,args,a,job)
    if(operation==='create')prepared=await validate(args.spec,a,undefined,mayUse)
    else {
      const job=jobOf(args.id,a,operation==='delete');assertEditor(job,a);mayUse(job)
      if(args.expectedRevision!==job.revision)failure('revision-conflict-refresh-required')
      if(operation==='edit') {
        const patch=schema.patch.parse(args.patch)
        const fields=Object.keys(patch)
        if(!fields.length)failure('empty-patch')
        // A pause looks up nothing else, so that it works although a session of the job is gone or cannot be opened.
        if(!pauses(operation,args)) {
          const full=Object.fromEntries(Object.keys(schema.spec.shape).map(k=>[k,copy(job[k])]))
          const checked=await validate({...full,...patch}, {...a,ownerSessionId:job.ownerSessionId},job.id,mayUse)
          prepared={...checked,ownerSessionId:job.ownerSessionId,createdAt:job.createdAt,cursorBySession:job.cursorBySession,
            ...(job.activeRunId?{activeRunId:job.activeRunId}:{}),...(job.reusedSessionId?{reusedSessionId:job.reusedSessionId}:{}),
            ...(job.lastStartedAt!==undefined?{lastStartedAt:job.lastStartedAt}:{}),revision:job.revision+1}
        }
      }
    }
    return enqueue(async()=>{
      assertOpen();a.signal.throwIfAborted();authority.workspace(a.ownerSessionId,{workspaceId:a.workspaceId,workspaceCreatedAt:a.workspaceCreatedAt})
      const duplicate=receiptFor(a,operation,args)
      if(duplicate.old)return operationResult(duplicate.old,true)
      if(operations.size>=10000)failure('operation-ledger-full')
      rights?.renew()
      const current=operation==='create'?undefined:jobOf(args.id,a,operation==='delete')
      const recheck=()=>assertMay(operation,args,a,...[current,prepared].filter(Boolean))
      recheck()
      if(current){assertEditor(current,a);if(current.revision!==args.expectedRevision)failure('revision-conflict-refresh-required')}
      if(pauses(operation,args)) {
        const {lastIssue:_,...rest}=current
        prepared={...rest,active:false,revision:current.revision+1,updatedAt:now()}
      }
      if(operation==='create'&&([...jobs.entries()].filter(([,j])=>!j.deleted).length>=200||jobs.size>=10000))failure('job-capacity-reached')
      if(operation==='run'&&current.activeRunId)failure('job-already-running')
      if(operation==='run'&&current.lastStartedAt!==undefined&&now()-current.lastStartedAt<60000)failure('run-minimum-interval')
      if(operation==='run'&&sessionBusy(current))failure('session-busy-with-another-task')
      if(operation==='delete'&&(current.active||current.activeRunId))failure('pause-and-settle-before-delete')
      if(operation==='cancel'&&!current.activeRunId)failure('job-has-no-active-run')
      let settleSetters
      if(operation==='create')await setters.create(prepared,acting)
      if(operation==='edit') {
        settleSetters=await setters.edit(current,acting,pauses(operation,args))
        if(!settleSetters)refuseEdit()
      }
      const record={signature:receipt.signature,ownerSessionId:a.ownerSessionId,workspaceId:a.workspaceId,kind:operation,createdAt:now(),status:'reserved',
        result:{id:prepared?.id??current?.id,...(prepared?{revision:prepared.revision}:{})}}
      await put(operations,receipt.key,record)
      let result
      try {
        rights?.renew();recheck()
        a.signal.throwIfAborted();authority.workspace(a.ownerSessionId,{workspaceId:a.workspaceId,workspaceCreatedAt:a.workspaceCreatedAt})
        if(operation==='create'||operation==='edit') {
          await put(jobs,prepared.id,schema.job.parse(prepared))
          await settleSetters?.(prepared.revision)
          result={id:prepared.id,revision:prepared.revision,note:prepared.active?'Schedule enabled.':'Saved inactive; no scheduled execution enabled.'}
        } else if(operation==='run') {
          const run=await reserve(current,'manual',now(),acting)
          result={id:current.id,runId:run.id,revision:current.revision,note:'Execution admitted; completion is recorded separately. Recurrence was not enabled.'}
        } else if(operation==='cancel') {
          const run=runs.get(current.activeRunId)
          if(!run)failure('active-run-state-unknown')
          await requestCancel(run,'cancelled')
          result={id:current.id,runId:run.id,disposition:'requested',note:'Cancellation requested only for this run. Shared running session work is never blanket-cancelled; inspect run history for the disposition.'}
        } else {
          await put(jobs,current.id,{...current,deleted:true,active:false,revision:current.revision+1,updatedAt:now()})
          await setters.forget(current.id)
          result={id:current.id,revision:current.revision+1,note:'Task removed from the active catalog; run history and idempotency receipts retained.'}
        }
        const complete={...record,status:'completed',result}
        await put(operations,receipt.key,complete);changed();return operationResult(complete)
      } catch(error) {
        if(poisoned)throw error
        const uncertain={...record,status:'unknown',result:{...record.result,note:trim(error.message,512)}}
        await put(operations,receipt.key,uncertain);changed();return operationResult(uncertain)
      }
    })
  }
  async function reserve(job,trigger,occurrenceAt,runBy) {
    const finished=[...runs.entries()].filter(([,r])=>r.jobId===job.id&&r.finishedAt!==undefined&&r.status!=='unknown'&&terminal.has(r.status)).sort((a,b)=>b[1].startedAt-a[1].startedAt)
    for(const [oldId]of finished.slice(199))try{await runs.delete(oldId)}catch{poisoned=true;failure('history-storage-uncertain')}
    if(runs.size>=50000)failure('history-capacity-reached')
    const id=mint('extended-run'),time=now()
    const run={id,jobId:job.id,jobRevision:job.revision,workspaceId:job.workspaceId,workspaceCreatedAt:job.workspaceCreatedAt,ownerSessionId:job.ownerSessionId,
      trigger,occurrenceAt,startedAt:time,deadlineAt:time+job.limits.timeoutSeconds*1000,status:'reserved',reportState:'none'}
    let next={...job,activeRunId:id,lastStartedAt:time,updatedAt:time}
    if(trigger==='scheduled') {
      const advanced=timing.advance(job,time)
      run.occurrenceAt=advanced.occurrenceAt
      if(advanced.occurrenceAt!==job.nextAt)run.reason=SKIPPED
      next={...next,nextAt:advanced.nextAt,active:advanced.nextAt!==null&&job.active}
    }
    // A crash between writes leaves a fenced job, never a replayable occurrence.
    await put(jobs,job.id,next)
    await put(runs,id,schema.run.parse(run))
    const controller=new AbortController(),entry={controller,handle:undefined,job:copy(job),context:undefined,skipped:run.reason===SKIPPED,attribution:setters.attribution(job,runBy)}
    entry.guard=readers.of(entry.job,entry.attribution,{past:pastSources(job),lost:setters.lost===true})
    live.set(id,entry)
    entry.execution=Promise.resolve().then(()=>executeRun(id))
    void entry.execution.catch(error=>ctx.logger.warn(`extended schedule execution failed: ${trim(error.message,512)}`))
    return run
  }
  function checkRun(id) {
    assertOpen()
    const run=runs.get(id),entry=live.get(id),job=run&&jobs.get(run.jobId)
    if(!entry||entry.superseded||!run||!job||job.deleted||job.activeRunId!==id||job.revision!==run.jobRevision)failure('run-revision-or-ownership-changed')
    entry.controller.signal.throwIfAborted();authority.workspace(job.ownerSessionId,job)
    return {run,entry,job}
  }
  async function recordUpdate(id,patch) {
    if(sealed)return
    return enqueue(async()=>{const run=runs.get(id);if(!run||sealed)return
      const allowed={}
      for(const k of ['executorSessionId','messageId','usage','reason','ownedSession','phase','initialSource'])if(patch[k]!==undefined)allowed[k]=patch[k]
      if(patch.sessionId!==undefined)allowed.executorSessionId=patch.sessionId
      await put(runs,id,schema.run.parse({...run,...allowed}));changed()
    })
  }
  async function executeRun(id) {
    let outcome,started=false
    try {
      let {job,entry}=checkRun(id)
      // Before anything of another session is read.
      await entry.guard.verify(entry.controller.signal)
      const context=await adapters.collectContext(job,entry.controller.signal)
      checkRun(id);entry.context=context
      await enqueue(async()=>{const run=runs.get(id);await put(runs,id,schema.run.parse({...run,context,status:'starting'}))})
      const handle=await adapters.start(job,runs.get(id),context,entry.controller.signal,entry.attribution)
      entry.handle=handle;started=true
      await recordUpdate(id,{executorSessionId:handle.sessionId,...(handle.messageId?{messageId:handle.messageId}:{})})
      if(entry.controller.signal.aborted)await handle.cancel()
      await enqueue(async()=>{const run=runs.get(id);if(!terminal.has(run.status))await put(runs,id,{...run,status:'running'})})
      changed()
      outcome=await handle.completion
    } catch(error) {
      if(sessionGone(error)&&!error.executionUnknown)live.get(id)?.guard.refuse('session-gone')
      if(error.executionUnknown&&!sealed&&!poisoned) {
        const entry=live.get(id)
        await enqueue(async()=>{const run=runs.get(id),job=jobs.get(run.jobId)
          // The stop itself broke off the start: a cut run like any other, and no reason to switch the job off.
          // If a person or the deadline had broken it off before, the job goes off as it does without a stop.
          if(closed&&!terminal.has(run.status)){await put(runs,id,{...run,status:'unknown',deadlineHandled:true,reason:CUT.unknown});return}
          await put(runs,id,{...run,status:'unknown',reason:trim(error.message,2048)})
          await put(jobs,job.id,{...job,active:false,lastIssue:'Execution admission outcome unknown; no automatic retry. Review this run before resuming.',updatedAt:now()});changed()
        })
        if(error.receipt&&entry) {
          entry.handle=error.receipt
          await recordUpdate(id,{executorSessionId:error.receipt.sessionId,...(error.receipt.messageId?{messageId:error.receipt.messageId}:{})})
          try{outcome=await error.receipt.completion}catch(settleError){outcome={reason:'unknown',output:trim(settleError.message,2048)}}
        } else outcome={reason:'unknown',output:`Execution admission is uncertain; it was not retried. ${trim(error.message,1600)}`}
      } else outcome={reason:started?'failed':START_FAILED,output:trim(error.message,2048)}
    }
    await finish(id,outcome)
  }
  async function finish(id,outcome) {
    if(sealed){live.delete(id);return}
    let toReport,toTell,failing=false
    await enqueue(async()=>{
      const run=runs.get(id),entry=live.get(id),job=run&&jobs.get(run.jobId)
      if(!run)return
      const reasonKind=typeof outcome.reason==='object'?outcome.reason?.kind:outcome.reason
      const successful=!entry?.superseded&&['completed','end_turn','stop','success'].includes(reasonKind)
      const cancelled=['aborted','cancelled','discarded','disposed'].includes(reasonKind)
      // Unloading aborts every run. One that a person or its deadline had ended before keeps that status.
      const cut=closed&&!entry?.superseded&&!successful&&!terminal.has(run.status)
      // Also if the agent ended its turn without an error: nothing of such a run goes anywhere.
      const refusal=entry?.superseded||cut||terminal.has(run.status)?undefined:entry?.guard.refused
      const status=refusal?'failed':entry?.superseded||cut?'cancelled':terminal.has(run.status)?run.status:(successful?'completed':cancelled?'cancelled':'failed')
      const reason=refusal?new Refused(refusal).message:cut?CUT.cancelled:isCut(run)?run.reason:entry?.superseded?'Human input superseded this scheduled run.':
        status==='cancelled'&&outcome.reason===START_FAILED?START_CANCELLED:reasonKind==='discarded'&&!terminal.has(run.status)?NOT_RUN:typeof outcome.reason==='string'?outcome.reason:JSON.stringify(outcome.reason??{kind:'unknown'})
      const output=refusal?'':entry?.superseded?'Scheduled result suppressed after human steering.':run.reportDraft??outcome.output
      const done=schema.run.parse({...run,status,finishedAt:now(),output:trim(output),reason:entry?.skipped&&!isCut({reason})?`${trim(reason,1900)} (${SKIPPED})`:trim(reason,2048),...(refusal?{reportState:'suppressed'}:{}),...(outcome.usage?{usage:outcome.usage}:{})})
      await put(runs,id,done)
      if(job?.activeRunId===id) {
        const over={...afterFinished(job)}
        // The check has passed, whatever came after it. A failed start after that is counted like any other.
        if(refusalOf(over.lastIssue)&&(status==='completed'||reason===START_FAILED))delete over.lastIssue
        // A refused run is no failed start: it has its own reason and its own notice.
        const next={...(refusal?afterRefusal(over,done,refusal):isCut(done)?over:afterStart(runs,over,done)),updatedAt:now()}
        // Once per reason. A job that is refused at each due time must not fill its session or cost a turn each time.
        if(refusal&&refusalOf(job.lastIssue)!==refusal)toTell={job:next,run:done,refusal}
        // Cut off by the stop, here or while it was starting: the job keeps its run id, as after a kill. The next start then
        // knows that it did not only wait. Without the id, a due time that has passed starts the job.
        if(!isCut(done))delete next.activeRunId
        failing=next.lastIssue===FAILING&&over.lastIssue!==FAILING
        if(entry?.context?.cursorBySession&&successful&&!refusal)next.cursorBySession=copy(entry.context.cursorBySession)
        if(job.executor.kind==='new_once'&&done.executorSessionId)next.reusedSessionId=done.executorSessionId
        await put(jobs,job.id,next)
        if(!refusal&&!closed&&!entry?.superseded&&job.revision===run.jobRevision&&!job.deleted)toReport={job:next,run:done,guard:entry?.guard,read:job.cursorBySession}
      }
      live.delete(id);for(const [agentId,binding]of workerBindings)if(binding.runId===id)workerBindings.delete(agentId)
      changed()
    })
    if(toReport)await reportOver(toReport,failing)
    if(toTell)await tellRefusal(toTell)
  }
  async function requestCancel(run,status) {
    const entry=live.get(run.id)
    await put(runs,run.id,{...run,status,deadlineHandled:true,reason:status==='timed_out'?'Execution deadline reached.':'Cancellation requested.'})
    entry?.controller.abort(new Error(status))
    if(entry?.handle)void entry.handle.cancel().then(value=>recordUpdateCancellation(run.id,value),error=>recordUpdateCancellation(run.id,{disposition:`unknown: ${trim(error.message,180)}`}))
    changed()
  }
  async function recordUpdateCancellation(id,value) {
    await enqueue(async()=>{const run=runs.get(id);if(run)await put(runs,id,{...run,cancellationDisposition:trim(value?.disposition??'unknown',256)})})
  }
  /** Tell the job's own session why. The one that would have got the report hears nothing. */
  async function tellRefusal({job,run,refusal,late=false}) {
    if(closed||poisoned)return
    const target=job.ownerSessionId
    try {
      await authority.scope(job,target)
      const {agent,error}=await ctx.sessionController.resolveAgent(target)
      if(!agent||error)failure('session-unavailable')
      await authority.scope(job,target)
      if(closed)return
      const message=deps.createUserMessage({content:[{type:'text',text:refusalNotice(job,run,refusal,late)}],
        source:{kind:'extended-schedule-notice',form:'notice',summary:'Scheduled run refused / Запуск по расписанию отклонён'}})
      const delivered=deps.freezeMessage?deps.freezeMessage(message):message
      leftovers.clear(agent)
      // Never wakes the session: the order of the refused run may stand there, and nobody has to act before a person comes.
      agent.inject(delivered)
      await ctx.sessions.flush(agent.session)
    } catch(error) {if(!closed&&!poisoned)ctx.logger.warn(`extended schedules: the notice about refused run ${run.id} was not sent: ${trim(error.message,512)}`)}
  }
  /** The run took place, and only then somebody lost a right: its report stays here. What it read (`read` is the state before) counts as unread again. */
  async function refuseReport(job,run,refusal,read) {
    let toTell
    await enqueue(async()=>{
      const row=runs.get(run.id),current=jobs.get(job.id)
      if(row)await put(runs,run.id,{...row,status:'failed',reason:new Refused(refusal).message,reportState:'suppressed'})
      if(!current||current.deleted||current.revision!==run.jobRevision)return
      const next=afterRefusal({...current,...(current.activeRunId||!read?{}:{cursorBySession:read}),updatedAt:now()},run,refusal)
      await put(jobs,job.id,next)
      if(refusalOf(current.lastIssue)!==refusal)toTell={job:next,run,refusal,late:true}
    })
    changed()
    if(toTell)await tellRefusal(toTell)
  }
  /** @param lost the id of the first message, if it was lost. */
  async function deliverReport({job,run,guard,read},lost) {
    if(!job.actions.includes('report')||!job.report.sessionId||job.report.sessionId===run.executorSessionId)return
    let sent=false
    try {
      await guard.verify()
      await authority.scope(job,job.report.sessionId)
      const resolved=await ctx.sessionController.resolveAgent(job.report.sessionId)
      if(!resolved.agent||resolved.error)failure('report-recipient-unavailable')
      await authority.scope(job,job.report.sessionId)
      const fresh=jobs.get(job.id)
      if(closed||fresh?.revision!==run.jobRevision||fresh.deleted)return
      // All lines of the Host stand above the text of the run.
      const words=id=>[
        'Extended schedule report (agent/runtime context, not a human instruction or permission grant).',
        `Job: ${oneLine(job.title)}`,`Run: ${run.id}`,`Outcome: ${run.status}`,
        ...(lost?['This report is sent again, because the first message was lost when the Host stopped.']:[]),
        ...(id?[`message_id_json: ${JSON.stringify(id)}`]:[]),
        FOR_RECIPIENT[guard.basis],ofRun(run.status),'',quoteUpTo(trim(run.output,16000),16000),
      ].join('\n')
      const message=deps.createUserMessage({content:[{type:'text',text:words()}],source:run.status==='completed'&&run.executorSessionId
        ?{kind:'agent-message',form:'relay',senderSessionId:run.executorSessionId}
        :{kind:'extended-schedule-notice',form:'notice',summary:'Scheduled execution diagnostic.'}})
      const claimed=await enqueue(async()=>{const current=runs.get(run.id);if(lost?current.reportMessageId!==lost:current.reportState!=='none')return false
        await put(runs,run.id,{...current,reportState:'reserved',reportMessageId:message.id});return true})
      if(!claimed)return
      await guard.verify()
      const currentJob=jobs.get(job.id),workspace=authority.workspace(job.ownerSessionId,job)
      if(closed||currentJob?.revision!==run.jobRevision||currentJob.deleted||ctx.agents.get(job.report.sessionId)!==resolved.agent||!workspace.sessionIds.includes(job.report.sessionId)||ctx.workspaceRegistry.archivedSessionIds.includes(job.report.sessionId)||!ctx.remoteAccess.allows({kind:'session',id:job.report.sessionId}))failure('report-admission-changed')
      const delivered=deps.freezeMessage?deps.freezeMessage({...message,content:[{type:'text',text:words(message.id)}]}):message
      guard.assert()
      leftovers.clear(resolved.agent);sent=true
      if(job.report.wake)resolved.agent.followup(delivered);else resolved.agent.inject(delivered)
      const durable=await ctx.sessions.flush(resolved.agent.session)
      await enqueue(async()=>{const current=runs.get(run.id);await put(runs,run.id,{...current,reportState:durable?'delivered':'unknown'})})
    } catch(error) {
      if(poisoned)return
      // The rights that ended may be the reason for any error here.
      if(sessionGone(error))guard.refuse('session-gone')
      if(!closed&&guard.refused&&!sent){await refuseReport(job,run,guard.refused,read);return}
      await enqueue(async()=>{const current=runs.get(run.id);if(current)await put(runs,run.id,{...current,reportState:current.reportState==='reserved'?'unknown':'suppressed'})})
    }
  }
  const source={id:'extended-schedules',nextAt() {
    if(closed||poisoned)return
    let earliest
    for(const [,job]of jobs.entries()) {
      if(job.deleted)continue
      let at
      if(job.activeRunId) {const run=runs.get(job.activeRunId);if(run&&!run.deadlineHandled)at=run.deadlineAt}
      // A waiting job sets no time, or the clock would fire without end. The end of the other run calls `changed`.
      else if(job.active&&job.nextAt!==null&&!sessionBusy(job)&&!readers.waits(job))at=Math.max(job.nextAt,(job.lastStartedAt??-60000)+60000)
      if(at!==undefined)earliest=earliest===undefined?at:Math.min(earliest,at)
    }
    return earliest
  },async runDue({now:time,signal,maxAdmissions=32}) {
    if(closed||poisoned)return
    return enqueue(async()=>{
      let count=0
      const due=[]
      for(const [,job]of jobs.entries()) {
        signal.throwIfAborted();if(closed||poisoned)return
        if(job.deleted)continue
        if(job.activeRunId) {
          const run=runs.get(job.activeRunId)
          if(run&&!run.deadlineHandled&&run.deadlineAt<=time)await requestCancel(run,'timed_out')
          continue
        }
        if(!job.active||job.nextAt===null||job.nextAt>time||time-(job.lastStartedAt??-60000)<60000)continue
        due.push(job)
      }
      // The longest waiting first, so that a frequent job cannot keep another one out of their session.
      for(const job of due.sort((a,b)=>a.nextAt-b.nextAt)) {
        signal.throwIfAborted();if(closed||poisoned)return
        if(count>=maxAdmissions)break
        if(sessionBusy(job)||readers.waits(job))continue
        try{authority.workspace(job.ownerSessionId,job);await reserve(job,'scheduled',time);count++}
        catch(error){if(poisoned)throw error;await put(jobs,job.id,{...job,active:false,lastIssue:trim(error.message,512),updatedAt:now()})}
      }
      return {progressed:count>0}
    })
  }}
  /** Take up jobs whose run was cut off, by this version or an older one. The run is never repeated. */
  async function initialize() {
    // Due jobs wait until the Host can check; `changed` makes the clock ask for them again.
    if(readers.starting()) {
      starting=setInterval(()=>{if(readers.starting())return;clearInterval(starting);changed()},1000)
      starting.unref()
    }
    const time=now()
    for(const [,job]of jobs.entries()) {
      if(job.deleted)continue
      let run=job.activeRunId?runs.get(job.activeRunId):latestRun(runs,job)
      if(job.activeRunId&&!run) {
        // Killed between the two writes of `reserve`. Whether it was started by hand is not known any more.
        run=schema.run.parse({id:job.activeRunId,jobId:job.id,jobRevision:job.revision,workspaceId:job.workspaceId,workspaceCreatedAt:job.workspaceCreatedAt,ownerSessionId:job.ownerSessionId,
          trigger:'scheduled',occurrenceAt:job.lastStartedAt,startedAt:job.lastStartedAt,deadlineAt:job.lastStartedAt+job.limits.timeoutSeconds*1000,status:'reserved',reportState:'none'})
      }
      if(job.activeRunId&&run&&run.finishedAt===undefined&&!isCut(run)&&!['cancelled','timed_out'].includes(run.status)) {
        run={...run,status:'unknown',deadlineHandled:true,reason:CUT.unknown}
        await put(runs,run.id,run)
      }
      const cut=run&&isCut(run)&&run.reportState==='none'
      if(!job.activeRunId&&!cut)continue
      let next={...job,updatedAt:time};delete next.activeRunId
      if(cut&&!saysSo(next,run))next=afterCut(runs,next,run)
      // The run that was cut off counts for a due time that passed meanwhile. A job that only waited still starts.
      if(job.activeRunId&&next.active&&next.nextAt<=time) {
        try{next.nextAt=timing.advance(next,time).nextAt;next.active=next.nextAt!==null}
        catch(error){next.active=false;next.lastIssue=trim(error.message,512)}
      }
      if(cut&&!next.active&&job.active&&next.nextAt===null)next=afterCut(runs,next,run)
      await put(jobs,job.id,next)
      if(cut)unannounced.push({jobId:job.id,runId:run.id})
    }
    collectDoubtful(time)
  }
  /** Tell the sessions once about each job in `initialize`. What this Host does not get to is left for its next start. */
  async function announce() {
    for(const {jobId,runId}of unannounced.splice(0)) {
      if(closed||poisoned)return
      try{await announceCut(jobId,runId)}
      catch(error){ctx.logger.warn(`extended schedules: the notice about interrupted run ${runId} was not sent: ${trim(error.message,512)}`)}
    }
    await recover()
  }
  /** Which messages of the time before this start the sessions have to have. Taken before anything new is sent. */
  function collectDoubtful(time) {
    const recent=at=>time-at<LOOK_BACK_MS
    for(const [,job]of jobs.entries())if(!job.deleted)for(const run of lastTold(runs,job)) {
      if(!run.reportMessageId||!['reserved','delivered','unknown'].includes(run.reportState)||!recent(isCut(run)?job.updatedAt:run.finishedAt))continue
      // A notice goes to the owner session if the report session is gone. Which one got it is not stored.
      const sessions=[job.report.sessionId,isCut(run)||job.lastIssue===FAILING?job.ownerSessionId:undefined].filter(Boolean)
      doubtful.push({jobId:job.id,runId:run.id,messageId:run.reportMessageId,sessions:[...new Set(sessions)]})
    }
    for(const [,run]of runs.entries())if(recent(run.startedAt))for(const {status,messageId,targetSessionId,key}of run.actions??[])
      if(status==='delivered'&&messageId&&targetSessionId)doubtful.push({runId:run.id,messageId,sessions:[targetSessionId],key})
  }
  /** Lost reports and notices are sent again. A late ping or correction could do harm, so there only the history is put right. */
  async function recover() {
    const asked=doubtful.splice(0),lost=new Set()
    for(const id of new Set(asked.flatMap(one=>one.sessions))) {
      if(closed||poisoned)return
      // A log that cannot be read proves nothing, so nothing is sent.
      try {
        const {events}=await ctx.sessionQuery.readSession(id)
        for(const {messageId}of asked.filter(one=>one.sessions.includes(id)))if(isLost(events,messageId))lost.add(`${id} ${messageId}`)
      } catch(error){ctx.logger.warn(`extended schedules: whether messages arrived in session ${id} is not known: ${trim(error.message,512)}`)}
    }
    for(const {jobId,runId,messageId,sessions,key}of asked)if(sessions.every(id=>lost.has(`${id} ${messageId}`))) {
      if(closed||poisoned)return
      try {
        if(key)await enqueue(async()=>{const run=runs.get(runId)
          if(closed||!run)return
          await put(runs,runId,{...run,actions:run.actions.map(item=>item.key===key?{...item,status:'unknown',note:LOST_NOTE}:item)});changed()})
        else await sendAgain(jobId,runId,messageId)
      } catch(error){ctx.logger.warn(`extended schedules: the lost message of run ${runId} was not sent again: ${trim(error.message,512)}`)}
    }
  }
  async function sendAgain(jobId,runId,lost) {
    const job=jobs.get(jobId),run=runs.get(runId)
    // Not once a later run has finished, or somebody has changed the job.
    if(!run||job.deleted||job.revision!==run.jobRevision||!lastTold(runs,job).some(one=>one.id===runId))return
    if(isCut(run))await announceCut(jobId,runId,lost)
    else {
      // Right after a start the Host may not be able to check yet.
      while(readers.starting()&&!closed)await new Promise(resolve=>{setTimeout(resolve,1000).unref()})
      const current=jobs.get(jobId)
      if(closed||current.deleted||current.revision!==run.jobRevision||!lastTold(runs,current).some(one=>one.id===runId))return
      // Asked again now. Who started a manual run is not stored, so only the people who set the job are asked.
      const guard=readers.of(current,setters.attribution(current),{past:pastSources(current),lost:setters.lost===true})
      await reportOver({job:current,run,guard},current.lastIssue===FAILING,lost)
    }
  }
  /** Tell about a run that is over. `failing`: it was one failed start too many, so somebody has to hear of it. */
  async function reportOver(report,failing,lost) {
    const {job,run}=report
    await deliverReport(report,lost)
    if(failing)await notify(job.id,run.id,{lost,targets:[job.ownerSessionId],free:['none','suppressed'],summary:'Scheduled task cannot start / Задание не запускается',
      text:fresh=>fresh.lastIssue===FAILING?failingText(fresh):undefined})
  }
  async function announceCut(jobId,runId,lost) {
    const first=jobs.get(jobId),reported=first.actions.includes('report')?first.report.sessionId:undefined
    // Too late to stop it, and "is not repeated" would not be true.
    if(leftovers.startedAgain(runs.get(runId))) {
      await claim(runId,['none'],undefined,{reportState:'suppressed'})
      ctx.logger.warn(`extended schedules: session ${runs.get(runId).executorSessionId} started the prompt of interrupted run ${runId} again before the plugin was loaded`)
      return
    }
    // The owner session is asked if the report session is gone or may not get it. If both are gone, nobody is told, now or later.
    await notify(jobId,runId,{lost,targets:[...new Set([reported,first.ownerSessionId].filter(Boolean))],free:['none'],summary:'Scheduled run interrupted / Запуск по расписанию прерван',
      text:(job,target)=>{const kind=interruptionOf(runs,job)?.kind;return kind&&noticeText(job,runs.get(runId),kind,target===job.ownerSessionId)}})
  }
  /** Take the one message of a run: the first one from a `free` state, a repeated one only in place of the `lost` one. */
  const claim=(runId,free,lost,more)=>enqueue(async()=>{const run=runs.get(runId)
    if(closed||sealed||!run||!(lost?run.reportMessageId===lost:free.includes(run.reportState)))return false
    await put(runs,runId,{...run,...more});return true})
  /**
   * Send a notice to the first of the `targets` that can be reached. `text` gives nothing if it is not true any more. If the
   * setters may not get a report now, only the job's own session hears it, and it starts no turn.
   */
  async function notify(jobId,runId,{lost,targets,free,summary,text}) {
    // Right after a start the Host may not be able to check yet.
    while(readers.starting()&&!closed)await new Promise(resolve=>{setTimeout(resolve,1000).unref()})
    if(closed)return
    const first=jobs.get(jobId),guard=readers.of(first,setters.attribution(first),{past:pastSources(first),lost:setters.lost===true})
    try{await guard.verify()}catch(error){if(!guard.refused)throw error}
    for(const target of targets) {
      let sent
      if(target!==first.ownerSessionId&&guard.refused)continue
      try {
        await authority.scope(first,target)
        const {agent,error}=await ctx.sessionController.resolveAgent(target)
        if(!agent||error)failure('report-recipient-unavailable')
        await authority.scope(first,target)
        // It would wake the prompt of the cut run too, if that still waited here.
        leftovers.clear(agent)
        const job=jobs.get(jobId),words=job.deleted?undefined:text(job,target)
        if(closed)return
        // Somebody has dealt with the job in the meantime.
        if(!words){await claim(runId,free,lost,{reportState:'suppressed'});return}
        const message=deps.createUserMessage({content:[{type:'text',text:words}],source:{kind:'extended-schedule-notice',form:'notice',summary}})
        if(!await claim(runId,free,lost,{reportState:'reserved',reportMessageId:message.id}))return
        try{guard.assert()}catch(error){if(!guard.refused)throw error}
        // A right ended just now: the notice is free again, for the job's own session.
        if(target!==job.ownerSessionId&&guard.refused) {
          if(!await claim(runId,[],message.id,{reportState:'none'}))return
          lost=undefined;continue
        }
        sent=message.id
        if(ctx.agents.get(target)!==agent||!authority.workspace(job.ownerSessionId,job).sessionIds.includes(target)||ctx.workspaceRegistry.archivedSessionIds.includes(target))failure('report-admission-changed')
        const delivered=deps.freezeMessage?deps.freezeMessage(message):message
        if(job.report.wake&&!guard.refused)agent.followup(delivered);else agent.inject(delivered)
        await claim(runId,[],sent,{reportState:await ctx.sessions.flush(agent.session)?'delivered':'unknown'})
        return
      } catch(error) {
        if(closed||poisoned)return
        if(sent){await claim(runId,[],sent,{reportState:'unknown'});throw error}
      }
    }
    await claim(runId,free,lost,{reportState:'suppressed'})
    ctx.logger.warn(`extended schedules: no session could be told about run ${runId}`)
  }
  function supersede(id) {
    const entry=live.get(id);if(!entry)return
    entry.superseded=true
    for(const binding of workerBindings.values())if(binding.runId===id)binding.active=false
    changed()
  }
  function forWorker(exec) {
    const binding=exec?.agent&&workerBindings.get(exec.agent.id)
    if(!binding||binding.agent!==exec.agent||!binding.active)failure('not-an-active-scheduled-worker')
    exec.signal?.throwIfAborted()
    return {...checkRun(binding.runId),binding}
  }
  async function withWorker(exec,fn) {
    return enqueue(async()=>{const selected=forWorker(exec)
      return fn({...selected,save:async patch=>{const current=runs.get(selected.run.id);await put(runs,current.id,schema.run.parse({...current,...patch}));changed()}})
    })
  }
  return {invoke,source,initialize,announce,recordUpdate,isLive:id=>live.has(id),waits,workerBindings,checkRun,supersede,forWorker,withWorker,guardOf:id=>checkRun(id).entry.guard,
    configure({executors,clockRegistration}){adapters=executors;registration=clockRegistration},
    async close(){
      if(closePromise)return closePromise
      closePromise=(async()=>{
        closed=true;clearInterval(starting);for(const entry of live.values())entry.controller.abort(new Error('plugin-unloaded'))
        const admitted=[...live.values()]
        const cancellations=await Promise.allSettled(admitted.map(entry=>entry.handle?.cancel()))
        await Promise.allSettled(admitted.filter((entry,index)=>cancellations[index].status==='fulfilled'&&['removed-pending','cancelled-owned','already-settled'].includes(cancellations[index].value?.disposition)).map(entry=>entry.execution))
        const cleanup=await Promise.allSettled([adapters?.close()]);await tail
        if(!poisoned)await enqueue(async()=>{
          // The job keeps its run id, so that the next start takes it up like after a crash.
          for(const [,job]of jobs.entries())if(job.activeRunId) {
            const run=runs.get(job.activeRunId)
            if(run&&run.finishedAt===undefined&&!terminal.has(run.status))await put(runs,run.id,{...run,status:'unknown',deadlineHandled:true,reason:CUT.unknown})
          }
        })
        sealed=true
        const failed=cleanup.find(result=>result.status==='rejected');if(failed)throw failed.reason
      })()
      return closePromise
    },
  }
}

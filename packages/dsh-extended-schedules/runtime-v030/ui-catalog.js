import {interruptionOf} from './interruptions.js'
import {refusalOf} from './readers.js'

/** UI summaries; with `rights` only of jobs in sessions that the person may see. No activation, writes, model calls or native-task impersonation. */
export function uiCatalog({jobs,runs,authority,rights,waits=()=>false},signal) {
  signal.throwIfAborted()
  const items=[],latestByJob=new Map()
  for(const [,run]of runs.entries()){const old=latestByJob.get(run.jobId);if(!old||old.startedAt<run.startedAt)latestByJob.set(run.jobId,run)}
  for(const [,job] of jobs.entries()) {
    if(job.deleted||rights&&!rights.sees(job.ownerSessionId))continue
    try { authority.workspace(job.ownerSessionId,job) } catch { continue }
    const latest=latestByJob.get(job.id)
    const sessionIds=[job.ownerSessionId,job.report.sessionId,
      job.executor.kind==='existing'?job.executor.sessionId:job.executor.kind==='subagent'?job.executor.parentSessionId:undefined,
      job.reusedSessionId,latest?.executorSessionId].filter(id=>typeof id==='string'&&(!rights||rights.sees(id)))
    const interruption=interruptionOf(runs,job),refusal=refusalOf(job.lastIssue)
    items.push({id:job.id,title:job.title,ownerSessionId:job.ownerSessionId,sessionIds:[...new Set(sessionIds)],
      active:job.active,nextAt:job.nextAt,revision:job.revision,executorKind:job.executor.kind,
      provider:job.executor.provider??null,model:job.executor.model??null,
      status:job.activeRunId?'running':job.active?'active':'paused',lastIssue:job.lastIssue??null,...(interruption?{interruption}:{}),...(refusal?{refusal}:{}),
      ...(waits(job)&&(!rights||rights.sees(job.executor.sessionId??job.reusedSessionId))?{waiting:true}:{})})
  }
  signal.throwIfAborted()
  return {items}
}

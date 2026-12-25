/**
 * What the person of one page call may do. Every answer is the core's, for the action that the same thing needs in the
 * browser; the plugin has no rules of its own. No answer, for any reason, is a refusal.
 */
export function createRights(ctx,invocation) {
  let known=new Map()
  function may(action,kind,id,args) {
    if(typeof id!=='string'||!id)return false
    const key=`${action} ${kind} ${id}`
    if(!known.has(key)) {
      let allowed=false
      // The person is read from the call each time, never from anything stored.
      try{allowed=ctx.remoteAccess.decide({principal:invocation.peer.principal,action,resources:[{kind,id}],...(args?{args}:{})}).kind==='allow'}catch{}
      known.set(key,allowed)
    }
    return known.get(key)
  }
  const sees=id=>may('session/list','session',id)
  const reads=id=>sees(id)&&may('session/page','session',id,{request:{sessionId:id}})
  const writes=id=>sees(id)&&may('session/prompt','session',id,{request:{sessionId:id}})
  const creates=id=>may('session/create','workspace',id,{request:{workspaceId:id}})
  let ids
  /** Error texts come from dsh and may name a session. */
  const namesHidden=text=>{ids??=ctx.workspaceRegistry.list().flatMap(w=>w.sessionIds);return ids.some(id=>text.includes(id)&&!sees(id))}
  const rights={
    /** Forget the answers, so that the next question is asked again. Within one step each is asked once. */
    renew(){known=new Map()},
    sees,reads,writes,
    seesWorkspace:id=>may('workspace/follow','workspace',id),
    /** Whether the person may let this job run: in its own session and in everything it starts, wakes or reads. */
    runs(job) {
      const talks=job.actions.some(action=>action!=='report')
      return writes(job.ownerSessionId)
        &&(['existing','subagent'].includes(job.executor.kind)||creates(job.workspaceId))
        &&[job.executor.sessionId,job.executor.parentSessionId,job.reusedSessionId,job.report.sessionId,...(talks?job.context.sessionIds:[])].filter(Boolean).every(writes)
        &&job.context.sessionIds.every(reads)
    },
    /**
     * Whether this person may let the job carry text between its sessions: start it, read everything it takes text from, and
     * read and write the session that gets the report. `past` are sessions whose text an earlier run may have left behind.
     */
    carries:(job,past=[])=>rights.runs(job)&&[job.executor.sessionId,job.reusedSessionId,job.report.sessionId,...past].filter(Boolean).every(reads),
    /** The job without the ids of sessions that the person may not see. `restricted` says that they cannot start or change it. */
    job(job) {
      const shown=structuredClone(job)
      for(const key of ['sessionId','parentSessionId'])if(shown.executor[key]&&!sees(shown.executor[key]))delete shown.executor[key]
      if(shown.report.sessionId&&!sees(shown.report.sessionId))delete shown.report.sessionId
      if(shown.reusedSessionId&&!sees(shown.reusedSessionId))delete shown.reusedSessionId
      shown.context.sessionIds=shown.context.sessionIds.filter(sees)
      shown.cursorBySession=Object.fromEntries(Object.entries(shown.cursorBySession).filter(([id])=>sees(id)))
      return {...shown,...(rights.runs(job)?{}:{restricted:true})}
    },
    /**
     * The run; without its texts if it used a session that the person may not read. One that did not complete may not have
     * recorded which it used, so there the sessions of the job count too, and any that a text names.
     */
    run(run,job) {
      const used=[run.executorSessionId??job.executor.sessionId,...Object.keys(run.context?.watermarks??{}),...Object.keys(run.context?.cursorBySession??{}),
        ...(run.actions??[]).map(action=>action.targetSessionId),
        ...(run.status==='completed'?[]:[job.executor.sessionId,job.executor.parentSessionId,job.reusedSessionId,job.report.sessionId,...job.context.sessionIds])].filter(Boolean)
      if(used.every(reads)&&(run.status==='completed'||!namesHidden(JSON.stringify([run.output,run.reason,run.cancellationDisposition,run.actions]))))return structuredClone(run)
      const {id,jobId,trigger,occurrenceAt,startedAt,deadlineAt,finishedAt,status}=run
      return {id,jobId,trigger,occurrenceAt,startedAt,deadlineAt,...(finishedAt===undefined?{}:{finishedAt}),status,withheld:true}
    },
  }
  return rights
}

/**
 * What the people may do who wrote in the active turn of this agent: only what each of them may do in the browser with the
 * role they have now. `undefined` on a Host of a single owner, where there is nobody else to ask about.
 * @param hostType answers `tenancy`, `single-owner` or, before that is certain, `undefined`.
 * @param turn reads the state of the active turn. It is read again for every step, because somebody can write meanwhile.
 */
export function createTurnRights(ctx,{hostType,turn}) {
  if(hostType()==='single-owner')return undefined
  let people
  function ofPeople() {
    if(people)return people
    const state=turn()
    const known=hostType()==='tenancy'&&state?.active===true&&!state.stranger
    return people=(known?state.writers:[]).map(({tenantId,subjectId})=>createRights(ctx,{peer:{
      // Without a current role, also for somebody of another organization, this throws, which `may` takes for a refusal.
      get principal() {
        const role=ctx.get('workainIdentity')?.currentRole({tenantId,subjectId})
        if(typeof role!=='string')throw new Error('no current role')
        return {kind:'tenant',tenantId,subjectId,roles:[role]}
      },
    }}))
  }
  const all=question=>value=>{const known=ofPeople();return known.length>0&&known.every(rights=>rights[question](value))}
  return {renew(){people=undefined},sees:all('sees'),writes:all('writes'),runs:all('runs')}
}

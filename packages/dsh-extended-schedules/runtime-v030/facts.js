export function progressProjection(z) {
  return {key:'extendedScheduleProgress',stateVersion:2,
    stateSchema:z.object({seq:z.number().int(),lastHumanSeq:z.number().int(),lastProgressSeq:z.number().int(),
      turnOpen:z.boolean(),lastTurnEnd:z.unknown().nullable(),lastTurnEndAt:z.number().nullable(),approvals:z.array(z.string()).max(128)}).strict(),
    wire:{viewSchema:z.object({turnOpen:z.boolean()}).strict(),view:state=>({turnOpen:state.turnOpen}),summary:false},
    init:()=>({seq:-1,lastHumanSeq:-1,lastProgressSeq:-1,turnOpen:false,lastTurnEnd:null,lastTurnEndAt:null,approvals:[]}),
    apply(state,event) {
      const next={...state,seq:event.seq}
      if(event.type==='turn/start')next.turnOpen=true
      if(event.type==='turn/end'){const time=event.time??event.ts??event.timestamp;next.turnOpen=false;next.lastTurnEnd=event.data.reason;next.lastTurnEndAt=typeof time==='number'&&Number.isFinite(time)?time:null;next.approvals=[]}
      if(event.type==='user/message'&&event.data.source?.kind==='user')next.lastHumanSeq=event.seq
      if(['assistant/message','tool/result','tool/end','step/end'].includes(event.type))next.lastProgressSeq=event.seq
      if(event.type==='approval/asked')next.approvals=[...state.approvals,String(event.data.id)].slice(-128)
      if(event.type==='approval/decided')next.approvals=state.approvals.filter(id=>id!==event.data.id)
      return next
    }}
}

/** Facts are authoritative host state; quoted history remains untrusted data. */
export function createFacts(ctx,progress) {
  const waits=new Map(),disposers=[]
  disposers.push(ctx.on('user-questions/request',async(request,next)=>{
    const id=request.agent?.id
    if(!id)return next()
    waits.set(id,(waits.get(id)??0)+1)
    try{return await next()}finally{const n=(waits.get(id)??1)-1;if(n)waits.set(id,n);else waits.delete(id)}
  }))
  disposers.push(ctx.on('tools/execute',async(exec,next)=>{
    if(!exec.agent||!['ask_user_question','exit_plan_mode'].includes(exec.name))return next()
    const id=exec.agent.id;waits.set(id,(waits.get(id)??0)+1)
    try{return await next()}finally{const n=(waits.get(id)??1)-1;if(n)waits.set(id,n);else waits.delete(id)}
  }))
  function live(agent) {
    const state=progress.stateOf(agent.session)
    let goal,questions=[],questionStateKnown=true
    try{goal=ctx.get('goals')?.get(agent)}catch{goal={activation:'unknown'}}
    try{questions=ctx.sessionProjections.stateOf(agent.session,'userQuestions')?.active??[]}
    catch{questionStateKnown=false}
    const jobService=ctx.get('jobs')
    const jobs=jobService?.list(agent.id).map(j=>({id:j.id,status:j.status}))
    return {...state,status:agent.status,sessionId:agent.id,createdAt:agent.session.header.createdAt,
      nextStep:agent.inbox.nextStep.length,nextTurn:agent.inbox.nextTurn.length,
      waitingForUser:state.approvals.length>0||(waits.get(agent.id)??0)>0||questions.length>0,
      questionStateKnown,goal:goal??null,jobs:jobs??null}
  }
  return {live,async snapshot(job,id,signal) {
    signal?.throwIfAborted()
    const agent=ctx.agents.get(id)
    if(agent)return live(agent)
    const cut=await ctx.sessionQuery.observeSession(id,{signal,projectionMode:'all'})
    try{return {sessionId:id,createdAt:cut.header.createdAt,status:'not-resident',throughSeq:cut.cursor,
      note:'No live activity assertion; cold observation does not authorize a wake or resume.'}}
    finally{cut[Symbol.dispose]()}
  },close(){for(const off of disposers.reverse())off();waits.clear()}}
}

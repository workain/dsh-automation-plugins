import {isDeepStrictEqual} from 'node:util'

/** Id prefix of every job whose creation recorded its setters. Older versions keep the id, so it outlives a rollback. */
export const RECORDED_PREFIX='extended-job-p'
/** Setters named by one job or run; a longer list counts as incomplete. */
export const MAX_SETTERS=64
const NOBODY={turn:[]}

/** One document per job, in a store of its own, because older versions refuse a job with an extra member. */
export function settersDomain(z) {
  const setter=z.union([
    z.object({sessionId:z.string().min(1),turn:z.number().int().nonnegative().optional()}).strict(),
    z.object({principal:z.looseObject({kind:z.string().min(1)})}).strict(),
  ])
  const record=z.object({
    setBy:z.array(setter).max(MAX_SETTERS),
    // Somebody is missing from setBy. Never reset, because nobody can tell who.
    incomplete:z.literal(true).optional(),
    // The only job revision that this record describes. Every edit raises it, also one by an older version.
    revision:z.number().int().positive(),
  }).strict()
  return {name:'extended_schedule_setters',version:1,layout:'per-record',invalidRecords:'backup-and-skip',tables:{setters:{valueSchema:record}}}
}

// Roles and display name can change between two calls of one person.
const identity=setter=>JSON.parse(JSON.stringify(setter,(key,value)=>key==='roles'||key==='displayName'?undefined:value))
const same=(left,right)=>isDeepStrictEqual(identity(left),identity(right))

/** Add who acts now. A repeated turn takes no second place; the caller's newest principal replaces their earlier one. */
function withActing(known,{turn,caller}) {
  const result=[...known]
  for(const setter of turn)if(!result.some(other=>same(other,setter)))result.push(setter)
  if(caller) {
    const index=result.findIndex(other=>same(other,caller))
    if(index===-1)result.push(caller);else result[index]=caller
  }
  return result
}

/**
 * Who set each job: the agent turns and authenticated callers that created or changed it. Only the job's own message
 * names them; no tool result and no UI answer does. A recorded role is the one of that moment and must never be used.
 */
export async function openSetters(ctx,{z,principalOf}) {
  let domain
  try{domain=await ctx.storageDomain.open(settersDomain(z))}
  catch(error){ctx.logger.error(`extended schedules: the record of who set each job could not be opened; job messages say so: ${String(error?.message??error)}`)}
  const warn=(what,error)=>ctx.logger.warn(`extended schedules: ${what}: ${String(error?.message??error)}`)
  async function put(id,setBy,incomplete,revision) {
    if(!domain)throw new Error('the record could not be opened when the Host started')
    await domain.table('setters').put(id,{setBy:setBy.slice(0,MAX_SETTERS),...(incomplete||setBy.length>MAX_SETTERS?{incomplete:true}:{}),revision})
  }
  /** Record that describes exactly the stored job, or undefined. */
  function fitting(job) {
    try{const record=domain?.table('setters').get(job.id);return record?.revision===job.revision?record:undefined}
    catch(error){warn(`who set job ${job.id} could not be read`,error)}
  }
  const recorded=job=>job.id.startsWith(`${RECORDED_PREFIX}-`)
  return {
    /** The store could not be opened, so nobody can say whether a job has a record. The next start may open it. */
    lost:!domain,
    /** Name who acts in one call. Take it before the first await; no argument of the request reaches it. */
    acting({agent,invocation}) {
      const running=agent??ctx.agents.currentInitiator?.()
      const principal=principalOf(invocation)
      // The authority check refuses a call from an unknown agent right after this.
      if(!running?.session)return principal?{turn:[],caller:{principal}}:NOBODY
      const {openTurnStartSeq,lastTurn}=ctx.agents.turnBoundaryOf(running.session)
      return {turn:[{sessionId:running.session.id,...(openTurnStartSeq===null?{}:{turn:lastTurn})}],...(principal?{caller:{principal}}:{})}
    },
    /** Record a new job before it is stored. After a failure the job counts as record-lost. */
    async create(job,acting) {
      try{await put(job.id,withActing([],acting),false,job.revision)}catch(error){warn(`who set job ${job.id} was not recorded`,error)}
    },
    /**
     * Record an editor before the edit is stored, still under the stored revision. A crash before the edit then names one
     * editor too many. A crash after it leaves a record that fits no job, and so does an edit by an older version.
     * Who only pauses the job is not recorded: that gives the job nothing.
     * @returns settles the record under the new revision once the edit is stored; undefined refuses the edit.
     */
    async edit(job,acting,pauseOnly) {
      if(!recorded(job))return async()=>{}
      const known=fitting(job),setBy=pauseOnly?known?.setBy??[]:withActing(known?.setBy??[],acting),incomplete=!known||known.incomplete===true
      try{await put(job.id,setBy,incomplete,job.revision)}
      catch(error){
        warn(`who edits job ${job.id} was not recorded`,error)
        // A pause only stops work, so it goes on.
        if(!pauseOnly)return
      }
      return async revision=>{try{await put(job.id,setBy,incomplete,revision)}catch(error){warn(`who set job ${job.id} was not recorded`,error)}}
    },
    async forget(id) {try{await domain?.table('setters').delete(id)}catch(error){warn(`who set the deleted job ${id} was not removed`,error)}},
    /** What a run's message says about who set the job; runBy asked for this run only. */
    attribution(job,runBy=NOBODY) {
      const record=recorded(job)?fitting(job):undefined
      const setBy=withActing(record?.setBy??[],runBy)
      const unknown=!recorded(job)?'older-build':!record||record.incomplete||setBy.length>MAX_SETTERS?'record-lost':undefined
      return {setBy:setBy.slice(0,MAX_SETTERS),...(unknown?{settersUnknown:unknown}:{})}
    },
    async close(){await domain?.close()},
  }
}

/** For an engine without a record: nothing is refused, and nobody is claimed to be known. */
export const unrecorded={
  acting:()=>NOBODY,async create(){},async edit(){return async()=>{}},async forget(){},attribution:()=>({setBy:[],settersUnknown:'record-lost'}),
}

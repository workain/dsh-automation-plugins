import {createRequire} from 'node:module'
import {isAbsolute} from 'node:path'
import {pathToFileURL} from 'node:url'

/** Resolve runtime contracts from the launcher's trusted installation, never job text. */
export async function loadNative(ctx) {
  const anchor=ctx.profileContext?.installAnchor
  if(typeof anchor!=='string'||!isAbsolute(anchor))throw new Error('Extended schedules requires a profile with a trusted installAnchor')
  const require=createRequire(anchor)
  const load=name=>import(pathToFileURL(require.resolve(name)).href)
  const [llm,agent,scope,protocol,time,schedule,zod]=await Promise.all([
    load('@deepseek-ai/dsh-llm'),load('@deepseek-ai/dsh-agent'),load('@deepseek-ai/dsh-scope'),
    load('@deepseek-ai/dsh-typert-protocol'),load('@deepseek-ai/dsh-util-time'),load('@deepseek-ai/dsh-schedule'),load('zod'),
  ])
  return {...llm,...agent,...scope,...protocol,RRule:time.RRule,schedule,z:zod.z}
}

export function timingOf(native) {
  const prepare=(expression,now)=>{
    const parsed=native.RRule.parse(expression,{rejectIneffectiveSetPositions:true})
    if(parsed.kind!=='accepted')throw new Error(`Invalid recurrence: ${parsed.detail??parsed.reason}`)
    const next=parsed.rule.next(now)
    if(next===undefined)throw new Error('Recurrence has no future occurrence')
    return {rrule:parsed.rule.expression,nextAt:Date.parse(next)}
  }
  const advance=(job,now)=>{
    const value=native.schedule.resolveRecurringOccurrence({id:job.id,kind:'rrule',title:job.title,prompt:job.instruction,
      rrule:job.rrule,scheduledAt:new Date(job.nextAt).toISOString()},now)
    return {occurrenceAt:Date.parse(value.occurrenceAt),nextAt:value.nextScheduledAt===undefined?null:Date.parse(value.nextScheduledAt)}
  }
  return {prepare,advance}
}

export function controlProjection(z) {
  const person=z.object({tenantId:z.string().min(1).max(256),subjectId:z.string().min(1).max(256)}).strict()
  const empty=active=>({active,human:false,writers:[],stranger:false,relayIds:[],overflow:false})
  return {key:'extendedScheduleControlTurn',stateVersion:3,
    // `writers` are the members of an organization who wrote in this turn, `stranger` says that somebody else did too.
    stateSchema:z.object({active:z.boolean(),human:z.boolean(),writers:z.array(person).max(64),stranger:z.boolean(),relayIds:z.array(z.string()).max(64),overflow:z.boolean()}).strict(),
    init:()=>empty(false),
    apply(state,event){
      if(event.type==='turn/start')return empty(true)
      if(event.type==='turn/end')return empty(false)
      if(event.type!=='user/message'||!state.active)return state
      const message=event.data,source=message?.source
      // With `via` a plugin wrote in the name of this person, for example because an agent asked for it.
      if(source?.kind==='user'&&!Object.hasOwn(source,'via')) {
        const {principal,rpcId}=source,next={...state,human:true}
        // Nobody signed it. The Telegram bot marks its messages, also where it does not know the sender.
        if(principal===undefined)return typeof rpcId==='string'&&/^telegram(-post)?:/.test(rpcId)?{...next,stranger:true}:next
        // The recorded role is left out: only the one at the moment of a check counts.
        const parsed=principal?.kind==='tenant'?person.safeParse({tenantId:principal.tenantId,subjectId:principal.subjectId}):undefined
        if(!parsed?.success)return {...next,stranger:true}
        const {tenantId,subjectId}=parsed.data
        if(state.writers.some(one=>one.tenantId===tenantId&&one.subjectId===subjectId))return next
        return state.writers.length>=64?{...next,stranger:true}:{...next,writers:[...state.writers,parsed.data]}
      }
      if(source?.kind==='goal'||source?.kind==='runtime-context')return state
      if(state.relayIds.length>=64)return {...state,overflow:true}
      return {...state,relayIds:[...state.relayIds,String(message?.id??event.seq)]}
    }}
}
export function modelPolicyProjection(z) {
  return {key:'subagentModelSelectionPolicy',stateVersion:1,
    stateSchema:z.array(z.object({provider:z.string().min(1),model:z.string().min(1)}).strict()).min(1).nullable(),init:()=>null,
    apply(state,event){if(state!==null||event.type!=='subagent/model-selection-policy')return state
      if(!Array.isArray(event.data.allowedModels)||!event.data.allowedModels.length)throw new Error('Invalid recorded model policy')
      return event.data.allowedModels.map(route=>({provider:route.provider,model:route.model}))},
  }
}

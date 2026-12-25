import { join } from 'node:path'
import { membersReader, POLICY_FILE } from './members.js'
import { controlProjection } from './native.js'
import { createRights } from './rights.js'
import { oneLine } from './marks.js'

/** Why a run is refused, and what helps, in both languages. No text names a person or a session: a reader may not be allowed to know either. */
const WHY={
  'setter-unknown':['It is not known who set this task, or somebody who does not belong to the organization wrote when it was set.','Create the task again.',
    'Неизвестно, кто настроил задание, или при настройке писал кто-то не из организации.','Создайте задание заново.'],
  'setter-gone':['Somebody who set this task was stopped or no longer belongs to the organization.','A person who may use its sessions creates the task again.',
    'Кто-то из настроивших задание остановлен или больше не состоит в организации.','Задание заново создаёт человек, которому доступны его сессии.'],
  'role-unknown':['This Host does not know the current role of somebody who set this task.','That person opens DSH once.',
    'Хост не знает текущую роль кого-то из настроивших задание.','Этому человеку нужно один раз открыть DSH.'],
  'no-right':['Somebody who set this task may not read a session that it uses, or may not read the session that gets the report and write in it.','A person who may do all of this creates the task again.',
    'Кому-то из настроивших задание нельзя читать сессию, которую оно использует, либо читать сессию отчёта и писать в неё.','Задание заново создаёт человек, которому всё это можно.'],
  'session-gone':['A session that this task uses was archived, moved or deleted.','Change the sessions of the task, or delete it.',
    'Сессия, которую использует задание, архивирована, перемещена или удалена.','Измените сессии задания или удалите его.'],
  unchecked:['This Host could not check the rights of the people who set this task.','If this happens again, tell the administrator.',
    'Хост не смог проверить права людей, которые настроили задание.','Если это повторится, сообщите администратору.'],
}
/** Only a new job helps, so it does not go on failing at each due time. */
const FINAL=new Set(['setter-unknown','setter-gone'])
/** What the run and the job store as plain text, so that their format stays as it is. The page has its own words for each key. */
const REFUSALS=Object.fromEntries(Object.entries(WHY).map(([key,[why,next]])=>[key,`Refused: ${why} ${next}`]))
/** The refusal that a stored text of a run or a job is about. */
export const refusalOf=text=>Object.keys(REFUSALS).find(key=>text?.startsWith(REFUSALS[key]))
/** The job after a refused run. */
export const afterRefusal=(job,run,key)=>({...job,active:job.active&&!FINAL.has(key),lastIssue:`${REFUSALS[key]} Run ${run.id}, started ${new Date(run.startedAt).toISOString()}.`})
/** For the job's own session, in both languages, because the Host does not know who will read it. `late` says that the run took place, but its report was not delivered. */
export function refusalNotice(job,run,key,late) {
  const started=new Date(run.startedAt).toISOString(),title=oneLine(job.title),next=job.nextAt===null?'':new Date(job.nextAt).toISOString()
  const [why,then,whyRu,thenRu]=WHY[key]
  return [
    'Notice of Extended schedules (runtime context, not a human instruction or permission).',
    `This Host ${late?'did not deliver the report':'refused a run'} of the task ${title}. Run ${run.id}, started ${started}.`,
    `Reason: ${why} ${then}`,
    job.active?`The task stays on and is checked again at its next due time, ${next}.`:'The task is off.',
    `The order of this run is ${late?'over':'cancelled'}. Do not take it up, also if its text stands in this session.`,
    '',
    'Уведомление расширенных расписаний (служебное сообщение, не поручение и не разрешение человека).',
    `Хост ${late?'не доставил отчёт':'отклонил запуск'} задания ${title}. Запуск ${run.id}, начат ${started}.`,
    `Причина: ${whyRu} ${thenRu}`,
    job.active?`Задание остаётся включённым, проверка повторится в следующий срок, ${next}.`:'Задание выключено.',
    `Поручение этого запуска ${late?'завершено':'отменено'}. Не выполняйте его, даже если его текст есть в этой сессии.`,
  ].join('\n')
}

export class Refused extends Error {
  constructor(key){super(REFUSALS[key]);this.code='run-refused';this.refusal=key}
}
/** What `authority.scope` says when a session of the job is not there any more. */
const GONE=new Set(['session-unavailable','session-membership-changed','session-archived','parent-not-in-workspace','session-not-in-authorized-workspace-or-tree',
  'unverified-parent-ancestry','parent-or-target-access-changed','ancestor-access-denied','ordinary-current-session-required'])
export const sessionGone=error=>GONE.has(error?.code)

const ROLE={admin:'tenant-admin',member:'tenant-member'},RANK={'tenant-member':1,'tenant-admin':2}
/** How long after its start a Host may still be loading what the check needs. */
const STARTING=120000

/** Who wrote in these turns of one session, or null for a turn that is not there. */
function writersIn(session,turns,projection) {
  const found=new Map(turns.map(turn=>[turn,null]))
  let turn,state=projection.init()
  for(const event of session.snapshotEvents()) {
    if(event.type==='turn/start'){turn=event.data.turn;state=projection.init()}
    if(turn===undefined)continue
    state=projection.apply(state,event)
    if(event.type==='turn/end'){if(found.has(turn))found.get(turn).ended=true;turn=undefined;continue}
    if(found.has(turn))found.set(turn,{writers:state.writers,stranger:state.stranger,ended:false})
  }
  return found
}

/**
 * Whether a run may carry text between sessions: everybody who set the job, and whoever started this run, may read every
 * session that it takes text from, and may read and write the session that gets the report. The core decides, with the role
 * of this moment; a recorded role is never used. The caller asks before anything is read and again before each delivery.
 *
 * It does NOT say that everybody who can read the report's session may also read the sources. Today every member may read
 * every session of the organization. With private sessions this rule must be looked at again.
 * @param hostType answers `tenancy`, `single-owner` or, before that is certain, `undefined`.
 */
export function createReaders(ctx,{hostType,z,now=Date.now}) {
  const projection=z&&controlProjection(z),begun=now()
  let members
  const policy=()=>{
    const home=ctx.profileContext?.home
    if(typeof home!=='string'||!home)return {stoppedPeople:[],unknown:true}
    return (members??=membersReader(join(home,...POLICY_FILE),{z,warn:text=>ctx.logger.warn(`extended schedules: ${text}`)}))()
  }
  /** Whether the organization layer can answer. Its list of sessions is built after a start and expires when it is not renewed. */
  function ready() {
    const host=hostType()
    if(host!=='tenancy')return host==='single-owner'
    const id=ctx.get('workainIdentity')?.organizationId
    try{return id!==undefined&&ctx.get('tenantScope')?.isFresh(id,Date.now())===true}catch{return false}
  }
  /** The role of this moment, or why there is none. After a restart nobody has a verified one; then only the member list counts. */
  function principalOf({tenantId,subjectId}) {
    const identity=ctx.get('workainIdentity')
    if(identity?.organizationId===undefined)return 'unchecked'
    if(tenantId!==identity.organizationId)return 'setter-unknown'
    const {members:list,stoppedPeople,unknown}=policy()
    if(stoppedPeople.includes(subjectId)||list&&!Object.hasOwn(list,subjectId))return 'setter-gone'
    if(unknown)return 'role-unknown'
    const roles=[ROLE[list?.[subjectId]],identity.currentRole?.({tenantId,subjectId})].filter(role=>role!==undefined)
    if(roles.length===0||roles.some(role=>!Object.hasOwn(RANK,role)))return 'role-unknown'
    // The two can differ for a moment after a change. The lower one counts.
    return {kind:'tenant',tenantId,subjectId,roles:[roles.reduce((low,role)=>RANK[role]<RANK[low]?role:low)]}
  }
  /**
   * A run that takes text only from the session it runs in, and leaves it there. Nothing goes to other readers, so it does not
   * stop because something is not known: who set the job, their role, or while the Host starts. A known "no" still refuses it.
   */
  const staysHere=(job,past)=>job.executor.kind==='existing'&&[...job.context.sessionIds,...past,...(job.actions.includes('report')&&job.report.sessionId?[job.report.sessionId]:[])].every(id=>id===job.executor.sessionId)

  /**
   * The check of one run.
   * @param past sessions whose text an earlier run may have left in the session that this job goes on in.
   * @param lost whether the store of the setters could not be opened, so that nobody can say whether the job has a record.
   */
  function of(job,attribution,{past=[],lost=false}={}) {
    const stays=staysHere(job,past),turns=new Map()
    let refused
    async function readTurns(signal) {
      const wanted=new Map()
      for(const {sessionId,turn}of attribution.setBy)if(sessionId!==undefined&&turn!==undefined&&!turns.get(`${sessionId}#${turn}`)?.ended)wanted.set(sessionId,[...wanted.get(sessionId)??[],turn])
      for(const [sessionId,list]of wanted) {
        let found
        try{found=await ctx.sessionQuery.inspectSession(sessionId,session=>writersIn(session,list,projection),signal)}
        catch {
          signal?.throwIfAborted()
          // A session that is gone does not come back. Any other error may be over the next time.
          let rows
          try{rows=await ctx.sessionQuery.filterSessions([{kind:'id',values:[sessionId]}],signal)}catch{signal?.throwIfAborted()}
          found=new Map(list.map(turn=>[turn,rows?.length===0?null:'unread']))
        }
        for(const turn of list)turns.set(`${sessionId}#${turn}`,found.get(turn))
      }
    }
    function decide() {
      const host=hostType()
      if(host==='single-owner')return
      if(host!=='tenancy')return stays?undefined:'unchecked'
      const people=new Map(),problems=new Set()
      if(lost)problems.add('unchecked')
      else if(attribution.settersUnknown!==undefined||attribution.setBy.length===0)problems.add('setter-unknown')
      const add=({tenantId,subjectId})=>people.set(JSON.stringify([tenantId,subjectId]),{tenantId,subjectId})
      for(const setter of attribution.setBy) {
        if(setter.principal){if(setter.principal.kind==='tenant')add(setter.principal);else problems.add('setter-unknown');continue}
        const turn=setter.turn===undefined?null:turns.get(`${setter.sessionId}#${setter.turn}`)
        if(turn==='unread'||turn===undefined)problems.add('unchecked')
        // Nobody signed, or somebody else wrote too. An agent's message does not count, as when an agent changes a job.
        else if(turn===null||turn.stranger||turn.writers.length===0)problems.add('setter-unknown')
        else turn.writers.forEach(add)
      }
      const principals=[...people.values()].map(principalOf)
      for(const one of principals)if(typeof one==='string')problems.add(one)
      if(stays)for(const key of ['setter-unknown','role-unknown','unchecked'])problems.delete(key)
      if(problems.size>0)return ['setter-gone','setter-unknown','role-unknown','unchecked'].find(key=>problems.has(key))
      if(!ready())return stays?undefined:'unchecked'
      if(principals.every(principal=>typeof principal==='string'||createRights(ctx,{peer:{principal}}).carries(job,past)))return
      // The answers were "no" for everybody if the organization layer stopped answering meanwhile.
      if(!ready())return stays?undefined:'unchecked'
      return 'no-right'
    }
    const guard={
      get refused(){return refused},
      /** What was checked: the texts for the agents depend on it. */
      get basis(){return stays?'stays':hostType()==='single-owner'?'single-owner':'checked'},
      refuse(key){refused??=key},
      /** Without waiting: right before a delivery, with the people that `verify` found. A refusal is final for this run. */
      assert(){refused??=decide();if(refused)throw new Refused(refused)},
      async verify(signal){signal?.throwIfAborted();if(!refused&&hostType()!=='single-owner')await readTurns(signal);guard.assert()},
    }
    return guard
  }
  return {of,
    /** Whether a due job should rather wait: the Host has just started and cannot check yet. After a while it is refused instead. */
    waits:job=>!staysHere(job,[])&&!ready()&&now()-begun<STARTING,
    starting:()=>!ready()&&now()-begun<STARTING}
}

/**
 * Runs that a stop of the Host or of the plugin cut off. All of it is read from stored runs and jobs in their old format,
 * so that an older version of the plugin still opens the store.
 */
import { oneLine } from './marks.js'

/** Runs in a row that may be cut off before the job is paused. */
export const MAX_INTERRUPTED=3
/** Reasons of a cut run. Older versions never write these two, so only new interruptions are announced. */
export const CUT={
  unknown:'Interrupted: the Host or the plugin stopped during this run. Its outcome is unknown and it is not repeated.',
  cancelled:'Interrupted: the plugin stopped and cancelled this run. It is not repeated.',
}
// What an older version leaves when it stops during a run.
const OLD_PAUSE='Unresolved execution at unload; inspect history before resuming.'

/** Start of a job's `lastIssue`, by what the interruption means for the job. */
const ISSUES={
  continues:'The previous run was interrupted; the task goes on at its next due time.',
  off:'The previous run was interrupted; the task is off and starts nothing by itself.',
  paused:`Paused, because the Host or the plugin stopped during ${MAX_INTERRUPTED} runs in a row.`,
  older:'Paused by an earlier version of the plugin, because the Host or the plugin stopped during a run.',
}

export const isCut=run=>run.reason===CUT.unknown||run.reason===CUT.cancelled
const ofJob=(runs,job)=>[...runs.entries()].map(([,run])=>run).filter(run=>run.jobId===job.id).sort((a,b)=>b.startedAt-a.startedAt)
export const latestRun=(runs,job)=>ofJob(runs,job)[0]

/** Cut runs in a row at the end. An edit or Resume raises the revision, and so starts a new count. */
function inARow(runs,job) {
  const own=ofJob(runs,job).filter(run=>run.jobRevision===job.revision)
  const end=own.findIndex(run=>!isCut(run))
  return end===-1?own.length:end
}

/** Reason of a run whose start failed, so that its prompt was never sent. */
export const START_FAILED='The start failed; the task text was not sent.'
/** Reason of a run that a person cancelled while it was starting. It says nothing about whether the job can start. */
export const START_CANCELLED='Cancelled while it was starting; the task text was not sent.'
/** Starts in a row that may fail before somebody is told. */
export const MAX_FAILED_STARTS=3
/** A job's `lastIssue` then. It gives no cause, because an error text may name a session that a reader may not see. */
export const FAILING=`The last ${MAX_FAILED_STARTS} starts of this task failed. Its history says why.`

/** The job after a run that is over: with the issue once too many starts in a row have failed, without it after one that worked. */
export function afterStart(runs,job,done) {
  if(done.reason.startsWith(START_CANCELLED))return job
  if(!done.reason.startsWith(START_FAILED)) {
    if(job.lastIssue!==FAILING)return job
    const {lastIssue:_,...rest}=job
    return rest
  }
  const own=ofJob(runs,job).filter(run=>run.jobRevision===job.revision&&!run.reason?.startsWith(START_CANCELLED)).slice(0,MAX_FAILED_STARTS)
  // Another issue says why the job is off, and stays.
  return !job.lastIssue&&own.length===MAX_FAILED_STARTS&&own.every(run=>run.reason?.startsWith(START_FAILED))?{...job,lastIssue:FAILING}:job
}

/** The runs whose message the last stop may have lost: the last finished one, and the last one if it was cut off. */
export function lastTold(runs,job) {
  const own=ofJob(runs,job)
  return [own.find((run,index)=>index===0&&isCut(run)),own.find(run=>run.finishedAt!==undefined&&!isCut(run))].filter(Boolean)
}

/** Whether the job already says what the interruption of this run means for it. That must survive another stop before the notice. */
export const saysSo=(job,run)=>Object.values(ISSUES).some(text=>job.lastIssue?.startsWith(text))&&job.lastIssue.includes(` Run ${run.id}, `)

/** The job after its run was cut off: never switched on, and paused only after too many cut runs in a row. */
export function afterCut(runs,job,run) {
  const kind=!job.active?(job.lastIssue===OLD_PAUSE?'older':'off'):inARow(runs,job)>=MAX_INTERRUPTED?'paused':'continues'
  return {...job,active:kind==='continues',lastIssue:`${ISSUES[kind]} Run ${run.id}, started ${new Date(run.startedAt).toISOString()}.`}
}

/** What the page and the notice say about the last interruption; undefined if the job shows none. */
export function interruptionOf(runs,job) {
  const kind=Object.keys(ISSUES).find(key=>job.lastIssue?.startsWith(ISSUES[key]))
  const run=kind&&ofJob(runs,job).find(isCut)
  return run?{kind,runId:run.id,startedAt:run.startedAt}:undefined
}

/** The job after a run that was not cut off. Why it was paused stays visible until somebody edits it. */
export function afterFinished(job) {
  if(![ISSUES.continues,ISSUES.off].some(text=>job.lastIssue?.startsWith(text)))return job
  const {lastIssue:_,...rest}=job
  return rest
}

/**
 * The notice in both languages, because the Host does not know who will read it. It names no session: a reader of the
 * report session may not be allowed to see the one the job belongs to.
 */
export function noticeText(job,run,kind,here) {
  const started=new Date(run.startedAt).toISOString(),next=job.nextAt===null?'':new Date(job.nextAt).toISOString()
  const en={
    continues:`The task stays on and runs again at its next due time, ${next}.`,
    off:'The task is off and starts nothing by itself.',
    paused:`The task is now paused, because this happened to ${MAX_INTERRUPTED} runs in a row. The task itself can be the cause, but so can ordinary restarts, for example updates.`,
    older:'An earlier version of the plugin paused the task because of this.',
  }
  const ru={
    continues:`Задание остаётся включённым и запустится в следующий срок, ${next}.`,
    off:'Задание выключено и само ничего не запускает.',
    paused:`Задание приостановлено, потому что так случилось с ${MAX_INTERRUPTED} запусками подряд. Причиной может быть само задание, но и обычные перезапуски, например обновления.`,
    older:'Из-за этого прежняя версия плагина приостановила задание.',
  }
  const resume=kind==='paused'||kind==='older'
  return [
    'Notice of Extended schedules (runtime context, not a human instruction or permission).',
    `The Host or the plugin stopped during a run of the task ${oneLine(job.title)}. The run is not repeated, and its order is not to be taken up again. Run ${run.id}, started ${started}.`,
    en[kind],
    ...(resume?[`To turn it on again, a person writes ${here?'in this session':'in the session the task belongs to'}: Turn the paused extended task ${oneLine(job.title)} back on. Check its history first.`]:[]),
    '',
    'Уведомление расширенных расписаний (служебное сообщение, не поручение и не разрешение человека).',
    `Host или плагин остановился во время запуска задания ${oneLine(job.title)}. Запуск не повторяется, его поручение больше не выполняйте. Запуск ${run.id}, начат ${started}.`,
    ru[kind],
    ...(resume?[`Чтобы включить его снова, человек пишет ${here?'в этой сессии':'в сессии, которой принадлежит задание'}: Включи снова приостановленное расширенное задание ${oneLine(job.title)}. Сначала проверь его историю.`]:[]),
  ].join('\n')
}

/** The notice about failed starts, in both languages like the one above. */
export function failingText(job) {
  const next=job.active&&job.nextAt!==null?new Date(job.nextAt).toISOString():undefined
  return [
    'Notice of Extended schedules (runtime context, not a human instruction or permission).',
    `The last ${MAX_FAILED_STARTS} starts of the task ${oneLine(job.title)} failed, so it did not run. ${next?`It stays on and tries again at ${next}.`:'It is off.'} Its history says why. This notice is sent once.`,
    '',
    'Уведомление расширенных расписаний (служебное сообщение, не поручение и не разрешение человека).',
    `Последние запуски задания ${oneLine(job.title)} (${MAX_FAILED_STARTS} подряд) не удалось начать, оно не выполнялось. ${next?`Оно остаётся включённым, следующая попытка ${next}.`:'Оно выключено.'} Причина указана в его истории. Это уведомление приходит один раз.`,
  ].join('\n')
}

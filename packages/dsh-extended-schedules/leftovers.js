import { failure } from './authority.js'
import { whereIs } from './messages.js'
import { markIn, textOf } from './prompts.js'

const START=/^Scheduled instruction \(schedule=([^,\s]+), run=([^)\s]+)\)\./

/**
 * Prompts of runs that no longer exist. dsh keeps a session's queue on disk, so after a kill the prompt of a cut run may
 * still wait there. Whoever wakes the session next would start it, without the limits of a scheduled run.
 *
 * To be created before the plugin waits for anything: dsh waits for the listeners of `agent/created` before a message can
 * start a turn, so from here on nobody is faster. Sessions that were open already are cleaned in `open`.
 */
export function createLeftovers(ctx) {
  const early=new WeakSet(ctx.agents.list()),ready=Promise.withResolvers()
  let runs,isLive
  /**
   * Only the plugin's own prompt, of a stored run, under the id that this run has recorded, and only if the run is over.
   * @param found runs of which the queue has already given a prompt.
   */
  function isLeftover(agent,message,found) {
    const source=message.source
    let run,own=false
    if(source?.kind==='extended-schedule') {
      run=runs.get(source.runId)
      own=run?.messageId===message.id&&run.jobId===source.scheduleId
    } else if(source?.kind==='user') {
      // A subagent's prompt is a plain user message, and somebody else's may quote it. Until dsh has told its id, the run has
      // the mark of its secret. An older version recorded nothing then, so there only the first in the queue counts.
      const text=textOf(message)??'',named=START.exec(text)
      run=named?runs.get(named[2]):undefined
      own=run?.initialSource==='user'&&run.executorSessionId===agent.id&&run.jobId===named[1]&&!found.has(run.id)
        &&(run.messageId===undefined||[message.id,markIn(text)].includes(run.messageId))
      if(own)found.add(run.id)
    }
    return own&&!isLive(run.id)
  }
  /** Take them out of the queue. Throws if one stays, and then the caller must not wake the session. */
  function clear(agent) {
    if(!runs)failure('plugin-unloaded')
    const found=new Set()
    for(const message of [...agent.inbox.nextTurn,...agent.inbox.nextStep])
      if(isLeftover(agent,message,found)&&!agent.inbox.remove(message.id))failure('leftover-prompt-not-removed')
  }
  function tidy(agent) {
    try{clear(agent)}
    catch(error){ctx.logger.warn(`extended schedules: the waiting prompt of an interrupted run may still start in session ${agent.id}: ${String(error.message).slice(0,512)}`)}
  }
  const off=ctx.on('agent/created',async({agent})=>{await ready.promise;if(runs)tidy(agent)})
  return {
    clear,
    open(table,live) {
      runs=table;isLive=live
      for(const agent of ctx.agents.list())tidy(agent)
      ready.resolve()
    },
    /** Whether a session that was open before the plugin has started the prompt of this run again in this process, or its open turn has just taken it. */
    startedAgain(run) {
      const agent=run.startedAt<performance.timeOrigin&&run.messageId?ctx.agents.get(run.executorSessionId):undefined
      if(!early.has(agent))return false
      const events=agent.session.snapshotEvents()
      return whereIs(events,run.messageId)==='taken'||events.some(event=>event.type==='user/message'&&event.data.id===run.messageId&&event.time>=performance.timeOrigin)
    },
    close(){off();runs=undefined;ready.resolve()},
  }
}

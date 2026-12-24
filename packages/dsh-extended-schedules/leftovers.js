import { failure } from './authority.js'
import { whereIs } from './messages.js'
import { markIn, textOf } from './prompts.js'

const START=/^Scheduled instruction \(schedule=([^,\s]+), run=([^)\s]+)\)\./

/**
 * A job's prompt runs only with the limits of its job: its run has bound it to its agent. Any other one leaves the queue, for
 * example that of a run that was cut off, since dsh keeps a session's queue on disk. If one still gets into a step, it is
 * taken out before the model sees it.
 *
 * To be created before the plugin waits for anything: dsh waits for the listeners of `agent/created` before a message can
 * start a turn, so from here on nobody is faster. Sessions that were open already are cleaned in `open`.
 */
export function createLeftovers(ctx) {
  const early=new WeakSet(ctx.agents.list()),ready=Promise.withResolvers()
  let runs,bindingOf
  const named=message=>START.exec(message.content?.[0]?.text??'')
  /**
   * The run of a subagent's prompt, which is a plain user message, and somebody else's may quote it. Until dsh has told its
   * id, the run has the mark of its secret. An older version recorded nothing then, so there the first line has to do.
   */
  function childRun(agent,message) {
    const found=message.source?.kind==='user'?named(message):null,run=found?runs?.get(found[2]):undefined
    return run?.initialSource==='user'&&run.executorSessionId===agent.id&&run.jobId===found[1]
      &&(run.messageId===undefined||[message.id,markIn(textOf(message)??'')].includes(run.messageId))?run:undefined
  }
  const isPrompt=(agent,message)=>message.source?.kind==='extended-schedule'||childRun(agent,message)!==undefined
  /** The binding of exactly this prompt in this agent. */
  function bindingFor(agent,message) {
    const binding=bindingOf?.(agent.id)
    if(binding?.agent!==agent)return
    return (binding.policy.messageId===undefined?childRun(agent,message)?.id===binding.runId:binding.policy.messageId===message.id)?binding:undefined
  }
  const isLoose=(agent,message)=>{const binding=bindingFor(agent,message);return isPrompt(agent,message)&&(!binding||binding.turn!==undefined)}
  /** Take the loose ones out of the queue. Throws if one stays, and then the caller must not wake the session. */
  function clear(agent) {
    if(!runs)failure('plugin-unloaded')
    for(const message of [...agent.inbox.nextTurn,...agent.inbox.nextStep])
      if(isLoose(agent,message)&&!agent.inbox.remove(message.id))failure('leftover-prompt-not-removed')
  }
  function tidy(agent) {
    try{clear(agent)}
    catch(error){ctx.logger.warn(`extended schedules: a prompt without its run could not be taken out of the queue of session ${agent.id}; it is held back when its turn comes: ${String(error.message).slice(0,512)}`)}
  }
  const offs=[
    ctx.on('agent/created',async({agent})=>{await ready.promise;if(runs)tidy(agent)}),
    // Somebody has moved, changed or put back a message of the queue.
    ctx.on('agent/inbox/inserted',({agent,message})=>{if(runs&&isLoose(agent,message))tidy(agent)}),
    // The last check, around the listeners of everybody else.
    ctx.on('agent/pre-step',async({agent,turn,step,messages},next)=>{
      const mayBe=message=>message.source?.kind==='extended-schedule'||message.source?.kind==='user'&&named(message)
      if(messages.some(mayBe))await ready.promise
      const others=messages.filter(message=>!isPrompt(agent,message))
      if(step===1&&messages.length>0&&others.length===0&&!messages.some(message=>bindingFor(agent,message)))return {kind:'reject'}
      const decision=await next()
      // Also what another listener has added.
      if(decision.kind!=='enter'||!decision.messages.some(mayBe))return decision
      await ready.promise
      const bound=message=>{const binding=bindingFor(agent,message);return binding?.active===true&&binding.turn===turn}
      const kept=decision.messages.filter(message=>!isPrompt(agent,message)||bound(message))
      if(kept.length===decision.messages.length)return decision
      ctx.logger.warn(`extended schedules: a prompt without its run was held back in session ${agent.id}`)
      // A later step of a turn goes on without it.
      return step===1&&others.length===0?{kind:'reject'}:{...decision,messages:kept}
    },{prepend:true}),
  ]
  return {
    clear,
    /** @param binding answers the binding of a session's agent, if it has one. */
    open(table,binding) {
      runs=table;bindingOf=binding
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
    close(){for(const off of offs)off();runs=undefined;ready.resolve()},
  }
}

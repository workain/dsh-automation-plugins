export const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
/** `hint` is for an agent: what the code means and what to do instead. */
export const failure = (code,hint) => { const e = new Error(`Extended schedules: ${code}${hint?`. ${hint}`:''}`); e.code=code; throw e }

export function createAuthority(ctx,{readTurnState}) {
  function workspace(ownerId, expected) {
    if (!validId(ownerId)) failure('invalid-owner')
    const matches = ctx.workspaceRegistry.list().filter(w=>w.sessionIds.includes(ownerId))
    if(matches.length!==1) failure('owner-needs-one-registered-workspace')
    const w=matches[0]
    if(w.sessionIds.length>5000) failure('workspace-over-limit')
    if(expected&&(w.id!==expected.workspaceId||w.createdAt!==expected.workspaceCreatedAt)) failure('workspace-registration-changed')
    if(ctx.workspaceRegistry.archivedSessionIds.includes(ownerId)) failure('owner-archived')
    if(!ctx.remoteAccess.allows({kind:'workspace',id:w.id})||!ctx.remoteAccess.allows({kind:'session',id:ownerId})) failure('access-denied')
    return {id:w.id,createdAt:w.createdAt,path:w.path,sessionIds:[...w.sessionIds]}
  }
  async function root(id,signal) {
    signal?.throwIfAborted()
    const rows=await ctx.sessionQuery.filterSessions([{kind:'id',values:[id]}],signal)
    signal?.throwIfAborted()
    if(rows.length!==1||rows[0].header.id!==id||rows[0].header.origin==='subagent'||rows[0].formatStatus==='migration-required') failure('ordinary-current-session-required')
    return rows[0].header
  }
  async function actor(input,mutating=false) {
    const signal=input?.signal
    if(!signal||typeof signal.throwIfAborted!=='function') failure('invalid-actor')
    signal.throwIfAborted()
    let id
    if(input.kind==='agent') {
      const a=input.agent
      if(!a||ctx.agents.get(a.id)!==a||a.session?.id!==a.id||a.session.header.origin==='subagent') failure('invalid-caller')
      id=a.id
      if(mutating) {
        const state=readTurnState(a.session)
        // Context/agent replies cannot grant authority, nor revoke a real user
        // request in this same active turn. A relay-only turn still has human=false.
        if(!state?.active||state.human!==true) failure('job-control-requires-owner-task-not-agent-message')
      }
    } else if(input.kind==='human') id=input.ownerSessionId
    else failure('invalid-actor')
    const w=workspace(id)
    await root(id,signal)
    workspace(id,{workspaceId:w.id,workspaceCreatedAt:w.createdAt})
    return {ownerSessionId:id,workspaceId:w.id,workspaceCreatedAt:w.createdAt,workspace:w,signal,kind:input.kind}
  }
  function visible(job,a) {
    if(job.workspaceId!==a.workspaceId||job.workspaceCreatedAt!==a.workspaceCreatedAt) failure('job-not-in-current-workspace')
    workspace(job.ownerSessionId,job)
    return job
  }
  async function scope(job,id,signal) {
    signal?.throwIfAborted()
    const w=workspace(job.ownerSessionId,job)
    if(!validId(id)||ctx.workspaceRegistry.archivedSessionIds.includes(id)||!ctx.remoteAccess.allows({kind:'session',id})) failure('session-unavailable')
    if(w.sessionIds.includes(id)) {
      await root(id,signal)
      const fresh=workspace(job.ownerSessionId,job)
      signal?.throwIfAborted()
      if(!fresh.sessionIds.includes(id)||ctx.workspaceRegistry.archivedSessionIds.includes(id)||!ctx.remoteAccess.allows({kind:'session',id})) failure('session-membership-changed')
      return {workspace:fresh,descendant:false}
    }
    const parent=job.executor.kind==='subagent'?job.executor.parentSessionId:job.ownerSessionId
    if(!w.sessionIds.includes(parent)) failure('parent-not-in-workspace')
    const rows=await ctx.subagents.listDescendants(parent,signal)
    signal?.throwIfAborted()
    if(!rows.some(row=>row.kind==='child'&&row.id===id)) failure('session-not-in-authorized-workspace-or-tree')
    const edges=new Map(rows.filter(row=>row.kind==='child').map(row=>[row.id,row]))
    const ancestorIds=[];let cursor=id
    while(cursor!==parent) {
      const edge=edges.get(cursor)
      if(!edge||!validId(edge.parentId)||ancestorIds.includes(edge.parentId)||ancestorIds.length>=32)failure('unverified-parent-ancestry')
      cursor=edge.parentId;ancestorIds.push(cursor)
    }
    const fresh=workspace(job.ownerSessionId,job)
    if(!fresh.sessionIds.includes(parent)||!ctx.remoteAccess.allows({kind:'session',id:parent})||!ctx.remoteAccess.allows({kind:'session',id})) failure('parent-or-target-access-changed')
    if(ctx.workspaceRegistry.archivedSessionIds.includes(id)||ancestorIds.some(ancestor=>ctx.workspaceRegistry.archivedSessionIds.includes(ancestor))) failure('session-archived')
    if(ancestorIds.some(ancestor=>!ctx.remoteAccess.allows({kind:'session',id:ancestor})))failure('ancestor-access-denied')
    return {workspace:fresh,descendant:true,parentSessionId:parent,ancestorIds}
  }
  return {actor,workspace,visible,scope,root}
}

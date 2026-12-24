import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { createLifecycleService } from '../lifecycle.js'
import { ownerAccess, recordsOnly, turnOf } from './owner-access.mjs'

function deferred() {
  let resolve
  const promise = new Promise(yes => { resolve = yes })
  return { promise, resolve }
}

function fixture() {
  let clock = 1_000_000, minted = 0, sequence = 0, service
  const rows = new Map(), agents = new Map(), headers = new Map(), denied = new Set(), hooks = {}, titles = new Map()
  const workspace = { id: 'workspace', createdAt: '2026-01-01', sessionIds: [] }
  const other = { id: 'other', createdAt: '2026-01-02', sessionIds: [] }
  const turn = turnOf()
  const disposals = []
  function add(id, { live = true, origin, foreign = false } = {}) {
    const header = { id, origin }
    const agent = { id, session: { id, header }, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      followup: mock.fn(() => assert.fail('lifecycle must never prompt')) }
    headers.set(id, header)
    ;(foreign ? other : workspace).sessionIds.push(id)
    if (live) agents.set(id, agent)
    return agent
  }
  const sender = add('sender'), target = add('target')
  const table = {
    get: key => rows.has(key) ? structuredClone(rows.get(key)) : undefined,
    entries: () => [...rows].map(([key, value]) => [key, structuredClone(value)]),
    get size() { return rows.size },
    put: mock.fn(async (key, value) => {
      await hooks.put?.(key, value)
      rows.set(key, structuredClone(value))
    }),
  }
  const registry = {
    list: mock.fn(() => [workspace, other]),
    get: mock.fn(id => [workspace, other].find(w => w.id === id)),
    archivedSessionIds: [],
    // Simulate the Host's awaited queue and middleware chain. The native archive
    // mutates registry state only after the guard has admitted it.
    archiveSession: mock.fn(async (sessionId, options) => {
      await hooks.archiveQueue?.(sessionId)
      await service.guardArchive({ sessionId }, async () => {
        await Promise.resolve()
        await hooks.archiveNext?.(sessionId)
        return 'native-check-result'
      })
      registry.archivedSessionIds.push(sessionId)
      await hooks.archived?.(sessionId, options)
    }),
  }
  const ctx = {
    // No agent presets here: child-session.test.mjs has them, with the real permissions and records.
    get: name => name === 'sessionTitle' ? {} : undefined,
    agents: { get: mock.fn(id => agents.get(id)) }, workspaceRegistry: registry,
    remoteAccess: { allows: mock.fn(({ id }) => !denied.has(id)) },
    sessionQuery: {
      readTitleSnapshot:mock.fn(async id=>{await hooks.titleRead?.(id);return {title:titles.get(id)}}),
      filterSessions: mock.fn(async (filters, signal) => {
        await hooks.lookup?.(filters, signal)
        return headers.has(filters[0].values[0]) ? [{ header: headers.get(filters[0].values[0]) }] : []
      }),
      observeSession: mock.fn(async (id, options) => {
        const observation = { header: headers.get(id),
          projections: { values: { inbox: { 'next-turn': [], 'next-step': [] } } },
          [Symbol.dispose]: mock.fn(() => disposals.push(id)) }
        await hooks.observe?.(observation, id, options)
        return observation
      }),
    },
    sessionController: {rename:mock.fn(async ({sessionId,title})=>{
      await hooks.rename?.(sessionId,title);titles.set(sessionId,{title,source:{kind:'user'},eventSeq:10});return {title,seq:10};
    }), create: mock.fn(async options => {
      const result = await hooks.create?.(options) ?? { sessionId: options.sessionId, agentPreset: 'native-default' }
      if (result?.sessionId) { const agent = add(result.sessionId); await hooks.created?.(agent) }
      return result
    }) },
    sessions: { flush: mock.fn(async session => hooks.flush ? hooks.flush(session) : true) },
  }
  const mint = mock.fn(() => hooks.mint ? hooks.mint() : `minted-${++minted}`)
  const readTurnState = mock.fn(() => turn)
  const makeService = () => createLifecycleService(ctx, { table, access: ownerAccess(session => readTurnState(session)), children: recordsOnly(), normalizeTitle:text=>text.trim().replace(/\s+/gu,' '), now: () => clock, mint })
  service = makeService()
  const exec = (agent = sender, signal = new AbortController().signal) => ({ agent, signal })
  const run = (kind = 'create', args = {}, execution = exec(), svc = service) => svc.execute(kind,
    { operationId: `op-${++sequence}`, ...(kind === 'archive' ? { sessionId: 'target' } : {}), ...args }, execution)
  return { service, makeService, ctx, registry, workspace, other, sender, target, rows, table, agents, headers,
    denied, turn, hooks, titles, add, exec, run, mint, readTurnState, disposals, tick: n => { clock += n } }
}
const fails = (fn, code) => assert.rejects(async () => await fn(), { message: `Session lifecycle: ${code}` })
const noNative = f => {
  assert.equal(f.ctx.sessionController.create.mock.callCount(), 0)
  assert.equal(f.registry.archiveSession.mock.callCount(), 0)
}

test('naming is verified inside creation and included in durable idempotency',async()=>{
  const f=fixture(),args={operationId:'named-once',title:'Emiliano',targetGroup:['Guard','Team']};
  const first=await f.run('create',args);
  assert.equal(first.status,'completed');assert.equal(first.naming,'confirmed');assert.equal(first.title,'Guard/Team/Emiliano');
  assert.deepEqual(first.targetGroup,['Guard','Team']);assert.equal(first.created,true);
  const duplicate=await f.run('create',args,f.exec(),f.makeService());
  assert.deepEqual(duplicate,{...first,duplicate:true});assert.equal(f.ctx.sessionController.create.mock.callCount(),1);
  assert.equal(f.ctx.sessionController.rename.mock.callCount(),1);
  for(const changed of [{title:'Other'},{targetGroup:['Wrong']}])await fails(()=>f.run('create',{...args,...changed}),'operation-id-reused-with-different-operation');
});

test('inheritGroup snapshots caller user group and receipts never regroup on replay',async()=>{
  const f=fixture();f.titles.set('sender',{title:'Guard/Orchestrators/Lead',source:{kind:'user'},eventSeq:1});
  const args={operationId:'inherited',title:'Worker',inheritGroup:true};const first=await f.run('create',args);
  assert.equal(first.title,'Guard/Orchestrators/Worker');
  f.titles.set('sender',{title:'Other/Lead',source:{kind:'user'},eventSeq:2});
  assert.deepEqual(await f.run('create',args),{...first,duplicate:true});
  assert.equal(f.ctx.sessionController.create.mock.callCount(),1);
});

test('failed naming returns created identity without silent completion or duplicate creation',async()=>{
  const f=fixture();f.hooks.rename=()=>{throw Error('rename failed');};
  const args={operationId:'partial-name',title:'Worker',inheritGroup:true};const result=await f.run('create',args);
  assert.equal(result.status,'unknown');assert.equal(result.created,true);assert.equal(result.naming,'unconfirmed');
  assert.match(result.note,/Do not create another/);
  assert.deepEqual(await f.run('create',args),{...result,duplicate:true});assert.equal(f.ctx.sessionController.create.mock.callCount(),1);
});

test('external rename during persistence cannot produce a falsely confirmed creation',async()=>{
  const f=fixture();f.hooks.flush=session=>{f.titles.set(session.id,{title:'Other',source:{kind:'user'},eventSeq:11});return true;};
  const result=await f.run('create',{title:'Expected',targetGroup:['Team']});assert.equal(result.status,'unknown');assert.equal(result.created,true);
});

test('unavailable naming rejects before creating an orphan, but unnamed creation stays optional',async()=>{
  const f=fixture();delete f.ctx.sessionController.rename;
  await fails(()=>f.run('create',{title:'Worker'}),'naming-unavailable');noNative(f);
  assert.equal((await f.run()).status,'completed');
});

for(const mutation of ['abort','access','busy'])test(`known created identity survives post-create ${mutation}`,async()=>{
  const f=fixture(),ac=new AbortController();
  f.hooks.created=target=>{if(mutation==='abort')ac.abort();else if(mutation==='access')f.denied.add('sender');else target.status='running';};
  const result=await f.run('create',{title:'Named',targetGroup:['Team']},f.exec(f.sender,ac.signal));
  assert.equal(result.status,'unknown');assert.equal(result.created,true);assert.equal(result.sessionId,'minted-1');
});

for(const mutation of ['access','archived','busy','pending','identity'])test(`final naming readback revalidates ${mutation}`,async()=>{
  const f=fixture();let reads=0;
  f.hooks.titleRead=id=>{if(id!=='minted-1'||++reads!==2)return;
    if(mutation==='access')f.denied.add(id);
    else if(mutation==='archived')f.registry.archivedSessionIds.push(id);
    else if(mutation==='busy')f.agents.get(id).status='running';
    else if(mutation==='pending')f.agents.get(id).inbox.nextTurn.push({});
    else f.agents.set(id,{...f.agents.get(id)});
  };
  const result=await f.run('create',{title:'Named',targetGroup:['Team']});
  assert.equal(result.status,'unknown');assert.equal(result.created,true);assert.equal(result.naming,'unconfirmed');
});

for(const kind of ['create','archive'])test(`${kind} remains allowed for a direct human request followed by monitor context`,async()=>{
 const f=fixture();Object.assign(f.turn,turnOf({person:true,relays:['monitor-report']}));
 const result=await f.run(kind);assert.equal(result.status,'completed');
});
for(const kind of ['create','archive'])test(`${kind} relay-only context that the ledger does not know grants no permission`,async()=>{
 const f=fixture();Object.assign(f.turn,turnOf({relays:['monitor-report']}));
 await assert.rejects(async()=>f.run(kind),{message:'Session access: message-without-record'});noNative(f);
});
test('a contextual flood cannot revoke a genuine direct user request',async()=>{
 const f=fixture();Object.assign(f.turn,turnOf({person:true,relays:Array(64).fill('context'),overflow:true}));
 assert.equal((await f.run()).status,'completed');
});

test('native default create reserves exact identity and workspace, never prompts, and flushes new blank root', async () => {
  const f = fixture()
  f.hooks.create = options => {
    assert.deepEqual([...f.rows.values()].map(r => [r.status, r.sessionId, r.workspaceId]), [['reserved', 'minted-1', 'workspace']])
    assert.deepEqual(options, { sessionId: 'minted-1', workspaceId: 'workspace' })
  }
  const receipt = await f.run()
  assert.deepEqual(receipt, { operation: 'create', sessionId: 'minted-1', workspaceId: 'workspace',
    status: 'completed', duplicate: false, agentPreset: 'native-default', naming:'not-requested', note: 'Created a blank session without prompting the model.' })
  assert.deepEqual(f.ctx.sessionQuery.filterSessions.mock.calls[0].arguments[0], [{ kind: 'id', values: ['minted-1'] }])
  const fresh = f.agents.get('minted-1')
  assert.equal(f.ctx.sessions.flush.mock.calls[0].arguments[0], fresh.session)
  assert.equal(fresh.session.header.origin, undefined)
  for (const agent of f.agents.values()) assert.equal(agent.followup.mock.callCount(), 0)
  assert.deepEqual(f.table.put.mock.calls.map(c => c.arguments[1].status), ['reserved', 'completed'])
})

for (const live of [true, false]) test(`archive ${live ? 'live' : 'cold'} idle root observes and disposes without activation or stopActivity`, async () => {
  const f = fixture(); if (!live) f.agents.delete('target')
  const execution = f.exec(), receipt = await f.run('archive', {}, execution)
  assert.equal(receipt.status, 'completed')
  assert.deepEqual(f.ctx.sessionQuery.observeSession.mock.calls[0].arguments,
    ['target', { projectionMode: 'all', signal: execution.signal }])
  assert.deepEqual(f.disposals, ['target'])
  assert.deepEqual(f.registry.archiveSession.mock.calls[0].arguments, ['target'])
  assert.deepEqual(f.registry.archivedSessionIds, ['target'])
  assert.equal(f.agents.has('target'), live)
  assert.equal(f.ctx.sessions.flush.mock.callCount(), 0)
  assert.equal(f.target.followup.mock.callCount(), 0)
})

for (const [name, setup, code] of [
  ['missing caller', f => ({ signal: f.exec().signal }), 'invalid-caller'],
  ['missing signal', f => ({ agent: f.sender }), 'invalid-caller'],
  ['impostor', f => f.exec({ ...f.sender }), 'invalid-caller'],
  ['session identity', f => { f.sender.session.id = 'wrong'; return f.exec() }, 'invalid-caller'],
  ['invalid caller id', f => { f.sender.id = '../bad'; return f.exec() }, 'invalid-caller'],
  ['unregistered', f => { f.workspace.sessionIds = ['target']; return f.exec() }, 'caller-needs-one-registered-workspace'],
  ['ambiguous workspace', f => { f.other.sessionIds.push('sender'); return f.exec() }, 'caller-needs-one-registered-workspace'],
  ['archived caller', f => { f.registry.archivedSessionIds.push('sender'); return f.exec() }, 'caller-archived'],
  ['subagent caller', f => { f.sender.session.header.origin = 'subagent'; return f.exec() }, 'root-sessions-only'],
  ['denied caller', f => { f.denied.add('sender'); return f.exec() }, 'access-denied'],
  ['denied workspace', f => { f.denied.add('workspace'); return f.exec() }, 'access-denied'],
  ['invalid workspace', f => { f.workspace.id = '../bad'; return f.exec() }, 'workspace-unavailable-or-over-limit'],
  ['missing incarnation', f => { delete f.workspace.createdAt; return f.exec() }, 'workspace-unavailable-or-over-limit'],
  ['oversized workspace', f => { f.workspace.sessionIds.push(...Array(4999).fill('extra')); return f.exec() }, 'workspace-unavailable-or-over-limit'],
]) test(`scope rejects ${name}`, async () => {
  const f = fixture(), execution = setup(f)
  for (const kind of ['create', 'archive']) await fails(() => f.run(kind, {}, execution), code)
  noNative(f); assert.equal(f.rows.size, 0)
})

for (const [name, setup, code] of [
  ['self', f => { f.target = f.sender }, 'self-archive-not-allowed'],
  ['foreign', f => { f.target = f.add('foreign', { foreign: true }) }, 'target-not-in-current-workspace'],
  ['denied', f => f.denied.add('target'), 'access-denied'],
  ['subagent header', f => { f.headers.get('target').origin = 'subagent' }, 'target-not-a-root-session'],
  ['subagent live identity', f => { f.target.session.header = { id: 'target', origin: 'subagent' } }, 'root-sessions-only'],
  ['active', f => { f.target.status = 'running' }, 'target-active'],
  ['next turn', f => f.target.inbox.nextTurn.push({}), 'target-has-pending-input'],
  ['next step', f => f.target.inbox.nextStep.push({}), 'target-has-pending-input'],
]) test(`archive rejects ${name}`, async () => {
  const f = fixture(); setup(f)
  await fails(() => f.run('archive', { sessionId: f.target.id }), code)
  noNative(f); assert.equal(f.rows.size, 0)
})

for (const [name, mutate, code] of [
  ['wrong header identity', o => { o.header = { id: 'different' } }, 'target-not-a-root-session'],
  ['cold subagent', o => { o.header = { id: 'target', origin: 'subagent' } }, 'target-not-a-root-session'],
  ['missing inbox', o => { delete o.projections.values.inbox }, 'target-inbox-unavailable'],
  ['malformed queue', o => { o.projections.values.inbox['next-step'] = {} }, 'target-inbox-unavailable'],
  ['pending turn', o => o.projections.values.inbox['next-turn'].push({}), 'target-has-pending-input'],
  ['pending step', o => o.projections.values.inbox['next-step'].push({}), 'target-has-pending-input'],
]) test(`cold observation ${name} rejects and disposes`, async () => {
  const f = fixture(); f.agents.delete('target'); f.hooks.observe = mutate
  await fails(() => f.run('archive'), code)
  assert.deepEqual(f.disposals, ['target']); noNative(f)
})

for (const kind of ['create', 'archive']) {
  test(`${kind} durable operationId deduplicates concurrently and after restart`, async () => {
    const f = fixture(), args = { operationId: 'stable' }
    const [first, second] = await Promise.all([f.run(kind, args), f.run(kind, args)])
    const third = await f.run(kind, args, f.exec(), f.makeService())
    assert.equal(first.status, 'completed')
    assert.deepEqual(second, { ...first, duplicate: true }); assert.deepEqual(third, second)
    assert.equal(f.rows.size, 1)
    assert.equal((kind === 'create' ? f.ctx.sessionController.create : f.registry.archiveSession).mock.callCount(), 1)
  })
  for (const status of ['reserved', 'unknown']) test(`${kind} durable ${status} receipt never redelivers`, async () => {
    const f = fixture(), args = { operationId: 'uncertain' }
    await f.run(kind, args)
    const [key, row] = [...f.rows][0]; f.rows.set(key, { ...row, status })
    const counts = [f.ctx.sessionController.create.mock.callCount(), f.registry.archiveSession.mock.callCount()]
    const receipt = await f.run(kind, args, f.exec(), f.makeService())
    // Whether an archive happened can be read afterwards, so its receipt is completed then.
    assert.equal(receipt.status, kind === 'archive' ? 'completed' : 'unknown'); assert.equal(receipt.duplicate, true)
    assert.deepEqual([f.ctx.sessionController.create.mock.callCount(), f.registry.archiveSession.mock.callCount()], counts)
  })
}

for (const status of ['reserved', 'unknown', 'rejected']) test(`an archive that is ${status} and did not happen is carried out by the same call`, async () => {
  const f = fixture(), args = { operationId: 'cut-off' }
  await f.run('archive', args)
  const [key, row] = [...f.rows][0]; f.rows.set(key, { ...row, status }); f.registry.archivedSessionIds.length = 0
  const receipt = await f.run('archive', args, f.exec(), f.makeService())
  assert.deepEqual([receipt.status, receipt.duplicate, f.registry.archivedSessionIds, f.rows.size], ['completed', false, ['target'], 1])
  // One that a person took out of the archive stays there.
  f.registry.archivedSessionIds.length = 0
  assert.deepEqual([(await f.run('archive', args)).duplicate, f.registry.archivedSessionIds], [true, []])
})

test('operationId conflicts on kind, target and workspace incarnation', async () => {
  const f = fixture(); await f.run('create', { operationId: 'same' })
  await fails(() => f.run('archive', { operationId: 'same' }), 'operation-id-reused-with-different-operation')
  await f.run('archive', { operationId: 'archive' }); f.add('second')
  await fails(() => f.run('archive', { operationId: 'archive', sessionId: 'second' }), 'operation-id-reused-with-different-operation')
  f.workspace.createdAt = 'replacement'
  await fails(() => f.run('create', { operationId: 'same' }), 'operation-id-reused-with-different-operation')
  assert.equal(f.ctx.sessionController.create.mock.callCount(), 1); assert.equal(f.registry.archiveSession.mock.callCount(), 1)
})

for (const status of ['reserved', 'completed', 'unknown', 'rejected']) test(`storage failure saving ${status} poisons service`, async () => {
  const f = fixture()
  if (status === 'unknown') f.hooks.flush = () => false
  f.hooks.put = (_key, row) => {
    if (status === 'rejected' && row.status === 'reserved') f.denied.add('workspace')
    if (row.status === status) throw Error('simulated storage failure')
  }
  await fails(() => f.run(), 'storage-uncertain-reload-required')
  f.denied.clear()
  for (const kind of ['create', 'archive']) await fails(() => f.run(kind), 'storage-uncertain-reload-required')
  assert.equal(f.ctx.sessionController.create.mock.callCount(), ['reserved', 'rejected'].includes(status) ? 0 : 1)
})

for (const [name, setup] of [
  ['inactive', f => { f.turn.active = false }], ['missing state', f => f.readTurnState.mock.mockImplementation(() => undefined)],
  ['overflow', f => { Object.assign(f.turn, turnOf({ person: false, overflow: true })) }], ['relay driven', f => Object.assign(f.turn, turnOf({ relays: ['relay-message'] }))],
]) test(`${name} turn rejects lifecycle actions`, async () => {
  const f = fixture(); setup(f)
  const message = { inactive: 'Session access: no-active-turn', 'missing state': 'Session access: no-active-turn',
    overflow: 'Session access: active-turn-unavailable-or-over-limit', 'relay driven': 'Session access: message-without-record' }[name]
  for (const kind of ['create', 'archive']) await assert.rejects(async () => await f.run(kind), { message })
  noNative(f); assert.equal(f.rows.size, 0)
})

for (const [kind, input] of [
  ['other', { operationId: 'op' }], ['create', null], ['create', []], ['create', {}],
  ['create', { operationId: '../bad' }], ['create', { operationId: 'x'.repeat(129) }],
  ['create', { operationId: 'op', prompt: 'hello' }], ['create', { operationId: 'op', sessionId: 'override' }],
  ['archive', { operationId: 'op' }], ['archive', { operationId: 'op', sessionId: '../bad' }],
  ['archive', { operationId: 'op', sessionId: 'target', stopActivity: true }],
]) test(`invalid arguments ${kind} ${JSON.stringify(input)}`, async () => {
  const f = fixture(); await fails(() => f.service.execute(kind, input, f.exec()), 'invalid-arguments'); noNative(f)
})

for (const kind of ['create', 'archive']) test(`${kind} rate limit and exact minute reset`, async () => {
  const f = fixture(), limit = kind === 'create' ? 4 : 12
  for (let n = 0; n < limit; n++) await f.run(kind)
  await fails(() => f.run(kind), 'rate-limit')
  f.tick(60000); assert.equal((await f.run(kind)).status, 'completed')
})

test('ledger at 10000 rejects new operations but permits durable receipt reads', async () => {
  const f = fixture(), first = await f.run('create', { operationId: 'known' })
  for (let n = 1; n < 10000; n++) f.rows.set(`filler-${n}`, { sender: 'other', createdAt: 0, kind: 'create' })
  await fails(() => f.run(), 'durable-ledger-full')
  assert.deepEqual(await f.run('create', { operationId: 'known' }), { ...first, duplicate: true })
})

test('queue admits at most 64 waiting operations and drains after cancellation', async () => {
  const f = fixture(), entered = deferred(), gate = deferred(), controller = new AbortController()
  f.hooks.lookup = async () => { entered.resolve(); await gate.promise }
  const first = f.run('create', {}, f.exec(f.sender, controller.signal))
  const results = [assert.rejects(first, { name: 'AbortError' })]
  await entered.promise
  for (let n = 1; n < 64; n++) results.push(assert.rejects(f.run('create', {}, f.exec(f.sender, controller.signal)), { name: 'AbortError' }))
  await fails(() => f.run(), 'operation-queue-full')
  controller.abort(); gate.resolve(); await Promise.all(results)
  f.hooks.lookup = undefined
  assert.equal((await f.run()).status, 'completed')
})

for (const kind of ['create', 'archive']) {
  test(`${kind} cancellation before entry and during observation/lookup prevents native action`, async () => {
    const f = fixture(), controller = new AbortController(); controller.abort()
    await assert.rejects(async () => f.run(kind, {}, f.exec(f.sender, controller.signal)), { name: 'AbortError' })
    const later = new AbortController()
    f.hooks[kind === 'create' ? 'lookup' : 'observe'] = () => later.abort()
    await assert.rejects(async () => f.run(kind, {}, f.exec(f.sender, later.signal)), { name: 'AbortError' })
    noNative(f); assert.equal(f.rows.size, 0)
    if (kind === 'archive') assert.deepEqual(f.disposals, ['target'])
  })
  test(`${kind} cancellation after reservation persists rejected receipt`, async () => {
    const f = fixture(), controller = new AbortController()
    f.hooks.put = (_key, row) => { if (row.status === 'reserved') controller.abort() }
    const receipt = await f.run(kind, {}, f.exec(f.sender, controller.signal))
    assert.equal(receipt.status, 'rejected'); assert.equal(receipt.reason, 'admission-changed-before-operation')
    noNative(f)
  })
  for (const phase of ['lookup', 'reservation']) for (const change of ['membership', 'incarnation', 'identity', 'archive', 'access']) {
    test(`${kind} TOCTOU ${change} at ${phase}`, async () => {
      const f = fixture()
      const mutate = () => {
        if (change === 'membership') f.workspace.sessionIds = ['target']
        if (change === 'incarnation') f.workspace.createdAt = 'changed'
        if (change === 'identity') f.agents.set('sender', { ...f.sender })
        if (change === 'archive') f.registry.archivedSessionIds.push('sender')
        if (change === 'access') f.denied.add('workspace')
      }
      if (phase === 'reservation') f.hooks.put = (_key, row) => { if (row.status === 'reserved') mutate() }
      else f.hooks[kind === 'create' ? 'lookup' : 'observe'] = mutate
      if (phase === 'reservation') assert.equal((await f.run(kind)).status, 'rejected')
      else await fails(() => f.run(kind), { membership: 'caller-needs-one-registered-workspace', incarnation: 'workspace-registration-changed',
        identity: 'invalid-caller', archive: 'caller-archived', access: 'access-denied' }[change])
      noNative(f)
    })
  }
}

for (const phase of ['observation', 'reservation', 'native queue']) for (const change of ['active', 'pending', 'membership']) {
  test(`archive TOCTOU ${change} at ${phase}`, async () => {
    const f = fixture()
    const mutate = () => {
      if (change === 'active') f.target.status = 'running'
      if (change === 'pending') f.target.inbox.nextStep.push({})
      if (change === 'membership') f.workspace.sessionIds = ['sender']
    }
    if (phase === 'observation') f.hooks.observe = mutate
    if (phase === 'reservation') f.hooks.put = (_key, row) => { if (row.status === 'reserved') mutate() }
    if (phase === 'native queue') f.hooks.archiveNext = mutate
    if (phase === 'observation') await fails(() => f.run('archive'), { active: 'target-active', pending: 'target-has-pending-input', membership: 'target-not-in-current-workspace' }[change])
    else assert.equal((await f.run('archive')).status, phase === 'reservation' ? 'rejected' : 'unknown')
    assert.deepEqual(f.registry.archivedSessionIds, [])
    assert.equal(f.registry.archiveSession.mock.callCount(), phase === 'native queue' ? 1 : 0)
  })
}

test('archive guard awaits next, preserves result, and binds admission only to our asynchronous call', async () => {
  const f = fixture(), entered = deferred(), gate = deferred(), order = []
  let queued = false
  f.hooks.archiveQueue = async id => { if (id === 'target' && !queued) { queued = true; entered.resolve(); await gate.promise } }
  const pending = f.run('archive'); await entered.promise
  f.target.status = 'running'
  // Same target and registry, but outside our ALS context: native UI call proceeds.
  await f.registry.archiveSession('target')
  assert.deepEqual(f.registry.archivedSessionIds, ['target'])
  f.registry.archivedSessionIds.length = 0
  gate.resolve()
  assert.equal((await pending).status, 'unknown')
  assert.deepEqual(f.registry.archivedSessionIds, [])
  const result = await f.service.guardArchive({ sessionId: 'target' }, async () => {
    order.push('next'); await Promise.resolve(); order.push('next resolved'); return 42
  })
  order.push('guard resolved'); assert.equal(result, 42)
  assert.deepEqual(order, ['next', 'next resolved', 'guard resolved'])
  await assert.rejects(() => f.service.guardArchive({ sessionId: 'target' }, async () => { throw Error('native failure') }), /native failure/)
})

for (const fallback of ['fallback-id', undefined]) test(`native create fallback ${fallback} is durable unknown without retry`, async () => {
  const f = fixture(); f.hooks.create = () => ({ sessionId: fallback })
  const receipt = await f.run('create', { operationId: 'fallback' })
  assert.equal(receipt.status, 'unknown'); assert.equal(receipt.sessionId, fallback ?? 'minted-1')
  assert.equal(f.ctx.sessions.flush.mock.callCount(), 0)
  assert.deepEqual(await f.run('create', { operationId: 'fallback' }, f.exec(), f.makeService()), { ...receipt, duplicate: true })
  assert.equal(f.ctx.sessionController.create.mock.callCount(), 1)
})

for (const failure of ['throws', 'flush false', 'flush throws', 'missing attachment', 'busy new session', 'pending new session', 'subagent new session']) test(`create ${failure} yields durable unknown`, async () => {
  const f = fixture()
  if (failure === 'throws') f.hooks.create = () => { throw Error('native uncertainty') }
  if (failure.startsWith('flush')) f.hooks.flush = () => { if (failure === 'flush throws') throw Error('disk'); return false }
  if (failure === 'missing attachment') f.registry.get.mock.mockImplementation(() => undefined)
  if (failure.endsWith('new session')) f.hooks.created = agent => {
    if (failure === 'busy new session') agent.status = 'running'
    if (failure === 'pending new session') agent.inbox.nextTurn.push({})
    if (failure === 'subagent new session') agent.session.header.origin = 'subagent'
  }
  const receipt = await f.run('create', { operationId: 'failed' })
  assert.equal(receipt.status, 'unknown'); assert.equal(receipt.reason, 'operation-or-persistence-not-confirmed')
  assert.deepEqual(await f.run('create', { operationId: 'failed' }, f.exec(), f.makeService()), { ...receipt, duplicate: true })
  assert.equal(f.ctx.sessionController.create.mock.callCount(), 1)
})

for (const id of ['../bad', 'sender', 'target']) test(`mint rejects invalid or existing identity ${id}`, async () => {
  const f = fixture(); f.hooks.mint = () => id
  await fails(() => f.run(), id === 'target' ? 'minted-session-id-already-exists' : 'invalid-minted-session-id')
  noNative(f); assert.equal(f.rows.size, 0)
})

test('close waits for admission, cancels queued operations and rejects future calls', async () => {
  const f = fixture(), gate = deferred(), entered = deferred()
  f.hooks.lookup = async () => { entered.resolve(); await gate.promise }
  const first = assert.rejects(f.run(), /Session lifecycle: plugin-unloaded$/)
  await entered.promise
  const second = assert.rejects(f.run('archive'), /Session lifecycle: plugin-unloaded$/)
  let settled = false
  const closing = f.service.close().then(() => { settled = true })
  await Promise.resolve(); assert.equal(settled, false)
  gate.resolve(); await Promise.all([first, second, closing])
  for (const kind of ['create', 'archive']) await fails(() => f.run(kind), 'plugin-unloaded')
  await f.service.close(); noNative(f)
})

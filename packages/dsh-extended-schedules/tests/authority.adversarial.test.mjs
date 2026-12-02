import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthority, validId } from '../authority.js';

function fixture() {
  const workspace = { id: 'workspace', createdAt: 'incarnation-1', path: '/unused', sessionIds: ['owner', 'peer', 'parent'] };
  const rows = new Map(workspace.sessionIds.map(id => [id, { header: { id, origin: 'root' }, formatStatus: 'current' }]));
  const denied = new Set(), agents = new Map(); let turn = { active: true, human: true, overflow: false, relayIds: [] };
  const ctx = { workspaceRegistry: { list: () => [workspace], archivedSessionIds: [] }, remoteAccess: { allows: value => !denied.has(`${value.kind}:${value.id}`) }, agents,
    sessionQuery: { async filterSessions(filters) { const row = rows.get(filters[0].values[0]); return row ? [row] : []; } },
    subagents: { async listDescendants() { return [{ kind: 'child', id: 'child', parentId: 'parent' }, { kind: 'other', id: 'nonchild' }]; } } };
  const authority = createAuthority(ctx, { readTurnState: () => turn });
  const job = { workspaceId: workspace.id, workspaceCreatedAt: workspace.createdAt, ownerSessionId: 'owner', executor: { kind: 'subagent', parentSessionId: 'parent' } };
  const signal = new AbortController().signal;
  const input = { kind: 'human', ownerSessionId: 'owner', signal };
  return { ctx, authority, workspace, rows, denied, agents, job, signal, input, setTurn: value => { turn = value; } };
}

test('identifiers reject path-like, oversized and non-string identities', () => {
  for (const value of ['', '../owner', '/owner', 'a'.repeat(129), null, {}, 1, 'a b', 'owner\n']) assert.equal(validId(value), false);
  for (const value of ['owner', 'a:b.c-d_0', 'a'.repeat(128)]) assert.equal(validId(value), true);
});

test('actor rejects ambiguous, reincarnated, archived and remotely denied workspaces', async () => {
  for (const mode of ['ambiguous', 'reincarnated', 'archived', 'remote']) {
    const f = fixture();
    if (mode === 'ambiguous') f.ctx.workspaceRegistry.list = () => [f.workspace, { ...f.workspace, id: 'other' }];
    if (mode === 'reincarnated') f.ctx.sessionQuery.filterSessions = async () => { f.workspace.createdAt = 'incarnation-2'; return [f.rows.get('owner')]; };
    if (mode === 'archived') f.ctx.workspaceRegistry.archivedSessionIds.push('owner');
    if (mode === 'remote') f.denied.add('workspace:workspace');
    await assert.rejects(f.authority.actor(f.input, true), /workspace|archived|access-denied/);
  }
});

for (const mode of ['subagent', 'migration', 'missing', 'wrong-id']) test(`ordinary roots reject ${mode} session rows`, async () => {
  const f = fixture();
  if (mode === 'subagent') f.rows.get('owner').header.origin = 'subagent';
  if (mode === 'migration') f.rows.get('owner').formatStatus = 'migration-required';
  if (mode === 'missing') f.rows.delete('owner');
  if (mode === 'wrong-id') f.rows.get('owner').header.id = 'someone-else';
  await assert.rejects(f.authority.actor(f.input), /ordinary-current-session-required/);
});

test('real user authority survives contextual relays but never carries into a relay-only turn', async()=>{
  const f=fixture(),agent={id:'owner',session:{id:'owner',header:{origin:'root'}}};f.agents.set(agent.id,agent);
  f.setTurn({active:true,human:true,overflow:true,relayIds:['agent-context']});
  assert.equal((await f.authority.actor({kind:'agent',agent,signal:f.signal},true)).ownerSessionId,'owner');
  f.setTurn({active:true,human:false,overflow:false,relayIds:[]});
  await assert.rejects(f.authority.actor({kind:'agent',agent,signal:f.signal},true),/owner-task-not-agent-message/);
});

test('agent identity is exact and mutating control requires a direct active owner task', async () => {
  const f = fixture(), agent = { id: 'owner', session: { id: 'owner', header: { origin: 'root' } } };
  f.agents.set(agent.id, agent);
  const input = { kind: 'agent', agent, signal: f.signal };
  assert.equal((await f.authority.actor(input, true)).ownerSessionId, 'owner');
  await assert.rejects(f.authority.actor({ ...input, agent: { ...agent } }, true), /invalid-caller/);
  for (const state of [{ active: false, overflow: false, relayIds: [] }, { active: true, human:false, overflow: true, relayIds: [] }, { active: true, human:false, overflow: false, relayIds: ['relay'] }]) {
    f.setTurn({ human: true, ...state }); await assert.rejects(f.authority.actor(input, true), /owner-task-not-agent-message/);
    assert.equal((await f.authority.actor(input, false)).ownerSessionId, 'owner');
  }
});

for (const mutation of ['membership', 'archive', 'incarnation', 'remote']) test(`scope rechecks ${mutation} after asynchronous root lookup`, async () => {
  const f = fixture(); f.ctx.sessionQuery.filterSessions = async () => {
    if (mutation === 'membership') f.workspace.sessionIds = f.workspace.sessionIds.filter(id => id !== 'peer');
    if (mutation === 'archive') f.ctx.workspaceRegistry.archivedSessionIds.push('peer');
    if (mutation === 'incarnation') f.workspace.createdAt = 'incarnation-2';
    if (mutation === 'remote') f.denied.add('session:peer');
    return [f.rows.get('peer')];
  };
  await assert.rejects(f.authority.scope(f.job, 'peer', f.signal), /membership-changed|registration-changed|session-unavailable|access-denied/);
});

test('descendant scope checks exact selected parent and child row kind', async () => {
  const f = fixture(); let selected;
  const descendants = f.ctx.subagents.listDescendants;
  f.ctx.subagents.listDescendants = async id => { selected = id; return descendants(id); };
  assert.equal((await f.authority.scope(f.job, 'child', f.signal)).descendant, true); assert.equal(selected, 'parent');
  await assert.rejects(f.authority.scope(f.job, 'nonchild', f.signal), /authorized-workspace-or-tree/);
  await assert.rejects(f.authority.scope(f.job, 'outside', f.signal), /authorized-workspace-or-tree/);
  f.ctx.workspaceRegistry.archivedSessionIds.push('child'); await assert.rejects(f.authority.scope(f.job, 'child', f.signal), /unavailable|archived/);
});

for (const mutation of ['parent-membership', 'parent-access', 'target-access', 'parent-archive', 'incarnation']) test(`descendant scope rejects ${mutation} race during tree lookup`, async () => {
  const f = fixture(); f.ctx.subagents.listDescendants = async () => {
    if (mutation === 'parent-membership') f.workspace.sessionIds = ['owner', 'peer'];
    if (mutation === 'parent-access') f.denied.add('session:parent');
    if (mutation === 'target-access') f.denied.add('session:child');
    if (mutation === 'parent-archive') f.ctx.workspaceRegistry.archivedSessionIds.push('parent');
    if (mutation === 'incarnation') f.workspace.createdAt = 'incarnation-2';
    return [{ kind: 'child', id: 'child', parentId: 'parent' }];
  };
  await assert.rejects(f.authority.scope(f.job, 'child', f.signal), /parent|access|unavailable|archived|registration-changed|membership/);
});

for (const method of ['actor', 'scope']) test(`aborting awaited session lookup cannot grant ${method} authority`, async () => {
    const f = fixture(), controller = new AbortController();
    f.ctx.sessionQuery.filterSessions = async filters => { controller.abort(new Error('abort at lookup')); return [f.rows.get(filters[0].values[0])]; };
    await assert.rejects(method === 'actor' ? f.authority.actor({ ...f.input, signal: controller.signal }) : f.authority.scope(f.job, 'peer', controller.signal), /abort at lookup/);
});

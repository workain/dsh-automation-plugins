import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { createFacts, progressProjection } from '../facts.js';

// Canonical installation root, independent of this workspace's module lookup.
const require = createRequire(dshInstallAnchor());
const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [{ Context }, { Session, SessionId }, { SessionProjectionRegistry }] = await Promise.all([
  load('cordis'), load('dsh-session'), load('dsh-session-projection'),
]);
const z = require('zod').z;
async function nativeFixture(t) {
  const ctx = new Context();
  const registry = new SessionProjectionRegistry(ctx);
  const progress = await registry.register(progressProjection(z));
  const questions = await registry.register({ key: 'userQuestions', stateVersion: 1,
    stateSchema: z.object({ active: z.array(z.unknown()) }), init: () => ({ active: [] }), apply: state => state });
  const session = Session.create(SessionId('facts-root'));
  t.after(async () => { await questions.dispose(); await progress.dispose(); });
  return { ctx, registry, progress, session };
}

test('native Session and projection registry preserve numeric .time and reason object', async t => {
  const { session, progress } = await nativeFixture(t);
  const initial = progress.stateOf(session); assert.equal(initial.seq, -1);
  session.append('turn/start', { turn: 1 }); assert.equal(progress.stateOf(session).turnOpen, true);
  const reason = { kind: 'error', error: { code: 'TRANSPORT', message: 'Offline' } };
  const event = session.append('turn/end', { turn: 1, reason });
  assert.equal(typeof event.time, 'number');
  const state = progress.stateOf(session);
  assert.equal(state.seq, event.seq); assert.equal(state.lastTurnEndAt, event.time);
  assert.deepEqual(state.lastTurnEnd, reason); assert.equal(state.turnOpen, false);
  assert.deepEqual(progressProjection(z).stateSchema.parse(state), state);
});

test('native projection replay distinguishes human from agent-authored input', async t => {
  const { session, progress } = await nativeFixture(t);
  session.append('turn/start', { turn: 1 });
  const message = source => ({ id: `m-${source.kind}`, role: 'user', content: [{ type: 'text', text: 'input' }], source });
  const human = session.append('user/message', message({ kind: 'user' }), { surfaceOp: 'append' });
  assert.equal(progress.stateOf(session).lastHumanSeq, human.seq);
  session.append('user/message', message({ kind: 'agent-message', form: 'relay', senderSessionId: 'worker' }), { surfaceOp: 'append' });
  assert.equal(progress.stateOf(session).lastHumanSeq, human.seq);
  const replay = await new SessionProjectionRegistry(new Context()).register(progressProjection(z));
  t.after(() => replay.dispose());
  assert.deepEqual(replay.stateOf(session), progress.stateOf(session));
});

test('approval and progress folds do not mutate preceding snapshots; turn end clears approval', () => {
  const p = progressProjection(z); const first = p.init();
  const fold = (state, seq, type, data) => p.apply(state, { seq, time: 123456, type, data });
  const asked = fold(first, 0, 'approval/asked', { id: 'a' });
  assert.deepEqual(first.approvals, []); assert.deepEqual(asked.approvals, ['a']);
  const decided = fold(asked, 1, 'approval/decided', { id: 'a' }); assert.deepEqual(decided.approvals, []);
  let state = asked;
  for (const type of ['assistant/message', 'tool/result', 'tool/end', 'step/end']) {
    state = fold(state, state.seq + 1, type, {}); assert.equal(state.lastProgressSeq, state.seq);
  }
  const ended = fold(state, 6, 'turn/end', { reason: { kind: 'completed' } });
  assert.deepEqual(ended.approvals, []); assert.deepEqual(asked.approvals, ['a']); assert.equal(ended.lastTurnEndAt, 123456);
});

function factsFixture() {
  const handlers = new Map(), services = new Map(), agents = new Map();
  let projected = { seq: 7, approvals: [], turnOpen: false, lastTurnEnd: null, lastTurnEndAt: null };
  let questions = { active: [] }, disposed = 0;
  const ctx = { on(name, fn) { handlers.set(name, fn); return () => { handlers.delete(name); }; },
    get: name => services.get(name), agents,
    sessionProjections: { stateOf() { if (questions instanceof Error) throw questions; return questions; } },
    sessionQuery: { async observeSession() { return { header: { createdAt: 42 }, cursor: 9, [Symbol.dispose]() { disposed++; } }; } } };
  const agent = { id: 'peer', session: { header: { createdAt: 42 } }, status: 'idle', inbox: { nextStep: [], nextTurn: [] } };
  agents.set(agent.id, agent); services.set('jobs', { list: () => [] });
  const facts = createFacts(ctx, { stateOf: () => projected });
  return { facts, ctx, agent, handlers, services, get disposed() { return disposed; },
    setQuestions: value => { questions = value; }, setProjection: value => { projected = { ...projected, ...value }; } };
}

test('live facts include pending inbox, approval, questions, jobs and goal state', () => {
  const f = factsFixture();
  f.agent.inbox.nextStep.push('step'); f.agent.inbox.nextTurn.push('turn'); f.setQuestions({ active: ['q'] });
  f.setProjection({ approvals: ['a'] });
  f.services.set('jobs', { list: () => [{ id: 'job', status: 'running', private: 'omit' }] });
  const goal = { goal: { phase: 'paused' }, activation: 'disarmed' }; f.services.set('goals', { get: () => goal });
  const state = f.facts.live(f.agent);
  assert.equal(state.createdAt, 42); assert.equal(state.seq, 7); assert.equal(state.nextStep, 1); assert.equal(state.nextTurn, 1);
  assert.equal(state.waitingForUser, true); assert.equal(state.questionStateKnown, true);
  assert.deepEqual(state.jobs, [{ id: 'job', status: 'running' }]); assert.deepEqual(state.goal, goal); f.facts.close();
});

test('unavailable question, goal or jobs service remains conservatively unknown', () => {
  const f = factsFixture(); f.setQuestions(new Error('projection unavailable'));
  f.services.set('goals', { get() { throw new Error('unavailable'); } }); f.services.delete('jobs');
  const state = f.facts.live(f.agent);
  assert.equal(state.questionStateKnown, false); assert.deepEqual(state.goal, { activation: 'unknown' }); assert.equal(state.jobs, null);
  f.facts.close(); assert.equal(f.handlers.size, 0);
});

for (const hook of ['user-questions/request', 'ask_user_question', 'exit_plan_mode']) test(`pending ${hook} wait is counted until all requests settle`, async () => {
  const f = factsFixture(); let releaseA, releaseB;
  const name = hook === 'user-questions/request' ? hook : 'tools/execute';
  const request = { agent: f.agent, name: hook };
  const a = f.handlers.get(name)(request, () => new Promise(resolve => { releaseA = resolve; }));
  const b = f.handlers.get(name)(request, () => new Promise(resolve => { releaseB = resolve; }));
  assert.equal(f.facts.live(f.agent).waitingForUser, true);
  releaseA(); await a; assert.equal(f.facts.live(f.agent).waitingForUser, true);
  releaseB(); await b; assert.equal(f.facts.live(f.agent).waitingForUser, false);
  await assert.rejects(f.handlers.get(name)(request, async () => { throw new Error('tool failed'); }), /tool failed/);
  assert.equal(f.facts.live(f.agent).waitingForUser, false); f.facts.close();
});

test('cold snapshot disposes observation and never asserts live idle facts', async () => {
  const f = factsFixture(), controller = new AbortController();
  const result = await f.facts.snapshot({}, 'cold', controller.signal);
  assert.equal(result.status, 'not-resident'); assert.equal(result.throughSeq, 9); assert.equal(result.createdAt, 42);
  assert.equal(result.waitingForUser, undefined); assert.equal(f.disposed, 1);
  controller.abort(new Error('stop')); await assert.rejects(f.facts.snapshot({}, 'cold', controller.signal), /stop/);
  assert.equal(f.disposed, 1); f.facts.close();
});

/** The engine with its real stores on disk, a clock the test sets, and sessions that only collect what they are sent. */
import { readers } from './one-person.mjs'
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { schemas, normalizeSpec } from '../schema.js';
import { openSetters } from '../setters.js';
import { dshInstallAnchor } from './dsh-install.mjs';

const require = createRequire(dshInstallAnchor());
const load = name => import(pathToFileURL(require.resolve(name)).href);
const [{ Context }, { Storage }, { DomainFacility }, { JsonStorageBackend }, { principalOf }, { z }] = await Promise.all([
  load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-storage'), load('@deepseek-ai/dsh-storage-domain'),
  load('@deepseek-ai/dsh-storage-json'), load('@deepseek-ai/dsh-typert-protocol'), load('zod')]);
const schema = schemas(z);
export const START = 1_000_000;
const MINUTE = 60_000;

/**
 * @param options.time what the clock says now.
 * @param options.cancel what stopping a run answers, or a list with one answer per attempt; by default it cannot be stopped.
 * @param options.missing sessions that are gone. @param options.stuck starting a run ends only with the stop, like a subagent's;
 *   with 'refused' it ends with an ordinary error then, so that the prompt was surely not sent.
 * @param options.sessionLogs the log of each session. @param options.leftovers what removes the prompts of cut runs from the queues.
 * @param options.onNotice called when a notice is written. @param options.engine another engine.js, for a comparison.
 */
export async function diskHost(root, { time = START, cancel = 'cannot-cancel-safely', missing = [], stuck = false, sessionLogs = {}, leftovers, onNotice, readers: check = readers, engine: file = '../engine.js' } = {}) {
  const { createEngine } = await import(file);
  const ctx = new Context(), sent = [], logs = [], starts = [], opened = [], givingUp = [], read = [];
  new Storage(ctx);
  const backend = new JsonStorageBackend(root);
  ctx.storage.backend.register('json', backend);
  const facility = new DomainFacility(ctx, { backend: 'json' }), domain = await facility.open(schema.domain);
  const [jobs, runs, operations] = ['jobs', 'runs', 'operations'].map(name => domain.table(name));
  const workspace = { id: 'workspace', createdAt: 'one', sessionIds: ['owner', 'manager'] };
  const agents = new Map(workspace.sessionIds.map(id => [id, { id, session: { id, turn: 1 },
    followup: message => sent.push({ to: id, wake: true, message }), inject: message => sent.push({ to: id, wake: false, message }) }]));
  const log = message => logs.push(message);
  const engineCtx = { logger: { warn: log, error: log }, storageDomain: facility, workspaceRegistry: { archivedSessionIds: [] }, remoteAccess: { allows: () => true },
    sessions: { flush: async () => true }, sessionQuery: { readSession: async id => { read.push(id); if (!sessionLogs[id]) throw new Error('no log'); return { events: sessionLogs[id] }; } }, sessionController: { async resolveAgent(id) { opened.push(id); return { agent: agents.get(id) }; } },
    agents: { get: id => agents.get(id), currentInitiator: () => undefined, turnBoundaryOf: session => ({ openTurnStartSeq: 1, lastTurn: session.turn }) } };
  const setters = await openSetters(engineCtx, { z, principalOf });
  let onChanged;
  let serial = Math.floor(Math.random() * 1e9);
  const engine = createEngine(engineCtx, { readers: check, jobs, runs, operations, schema, setters, ...(leftovers ? { leftovers } : {}), now: () => time,
    createUserMessage: input => { onNotice?.(); return { ...input, id: `message-${++serial}` }; },
    authority: { actor: async input => ({ ...input, ownerSessionId: 'owner', workspaceId: 'workspace', workspaceCreatedAt: 'one' }), workspace: () => { if (workspace.gone) throw new Error('workspace-registration-changed'); return workspace; }, visible() {},
      scope: async (_job, id) => { if (missing.includes(id)) throw new Error(`session ${id} is archived`); return {}; } },
    // Every minute, or once.
    timing: { prepare: rrule => ({ rrule, nextAt: time + MINUTE }),
      advance: (job, now) => {
        if (job.rrule === 'ONCE') return { occurrenceAt: job.nextAt, nextAt: null };
        const occurrenceAt = job.nextAt + Math.floor((now - job.nextAt) / MINUTE) * MINUTE;
        return { occurrenceAt, nextAt: occurrenceAt + MINUTE };
      } } });
  engine.configure({ clockRegistration: { changed() { onChanged?.(); } }, executors: { async preflight() {}, async collectContext() { return { text: 'UNTRUSTED', cursorBySession: {} }; },
    async start(job, run, _context, signal) {
      if (missing.includes(job.executor.sessionId)) throw new Error(`session ${job.executor.sessionId} is archived`);
      if (stuck) {
        starts.push({ id: run.id });
        // `stuck` may be a promise too: then the start gives up only after that. Like the real one, the stop waits for it.
        const { promise, resolve } = Promise.withResolvers(); givingUp.push(promise);
        await new Promise(resolve => signal.addEventListener('abort', resolve)); await stuck; resolve();
        throw Object.assign(new Error('aborted'), { executionUnknown: stuck !== 'refused' });
      }
      const { promise, resolve, reject } = Promise.withResolvers();
      starts.push({ id: run.id, end: (reason = 'completed') => resolve({ reason, output: '' }), fail: reject });
      return { sessionId: job.executor.sessionId ?? job.reusedSessionId ?? 'own', completion: promise, cancel: async () => {
        const disposition = Array.isArray(cancel) ? cancel.shift() : cancel;
        if (disposition === 'cancelled-owned') resolve({ reason: 'cancelled', output: '' });
        return { disposition };
      } };
    }, async close() { await Promise.all(givingUp); } } });
  await engine.initialize();
  const until = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); if (!check()) throw new Error('nothing happened'); };
  const person = { kind: 'human', ownerSessionId: 'owner', signal: new AbortController().signal };
  const invoke = (operation, args = {}) => engine.invoke(operation, { operationId: `op-${++serial}`, ...args }, person);
  const change = (operation, id, more) => invoke(operation, { id, expectedRevision: jobs.get(id).revision, ...more });
  const due = () => engine.source.runDue({ now: time, signal: new AbortController().signal });
  let open = true;
  return { jobs, runs, operations, workspace, sent, logs, starts, opened, read, engine, setters, agents, until, invoke, change, due,
    create: async more => (await invoke('create', { spec: normalizeSpec({ title: 'Watch', instruction: 'Look', rrule: 'EVERY MINUTE', active: true,
      executor: { kind: 'existing', sessionId: 'owner' }, report: { sessionId: 'manager' }, ...more }) })).id,
    onChanged: callback => { onChanged = callback; },
    setTime: value => { time = value; },
    /** Start the run that is due and leave it running. */
    async begin(id) {
      const before = starts.length;
      time = Math.max(jobs.get(id).nextAt, (jobs.get(id).lastStartedAt ?? 0) + MINUTE);
      await due(); await until(() => starts.length > before && runs.get(starts.at(-1).id).status === 'running');
      return starts.at(-1);
    },
    async finish(id, reason) { starts.at(-1).end(reason); await until(() => !jobs.get(id).activeRunId); },
    now: () => time,
    async close() { if (!open) return; open = false; await engine.close(); await setters.close(); await domain.close(); await facility.closeAll(); await backend.close(); await ctx.fiber.dispose(); } };
}

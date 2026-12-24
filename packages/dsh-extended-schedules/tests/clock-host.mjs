/** The real timer service of one core build, with one agent that only collects what it gets. */
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import * as clockLoader from '../runtime-v030/clock-loader.js';
import { installWithSchedule } from './core-install.mjs';

/** `source` is that of the message that started the open turn of the agent. */
export async function clockHost(t, core, source) {
  const installAnchor = installWithSchedule(core);
  const require = createRequire(installAnchor);
  const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
  const [{ Context }, { TypertRegistry }, { Storage }, { DomainFacility }, { JsonStorageBackend }] = await Promise.all(
    ['cordis', 'dsh-typert-registry', 'dsh-storage', 'dsh-storage-domain', 'dsh-storage-json'].map(load));
  const directory = await mkdtemp(join(tmpdir(), 'clock-setters-'));
  const ctx = new Context();
  const backend = new JsonStorageBackend(join(directory, 'domains'));
  let facility;
  t.after(async () => {
    await ctx.fiber.dispose();
    await facility?.closeAll();
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  });
  await ctx.plugin(TypertRegistry);
  await ctx.plugin(Storage);
  ctx.storage.backend.register('json', backend);
  facility = new DomainFacility(ctx, { backend: 'json' });
  ctx.provide('storageDomain', facility);
  ctx.provide('profileContext', { installAnchor });

  // One stand-in agent whose open turn, number 7, was started by a message with this source.
  const fired = new EventTarget();
  const events = [{ type: 'turn/start', data: { turn: 7 } }, { type: 'user/message', data: { source } }];
  const agent = {
    status: 'idle', options: {}, inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'session-own', header: {}, seq: events.length, snapshotEvents: from => events.slice(from) },
    inject: sent => fired.dispatchEvent(new CustomEvent('message', { detail: sent })),
    followup: sent => fired.dispatchEvent(new CustomEvent('message', { detail: sent })),
    whenIdle: async () => {},
  };
  ctx.provide('agents', {
    withoutInitiator: work => work(), get: id => id === agent.session.id ? agent : undefined, currentInitiator: () => agent,
    turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 7 }),
  });
  ctx.provide('sessions', { flush: async () => true });
  ctx.provide('sessionPersistence', {});
  ctx.on('schedule/resolve-agent', async () => agent);

  await ctx.plugin(clockLoader);
  assert.equal(ctx.schedule.recordsSetters, true, 'the messenger reads this member to know that timers name their setters');
  return { ctx, agent, fired };
}

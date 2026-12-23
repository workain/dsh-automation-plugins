/**
 * On core build 53 this package must run the timer code of build 53, which records who set a timer. If the clock ran the
 * code of build 52 there, every timer would still fire, but the session messenger could not tell who set it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as clockLoader from '../runtime-v030/clock-loader.js';
import { CORE_53, installWithSchedule } from './core-53-install.mjs';

const installAnchor = installWithSchedule(CORE_53);
const require = createRequire(installAnchor);
const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [{ Context }, { TypertRegistry }, { Storage }, { DomainFacility }, { JsonStorageBackend }] = await Promise.all(
  ['cordis', 'dsh-typert-registry', 'dsh-storage', 'dsh-storage-domain', 'dsh-storage-json'].map(load));

test('a timer that an agent sets on build 53 names the turn that set it when it fires', { timeout: 20_000 }, async t => {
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

  // One stand-in agent with an open turn that a person's message started.
  const fired = new EventTarget();
  const message = { type: 'user/message', data: { source: { kind: 'user' } } };
  const agent = {
    status: 'idle', options: {}, inbox: { nextTurn: [], nextStep: [] },
    session: { id: 'session-own', header: {}, snapshotEvents: () => [message] },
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

  const delivery = once(fired, 'message');
  await ctx.schedule.create({ title: 'Reminder', prompt: 'Look again', timing: { kind: 'after', after_seconds: 1 },
    target: { kind: 'session', sessionId: agent.session.id } }, agent.session.id);
  const [{ detail }] = await delivery;
  assert.deepEqual(detail.source, { kind: 'schedule', setBy: [{ sessionId: 'session-own', turn: 7 }] });
});

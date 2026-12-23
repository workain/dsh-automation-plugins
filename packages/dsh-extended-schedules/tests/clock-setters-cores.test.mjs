/**
 * On each core build this package must run the timer code of that build. If the clock ran the code of another build,
 * every timer would still fire, but build 52 does not record who set it, and build 53 does not record a turn that only
 * reminders started.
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
import { CORE_53, CORE_54, installWithSchedule } from './core-install.mjs';

/** Set one timer in a turn that `source` started, on the given core build, and return the source of the fired message. */
async function firedSource(t, core, source) {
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
  return detail.source;
}

const OWN = { sessionId: 'session-own', turn: 7 };
const OTHER = { sessionId: 'session-other', turn: 2 };

for (const [build, core] of [[53, CORE_53], [54, CORE_54]]) {
  test(`a timer that an agent sets on build ${build} names the turn that set it when it fires`, { timeout: 20_000 }, async t => {
    assert.deepEqual(await firedSource(t, core, { kind: 'user' }), { kind: 'schedule', setBy: [OWN] });
  });
}

test('a timer set in a turn that a reminder started also names that turn on build 54, not on build 53', { timeout: 20_000 }, async t => {
  const reminder = { kind: 'schedule', setBy: [OTHER] };
  assert.deepEqual((await firedSource(t, CORE_53, reminder)).setBy, [OTHER]);
  assert.deepEqual((await firedSource(t, CORE_54, reminder)).setBy, [OTHER, OWN]);
});

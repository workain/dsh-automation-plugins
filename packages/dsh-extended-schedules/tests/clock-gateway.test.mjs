import { dshInstallAnchor } from './dsh-install.mjs'
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtemp, realpath, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import * as clockLoader from '../clock-loader.js';

// Resolve every native class and the generated manifest from one installation;
// this test never mounts a profile, transport server, model, or live schedule.
const installAnchor = process.env.CLOCK_INSTALL_ANCHOR || dshInstallAnchor();
const require = createRequire(installAnchor);
const load = name => import(pathToFileURL(require.resolve(`@deepseek-ai/${name}`)).href);
const [{ Context }, { TypertRegistry }, { TypertGatewayService }, { Peer },
  { Storage }, { DomainFacility }, { JsonStorageBackend }, { TYPERT }] = await Promise.all([
  'cordis', 'dsh-typert-registry', 'dsh-api-gateway', 'dsh-client-connection',
  'dsh-storage', 'dsh-storage-domain', 'dsh-storage-json', 'dsh-schedule/typert',
].map(load));

async function diskSnapshot(directory) {
  const files = {};
  async function visit(relative = '') {
    for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) await visit(path);
      else files[path] = (await readFile(join(directory, path))).toString('base64');
    }
  }
  await visit();
  return files;
}

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'clock-gateway-')));
  const ctx = new Context();
  let backend, facility;
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally {
      await facility?.closeAll();
      await backend?.close();
      // Delete only this test's verified, canonical temporary fixture directory.
      assert.equal(resolve(directory), directory);
      assert.ok(directory.startsWith(`${await realpath(tmpdir())}${sep}clock-gateway-`));
      assert.equal(await realpath(directory), directory);
      await rm(directory, { recursive: true, force: true });
    }
  });
  await ctx.plugin(TypertRegistry);
  // The owner branch bypasses access decisions. Any unexpected authorization
  // lookup fails rather than inventing a permissive production policy.
  ctx.provide('remoteAccess', { decide() { assert.fail('owner RPC consulted remote policy'); } });
  await ctx.plugin(TypertGatewayService);
  await ctx.plugin(Storage);
  backend = new JsonStorageBackend(join(directory, 'domains'));
  ctx.storage.backend.register('json', backend);
  facility = new DomainFacility(ctx, { backend: 'json' });
  ctx.provide('storageDomain', facility);
  ctx.provide('profileContext', { installAnchor });

  const effects = [];
  const forbidden = name => () => { effects.push(name); assert.fail(`catalog unexpectedly called ${name}`); };
  // These published dependencies are deliberate fakes: an empty durable domain
  // needs no Session activation/persistence or Agent execution. withoutInitiator
  // is the runtime's harmless context wrapper, not a model runner.
  ctx.provide('agents', {
    withoutInitiator: work => work(), get: forbidden('agents.get'),
    create: forbidden('agents.create'), start: forbidden('agents.start'),
  });
  ctx.provide('sessions', { create: forbidden('sessions.create'), flush: forbidden('sessions.flush') });
  ctx.provide('sessionPersistence', { readHeader: forbidden('sessionPersistence.readHeader') });
  ctx.on('schedule/changed', () => effects.push('schedule/changed'));
  ctx.on('agent/created', () => effects.push('agent/created'));
  ctx.on('agent/turn-start', () => effects.push('agent/turn-start'));

  // Native public Peer with a test-only in-process authenticated owner identity;
  // there is no synthetic Gateway invocation object or production browser Peer.
  const authenticatedOwner = new Peer(ctx, { principal: { kind: 'owner' }, interactions: 'none' });
  const invoke = (method = 'catalog', args = {}) => ctx.typertGateway.invoke({
    namespace: 'schedule', method, args, peer: authenticatedOwner,
  });
  return { ctx, directory, effects, invoke };
}

const definitionUnavailable = error => {
  assert.equal(error.code, 'gateway/definition-unavailable');
  assert.equal(error.endpoint, 'schedule/catalog');
  return true;
};

function assertCanonicalDefinitions(ctx) {
  for (const original of TYPERT.invocations) {
    const endpoint = `${original.namespace}/${original.method}`;
    const actual = ctx.typert.local.get(endpoint);
    assert.equal(actual, original, `${endpoint} must retain the canonical generated descriptor`);
    assert.equal(actual.result.mode, 'strict', endpoint);
    for (const parameter of actual.parameters) {
      if (parameter.codec) assert.equal(parameter.codec.mode, 'strict', endpoint);
    }
  }
}

test('clock loader restores withdrawn canonical schedule definitions for public Gateway catalog RPC', async t => {
  const { ctx, directory, effects, invoke } = await fixture(t);
  const withdrawNativeModule = ctx.typert.register(TYPERT);
  assertCanonicalDefinitions(ctx);
  await withdrawNativeModule();
  assert.equal(ctx.typert.local.get('schedule/catalog'), undefined);
  assert.equal(ctx.typert.local.hasSeen('schedule/catalog'), true);
  await assert.rejects(invoke(), definitionUnavailable);

  // Manual Cordis mount matches the replacement loader lifecycle. Success must
  // come from its canonical TYPERT registration, never SRC fallback or a stub RPC.
  const mounted = await ctx.plugin(clockLoader);
  assertCanonicalDefinitions(ctx);
  assert.equal(typeof ctx.schedule.registerTimedSource, 'function');
  assert.deepEqual(await ctx.schedule.catalog(), []); // actual generated native service + real empty JSON domain
  assert.deepEqual(effects,['schedule/changed'],'mount invalidates previously failed UI catalog');
  const beforeEffects=[...effects];
  const before = await diskSnapshot(directory);
  assert.deepEqual(await invoke(), []);
  assert.deepEqual(await invoke(), []);
  assert.deepEqual(await diskSnapshot(directory), before, 'catalog RPC must not mutate durable storage');
  assert.deepEqual(effects, beforeEffects, 'catalog must not activate Sessions, run models, or publish mutations');

  // Canonical strict request validation remains active, including nested fields.
  await assert.rejects(invoke('view', { request: { id: 42 } }), error => error.code === 'gateway/input-invalid');
  await assert.rejects(invoke('view', { request: { id: 'missing' }, extra: true }), error => error.code === 'gateway/arguments-invalid');
  assert.deepEqual(await invoke('view', { request: { id: 'missing' } }), { id: 'missing', code: 'schedule_not_found' });
  assert.deepEqual(await diskSnapshot(directory), before);
  assert.deepEqual(effects, beforeEffects);

  await mounted.dispose();
  assert.equal(ctx.typert.local.get('schedule/catalog'), undefined, 'loader unload must withdraw its definitions');
  assert.equal(ctx.typert.local.hasSeen('schedule/catalog'), true);
  await assert.rejects(invoke(), definitionUnavailable);

  // Repeat activation catches leaked package registrations and effect ownership.
  const remounted = await ctx.plugin(clockLoader);
  assertCanonicalDefinitions(ctx);
  assert.deepEqual(await invoke(), []);
  await remounted.dispose();
  await assert.rejects(invoke(), definitionUnavailable);
  assert.deepEqual(effects, ['schedule/changed','schedule/changed']);
});

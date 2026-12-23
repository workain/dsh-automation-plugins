import { dshInstallDir } from './dsh-install.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, registerHooks } from 'node:module'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const anchor = dshInstallDir()
const require = createRequire(join(anchor, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { JsonStorageBackend } = await load('@deepseek-ai/dsh-storage-json')
const { DomainFacility, defineDomain } = await load('@deepseek-ai/dsh-storage-domain')
const { UNIT_NAME_RE } = await load('@deepseek-ai/dsh-storage')
// The package is not installed here, so its own imports resolve from the installed dsh.
const ours = new URL('../runtime-v031/', import.meta.url).href
registerHooks({ resolve: (specifier, context, next) => context.parentURL?.startsWith(ours) && !specifier.startsWith('.') && !specifier.startsWith('node:')
  ? { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true } : next(specifier, context) })
const plugin = await import('../runtime-v031/index.js')

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-message-domain-test-'))
  const backend = new JsonStorageBackend(root)
  const ctx = { storage: { backend: { get: name => { assert.equal(name, 'json'); return backend } } }, emit() {}, logger: { error() {} } }
  const facility = new DomainFacility(ctx, { backend: 'json' })
  return { root, facility, async close() {
    await facility.closeAll(); await backend.close()
    const resolved = await realpath(root)
    assert.ok(resolved.startsWith(join(await realpath(tmpdir()), 'dsh-message-domain-test-')))
    await rm(resolved, { recursive: true })
  } }
}

test('real DSH domain contract and JSON backend accept the production spec', async () => {
  assert.ok(UNIT_NAME_RE.test(plugin.domainSpec.name))
  assert.equal(defineDomain(plugin.domainSpec), plugin.domainSpec)
  const f = await fixture()
  try {
    const first = await f.facility.open(plugin.domainSpec)
    const row = { signature: 'a'.repeat(64), sender: 'sender', target: 'target', workspaceId: 'workspace',
      incarnation: '2026-11-25T00:00:00Z', messageId: 'test-message', status: 'accepted', createdAt: Date.now(), depth: 0 }
    await first.table('receipts').put('test_key', row)
    await first.close()
    const reopened = await f.facility.open(plugin.domainSpec)
    assert.deepEqual(reopened.table('receipts').get('test_key'), row)
    await reopened.close()
  } finally { await f.close() }
})

test('production apply registers four tools and prompt, and disposes both real domains', async () => {
  const f = await fixture(), registered = new Map(), cleanups = [], sections = new Map(), units = [], events = new Set()
  const ctx = {
    root: { get: () => undefined }, get: () => undefined, inject() {}, logger: { info() {}, warn() {} },
    profileContext: { home: f.root }, storageDomain: f.facility,
    sessionProjections: { async register(definition) {
      units.push(definition.key)
      if (definition.key === 'workainSession/origin') {
        // The session list and dsh-better-workspace read this key and this view.
        assert.equal(definition.stateVersion, 1)
        assert.equal(definition.wire.viewSchema.parse(definition.wire.view(definition.stateSchema.parse(definition.init({}, 0)))), null)
        return { stateOf() { throw Error('not exercised') }, async dispose() { units.splice(units.indexOf(definition.key), 1) } }
      }
      assert.equal(definition.key, 'workspaceSessionMessengerTurn')
      // When the state below changes, this must go up. Otherwise dsh goes on with the state that an older version stored.
      assert.equal(definition.stateVersion, 10)
      assert.deepEqual(definition.stateSchema.parse(definition.init()), { active: false, turn: null, relays: [], authors: [], started: [], calls: [], overflow: false, earlierOwner: null,
        session: { id: null, inherited: 0 }, work: [], queue: { 'next-turn': [], 'next-step': [] }, taken: [], removed: [], untraced: null, fired: [], kept: [], owner: { writer: null, local: false, webhook: null, via: null } })
      return { stateOf() { throw Error('not exercised') }, async dispose() { units.splice(units.indexOf(definition.key), 1) } }
    } },
    tools: { register(definition) {
      assert.ok(definition.parameters.type === 'object' && definition.parameters.additionalProperties === false)
      registered.set(definition.name, definition)
      return () => registered.delete(definition.name)
    } },
    systemPrompt: {
      getSectionOrder: name => { assert.equal(name, 'TOOL_SESSION_QUERY'); return 2300 },
      section(definition) { sections.set(definition.name, definition); return () => sections.delete(definition.name) },
    },
    on(event, listener) { assert.equal(typeof listener, 'function'); events.add(event); return () => events.delete(event) },
    effect(fn) { cleanups.push(fn()) },
  }
  try {
    await plugin.apply(ctx)
    assert.deepEqual(units, ['workspaceSessionMessengerTurn', 'workainSession/origin'])
    assert.deepEqual([...registered.keys()].sort(), ['archive_workspace_session', 'create_workspace_session', 'list_workspace_sessions', 'send_session_message'])
    assert.ok(sections.has('tool:workspace-session-messenger'))
    assert.deepEqual([...events].sort(), ['agent/created', 'agent/pre-step', 'workspace/session-activity'])
    const sender = registered.get('send_session_message')
    assert.deepEqual(sender.parameters.required, ['sessionId', 'message', 'operationId'])
    assert.deepEqual(sender.parameters.properties.replyTo.type, ['string', 'null'])
    assert.ok(sender.finalizeContent({}, { isError: true, error: { info: { code: 'ABORTED' } } })[0].text.includes('unknown'))
    for (const dispose of cleanups.splice(0).reverse()) await dispose()
    assert.equal(registered.size, 0); assert.equal(sections.size, 0); assert.deepEqual(units, [])
    assert.deepEqual([...events], ['agent/created'], 'the plugin’s own context removes this one')
    assert.equal(f.facility.get(plugin.domainSpec.name), undefined)
    assert.equal(f.facility.get(plugin.lifecycleDomainSpec.name), undefined)
  } finally { for (const dispose of cleanups.reverse()) await dispose(); await f.close() }
})

test('the exported runtime is the same code as the files beside it', () => {
  const here = new URL('../', import.meta.url), runtime = new URL('../runtime-v031/', import.meta.url)
  const files = url => readdirSync(url).filter(name => name.endsWith('.js')).sort()
  assert.deepEqual(files(runtime), files(here))
  for (const name of files(here)) assert.equal(readFileSync(new URL(name, runtime), 'utf8'), readFileSync(new URL(name, here), 'utf8'), name)
  const { files: packed } = JSON.parse(readFileSync(new URL('package.json', here), 'utf8'))
  for (const name of files(here)) assert.ok(packed.includes(name), `${name} is packed`)
})

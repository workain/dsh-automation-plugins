import { dshInstallDir } from './dsh-install.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const anchor = dshInstallDir()
const require = createRequire(join(anchor, 'package.json'))
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { JsonStorageBackend } = await load('@deepseek-ai/dsh-storage-json')
const { DomainFacility, defineDomain } = await load('@deepseek-ai/dsh-storage-domain')
const { UNIT_NAME_RE } = await load('@deepseek-ai/dsh-storage')
let source = await readFile(new URL('../runtime-v031/index.js', import.meta.url), 'utf8')
for (const name of ['@deepseek-ai/dsh-llm/message', 'zod']) source = source.replaceAll(`'${name}'`, JSON.stringify(pathToFileURL(require.resolve(name)).href))
for (const name of ['service.js', 'turn-state.js', 'lifecycle.js']) source = source.replace(`'./${name}'`, JSON.stringify(new URL('../runtime-v031/' + name, import.meta.url).href))
const plugin = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))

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
  const f = await fixture(), registered = new Map(), cleanups = [], sections = new Map()
  const ctx = {
    storageDomain: f.facility,
    sessionProjections: { async register(definition) {
      assert.equal(definition.key, 'workspaceSessionMessengerTurn')
      assert.deepEqual(definition.stateSchema.parse(definition.init()), { active: false, human:false, relayIds: [], overflow: false })
      return { stateOf() { throw Error('not exercised') }, async dispose() {} }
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
    on(event, listener) { assert.equal(event, 'workspace/session-activity'); assert.equal(typeof listener, 'function'); return () => {} },
    effect(fn) { cleanups.push(fn()) },
  }
  try {
    await plugin.apply(ctx)
    assert.deepEqual([...registered.keys()].sort(), ['archive_workspace_session', 'create_workspace_session', 'list_workspace_sessions', 'send_session_message'])
    assert.ok(sections.has('tool:workspace-session-messenger'))
    const sender = registered.get('send_session_message')
    assert.deepEqual(sender.parameters.required, ['sessionId', 'message', 'operationId'])
    assert.deepEqual(sender.parameters.properties.replyTo.type, ['string', 'null'])
    assert.ok(sender.finalizeContent({}, { isError: true, error: { info: { code: 'ABORTED' } } })[0].text.includes('unknown'))
    for (const dispose of cleanups.splice(0).reverse()) await dispose()
    assert.equal(registered.size, 0); assert.equal(sections.size, 0)
    assert.equal(f.facility.get(plugin.domainSpec.name), undefined)
    assert.equal(f.facility.get(plugin.lifecycleDomainSpec.name), undefined)
  } finally { for (const dispose of cleanups.reverse()) await dispose(); await f.close() }
})

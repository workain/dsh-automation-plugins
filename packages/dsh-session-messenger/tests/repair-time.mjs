// How long the repair of the session list takes, and whether the Host answers meanwhile. Not a test: node tests/repair-time.mjs [children]
import test from 'node:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { startRealHost, until } from './real-host.mjs'
import { createUserMessage, load } from './workain-host.mjs'

const { appendPluginRecord } = await load('@deepseek-ai/dsh-session'), RECORD = 'plugin:workain-session-messenger/origin'
const count = Number(process.argv[2] ?? 200)
test(`the repair of ${count} children`, async (t) => {
  const first = await startRealHost(t, { tenancy: false, permissions: true }), a = await first.session('a'), ids = []
  first.play('a', [['create_workspace_session', { operationId: 'op', child: true, title: 'A child' }]])
  a.followup(createUserMessage({ content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }))
  await until(() => a.status === 'idle' && first.answers(a, 'create_workspace_session').length === 1)
  const { sessionId } = first.answers(a, 'create_workspace_session')[0], table = first.table('operations'), [[, row]] = [...table.entries()]
  const record = first.events(first.agents.get(sessionId), RECORD)[0].data
  // The other children are copies of that one: the tool would check each of them against all.
  for (let i = 0; i < count; i++) {
    const { session } = await first.session(`child-${i}`)
    appendPluginRecord(session, RECORD, record); await table.put(String(i).padStart(64, '0'), { ...row, sessionId: session.id })
    ids.push(session.id)
  }
  await first.stop()
  const home = first.copy()
  rmSync(join(home, 'storage', 'session_projcache'), { recursive: true })
  const h = await startRealHost(t, { home, attached: ids, tenancy: false, permissions: true, settle: false })
  const delay = monitorEventLoopDelay({ resolution: 5 }), begin = performance.now()
  delay.enable(); await h.settle()
  await until(() => h.logs.some(line => line.includes('had no stored parent')), 'the repair')
  delay.disable()
  t.diagnostic(`${Math.round(performance.now() - begin)} ms; longest pause of the Host ${Math.round(delay.max / 1e6)} ms, 99% below ${Math.round(delay.percentile(99) / 1e6)} ms`)
  t.diagnostic(h.logs.find(line => line.includes('had no stored parent')))
})

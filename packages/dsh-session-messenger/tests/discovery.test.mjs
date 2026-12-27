import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discover } from '../runtime-v031/discovery.js'

const unknown = { agentPreset: null, goal: null, tasks: null, todos: null }
const empty = { agentPreset: 'none', goal: 'none', tasks: null, todos: [] }

function fixture(data, options = {}) {
  const ids = Object.keys(data), reads = [], batches = []
  const controller = new AbortController()
  const { signal } = controller
  const ctx = {
    sessionQuery: {
      async readTitleSnapshots(page, received) {
        assert.equal(received, signal)
        batches.push(page)
        return page.map(id => {
          const { title, origin, rejected, wrong } = data[id]
          return rejected ? { status: 'rejected' } : { status: 'fulfilled', value: {
            session: { id: wrong ? 'other' : id, origin }, title: { title },
          } }
        })
      },
      async inspectSession(id, read, received) {
        assert.equal(received, signal)
        reads.push(id)
        const { preset, values, fail, before, after } = data[id]
        if (fail) throw Error('unavailable')
        before?.()
        const result = read({ header: { id, agentPreset: preset }, values })
        after?.(controller)
        return result
      },
    },
    sessionProjections: {
      snapshot(session, keys) {
        assert.deepEqual(keys, ['agentPreset', 'goal', 'todos'])
        return { values: { agentPreset: session.header.agentPreset ?? null, ...(session.values ?? { goal: null, todos: null }) } }
      },
    },
  }
  return { reads, batches, run: args => discover(ctx, { signal }, { ids, offset: 0, limit: 10, canRead: () => true, ...options, ...args }) }
}

test('ordinary paging reads only the page and keeps title results aligned', async () => {
  const { run, reads, batches } = fixture({ a: {}, b: { rejected: true }, c: {}, d: {} })
  const out = await run({ offset: 1, limit: 2, search: '  ' })
  assert.deepEqual(batches, [['b', 'c']])
  assert.deepEqual(reads, ['c'])
  assert.deepEqual(out.page, ['b', 'c'])
  assert.deepEqual(out.titles.map(t => t.status), ['rejected', 'fulfilled'])
  assert.deepEqual(out.details, [unknown, empty])
  assert.equal(out.nextOffset, 3)
  assert.deepEqual((await run({ offset: 6 })).page, [])
})

test('search is case-insensitive across title, preset, goal and todos, paginated by matches', async () => {
  const goal = { objective: 'Review draft', phase: 'active' }
  const task = { content: 'Draft plan', status: 'pending' }
  const { run, reads } = fixture({ a: {}, b: { title: 'DRAFT' }, c: { preset: 'drafter' },
    d: { values: { goal: { goal: { ...goal, id: 'private' } }, todos: null } },
    e: { values: { goal: null, todos: [{ ...task, private: true }] } }, f: {} })
  const first = await run({ search: ' dRaFt ', limit: 2 })
  assert.deepEqual(first.page, ['b', 'c'])
  assert.deepEqual(reads, ['a', 'b', 'c', 'd'])
  assert.equal(first.nextOffset, 2)
  const second = await run({ search: 'draft', offset: 2, limit: 2 })
  assert.deepEqual(second.page, ['d', 'e'])
  assert.deepEqual(second.details, [{ ...empty, goal }, { ...empty, todos: [task] }])
  assert.equal(second.nextOffset, null)
})

test('denied metadata, bad titles and subagents cannot produce private search matches', async () => {
  const { run, reads } = fixture({ a: { preset: 'secret' }, b: { title: 'secret' },
    c: { title: 'secret', origin: 'subagent' }, d: { title: 'secret', wrong: true } }, { canRead: () => false })
  const out = await run({ search: 'secret' })
  assert.deepEqual(reads, [])
  assert.deepEqual(out.page, ['b'])
  assert.deepEqual(out.details, [unknown])
  assert.equal(out.nextOffset, null)
})

test('revocation during preparation, after read and on a later read cannot leak details or pagination', async () => {
  const denied = new Set()
  const { run } = fixture({ a: { preset: 'hit' }, b: { title: 'hit', preset: 'hit', before: () => denied.add('b') },
    c: { preset: 'hit', after: () => { denied.add('c'); denied.add('a') } } },
  { canRead: id => !denied.has(id) })
  const out = await run({ search: 'hit', limit: 2 })
  assert.deepEqual(out.page, ['b'])
  assert.deepEqual(out.details, [unknown])
  assert.equal(out.nextOffset, null)
})

test('missing projections and failed inspection are unknown, not empty', async () => {
  const { run } = fixture({ a: { values: {} }, b: { fail: true }, c: { values: { goal: null } } })
  assert.deepEqual((await run()).details, [{ ...unknown, agentPreset: 'none' }, unknown, { ...empty, todos: null }])
})

test('cancellation is not downgraded to unknown', async () => {
  const { run, reads } = fixture({ a: { after: controller => controller.abort() }, b: {} })
  await assert.rejects(run(), { name: 'AbortError' })
  assert.deepEqual(reads, ['a'])
})

test('current preset overrides the creation header in both search and results', async () => {
  const { run } = fixture({ a: { preset: 'old', values: { agentPreset: 'active' } } })
  assert.deepEqual((await run({ search: 'old' })).page, [])
  assert.equal((await run({ search: 'active' })).details[0].agentPreset, 'active')
})

test('lost list visibility removes both title and private matches before pagination', async () => {
  const denied = new Set()
  const { run } = fixture({ a: { title: 'hit' }, b: { preset: 'hit', after: () => { denied.add('a'); denied.add('b') } }, c: { title: 'hit' } }, { visible: id => !denied.has(id) })
  const result = await run({ search: 'hit', limit: 1 })
  assert.deepEqual(result.page, ['c']); assert.equal(result.nextOffset, null)
})

test('oversized native projections stay bounded', async () => {
  const huge = 'x'.repeat(1_000_000)
  const { run } = fixture({ a: { preset: huge, values: { goal: { goal: { objective: huge, phase: huge } }, todos: [{ content: huge, status: huge }] } } })
  const [detail] = (await run()).details
  assert.equal(detail.agentPreset.length, 128)
  assert.ok(JSON.stringify(detail).length < 800)
})

// An unavailable projection or denied read is not evidence that a session has no work.
const unknown = () => ({ agentPreset: null, goal: null, tasks: null, todos: null })
const validTitle = (id, result) => result?.status === 'fulfilled' && result.value?.session?.id === id
  && result.value.session.origin !== 'subagent'

function describe(ctx, session) {
  const details = unknown()
  // Read only the three native work projections, not the log, prompts, or unrelated plugins.
  const values = ctx.sessionProjections?.snapshot(session, ['agentPreset', 'goal', 'todos'])?.values
  if (values?.agentPreset === null) details.agentPreset = 'none'
  else if (typeof values?.agentPreset === 'string') details.agentPreset = values.agentPreset.slice(0, 128)
  const goal = values?.goal?.goal
  if (values?.goal === null) details.goal = 'none'
  else if (typeof goal?.objective === 'string' && typeof goal.phase === 'string') {
    details.goal = { objective: goal.objective.slice(0, 240), phase: goal.phase.slice(0, 32), ...(goal.objective.length > 240 ? { truncated: true } : {}) }
  }
  const todos = values?.todos
  if (todos === null) details.todos = []
  else if (Array.isArray(todos) && todos.every(item => typeof item?.content === 'string' && typeof item.status === 'string')) {
    details.todos = todos.slice(0, 5).map(({ content, status }) => ({ content: content.slice(0, 160), status: status.slice(0, 32), ...(content.length > 160 ? { truncated: true } : {}) }))
    if (todos.length > 5) details.moreTodos = true
  }
  return details
}

async function readDetails(ctx, id, signal, canRead) {
  signal?.throwIfAborted()
  if (!canRead(id)) return unknown()
  let details
  try {
    details = await ctx.sessionQuery.inspectSession(id, session => {
      if (session.header.id !== id || session.header.origin === 'subagent' || !canRead(id)) return unknown()
      return describe(ctx, session)
    }, signal)
  } catch {
    signal?.throwIfAborted()
    return unknown()
  }
  signal?.throwIfAborted()
  return canRead(id) ? details : unknown()
}

const normalized = text => text.normalize('NFKC').toLowerCase()

/** ids are already list-visible. Only title matching can use that weaker permission. */
export async function discover(ctx, exec, { ids, offset, limit, search, canRead, visible = () => true }) {
  const { signal } = exec
  const query = normalized(search?.trim() ?? '')
  const matches = text => typeof text === 'string' && normalized(text).includes(query)
  const candidates = query ? ids : ids.slice(offset, offset + limit)
  const rows = []
  const start = query ? offset : 0
  // Bound title reads for a search, and stop at the first match beyond the page.
  const batchSize = query ? 32 : Math.max(1, limit)
  function recheck() {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (!visible(row.id)) { rows.splice(i, 1); continue }
      if (row.byTitle !== undefined && !canRead(row.id)) {
        if (row.byTitle) row.details = unknown()
        else rows.splice(i, 1)
      }
    }
  }
  scan: for (let base = 0; base < candidates.length; base += batchSize) {
    signal?.throwIfAborted()
    const batch = candidates.slice(base, base + batchSize)
    const titles = await ctx.sessionQuery.readTitleSnapshots(batch, signal)
    for (const [i, id] of batch.entries()) {
      if (!visible(id)) continue
      const title = titles[i]
      if (!validTitle(id, title)) {
        if (!query) rows.push({ id, title, details: unknown() })
        continue
      }
      const byTitle = !query || matches(title.value.title?.title)
      const details = await readDetails(ctx, id, signal, canRead)
      if (byTitle || (details.agentPreset !== 'none' && matches(details.agentPreset))
        || matches(details.goal?.objective) || details.todos?.some(task => matches(task.content))) {
        rows.push({ id, title, details, byTitle })
        // Recheck earlier rows after awaited reads, including the lookahead match.
        if (rows.length > start + limit) {
          recheck()
          if (rows.length > start + limit) break scan
        }
      }
    }
  }
  recheck()
  signal?.throwIfAborted()
  const selected = rows.slice(start, start + limit)
  const more = query ? rows.length > start + limit : ids.length > offset + limit
  return { page: selected.map(row => row.id), titles: selected.map(row => row.title),
    details: selected.map(row => row.details), nextOffset: more ? offset + limit : null }
}

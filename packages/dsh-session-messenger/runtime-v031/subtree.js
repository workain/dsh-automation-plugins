import { AsyncLocalStorage } from 'node:async_hooks'

/** How long a call waits for stopped sessions to end their turns. */
const WAIT = 20000
/** The names of these activities in dsh's archive check. The session tree shows them (README): the sessions below that work, and one item for each unread message. */
export const ACTIVITY = 'child-session', WAITING = 'waiting-message'

/**
 * The work of the sessions below another one, and stopping it.
 * @param below reads the sessions below one, the nearest first (children.js).
 */
export function createSubtree(ctx, { below, wait = WAIT }) {
  const single = new AsyncLocalStorage()
  const running = id => { const agent = ctx.agents.get(id); return agent !== undefined && agent.status !== 'idle' }
  const live = id => below(id).filter(item => item.live)

  /** What dsh and its plugins say works in this one session, without the ones below it. Schedules count, also if it is not loaded. */
  async function workOf(id) {
    const activity = await single.run(true, () => ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([])))
    return [...new Set([...running(id) ? ['turn'] : [], ...(activity ?? []).map(({ kind }) => kind)])]
  }

  async function titlesOf(ids, signal) {
    try {
      const found = ids.length === 0 ? [] : await ctx.sessionQuery.readTitleSnapshots(ids, signal)
      return new Map(ids.map((id, index) => [id, found[index]?.status === 'fulfilled' ? (found[index].value.title?.title ?? '').slice(0, 240) : '']))
    } catch { signal?.throwIfAborted(); return new Map() }
  }

  /** The messages that wait in this session, also if it is not loaded. */
  async function waitingIn(id, signal) {
    const inbox = ctx.agents.get(id)?.inbox
    if (inbox) return [...inbox.nextTurn, ...inbox.nextStep]
    const observation = await ctx.sessionQuery.observeSession(id, { projectionMode: 'all', signal })
    try { return ['next-turn', 'next-step'].flatMap(queue => observation.projections?.values?.inbox?.[queue] ?? []) } finally { observation[Symbol.dispose]() }
  }

  return {
    running, live, workOf, titlesOf, waitingIn,
    /**
     * What the check before an archive adds to the activity that dsh found: the sessions below this one that work, both levels. dsh then
     * refuses, and the page asks. If it asks anyway, it also learns how many messages wait in the whole subtree. They alone are
     * no reason to ask, because they stay in their sessions.
     */
    async activityBelow(sessionId, found) {
      if (single.getStore()) return []
      const ids = []
      for (const { id } of live(sessionId)) if ((await workOf(id)).length > 0) ids.push(id)
      if (ids.length === 0 && !found?.length) return []
      const waiting = []
      for (const id of [sessionId, ...live(sessionId).map(item => item.id)]) {
        // The number is a hint only. A log that cannot be read must not stand in the way of the question.
        try { for (const message of await waitingIn(id)) waiting.push({ message: message.id, id }) } catch { /* Not counted. */ }
      }
      const titles = await titlesOf([...new Set([...ids, ...waiting.map(({ id }) => id)])]), label = id => titles.get(id) ? { label: titles.get(id) } : {}
      return [...ids.length > 0 ? [{ kind: ACTIVITY, items: ids.map(id => ({ id, ...label(id) })) }] : [],
        ...waiting.length > 0 ? [{ kind: WAITING, items: waiting.map(({ message, id }) => ({ id: message, ...label(id) })) }] : []]
    },
    /**
     * Stop the turns of these sessions like the page's stop, in this order and without waiting in between. What waits in their
     * inboxes stays there.
     * @returns the ids of those whose turn has not ended in time.
     */
    async stop(ids, cause, signal) {
      const agents = ids.map(id => ctx.agents.get(id)).filter(agent => agent !== undefined && agent.status !== 'idle')
      for (const agent of agents) agent.cancel(cause, { keepInbox: true })
      if (agents.length === 0) return []
      let timer, stopped
      const over = new Promise((resolve) => { timer = setTimeout(resolve, wait); stopped = resolve; signal.addEventListener('abort', stopped, { once: true }) })
      try { await Promise.race([Promise.all(agents.map(agent => agent.whenIdle())), over]) } finally { clearTimeout(timer); signal.removeEventListener('abort', stopped) }
      signal.throwIfAborted()
      return agents.filter(agent => agent.status !== 'idle').map(({ id }) => id)
    },
  }
}

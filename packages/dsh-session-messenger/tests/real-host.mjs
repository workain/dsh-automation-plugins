/**
 * The host of workain-host.mjs with the real agents of dsh: its agent loop, tools, bash, jobs, subagents, session log on
 * disk and queries. The only stand-in here is the model, which plays the steps that a test gives it, and the controller.
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { load, startHost } from './workain-host.mjs'

const { LlmRuntime, LlmAdapter } = await load('@deepseek-ai/dsh-llm')
const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
const { default: ToolsService } = await load('@deepseek-ai/dsh-tools')
const nativeExecutor = await load('@deepseek-ai/dsh-tool-executor-native')
const { default: AgentRegistry } = await load('@deepseek-ai/dsh-agent')
const { default: AgentLoop } = await load('@deepseek-ai/dsh-agent-loop')
const { default: LocalFileSystem } = await load('@deepseek-ai/dsh-fs-local')
const { default: WorkingDirectory } = await load('@deepseek-ai/dsh-working-directory')
const persistence = await load('@deepseek-ai/dsh-session-persistence-jsonl')
const { SessionQueryEngine } = await load('@deepseek-ai/dsh-session-query')
const { default: LocalJobRegistry } = await load('@deepseek-ai/dsh-jobs-local')
const toolJobs = await load('@deepseek-ai/dsh-tool-jobs')
const { default: SubagentRuntime } = await load('@deepseek-ai/dsh-subagent')
const spawnInProcess = await load('@deepseek-ai/dsh-subagent-spawn-in-process')
const { default: LocalSubprocess } = await load('@deepseek-ai/dsh-subprocess-local')
const { default: LocalBash } = await load('@deepseek-ai/dsh-bash-local')
const ShellEnv = await load('@deepseek-ai/dsh-shell-env')
const toolBash = await load('@deepseek-ai/dsh-tool-bash')
const toolSubagent = await load('@deepseek-ai/dsh-tool-subagent')
const toolSubagentControl = await load('@deepseek-ai/dsh-tool-subagent-control')
const { default: SandboxPolicy } = await load('@deepseek-ai/dsh-sandbox-policy')
const { default: LocalSandbox } = await load('@deepseek-ai/dsh-sandbox-local')
const { default: NodePtcRuntime } = await load('@deepseek-ai/dsh-ptc-runtime-node')
const ptcExecutor = await load('@deepseek-ai/dsh-tool-executor-ptc')
const { default: SandboxBash } = await load('@deepseek-ai/dsh-bash-sandbox')
const { default: ApprovalService } = await load('@deepseek-ai/dsh-user-approval')
const { default: PermissionPresets } = await load('@deepseek-ai/dsh-permission-presets')
const { default: SessionProjectionCache } = await load('@deepseek-ai/dsh-session-projection-cache')
const { SessionTitleService } = await load('@deepseek-ai/dsh-session-title')
/** The presets as dsh's base bundle configures them. */
const PRESETS = { 'read-only': { sandbox: 'read-only', approval: 'ask' }, 'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' } }

export const FOREVER = Symbol('forever')
let calls = 0, copies = 0
const MODEL = { provider: 'played', model: 'played' }
const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms) })
/** Wait until `test` answers something. */
export async function until(test, what = 'something') {
  for (let i = 0; i < 1000; i++) {
    const value = await test()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`waited in vain for ${what}`)
}

/**
 * Wait until `test` answers something, for work whose length depends on the machine: as long as `progress`, a text, keeps changing.
 * Fails after `still` seconds without a change, or after `most` seconds, and says how far it came.
 */
export async function untilStill(test, progress, what, { still = 20, most = 240 } = {}) {
  const start = Date.now(), seconds = since => Math.round((Date.now() - since) / 1000)
  let last = await progress(), changed = start
  for (;;) {
    const value = await test()
    if (value) return value
    const now = await progress()
    if (now !== last) { last = now; changed = Date.now() }
    if (seconds(changed) >= still) throw new Error(`waited in vain for ${what}: nothing moved for ${seconds(changed)} s, after ${seconds(start)} s. Last progress: ${last}`)
    if (seconds(start) >= most) throw new Error(`waited in vain for ${what}: still moving after ${seconds(start)} s, the last time ${seconds(changed)} s ago. Last progress: ${last}`)
    await sleep(50)
  }
}

/**
 * The model: every step of a session is the next entry of its list, or the text "done".
 * An entry is a text, a list of calls `[name, args, id?]`, or FOREVER.
 * A subagent has none. `child(sessionId, n)` may answer its step number `n`; otherwise it ends when the test releases it.
 */
class Played extends LlmAdapter {
  steps = new Map()
  child = () => undefined
  asked = new Map()
  requests = []
  roots = new Set()
  released = Promise.withResolvers()
  waiting = 0

  async *stream({ sessionId, messages, signal }) {
    this.requests.push({ sessionId, messages })
    const stopped = new Promise((_, reject) => { signal?.addEventListener('abort', () => { reject(signal.reason) }, { once: true }) })
    stopped.catch(() => {})
    let played
    if (!this.roots.has(sessionId)) {
      const count = (this.asked.get(sessionId) ?? 0) + 1
      this.asked.set(sessionId, count)
      played = await Promise.race([this.child(sessionId, count), stopped])
    }
    const step = played ?? this.steps.get(sessionId)?.shift() ?? 'done'
    if (step === FOREVER) await stopped
    if (!this.roots.has(sessionId) && played === undefined) {
      this.waiting++
      try { await Promise.race([this.released.promise, stopped]) } finally { this.waiting-- }
    }
    const blocks = typeof step === 'string' ? [{ type: 'text', text: step }]
      : step.map(([name, args, id]) => ({ type: 'tool-call', id: id ?? `played-${++calls}`, name, arguments: JSON.stringify(args) }))
    for (const [index, block] of blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'text') yield { type: 'text-delta', index, text: block.text }
      else yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: typeof step === 'string' ? 'stop' : 'tool-calls' } }
  }
}

/** Whether the installed dsh keeps a session's queue itself when it closes the session, as newer builds do. Seen in how it cancels at a stop. */
export function watchStop(agent, seen) {
  const { cancel } = agent
  agent.cancel = (cause, options) => { if (cause.kind === 'disposed') seen.push(options?.keepInbox === true); return cancel.call(agent, cause, options) }
}
export const keepsQueue = seen => (ctx) => { ctx.on('agent/created', ({ agent }) => { watchStop(agent, seen) }) }

/**
 * @param options.permissions mounts dsh's sandbox, approvals, permission presets, titles and the stored projections of its session list.
 * @param options.presets ids of agent presets, `{ [id]: broken? }`. Stand-in for dsh's registry with the two methods that are used of it.
 * @param options.attached sessions that are in the workspace before the messenger starts, as after a restart.
 */
export async function startRealHost(t, options = {}) {
  const model = new Played()
  const h = await startHost(t, { ...options, stack: async ({ ctx, root, own, calls }) => {
    await ctx.plugin(LlmRuntime, {})
    ctx.llm.registerAdapter(['played'], model)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolsService, {})
    if (!options.runCode) await ctx.plugin(nativeExecutor)
    await ctx.plugin(LocalFileSystem, {})
    await ctx.plugin(WorkingDirectory, { defaultDirectory: root })
    await ctx.plugin(persistence, { root: join(root, 'sessions') })
    await ctx.plugin(class extends SessionQueryEngine {}, {})
    await ctx.plugin(AgentRegistry, {})
    await ctx.plugin(AgentLoop, {})
    await ctx.plugin(LocalJobRegistry, {})
    await ctx.plugin(toolJobs, options.jobs ?? {})
    await ctx.plugin(LocalSubprocess, {})
    if (options.permissions) {
      await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 1000, writeIntervalMs: 60000 })
      await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: root })
      await ctx.plugin(LocalSandbox, {})
      await ctx.plugin(SandboxBash, { cwd: root })
      await ctx.plugin(ApprovalService, { policy: 'ask' })
      await ctx.plugin(PermissionPresets, { presets: PRESETS })
      await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 128, maxTitleBytes: 512 })
      mkdirSync(own.path, { recursive: true })
    } else await ctx.plugin(LocalBash, { cwd: root })
    await ctx.plugin(ShellEnv, { dshHome: root })
    await ctx.plugin(toolBash, {})
    await ctx.plugin(SubagentRuntime, {})
    await ctx.plugin(spawnInProcess, {})
    await ctx.plugin(toolSubagent, { provider: 'spawn' })
    await ctx.plugin(toolSubagentControl, {})
    if (options.runCode) {
      await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: root })
      await ctx.plugin(LocalSandbox, {})
      await ctx.plugin(NodePtcRuntime, {})
      await ctx.plugin(ptcExecutor, {})
    }
    own.sessionIds.push(...options.attached ?? [])
    const chosen = new Map()
    if (options.presets) ctx.provide('agentPresets', { presetForSession: ({ id }) => chosen.get(id) ?? 'main',
      async resolve(id) { if (!Object.hasOwn(options.presets, id)) throw Error(`Unknown agent preset: ${id}`); return { id, ...(options.presets[id] ? { broken: 'does not load' } : {}) } } })
    await options.mount?.(ctx)
    // The real controller gives a session the folder of its workspace, and the sandbox takes its root from there.
    const meta = options.permissions ? { meta: { cwd: own.path } } : {}
    const open = async (id, resume) => {
      model.roots.add(id)
      const { agent } = resume ? await ctx.agents.resume({ resumeSessionId: id, agentOptions: MODEL })
        : await ctx.agents.create({ sessionId: id, agentOptions: MODEL, ...meta })
      if (!own.sessionIds.includes(id)) own.sessionIds.push(id)
      return agent
    }
    // As in dsh's session controller (archived-session-gate.ts): no turn of an archived session gets to the model.
    ctx.on('agent/pre-step', ({ agent }, next) => ctx.get('workspaceRegistry').archivedSessionIds.includes(agent.id) ? Promise.resolve({ kind: 'reject' }) : next())
    ctx.provide('sessionController', {
      async resolveAgent(id) { return { agent: ctx.agents.get(id) ?? await open(id, true) } },
      async create(request) {
        const { sessionId, agentPreset = options.presets ? 'main' : 'default' } = request
        calls.create.push(request); chosen.set(sessionId, agentPreset)
        await open(sessionId)
        return { sessionId, agentPreset }
      },
      async rename({ sessionId, title }) { const named = ctx.sessionTitle.rename(ctx.sessions.get(sessionId), title); return { title: named.title, seq: named.eventSeq } },
    })
    return { agents: ctx.agents, session: open, tools: ctx.tools }
  } })
  h.model = model
  h.play = (id, ...steps) => { model.steps.set(id, [...model.steps.get(id) ?? [], ...steps]) }
  /** Let the running jobs and subagents end, once this agent is idle: an earlier end is reported into its running turn. */
  h.release = async (agent) => {
    await until(() => agent.status === 'idle')
    const open = h.events(agent, 'subagent/catalog').length - h.events(agent, 'user/message').filter(event => event.data.source.kind === 'subagent-settled').length
    await until(() => model.waiting >= open, 'the subagents')
    const old = model.released
    model.released = Promise.withResolvers()
    old.resolve()
    writeFileSync(join(h.root, 'release'), '')
  }
  /** A bash job that waits for `release`. */
  h.job = ['bash', { command: 'until [ -e release ]; do sleep 0.02; done; rm release; echo output', description: 'a job', run_in_background: true }]
  h.jobsDone = () => until(() => !existsSync(join(h.root, 'release')), 'the job')
  /** The files as a kill leaves them at this moment, for a new Host. */
  h.copy = () => {
    const home = `${h.root}-${++copies}`
    cpSync(h.root, home, { recursive: true })
    t.after(() => rmSync(home, { recursive: true, force: true }))
    return home
  }
  h.events = (agent, type) => agent.session.snapshotEvents().filter(event => type === undefined || event.type === type)
  /** A timer that fires in this session. Its first turn set it, or, if it had none yet, the first turn of its creator `from`. */
  h.timer = (agent, from) => {
    const first = [agent, h.ctx.agents.get(from)].flatMap(one => one ? h.events(one, 'turn/start').slice(0, 1).map(({ data }) => ({ sessionId: one.id, turn: data.turn })) : [])
    return { kind: 'schedule', setBy: first.slice(0, 1) }
  }
  /** The parsed answers of a tool, in order. A refusal is `{ refused }`. */
  h.answers = (agent, name) => {
    const calls = new Set(h.events(agent, 'tool/call').filter(event => event.data.name === name).map(event => event.data.callId))
    return h.events(agent, 'tool/result').map(event => event.data.message).filter(message => calls.has(message.toolCallId)).map((message) => {
      const text = message.content.map(block => block.text ?? '').join('')
      try { return JSON.parse(text) } catch { return { refused: text.replace(/^Error: /, '') } }
    })
  }
  return h
}

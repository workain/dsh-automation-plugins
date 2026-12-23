import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** The policy for agents: `DSH_HOME/.workain/agent-policy.json` on a tenancy Host, the plugin's settings on another. */
export const POLICY_FILE = ['.workain', 'agent-policy.json']
/** Beside the policy file: the last good one, so that a restart with an unusable file lifts no restriction. */
const COPY = 'agent-policy.last-good.json'
const REPEAT = 60 * 60 * 1000
const MAX_BYTES = 4 * 1024 * 1024

export const SOURCES = ['schedule', 'goal', 'webhook', 'session-message', 'other']
export const OPERATIONS = ['read', 'send', 'create', 'archive']
const answer = z.enum(['allow', 'family', 'deny'])
const userId = z.string().regex(/^[1-9][0-9]{0,15}$/)
// Strict: a condition this version does not know must not be skipped, because the rule would then match more.
const rule = z.object({ source: z.enum(SOURCES).optional(), operation: z.enum(OPERATIONS).optional(),
  role: z.enum(['admin', 'member', 'owner']).optional(), workspaceId: z.string().min(1).max(128).optional(), answer }).strict()
const noPerson = z.object({ default: answer.default('allow'), rules: z.array(rule).max(1000).default([]) }).strict()
// harness-control enforces the ceilings. These bounds only catch nonsense, so a raised ceiling does not break the file.
const limits = z.object({ createsPerMinute: z.number().int().min(1).max(1000).default(4),
  receiptDays: z.number().int().min(1).max(3650).default(30) })
const shared = { noPerson: noPerson.prefault({}), limits: limits.prefault({}) }

const fileSchema = z.object({
  version: z.literal(1), unresolved: z.literal(false).optional(),
  absentDays: z.number().positive().default(7), memberArchive: z.boolean().default(true),
  members: z.record(userId, z.enum(['admin', 'member'])).optional(),
  identities: z.object({ telegram: z.record(z.string(), userId).default({}), webhook: z.record(z.string(), userId).default({}) }).prefault({}),
  stoppedPeople: z.array(userId).default([]), ...shared,
})
const settingsSchema = z.object({ ownerTelegramIds: z.array(z.string().regex(/^[0-9]{1,20}$/)).default([]), ...shared }).strict()

/** The built-in policy: an organization that changed nothing. */
export const DEFAULT_POLICY = Object.freeze(fileSchema.parse({ version: 1 }))
/** Nothing usable is known: turns without a person are refused, and archiving follows the browser's rule. */
const UNKNOWN_POLICY = Object.freeze({ ...DEFAULT_POLICY, memberArchive: false, unknown: true })

/** @throws when a setting is wrong, so that the plugin does not start with a looser policy than was meant. */
export function policyFromSettings(config) {
  return { ...DEFAULT_POLICY, ...settingsSchema.parse(config ?? {}) }
}

// Per file and for the life of the process: reloading this plugin must not turn "gone" into "never there".
const known = new Map()

/** One file as a policy; `cause` says why it is none. */
function load(path) {
  if (statSync(path).size > MAX_BYTES) return { cause: 'too large' }
  const text = readFileSync(path, 'utf8'), value = parse(text)
  return typeof value === 'string' ? { cause: value } : { value, text }
}

function writeCopy(path, text) {
  const temporary = `${path}.${process.pid}.tmp`
  rmSync(temporary, { force: true })
  try {
    // `wx` with the mode: the file is never readable for others, and never somebody else's.
    const file = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(file, text); fsyncSync(file) } finally { closeSync(file) }
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

/**
 * Read the policy file again whenever it changed, and keep a copy of the last good one beside it.
 * @returns a function that answers the current policy. It never throws.
 */
export function policyFileReader(path, warn, now = Date.now) {
  const copy = join(dirname(path), COPY)
  if (!known.has(path)) known.set(path, { identity: undefined, good: undefined, cause: undefined, warned: 0, copy: undefined, unsaved: undefined, tried: 0 })
  const state = known.get(path)
  /** Look at the copy once per process: `missing`, `damaged` or `good`. After that this process knows better. */
  const readCopy = () => {
    if (state.copy !== undefined) return state.copy
    try {
      const { value, text } = load(copy)
      state.copy = value === undefined ? 'damaged' : 'good'
      if (value !== undefined) { state.good ??= value; state.saved = text }
    } catch (error) { state.copy = error?.code === 'ENOENT' ? 'missing' : 'damaged' }
    return state.copy
  }
  const broken = (cause) => {
    readCopy()
    if (state.cause !== cause || now() - state.warned >= REPEAT) {
      state.warned = now()
      warn(`the agent policy file is ${cause}; ${state.good ? 'the last good values stay in use' : 'no last good values are known, so turns without a person are refused and members cannot archive'}`)
    }
    state.cause = cause
  }
  const save = () => {
    if (state.unsaved === undefined || now() - state.tried < 30000) return
    state.tried = now()
    try {
      if (state.unsaved !== state.saved) writeCopy(copy, state.unsaved)
      state.saved = state.unsaved
      state.unsaved = undefined
    } catch (error) {
      if (now() - (state.failed ?? 0) < REPEAT) return
      state.failed = now()
      warn(`the last good agent policy could not be saved (${error?.code ?? 'unknown'}); a restart with an unusable file would not know it`)
    }
  }
  return () => {
    try {
      const stat = statSync(path)
      const identity = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      if (identity !== state.identity) {
        const { value, text, cause } = load(path)
        if (value === undefined) broken(cause)
        else {
          readCopy()
          Object.assign(state, { good: value, cause: undefined, unsaved: text, tried: 0 })
        }
        state.identity = identity
      } else if (state.cause !== undefined) broken(state.cause)
    } catch (error) {
      const missing = error?.code === 'ENOENT'
      // A copy, even a damaged one, shows that there was a policy. Then a missing file is not "never set".
      if (missing && state.identity === undefined && state.cause === undefined && state.good === undefined && readCopy() === 'missing') return DEFAULT_POLICY
      // Read it again on the next call, also when only the permissions change.
      state.identity = undefined
      broken(missing ? 'gone' : `unreadable (${error?.code ?? 'unknown'})`)
    }
    save()
    return state.good ?? UNKNOWN_POLICY
  }
}

/** @returns the policy, or why the text is not one. The reason never quotes the file. */
function parse(text) {
  let value
  try { value = JSON.parse(text) } catch { return 'not JSON' }
  if (value?.unresolved === true) return 'unresolved'
  const result = fileSchema.safeParse(value)
  return result.success ? result.data : `not valid at ${result.error.issues[0]?.path.map(String).slice(0, 2).join('.') || 'the top'}`
}

/** The one question for turns without a person. The first matching rule wins. `family` exists for reads only. */
export function noPersonPolicy(policy, { source, operation, role, workspaceId }) {
  if (policy.unknown) return 'deny'
  const match = policy.noPerson.rules.find(rule => (rule.source ?? source) === source && (rule.operation ?? operation) === operation
    && (rule.role ?? role) === role && (rule.workspaceId ?? workspaceId) === workspaceId)
  const value = match?.answer ?? policy.noPerson.default
  return value === 'family' && operation !== 'read' ? 'deny' : value
}

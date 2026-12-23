import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** The policy for agents: `DSH_HOME/.workain/agent-policy.json` on a tenancy Host, the plugin's settings on another. */
export const POLICY_FILE = ['.workain', 'agent-policy.json']
/** Beside the policy file: the last good one, so that a restart with an unusable file lifts no restriction. */
const COPY = 'agent-policy.last-good.json'
const REPEAT = 60 * 60 * 1000
const RETRY = 30 * 1000
/** Whether a period is over. A clock that was set back must not stretch it. */
const over = (last, period, time) => time < last || time - last >= period
const MAX_BYTES = 4 * 1024 * 1024

export const SOURCES = ['schedule', 'goal', 'webhook', 'session-message', 'other']
export const OPERATIONS = ['read', 'send', 'create', 'archive']
const answer = z.enum(['allow', 'family', 'deny'])
const userId = z.string().regex(/^[1-9][0-9]{0,15}$/)
const MAX_RULES = 1000
const ruleId = z.string().min(1).max(256)
const conditions = { source: z.enum(SOURCES), operation: z.enum(OPERATIONS), role: z.enum(['admin', 'member', 'owner']), workspaceId: z.string().min(1).max(128) }
const optional = Object.fromEntries(Object.entries(conditions).map(([key, value]) => [key, value.optional()]))
// Strict: a condition this version does not know must not be skipped, because the rule would then match more.
const rule = z.object({ id: ruleId.optional(), ...optional, answer }).strict()
const noPerson = z.object({ default: answer.default('allow'), rules: z.array(rule).max(MAX_RULES).default([]) }).strict()
// In the copy: `strict` marks a rule that was not understood and denies in its place.
const applied = z.object({ default: answer, rules: z.array(rule.extend({ strict: z.literal(true).optional() })).max(MAX_RULES) }).strict()
// harness-control enforces the ceilings. These bounds only catch nonsense, so a raised ceiling does not break the file.
const limits = z.object({ createsPerRootTurn: z.number().int().min(1).max(1000).default(10),
  messagesPerRootTurn: z.number().int().min(1).max(10000).default(200),
  depth: z.number().int().min(1).max(1000).default(3),
  liveChildren: z.number().int().min(1).max(1000).default(8),
  runningPerHost: z.number().int().min(1).max(1000).default(20),
  createsPerMinute: z.number().int().min(1).max(1000).default(4),
  receiptDays: z.number().int().min(1).max(3650).default(30) })
const shared = { limits: limits.prefault({}) }

const fileSchema = z.object({
  version: z.literal(1), unresolved: z.literal(false).optional(),
  absentDays: z.number().positive().default(7), memberArchive: z.boolean().default(true),
  members: z.record(userId, z.enum(['admin', 'member'])).optional(),
  identities: z.object({ telegram: z.record(z.string(), userId).default({}), webhook: z.record(z.string(), userId).default({}) }).prefault({}),
  // The rules are read one by one, in `understand`.
  stoppedPeople: z.array(userId).default([]), noPerson: z.unknown().optional(), ...shared,
})
const copySchema = fileSchema.extend({ noPerson: applied })
const settingsSchema = z.object({ ownerTelegramIds: z.array(z.string().regex(/^[0-9]{1,20}$/)).default([]), noPerson: noPerson.prefault({}), ...shared }).strict()

/** The built-in policy: an organization that changed nothing. */
export const DEFAULT_POLICY = Object.freeze({ ...fileSchema.parse({ version: 1 }), noPerson: noPerson.parse({}) })
/** Nothing usable is known: turns without a person are refused, and archiving follows the browser's rule. */
const UNKNOWN_POLICY = Object.freeze({ ...DEFAULT_POLICY, memberArchive: false, unknown: true })

/** @throws when a setting is wrong, so that the plugin does not start with a looser policy than was meant. */
export function policyFromSettings(config) {
  return { ...DEFAULT_POLICY, ...settingsSchema.parse(config ?? {}) }
}

// Per file and for the life of the process: reloading this plugin must not turn "gone" into "never there".
const known = new Map()

/** One file as this schema reads it; `cause` says why it cannot be read. The cause never quotes the file. */
function load(path, schema) {
  if (statSync(path).size > MAX_BYTES) return { cause: 'too large' }
  const text = readFileSync(path, 'utf8')
  let value
  try { value = JSON.parse(text) } catch { return { cause: 'not JSON' } }
  if (value?.unresolved === true) return { cause: 'unresolved' }
  const result = schema.safeParse(value)
  if (result.success) return { value: result.data, text }
  return { cause: `not valid at ${result.error.issues[0]?.path.map(String).slice(0, 2).join('.') || 'the top'}` }
}

/**
 * The rules as they apply. One that this version does not understand is never skipped, that could lift a restriction,
 * and it does not make the file unusable, that would delay a removal or a stop in the same file (design 3.8).
 * @param earlier the rules in force until now.
 * @returns the rules, and the places of those that were not understood.
 */
function understand(value, earlier) {
  const denyAll = { default: 'deny', rules: [] }
  if (value === undefined) return { noPerson: noPerson.parse({}), unclear: [] }
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).some(key => key !== 'default' && key !== 'rules')
    || (value.rules !== undefined && !Array.isArray(value.rules)) || value.rules?.length > MAX_RULES) return { noPerson: denyAll, unclear: ['all'] }
  const raw = value.rules ?? [], unclear = []
  const rules = raw.map((item, index) => {
    const id = ruleId.safeParse(item?.id).data
    const own = id !== undefined && raw.filter(other => other?.id === id).length === 1
    const read = rule.safeParse(item)
    // `family` exists for reads only.
    if (own && read.success && !(read.data.answer === 'family' && read.data.operation !== undefined && read.data.operation !== 'read')) return read.data
    unclear.push(`rule ${index + 1}`)
    const before = own && item.answer === 'allow' ? earlier.find(other => other.id === id && !other.strict) : undefined
    if (before) return before
    // The strict reading: it denies wherever the conditions that this version knows match.
    const known = Object.entries(conditions).flatMap(([key, schema]) => {
      const { success, data } = schema.safeParse(item?.[key])
      return success ? [[key, data]] : []
    })
    return { ...(own ? { id } : {}), ...Object.fromEntries(known), answer: 'deny', strict: true }
  })
  const fallback = value.default === undefined ? 'allow' : answer.safeParse(value.default).data
  if (fallback === undefined) unclear.push('the default')
  return { noPerson: { default: fallback ?? 'deny', rules }, unclear }
}

/** A link to nothing is a file that cannot be read, not one that was never written. */
const isMissing = (path, error) => error?.code === 'ENOENT' && lstatSync(path, { throwIfNoEntry: false }) === undefined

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
  if (!known.has(path)) known.set(path, { identity: undefined, good: undefined, cause: undefined, warned: 0, copy: undefined, text: undefined, saved: undefined, tried: 0 })
  const state = known.get(path)
  /** Look at the copy once per process: `missing`, `damaged` or `good`. After that this process knows better. */
  const readCopy = () => {
    if (state.copy !== undefined) return state.copy
    try {
      const { value, text } = load(copy, copySchema)
      state.copy = value === undefined ? 'damaged' : 'good'
      if (value !== undefined) { state.good ??= value; state.text ??= text; state.saved = text }
    } catch (error) { state.copy = isMissing(copy, error) ? 'missing' : 'damaged' }
    return state.copy
  }
  const broken = (cause) => {
    readCopy()
    if (state.cause !== cause || over(state.warned, REPEAT, now())) {
      state.warned = now()
      warn(`the agent policy file is ${cause}; ${state.good ? 'the last good values stay in use' : 'no last good values are known, so turns without a person are refused and members cannot archive'}`)
    }
    state.cause = cause
  }
  /** Whether the copy is still there, as this process wrote it: a file that only its owner can read. */
  const intact = () => {
    const stat = lstatSync(copy, { throwIfNoEntry: false })
    return stat?.isFile() === true && (stat.mode & 0o777) === 0o600
  }
  const save = () => {
    if (state.text === undefined || !over(state.tried, RETRY, now())) return
    state.tried = now()
    try {
      // Without the policy file a copy is not put back: whoever deletes both files wants the defaults after a restart.
      if (state.saved === state.text && (state.cause === 'gone' || intact())) return
      writeCopy(copy, state.text)
      state.saved = state.text
    } catch (error) {
      if (state.failed !== undefined && !over(state.failed, REPEAT, now())) return
      state.failed = now()
      warn(`the last good agent policy could not be saved (${error?.code ?? 'unknown'}); after a restart with an unusable file an older policy, which may be looser, or none would apply`)
    }
  }
  return () => {
    try {
      const stat = statSync(path)
      const identity = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      if (identity !== state.identity) {
        const { value, cause } = load(path, fileSchema)
        if (value === undefined) broken(cause)
        else {
          readCopy()
          const { noPerson, unclear } = understand(value.noPerson, state.good?.noPerson.rules ?? [])
          if (unclear.length > 0) warn(`the agent policy file has parts that this version does not understand (noPerson: ${unclear.slice(0, 10).join(', ')}${unclear.length > 10 ? ' and more' : ''}); an earlier version of the rule or a refusal applies in their place`)
          // The copy holds what applies, not what the file says.
          const good = { ...value, noPerson }
          Object.assign(state, { good, cause: undefined, text: JSON.stringify(good), tried: -Infinity })
        }
        state.identity = identity
      } else if (state.cause !== undefined) broken(state.cause)
    } catch (error) {
      const missing = isMissing(path, error)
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

/** The one question for turns without a person. The first matching rule wins. `family` exists for reads only. */
export function noPersonPolicy(policy, { source, operation, role, workspaceId }) {
  if (policy.unknown) return 'deny'
  const match = policy.noPerson.rules.find(rule => (rule.source ?? source) === source && (rule.operation ?? operation) === operation
    && (rule.role ?? role) === role && (rule.workspaceId ?? workspaceId) === workspaceId)
  const value = match?.answer ?? policy.noPerson.default
  return value === 'family' && operation !== 'read' ? 'deny' : value
}

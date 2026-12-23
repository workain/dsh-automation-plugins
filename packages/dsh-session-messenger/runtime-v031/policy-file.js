import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'

/** The policy for agents: `DSH_HOME/.workain/agent-policy.json` on a tenancy Host, the plugin's settings on another. */
export const POLICY_FILE = ['.workain', 'agent-policy.json']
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
/** Nothing usable is known, so turns without a person are refused. */
const UNKNOWN_POLICY = Object.freeze({ ...DEFAULT_POLICY, unknown: true })

/** @throws when a setting is wrong, so that the plugin does not start with a looser policy than was meant. */
export function policyFromSettings(config) {
  return { ...DEFAULT_POLICY, ...settingsSchema.parse(config ?? {}) }
}

// Per file and for the life of the process: reloading this plugin must not turn "gone" into "never there".
const known = new Map()

/**
 * Read the policy file again whenever it changed.
 * @returns a function that answers the current policy. It never throws.
 */
export function policyFileReader(path, warn) {
  if (!known.has(path)) known.set(path, { identity: undefined, good: undefined, cause: undefined })
  const state = known.get(path)
  const broken = (cause) => {
    if (state.cause !== cause) warn(`the agent policy file is ${cause}; ${state.good ? 'the last good values stay in use' : 'turns without a person are refused'}`)
    state.cause = cause
  }
  return () => {
    let identity
    try {
      const stat = statSync(path)
      identity = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
      if (identity !== state.identity) {
        if (stat.size > MAX_BYTES) broken('too large')
        else {
          const value = parse(readFileSync(path, 'utf8'))
          if (typeof value === 'string') broken(value)
          else { state.good = value; state.cause = undefined }
        }
        state.identity = identity
      }
    } catch (error) {
      const missing = error?.code === 'ENOENT'
      if (missing && state.identity === undefined && state.cause === undefined) return DEFAULT_POLICY
      // Read it again on the next call, also when only the permissions change.
      state.identity = undefined
      broken(missing ? 'gone' : `unreadable (${error?.code ?? 'unknown'})`)
    }
    if (state.cause === undefined) return state.good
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

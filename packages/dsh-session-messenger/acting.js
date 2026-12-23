/** Who a turn acts for (design 3.1), and with which role (design 3.2). Nothing here reads tool arguments. */
export class Refusal extends Error {
  constructor(code) { super(`Session access: ${code}`); this.code = code }
}
const refuse = code => { throw new Refusal(code) }
const nobody = () => refuse('no-identity')

const OWNER = Object.freeze({ owner: true })
const RANK = { 'tenant-member': 1, 'tenant-admin': 2 }
const LISTED = { member: 'tenant-member', admin: 'tenant-admin' }
const DAY = 24 * 60 * 60 * 1000

/**
 * Find everyone the active turn acts for.
 * @param facts `host`, `policy`, `organizationId`; `rowOf(messageId)` reads the ledger row of a received message;
 *   `origin()` lists whom the agent that created this session acted for.
 * @returns `actors`, the `sources` that are not a person, and whether a `person` wrote in the turn.
 * @throws {Refusal} when one of them cannot be determined: all must be known.
 */
export function actorsOf(state, { host, policy, organizationId, rowOf, origin }) {
  if (!state?.active) refuse('no-active-turn')
  const single = host === 'single-owner'
  const known = new Map(), sources = new Set()
  let person = false
  const add = (actors) => {
    if (!actors?.length) nobody()
    for (const actor of actors) {
      // Rows and logs can come from another type of Host.
      if ((actor.owner === true) !== single) nobody()
      known.set(JSON.stringify(actor), actor)
    }
  }
  const webhook = (source) => {
    if (single) return [OWNER]
    const { webhook: people } = policy.identities
    if (source === null || organizationId === undefined || !Object.hasOwn(people, source)) nobody()
    // Nothing recorded a role for this person, so only the member list counts.
    return [{ tenantId: organizationId, subjectId: people[source], roles: null }]
  }
  const written = (author) => {
    if (author.from === 'person') return [author.person]
    if (single && author.from === 'telegram' && policy.ownerTelegramIds?.includes(author.id)) return [OWNER]
    return nobody()
  }
  /** The session's owner stands in where dsh does not record who caused the turn. */
  const owner = () => {
    const { writer, local, webhook: createdBy, via } = state.owner
    if (single) return local || writer === null ? [OWNER] : written(writer)
    if (writer) return written(writer)
    const creator = origin()
    if (creator?.length) return creator
    if (createdBy !== null) return webhook(createdBy)
    return via ? [via] : nobody()
  }

  for (const author of state.authors) {
    switch (author.from) {
      case 'person': case 'telegram': case 'stranger': add(written(author)); person = true; break
      case 'via': add(author.by ? written(author.by) : owner()); sources.add('session-message'); break
      case 'webhook': add(webhook(author.source)); sources.add('webhook'); break
      case 'local':
        // On a tenancy Host this is `/plan`, a mod, ACP or the SDK: nobody signed it.
        add(single ? [OWNER] : owner())
        if (single) person = true
        else sources.add('other')
        break
      default: add(owner()); sources.add(author.source)
    }
  }
  for (const relay of state.relays) {
    const row = rowOf(relay.id)
    // A row says for whom the sender acted. One from 0.3.2 does not, nor does a message of another plugin.
    if (row?.actors === undefined && relay.ledgered) nobody()
    add(row?.actors ?? owner())
    sources.add('session-message')
  }
  if (known.size === 0) { add(owner()); sources.add('other') }
  // Beyond the bound some identities are unknown. On a single-owner Host they could only be the owner.
  if (state.overflow && !(single && person)) refuse('active-turn-unavailable-or-over-limit')
  if (known.size > 64) refuse('active-turn-unavailable-or-over-limit')
  return { actors: [...known.values()], sources: [...sources], person }
}

/**
 * The one place that decides which current role counts (epic decision of 2026-12-23).
 * With a member list only listed people act. Without one, a role that is not known refuses.
 */
function currentRoles(listed, verified) {
  if (listed === undefined && verified === undefined) nobody()
  return [LISTED[listed], verified].filter(Boolean)
}

/**
 * The principal one actor is decided with: the lowest of the recorded and the current roles.
 * @throws {Refusal} when the person left, was stopped or is absent, or nothing says what they may do.
 */
export function vet(actor, { policy, identity, now }) {
  if (actor.owner === true) return { role: 'owner', principal: { kind: 'owner' }, record: OWNER }
  const { tenantId, subjectId } = actor
  if (identity?.organizationId === undefined || tenantId !== identity.organizationId) nobody()
  if (policy.stoppedPeople.includes(subjectId)) refuse('person-stopped')
  const verified = identity.currentRole?.({ tenantId, subjectId })
  const listed = policy.members && Object.hasOwn(policy.members, subjectId) ? policy.members[subjectId] : undefined
  if (policy.members && listed === undefined) refuse(verified === undefined ? 'no-identity' : 'person-not-a-member')
  // The person behind a webhook has no recorded role and needs the list.
  if (actor.roles === null && listed === undefined) nobody()
  const recorded = actor.roles === null ? [] : [actor.roles.reduce((best, role) => (RANK[role] ?? 0) > (RANK[best] ?? 0) ? role : best, undefined)]
  const roles = [...currentRoles(listed, verified), ...recorded]
  // Someone without a role that these tools know gets nothing, reads included.
  if (roles.some(role => !Object.hasOwn(RANK, role ?? ''))) refuse('person-without-role')
  const role = roles.reduce((low, next) => RANK[next] < RANK[low] ? next : low)
  // Before 0.3.1 identity cannot say when somebody was last here.
  if (identity.lastSeenAtMs === undefined) refuse('identity-plugin-too-old')
  const seen = identity.lastSeenAtMs({ tenantId, subjectId })
  if (seen === undefined || now - seen > policy.absentDays * DAY) refuse('person-absent')
  return { role: role === 'tenant-admin' ? 'admin' : 'member', principal: { kind: 'tenant', tenantId, subjectId, roles: [role] },
    record: { tenantId, subjectId, roles: [role] } }
}

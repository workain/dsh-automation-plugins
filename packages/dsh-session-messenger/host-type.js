/**
 * Which Host this is. It decides whether a message without a principal means the owner, so no tool call is
 * treated as the owner's before this is known.
 */
const TENANCY_PLUGINS = new Set(['@deepseek-ai/dsh-workain-identity', '@deepseek-ai/dsh-experimental-tenancy'])
const TENANCY_SERVICES = ['workainIdentity', 'tenantScope']

/** @returns a function that answers `tenancy`, `single-owner` or, before that is certain, `undefined`. */
export function createHostType(ctx) {
  let tenancy = false, settled = false
  const loader = ctx.root.get('loader')
  const detect = () => {
    // One sign is enough, and it is never taken back: a plugin that failed to load or was unloaded still counts.
    tenancy ||= TENANCY_SERVICES.some(service => ctx.get(service) !== undefined)
      || [...(loader?.entries() ?? [])].some(entry => TENANCY_PLUGINS.has(entry.options.name))
    return tenancy
  }
  for (const service of TENANCY_SERVICES) ctx.inject([service], () => { tenancy = true })
  // Not awaited: this plugin is one of the entries the loader waits for. Without a loader the Host stays unknown.
  loader?.await().then(() => { detect(); settled = true }, error => { ctx.logger.error(error) })
  return () => detect() ? 'tenancy' : settled ? 'single-owner' : undefined
}

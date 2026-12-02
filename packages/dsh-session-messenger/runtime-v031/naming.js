import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { splitTitleSegs } from './group-grammar.js'

const fail = code => { throw new Error(`Session lifecycle: ${code}`) }
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b)
const cache = new Map()
async function normalizer(ctx, override) {
  if (override) return override
  const anchor = ctx.profileContext?.installAnchor
  if (typeof anchor !== 'string' || !isAbsolute(anchor)) fail('trusted-title-normalizer-unavailable')
  if (!cache.has(anchor)) cache.set(anchor, import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/dsh-session-title')).href))
  const { normalizeSessionTitle } = await cache.get(anchor)
  return text => normalizeSessionTitle(text, Number.MAX_SAFE_INTEGER)
}
export function validateNaming(args) {
  if (args.title !== undefined && (typeof args.title !== 'string' || !args.title.trim() || args.title.length > 4096)) fail('invalid-title')
  if (args.inheritGroup !== undefined && typeof args.inheritGroup !== 'boolean') fail('invalid-inherit-group')
  if (args.inheritGroup && args.targetGroup !== undefined) fail('conflicting-group-options')
  if (args.targetGroup !== undefined) {
    const group = args.targetGroup
    if (!Array.isArray(group) || group.length > 16 || group.some(s=>typeof s !== 'string' || !s.trim() || s!==s.trim() || s.length>256 || /[\u0000-\u001f\u007f]/u.test(s))) fail('invalid-group')
    if (!same(splitTitleSegs([...group,'probe-leaf'].join('/')).slice(0,-1),group)) fail('unrepresentable-group')
  }
}
export async function prepareNaming(ctx,args,sender,signal,normalizeTitle) {
  if (args.title === undefined && args.targetGroup === undefined && !args.inheritGroup) return undefined
  if (typeof ctx.sessionController.rename !== 'function' || typeof ctx.sessionQuery.readTitleSnapshot !== 'function') fail('naming-unavailable')
  if (typeof ctx.get === 'function' && !ctx.get('sessionTitle')) fail('naming-unavailable')
  const normalize = await normalizer(ctx,normalizeTitle)
  let group=args.targetGroup
  if (args.inheritGroup) {
    const snapshot=await ctx.sessionQuery.readTitleSnapshot(sender.id,signal)
    group=snapshot.title?.source?.kind==='user'?splitTitleSegs(snapshot.title.title).slice(0,-1):[]
  }
  if (group !== undefined) validateNaming({targetGroup:group})
  const leaf=normalize(args.title ?? 'Untitled')
  if (!leaf) fail('invalid-title')
  let title=leaf
  if (group !== undefined) {
    // Quotes preserve a slash-bearing leaf using the picker’s exact grammar.
    title=[leaf,'“'+leaf+'”','"'+leaf+'"'].map(candidate=>[...group,candidate].join('/'))
      .find(candidate=>candidate.length<=4096 && same(splitTitleSegs(candidate).slice(0,-1),group) && splitTitleSegs(candidate).length===group.length+1)
    if (title === undefined || normalize(title)!==title) fail('unrepresentable-title-or-group')
  }
  if (title.length>4096) fail('invalid-title')
  signal.throwIfAborted()
  return { requestedTitle:title, targetGroup:group ?? splitTitleSegs(title).slice(0,-1) }
}
export async function applyNaming(ctx,sessionId,naming,signal,onAccepted=()=>{}) {
  signal.throwIfAborted()
  const accepted=await ctx.sessionController.rename({sessionId,title:naming.requestedTitle})
  if (typeof accepted?.title!=='string' || !accepted.title || accepted.title.length>4096 || !Number.isSafeInteger(accepted.seq) || accepted.seq<0) fail('naming-not-confirmed')
  onAccepted({ title:accepted.title, titleEventSeq:accepted.seq })
  if (accepted.title!==naming.requestedTitle || !same(splitTitleSegs(accepted.title).slice(0,-1),naming.targetGroup)) fail('naming-normalized-differently')
  signal.throwIfAborted()
  const snapshot=await ctx.sessionQuery.readTitleSnapshot(sessionId,signal)
  if (snapshot.title?.source?.kind!=='user' || snapshot.title.title!==accepted.title || snapshot.title.eventSeq!==accepted.seq) fail('naming-readback-not-confirmed')
  return { title:accepted.title, titleEventSeq:accepted.seq, targetGroup:[...naming.targetGroup] }
}

import { lstatSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** What harness-control says about the people of the organization. The session messenger reads the same file by the same rules. */
export const POLICY_FILE=['.workain','agent-policy.json']
/** The last good file, which the messenger keeps. This plugin only reads it: two writers could replace each other's copy. */
const COPY='agent-policy.last-good.json'
const MAX_BYTES=4*1024*1024
/** There was never such a file: nobody is listed, and nobody is stopped. */
const NEVER=Object.freeze({stoppedPeople:[]})
/** Nothing usable is known, so nobody has a role. */
const UNKNOWN=Object.freeze({stoppedPeople:[],unknown:true})
// Per file and for the life of the process: reloading the plugin must not turn "gone" into "never there".
const known=new Map()

const schemaOf=z=>{
  const userId=z.string().regex(/^[1-9][0-9]{0,15}$/)
  // Everything else in the file is for other readers. A mistake there must not delay a stop or a removal.
  return z.object({version:z.literal(1),unresolved:z.literal(false).optional(),members:z.record(userId,z.enum(['admin','member'])).optional(),stoppedPeople:z.array(userId).default([])})
}
/** A link to nothing is a file that cannot be read, not one that was never written. */
const isMissing=(path,error)=>error?.code==='ENOENT'&&lstatSync(path,{throwIfNoEntry:false})===undefined

/** @returns a function that answers the member list and the stop list of this moment. It never throws. */
export function membersReader(path,{z,warn}) {
  const schema=schemaOf(z),copy=join(dirname(path),COPY)
  if(!known.has(path))known.set(path,{identity:undefined,good:undefined,broken:undefined})
  const state=known.get(path)
  function load(file) {
    if(statSync(file).size>MAX_BYTES)throw new Error('too large')
    const parsed=schema.safeParse(JSON.parse(readFileSync(file,'utf8')))
    if(!parsed.success)throw new Error('not valid')
    return parsed.data
  }
  function lastGood() {
    if(!state.good)try{state.good=load(copy)}catch(error){if(isMissing(copy,error))return undefined;return UNKNOWN}
    return state.good
  }
  function broken(cause) {
    if(state.broken!==cause)warn(`the agent policy file is ${cause}; ${lastGood()===state.good&&state.good?'the last good values stay in use':'nobody has a role until it can be read'}`)
    state.broken=cause
    return lastGood()??UNKNOWN
  }
  return () => {
    let identity
    try {
      const stat=statSync(path)
      identity=[stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':')
      if(identity===state.identity)return state.broken===undefined?state.good:lastGood()??UNKNOWN
      const good=load(path)
      Object.assign(state,{identity,good,broken:undefined})
      return good
    } catch(error) {
      const missing=isMissing(path,error)
      if(missing&&state.identity===undefined&&state.broken===undefined&&lastGood()===undefined)return NEVER
      // Without a cause in words the error text could quote the file. It is read again on the next question.
      state.identity=undefined
      return broken(missing?'gone':`unusable (${error?.code??(error instanceof SyntaxError?'not JSON':error?.message==='too large'?'too large':'not valid')})`)
    }
  }
}

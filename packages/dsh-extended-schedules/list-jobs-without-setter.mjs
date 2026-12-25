#!/usr/bin/env node
/**
 * Lists the stored jobs that version 0.5.3 refuses on a Host of an organization, because it is not known who set them. Run
 * it before the update. It reads two stores of this plugin and writes, starts and asks nothing.
 *
 * Usage: node list-jobs-without-setter.mjs FOLDER   the folder that holds extended_schedules.json
 * Exit:  0 none, 1 some, 2 something could not be read
 *
 * Not checked: whether the people who are recorded are still members and may use the sessions, and who wrote in the turn of
 * an agent that set a job. The Host checks both at each run. An edit while this runs can show a job without need.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RECORDED_PREFIX } from './setters.js'

const parse = path => JSON.parse(readFileSync(path, 'utf8'))
/** Why nobody can say who set this job, or undefined. The same rules as `attribution` in setters.js and the check in readers.js. */
function reason(job, folder) {
  if (!job.id.startsWith(`${RECORDED_PREFIX}-`)) return 'created by a version before 0.4.0'
  let record
  try { record = parse(join(folder, 'extended_schedule_setters', 'setters', `${job.id}.json`)).record }
  catch (error) { return error.code === 'ENOENT' ? 'no record' : 'the record cannot be read' }
  if (!Array.isArray(record?.setBy) || record.revision !== job.revision) return 'the record does not fit the job'
  if (record.incomplete) return 'somebody is missing from the record'
  if (record.setBy.length === 0) return 'nobody is recorded'
}
/** Text from one session goes nowhere else, so the job goes on without a known setter. */
const stays = ({ executor, context, actions, report }) => executor.kind === 'existing'
  && [...context.sessionIds, ...(actions.includes('report') && report.sessionId ? [report.sessionId] : [])].every(id => id === executor.sessionId)

export function jobsWithoutSetter(folder) {
  const jobs = Object.values(parse(join(folder, 'extended_schedules.json')).tables.jobs).filter(job => !job.deleted)
  return { total: jobs.length, found: jobs.flatMap((job) => { const why = stays(job) ? undefined : reason(job, folder); return why ? [{ id: job.id, ownerSessionId: job.ownerSessionId, active: job.active, title: job.title, why }] : [] }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('give one folder, the one that holds extended_schedules.json')
    const { total, found } = jobsWithoutSetter(process.argv[2])
    for (const job of found) console.log(JSON.stringify(job))
    console.log(`${found.length} of ${total} jobs must be created again`)
    console.log('Not checked here: who wrote in the turn of an agent that set a job. The Host checks that at each run.')
    process.exitCode = found.length ? 1 : 0
  } catch (error) {
    console.error(error.code === 'ENOENT' ? 'no extended_schedules.json in this folder' : error.message)
    process.exitCode = 2
  }
}

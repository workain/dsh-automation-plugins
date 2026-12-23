import { createHash, randomUUID } from 'node:crypto'

/**
 * A subagent's prompt is written by dsh: as a plain user message, like a person's, and under an id that is known only
 * after it was sent. So it carries a secret that nobody can know before, and the run records its hash instead of the id.
 */
const SECRET=/\nprompt_id: ([0-9a-f-]{36})$/
const markOf=secret=>`prompt-${createHash('sha256').update(secret).digest('hex')}`

export function seal(prompt) {
  const secret=randomUUID()
  return {text:`${prompt}\nprompt_id: ${secret}`,mark:markOf(secret)}
}
/** The mark of a sealed text, or undefined. */
export function markIn(text) {
  const found=SECRET.exec(text)
  return found?markOf(found[1]):undefined
}
export const textOf=message=>message.content?.length===1&&message.content[0].type==='text'?message.content[0].text:undefined

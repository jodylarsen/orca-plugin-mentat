/**
 * The mail that tells the supervisor session of what the driver raised (docs/session-driver.md section 7).
 * Pure: the runner keeps what is not delivered yet and sends it. The lines are data from sessions and forges
 * and are quoted, never written as orders; the mail asks for nothing the driver could decide itself.
 */
import { cleanText } from './driver-scrub'

/** Sessions named in one mail; the rest are counted. */
export const MAX_MAIL_LINES = 10
const MAX_LINE_CHARS = 400

export interface NewsMail {
  subject: string
  body: string
}

/** The mail for these lines, or null when there are none. One mail for the whole pass, in the order given. */
export function newsMail(lines: readonly string[]): NewsMail | null {
  if (lines.length === 0) return null
  const shown = lines.slice(0, MAX_MAIL_LINES).map((l) => `- ${cleanText(l).replace(/\s+/g, ' ').slice(0, MAX_LINE_CHARS)}`)
  const more = lines.length - shown.length
  const subject = `Driver news: ${lines.length} ${lines.length === 1 ? 'session needs' : 'sessions need'} attention`
  const body = [
    'The session driver raised this. Each line is sent once, when it was raised; the Driver tab has the whole list.',
    ...shown,
    ...(more > 0 ? [`and ${more} more; see the Driver tab.`] : [])
  ].join('\n')
  return { subject, body }
}

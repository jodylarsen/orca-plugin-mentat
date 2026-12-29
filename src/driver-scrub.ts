/**
 * Redacts secrets in what the driver takes from elsewhere: a session's title and last message, a
 * forge's answer, an error (docs/session-driver.md section 6). It is done where such text comes in,
 * before it is cut to length, so that no record, journal line, view or message gets the original.
 * Text the driver writes itself is not passed through: "secrets: passed" would lose its value.
 */
import type { PrFact } from './driver-types'
import { scrubSecrets } from './pr-lifecycle-test'

const SHA_RE = /^[0-9a-f]{7,64}$/i

export const cleanText = (text: string): string => scrubSecrets(text).text

export const errorText = (err: unknown): string => cleanText(err instanceof Error ? err.message : String(err))

/** The texts of a pull request as they may be stored and shown. */
export function cleanPr(pr: PrFact): PrFact {
  return { ...pr, url: cleanText(pr.url), base: cleanText(pr.base), head: SHA_RE.test(pr.head) ? pr.head : cleanText(pr.head), ciFailing: pr.ciFailing.map(cleanText) }
}

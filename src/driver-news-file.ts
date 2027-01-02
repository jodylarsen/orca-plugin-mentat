/**
 * The driver's news in a file (docs/session-driver.md section 7): one JSON object per line in
 * `<stateDir>/driver/news.jsonl`, appended when the news is raised, once for each cause. It is the copy the
 * supervisor reads at every mail check, so that news is not lost while scheduled checks are stopped or the mail
 * could not go out. The text is data from sessions and forges, cleaned and cut like every other line the driver
 * passes on. Append only; a file that reaches `NEWS_MAX_BYTES` is moved to `news.jsonl.1`, so the last lines are
 * always in the current file and `tail -n 200` is enough to read them.
 */
import fs from 'node:fs'
import path from 'node:path'
import { cleanText } from './driver-scrub'

export const NEWS_FILE = 'news.jsonl'
export const NEWS_MAX_BYTES = 256 * 1024
const MAX_TEXT_CHARS = 400

export interface NewsEntry {
  /** When the news was raised, ms since the epoch. */
  at: number
  host: string
  /** `${host}:${sessionId}`. */
  session: string
  label: string
  /** The rule of the decision that raised it. */
  rule: string
  text: string
  /** The step the work needs next, in the driver's words; empty when there is none. */
  step: string
}

export interface NewsSource {
  at: number
  host: string
  session: string
  label: string
  rule: string
  /** One text for each cause: the alarms' details, and the reason of an escalation. */
  causes: readonly string[]
  step: string | null
}

const oneLine = (text: string, max: number): string => cleanText(text).replace(/\s+/g, ' ').trim().slice(0, max).replace(/[\uD800-\uDBFF]$/, '')

/** The entries for one session's news: one for each cause. */
export function newsEntries({ causes, step, at, host, session, label, rule }: NewsSource): NewsEntry[] {
  return causes.map((cause) => ({ at, host, session, label: oneLine(label, 120), rule, text: oneLine(cause, MAX_TEXT_CHARS), step: oneLine(step ?? '', MAX_TEXT_CHARS) }))
}

/**
 * Append the entries, one line each, in a single write. A file of `maxBytes` or more is moved to `<file>.1`
 * first. Throws when it cannot be written: the caller reports that and the pass goes on.
 */
export function appendNews(dir: string, entries: readonly NewsEntry[], maxBytes: number = NEWS_MAX_BYTES): void {
  if (entries.length === 0) return
  const file = path.join(dir, NEWS_FILE)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
  if (size >= maxBytes) fs.renameSync(file, `${file}.1`)
  fs.appendFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 })
}

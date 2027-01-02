/**
 * The driver's news in a file (docs/session-driver.md section 7): one JSON object per line in
 * `<stateDir>/driver/news.jsonl`, appended when the news is raised, once for each cause. It is the copy the
 * supervisor reads at every mail check, so that news is not lost while scheduled checks are stopped or the mail
 * could not go out. The text is data from sessions and forges, cleaned and cut like every other line the driver
 * passes on.
 *
 * Nothing unread is ever dropped by size. A file that reaches `NEWS_MAX_BYTES` is copied whole to an archive of
 * its own name (`news.jsonl.<ms>`), and the new `news.jsonl` starts with its last `NEWS_KEEP_LINES` lines, so
 * `tail -n 200 news.jsonl` always reaches the newest 200 entries across a rotation. The new file is written beside
 * the old one and moved into place, so a failed write leaves the old file as it was. At most `NEWS_KEEP_ARCHIVES`
 * archives are kept.
 */
import fs from 'node:fs'
import path from 'node:path'
import { cleanText } from './driver-scrub'

export const NEWS_FILE = 'news.jsonl'
export const NEWS_MAX_BYTES = 256 * 1024
/** Lines a rotated file carries into the new one. */
export const NEWS_KEEP_LINES = 200
export const NEWS_KEEP_ARCHIVES = 5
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

const lineOf = (entry: NewsEntry): string => `${JSON.stringify(entry)}\n`

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null
    throw err
  }
}

/** Archives older than the newest `NEWS_KEEP_ARCHIVES` go. Their names sort by time. */
function pruneArchives(dir: string): void {
  const archives = fs.readdirSync(dir).filter((name) => /^news\.jsonl\.\d+$/.test(name)).sort()
  for (const name of archives.slice(0, Math.max(0, archives.length - NEWS_KEEP_ARCHIVES))) fs.unlinkSync(path.join(dir, name))
}

/** The full file moves to an archive, and the new one is the tail of the old plus the entries, put in place in one rename. */
function rotate(dir: string, file: string, old: string, entries: readonly NewsEntry[], now: number): void {
  const tail = old.split('\n').filter((l) => l !== '').slice(-NEWS_KEEP_LINES).map((l) => `${l}\n`).join('')
  fs.writeFileSync(path.join(dir, `${NEWS_FILE}.${String(now).padStart(15, '0')}`), old, { mode: 0o600, flag: 'wx' })
  const next = `${file}.next`
  fs.writeFileSync(next, tail + entries.map(lineOf).join(''), { mode: 0o600 })
  fs.renameSync(next, file)
  pruneArchives(dir)
}

/**
 * Append the entries, one line each. A file that does not end in a newline (a write that was cut short) gets one
 * first, so that the fragment cannot take the new entry with it. Throws when it cannot be written: the caller
 * keeps the entries and tries again.
 */
export function appendNews(dir: string, entries: readonly NewsEntry[], maxBytes: number = NEWS_MAX_BYTES, now: number = Date.now()): void {
  if (entries.length === 0) return
  const file = path.join(dir, NEWS_FILE)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const old = readIfPresent(file)
  if (old !== null && Buffer.byteLength(old) >= maxBytes) return rotate(dir, file, old, entries, now)
  const lead = old !== null && old !== '' && !old.endsWith('\n') ? '\n' : ''
  fs.appendFileSync(file, lead + entries.map(lineOf).join(''), { mode: 0o600 })
}

/** Entries that could not be written, per owner of the news (the driver's memory), tried again at the next write. */
const BACKLOG_KEPT = 500
const backlogs = new WeakMap<object, NewsEntry[]>()

/**
 * Write the entries with those an earlier write could not. On a failure they all wait, the newest `BACKLOG_KEPT`
 * of them, and the error is thrown for the caller to report. `owner` is any object that lives as long as the
 * driver's memory does.
 */
export function appendNewsWithBacklog(owner: object, dir: string, entries: readonly NewsEntry[], maxBytes?: number): void {
  const all = [...(backlogs.get(owner) ?? []), ...entries]
  try {
    appendNews(dir, all, maxBytes)
    backlogs.delete(owner)
  } catch (err: unknown) {
    backlogs.set(owner, all.slice(-BACKLOG_KEPT))
    throw err
  }
}

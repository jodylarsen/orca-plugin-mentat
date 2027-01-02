/**
 * The driver's news in a file (docs/session-driver.md section 7): one JSON object per line in
 * `<stateDir>/driver/news.jsonl`, appended when the news is raised, once for each cause. It is the copy the
 * supervisor reads at every mail check, so that news is not lost while scheduled checks are stopped or the mail
 * could not go out. The text is data from sessions and forges, cleaned and cut like every other line the driver
 * passes on.
 *
 * A file that reaches `NEWS_MAX_BYTES` is copied whole to an archive of its own name (`news.jsonl.<ms>`), and the
 * new `news.jsonl` starts with its last `NEWS_KEEP_LINES` lines. The new file is prepared beside the old one and
 * moved into place in one rename, which is the point where the news counts as written; a step before it that fails
 * leaves the old file as it was and removes what the attempt made. The newest `NEWS_KEEP_ARCHIVES` archives are
 * kept and older ones are deleted whether or not they were read: the limit is about
 * `NEWS_KEEP_ARCHIVES * NEWS_MAX_BYTES` of news, and a reader that keeps the time of the last entry it handled
 * (see the doc) loses nothing inside it.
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

/** Remove a file that this attempt made; a failure to do so is the caller's to hear of, after the first error. */
function unlinkQuietly(file: string): void {
  try {
    fs.unlinkSync(file)
  } catch {
    // It may not exist: the attempt failed before it was made.
  }
}

/** What happened after the news was written, for the caller to report: the news itself is in place. */
export interface AppendResult {
  warning?: string
}

/** Archives older than the newest `NEWS_KEEP_ARCHIVES` go. Their names sort by time. Returns what could not be removed. */
function pruneArchives(dir: string): string | undefined {
  const archives = fs.readdirSync(dir).filter((name) => /^news\.jsonl\.\d+$/.test(name)).sort()
  const failed: string[] = []
  for (const name of archives.slice(0, Math.max(0, archives.length - NEWS_KEEP_ARCHIVES))) {
    try {
      fs.unlinkSync(path.join(dir, name))
    } catch {
      failed.push(name)
    }
  }
  return failed.length > 0 ? `old news archives could not be removed: ${failed.join(', ')}` : undefined
}

/**
 * The full file moves to an archive, and the new one is the tail of the old plus the entries. Everything is
 * prepared under temporary names first; the rename of the new file is the commit point, and a failure before it
 * removes what this attempt made.
 */
function rotate(dir: string, file: string, old: string, entries: readonly NewsEntry[], now: number): AppendResult {
  const tail = old.split('\n').filter((l) => l !== '').slice(-NEWS_KEEP_LINES).map((l) => `${l}\n`).join('')
  const archive = path.join(dir, `${NEWS_FILE}.${String(now).padStart(15, '0')}`)
  const next = `${file}.next`
  const archiveTmp = `${archive}.tmp`
  try {
    fs.writeFileSync(next, tail + entries.map(lineOf).join(''), { mode: 0o600 })
    fs.writeFileSync(archiveTmp, old, { mode: 0o600 })
    fs.renameSync(archiveTmp, archive)
    fs.renameSync(next, file)
  } catch (err: unknown) {
    for (const made of [next, archiveTmp, archive]) unlinkQuietly(made)
    throw err
  }
  const warning = pruneArchives(dir)
  return warning ? { warning } : {}
}

/** Append the lines in one write; a write that fails part way is cut back to the size the file had, so that no entry is half there. */
export function appendLines(file: string, text: string, write: (fd: number, data: string) => unknown = fs.writeSync): void {
  const fd = fs.openSync(file, 'a', 0o600)
  try {
    const before = fs.fstatSync(fd).size
    try {
      write(fd, text)
    } catch (err: unknown) {
      fs.ftruncateSync(fd, before)
      throw err
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Append the entries, one line each. A file that does not end in a newline (a write that was cut short by a
 * crash) gets one first, so that the fragment cannot take the new entry with it. Throws when the entries could not
 * be written, and then none of them is in the file: the caller keeps them and tries again.
 */
export function appendNews(dir: string, entries: readonly NewsEntry[], maxBytes: number = NEWS_MAX_BYTES, now: number = Date.now()): AppendResult {
  if (entries.length === 0) return {}
  const file = path.join(dir, NEWS_FILE)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const old = readIfPresent(file)
  if (old !== null && Buffer.byteLength(old) >= maxBytes) return rotate(dir, file, old, entries, now)
  const lead = old !== null && old !== '' && !old.endsWith('\n') ? '\n' : ''
  appendLines(file, lead + entries.map(lineOf).join(''))
  return {}
}

/** Entries that could not be written, per owner of the news (the driver's memory), tried again at the next write. */
export const BACKLOG_KEPT = 5000
interface Backlog {
  entries: NewsEntry[]
  /** Entries pushed out of a full backlog: said in the file as an entry of its own once it can be written. */
  dropped: number
}
const backlogs = new WeakMap<object, Backlog>()

const droppedEntry = (dropped: number, at: number): NewsEntry => ({ at, host: 'local', session: 'driver', label: 'driver', rule: 'news-file', text: `${dropped} news lines could not be written to this file and were dropped; the Driver tab and the journal have them`, step: '' })

/**
 * Write the entries with those an earlier write could not. On a failure they all wait, the newest `BACKLOG_KEPT`
 * of them (the count of those pushed out is written as an entry when the file can be written again), and the
 * error is thrown for the caller to report. `owner` is any object that lives as long as the driver's memory does.
 */
export function appendNewsWithBacklog(owner: object, dir: string, entries: readonly NewsEntry[], maxBytes?: number): AppendResult {
  const before = backlogs.get(owner)
  const pending = [...(before?.entries ?? []), ...entries]
  const marker = before?.dropped ? [droppedEntry(before.dropped, Date.now())] : []
  try {
    const result = appendNews(dir, [...marker, ...pending], maxBytes)
    backlogs.delete(owner)
    return result
  } catch (err: unknown) {
    const over = Math.max(0, pending.length - BACKLOG_KEPT)
    backlogs.set(owner, { entries: pending.slice(over), dropped: (before?.dropped ?? 0) + over })
    throw err
  }
}

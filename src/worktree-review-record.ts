/**
 * The review record: what a launcher writes when it makes a worktree for a review. It is the only thing
 * that makes a detached worktree a review worktree for the retirement tool; the tool never goes by the
 * worktree's name. One file per worktree under `<stateDir>/review-worktrees/`, named by a hash of the
 * worktree's real path, written whole or not at all and readable by the owner only. A file that cannot be
 * read or does not fit its own name is no record (the worktree stays a keep).
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ReviewRecord } from './worktree-retire'
import { readRegularText } from './worktree-safe-read'

export const REVIEW_RECORD_DIR = 'review-worktrees'
/** The file inside a worktree's own git folder that carries the id of its record; it is deleted with the worktree. */
export const MARKER_FILE = 'mentat-review-id'
const SHA_RE = /^[0-9a-f]{40}$/
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._#/-]{0,119}$/
const MAX_PATH = 1000
const MAX_RECORD_BYTES = 64 * 1024
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/

/** What a launcher sends. */
export interface ReviewRecordRequest {
  worktreePath: string
  repo: string
  pr: string
  head: string
  outDir: string
}

/** What is stored: the request, and the worktree's git folder, which the record is bound to (read by Mentat, never sent). */
export interface ReviewRecordInput extends ReviewRecordRequest {
  gitDir: string
  /** The id in `<gitDir>/mentat-review-id`: 32 hex characters. */
  marker: string
}

/** The file a worktree's record lives in. */
export const recordFileName = (worktreePath: string): string => `${createHash('sha256').update(path.resolve(worktreePath)).digest('hex').slice(0, 32)}.json`

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const goodPath = (p: unknown): p is string => typeof p === 'string' && p.length <= MAX_PATH && path.isAbsolute(p) && !CONTROL_RE.test(p)

/** Checks what a launcher sent (or, with `stored`, what is on file). Throws with the reason. */
export function checkRecordInput(input: unknown, stored: true): ReviewRecordInput
export function checkRecordInput(input: unknown, stored?: false): ReviewRecordRequest
export function checkRecordInput(input: unknown, stored = false): ReviewRecordInput | ReviewRecordRequest {
  if (!isRecord(input)) throw new Error('the request must be an object')
  const keys = stored ? ['worktreePath', 'repo', 'pr', 'head', 'outDir', 'gitDir', 'marker'] : ['worktreePath', 'repo', 'pr', 'head', 'outDir']
  const extra = Object.keys(input).find((k) => !keys.includes(k))
  if (extra !== undefined) throw new Error(`no argument ${JSON.stringify(extra.slice(0, 40))}; it takes ${keys.join(', ')}`)
  const { worktreePath, repo, pr, head, outDir, gitDir, marker } = input as Record<string, unknown>
  if (!goodPath(worktreePath)) throw new Error('worktreePath must be the absolute path of the review worktree')
  if (typeof repo !== 'string' || !LABEL_RE.test(repo)) throw new Error('repo must be the repository the review is of (letters, digits and . _ # / -)')
  if (typeof pr !== 'string' || !LABEL_RE.test(pr)) throw new Error('pr must name the pull request reviewed (letters, digits and . _ # / -)')
  if (typeof head !== 'string' || !SHA_RE.test(head)) throw new Error('head must be the full 40-character commit the review looked at')
  if (!goodPath(outDir)) throw new Error('outDir must be the absolute path of the folder the review writes its output to')
  if (!stored) return { worktreePath, repo, pr, head, outDir }
  if (!goodPath(gitDir)) throw new Error('gitDir must be the absolute git folder of the worktree')
  if (typeof marker !== 'string' || !/^[0-9a-f]{32}$/.test(marker)) throw new Error('marker must be 32 hex characters')
  return { worktreePath, repo, pr, head, outDir, gitDir, marker }
}

/** Writes the record whole (temporary file, then rename), owner-only. A record for the same worktree is replaced: it is reviewed again. */
export function writeReviewRecord(dir: string, input: ReviewRecordInput, nowMs: number): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, recordFileName(input.worktreePath))
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const body = { version: 1, purpose: 'review', worktreePath: path.resolve(input.worktreePath), repo: input.repo, pr: input.pr, head: input.head, outDir: input.outDir, gitDir: input.gitDir, marker: input.marker, recordedAtMs: nowMs }
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  return file
}

/** Removes the record of a worktree that is gone; a missing file is fine. */
export function removeReviewRecord(dir: string, worktreePath: string): void {
  try {
    fs.unlinkSync(path.join(dir, recordFileName(worktreePath)))
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err
  }
}

/** Every record that reads whole and fits its file name, by the worktree's path; and what was wrong with the others. */
export function readReviewRecords(dir: string): { records: Map<string, ReviewRecord>; problems: string[] } {
  const records = new Map<string, ReviewRecord>()
  const problems: string[] = []
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { records, problems }
    return { records, problems: [`the review records cannot be listed: ${err?.message ?? err}`] }
  }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    try {
      const text = readRegularText(path.join(dir, name), MAX_RECORD_BYTES, { singleLink: true })
      if (text === null || text === '') throw new Error('not a plain file of a usable size')
      const raw: unknown = JSON.parse(text)
      if (!isRecord(raw) || raw.version !== 1 || raw.purpose !== 'review') throw new Error('not a review record of this version')
      const input = checkRecordInput({ worktreePath: raw.worktreePath, repo: raw.repo, pr: raw.pr, head: raw.head, outDir: raw.outDir, gitDir: raw.gitDir, marker: raw.marker }, true)
      if (typeof raw.recordedAtMs !== 'number' || !Number.isFinite(raw.recordedAtMs) || raw.recordedAtMs <= 0) throw new Error('no time of writing')
      if (recordFileName(input.worktreePath) !== name) throw new Error('does not fit its own file name')
      records.set(path.resolve(input.worktreePath), { purpose: 'review', repo: input.repo, pr: input.pr, head: input.head, outDir: input.outDir, gitDir: input.gitDir, marker: input.marker, recordedAtMs: raw.recordedAtMs })
    } catch (err: any) {
      problems.push(`${name}: ${err?.message ?? err}`)
    }
  }
  return { records, problems }
}

/**
 * The id of a worktree's record: written into its own git folder, so that it goes when the worktree does and a
 * checkout made at the same place later has none. An id that is there already is kept (the worktree is recorded again).
 */
export function ensureMarker(gitDir: string): string {
  const file = path.join(gitDir, MARKER_FILE)
  // An id that is there and a plain file is kept; a file that is something else is not read, and writing over it fails.
  const have = readRegularText(file, 200, { singleLink: true })?.trim() ?? ''
  if (/^[0-9a-f]{32}$/.test(have)) return have
  const id = randomBytes(16).toString('hex')
  // Written whole to a file of its own, then given its name without ever replacing anything: a file that is there (a link, a pipe,
  // someone's text) is left as it is, and a write that failed leaves no half-written marker behind to block the next try.
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tmp, `${id}\n`, { mode: 0o600, flag: 'wx' })
    fs.linkSync(tmp, file)
  } catch (err: any) {
    if (err?.code === 'EEXIST') throw new Error(`${file} is there and is not an id of ours; it is not overwritten`)
    throw err
  } finally {
    fs.rmSync(tmp, { force: true })
  }
  return id
}

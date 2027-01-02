/**
 * The session driver's files under `<stateDir>/driver/` (docs/session-driver.md §6):
 * one record per session, the journal and the heartbeat.
 *
 * Synchronous Node file calls only, so the same code works on Windows, macOS and
 * Linux, and nothing in this process can run between a read and the write that
 * depends on it. No CLI, git or network call belongs here.
 *
 * A read that fails is reported as a problem, never as "nothing there".
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAX_CRITERIA, MAX_FAILING_NAMES, MAX_NO_WORK_STOPS, MAX_PAST_WORK, MAX_RECEIPTS, MAX_TEXT, MAX_UNCHECKED_MERGES } from './driver-limits'
import type { ChatReadCounts } from './driver-chat-types'
import type { FolderHealth } from './driver-folder-health'
import type { ForgeHealth } from './driver-forge-types'
import type { SenderHealth, Stretch } from './driver-sender'
import type { DriverRecord, JournalEntry, WorkItem } from './driver-types'
import { CRITERION_KINDS } from './work-item'
import { WORK_STATES } from './work-states'

export interface DriverPaths {
  dir: string
  sessionsDir: string
  journalPath: string
  heartbeatPath: string
  lockPath: string
  gateLogsDir: string
  archiveDir: string
}

export interface DriverHeartbeat {
  at: number
  durationMs: number
  sessions: number
  errors: string[]
  pid: number
  /** Orca's runtime at the last pass that judged the sessions, to notice a restart. */
  runtimeId?: string
  /** Observed sessions with news at that pass: what the driver would have notified about, had it acted there. */
  notNotified?: number
  /** Per forge host, how the requests of that pass ended and what the owner was told. Read it with `storedForges`. */
  forges?: ForgeHealth[]
  /** Messages wait because there is no known supervisor session. Read it with `storedSender`. */
  noSender?: SenderHealth
  /** The driver may act and could do nothing, for a reason that is about no session. */
  standstill?: Stretch
  /** When the driver last closed its own folder, for the tab. Read it with `shownClosing`. */
  folder?: FolderHealth
  /** How that pass learned the messages of the chats Orca lists only in part. No text of a conversation. */
  chats?: ChatReadCounts
}

export const JOURNAL_MAX_BYTES = 5 * 1024 * 1024
const JOURNAL_TAIL_BYTES = 512 * 1024

// Far above what the driver writes: a file past these is damaged or planted.
const MAX_RECORD_BYTES = 10 * 1024 * 1024
const MAX_NUDGES = 1_000
const MAX_LIST = 1_000

const MAX_FILE_NAME = 120
const HASH_LENGTH = 8
/** Sets the hash apart. Sanitising never produces it, so a hashed name never equals an unhashed one. */
const HASH_MARK = '~'
const RECORD_SUFFIX = '.json'
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

const RENAME_RETRIES = 5
const RENAME_BACKOFF_MS = 20
const TRANSIENT_RENAME = ['EPERM', 'EACCES', 'EBUSY']
/** Failures of this process rather than of the file: a record must not be set aside for them. */
const PROCESS_LIMITS = ['EMFILE', 'ENFILE', 'ENOMEM']

let tmpCounter = 0

export function driverPaths(stateDir: string): DriverPaths {
  const dir = path.join(stateDir, 'driver')
  return {
    dir,
    sessionsDir: path.join(dir, 'sessions'),
    journalPath: path.join(dir, 'journal.jsonl'),
    heartbeatPath: path.join(dir, 'heartbeat.json'),
    lockPath: path.join(dir, 'driver.lock'),
    gateLogsDir: path.join(dir, 'gate-logs'),
    archiveDir: path.join(dir, 'archive')
  }
}

/** What sessions and forges say is private to the owner. Windows has no such modes and ignores them. */
const FILE_MODE = 0o600
const DIR_MODE = 0o700

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Rename, retried while a Windows scanner or reader holds one of the files. */
export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (err: unknown) {
      if (attempt >= RENAME_RETRIES || !TRANSIENT_RENAME.includes(errorCode(err))) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS * attempt)
    }
  }
}

/** Temp file in the same folder, readable by the owner only, then rename with the Windows retry. Creates the folder. Removes the temp file on failure. */
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE })
  tmpCounter += 1
  const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: FILE_MODE })
    renameWithRetry(tmp, file)
  } catch (err: unknown) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

function sanitise(part: string): string {
  return part.replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.{2,}/g, '_')
}

/**
 * A file name safe on every OS for a record key `${host}:${sessionId}`: `<host>__<sessionId>.json`.
 * A hash of the key is added whenever the plain name could also stand for another key: a character
 * was replaced, the name is too long, the `__` joint could be read elsewhere, or the key has capital
 * letters (Windows and macOS ignore case in file names).
 */
export function recordFileName(key: string): string {
  const colon = key.indexOf(':')
  const host = colon < 0 ? key : key.slice(0, colon)
  const session = colon < 0 ? '' : key.slice(colon + 1)
  const plain = colon < 0 ? sanitise(key) : `${sanitise(host)}__${sanitise(session)}`
  const exact = colon >= 0 && plain === `${host}__${session}`
  const oneJoint = !host.includes('__') && !host.endsWith('_')
  const device = WINDOWS_DEVICE.test(plain)
  const fits = plain.length + RECORD_SUFFIX.length <= MAX_FILE_NAME
  if (exact && oneJoint && !device && fits && key === key.toLowerCase()) return `${plain}${RECORD_SUFFIX}`
  const hash = createHash('sha256').update(key).digest('hex').slice(0, HASH_LENGTH)
  const room = MAX_FILE_NAME - RECORD_SUFFIX.length - HASH_MARK.length - HASH_LENGTH
  const stem = (device ? `_${plain}` : plain).slice(0, room)
  return `${stem}${HASH_MARK}${hash}${RECORD_SUFFIX}`
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Check = (value: unknown) => boolean

const isText: Check = value => typeof value === 'string' && value.length <= MAX_TEXT
const isNumber: Check = value => Number.isFinite(value)
const isFlag: Check = value => typeof value === 'boolean'
const optional = (check: Check): Check => value => value === undefined || check(value)
const nullable = (check: Check): Check => value => value === null || check(value)
const oneOf = (allowed: readonly unknown[]): Check => value => allowed.includes(value)
const listOf = (item: Check, max: number): Check => value => Array.isArray(value) && value.length <= max && value.every(item)

/** An object whose listed fields pass; other fields are not looked at. */
const shape = (fields: Record<string, Check>): Check => value =>
  isObject(value) && Object.entries(fields).every(([name, check]) => check(value[name]))

const isCount: Check = value => Number.isInteger(value) && (value as number) >= 0

const isNudge = shape({
  at: isNumber,
  rule: isText,
  factsKey: isText,
  requestId: optional(isText),
  result: oneOf(['sent', 'failed', 'unknown']),
  progressKey: optional(isText),
  clearedAt: optional(isNumber)
})
const isReceiptShape = shape({
  gateId: isText,
  kind: isText,
  tip: isText,
  commandHash: isText,
  mergeBase: optional(isText),
  exit: nullable(isNumber),
  timedOut: isFlag,
  passed: isFlag,
  logTail: isText,
  at: isNumber
})
/** A receipt that says a gate passed although it failed or timed out was not written by the driver. */
const isReceipt: Check = value => isReceiptShape(value) && isObject(value) && (!value.passed || (value.exit === 0 && !value.timedOut))
const isResult = shape({ id: isText, kind: isText, status: isText, evidence: isText })
const isKindList = listOf(oneOf(CRITERION_KINDS), CRITERION_KINDS.length)
const isUncheckedMerge = shape({ pr: isNumber, tip: isText, kinds: isKindList, at: isNumber, acknowledged: optional(shape({ kinds: isKindList, at: isNumber })) })
/** A time a `Date` can show. */
const isTime: Check = value => isCount(value) && (value as number) <= 8.64e15
const isMergedPull = shape({
  number: isCount,
  url: isText,
  head: isText,
  base: isText,
  draft: isFlag,
  merged: oneOf([true]),
  mergeCommit: optional(isText),
  closed: isFlag,
  mergeable: oneOf(['yes', 'no', 'unknown']),
  conflictSuspected: optional(isFlag),
  ci: oneOf(['success', 'pending', 'failure', 'none', 'unknown']),
  ciSource: optional(oneOf(['ok', 'error'])),
  requiredUnread: optional(oneOf([403, 404])),
  ciFailing: listOf(isText, MAX_FAILING_NAMES)
})
/** Not part of the check of a record: one that cannot be used is dropped alone (`withoutBadParts`). */
const isMergeRead = shape({ pr: isMergedPull, tip: isText, base: isText, repo: nullable(isText), at: isTime })
const isWork = shape({
  key: isText,
  worktreePath: isText,
  branch: isText,
  base: isText,
  followedFrom: optional(isText),
  project: isText,
  criteria: listOf(shape({ id: isText, kind: isText, path: optional(isText) }), MAX_CRITERIA),
  acceptedAt: optional(isNumber),
  acceptedTip: optional(isText),
  rev: optional(isCount),
  marksRev: optional(isCount),
  exitAskedTip: optional(isText),
  retirementTip: optional(isText),
  retirementDirty: optional(isFlag),
  uncheckedMerge: optional(isUncheckedMerge),
  uncheckedMerges: optional(listOf(isUncheckedMerge, MAX_UNCHECKED_MERGES))
})
const isCommands: Check = value => isObject(value) && Object.keys(value).length <= MAX_LIST && Object.values(value).every(isText)
const isBinding = shape({ project: isText, worktreePath: isText, branch: isText, tip: isText, policySha256: isText, commands: isCommands })
const isIntent = shape({ action: isText, rule: isText, factsKey: isText, requestKey: isText, startedAt: isNumber, binding: optional(isBinding) })
/** Not part of the check of a record either: without it the session is judged by what the list shows. */
const isChatReading: Check = value =>
  shape({ message: v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v), work: isText, as: oneOf(['asked-owner', 'agent-blocked', 'neither']), reason: optional(isText), earlier: optional(v => v === true) })(value) &&
  isObject(value) && (value.as === 'agent-blocked') === (value.reason !== undefined) && !(value.as === 'neither' && value.earlier !== undefined)
/** For `failedReviewHeads` it is asked apart from the check of a record: a bad list is dropped alone (`withoutBadParts`). */
const isTextList = listOf(isText, MAX_LIST)
const isRoundCap = shape({ rule: oneOf(['fix-gates', 'fix-ci', 'fix-review']), tip: isText, reason: isText, at: isNumber })
const isPastWork = shape({ work: isWork, failedGateTips: isTextList, failedCiHeads: isTextList, roundsPr: optional(isNumber), roundCap: optional(isRoundCap), leftAt: isNumber })

/** Every field that later code reads. The key is the field's name. */
const RECORD_CHECKS: Record<string, Check> = {
  key: isText,
  host: isText,
  sessionId: isText,
  kind: oneOf(['terminal', 'chat']),
  handle: optional(isText),
  agent: optional(isText),
  label: optional(isText),
  project: optional(isText),
  worktreePath: optional(isText),
  work: nullable(isWork),
  state: oneOf(WORK_STATES),
  previous: optional(oneOf(WORK_STATES)),
  stateSince: isNumber,
  rule: value => isText(value) && value !== '',
  reason: isText,
  next: nullable(isText),
  held: optional(isText),
  lastStatus: optional(isText),
  lastTip: optional(isText),
  unread: optional(shape({ tip: isText, since: isNumber, finished: optional(oneOf(['merged', 'done'])), held: optional(shape({ part: oneOf(['pr', 'ci', 'review']), from: oneOf(WORK_STATES), fromTip: optional(isText) })) })),
  wait: optional(shape({ on: isText, since: isNumber })),
  escalationOpen: optional(oneOf([true])),
  interruptedAt: optional(isNumber),
  interruptedTip: optional(isText),
  interruptionOverAt: optional(isNumber),
  criteria: listOf(isResult, MAX_CRITERIA),
  failedGateTips: isTextList,
  failedCiHeads: isTextList,
  roundsPr: optional(isNumber),
  alarmsRaised: isTextList,
  escalated: isTextList,
  nudges: listOf(isNudge, MAX_NUDGES),
  receipts: listOf(isReceipt, MAX_RECEIPTS),
  intent: nullable(isIntent),
  advisoryRun: optional(isIntent),
  slotWait: optional(shape({ since: isNumber, tip: isText })),
  excusedUntil: optional(isNumber),
  notedStop: optional(shape({ status: isText, at: isNumber })),
  noWorkStops: optional(listOf(isNumber, MAX_NO_WORK_STOPS)),
  lastProgressAt: isNumber,
  lastSeenAt: isNumber,
  leftBranchAt: optional(isNumber),
  step: optional(shape({ rule: isText, factsKey: isText, progressKey: isText })),
  roundCap: optional(isRoundCap),
  unverified: optional(isKindList),
  holds: optional(listOf(oneOf(['uncertain', 'cap']), 2)),
  pastWork: optional(listOf(isPastWork, MAX_PAST_WORK)),
  rev: isCount
}

/**
 * Shape and size check of a parsed record: the fields later code reads, down to the items of its
 * lists. Returns a problem or null.
 */
export function recordProblem(raw: unknown): string | null {
  if (!isObject(raw)) return 'not a JSON object'
  if (raw.schema !== 1) return 'schema is not 1'
  const bad = Object.entries(RECORD_CHECKS).find(([field, check]) => !check(raw[field]))
  return bad ? `${bad[0]} is not valid` : null
}

interface RecordRead {
  record: DriverRecord | null
  error?: string
}

/** Rename a file that cannot be used to `<name>.corrupt-<now>`, so the next pass rebuilds the record. */
function setAside(file: string, now: number | null, problem: string): RecordRead {
  const error = `${path.basename(file)}: ${problem}`
  if (now === null) return { record: null, error }
  try {
    renameWithRetry(file, `${file}.corrupt-${now}`)
    return { record: null, error }
  } catch (err: unknown) {
    return { record: null, error: `${error}; not renamed: ${errorText(err)}` }
  }
}

function withGoodRead(work: WorkItem): WorkItem {
  if (work.mergeRead === undefined || isMergeRead(work.mergeRead)) return work
  const { mergeRead: _bad, ...rest } = work
  return rest
}

/** Without a list of reviewed heads that cannot be used: the count starts again. */
function withGoodHeads<T extends Pick<DriverRecord, 'failedReviewHeads'>>(rounds: T): T {
  if (rounds.failedReviewHeads === undefined || isTextList(rounds.failedReviewHeads)) return rounds
  const { failedReviewHeads: _bad, ...rest } = rounds
  return rest as T
}

function withGoodReading(record: DriverRecord): DriverRecord {
  if (record.chatReading === undefined || isChatReading(record.chatReading)) return record
  const { chatReading: _bad, ...rest } = record
  return rest
}

/** The record without the remembered merges, review counts and reading of a chat that cannot be used. The next pass that reads the forge or the chat sees them anew. */
function withoutBadParts(record: DriverRecord): DriverRecord {
  const { work, pastWork } = record
  return { ...withGoodHeads(withGoodReading(record)), work: work && withGoodRead(work), ...(pastWork ? { pastWork: pastWork.map(p => ({ ...withGoodHeads(p), work: withGoodRead(p.work) })) } : {}) }
}

function readRecordFile(file: string, now: number | null): RecordRead {
  let raw: unknown
  try {
    if (fs.statSync(file).size > MAX_RECORD_BYTES) return setAside(file, now, 'too large to be a record')
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return { record: null }
    if (PROCESS_LIMITS.includes(errorCode(err))) return { record: null, error: errorText(err) }
    return setAside(file, now, errorText(err))
  }
  const problem = recordProblem(raw)
  return problem ? setAside(file, now, problem) : { record: withoutBadParts(raw as DriverRecord) }
}

function recordPath(paths: DriverPaths, key: string): string {
  return path.join(paths.sessionsDir, recordFileName(key))
}

/**
 * Missing file: `{ record: null }`. Unreadable, unparsable or wrong-shape file: it is renamed aside
 * and `{ record: null, error }` is returned. A process-wide limit (too many open files) leaves it.
 */
export function readRecord(paths: DriverPaths, key: string, now: number): RecordRead {
  return readRecordFile(recordPath(paths, key), now)
}

/** With no timestamp an inspection reports bad files without moving them. */
export function listRecords(paths: DriverPaths, now: number | null): { records: DriverRecord[]; errors: string[] } {
  let names: string[]
  try {
    names = fs.readdirSync(paths.sessionsDir)
  } catch (err: unknown) {
    return { records: [], errors: errorCode(err) === 'ENOENT' ? [] : [errorText(err)] }
  }
  const reads = names
    .filter(name => name.endsWith(RECORD_SUFFIX))
    .sort()
    .map(name => readRecordFile(path.join(paths.sessionsDir, name), now))
  return {
    records: reads.flatMap(read => (read.record ? [read.record] : [])),
    errors: reads.flatMap(read => (read.error ? [read.error] : []))
  }
}

/** The `rev` on disk; 0 when there is no file. Throws when a file is there and its `rev` cannot be read. */
function currentRev(file: string): number {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return 0
    throw err
  }
  const raw: unknown = JSON.parse(text)
  if (!isObject(raw) || typeof raw.rev !== 'number') throw new Error(`${path.basename(file)} has no rev`)
  return raw.rev
}

/**
 * Optimistic write: nothing is written when the `rev` on disk is not `expectedRev`. Throws when the
 * file on disk cannot be read (`readRecord` sets such a file aside).
 *
 * The check closes the race between writers in this process, since every call here is synchronous.
 * Two processes could still both pass it; that is accepted, because only the holder of the driver
 * lock writes records.
 */
export function writeRecord(
  paths: DriverPaths,
  record: DriverRecord,
  expectedRev: number
): { ok: true; record: DriverRecord } | { ok: false; reason: 'stale'; currentRev: number } {
  const file = recordPath(paths, record.key)
  const found = currentRev(file)
  if (found !== expectedRev) return { ok: false, reason: 'stale', currentRev: found }
  const next: DriverRecord = { ...record, rev: expectedRev + 1 }
  writeJsonAtomic(file, next)
  return { ok: true, record: next }
}

/** Moves the record file to `archive/` (name plus `.<now>`). Missing file: no error. */
export function archiveRecord(paths: DriverPaths, key: string, now: number): void {
  fs.mkdirSync(paths.archiveDir, { recursive: true, mode: DIR_MODE })
  try {
    renameWithRetry(recordPath(paths, key), path.join(paths.archiveDir, `${recordFileName(key)}.${now}`))
  } catch (err: unknown) {
    if (errorCode(err) !== 'ENOENT') throw err
  }
}

function journalLine(entry: JournalEntry): string {
  return `${JSON.stringify(entry).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}\n`
}

/** A journal written before the driver kept its files to the owner. */
function makePrivate(file: string): void {
  try {
    fs.chmodSync(file, FILE_MODE)
  } catch {
    // A file system without modes: the line is written all the same.
  }
}

/** The size of the journal, whether its last line was cut off (a crash during an append), and whether others may read it. */
function journalEnd(file: string): { size: number; cutOff: boolean; open: boolean } {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return { size: 0, cutOff: false, open: false }
    throw err
  }
  try {
    const { size, mode } = fs.fstatSync(fd)
    const last = Buffer.alloc(1)
    const cutOff = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
    return { size, cutOff, open: process.platform !== 'win32' && (mode & 0o077) !== 0 }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Appends one JSON line per entry with a single `appendFileSync` call. A file larger than `maxBytes`
 * is first renamed to `journal.jsonl.1`. When that rename fails the entries are still appended and
 * the failure is thrown afterwards.
 */
export function appendJournal(paths: DriverPaths, entries: readonly JournalEntry[], maxBytes: number = JOURNAL_MAX_BYTES): void {
  if (entries.length === 0) return
  fs.mkdirSync(paths.dir, { recursive: true, mode: DIR_MODE })
  const lines = entries.map(journalLine).join('')
  const end = journalEnd(paths.journalPath)
  if (end.open) makePrivate(paths.journalPath)
  const rotate = end.size > maxBytes
  let rotated = false
  try {
    if (rotate) {
      renameWithRetry(paths.journalPath, `${paths.journalPath}.1`)
      rotated = true
    }
  } finally {
    fs.appendFileSync(paths.journalPath, end.cutOff && !rotated ? `\n${lines}` : lines, { encoding: 'utf8', mode: FILE_MODE })
  }
}

/** The end of a file as whole lines: at most `maxBytes`, without a first line that starts before them. */
function readTailLines(file: string, maxBytes: number): string[] {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return []
    throw err
  }
  try {
    const { size } = fs.fstatSync(fd)
    // One byte more than asked for, to tell whether the window starts on a line boundary.
    const start = Math.max(0, size - maxBytes - 1)
    const buffer = Buffer.alloc(size - start)
    const read = fs.readSync(fd, buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8', 0, read).split('\n')
    return start > 0 ? lines.slice(1) : lines
  } finally {
    fs.closeSync(fd)
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Not JSON (a line cut off by a crash, a damaged file): the callers treat it as unreadable.
    return undefined
  }
}

function isJournalEntry(value: unknown): value is JournalEntry {
  if (!isObject(value) || !Number.isFinite(value.at)) return false
  return [value.key, value.event, value.result].every(field => typeof field === 'string')
}

/**
 * The last `count` entries of the current journal file, newest first. Lines that do not parse are
 * skipped. A missing file is empty; any other read failure is thrown.
 */
export function readJournalTail(paths: DriverPaths, count: number): JournalEntry[] {
  if (count <= 0) return []
  return readTailLines(paths.journalPath, JOURNAL_TAIL_BYTES)
    .map(parseJson)
    .filter(isJournalEntry)
    .slice(-count)
    .reverse()
}

export function writeHeartbeat(paths: DriverPaths, beat: DriverHeartbeat): void {
  writeJsonAtomic(paths.heartbeatPath, beat)
}

function isHeartbeat(value: unknown): value is DriverHeartbeat {
  if (!isObject(value)) return false
  const numbers = [value.at, value.durationMs, value.sessions, value.pid]
  const { errors, runtimeId, notNotified } = value
  if (notNotified !== undefined && !Number.isFinite(notNotified)) return false
  if (runtimeId !== undefined && typeof runtimeId !== 'string') return false
  return numbers.every(n => Number.isFinite(n)) && Array.isArray(errors) && errors.every(e => typeof e === 'string')
}

/** The last heartbeat; null when it is unknown (no file, or one that cannot be read or used). */
export function readHeartbeat(paths: DriverPaths): DriverHeartbeat | null {
  let text: string
  try {
    text = fs.readFileSync(paths.heartbeatPath, 'utf8')
  } catch {
    // Missing or unreadable: both mean nothing is known about the last pass.
    return null
  }
  const raw = parseJson(text)
  return isHeartbeat(raw) ? raw : null
}

/**
 * The briefing agent's schedule and storage: when a briefing run is due, the record of briefing
 * runs, and each owner briefing's thread (follow-ups, the tasks the agent proposes and the assignments the owner sent to the supervisor).
 *
 * `decideBriefingRun` is pure, like `decideWake`. Everything else here reads and writes files in
 * one folder (`briefingPaths().dir`) and never calls the Orca CLI: `src/briefing-runner.ts` does
 * that, outside the lock this module takes for each read-modify-write.
 *
 * Files, per briefing `<id>`: `<id>.md` (the briefing, written by the agent), `<id>.thread.json`
 * (follow-ups and assignments, written by Mentat) and `<id>.outbox/` (answers and assignment
 * files, written by the agent). `state.json` lists the briefing runs.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveBriefingPrompt } from './briefing-prompt'
import { MAX_ASSIGNMENTS_PER_BRIEFING, MAX_SUBJECT_CHARS, MAX_TASK_CHARS } from './default-briefing'

export { MAX_ASSIGNMENTS_PER_BRIEFING, MAX_TASK_CHARS }
import { writeFileAtomic } from './prompt-approval'
import type {
  BriefingAssignment,
  BriefingDetail,
  BriefingFollowUp,
  BriefingRun,
  BriefingRunSummary,
  BriefingTaskProposal,
  OwnerBriefingView
} from './protocol'
import type { SupervisorPaths } from './supervisor-state'

export const MAX_BRIEFING_EVERY_HOURS = 168
/** A briefing run with no briefing file after this long ends as timed out. */
export const BRIEFING_RUN_TIMEOUT_MS = 30 * 60_000
/** A follow-up with no answer file after this long ends as timed out. */
export const FOLLOW_UP_TIMEOUT_MS = 20 * 60_000
/** Briefings the tab lists and Mentat keeps checking for answers and assignments. */
export const BRIEFING_LIST_LIMIT = 10
/** Proposals shown for one briefing; more wait in the outbox until these are sent or dismissed. */
const MAX_PROPOSALS_LISTED = 10
export const MAX_FOLLOW_UP_CHARS = 8_000
const MAX_RUN_RECORDS = 50
const MAX_BRIEFING_BYTES = 200_000
const MAX_ANSWER_BYTES = 64_000
const MAX_ASSIGNMENT_BYTES = 64_000
/** An assignment file that does not parse may still be being written; after this long it is rejected. */
const ASSIGNMENT_SETTLE_MS = 60_000
const LOCK_STALE_MS = 10_000
const LOCK_RETRIES = 100
const LOCK_BACKOFF_MS = 20

const HOUR_MS = 3_600_000
const ID_RE = /^b-\d{8}T\d{6}Z(?:-\d{1,3})?$/
const ASSIGNMENT_FILE_RE = /^assign-(f\d{1,4})-(\d{1,3})\.json$/

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

// ---------- schedule ----------

export interface BriefingScheduleFacts {
  /** Hours between scheduled briefing runs; 0 is off. */
  everyHours: number
  /** When the last briefing run of any kind started; null when there never was one. */
  lastStartedAtMs: number | null
  nowMs: number
  /** A briefing run is in progress. */
  running: boolean
}

export interface BriefingScheduleDecision {
  due: boolean
  reason: 'off' | 'running' | 'never-run' | 'interval-elapsed' | 'not-yet'
  /** When the next scheduled briefing run is due; null when the frequency is off. */
  nextAtMs: number | null
}

/** The frequency as given when it is a whole number of hours from 1 to 168, otherwise 0 (off). */
export function briefingEveryHours(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_BRIEFING_EVERY_HOURS ? value : 0
}

/**
 * Whether the clock should start a briefing run now. The interval counts from the start of the
 * last run, so a run missed while the clock was off fires once: the run it starts becomes the
 * last start. A last start in the future (the clock was set back) counts as elapsed.
 */
export function decideBriefingRun(f: BriefingScheduleFacts): BriefingScheduleDecision {
  const every = briefingEveryHours(f.everyHours)
  if (every === 0) return { due: false, reason: 'off', nextAtMs: null }
  const elapsed = f.lastStartedAtMs !== null && f.lastStartedAtMs <= f.nowMs
  const nextAtMs = f.lastStartedAtMs !== null && elapsed ? f.lastStartedAtMs + every * HOUR_MS : f.nowMs
  if (f.running) return { due: false, reason: 'running', nextAtMs }
  if (f.lastStartedAtMs === null) return { due: true, reason: 'never-run', nextAtMs }
  if (nextAtMs <= f.nowMs) return { due: true, reason: 'interval-elapsed', nextAtMs }
  return { due: false, reason: 'not-yet', nextAtMs }
}

// ---------- paths and names ----------

export interface BriefingPaths {
  /** Folder of the owner briefings, their threads and the run state. */
  dir: string
  stateFile: string
  lockFile: string
  /** The owner's own briefing prompt; the built-in default is used while it does not exist. */
  promptFile: string
  /** View-only copy of the built-in default prompt. */
  builtinCopy: string
}

export function briefingPaths(paths: SupervisorPaths): BriefingPaths {
  const dir = path.join(paths.briefingsDir, 'owner')
  return {
    dir,
    stateFile: path.join(dir, 'state.json'),
    lockFile: path.join(dir, 'state.lock'),
    promptFile: path.join(paths.promptDir, 'briefing-prompt.md'),
    builtinCopy: path.join(paths.stateDir, 'briefing-prompt-default.READ-ONLY-COPY.md')
  }
}

export function isBriefingId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id)
}

/** `b-<UTC start time>`, with `-2`, `-3`… when that name is taken. */
export function newBriefingId(nowMs: number, taken: ReadonlySet<string>): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = `b-${stamp}`
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`
    if (!taken.has(id)) return id
  }
}

/** The files of one briefing. The id is checked first, so no path can leave the briefings folder. */
export function briefingFiles(bp: BriefingPaths, id: string): { text: string; thread: string; outbox: string } {
  if (!isBriefingId(id)) throw new Error('Invalid briefing id')
  return {
    text: path.join(bp.dir, `${id}.md`),
    thread: path.join(bp.dir, `${id}.thread.json`),
    outbox: path.join(bp.dir, `${id}.outbox`)
  }
}

export function answerFile(bp: BriefingPaths, id: string, followUpId: string): string {
  return path.join(briefingFiles(bp, id).outbox, `answer-${followUpId}.md`)
}

// ---------- lock and bounded reads ----------

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

let lockCounter = 0

const readLockToken = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * Remove a lock judged stale, without ever removing a live one: the file is renamed aside first
 * (only one waiter's rename succeeds), and deleted only if it still holds the token that was
 * judged. If another worker's lock was taken instead, it is put back.
 */
function removeStaleLock(bp: BriefingPaths, judgedToken: string | null, mine: string): void {
  const aside = `${bp.lockFile}.stale.${mine}`
  try {
    fs.renameSync(bp.lockFile, aside)
  } catch {
    return // another waiter moved it first, or the holder released it
  }
  if (readLockToken(aside) !== judgedToken) {
    try {
      fs.linkSync(aside, bp.lockFile)
    } catch (err: any) {
      // EEXIST: a newer lock is already in place. Otherwise the file system has no hard links: copy it back, never over a newer lock.
      if (err?.code !== 'EEXIST') {
        try {
          fs.copyFileSync(aside, bp.lockFile, fs.constants.COPYFILE_EXCL)
        } catch {
          // a newer lock is already in place
        }
      }
    }
  }
  fs.rmSync(aside, { force: true })
}

/**
 * Run `fn` holding the briefing lock: a file created exclusively, so it also holds between two
 * Mentat workers. The file holds its holder's token; a release removes the file only while the
 * token is still its own. `fn` is synchronous, which keeps every slow call (the Orca CLI) outside
 * the lock.
 */
export function withBriefingLock<T>(bp: BriefingPaths, fn: () => T): T {
  fs.mkdirSync(bp.dir, { recursive: true })
  lockCounter += 1
  const token = `${process.pid}.${lockCounter}.${Math.random().toString(36).slice(2, 10)}`
  for (let attempt = 1; ; attempt++) {
    try {
      fs.writeFileSync(bp.lockFile, token, { encoding: 'utf8', flag: 'wx' })
      break
    } catch (err: any) {
      if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err
      // A holder that stopped without releasing: the lock is only ever held for a few file writes.
      const judged = readLockToken(bp.lockFile)
      const ageMs = Date.now() - (fs.statSync(bp.lockFile, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (ageMs > LOCK_STALE_MS) removeStaleLock(bp, judged, token)
      else if (attempt >= LOCK_RETRIES) throw new Error('Timed out waiting for the briefing lock')
      else sleepSync(LOCK_BACKOFF_MS)
    }
  }
  try {
    return fn()
  } finally {
    if (readLockToken(bp.lockFile) === token) fs.rmSync(bp.lockFile, { force: true })
  }
}

/** A regular file's text up to `maxBytes`; null when it is missing, not a regular file or empty. */
function readTextBounded(file: string, maxBytes: number): { text: string; truncated: boolean } | null {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat || !stat.isFile() || stat.size === 0) return null
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(stat.size, maxBytes))
    const read = fs.readSync(fd, buf, 0, buf.length, 0)
    return { text: buf.subarray(0, read).toString('utf8'), truncated: stat.size > maxBytes }
  } finally {
    fs.closeSync(fd)
  }
}

const hasText = (bp: BriefingPaths, id: string): boolean => {
  const stat = fs.lstatSync(briefingFiles(bp, id).text, { throwIfNoEntry: false })
  return Boolean(stat && stat.isFile() && stat.size > 0)
}

// ---------- briefing runs ----------

export interface BriefingState {
  /** Newest first. */
  runs: BriefingRun[]
}

const RUN_STATUSES = ['running', 'completed', 'failed', 'timed-out']

function parseRun(raw: any): BriefingRun | null {
  if (!raw || !isBriefingId(raw.id) || !RUN_STATUSES.includes(raw.status) || !Number.isFinite(raw.startedAtMs)) return null
  return {
    id: raw.id,
    status: raw.status,
    trigger: raw.trigger === 'scheduled' ? 'scheduled' : 'manual',
    startedAtMs: raw.startedAtMs,
    ...(Number.isFinite(raw.finishedAtMs) ? { finishedAtMs: raw.finishedAtMs } : {}),
    ...(typeof raw.terminalHandle === 'string' && raw.terminalHandle ? { terminalHandle: raw.terminalHandle } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    ...(raw.launchUnknown === true ? { launchUnknown: true } : {})
  }
}

/** The briefing runs. A missing file is no runs; a corrupt one is reported and read as no runs. */
export function readBriefingState(bp: BriefingPaths): { state: BriefingState; error?: string } {
  let text: string
  try {
    text = fs.readFileSync(bp.stateFile, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { state: { runs: [] } }
    return { state: { runs: [] }, error: `Unreadable ${path.basename(bp.stateFile)}: ${errorMessage(err)}` }
  }
  try {
    const raw = JSON.parse(text)
    if (raw && Array.isArray(raw.runs)) {
      return { state: { runs: raw.runs.map(parseRun).filter((r: BriefingRun | null): r is BriefingRun => r !== null) } }
    }
  } catch {
    // reported below
  }
  return { state: { runs: [] }, error: `Corrupt ${path.basename(bp.stateFile)}; the list of briefing runs starts over (the briefing files are kept)` }
}

function writeState(bp: BriefingPaths, state: BriefingState): void {
  writeFileAtomic(bp.stateFile, `${JSON.stringify({ runs: state.runs.slice(0, MAX_RUN_RECORDS) }, null, 2)}\n`)
}

/** A run as it stands at `nowMs`: completed once its briefing is there, timed out when it never came. */
function runAt(bp: BriefingPaths, run: BriefingRun, nowMs: number): BriefingRun {
  if (run.status !== 'running' && run.status !== 'timed-out') return run
  if (hasText(bp, run.id)) {
    const { error: _error, ...rest } = run
    return { ...rest, status: 'completed', finishedAtMs: nowMs }
  }
  // A start in the future means the clock was set back: the age is unknown, so the run is not left running for ever.
  const ageMs = nowMs - run.startedAtMs
  if (run.status === 'running' && (ageMs < 0 || ageMs >= BRIEFING_RUN_TIMEOUT_MS)) {
    const minutes = Math.round(BRIEFING_RUN_TIMEOUT_MS / 60_000)
    return { ...run, status: 'timed-out', finishedAtMs: nowMs, error: `No briefing was written within ${minutes} minutes` }
  }
  return run
}

function reconciled(bp: BriefingPaths, state: BriefingState, nowMs: number): { state: BriefingState; changed: boolean } {
  const runs = state.runs.map((run) => runAt(bp, run, nowMs))
  return { state: { runs }, changed: runs.some((run, i) => run !== state.runs[i]) }
}

/** Bring the run records up to date with the files; true when one changed. */
export function reconcileBriefingRuns(bp: BriefingPaths, nowMs: number): boolean {
  // Nothing was ever started: do not create the folder just to look.
  if (!fs.existsSync(bp.stateFile)) return false
  return withBriefingLock(bp, () => {
    const next = reconciled(bp, readBriefingState(bp).state, nowMs)
    if (next.changed) writeState(bp, next.state)
    return next.changed
  })
}

/** Record a new briefing run as running, unless one is in progress. */
export function beginBriefingRun(
  bp: BriefingPaths,
  nowMs: number,
  trigger: BriefingRun['trigger']
): { ok: true; run: BriefingRun } | { ok: false; running: BriefingRun } {
  return withBriefingLock(bp, () => {
    const { state, changed } = reconciled(bp, readBriefingState(bp).state, nowMs)
    const running = state.runs.find((r) => r.status === 'running')
    if (running) {
      if (changed) writeState(bp, state)
      return { ok: false as const, running }
    }
    const taken = new Set(state.runs.map((r) => r.id))
    let id = newBriefingId(nowMs, taken)
    // A briefing file left by a run the state no longer lists keeps its name: a new run must not start as completed.
    while (fs.existsSync(briefingFiles(bp, id).text)) {
      taken.add(id)
      id = newBriefingId(nowMs, taken)
    }
    const run: BriefingRun = { id, status: 'running', trigger, startedAtMs: nowMs }
    writeState(bp, { runs: [run, ...state.runs] })
    return { ok: true as const, run }
  })
}

/** Change one run's record (the launched terminal, or a failed launch). */
export function patchBriefingRun(bp: BriefingPaths, id: string, patch: Partial<Omit<BriefingRun, 'id'>>): void {
  withBriefingLock(bp, () => {
    const { state } = readBriefingState(bp)
    writeState(bp, { runs: state.runs.map((r) => (r.id === id ? { ...r, ...patch } : r)) })
  })
}

// ---------- thread: follow-ups and assignments ----------

export interface BriefingThread {
  followUps: BriefingFollowUp[]
  assignments: BriefingAssignment[]
}

const emptyThread = (): BriefingThread => ({ followUps: [], assignments: [] })

function readThreadDetailed(bp: BriefingPaths, id: string): { thread: BriefingThread; error?: string } {
  const file = briefingFiles(bp, id).thread
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { thread: emptyThread() }
    return { thread: emptyThread(), error: `Unreadable ${path.basename(file)}: ${errorMessage(err)}` }
  }
  try {
    const raw = JSON.parse(text)
    if (raw && Array.isArray(raw.followUps) && Array.isArray(raw.assignments)) {
      return {
        thread: {
          followUps: raw.followUps.filter((f: any) => f && typeof f.id === 'string' && typeof f.text === 'string'),
          assignments: raw.assignments.filter((a: any) => a && typeof a.id === 'string' && typeof a.task === 'string')
        }
      }
    }
  } catch {
    // reported below
  }
  return { thread: emptyThread(), error: `Corrupt ${path.basename(file)}: the follow-ups and assignments of this briefing cannot be shown` }
}

export function readBriefingThread(bp: BriefingPaths, id: string): BriefingThread {
  return readThreadDetailed(bp, id).thread
}

/** Read, change and write one thread under the lock. A corrupt thread is never overwritten. */
function mutateThread<T>(bp: BriefingPaths, id: string, fn: (thread: BriefingThread) => { thread: BriefingThread; result: T }): T {
  return withBriefingLock(bp, () => {
    const read = readThreadDetailed(bp, id)
    if (read.error) throw new Error(read.error)
    const { thread, result } = fn(read.thread)
    if (thread !== read.thread) writeFileAtomic(briefingFiles(bp, id).thread, `${JSON.stringify(thread, null, 2)}\n`)
    return result
  })
}

/** Record the owner's follow-up as pending. Refused when empty, or while an earlier one is unanswered. */
export function addFollowUp(bp: BriefingPaths, id: string, rawText: string, nowMs: number): BriefingFollowUp {
  const text = String(rawText ?? '').trim()
  if (!text) throw new Error('Type a follow-up question or instruction first.')
  if (text.length > MAX_FOLLOW_UP_CHARS) throw new Error(`A follow-up can be at most ${MAX_FOLLOW_UP_CHARS} characters.`)
  if (!isBriefingId(id)) throw new Error('Invalid briefing id')
  if (!readBriefingState(bp).state.runs.some((r) => r.id === id)) throw new Error(`Unknown briefing: ${id}`)
  if (!hasText(bp, id)) throw new Error('This briefing has no text to follow up on.')
  return mutateThread(bp, id, (thread) => {
    if (thread.followUps.some((f) => f.status === 'pending')) {
      throw new Error('A follow-up on this briefing is still waiting for its answer.')
    }
    const followUp: BriefingFollowUp = { id: `f${thread.followUps.length + 1}`, text, askedAtMs: nowMs, status: 'pending' }
    return { thread: { ...thread, followUps: [...thread.followUps, followUp] }, result: followUp }
  })
}

export function patchFollowUp(bp: BriefingPaths, id: string, followUpId: string, patch: Partial<Omit<BriefingFollowUp, 'id'>>): void {
  mutateThread(bp, id, (thread) => ({
    thread: { ...thread, followUps: thread.followUps.map((f) => (f.id === followUpId ? { ...f, ...patch } : f)) },
    result: undefined
  }))
}


function followUpAt(bp: BriefingPaths, id: string, f: BriefingFollowUp, nowMs: number): BriefingFollowUp {
  if (f.status !== 'pending' && f.status !== 'timed-out') return f
  const answer = readTextBounded(answerFile(bp, id, f.id), MAX_ANSWER_BYTES)
  if (answer) {
    const { error: _error, ...rest } = f
    return { ...rest, status: 'answered', answer: answer.text.trim() + (answer.truncated ? '\n\n[cut: the whole answer is in the file]' : ''), answeredAtMs: nowMs }
  }
  const ageMs = nowMs - f.askedAtMs
  if (f.status === 'pending' && (ageMs < 0 || ageMs >= FOLLOW_UP_TIMEOUT_MS)) {
    return { ...f, status: 'timed-out', error: `No answer was written within ${Math.round(FOLLOW_UP_TIMEOUT_MS / 60_000)} minutes` }
  }
  return f
}

/**
 * Bring one thread up to date: answers that arrived, follow-ups that timed out, and assignments
 * left in `sending` by a worker that stopped (`inFlight` holds `<briefing id>/<assignment id>` of
 * the sends this worker is making now). True when something changed.
 */
export function reconcileBriefingThread(bp: BriefingPaths, id: string, nowMs: number, inFlight: ReadonlySet<string>): boolean {
  if (!fs.existsSync(briefingFiles(bp, id).thread)) return false
  return mutateThread(bp, id, (thread) => {
    const followUps = thread.followUps.map((f) => followUpAt(bp, id, f, nowMs))
    const assignments = thread.assignments.map((a) =>
      a.status === 'sending' && !inFlight.has(`${id}/${a.id}`)
        ? { ...a, status: 'failed' as const, error: 'Mentat stopped before the send was confirmed: not confirmed as sent. Check the supervisor before asking again.' }
        : a
    )
    const changed = followUps.some((f, i) => f !== thread.followUps[i]) || assignments.some((a, i) => a !== thread.assignments[i])
    return { thread: changed ? { ...thread, followUps, assignments } : thread, result: changed }
  })
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The hash that binds the owner's Send to the subject and task they were shown. */
export function taskProposalHash(subject: string, task: string): string {
  return sha256Hex(JSON.stringify([subject, task]))
}

function parseAssignment(text: string): { subject: string; task: string } | null {
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const subject = typeof raw.subject === 'string' ? raw.subject.trim() : ''
  const task = typeof raw.task === 'string' ? raw.task.trim() : ''
  if (!subject || !task || subject.length > MAX_SUBJECT_CHARS || task.length > MAX_TASK_CHARS) return null
  return { subject, task }
}

// Characters the owner cannot see or that change how the text reads: format characters (zero-width,
// bidi controls, tag characters; the zero-width joiner too, which no plain task needs), unassigned
// and private-use code points, lone surrogates, line and paragraph separators, and control
// characters. A task keeps its line feeds, carriage returns and tabs; a subject is one line.
const HIDDEN_IN_TASK = /[\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}]|[^\P{Cc}\n\r\t]/gu
const HIDDEN_IN_SUBJECT = /[\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Cc}]/gu
const HIDDEN_PROBLEM = 'contains invisible characters (shown here as \\u{...}), so what you would approve is not what you can see'

/** The text with every hidden character replaced by a visible `\u{HEX}` escape; null when it has none. */
function hiddenShown(text: string, hidden: RegExp): string | null {
  const shown = text.replace(hidden, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`)
  return shown === text ? null : shown
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0

/**
 * An assignment file's bytes, read from one descriptor: opened without following a link and
 * without blocking on a pipe, checked on the descriptor itself (so the file cannot be swapped
 * between the check and the read), and never more than the cap plus one byte.
 */
function readAssignmentBytes(file: string): { text: string; mtimeMs: number } | { problem: string } | null {
  // Where the platform cannot refuse a link at open, refuse it before.
  const before = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!before) return null
  if (!before.isFile()) return { problem: 'not a regular file' }
  let fd: number
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  } catch (err: any) {
    return err?.code === 'ENOENT' ? null : { problem: 'not a regular file' }
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) return { problem: 'not a regular file' }
    const buf = Buffer.alloc(MAX_ASSIGNMENT_BYTES + 1)
    let read = 0
    for (let n = -1; n !== 0 && read < buf.length; read += n) n = fs.readSync(fd, buf, read, buf.length - read, read)
    if (read > MAX_ASSIGNMENT_BYTES) return { problem: `larger than ${MAX_ASSIGNMENT_BYTES} bytes, so its full text cannot be shown` }
    return { text: buf.subarray(0, read).toString('utf8'), mtimeMs: stat.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

const INVALID_ASSIGNMENT = `not a JSON object with a subject (at most ${MAX_SUBJECT_CHARS} characters) and a task (at most ${MAX_TASK_CHARS} characters), so its full text cannot be shown`

/**
 * One assignment file as a proposal: its text and hash when it can be shown in full, else why it
 * cannot be sent. Null for a missing file, and for one that does not parse yet and may still be
 * being written.
 */
function readProposal(file: string, name: string, nowMs: number): BriefingTaskProposal | null {
  const followUpId = ASSIGNMENT_FILE_RE.exec(name)?.[1] ?? ''
  const invalid = (problem: string): BriefingTaskProposal => ({ file: name, followUpId, subject: '', task: '', sha256: '', problem })
  const bytes = readAssignmentBytes(file)
  if (!bytes) return null
  if ('problem' in bytes) return invalid(bytes.problem)
  const parsed = parseAssignment(bytes.text)
  if (!parsed) return nowMs - bytes.mtimeMs < ASSIGNMENT_SETTLE_MS && nowMs >= bytes.mtimeMs ? null : invalid(INVALID_ASSIGNMENT)
  const subjectShown = hiddenShown(parsed.subject, HIDDEN_IN_SUBJECT)
  const taskShown = hiddenShown(parsed.task, HIDDEN_IN_TASK)
  if (subjectShown !== null || taskShown !== null) {
    // No hash: the text with its hidden characters made visible is shown, and cannot be sent.
    return { ...invalid(HIDDEN_PROBLEM), subject: subjectShown ?? parsed.subject, task: taskShown ?? parsed.task }
  }
  return { file: name, followUpId, ...parsed, sha256: taskProposalHash(parsed.subject, parsed.task) }
}

const overCap = (sent: number): string =>
  `at most ${MAX_ASSIGNMENTS_PER_BRIEFING} tasks can be sent to the supervisor for one briefing (${sent} sent)`

/**
 * The assignment files the briefing agent left in a briefing's outbox, as proposals for the owner.
 * Listing them sends nothing and changes nothing: a task goes to the supervisor only through
 * `claimTaskProposal`, which the owner's Send starts. The follow-up id in the file name is shown
 * for context only; nothing the agent can write (this file, the thread file) authorises a send.
 */
export function listTaskProposals(bp: BriefingPaths, id: string, nowMs: number): BriefingTaskProposal[] {
  const { outbox } = briefingFiles(bp, id)
  let names: string[]
  try {
    names = fs.readdirSync(outbox).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
  const sent = readBriefingThread(bp, id).assignments.length
  const proposals: BriefingTaskProposal[] = []
  for (const name of names) {
    if (!ASSIGNMENT_FILE_RE.test(name)) continue
    const proposal = readProposal(path.join(outbox, name), name, nowMs)
    if (!proposal) continue
    // The cap counts tasks already sent, so the agent cannot queue an endless list to click through.
    proposals.push(!proposal.problem && sent >= MAX_ASSIGNMENTS_PER_BRIEFING ? { ...proposal, sha256: '', problem: overCap(sent) } : proposal)
    if (proposals.length >= MAX_PROPOSALS_LISTED) break
  }
  return proposals
}

/** Move a file out of the outbox's assignment names, so it is never looked at again. */
function setAside(bp: BriefingPaths, id: string, name: string, suffix: 'taken' | 'dismissed'): void {
  const file = path.join(briefingFiles(bp, id).outbox, name)
  fs.renameSync(file, `${file}.${suffix}`)
}

const GONE = 'That proposed task is no longer there: it was sent, dismissed or removed.'

function assertAssignmentName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !ASSIGNMENT_FILE_RE.test(name)) throw new Error('Invalid assignment file name')
}

/** The owner's Dismiss: the proposal is set aside and never offered again. */
export function dismissTaskProposal(bp: BriefingPaths, id: string, name: string): void {
  const { outbox } = briefingFiles(bp, id)
  assertAssignmentName(name)
  withBriefingLock(bp, () => {
    if (!fs.lstatSync(path.join(outbox, name), { throwIfNoEntry: false })) throw new Error(GONE)
    setAside(bp, id, name, 'dismissed')
  })
}

/**
 * The owner's Send, first half: read the file again, check it is still the text the owner was
 * shown (`sha256` from `listTaskProposals`; `sentBefore` is how many tasks the caller knows were
 * sent for this briefing), record the task as `sending` and take the file out of
 * the outbox, all under the lock and before any mail goes out. Whatever happens after this, the
 * same file is never mailed twice.
 */
export function claimTaskProposal(bp: BriefingPaths, id: string, name: string, sha256: string, nowMs: number, sentBefore = 0): BriefingAssignment {
  const { outbox } = briefingFiles(bp, id)
  assertAssignmentName(name)
  return mutateThread(bp, id, (thread) => {
    const proposal = readProposal(path.join(outbox, name), name, Number.POSITIVE_INFINITY)
    if (!proposal) throw new Error(GONE)
    // `sentBefore` is the caller's own count, kept where the agent cannot write: the thread file may have been emptied.
    const sent = Math.max(thread.assignments.length, sentBefore)
    const problem = proposal.problem ?? (sent >= MAX_ASSIGNMENTS_PER_BRIEFING ? overCap(sent) : '')
    if (problem) throw new Error(`This task cannot be sent: ${problem}.`)
    if (proposal.sha256 !== sha256) throw new Error('The proposed task changed since it was shown. Read it again before sending it.')
    const base = name.replace(/\.json$/, '')
    let assignmentId = base
    for (let n = 2; thread.assignments.some((a) => a.id === assignmentId); n++) assignmentId = `${base}.${n}`
    const assignment: BriefingAssignment = {
      id: assignmentId,
      followUpId: proposal.followUpId,
      subject: proposal.subject,
      task: proposal.task,
      status: 'sending',
      atMs: nowMs
    }
    setAside(bp, id, name, 'taken')
    return { thread: { ...thread, assignments: [...thread.assignments, assignment] }, result: assignment }
  })
}

export function settleAssignment(bp: BriefingPaths, id: string, assignmentId: string, patch: Partial<Omit<BriefingAssignment, 'id'>>): void {
  mutateThread(bp, id, (thread) => ({
    thread: { ...thread, assignments: thread.assignments.map((a) => (a.id === assignmentId ? { ...a, ...patch } : a)) },
    result: undefined
  }))
}

// ---------- what the Briefings tab shows ----------

const summary = (bp: BriefingPaths, run: BriefingRun): BriefingRunSummary => ({ ...run, hasText: hasText(bp, run.id) })

/** One owner briefing: its run, text, thread and assignments. */
export function briefingDetail(bp: BriefingPaths, id: string, nowMs = Date.now()): BriefingDetail {
  const files = briefingFiles(bp, id)
  const run = readBriefingState(bp).state.runs.find((r) => r.id === id)
  if (!run) throw new Error(`Unknown briefing: ${id}`)
  const text = readTextBounded(files.text, MAX_BRIEFING_BYTES)
  const { thread, error } = readThreadDetailed(bp, id)
  return {
    run: summary(bp, run),
    text: text?.text ?? '',
    truncated: text?.truncated ?? false,
    followUps: thread.followUps,
    assignments: thread.assignments,
    proposals: listTaskProposals(bp, id, nowMs),
    ...(error ? { error } : {})
  }
}

export function ownerBriefingView(bp: BriefingPaths, opts: { everyHours: number; nowMs: number; clockRunning: boolean }): OwnerBriefingView {
  const { state, error } = readBriefingState(bp)
  const runs = state.runs.slice(0, BRIEFING_LIST_LIMIT).map((run) => summary(bp, run))
  const shownRun = runs.find((r) => r.hasText) ?? runs[0]
  const running = state.runs.some((r) => r.status === 'running')
  const prompt = resolveBriefingPrompt(bp)
  return {
    everyHours: briefingEveryHours(opts.everyHours),
    nextRunAtMs: decideBriefingRun({
      everyHours: opts.everyHours,
      lastStartedAtMs: state.runs[0]?.startedAtMs ?? null,
      nowMs: opts.nowMs,
      running
    }).nextAtMs,
    clockRunning: opts.clockRunning,
    running,
    runs,
    shown: shownRun ? briefingDetail(bp, shownRun.id, opts.nowMs) : null,
    prompt: { custom: prompt.custom, problems: prompt.problems },
    ...(error ? { error } : {})
  }
}

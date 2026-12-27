/**
 * The briefing agent's schedule and storage: when a briefing run is due, the record of briefing
 * runs, and each owner briefing's thread (follow-ups and the assignments handed to the supervisor).
 *
 * `decideBriefingRun` is pure, like `decideWake`. Everything else here reads and writes files in
 * one folder (`briefingPaths().dir`) and never calls the Orca CLI: `src/briefing-runner.ts` does
 * that, outside the lock this module takes for each read-modify-write.
 *
 * Files, per briefing `<id>`: `<id>.md` (the briefing, written by the agent), `<id>.thread.json`
 * (follow-ups and assignments, written by Mentat) and `<id>.outbox/` (answers and assignment
 * files, written by the agent). `state.json` lists the briefing runs.
 */
import fs from 'node:fs'
import path from 'node:path'
import { resolveBriefingPrompt } from './briefing-prompt'
import { writeFileAtomic } from './prompt-approval'
import type {
  BriefingAssignment,
  BriefingDetail,
  BriefingFollowUp,
  BriefingRun,
  BriefingRunSummary,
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
export const MAX_ASSIGNMENTS_PER_FOLLOW_UP = 5
export const MAX_FOLLOW_UP_CHARS = 8_000
const MAX_RUN_RECORDS = 50
const MAX_BRIEFING_BYTES = 200_000
const MAX_ANSWER_BYTES = 64_000
const MAX_ASSIGNMENT_BYTES = 64_000
const MAX_SUBJECT_CHARS = 140
const MAX_TASK_CHARS = 20_000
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

/**
 * Run `fn` holding the briefing lock: a file created exclusively, so it also holds between two
 * Mentat workers. `fn` is synchronous, which keeps every slow call (the Orca CLI) outside the lock.
 */
function withBriefingLock<T>(bp: BriefingPaths, fn: () => T): T {
  fs.mkdirSync(bp.dir, { recursive: true })
  let fd: number | null = null
  for (let attempt = 1; fd === null; attempt++) {
    try {
      fd = fs.openSync(bp.lockFile, 'wx')
    } catch (err: any) {
      if (err?.code !== 'EEXIST' && err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err
      // A holder that stopped without releasing: the lock is only ever held for a few file writes.
      const ageMs = Date.now() - (fs.statSync(bp.lockFile, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (ageMs > LOCK_STALE_MS) fs.rmSync(bp.lockFile, { force: true })
      else if (attempt >= LOCK_RETRIES) throw new Error('Timed out waiting for the briefing lock')
      else sleepSync(LOCK_BACKOFF_MS)
    }
  }
  try {
    return fn()
  } finally {
    fs.closeSync(fd)
    fs.rmSync(bp.lockFile, { force: true })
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
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {})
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
  if (run.status === 'running' && nowMs - run.startedAtMs >= BRIEFING_RUN_TIMEOUT_MS) {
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
  /** Terminal of the session a follow-up started, when the run's own session was gone. */
  sessionHandle?: string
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
          assignments: raw.assignments.filter((a: any) => a && typeof a.id === 'string' && typeof a.task === 'string'),
          ...(typeof raw.sessionHandle === 'string' && raw.sessionHandle ? { sessionHandle: raw.sessionHandle } : {})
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

export function setThreadSession(bp: BriefingPaths, id: string, sessionHandle: string): void {
  mutateThread(bp, id, (thread) => ({ thread: { ...thread, sessionHandle }, result: undefined }))
}

function followUpAt(bp: BriefingPaths, id: string, f: BriefingFollowUp, nowMs: number): BriefingFollowUp {
  if (f.status !== 'pending' && f.status !== 'timed-out') return f
  const answer = readTextBounded(answerFile(bp, id, f.id), MAX_ANSWER_BYTES)
  if (answer) {
    const { error: _error, ...rest } = f
    return { ...rest, status: 'answered', answer: answer.text.trim() + (answer.truncated ? '\n\n[cut: the whole answer is in the file]' : ''), answeredAtMs: nowMs }
  }
  if (f.status === 'pending' && nowMs - f.askedAtMs >= FOLLOW_UP_TIMEOUT_MS) {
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

export interface AssignmentFile {
  /** File name in the outbox. */
  name: string
  followUpId: string
  subject: string
  task: string
}

export interface AssignmentListing {
  /** Valid assignment files of follow-ups the owner sent, ready to mail. */
  ready: AssignmentFile[]
  /** Files that will never be mailed, each with the reason. */
  rejected: Array<{ name: string; reason: string }>
  /** Files that do not parse yet and may still be being written. */
  waiting: number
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

/**
 * The assignment files the briefing agent left in a briefing's outbox. One is only taken for a
 * follow-up the owner sent (`assign-<follow-up id>-<n>.json`), at most
 * `MAX_ASSIGNMENTS_PER_FOLLOW_UP` per follow-up, so every task handed over traces to the owner.
 */
export function listAssignmentFiles(bp: BriefingPaths, id: string, nowMs: number): AssignmentListing {
  const { outbox } = briefingFiles(bp, id)
  const listing: AssignmentListing = { ready: [], rejected: [], waiting: 0 }
  let names: string[]
  try {
    names = fs.readdirSync(outbox).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch (err: any) {
    if (err?.code === 'ENOENT') return listing
    throw err
  }
  const thread = readBriefingThread(bp, id)
  const perFollowUp = new Map<string, number>()
  for (const a of thread.assignments) perFollowUp.set(a.followUpId, (perFollowUp.get(a.followUpId) ?? 0) + 1)
  for (const name of names) {
    const match = ASSIGNMENT_FILE_RE.exec(name)
    if (!match) continue
    const followUpId = match[1]
    const file = path.join(outbox, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    const reject = (reason: string) => listing.rejected.push({ name, reason })
    if (!stat.isFile()) reject('not a regular file')
    else if (!thread.followUps.some((f) => f.id === followUpId)) reject(`the owner sent no follow-up ${followUpId}`)
    else if (stat.size > MAX_ASSIGNMENT_BYTES) reject('too large')
    else {
      const parsed = parseAssignment(fs.readFileSync(file, 'utf8'))
      if (!parsed) {
        if (nowMs - stat.mtimeMs < ASSIGNMENT_SETTLE_MS) listing.waiting += 1
        else reject('not a JSON object with a subject (at most 140 characters) and a task')
      } else if ((perFollowUp.get(followUpId) ?? 0) >= MAX_ASSIGNMENTS_PER_FOLLOW_UP) {
        reject(`more than ${MAX_ASSIGNMENTS_PER_FOLLOW_UP} assignments for follow-up ${followUpId}`)
      } else {
        perFollowUp.set(followUpId, (perFollowUp.get(followUpId) ?? 0) + 1)
        listing.ready.push({ name, followUpId, ...parsed })
      }
    }
  }
  return listing
}

/** Move a file out of the outbox's assignment names, so it is never looked at again. */
function setAside(bp: BriefingPaths, id: string, name: string, suffix: 'taken' | 'rejected'): void {
  const file = path.join(briefingFiles(bp, id).outbox, name)
  fs.renameSync(file, `${file}.${suffix}`)
}

export function rejectAssignmentFile(bp: BriefingPaths, id: string, name: string): void {
  if (!ASSIGNMENT_FILE_RE.test(name)) throw new Error('Invalid assignment file name')
  setAside(bp, id, name, 'rejected')
}

/**
 * Record an assignment as `sending` and take its file out of the outbox, before the mail goes
 * out: whatever happens after this, the same file is never mailed twice.
 */
export function claimAssignment(bp: BriefingPaths, id: string, file: AssignmentFile, nowMs: number): BriefingAssignment {
  if (!ASSIGNMENT_FILE_RE.test(file.name)) throw new Error('Invalid assignment file name')
  return mutateThread(bp, id, (thread) => {
    const base = file.name.replace(/\.json$/, '')
    let assignmentId = base
    for (let n = 2; thread.assignments.some((a) => a.id === assignmentId); n++) assignmentId = `${base}.${n}`
    const assignment: BriefingAssignment = {
      id: assignmentId,
      followUpId: file.followUpId,
      subject: file.subject,
      task: file.task,
      status: 'sending',
      atMs: nowMs
    }
    setAside(bp, id, file.name, 'taken')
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
  const listing = listAssignmentFiles(bp, id, nowMs)
  return {
    run: summary(bp, run),
    text: text?.text ?? '',
    truncated: text?.truncated ?? false,
    followUps: thread.followUps,
    assignments: thread.assignments,
    waitingAssignments: listing.ready.length + listing.waiting,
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

/**
 * A Mentat wake: the built-in clock firing, or the owner pressing Wake now.
 *
 * `decideWake` is the whole rule set for what a wake sends the supervisor:
 * a `/compact`, a self-review, the next check, or nothing. It is pure (no
 * I/O, no clock), so the same facts always give the same decision and every
 * rule is a table test. The caller gathers the facts, carries out the
 * decision and saves the wake state that `afterWake` returns.
 *
 * Order on an idle supervisor: a `/compact` owed by the last self-review
 * (once the review has had `COMPACT_GRACE_MS` to start), then a self-review
 * once enough wakes have passed and a check has completed since the last
 * one, then the next check. The completed-check condition keeps checks
 * going at any interval: a self-review and its `/compact` are always
 * followed by a check.
 */
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_SELF_REVIEW_EVERY_WAKES = 50
export const MAX_SELF_REVIEW_EVERY_WAKES = 10_000
export const WAKE_STATE_FILE = 'wake-state.json'
/** How long after a self-review goes out its `/compact` waits, so it cannot reach the terminal first. */
export const COMPACT_GRACE_MS = 30_000

/** `auto` is a wake; the others are forced from the panel and skip the counters. */
export type WakeMode = 'auto' | 'check' | 'self-review' | 'compact'

/** The supervisor terminal as a wake sees it. */
export type SupervisorPresence = 'idle' | 'busy' | 'offline'

export interface WakeState {
  /** Wakes counted so far. */
  wakes: number
  /** The wake that sent the last self-review (0: none yet). */
  lastReviewWake: number
  /** The completed check count when the last self-review was sent. */
  lastReviewCheck: number
  /** True from a self-review until the `/compact` that follows it. */
  compactPending: boolean
  /** When the last self-review was sent, in ms since the epoch (0: none yet). */
  lastReviewAtMs: number
}

export const INITIAL_WAKE_STATE: WakeState = Object.freeze({ wakes: 0, lastReviewWake: 0, lastReviewCheck: 0, compactPending: false, lastReviewAtMs: 0 })

export interface WakeFacts {
  mode: WakeMode
  supervisor: SupervisorPresence
  /** Orca's agent state for a busy supervisor, used in the message. */
  supervisorState?: string
  completed: number
  requested: number
  /** Wake state with this wake already counted (`countWake`) when `mode` is `auto`. */
  state: WakeState
  selfReviewEveryWakes: number
  /** The wake's time, in ms since the epoch. */
  nowMs: number
}

export type WakeDecision =
  | { action: 'self-review' }
  | { action: 'compact' }
  | { action: 'check'; cycle: number; launch: boolean }
  | { action: 'skipped'; message: string }

/** The interval as given when it is a whole number from 1 up, otherwise the default. */
export function selfReviewInterval(every: number): number {
  return Number.isInteger(every) && every >= 1 ? Math.min(every, MAX_SELF_REVIEW_EVERY_WAKES) : DEFAULT_SELF_REVIEW_EVERY_WAKES
}

export function wakesUntilSelfReview(state: WakeState, every: number): number {
  return Math.max(0, selfReviewInterval(every) - (state.wakes - state.lastReviewWake))
}

const busy = (f: WakeFacts): WakeDecision => ({
  action: 'skipped',
  message: `Supervisor is currently ${f.supervisorState || 'busy'}. Nothing sent.`
})
const checkOpen = (f: WakeFacts): WakeDecision => ({
  action: 'skipped',
  message: `Check ${f.requested} is already requested (completed=${f.completed}).`
})
const nextCheck = (f: WakeFacts, launch: boolean): WakeDecision => ({ action: 'check', cycle: f.completed + 1, launch })

/**
 * True when no check has completed since the last self-review. A completed
 * counter below the recorded one was reset, so it does not hold reviews back.
 */
export function selfReviewWaitsForCheck(state: WakeState, completed: number): boolean {
  return completed === state.lastReviewCheck
}

/** Enough wakes have passed, and a check has completed since the last self-review, so there is something to review. */
function selfReviewDue(f: WakeFacts): boolean {
  return wakesUntilSelfReview(f.state, f.selfReviewEveryWakes) === 0 && !selfReviewWaitsForCheck(f.state, f.completed)
}

export function decideWake(f: WakeFacts): WakeDecision {
  if (f.mode === 'self-review' || f.mode === 'compact') {
    if (f.supervisor === 'offline') return { action: 'skipped', message: `Supervisor terminal is offline; skipping ${f.mode}.` }
    if (f.supervisor === 'busy') return busy(f)
    return { action: f.mode }
  }
  if (f.mode === 'check') {
    if (f.supervisor === 'busy') return busy(f)
    return nextCheck(f, f.supervisor === 'offline')
  }
  // A wake. Self-review and /compact need a running supervisor, so an offline one only gets a check.
  if (f.supervisor === 'offline') return f.requested > f.completed ? checkOpen(f) : nextCheck(f, true)
  if (f.supervisor === 'busy') return busy(f)
  if (f.state.compactPending) {
    const sinceMs = f.nowMs - f.state.lastReviewAtMs
    if (sinceMs >= 0 && sinceMs < COMPACT_GRACE_MS) {
      return {
        action: 'skipped',
        message: `Self-review sent ${Math.floor(sinceMs / 1000)} s ago; /compact waits until it has had ${COMPACT_GRACE_MS / 1000} s to start.`
      }
    }
    return { action: 'compact' }
  }
  if (selfReviewDue(f)) return { action: 'self-review' }
  if (f.requested > f.completed) return checkOpen(f)
  return nextCheck(f, false)
}

export function countWake(state: WakeState): WakeState {
  return { ...state, wakes: state.wakes + 1 }
}

/** Wake state after carrying out `decision`; `completed` is the completed check count and `nowMs` the time. */
export function afterWake(state: WakeState, decision: WakeDecision, completed: number, nowMs: number): WakeState {
  switch (decision.action) {
    case 'self-review':
      return { ...state, lastReviewWake: state.wakes, lastReviewCheck: completed, compactPending: true, lastReviewAtMs: nowMs }
    case 'compact':
      return { ...state, compactPending: false }
    case 'check':
      // A newly launched supervisor starts with an empty context, so it owes no /compact.
      return decision.launch ? { ...state, compactPending: false } : state
    default:
      return state
  }
}

const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0

/**
 * The saved wake state. A missing file starts from zero wakes, with the last
 * review at `reviewedCheck` (the old self-review counter). A corrupt file is
 * reported and starts over: losing the counts delays a self-review, it never
 * stops checks.
 */
export function readWakeState(file: string, reviewedCheck: number): { state: WakeState; error?: string } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { state: { ...INITIAL_WAKE_STATE, lastReviewCheck: isCount(reviewedCheck) ? reviewedCheck : 0 } }
    return { state: { ...INITIAL_WAKE_STATE }, error: `Unreadable ${path.basename(file)}: ${err?.message || err}` }
  }
  try {
    const raw = JSON.parse(text)
    const reviewAt = raw?.lastReviewAtMs ?? 0
    if (isCount(raw?.wakes) && isCount(raw?.lastReviewWake) && isCount(raw?.lastReviewCheck) && typeof raw?.compactPending === 'boolean' && isCount(reviewAt)) {
      return {
        state: { wakes: raw.wakes, lastReviewWake: raw.lastReviewWake, lastReviewCheck: raw.lastReviewCheck, compactPending: raw.compactPending, lastReviewAtMs: reviewAt }
      }
    }
  } catch {
    // reported below
  }
  return { state: { ...INITIAL_WAKE_STATE }, error: `Corrupt ${path.basename(file)}; wake counts start over` }
}

let tmpCounter = 0
const RENAME_RETRIES = 6
const RENAME_BACKOFF_MS = 20

/** Write the wake state atomically (temp file and rename, retried for Windows file locks). */
export function writeWakeState(file: string, state: WakeState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  tmpCounter += 1
  const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8')
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (err: any) {
      if (attempt >= RENAME_RETRIES || !['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) {
        fs.rmSync(tmp, { force: true })
        throw err
      }
      // A scanner or reader holding the file on Windows lets go within milliseconds: wait a little longer each time.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS * attempt)
    }
  }
}

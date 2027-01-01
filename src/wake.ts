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
 *
 * A wake never waits in silence for ever. A check still open after
 * `openCheckTimeoutMs` is sent again, at most `MAX_CHECK_RESENDS` times, and
 * then every wake warns until `completed` moves or the owner forces a check.
 * A supervisor that is busy at every wake for `busyWarnMs` is reported too.
 */
import fs from 'node:fs'
import path from 'node:path'
import { CHECK_COMPLETE_MARKER } from './default-supervisor'

export const DEFAULT_SELF_REVIEW_EVERY_WAKES = 50
export const MAX_SELF_REVIEW_EVERY_WAKES = 10_000
export const WAKE_STATE_FILE = 'wake-state.json'
/** How long after a self-review goes out its `/compact` waits, so it cannot reach the terminal first. */
export const COMPACT_GRACE_MS = 30_000
/** How often an open check is sent again before the owner is told the supervisor does not complete checks. */
export const MAX_CHECK_RESENDS = 3
export const DEFAULT_CHECK_TIMEOUT_MINUTES = 30
export const MIN_CHECK_TIMEOUT_MINUTES = 5
export const DEFAULT_BUSY_WARN_MINUTES = 60
export const MIN_BUSY_WARN_MINUTES = 10
/** Upper limit of both minute settings: one day. */
export const MAX_WAKE_LIMIT_MINUTES = 1440
const MINUTE_MS = 60_000
/** A run of busy wakes survives this many missed wake intervals, and never less than `MIN_BUSY_GAP_MS`. */
const BUSY_GAP_INTERVALS = 3
const MIN_BUSY_GAP_MS = 15 * MINUTE_MS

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
  /** The check `checkSentAtMs` and `checkResends` are about (0: none recorded). */
  sentCheck: number
  /** When that check was last sent or sent again, in ms since the epoch (0: unknown). */
  checkSentAtMs: number
  /** How many times that check was sent again. */
  checkResends: number
  /** Start of the current unbroken run of wakes skipped because the supervisor was busy (0: none). */
  skippedSinceMs: number
  /** When the owner was last warned about that run (0: not yet). */
  busyWarnedAtMs: number
  /** When the last wake of that run was skipped (0: none), to tell an unbroken run from a gap without wakes. */
  lastBusySkipMs: number
}

export const INITIAL_WAKE_STATE: WakeState = Object.freeze({
  wakes: 0,
  lastReviewWake: 0,
  lastReviewCheck: 0,
  compactPending: false,
  lastReviewAtMs: 0,
  sentCheck: 0,
  checkSentAtMs: 0,
  checkResends: 0,
  skippedSinceMs: 0,
  busyWarnedAtMs: 0,
  lastBusySkipMs: 0
})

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
  /** How long a check may stay open before it is sent again. */
  openCheckTimeoutMs: number
  /** How long the supervisor may be busy at every wake before the owner is warned, and between warnings. */
  busyWarnMs: number
  /** Longest time between two busy wakes of one run; after a longer one (sleep, a stopped clock) a new run starts. */
  busyGapMs: number
  /** The wake's time, in ms since the epoch. */
  nowMs: number
}

export type WakeDecision =
  | { action: 'self-review' }
  | { action: 'compact' }
  /** `resend`: the open check goes out again; `warning` says so to the owner. */
  | { action: 'check'; cycle: number; launch: boolean; resend?: true; warning?: string }
  /**
   * `reason` tells `afterWake` which kind of skip to record, and `newRun` that this busy skip starts a run;
   * `warning`: the owner must see the message.
   */
  | { action: 'skipped'; message: string; reason?: 'busy' | 'check-open'; newRun?: true; warning?: true }

/** The interval as given when it is a whole number from 1 up, otherwise the default. */
export function selfReviewInterval(every: number): number {
  return Number.isInteger(every) && every >= 1 ? Math.min(every, MAX_SELF_REVIEW_EVERY_WAKES) : DEFAULT_SELF_REVIEW_EVERY_WAKES
}

export function wakesUntilSelfReview(state: WakeState, every: number): number {
  return Math.max(0, selfReviewInterval(every) - (state.wakes - state.lastReviewWake))
}

/** `minutes` in ms when it is a whole number, held to the range; otherwise the default. */
function minutesToMs(minutes: number | undefined, fallback: number, min: number): number {
  const valid = Number.isInteger(minutes) ? Math.min(MAX_WAKE_LIMIT_MINUTES, Math.max(min, minutes as number)) : fallback
  return valid * MINUTE_MS
}

/** The time limits of a wake, from the settings. */
export function wakeLimits(settings: {
  intervalSeconds: number
  checkTimeoutMinutes?: number
  supervisorBusyWarnMinutes?: number
}): Pick<WakeFacts, 'openCheckTimeoutMs' | 'busyWarnMs' | 'busyGapMs'> {
  const intervalMs = Number.isFinite(settings.intervalSeconds) ? settings.intervalSeconds * 1000 : 0
  return {
    openCheckTimeoutMs: minutesToMs(settings.checkTimeoutMinutes, DEFAULT_CHECK_TIMEOUT_MINUTES, MIN_CHECK_TIMEOUT_MINUTES),
    busyWarnMs: minutesToMs(settings.supervisorBusyWarnMinutes, DEFAULT_BUSY_WARN_MINUTES, MIN_BUSY_WARN_MINUTES),
    busyGapMs: Math.max(BUSY_GAP_INTERVALS * intervalMs, MIN_BUSY_GAP_MS)
  }
}

/** Always in minutes, so the same warning differs only in its numbers and notifies the owner once. */
const minutesText = (ms: number): string => `${Math.floor(ms / MINUTE_MS)} minutes`

const busy = (f: WakeFacts, newRun = false): WakeDecision => ({
  action: 'skipped',
  reason: 'busy',
  ...(newRun ? { newRun: true } : {}),
  message: `Supervisor is currently ${f.supervisorState || 'busy'}. Nothing sent.`
})

/** A recorded time that can be measured from: known, and not in the future after a clock change. */
const isPast = (atMs: number, nowMs: number): boolean => atMs > 0 && atMs <= nowMs

/** A busy supervisor at a wake: skipped, with a warning once per `busyWarnMs` of an unbroken run of such skips. */
function busyAtWake(f: WakeFacts): WakeDecision {
  const { skippedSinceMs, busyWarnedAtMs, lastBusySkipMs } = f.state
  const unbroken = isPast(skippedSinceMs, f.nowMs) && isPast(lastBusySkipMs, f.nowMs) && f.nowMs - lastBusySkipMs <= f.busyGapMs
  if (!unbroken) return busy(f, true)
  if (f.nowMs - skippedSinceMs < f.busyWarnMs) return busy(f)
  if (isPast(busyWarnedAtMs, f.nowMs) && f.nowMs - busyWarnedAtMs < f.busyWarnMs) return busy(f)
  return {
    action: 'skipped',
    reason: 'busy',
    warning: true,
    message:
      `Supervisor has been ${f.supervisorState || 'busy'} at every wake for ${minutesText(f.nowMs - skippedSinceMs)}, ` +
      'so no check was sent. Look at its session: it may be waiting for an answer or stuck.'
  }
}

/** An open check at a wake: wait for it, send it again once it is too old, or warn when that did not help. */
function openCheckAtWake(f: WakeFacts, launch: boolean): WakeDecision {
  const waiting: WakeDecision = {
    action: 'skipped',
    reason: 'check-open',
    message: `Check ${f.requested} is already requested (completed=${f.completed}).`
  }
  const cycle = f.completed + 1
  const { sentCheck, checkSentAtMs, checkResends } = f.state
  // The send time is unknown (state of an older version, or another check): `afterWake` starts the timer now.
  if (sentCheck !== cycle || !isPast(checkSentAtMs, f.nowMs)) return waiting
  const openMs = f.nowMs - checkSentAtMs
  if (openMs < f.openCheckTimeoutMs) return waiting
  if (checkResends >= MAX_CHECK_RESENDS) {
    return {
      action: 'skipped',
      reason: 'check-open',
      warning: true,
      message:
        `The supervisor does not complete checks: check ${cycle} was sent again ${checkResends} times and is still not recorded as completed. ` +
        `Look at its session and have it finish check ${cycle}; Mentat does not send it again until then, unless a check is forced.`
    }
  }
  return {
    action: 'check',
    cycle,
    launch,
    resend: true,
    warning:
      `Check ${cycle} was not recorded as completed ${minutesText(openMs)} after it was sent; ` +
      `sending it again (re-send ${checkResends + 1} of ${MAX_CHECK_RESENDS}).`
  }
}

/** The line put before the text of a check that is sent again; `state` is the wake state before that send. */
export function resendNote(state: WakeState, cycle: number, nowMs: number): string {
  return (
    `Check ${cycle} was sent ${minutesText(nowMs - state.checkSentAtMs)} ago and is not recorded as completed. ` +
    `Finish it now and record it with the ${CHECK_COMPLETE_MARKER} (cycle ${cycle}), or, in a session with no such tool, write ${cycle} and a newline to the completed file. (Re-send ${state.checkResends + 1} of ${MAX_CHECK_RESENDS}.)`
  )
}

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
  if (f.supervisor === 'offline') return f.requested > f.completed ? openCheckAtWake(f, true) : nextCheck(f, true)
  if (f.supervisor === 'busy') return busyAtWake(f)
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
  if (f.requested > f.completed) return openCheckAtWake(f, false)
  return nextCheck(f, false)
}

export function countWake(state: WakeState): WakeState {
  return { ...state, wakes: state.wakes + 1 }
}

/** `state` with the run of busy skips over; the same object when there was none. */
export function endBusyRun(state: WakeState): WakeState {
  const { skippedSinceMs, busyWarnedAtMs, lastBusySkipMs } = state
  if (skippedSinceMs === 0 && busyWarnedAtMs === 0 && lastBusySkipMs === 0) return state
  return { ...state, skippedSinceMs: 0, busyWarnedAtMs: 0, lastBusySkipMs: 0 }
}

function afterBusySkip(state: WakeState, decision: Extract<WakeDecision, { action: 'skipped' }>, nowMs: number): WakeState {
  if (decision.newRun) return { ...state, skippedSinceMs: nowMs, busyWarnedAtMs: 0, lastBusySkipMs: nowMs }
  return { ...state, busyWarnedAtMs: decision.warning ? nowMs : state.busyWarnedAtMs, lastBusySkipMs: nowMs }
}

/** Starts the timer of an open check whose send time is unknown. */
function afterOpenCheckSkip(state: WakeState, cycle: number, nowMs: number): WakeState {
  const sameCheck = state.sentCheck === cycle
  if (sameCheck && isPast(state.checkSentAtMs, nowMs)) return state
  return { ...state, sentCheck: cycle, checkSentAtMs: nowMs, checkResends: sameCheck ? state.checkResends : 0 }
}

/** Wake state after carrying out `decision`; `completed` is the completed check count and `nowMs` the time. */
export function afterWake(state: WakeState, decision: WakeDecision, completed: number, nowMs: number): WakeState {
  if (decision.action === 'skipped' && decision.reason === 'busy') return afterBusySkip(state, decision, nowMs)
  const next = endBusyRun(state)
  switch (decision.action) {
    case 'self-review':
      return { ...next, lastReviewWake: next.wakes, lastReviewCheck: completed, compactPending: true, lastReviewAtMs: nowMs }
    case 'compact':
      return { ...next, compactPending: false }
    case 'check':
      return {
        ...next,
        // A newly launched supervisor starts with an empty context, so it owes no /compact.
        compactPending: decision.launch ? false : next.compactPending,
        sentCheck: decision.cycle,
        checkSentAtMs: nowMs,
        checkResends: decision.resend ? next.checkResends + 1 : 0
      }
    default:
      return decision.reason === 'check-open' ? afterOpenCheckSkip(next, completed + 1, nowMs) : next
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
    // Fields a newer version added: a file without them reads as "nothing recorded".
    const added = {
      lastReviewAtMs: raw?.lastReviewAtMs ?? 0,
      sentCheck: raw?.sentCheck ?? 0,
      checkSentAtMs: raw?.checkSentAtMs ?? 0,
      checkResends: raw?.checkResends ?? 0,
      skippedSinceMs: raw?.skippedSinceMs ?? 0,
      busyWarnedAtMs: raw?.busyWarnedAtMs ?? 0,
      lastBusySkipMs: raw?.lastBusySkipMs ?? 0
    }
    if (
      isCount(raw?.wakes) &&
      isCount(raw?.lastReviewWake) &&
      isCount(raw?.lastReviewCheck) &&
      typeof raw?.compactPending === 'boolean' &&
      Object.values(added).every(isCount)
    ) {
      return {
        state: { wakes: raw.wakes, lastReviewWake: raw.lastReviewWake, lastReviewCheck: raw.lastReviewCheck, compactPending: raw.compactPending, ...added }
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

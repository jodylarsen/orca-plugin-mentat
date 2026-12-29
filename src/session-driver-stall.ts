/**
 * What a stall of work is counted from (docs/session-driver.md, section 4). The time runs for one thing
 * that is waited for; two that alternate in one state cannot put the alarm off for ever. Pure.
 */
import type { DriverRecord, WorkState } from './driver-types'
import type { Verdict } from './session-driver-rules'
import { STALL_STATES, hasStalled } from './work-states'

const MINUTE_MS = 60_000
/** A state that lasts this many stall times at one commit is a stall, however often its reason changed. */
export const STALL_TIMES_AT_MOST = 2

export interface StallClock {
  /** Since when neither the state nor the commit changed. */
  quietSince: number
  /** Since when the work waits for what it waits for now. Absent: as long. */
  waitSince?: number
  /** Minutes one wait may last. */
  stallMinutes: number
}

const waitingSince = ({ quietSince, waitSince = quietSince }: StallClock): number => Math.max(quietSince, waitSince)

/** The time a stall is counted from: with `stallMinutes` behind it, the work has stalled. */
export const stallCountedFrom = (clock: StallClock): number =>
  Math.min(waitingSince(clock), clock.quietSince + (STALL_TIMES_AT_MOST - 1) * clock.stallMinutes * MINUTE_MS)

/** The wait after this pass. One whose state is not known because the forge was not read moves no clock. */
export function trackWait({ state, rule, wait, unread }: Verdict, before: DriverRecord['wait'], now: number): DriverRecord['wait'] {
  if (unread !== undefined) return before
  if (!STALL_STATES.has(state)) return undefined
  const on = wait ? `${rule}/${wait}` : rule
  return before?.on === on ? before : { on, since: now }
}

/**
 * What the news of a stall is about, or null when there is none. Each thing waited for is told of once in a
 * state at a commit. At the limit for the whole state it is only news when nothing was `told` of it before.
 */
export function stallKey(state: WorkState, clock: StallClock, on: string, { now, told }: { now: number; told: readonly string[] }): string | null {
  const { stallMinutes, quietSince } = clock
  if (!STALL_STATES.has(state) || !hasStalled(stallCountedFrom(clock), { now, stallMinutes })) return null
  const inState = `stall:${state}:${quietSince}:`
  const own = `${inState}${on}`
  return hasStalled(waitingSince(clock), { now, stallMinutes }) ? own : (told.find((key) => key.startsWith(inState)) ?? own)
}

/** How long the present wait has lasted, in words. */
export function stallText(clock: StallClock, now: number, isMergeWait: boolean): string {
  const minutes = (since: number): number => Math.floor((now - since) / MINUTE_MS)
  const waited = minutes(waitingSince(clock))
  if (isMergeWait) return `waiting for a merge for ${Math.floor(waited / 60)} hours`
  return waited >= clock.stallMinutes ? `no change for ${waited} minutes` : `${minutes(clock.quietSince)} minutes in this state at the same commit, the last ${waited} of them`
}

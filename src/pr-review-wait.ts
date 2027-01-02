/**
 * A reviewer that is out of quota for a while is waited for, not given up on. This file holds the
 * pure parts: reading a provider's usage table and a reviewer's own words for the time it is back,
 * and the note a waiting run leaves beside its result file so that `review_result` can say so.
 * Code decides whether and how long to wait; nothing here asks a model.
 */
import fs from 'node:fs'

/** A window of a provider's usage table, for example the five hour limit of the Gemini models. */
export interface UsageWindow {
  group: string
  window: string
  remainingPercent: number
  /** When the window resets, in ms since the epoch, or null when the table gives none. */
  resetsAt: number | null
}

/** A window with this much or less left counts as used up. */
export const EXHAUSTED_PERCENT = 1

const MAX_USAGE_LINES = 64

/** `agy usage` prints `<group>\t<window>\t<N>%\t<ISO time or empty>` per line. A line in another shape is skipped. */
export function parseUsage(text: string): UsageWindow[] {
  const windows: UsageWindow[] = []
  for (const line of text.split(/\r?\n/).slice(0, MAX_USAGE_LINES)) {
    const cells = line.split('\t')
    if (cells.length < 3) continue
    const percent = /^(\d{1,3}(?:\.\d+)?)%$/.exec(cells[2].trim())
    if (!percent || !cells[0].trim() || !cells[1].trim()) continue
    const stamp = (cells[3] ?? '').trim()
    const at = stamp ? Date.parse(stamp) : NaN
    windows.push({ group: cells[0].trim(), window: cells[1].trim(), remainingPercent: Number(percent[1]), resetsAt: Number.isFinite(at) ? at : null })
  }
  return windows
}

/** When every used-up window of the groups matching `group` is back (the latest reset), or null when none is used up or one has no reset time. */
export function exhaustedUntil(windows: readonly UsageWindow[], group: RegExp): number | null {
  const used = windows.filter((w) => group.test(w.group) && w.remainingPercent <= EXHAUSTED_PERCENT)
  if (!used.length || used.some((w) => w.resetsAt === null)) return null
  return Math.max(...used.map((w) => w.resetsAt as number))
}

const UNIT_MS: Record<string, number> = { second: 1000, sec: 1000, minute: 60_000, min: 60_000, hour: 3_600_000, hr: 3_600_000 }

/** The time a reviewer says it is back: "try again in 35 minutes", "retry after 90 seconds", "resets at <ISO time>". Null when it says none, or a past one. */
export function resetFromText(text: string, now: number): number | null {
  const head = text.slice(0, 20_000)
  const after = /(?:try again|retry|resets?)\s+(?:in|after)\s+(\d{1,6})\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i.exec(head)
  if (after) {
    const unit = UNIT_MS[after[2].toLowerCase().replace(/s$/, '')]
    return unit ? now + Number(after[1]) * unit : null
  }
  const at = /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/i.exec(head)
  if (at) {
    const when = Date.parse(at[1])
    return Number.isFinite(when) && when > now ? when : null
  }
  return null
}

/** What a run leaves while it waits for one reviewer. */
export interface WaitNote {
  reviewer: string
  /** ISO time the reviewer is expected back. */
  expectedBack: string
  /** ISO time the wait began. */
  since: string
  reason: string
}

export const WAIT_SUFFIX = '.waiting'

export const waitSentence = (reviewer: string, expectedBack: string): string => `waiting for reviewer ${reviewer}, expected back ${expectedBack}`

export function writeWaitNote(resultFile: string, note: WaitNote): void {
  const file = resultFile + WAIT_SUFFIX
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(note), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function clearWaitNote(resultFile: string): void {
  fs.rmSync(resultFile + WAIT_SUFFIX, { force: true })
}

const isText = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max

/** The note of a run that waits, or null when there is none or it is not one. */
export function readWaitNote(resultFile: string): WaitNote | null {
  try {
    const raw = JSON.parse(fs.readFileSync(resultFile + WAIT_SUFFIX, 'utf8')) as Record<string, unknown>
    if (!isText(raw.reviewer, 40) || !isText(raw.expectedBack, 40) || !isText(raw.since, 40) || !isText(raw.reason, 300)) return null
    return { reviewer: raw.reviewer, expectedBack: raw.expectedBack, since: raw.since, reason: raw.reason }
  } catch {
    return null
  }
}

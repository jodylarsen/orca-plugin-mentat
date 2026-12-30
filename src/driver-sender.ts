/**
 * What the owner is told when the driver may act and cannot (docs/session-driver.md section 7): messages
 * wait because there is no supervisor session to send them as, or a whole pass sends and starts nothing
 * for a reason of the driver's own. Both are counted in passes in a row, kept in the heartbeat, and told
 * in one notification for each stretch that lasts. Pure: the runner does the counting and the telling.
 */
import { cleanText } from './driver-scrub'

/** Passes in a row after which the owner is notified, once (`told`), until the stretch is over. */
export const PASSES_TO_NOTIFY = 3

const MAX_REASON_CHARS = 300

/** Passes in a row with the same trouble. */
export interface Stretch {
  passes: number
  /** The owner was notified of this stretch. */
  told?: true
}

/** Kept in the heartbeat while there is no sender. A pass with nothing to send does not count. */
export interface SenderHealth extends Stretch {
  /** Messages that waited in the last pass. */
  held: number
  /** When the first message of this outage waited (ms); absent in a heartbeat stored before it was kept. */
  since?: number
  /** Messages that waited over the whole outage, each pass counted. */
  total?: number
  /** The line for the owner; absent when nothing waited. */
  text?: string
}

export interface SenderNews {
  health?: SenderHealth
  notify?: string
  /** The first pass of an outage with messages waiting: the line for the error log, written once per outage. */
  fault?: string
}

export interface StandstillNews {
  standstill?: Stretch
  notify?: string
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** The stretch a stored heartbeat tells of. Losing it costs a repeated notification, nothing else. */
export function storedStretch(value: unknown): Stretch | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { passes, told } = value as Record<string, unknown>
  return isCount(passes) ? { passes, ...(told === true ? { told } : {}) } : undefined
}

/** The stretch with one more pass, and whether the owner is to be told now. */
function onePassMore(before: Stretch | undefined): { stretch: Stretch; isDue: boolean } {
  const passes = (before?.passes ?? 0) + 1
  const isDue = passes >= PASSES_TO_NOTIFY && !before?.told
  return { stretch: { passes, ...(isDue || before?.told ? { told: true } : {}) }, isDue }
}

const soLong = ({ passes }: Stretch): string => `It has been so for ${passes} passes in a row.`

/** `held` is of the pass that stored it, so it is not carried on. */
export function storedSender(value: unknown): SenderHealth | undefined {
  const stretch = storedStretch(value)
  if (!stretch) return undefined
  const { since, total } = value as Record<string, unknown>
  return { held: 0, ...stretch, ...(typeof since === 'number' && Number.isFinite(new Date(since).getTime()) ? { since } : {}), ...(isCount(total) ? { total } : {}) }
}

/** The stretch after a pass in `act` mode. `problem`: why there is no sender, or null; `held`: the messages that waited for one; `now`: the pass's time. */
export function trackSender(stored: unknown, { problem, held, now }: { problem: string | null; held: number; now: number }): SenderNews {
  if (problem === null) return {}
  const before = storedSender(stored)
  if (held === 0) return { health: before ?? { held: 0, passes: 0 } }
  const { stretch, isDue } = onePassMore(before)
  const since = before?.since ?? now
  const total = (before?.total ?? 0) + held
  const text = `${held === 1 ? '1 message waits' : `${held} messages wait`}: ${problem}. ${total} delivery attempts withheld since ${new Date(since).toISOString()}.`
  const health = { held, ...stretch, since, total, text }
  return {
    health,
    ...(before?.since === undefined ? { fault: `Driver fault: ${text}` } : {}),
    ...(isDue ? { notify: `${text} ${soLong(stretch)} Pick a supervisor session in Mentat, or start its clock.` } : {})
  }
}

/** The reason as one line, redacted whole before it is cut. */
function reasonLine(reason: string): string {
  const line = cleanText(reason).replace(/[\s\p{C}]+/gu, ' ').trim().replace(/\.$/, '')
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}…` : line
}

/** The stretch after a pass that may act. `problem`: why it could do nothing, or null, which ends the stretch. Another reason goes on with it. */
export function trackStandstill(stored: unknown, problem: string | null): StandstillNews {
  if (problem === null) return {}
  const { stretch, isDue } = onePassMore(storedStretch(stored))
  return { standstill: stretch, ...(isDue ? { notify: `The driver sends and starts nothing: ${reasonLine(problem)}. ${soLong(stretch)} See the Driver tab in Mentat.` } : {}) }
}

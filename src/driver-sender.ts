/**
 * What the owner is told when messages wait because there is no supervisor session to send them as
 * (docs/session-driver.md section 7): a line in the heartbeat and on the Driver tab, and one
 * notification for each stretch that lasts. Pure: the runner counts the messages and does the telling.
 */

/** Passes in a row with waiting messages after which the owner is notified, once (`told`), until there is a sender again. */
export const NO_SENDER_PASSES_TO_NOTIFY = 3

/** Kept in the heartbeat while there is no sender. */
export interface SenderHealth {
  /** Messages that waited in the last pass. */
  held: number
  /** Passes in a row in which messages waited; one with nothing to send does not count. */
  passes: number
  /** The line for the owner; absent when nothing waited. */
  text?: string
  /** The owner was notified of this stretch. */
  told?: true
}

export interface SenderNews {
  health?: SenderHealth
  notify?: string
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** The stretch a stored heartbeat tells of. Losing it costs a repeated notification, nothing else. `held` is of that pass, so it is not carried on. */
export function storedSender(value: unknown): SenderHealth | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { passes, told } = value as Record<string, unknown>
  return isCount(passes) ? { held: 0, passes, ...(told === true ? { told } : {}) } : undefined
}

/** The stretch after a pass in `act` mode. `problem`: why there is no sender, or null; `held`: the messages that waited for one. */
export function trackSender(stored: unknown, { problem, held }: { problem: string | null; held: number }): SenderNews {
  if (problem === null) return {}
  const before = storedSender(stored) ?? { held: 0, passes: 0 }
  if (held === 0) return { health: before }
  const passes = before.passes + 1
  const text = `${held === 1 ? '1 message waits' : `${held} messages wait`}: ${problem}.`
  const isDue = passes >= NO_SENDER_PASSES_TO_NOTIFY && !before.told
  const health: SenderHealth = { held, passes, text, ...(isDue || before.told ? { told: true } : {}) }
  return { health, ...(isDue ? { notify: `${text} It has been so for ${passes} passes in a row. Pick a supervisor session in Mentat, or start its clock.` } : {}) }
}

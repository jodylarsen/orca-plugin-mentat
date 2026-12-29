/**
 * When a session's last turn was cut off, and when that is over (docs/session-driver.md section 4.1).
 * It is over at any evidence of a newer turn that did not itself fail: the session works, a later turn
 * ended in another way, or the branch has a commit it did not have. A reload of the plugin forgets how
 * turns ended, so what is not known ends nothing. Pure.
 */
import type { DriverRecord, SessionFact, TurnOutcome } from './driver-types'
import type { DecideInput } from './session-driver-rules'

/** The part of a record that is about a cut-off turn. */
export type Interruption = Pick<DriverRecord, 'interruptedAt' | 'interruptedTip' | 'interruptionOverAt'>

const FAILED: ReadonlySet<TurnOutcome> = new Set<TurnOutcome>(['failure', 'interruption'])

const hasFailed = ({ status, lastTurnOutcome }: SessionFact): boolean => status === 'error' || (lastTurnOutcome !== undefined && FAILED.has(lastTurnOutcome))

/** The report of a failed turn is of one that ended by then. The status `error` is of now. */
const isOldReport = ({ status, lastTurnEndedAt }: SessionFact, at: number): boolean => status !== 'error' && lastTurnEndedAt !== undefined && lastTurnEndedAt <= at

/** A turn that did not fail ended after `at`. */
const endedAfter = (session: SessionFact, at: number, endedAt = session.lastTurnEndedAt): boolean =>
  session.lastTurnOutcome !== undefined && !hasFailed(session) && endedAt !== undefined && endedAt > at

const cutOffAt = (interruptedAt: number, tip: string | undefined): Interruption => ({ interruptedAt, ...(tip !== undefined ? { interruptedTip: tip } : {}) })

/** An interruption that is known: it goes on, begins again with a second failed turn, or is over. */
function goOn(at: number, tipThen: string | undefined, { facts, now }: DecideInput): Interruption {
  const { session, git } = facts
  const tip = git?.tip
  if (hasFailed(session) && !isOldReport(session, at)) return cutOffAt(session.lastTurnEndedAt === undefined ? at : now, tip)
  if (endedAfter(session, at, session.lastTurnEndedAt ?? session.statusSince)) return {}
  const hasNewCommit = tipThen !== undefined && tip !== undefined && tip !== tipThen
  if (!hasNewCommit) return cutOffAt(at, tipThen ?? tip)
  // The report of the failed turn is still the last one there is, and must not begin it anew.
  return hasFailed(session) ? { interruptionOverAt: now } : {}
}

/**
 * The interruption after this pass. `before`: as the record has it, without the time and the commit when
 * the session is on other work now. A turn the owner cancelled is a decision of the owner, so it is no
 * interruption and ends an earlier one.
 */
export function trackInterruption(before: Interruption, input: DecideInput): Interruption {
  const { record, facts, now } = input
  const { session, bootAt, orcaStartedAt, git } = facts
  if (!session.present) return before
  if (session.status === 'working' || session.lastTurnOutcome === 'cancellation') return {}
  if (before.interruptedAt !== undefined) return goOn(before.interruptedAt, before.interruptedTip, input)
  const { interruptionOverAt } = before
  if (interruptionOverAt !== undefined && hasFailed(session) && isOldReport(session, interruptionOverAt)) return { interruptionOverAt }
  const restartedAt = Math.max(bootAt ?? 0, orcaStartedAt ?? 0)
  const wasCutOff = record?.lastStatus === 'working' && restartedAt > record.lastSeenAt && !endedAfter(session, record.lastSeenAt)
  return hasFailed(session) || wasCutOff ? cutOffAt(now, git?.tip) : {}
}

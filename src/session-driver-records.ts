/**
 * Changes to a session's record outside a decision (docs/session-driver.md, sections 3 and 6): what
 * the runner writes after an action, and what the owner does in the panel. Pure: every function
 * returns a new record.
 */
import type { Criterion, DriverIntent, DriverRecord, GateReceipt, NudgeRecord, WorkItem } from './driver-types'
import { objectsIn } from './session-driver-guards'

/** Nudges kept in a record; well above any daily cap. */
const MAX_NUDGE_HISTORY = 200

/**
 * Bookkeeping after the runner carried out (or failed) a nudge, or found one a crash left open. The
 * step's progress key is taken from the decision stored in the record when the caller names none.
 */
export function recordNudge(record: DriverRecord, sent: NudgeRecord): DriverRecord {
  const { step, work, lastTip } = record
  const progressKey = sent.progressKey ?? (step?.rule === sent.rule && step.factsKey === sent.factsKey ? step.progressKey : undefined)
  const nudges = [...record.nudges, { ...sent, ...(progressKey !== undefined ? { progressKey } : {}) }].slice(-MAX_NUDGE_HISTORY)
  // A message that may have arrived counts: finished work is asked once.
  const asked = sent.rule === 'exit-routine' && sent.result !== 'failed' && work && lastTip !== undefined
  return { ...record, nudges, ...(asked ? { work: { ...work, exitAskedTip: lastTip } } : {}) }
}

export function withIntent(record: DriverRecord, intent: DriverIntent | null): DriverRecord {
  return { ...record, intent: intent && { ...intent } }
}

/** Add gate receipts: the newest per gate, tip and command, for the two tips with the newest runs. */
export function withReceipts(record: DriverRecord, receipts: readonly GateReceipt[]): DriverRecord {
  const newest = new Map<string, GateReceipt>()
  for (const r of [...objectsIn(record.receipts), ...receipts]) {
    const key = JSON.stringify([r.gateId, r.tip, r.commandHash])
    const known = newest.get(key)
    if (!known || r.at >= known.at) newest.set(key, r)
  }
  const sorted = [...newest.values()].sort((a, b) => a.at - b.at)
  const tips = new Set([...new Set([...sorted].reverse().map((r) => r.tip))].slice(0, 2))
  return { ...record, receipts: sorted.filter((r) => tips.has(r.tip)) }
}

/**
 * The owner's criteria for this work. The caller has checked them with `criteriaProblems`. Work the
 * driver had given up on is looked at afresh, so its escalations may be raised again. A record with
 * no work item is returned as it is: pass the criteria to `decideSession` as `ownerCriteria`.
 */
export function withOwnerCriteria(record: DriverRecord, criteria: readonly Criterion[], now: number): DriverRecord {
  if (!record.work) return record
  const work: WorkItem = { ...record.work, criteria: criteria.map((c) => ({ ...c })), source: 'owner' }
  return { ...record, work, escalated: [], lastProgressAt: now }
}

/** The owner pressed Accept. A record with no work item is returned as it is. */
export function withOwnerAccepted(record: DriverRecord, now: number): DriverRecord {
  return record.work ? { ...record, work: { ...record.work, acceptedAt: now } } : record
}

/**
 * The owner lifts the limits of this work: fix rounds, nudge caps, refused messages and messages
 * whose delivery is not known. The daily cap still counts every message that went out.
 */
export function withOwnerReset(record: DriverRecord, now: number): DriverRecord {
  const { roundCap: _roundCap, ...rest } = record
  const nudges = objectsIn(record.nudges).map((n) => (n.clearedAt === undefined ? { ...n, clearedAt: now } : n))
  return { ...rest, nudges, failedGateTips: [], failedCiHeads: [], escalated: [], lastProgressAt: now }
}

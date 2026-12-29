/**
 * Changes to a session's record outside a decision (docs/session-driver.md, sections 3 and 6): what
 * the runner writes after an action, and what the owner does in the panel. Pure: every function
 * returns a new record.
 */
import type { Criterion, DriverHold, DriverIntent, DriverRecord, GateReceipt, NudgeRecord, WorkItem } from './driver-types'
import { MAX_LOG_CHARS, MAX_RECEIPTS, MAX_TEXT } from './driver-limits'
import { objectsIn } from './session-driver-guards'
import { openMergesOf, shownMerge, withMergeAcknowledged, workByKey } from './session-driver-merge'
import { criteriaProblems, prerequisiteProblems } from './work-item'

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

/** Note or clear the run of advisory gates alone. */
export function withAdvisoryRun(record: DriverRecord, run: DriverIntent | null): DriverRecord {
  const { advisoryRun: _before, ...rest } = record
  return run ? { ...rest, advisoryRun: { ...run } } : rest
}

/** A receipt says "passed" only for an exit 0 without a timeout, whatever its writer put there. */
function coherent(receipt: GateReceipt): GateReceipt {
  return receipt.passed && (receipt.exit !== 0 || receipt.timedOut) ? { ...receipt, passed: false } : receipt
}

/** Over the limit, receipts of commands that are no longer the project's go first, then older runs of the same gate and tip. */
function withinLimit(receipts: readonly GateReceipt[], currentHashes: ReadonlySet<string> | undefined): GateReceipt[] {
  if (receipts.length <= MAX_RECEIPTS) return [...receipts]
  const newestRun = new Map(receipts.map((r) => [JSON.stringify([r.gateId, r.tip]), r]))
  const rank = (r: GateReceipt): number =>
    (currentHashes && !currentHashes.has(r.commandHash) ? 0 : 2) + (newestRun.get(JSON.stringify([r.gateId, r.tip])) === r ? 1 : 0)
  const kept = new Set([...receipts].sort((a, b) => rank(b) - rank(a) || b.at - a.at).slice(0, MAX_RECEIPTS))
  return receipts.filter((r) => kept.has(r))
}

/** Log ends cut to what a record can hold: the newest receipts keep theirs. Expects the oldest first. */
function withCappedLogs(receipts: readonly GateReceipt[]): GateReceipt[] {
  let room = MAX_LOG_CHARS
  return [...receipts]
    .reverse()
    .map((r) => {
      const size = Math.min(r.logTail.length, MAX_TEXT, room)
      room -= size
      return size === r.logTail.length ? r : { ...r, logTail: size > 0 ? r.logTail.slice(-size) : '' }
    })
    .reverse()
}

/**
 * Add gate receipts: the newest per gate, tip and command, for the two tips with the newest runs,
 * inside the limits of a stored record. `currentHashes`: the command hashes of the gates as they are
 * now; receipts of other commands are the first to go when there are too many.
 */
export function withReceipts(record: DriverRecord, receipts: readonly GateReceipt[], currentHashes?: ReadonlySet<string>): DriverRecord {
  const newest = new Map<string, GateReceipt>()
  for (const r of [...objectsIn(record.receipts), ...receipts].map(coherent)) {
    const key = JSON.stringify([r.gateId, r.tip, r.commandHash])
    const known = newest.get(key)
    if (!known || r.at >= known.at) newest.set(key, r)
  }
  const sorted = [...newest.values()].sort((a, b) => a.at - b.at)
  const tips = new Set([...new Set([...sorted].reverse().map((r) => r.tip))].slice(0, 2))
  return { ...record, receipts: withCappedLogs(withinLimit(sorted.filter((r) => tips.has(r.tip)), currentHashes)) }
}

/**
 * The owner's criteria for this work. The caller has checked them with `criteriaProblems` and `prerequisiteProblems`. Work the
 * driver had given up on is looked at afresh, so its escalations may be raised again. A record with
 * no work item is returned as it is: pass the criteria to `decideSession` as `ownerCriteria`.
 */
export function withOwnerCriteria(record: DriverRecord, criteria: readonly Criterion[], now: number): DriverRecord {
  if (!record.work) return record
  const work: WorkItem = { ...record.work, criteria: criteria.map((c) => ({ ...c })), source: 'owner', rev: (record.work.rev ?? 0) + 1 }
  return { ...record, work, escalated: [], lastProgressAt: now }
}

/**
 * The owner accepted the work at `tip`, the last tip seen unless named. A record with no work item or
 * no known tip is returned as it is.
 */
export function withOwnerAccepted(record: DriverRecord, now: number, tip: string | undefined = record.lastTip): DriverRecord {
  if (!record.work || tip === undefined) return record
  return { ...record, work: { ...record.work, acceptedAt: now, acceptedTip: tip, rev: (record.work.rev ?? 0) + 1 } }
}

/**
 * The owner lifts the limits of this work: fix rounds, nudge caps, refused messages and messages
 * whose delivery is not known. The daily cap still counts every message that went out. With `hold`
 * only that one is lifted: `uncertain` clears the messages that may have arrived and no limit, `cap`
 * the limits and no such message.
 */
export function withOwnerReset(record: DriverRecord, now: number, hold?: DriverHold): DriverRecord {
  const { holds, ...held } = record
  const lifted = (n: NudgeRecord): boolean => n.clearedAt === undefined && (hold === undefined || (hold === 'uncertain') === (n.result === 'unknown'))
  const left = hold === undefined ? [] : (holds ?? []).filter((h) => h !== hold)
  const nudges = objectsIn(record.nudges).map((n) => (lifted(n) ? { ...n, clearedAt: now } : n))
  const next: DriverRecord = { ...held, nudges, escalated: [], lastProgressAt: now, ...(left.length > 0 ? { holds: left } : {}) }
  if (hold === 'uncertain') return next
  const { roundCap: _roundCap, failedReviewHeads: _heads, roundsPr: _pr, ...uncapped } = next
  return { ...uncapped, failedGateTips: [], failedCiHeads: [] }
}

/** The work the owner was looking at: `workKey`, `workRev` and `tip` of the panel row, and for a merge its pull request. */
export interface ShownWork {
  workKey?: string
  workRev?: number
  tip?: string
  pr?: number
  /** For a merge: the checks it was shown to lack. */
  unverified?: readonly string[]
}

export type OwnerAction = { kind: 'criteria'; criteria: readonly Criterion[] } | { kind: 'accept' } | { kind: 'reset'; hold?: DriverHold } | { kind: 'acknowledge' }

const ANOTHER_COMMIT = 'The work has another commit than the one shown. Look at it again.'
const ANOTHER_MERGE = 'The merge that waits is of another commit or pull request than the one shown. Look at it again.'
const CHANGED = 'The criteria or the acceptance of this work changed since they were shown. Look at them again.'
const MARKS_CHANGED = 'A merge of this work without its checks, or what such a merge lacks, changed since the work was shown. Look at it again.'

/** What changed since the work was shown at the revision the owner names. */
const changedSince = (shown: ShownWork, { marksRev = 0 }: WorkItem): string => (shown.workRev !== undefined && shown.workRev < marksRev ? MARKS_CHANGED : CHANGED)

/** Why the merge that waits is not the one that was shown. With the checks that were shown, only one that was not among them counts; without them, any change of the work. */
function mergeProblem(work: WorkItem, shown: ShownWork): string | null {
  const merge = shownMerge(work, shown)
  if (!merge) return ANOTHER_MERGE
  if (!shown.unverified) return shown.workRev === (work.rev ?? 0) ? null : changedSince(shown, work)
  const others = merge.unverified.filter((kind) => !shown.unverified?.includes(kind))
  return others.length > 0 ? `PR #${merge.pr} of this work lacks more than was shown: ${others.join(', ')}. Look at it again.` : null
}

/** The merge may be of a branch the session has left since. */
function acknowledgeProblem(record: DriverRecord, shown: ShownWork): string | null {
  const work = workByKey(record, shown.workKey)
  if (!work) return 'The session is on other work than the one shown. Look at it again.'
  if (openMergesOf(work).length === 0) return 'That merge was acknowledged already, or its checks are met now.'
  return mergeProblem(work, shown)
}

/** Why the action does not apply to the work as it is now, or null. */
function ownerActionProblem(record: DriverRecord, shown: ShownWork, action: OwnerAction): string | null {
  if (action.kind === 'acknowledge') return acknowledgeProblem(record, shown)
  const { work, lastTip, holds } = record
  if (!work) return 'This session has no work item now.'
  if (shown.workKey !== work.key) return 'The session is on other work than the one shown. Look at it again.'
  if (shown.workRev !== (work.rev ?? 0)) return changedSince(shown, work)
  if (action.kind === 'criteria') {
    const problems = [...criteriaProblems(action.criteria), ...prerequisiteProblems(action.criteria.map((c) => c.kind))]
    return problems.length > 0 ? problems.join('; ') : null
  }
  if (action.kind === 'reset') return action.hold === undefined || holds?.includes(action.hold) ? null : 'The work is no longer held for that. Look at it again.'
  if (!objectsIn(work.criteria).some((c) => c.kind === 'owner-accepted')) return 'This work does not ask for your acceptance.'
  return shown.tip !== undefined && shown.tip === lastTip ? null : ANOTHER_COMMIT
}

/** What the owner did in the panel, applied only to the very work the owner was shown. */
export function applyOwnerAction(
  record: DriverRecord,
  shown: ShownWork,
  action: OwnerAction,
  now: number
): { ok: true; record: DriverRecord } | { ok: false; reason: string } {
  const reason = ownerActionProblem(record, shown, action)
  if (reason !== null) return { ok: false, reason }
  if (action.kind === 'acknowledge') {
    const work = workByKey(record, shown.workKey)
    const merge = work && shownMerge(work, shown)
    return merge ? { ok: true, record: withMergeAcknowledged(record, merge, now) } : { ok: false, reason: ANOTHER_MERGE }
  }
  if (action.kind === 'criteria') return { ok: true, record: withOwnerCriteria(record, action.criteria, now) }
  return { ok: true, record: action.kind === 'accept' ? withOwnerAccepted(record, now, shown.tip) : withOwnerReset(record, now, action.hold) }
}

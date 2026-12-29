/**
 * What a pass keeps to itself when it can read neither what the owner holds back nor what the driver
 * remembers of that (docs/session-driver.md section 6). Any session may be a paused one then, so nothing
 * about a session is raised. The record does not note it as raised either: the first pass that knows who
 * is held tells it, if it still is so. All news but one rests on the state and the marks of the record,
 * which that pass finds again. `reopened` rests on the step out of a finished state, so the record stays in
 * that state until a pass that may tell of it.
 *
 * The same goes for a pass whose folder others may write in: what the records say could be anybody's.
 */
import type { DriverDecision, DriverRecord } from './driver-types'
import { FINISHED } from './work-states'

const withoutUndefined = (record: DriverRecord): DriverRecord => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as unknown as DriverRecord

/** About the owner's safety and not about the work, so a pause does not silence it. */
const ALWAYS_TOLD = 'git-config-changed'

/** The state of finished work as it was before this pass, when it is the same work and no longer finished. */
function finishedBefore(before: DriverRecord | null, record: DriverRecord): Partial<DriverRecord> {
  if (!before || !FINISHED.has(before.state) || FINISHED.has(record.state) || before.work?.key !== record.work?.key) return {}
  const { state, stateSince, previous, rule, reason, next, criteria, lastProgressAt, unread } = before
  return { state, stateSince, previous, rule, reason, next, criteria, lastProgressAt, unread }
}

interface Judged {
  record: DriverRecord
  decision: DriverDecision
}

/**
 * `record` without what the judgement noted as raised, so that a later one finds the same news again. It
 * can be a later state of the record: only the marks of this judgement go, and those not in it are not missed.
 */
export function withoutMarks(before: DriverRecord | null, judged: Judged, record: DriverRecord, told: string | null = null): DriverRecord {
  const raised = before?.alarmsRaised ?? []
  const marks = judged.record.alarmsRaised.filter((key) => !raised.includes(key) && key !== told)
  // What a judgement escalates is the last of its list.
  const about = judged.decision.actions.some((a) => a.kind === 'escalate') ? judged.record.escalated.at(-1) : undefined
  const isEscalated = about !== undefined && record.escalated.includes(about)
  const { escalationOpen: _open, ...rest } = record
  return {
    ...withoutUndefined({ ...(isEscalated ? rest : record), ...finishedBefore(before, record) }),
    alarmsRaised: record.alarmsRaised.filter((key) => !marks.includes(key)),
    escalated: record.escalated.filter((key) => key !== about)
  }
}

/** `told`: the one kind of alarm that is raised all the same, if any. */
export function withoutNews(before: DriverRecord | null, judged: Judged, told: string | null = ALWAYS_TOLD): Judged {
  const { record, decision } = judged
  return {
    record: withoutMarks(before, judged, record, told),
    decision: { ...decision, alarms: decision.alarms.filter((a) => a.kind === told), actions: decision.actions.filter((a) => a.kind !== 'escalate') }
  }
}

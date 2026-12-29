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

/** `told`: the one kind of alarm that is raised all the same, if any. */
export function withoutNews(before: DriverRecord | null, { record, decision }: { record: DriverRecord; decision: DriverDecision }, told: string | null = ALWAYS_TOLD): { record: DriverRecord; decision: DriverDecision } {
  const isEscalated = decision.actions.some((a) => a.kind === 'escalate')
  const { escalationOpen: _open, ...rest } = record
  const kept = withoutUndefined({ ...(isEscalated ? rest : record), ...finishedBefore(before, record) })
  const raised = before?.alarmsRaised ?? []
  return {
    record: {
      ...kept,
      alarmsRaised: record.alarmsRaised.filter((key) => raised.includes(key) || key === told),
      // What this pass escalates is the last of the list.
      escalated: isEscalated ? record.escalated.slice(0, -1) : record.escalated
    },
    decision: { ...decision, alarms: decision.alarms.filter((a) => a.kind === told), actions: decision.actions.filter((a) => a.kind !== 'escalate') }
  }
}

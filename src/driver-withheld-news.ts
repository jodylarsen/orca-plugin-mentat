/**
 * What a pass keeps to itself when it can read neither what the owner holds back nor what the driver
 * remembers of that (docs/session-driver.md section 6). Any session may be a paused one then, so nothing
 * about a session is raised. The record does not note it as raised either: the first pass that knows who
 * is held tells it, if it still is so.
 */
import type { DriverDecision, DriverRecord } from './driver-types'

/** About the owner's safety and not about the work, so a pause does not silence it. */
const ALWAYS_TOLD = 'git-config-changed'

export function withoutNews(before: DriverRecord | null, { record, decision }: { record: DriverRecord; decision: DriverDecision }): { record: DriverRecord; decision: DriverDecision } {
  const isEscalated = decision.actions.some((a) => a.kind === 'escalate')
  const { escalationOpen: _open, ...rest } = record
  const raised = before?.alarmsRaised ?? []
  return {
    record: {
      ...(isEscalated ? rest : record),
      alarmsRaised: record.alarmsRaised.filter((key) => raised.includes(key) || key === ALWAYS_TOLD),
      // What this pass escalates is the last of the list.
      escalated: isEscalated ? record.escalated.slice(0, -1) : record.escalated
    },
    decision: { ...decision, alarms: decision.alarms.filter((a) => a.kind === ALWAYS_TOLD), actions: decision.actions.filter((a) => a.kind !== 'escalate') }
  }
}

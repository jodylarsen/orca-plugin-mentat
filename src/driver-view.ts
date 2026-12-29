/** What the panel shows of the session driver (docs/session-driver.md section 9), built after each pass. Pure. */
import type { Outcome } from './driver-pass-run'
import type { PolicyState } from './driver-policy-store'
import type { DriverRuntimeSettings } from './driver-settings'
import type { DriverSessionView, DriverView, JournalEntry } from './driver-types'
import { sessionView } from './session-driver'
import { effectiveDefaultCriteria, adoptWork } from './work-item'
import { WORK_STATES, workStateUrgency } from './work-states'

export const MAX_VIEW_SESSIONS = 100
export const RECENT_ENTRIES = 50
const MINUTE_MS = 60_000
const RULES_CHANGED = 'the rules file differs from the approved copy; the approved copy is in use'

export interface ViewInput {
  settings: DriverRuntimeSettings
  policy: PolicyState
  now: number
  durationMs: number
  /** False when the pass was skipped. */
  running: boolean
  errors: readonly string[]
  recent: readonly JournalEntry[]
  /** Null when the pass ended before it could judge the sessions: the view of the pass before stays. */
  outcomes: readonly Outcome[] | null
  previous?: DriverView
}

const zeroCounts = (): Record<string, number> => Object.fromEntries(WORK_STATES.map((s) => [s, 0]))

const byUrgency = (a: DriverSessionView, b: DriverSessionView): number => workStateUrgency(a.state) - workStateUrgency(b.state) || a.since - b.since

function rowOf({ record, facts }: Outcome): DriverSessionView {
  const { pr } = facts
  return sessionView(record, pr && pr !== 'none' ? pr.url : undefined)
}

/** Work that looks unfinished and that nobody said when it is finished. */
function lacksCriteria({ decision, facts, target, remote }: Outcome, settings: DriverRuntimeSettings): boolean {
  if (decision.state !== 'unmanaged' || decision.rule !== 'no-work' || target.shadowedBy !== undefined || !facts.git) return false
  const { policy } = remote
  const adopted = adoptWork({ identity: target.identity, git: facts.git, policy, defaultCriteria: effectiveDefaultCriteria(policy, settings), now: 0 })
  return 'none' in adopted && adopted.unfinished
}

function needsDecision(row: DriverSessionView, { settings, now }: ViewInput): boolean {
  if (row.state === 'unknown') return now - row.since > settings.stallMinutes * MINUTE_MS
  return row.state === 'blocked' || row.state === 'session_lost'
}

type SessionPart = Pick<DriverView, 'counts' | 'withoutCriteria' | 'sessions' | 'escalations'>

function sessionPart(input: ViewInput): SessionPart {
  const { outcomes, previous, settings } = input
  if (!outcomes) {
    const { counts = zeroCounts(), withoutCriteria = 0, sessions = [], escalations = [] } = previous ?? {}
    return { counts, withoutCriteria, sessions, escalations }
  }
  const counts = zeroCounts()
  for (const o of outcomes) counts[o.record.state] += 1
  const rows = outcomes.map((o) => ({ row: rowOf(o), driven: o.record.work !== null }))
  return {
    counts,
    withoutCriteria: outcomes.filter((o) => lacksCriteria(o, settings)).length,
    sessions: rows.filter((r) => r.driven).map((r) => r.row).sort(byUrgency).slice(0, MAX_VIEW_SESSIONS),
    escalations: rows.map((r) => r.row).filter((row) => needsDecision(row, input)).sort(byUrgency).slice(0, MAX_VIEW_SESSIONS)
  }
}

/** The part of the view that follows the settings and the rules file at once, without a pass. */
export function settingsPart(settings: DriverRuntimeSettings): Pick<DriverView, 'mode' | 'intervalSeconds' | 'settingsProblems' | 'actProjects' | 'driveChats'> {
  return { mode: settings.mode, intervalSeconds: settings.intervalSeconds, settingsProblems: [...settings.problems], actProjects: [...settings.actProjects].sort(), driveChats: settings.driveChats === true }
}

export function buildDriverView(input: ViewInput): DriverView {
  const { settings, policy, now, durationMs, running, errors, recent } = input
  const problems = [...new Set([...errors, ...(policy.error ? [policy.error] : []), ...(policy.changed ? [RULES_CHANGED] : [])])]
  return {
    ...settingsPart(settings),
    running,
    lastPassAt: now,
    lastPassMs: durationMs,
    ...(problems.length > 0 ? { error: problems.join('; ') } : {}),
    ...sessionPart(input),
    gates: policy.view,
    recent: [...recent]
  }
}

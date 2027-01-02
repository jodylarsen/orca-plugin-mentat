/** What the panel shows of the session driver (docs/session-driver.md section 9), built after each pass. Pure. */
import type { LastLook } from './driver-judge'
import { knowsHolds, sessionLabel } from './driver-pass-facts'
import type { Outcome } from './driver-pass-run'
import { forgeViews } from './driver-forge-health'
import type { ForgeHostReads } from './driver-forge-types'
import type { PolicyState } from './driver-policy-store'
import { nameNote } from './driver-project-names'
import type { DriverRuntimeSettings } from './driver-settings'
import { NO_WORK_TEXT, noWorkCode, recentStops } from './driver-stops'
import type { DriverRecord, DriverSessionView, DriverView, JournalEntry, WithoutWorkView } from './driver-types'
import { needsDecision, sessionView } from './session-driver'
import { isPaused } from './session-driver-guards'
import { effectiveDefaultCriteria, adoptWork, baseNotFound } from './work-item'
import { WORK_STATES, workStateUrgency } from './work-states'

export const MAX_VIEW_SESSIONS = 100
export const RECENT_ENTRIES = 50
const MIN_STALE_MS = 10 * 60_000
const STALE_INTERVALS = 3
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
  /** Null when the pass ended before it could judge the sessions: the rows of the last look stay while they are fresh. */
  outcomes: readonly Outcome[] | null
  /** The driver is off: no session was looked at, and none is listed. */
  off?: boolean
  previous?: DriverView
  /** How the pass's requests to the forges ended; absent when it did not get that far. */
  forges?: readonly ForgeHostReads[]
  /** The line about the chats Orca lists only in part, or ''; absent when the pass did not get that far. */
  chats?: string
  /** The line about the messages before the last one, or ''; absent when the pass did not get that far. */
  earlierMessages?: string
  /** Why messages wait for a sender, or '' when none does; absent when the pass did not get that far. */
  noSender?: string
  /** That the driver closed its folder, or '' when it did not of late; absent when the pass was skipped. */
  folder?: string
  /** What is wrong with the project names in use; absent when the pass did not get that far. */
  projectProblems?: readonly string[]
}

const zeroCounts = (): Record<string, number> => Object.fromEntries(WORK_STATES.map((s) => [s, 0]))

const byUrgency = (a: DriverSessionView, b: DriverSessionView): number => workStateUrgency(a.state) - workStateUrgency(b.state) || a.since - b.since

function rowOf({ record, facts, retirementHold, inputHold }: Outcome): DriverSessionView {
  const hold = retirementHold ?? inputHold
  const { pr } = facts
  return sessionView(hold && !record.held ? { ...record, held: hold } : record, pr && pr !== 'none' ? pr.url : undefined)
}

/** The row as the tab shows it. */
function shownRow(o: Outcome, settings: DriverRuntimeSettings): DriverSessionView {
  const note = nameNote(settings, o.target.identity.project)
  return { ...rowOf(o), ...(note ? { nameNote: note } : {}) }
}

/** Work that looks unfinished and that nobody said when it is finished. */
function lacksCriteria({ decision, facts, target, remote }: Outcome, settings: DriverRuntimeSettings): boolean {
  if (decision.state !== 'unmanaged' || decision.rule !== 'no-work' || target.shadowedBy !== undefined || !facts.git) return false
  const { policy } = remote
  const adopted = adoptWork({ identity: target.identity, git: facts.git, policy, defaultCriteria: effectiveDefaultCriteria(policy, settings), now: 0 })
  return 'none' in adopted && adopted.unfinished
}

/** Every session without a work item that stopped in the last day, most stops first. */
function withoutWork(outcomes: readonly Outcome[], settings: DriverRuntimeSettings, now: number): WithoutWorkView[] {
  return outcomes
    .flatMap(({ target, decision, facts, record, remote }): WithoutWorkView[] => {
      const { identity, shadowedBy } = target
      const stops = recentStops(record.noWorkStops, now)
      const code = stops.length > 0 && noWorkCode({ identity, ...(shadowedBy !== undefined ? { shadowedBy } : {}), decision, facts, record, policy: remote.policy, settings })
      const missing = code === 'distance-unknown' ? baseNotFound(remote.policy, facts.git) : remote.pinProblem
      return code ? [{ key: record.key, label: sessionLabel(identity), project: identity.project, code, reason: missing ?? NO_WORK_TEXT[code], stops: stops.length, lastAt: Math.max(...stops) }] : []
    })
    .sort((a, b) => b.stops - a.stops || b.lastAt - a.lastAt)
}

/** Whether the owner's list has the row: also when the pass could not read whether an open escalation still holds. The supervisor's check and the journal do not go by this. */
const isListed = (row: DriverSessionView, { escalationOpen }: DriverRecord, timing: { now: number; stallMinutes: number }): boolean =>
  needsDecision(row, timing) || (row.unread !== undefined && escalationOpen === true)

type SessionPart = Pick<DriverView, 'counts' | 'withoutCriteria' | 'withoutWork' | 'withoutWorkTotal' | 'sessions' | 'escalations' | 'sessionTotal' | 'escalationTotal' | 'lastObservedAt'>

/** How long what was seen of the sessions stands for how they are. */
export const freshForMs = ({ intervalSeconds }: Pick<DriverRuntimeSettings, 'intervalSeconds'>): number => Math.max(STALE_INTERVALS * intervalSeconds * 1000, MIN_STALE_MS)

export function observedLately(view: Pick<DriverView, 'lastObservedAt'>, settings: DriverRuntimeSettings, now: number): boolean {
  const { lastObservedAt: at } = view
  return typeof at === 'number' && now - at <= freshForMs(settings)
}

/**
 * What the supervisor's check is made from: every row with work and every row that needs a decision, but
 * none of a paused session, and none at all when it is not known who is paused.
 */
export function checkRows({ outcomes, world, settings }: LastLook, now: number): DriverSessionView[] {
  if (!knowsHolds(world)) return []
  const timing = { now, stallMinutes: settings.stallMinutes }
  return outcomes
    .filter((o) => !isPaused(o.facts.holds))
    .map((o) => ({ row: rowOf(o), driven: o.record.work !== null }))
    .filter(({ row, driven }) => driven || needsDecision(row, timing))
    .map(({ row }) => row)
}

function sessionPart(input: ViewInput): SessionPart {
  const { outcomes, previous, settings, now } = input
  if (!outcomes) {
    const lastObservedAt = previous?.lastObservedAt ?? null
    if (!previous || !observedLately(previous, settings, now)) return { counts: zeroCounts(), withoutCriteria: 0, sessions: [], escalations: [], sessionTotal: 0, escalationTotal: 0, lastObservedAt }
    const { counts, withoutCriteria, withoutWork, withoutWorkTotal, sessions, escalations, sessionTotal, escalationTotal } = previous
    return { counts, withoutCriteria, withoutWork, withoutWorkTotal, sessions, escalations, sessionTotal, escalationTotal, lastObservedAt }
  }
  return { lastObservedAt: input.off ? (previous?.lastObservedAt ?? null) : now, ...sessionsSeen(outcomes, settings, now) }
}

/** The rows, the lists and the counts of the sessions as they were judged. */
export function sessionsSeen(outcomes: readonly Outcome[], settings: DriverRuntimeSettings, now: number): Omit<SessionPart, 'lastObservedAt'> {
  const counts = zeroCounts()
  for (const o of outcomes) counts[o.record.state] += 1
  const rows = outcomes.map((o) => ({ row: shownRow(o, settings), record: o.record }))
  const driven = rows.filter((r) => r.record.work !== null).map((r) => r.row)
  const undecided = rows.filter((r) => isListed(r.row, r.record, { now, stallMinutes: settings.stallMinutes })).map((r) => r.row)
  const leftAlone = withoutWork(outcomes, settings, now)
  return {
    counts,
    withoutCriteria: outcomes.filter((o) => lacksCriteria(o, settings)).length,
    withoutWork: leftAlone.slice(0, MAX_VIEW_SESSIONS),
    withoutWorkTotal: leftAlone.length,
    sessions: driven.sort(byUrgency).slice(0, MAX_VIEW_SESSIONS),
    sessionTotal: driven.length,
    escalations: undecided.sort(byUrgency).slice(0, MAX_VIEW_SESSIONS),
    escalationTotal: undecided.length
  }
}

/** The forges as the last pass that read them found them, for as long as what it saw of the sessions is shown. */
function forgePart({ forges, off, previous, settings, now }: ViewInput): Pick<DriverView, 'forges'> {
  if (forges) return { forges: forgeViews(forges) }
  return !off && previous?.forges && observedLately(previous, settings, now) ? { forges: previous.forges } : {}
}

/** The line about messages without a sender, kept like the forges' when a pass did not get that far. */
function senderPart({ noSender, off, previous, settings, now }: ViewInput): Pick<DriverView, 'noSender'> {
  const text = noSender ?? (!off && previous && observedLately(previous, settings, now) ? previous.noSender : '')
  return text ? { noSender: text } : {}
}

/** The lines about the chats and about the messages before the last one, kept in the same way. */
function chatsPart({ chats, earlierMessages, off, previous, settings, now }: ViewInput): Pick<DriverView, 'chats' | 'earlierMessages'> {
  const kept = !off && previous && observedLately(previous, settings, now) ? previous : undefined
  const text = chats ?? kept?.chats
  const earlier = earlierMessages ?? kept?.earlierMessages
  return { ...(text ? { chats: text } : {}), ...(earlier ? { earlierMessages: earlier } : {}) }
}

/** The line about the driver's folder. It is about no session, so it also stays while the driver is off. */
function folderPart({ folder, previous }: ViewInput): Pick<DriverView, 'folder'> {
  const text = folder ?? previous?.folder
  return text ? { folder: text } : {}
}

/** The project names nobody has, kept in the same way. */
function namesPart({ projectProblems, off, previous, settings, now }: ViewInput): Pick<DriverView, 'projectProblems'> {
  const problems = projectProblems ?? (!off && previous && observedLately(previous, settings, now) ? previous.projectProblems : undefined) ?? []
  return problems.length > 0 ? { projectProblems: [...problems] } : {}
}

/** The part of the view that follows the settings and the rules file at once, without a pass. */
export function settingsPart(settings: DriverRuntimeSettings): Pick<DriverView, 'mode' | 'intervalSeconds' | 'settingsProblems' | 'actProjects' | 'driveChats' | 'disabledRules'> {
  return { mode: settings.mode, intervalSeconds: settings.intervalSeconds, settingsProblems: [...settings.problems], actProjects: [...settings.actProjects].sort(), driveChats: settings.driveChats === true, disabledRules: [...(settings.disabledRules ?? [])] }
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
    ...forgePart(input),
    ...senderPart(input),
    ...chatsPart(input),
    ...folderPart(input),
    ...namesPart(input),
    gates: policy.view,
    recent: [...recent]
  }
}

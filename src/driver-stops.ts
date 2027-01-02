/**
 * One journal line per stop of a driven session whose work lacks a criterion (docs/session-driver.md
 * section 7): which step was due and what kept it back, before any message goes out. A session without a
 * work item gets a line with the reason it has none. It is what the waits, the guards and the owner's own
 * coordination can be counted from. Pure; it changes no decision and quotes no message.
 */
import type { AgentState } from './agent-state'
import type { DriverDecision, DriverRecord, DriverSettings, NoWorkCode, ProjectPolicy, SessionFacts, SessionIdentity, StopNote } from './driver-types'
import { MAX_NO_WORK_STOPS } from './driver-limits'
import { idleSince, type CutMessage } from './session-driver-guards'
import { decidingMessage, messagesOf, offeredStep } from './session-driver-messages'
import { adoptWork, effectiveDefaultCriteria } from './work-item'

const MINUTE_MS = 60_000
export const STOP_WINDOW_MS = 24 * 60 * MINUTE_MS
/** Statuses between turns. Orca may go from one to another without a new turn. */
const AT_REST: ReadonlySet<AgentState> = new Set<AgentState>(['done', 'idle', 'error'])
/** Work in these states is not looked at, is under way, or has nothing left to do. */
const NOTHING_DUE: ReadonlySet<string> = new Set(['unmanaged', 'working', 'done', 'merged'])

export type NotedStop = NonNullable<DriverRecord['notedStop']>

/** The stop the session is in, and whether the journal lacks it. Null while a turn runs. */
export function currentStop({ session }: SessionFacts, before: DriverRecord['notedStop']): { stop: NotedStop; isNew: boolean } | null {
  const { status, statusSince: at, lastTurnEndedAt } = session
  if (!session.present || status === 'working' || status === 'unknown') return null
  // The end of the turn may be told some milliseconds after the status changed: that is one stop.
  const latest = { status, at: Math.max(at, lastTurnEndedAt ?? at) }
  if (!before) return { stop: latest, isNew: true }
  if (lastTurnEndedAt !== undefined && lastTurnEndedAt > before.at) return { stop: latest, isNew: true }
  if (at <= before.at) return { stop: before, isNew: false }
  return { stop: { status, at }, isNew: status === before.status || !(AT_REST.has(status) && AT_REST.has(before.status)) }
}

/** Whether the work lacks a criterion something is still to be done for. */
export function hasOpenWork({ state, criteria, unverified }: DriverDecision, { git }: SessionFacts): boolean {
  return git !== null && !NOTHING_DUE.has(state) && criteria.some((c) => c.status !== 'met' && !unverified?.includes(c.kind))
}

/** The reason for having no work item, in the owner's words. */
export const NO_WORK_TEXT: Readonly<Record<NoWorkCode, string>> = {
  'no-repository': 'it is in no repository',
  'git-unread': 'git could not be read in its folder',
  'main-checkout': "it works on the base branch in the repository's main checkout",
  'base-branch': 'its worktree is on the base branch',
  'no-change': 'its branch has no change of its own',
  'distance-unknown': 'it is not known how far its branch is from the base branch',
  'tree-unknown': 'it is not known whether its worktree has changes, because the driver runs no git filter program',
  'no-branch': 'its worktree is on no branch',
  'no-base': 'the base branch of its repository is not known',
  'no-criteria': 'no completion criteria are set for its work',
  'other-session': 'another session in its worktree carries the work'
}

/** What tells why a session has no work item. */
export interface NoWorkInput {
  identity: SessionIdentity
  shadowedBy?: string
  decision: Pick<DriverDecision, 'rule'>
  facts: SessionFacts
  record: Pick<DriverRecord, 'work'>
  policy: ProjectPolicy | null
  settings: DriverSettings
}

/**
 * Why this session has no work item, or null when it has one, has a role of its own, is excluded or
 * paused, or is gone. The worktree's own reason comes before another session in it: several sessions
 * on the base branch have no work between them.
 */
export function noWorkCode({ identity, shadowedBy, decision, facts, record, policy, settings }: NoWorkInput): NoWorkCode | null {
  const { git, holds, session } = facts
  if (!session.present || holds.projectPaused || holds.agentPaused) return null
  if (decision.rule === 'facts-unknown') return !git && !record.work ? 'git-unread' : null
  if (decision.rule !== 'no-work') return null
  if (facts.noRepository) return 'no-repository'
  if (!git) return 'git-unread'
  const adopted = adoptWork({ identity, git, pr: facts.pr, policy, defaultCriteria: effectiveDefaultCriteria(policy, settings), now: 0 })
  if ('none' in adopted) return adopted.code
  return shadowedBy === undefined ? 'no-criteria' : 'other-session'
}

/** The stops of the last day, this one included. */
export function withStop(stops: readonly number[] | undefined, at: number, now: number): number[] {
  return [...recentStops(stops, now), ...(now - at < STOP_WINDOW_MS ? [at] : [])].slice(-MAX_NO_WORK_STOPS)
}

export const recentStops = (stops: readonly number[] | undefined, now: number): number[] => (stops ?? []).filter((at) => now - at < STOP_WINDOW_MS)

/** What the agent's last messages were read as: the class of the one that decides (`decidingMessage`), never its words. */
function readMessage(session: SessionFacts['session'] & CutMessage): StopNote['message'] {
  const { text, kind } = decidingMessage(messagesOf(session))
  // Of a message that is not known whole nobody can say what it asks.
  if (session.messageMayBeCut || text.trim() === '') return 'not-read'
  return kind === 'question' && offeredStep(text) ? 'offer' : kind
}

/** The note about a stop without a work item: no step, and nothing that could keep one back. */
export const noWorkNote = (code: NoWorkCode, { session }: SessionFacts, stop: NotedStop): StopNote => ({ since: stop.at, guards: [], idleLeftSeconds: 0, message: readMessage(session), noWork: code })

/** The work has a step, and a rule about the session came before it. A cut-off turn is asked to go on with that step. */
const isHidden = ({ workStep, rule, guards }: DriverDecision): boolean => workStep !== undefined && workStep.rule !== rule && rule !== 'interrupted' && !guards?.length

export function stopNote(decision: DriverDecision, { session }: SessionFacts, stop: NotedStop, settings: DriverSettings, now: number): StopNote {
  const { workStep, guards = [] } = decision
  const idleLeft = settings.idleMinutes * MINUTE_MS - (now - idleSince(session))
  return {
    since: stop.at,
    ...(workStep ? { step: workStep.rule, progressKey: decision.progressKey ?? workStep.progressKey } : {}),
    guards: [...guards],
    ...(isHidden(decision) || decision.state === 'paused' ? { heldByRule: decision.rule } : {}),
    idleLeftSeconds: Math.max(0, Math.ceil(idleLeft / 1000)),
    message: readMessage(session)
  }
}

/** The note in words, for the panel. */
export function stopText({ step, guards, heldByRule, idleLeftSeconds, message, noWork }: StopNote): string {
  const said = message === 'not-read' ? 'its last messages were not read' : message === 'none' ? '' : `its last messages were read as: ${message}`
  if (noWork) return [`no work item: ${NO_WORK_TEXT[noWork]}`, said || 'its last messages ask nothing'].join('; ')
  const parts = [
    // The step of paused work is not looked for.
    ...(heldByRule === 'paused' ? [] : [`due: ${step ?? 'nothing code can ask for'}`]),
    ...(guards.length > 0 ? [`kept back by ${guards.join(', ')}`] : heldByRule ? [`kept back by the rule ${heldByRule}`] : step ? ['nothing keeps it back'] : []),
    ...(idleLeftSeconds > 0 ? [`${Math.ceil(idleLeftSeconds / 60)} minutes of idle time to go`] : []),
    ...(said ? [said] : [])
  ]
  return parts.join('; ')
}

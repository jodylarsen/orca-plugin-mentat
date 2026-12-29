/**
 * One journal line per stop of a driven session whose work lacks a criterion (docs/session-driver.md
 * section 7): which step was due and what kept it back, before any message goes out. It is what the
 * waits and guards can be counted from. Pure; it changes no decision and quotes no message.
 */
import type { AgentState } from './protocol'
import type { DriverDecision, DriverRecord, DriverSettings, SessionFacts, StopNote } from './driver-types'
import { classifyLastMessage, offeredStep } from './session-driver-messages'

const MINUTE_MS = 60_000
/** Statuses between turns. Orca may go from one to another without a new turn. */
const AT_REST: ReadonlySet<AgentState> = new Set<AgentState>(['done', 'idle', 'error'])
/** Work in these states is not driven now, or has nothing left to do. */
const NOTHING_DUE: ReadonlySet<string> = new Set(['unmanaged', 'paused', 'working', 'done', 'merged'])

export type NotedStop = NonNullable<DriverRecord['notedStop']>

/** The stop the session is in, and whether the journal lacks it. Null while a turn runs. */
export function currentStop({ session }: SessionFacts, before: DriverRecord['notedStop']): { stop: NotedStop; isNew: boolean } | null {
  const { status, statusSince: at, lastTurnEndedAt } = session
  if (!session.present || status === 'working' || status === 'unknown') return null
  const stop = { status, at }
  if (!before) return { stop, isNew: true }
  if (lastTurnEndedAt !== undefined && lastTurnEndedAt > before.at) return { stop: { status, at: Math.max(at, lastTurnEndedAt) }, isNew: true }
  if (at <= before.at) return { stop: before, isNew: false }
  return { stop, isNew: status === before.status || !(AT_REST.has(status) && AT_REST.has(before.status)) }
}

/** Whether the work lacks a criterion something is still to be done for. */
export function hasOpenWork({ state, criteria, unverified }: DriverDecision, { git }: SessionFacts): boolean {
  return git !== null && !NOTHING_DUE.has(state) && criteria.some((c) => c.status !== 'met' && !unverified?.includes(c.kind))
}

/** The work has a step, and a rule about the session came before it. A cut-off turn is asked to go on with that step. */
const isHidden = ({ workStep, rule, guards }: DriverDecision): boolean => workStep !== undefined && workStep.rule !== rule && rule !== 'interrupted' && !guards?.length

export function stopNote(decision: DriverDecision, { session }: SessionFacts, stop: NotedStop, settings: DriverSettings, now: number): StopNote {
  const read = classifyLastMessage(session.lastMessage)
  const { workStep, guards = [] } = decision
  const idleLeft = settings.idleMinutes * MINUTE_MS - (now - session.statusSince)
  return {
    since: stop.at,
    ...(workStep ? { step: workStep.rule, progressKey: decision.progressKey ?? workStep.progressKey } : {}),
    guards: [...guards],
    ...(isHidden(decision) ? { heldByRule: decision.rule } : {}),
    idleLeftSeconds: Math.max(0, Math.ceil(idleLeft / 1000)),
    message: read === 'question' && offeredStep(session.lastMessage) ? 'offer' : read
  }
}

/** The note in words, for the panel. */
export function stopText({ step, guards, heldByRule, idleLeftSeconds, message }: StopNote): string {
  const parts = [
    `due: ${step ?? 'nothing code can ask for'}`,
    ...(guards.length > 0 ? [`kept back by ${guards.join(', ')}`] : heldByRule ? [`kept back by the rule ${heldByRule}`] : step ? ['nothing keeps it back'] : []),
    ...(idleLeftSeconds > 0 ? [`${Math.ceil(idleLeftSeconds / 60)} minutes of idle time to go`] : []),
    ...(message === 'none' ? [] : [`its last message was read as: ${message}`])
  ]
  return parts.join('; ')
}

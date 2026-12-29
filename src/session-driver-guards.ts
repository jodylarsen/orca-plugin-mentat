/**
 * What holds a due action of the session driver back (docs/session-driver.md, section 4.2): the
 * guards on the session and the settings, and the budgets that keep nudges bounded. Pure.
 */
import type { DriverRecord, DriverSettings, NudgeRecord, RuleId, SessionFacts, SessionIdentity } from './driver-types'
import type { NudgeStep } from './session-driver-nudges'
import { quoteName } from './work-item'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** The exit routine is asked for once: finished work is not chased. */
const MAX_EXIT_NUDGES = 1

/** What the action guards look at. */
export interface GuardInput {
  record: DriverRecord | null
  identity: SessionIdentity
  facts: SessionFacts
  settings: DriverSettings
  now: number
}

/** An action a rule asks for, before the guards. */
export type Due = { kind: 'nudge'; step: NudgeStep } | { kind: 'run-gates'; gates: string[]; tip: string }

/** Statuses in which no turn runs and nobody is asked anything. */
const IDLE_STATUSES: ReadonlySet<string> = new Set(['done', 'idle', 'error'])

/** Guards 1 to 4 and the gate run's own condition: why the action may not go out now. */
export function heldReason(input: GuardInput, due: Due): string | null {
  const { settings, identity, facts, record, now } = input
  const { session, holds, git } = facts
  if (settings.mode !== 'act') return settings.mode === 'off' ? 'the driver is off' : 'observe mode'
  if (!settings.actProjects.has(identity.project)) return `the driver may not act in project ${quoteName(identity.project, 80)}`
  if (!session.reachable) return 'the session cannot be reached'
  if (session.permissionWait === true) return 'the session waits on a prompt'
  // A chat's status says when it waits; a terminal's prompt has to be looked at.
  if (session.kind === 'terminal' && session.permissionWait === null) return 'could not tell whether the session waits on a prompt'
  if (holds.ownerQuestionOpen) return 'an owner question from this session is open'
  if (!IDLE_STATUSES.has(session.status)) return `the session is not idle (status ${session.status})`
  const idleMs = now - session.statusSince
  if (idleMs < settings.idleMinutes * MINUTE_MS) {
    return `idle for ${Math.max(0, Math.floor(idleMs / MINUTE_MS))} of ${settings.idleMinutes} minutes`
  }
  if (session.ownerDraft === true) return 'the owner has unsent text in the session'
  if (record?.intent) return 'an earlier action is not confirmed yet'
  if (due.kind === 'run-gates' && git && git.dirty + git.untracked > 0) return 'the worktree is not clean'
  return null
}

/** The entries of a stored list that are objects: a damaged record must not take the panel or a pass down. */
export function objectsIn<T extends object>(list: readonly T[] | null | undefined): T[] {
  return Array.isArray(list) ? list.filter((x) => typeof x === 'object' && x !== null) : []
}

/** Nudges that went out, or may have. A failed one does not count. */
export function countedNudges(record: DriverRecord | null): NudgeRecord[] {
  return objectsIn(record?.nudges).filter((n) => n.result !== 'failed')
}

export interface NudgeBudget {
  /** Nudges already sent for these facts. */
  sent: number
  max: number
  /** A cap is reached: the reason. */
  capped?: string
  /** Not yet, or not again: the reason. */
  held?: string
}

/** Guards 5 and 6. The cap applies when a further nudge would be due, so the last one gets its full wait. */
export function nudgeBudget(input: GuardInput, rule: RuleId, factsKey: string): NudgeBudget {
  const { settings, now } = input
  const nudges = countedNudges(input.record)
  const same = nudges.filter((n) => n.factsKey === factsKey)
  const sent = same.length
  const today = nudges.filter((n) => now - n.at < DAY_MS).length
  const dayReached = today >= settings.maxNudgesPerDay
  const dayText = `${today} nudges went to this session in 24 hours (limit ${settings.maxNudgesPerDay})`
  if (rule === 'exit-routine') {
    const held = sent >= MAX_EXIT_NUDGES ? 'the exit routine was already asked for' : dayReached ? dayText : undefined
    return { sent, max: MAX_EXIT_NUDGES, ...(held ? { held } : {}) }
  }
  const max = settings.maxNudgesPerFacts
  const sinceLast = now - Math.max(...same.map((n) => n.at), -Infinity)
  if (sinceLast <= settings.renudgeMinutes * MINUTE_MS) {
    return { sent, max, held: `last nudge ${Math.max(0, Math.floor(sinceLast / MINUTE_MS))} of ${settings.renudgeMinutes} minutes ago` }
  }
  if (sent >= max) return { sent, max, capped: `${sent} nudges for the same facts brought no change` }
  return dayReached ? { sent, max, capped: dayText } : { sent, max }
}

/**
 * What holds a due action of the session driver back (docs/session-driver.md, section 4.2): the
 * guards on the session and the settings, and the budgets that keep nudges bounded. Pure.
 */
import { createHash } from 'node:crypto'
import type { DriverRecord, DueStep, DriverSettings, NudgeRecord, RuleId, SessionFacts, SessionIdentity } from './driver-types'
import type { NudgeStep } from './session-driver-nudges'
import { quoteName } from './work-item'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** The exit routine is asked for once: finished work is not chased. */
const MAX_EXIT_NUDGES = 1
/** After this many refused messages in a row the work is escalated and one attempt a day is made. */
const MAX_REFUSED_IN_ROW = 3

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
  if (session.siblingBusy) return 'another session in this worktree is in a turn or waits for input'
  if (!IDLE_STATUSES.has(session.status)) return `the session is not idle (status ${session.status})`
  const idleMs = now - session.statusSince
  if (idleMs < settings.idleMinutes * MINUTE_MS) {
    return `idle for ${Math.max(0, Math.floor(idleMs / MINUTE_MS))} of ${settings.idleMinutes} minutes`
  }
  if (session.ownerDraft === true) return 'the owner has unsent text in the session'
  if (record?.intent) return 'an earlier action is not confirmed yet'
  // Whether the owner is typing in a chat cannot be read, and what is not known holds.
  if (session.kind === 'chat' && !settings.driveChats) return 'chats are not driven (driverDriveChats is off)'
  if (due.kind === 'run-gates' && git && git.dirty + git.untracked > 0) return 'the worktree is not clean'
  return null
}

/** Why a due run of gates waits, once nothing about the session holds it: one slot serves the whole machine. */
export function slotReason({ gates }: SessionFacts): string | null {
  return gates?.slotHeldBy === undefined ? null : `waiting for the gate slot, held by ${quoteName(gates.slotHeldBy, 80)}`
}

/** Since when nothing moved: neither the state nor the tip, and no wait that is not the work's own. What a stall is counted from. */
export const quietSince = ({ stateSince, lastProgressAt, excusedUntil = 0 }: Pick<DriverRecord, 'stateSince' | 'lastProgressAt' | 'excusedUntil'>): number => Math.max(stateSince, lastProgressAt, excusedUntil)

/** Whether a hold only is time that has to pass (the idle time, the wait after a message), which is no news. */
export function isTimeWait(held: string): boolean {
  return /^(idle for|last nudge) \d/.test(held)
}

/** The entries of a stored list that are objects: a damaged record must not take the panel or a pass down. */
export function objectsIn<T extends object>(list: readonly T[] | null | undefined): T[] {
  return Array.isArray(list) ? list.filter((x) => typeof x === 'object' && x !== null) : []
}

/** Nudges that went out, or may have. A failed one does not count. */
export function countedNudges(record: DriverRecord | null): NudgeRecord[] {
  return objectsIn(record?.nudges).filter((n) => n.result !== 'failed')
}

/** The facts each step exists to change. Only when one of them moves is the step's budget fresh. */
function stepFacts(rule: RuleId, { git, pr, files }: SessionFacts): unknown[] {
  const tip = git?.tip
  const pull = pr && pr !== 'none' ? pr : null
  switch (rule) {
    case 'commit':
      return [tip, (git?.dirty ?? 0) > 0, (git?.untracked ?? 0) > 0]
    case 'push':
      return [tip, git?.upstream]
    case 'open-pr':
      return [tip, pull?.number]
    case 'resolve-conflict':
    case 'fix-ci':
    case 'run-review':
    case 'fix-review':
    case 'undraft':
      return [pull?.number, pull?.head]
    case 'continue':
      return [tip, Object.keys(files).filter((path) => !files[path]).sort()]
    default:
      return [tip]
  }
}

/** The key a nudge budget is counted by: the step, the work, and the facts the step exists to change. 16 hex characters. */
export function progressKey(rule: RuleId, facts: SessionFacts, workKey: string): string {
  return createHash('sha256').update(JSON.stringify([rule, workKey, ...stepFacts(rule, facts)])).digest('hex').slice(0, 16)
}

export interface NudgeBudget {
  /** Nudges already sent for this step. */
  sent: number
  max: number
  /** A cap is reached: the reason. `daily`: only time lifts it, not the owner's reset. */
  capped?: { rule: 'nudge-cap' | 'send-refused'; reason: string; daily?: boolean }
  /** Not yet, or not again: the reason. */
  held?: string
  /** An earlier message about this step may or may not have arrived. */
  uncertain?: boolean
}

export interface BudgetStep extends DueStep {
  /** The exit routine was already asked for at this tip. */
  exitAsked: boolean
}

/** Messages about this step that Orca refused since it last took one for the session, and when the last was. */
function refusedInRow(nudges: readonly NudgeRecord[], isSame: (n: NudgeRecord) => boolean): { count: number; lastAt: number } {
  const lastTaken = nudges.map((n) => n.result !== 'failed').lastIndexOf(true)
  const refused = nudges.slice(lastTaken + 1).filter(isSame)
  return { count: refused.length, lastAt: refused.at(-1)?.at ?? -Infinity }
}

/** Guards 5, 6 and 10. The cap applies when a further nudge would be due, so the last one gets its full wait. */
export function nudgeBudget({ settings, now, record }: GuardInput, step: BudgetStep): NudgeBudget {
  const all = objectsIn(record?.nudges)
  const live = all.filter((n) => n.clearedAt === undefined)
  const isSame = (n: NudgeRecord): boolean => (n.progressKey !== undefined ? n.progressKey === step.progressKey : n.factsKey === step.factsKey)
  const same = live.filter((n) => n.result !== 'failed' && isSame(n))
  const sent = same.length
  const max = step.rule === 'exit-routine' ? MAX_EXIT_NUDGES : settings.maxNudgesPerFacts
  const refused = refusedInRow(live, isSame)
  if (refused.count >= MAX_REFUSED_IN_ROW && now - refused.lastAt < DAY_MS) {
    return { sent, max, capped: { rule: 'send-refused', reason: `Orca refused ${refused.count} messages about this step in a row` } }
  }
  if (step.exitAsked) return { sent, max, held: 'the exit routine was already asked for' }
  const today = countedNudges(record).filter((n) => now - n.at < DAY_MS).length
  const dayText = `${today} nudges went to this session in 24 hours (limit ${settings.maxNudgesPerDay})`
  const dayReached = today >= settings.maxNudgesPerDay
  if (step.rule === 'exit-routine') return { sent, max, ...(dayReached ? { held: dayText } : {}) }
  if (sent < max && same.some((n) => n.result === 'unknown')) {
    return { sent, max, uncertain: true, held: 'it is not known whether the last message about this step arrived, so it is not sent again until the work moves' }
  }
  const sinceLast = now - Math.max(...same.map((n) => n.at), -Infinity)
  if (sinceLast <= settings.renudgeMinutes * MINUTE_MS) {
    return { sent, max, held: `last nudge ${Math.max(0, Math.floor(sinceLast / MINUTE_MS))} of ${settings.renudgeMinutes} minutes ago` }
  }
  if (sent >= max) return { sent, max, capped: { rule: 'nudge-cap', reason: `${sent} nudges for the same step brought no change` } }
  return dayReached ? { sent, max, capped: { rule: 'nudge-cap', reason: dayText, daily: true } } : { sent, max }
}

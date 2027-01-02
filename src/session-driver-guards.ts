/**
 * What holds a due action of the session driver back (docs/session-driver.md, section 4.2): the
 * guards on the session and the settings, and the budgets that keep nudges bounded. Pure.
 */
import { createHash } from 'node:crypto'
import type { DriverRecord, DueStep, DriverSettings, GuardId, HoldFact, NudgeRecord, RuleId, SessionFact, SessionFacts, SessionIdentity, WorkState } from './driver-types'
import type { AgentState } from './agent-state'
import { CHAT_PROBLEMS, type ChatProblem } from './driver-chat-types'
import { siblingReason } from './driver-listed-twice'
import type { NudgeStep } from './session-driver-nudges'
import { actsOnHost, hostNamesOf } from './driver-host-names'
import { LOCAL_HOST } from './driver-place'
import { entryMeaning, type ActSettings } from './driver-shared-names'
import { findProjectName } from './project-name'
import { quoteName } from './work-item'
import { MERGE_WAIT_LONG_MINUTES } from './work-states'

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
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

/** Part of a session's facts: the status Orca itself reports, when it is only the words of the last message that made `status` blocked. */
export interface OwnStatus {
  ownStatus?: AgentState
}
/** Part of a session's facts: only the start of its last message may be listed, so what the agent asks at its end is not known. */
export interface CutMessage {
  messageMayBeCut?: true
  /** sha256 of what says in Orca's list which message this is, for a session whose conversation was looked for in this pass, whatever that gave: a chat whose message may be listed only in part, and any session for the messages before its last one. */
  messageId?: string
  /** Why its conversation did not give the whole message; absent when that was not looked for. */
  messageProblem?: ChatProblem
}
const cutReason = ({ messageProblem }: CutMessage): string => `only the start of this chat's last message is known${messageProblem ? ` (${CHAT_PROBLEMS[messageProblem]})` : ''}, so a question at its end cannot be seen`
export const isBlockedByText = ({ ownStatus }: SessionFact & OwnStatus): boolean => ownStatus !== undefined

/** Something that keeps an action back. */
export interface Held {
  guard: GuardId
  reason: string
}

type Finding = [guard: GuardId, reason: string | false]

const findings = (list: readonly Finding[]): Held[] => list.flatMap(([guard, reason]) => (reason === false ? [] : [{ guard, reason }]))

/** Why the setting does not name this project, and no other, as one to act in. A name several repositories have switches none of them on. */
function notOneToActIn(settings: ActSettings, project: string): string | false {
  const { actProjects, repoNames } = settings
  if (findProjectName(actProjects, project) === undefined) return `the driver may not act in project ${quoteName(project, 80)}`
  if (repoNames === null) return 'whether other repositories have the same name for the driver is not known'
  return entryMeaning(actProjects, project, settings) === undefined && `other repositories have the same name for the driver as project ${quoteName(project, 80)}`
}

/**
 * Why the driver only observes the sessions of a project; empty when it acts there. The one definition:
 * of an observed session nothing leaves the driver, that is no message, gate run or notification and
 * nothing in the supervisor's check. It is judged, journalled and listed like any other.
 */
export const observedBecause = (settings: ActSettings, project: string, hostNames?: readonly string[]): Held[] => {
  const { mode } = settings
  return findings([
    ['mode', mode !== 'act' && (mode === 'off' ? 'the driver is off' : 'observe mode')],
    ['project', notOneToActIn(settings, project) || notOnHost(settings, hostNames)]
  ])
}

/** `hostNames`: what the session's paired host goes by; undefined for a session of this machine. A paired host is observed until a setting names it. */
export const isObserved = (settings: ActSettings, project: string, hostNames?: readonly string[]): boolean => observedBecause(settings, project, hostNames).length > 0

function notOnHost({ actHosts }: ActSettings, hostNames: readonly string[] | undefined): string | false {
  return !actsOnHost(actHosts, hostNames) && `the driver may not act on the paired host ${quoteName(hostNames?.at(-1) ?? '', 80)}`
}

/** The owner paused the session or its project. Such a session is also left out of the supervisor's check, whatever else is true of it. */
export const isPaused = ({ projectPaused, agentPaused }: HoldFact): boolean => projectPaused || agentPaused

/** Since when the session is idle. A turn between two passes can leave the status and its time as they were. */
export const idleSince = ({ statusSince, lastTurnEndedAt = 0 }: SessionFact): number => Math.max(statusSince, lastTurnEndedAt)

/** Guards 1 to 4 and the gate run's own condition, in their order: everything that keeps the action back now. */
export function heldGuards({ settings, identity, facts, record, now }: GuardInput, due: Due): Held[] {
  const { holds, git } = facts
  const session: SessionFact & OwnStatus & CutMessage = facts.session
  // An action is due only when the rules did not take the message's words for a blocker.
  const status = session.ownStatus ?? session.status
  const idleMs = now - idleSince(session)
  const list: Finding[] = [
    // The driver's prompt is a direct input to a terminal of this machine: no prompt path to another host's session exists yet.
    ['project', identity.host !== LOCAL_HOST && 'a prompt cannot be sent to a session of another host yet'],
    ['unreachable', !session.reachable && 'the session cannot be reached'],
    ['prompt', session.permissionWait === true && 'the session waits on a prompt'],
    // A chat's status says when it waits; a terminal's prompt has to be looked at.
    ['prompt-unknown', session.kind === 'terminal' && session.permissionWait === null && 'could not tell whether the session waits on a prompt'],
    ['owner-question', holds.ownerQuestionOpen && 'an owner question from this session is open'],
    ['sibling-busy', session.siblingBusy === true && siblingReason(session)],
    ['not-idle', !IDLE_STATUSES.has(status) && `the session is not idle (status ${status})`],
    ['idle-time', idleMs < settings.idleMinutes * MINUTE_MS && `idle for ${Math.max(0, Math.floor(idleMs / MINUTE_MS))} of ${settings.idleMinutes} minutes`],
    ['draft', session.ownerDraft === true && 'the owner has unsent text in the session'],
    ['earlier-action', Boolean(record?.intent) && 'an earlier action is not confirmed yet'],
    // Whether the owner is typing in a chat cannot be read, and what is not known holds.
    ['chat', session.kind === 'chat' && !settings.driveChats && 'chats are not driven (driverDriveChats is off)'],
    ['chat-cut', session.messageMayBeCut === true && cutReason(session)],
    ['dirty', due.kind === 'run-gates' && git !== null && git.dirty + git.untracked > 0 && 'the worktree is not clean']
  ]
  return [...observedBecause(settings, identity.project, hostNamesOf(identity)), ...findings(list)]
}

/** Steps after which work that is not committed can be lost: an exit routine may remove the worktree. */
const NEEDS_CLEAN_TREE: ReadonlySet<RuleId> = new Set<RuleId>(['merge', 'exit-routine'])

/** No merge and no exit routine is asked for unless the tree is known to be clean, whatever the criteria say. `rules`: the steps the message names. */
export function treeGuard({ git }: SessionFacts, rules: ReadonlyArray<RuleId | undefined>): Held[] {
  if (!rules.some((rule) => rule !== undefined && NEEDS_CLEAN_TREE.has(rule))) return []
  const isKnown = git !== null && git.treeUnknown === undefined
  return findings([['tree-not-clean', isKnown ? git.dirty + git.untracked > 0 && 'the worktree is not clean, and work in it could be lost' : 'it is not known whether the worktree is clean']])
}

/** The step with what has to come first, for everybody who reads of it: the panel, the supervisor's check, a cap. */
export const afterTree = (tree: readonly Held[], step: string): string => (tree.length > 0 ? `${tree[0].reason}: settle that first, then ${step}` : step)

/** Why a due run of gates waits, once nothing about the session holds it: one slot serves the whole machine. */
export function slotReason({ gates }: SessionFacts): string | null {
  return gates?.slotHeldBy === undefined ? null : `waiting for the gate slot, held by ${quoteName(gates.slotHeldBy, 80)}`
}

/** Since when nothing moved: neither the state nor the tip, and no wait that is not the work's own. What a stall is counted from. */
export const quietSince = ({ stateSince, lastProgressAt, excusedUntil = 0 }: Pick<DriverRecord, 'stateSince' | 'lastProgressAt' | 'excusedUntil'>): number => Math.max(stateSince, lastProgressAt, excusedUntil)

/** Since when the state is `unknown` only because something was not read from the forge. Undefined: it is not. The record's own clocks are then those of the state before. */
export const heldSince = ({ unread }: Pick<DriverRecord, 'unread'>): number | undefined => (unread?.held ? unread.since : undefined)

/** Why no message asks for a merge, unless the owner switched that on (`driverNudgeMerge`). */
export const MERGE_NOT_ASKED = 'the driver does not ask for merges'

/** The work is done up to the merge, and the merge is a step for somebody else. */
export const waitsForMerge = ({ state, held }: { state: WorkState; held?: string }): boolean => state === 'merge_ready' && held === MERGE_NOT_ASKED

/** How long work may stand still before it counts as stalled: a wait for somebody else's merge is no stall for a day. */
export const stallMinutesOf = (work: { state: WorkState; held?: string }, stallMinutes: number): number =>
  waitsForMerge(work) ? Math.max(stallMinutes, MERGE_WAIT_LONG_MINUTES) : stallMinutes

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
function stepFacts(rule: RuleId, { git, pr, review, files }: SessionFacts): unknown[] {
  const tip = git?.tip
  const pull = pr && pr !== 'none' ? pr : null
  switch (rule) {
    case 'push':
      return [tip, git?.upstream]
    case 'open-pr':
      return [tip, pull?.number]
    case 'resolve-conflict':
    case 'fix-ci':
    case 'fix-review':
    case 'undraft':
      return [pull?.number, pull?.head]
    case 'run-review': {
      // After a clean review of only a part, the whole pull request is asked for: another request than the first.
      const asksForWhole = review !== null && review !== 'none' && review.head === pull?.head && review.verdict === 'clean'
      return [pull?.number, pull?.head, ...(asksForWhole ? ['whole'] : [])]
    }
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
  held?: Held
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
  const exit = step.rule === 'exit-routine'
  const verify = exit && settings.verifyRetirement
  const max = exit && !verify ? 1 : settings.maxNudgesPerFacts
  const refused = refusedInRow(live, isSame)
  if (refused.count >= MAX_REFUSED_IN_ROW && now - refused.lastAt < DAY_MS) {
    return { sent, max, capped: { rule: 'send-refused', reason: `Orca refused ${refused.count} messages about this step in a row` } }
  }
  // The owner can clear a specific receipt. A marker alone gives no permission to retry.
  if (step.exitAsked && verify && !all.some((n) => n.rule === step.rule && n.progressKey === step.progressKey && (n.result === 'sent' || n.result === 'unknown'))) {
    return { sent, max, held: { guard: 'exit-asked', reason: 'the cleanup request has no matching delivery record' } }
  }
  if (step.exitAsked && !verify) return { sent, max, held: { guard: 'exit-asked', reason: 'the exit routine was already asked for' } }
  const today = countedNudges(record).filter((n) => now - n.at < DAY_MS).length
  const dayText = `${today} nudges went to this session in 24 hours (limit ${settings.maxNudgesPerDay})`
  const dayReached = today >= settings.maxNudgesPerDay
  if (exit && !verify) return { sent, max, ...(dayReached ? { held: { guard: 'daily-limit' as const, reason: dayText } } : {}) }
  // Whichever message it was: the owner is not told an hour later that the step brought no change.
  if (same.some((n) => n.result === 'unknown')) {
    return { sent, max, uncertain: true, held: { guard: 'uncertain', reason: 'it is not known whether the last message about this step arrived, so it is not sent again until the work moves' } }
  }
  const sinceLast = now - Math.max(...same.map((n) => n.at), -Infinity)
  if (sinceLast <= settings.renudgeMinutes * MINUTE_MS) {
    return { sent, max, held: { guard: 'renudge-time', reason: `last nudge ${Math.max(0, Math.floor(sinceLast / MINUTE_MS))} of ${settings.renudgeMinutes} minutes ago` } }
  }
  if (sent >= max) return { sent, max, capped: { rule: 'nudge-cap', reason: `${sent} nudges for the same step brought no change` } }
  return dayReached ? { sent, max, capped: { rule: 'nudge-cap', reason: dayText, daily: true } } : { sent, max }
}

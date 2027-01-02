/**
 * The rule table of the session driver (docs/session-driver.md, section 4): from the facts about one
 * session and its work to the one state that holds and the step it calls for, before the guards. The
 * rules are checked in the order of the table; the first that holds gives the state. A fact that was
 * not read is never taken as met, as "none" or as passed.
 */
import type {
  ChatReading,
  Criterion,
  CriterionKind,
  CriterionResult,
  DriverRecord,
  DriverSettings,
  GateFailure,
  GatesFact,
  GitFact,
  OpenMerge,
  PrFact,
  RoundCap,
  ProjectPolicy,
  RuleId,
  ReviewFact,
  ReviewStanding,
  RoleFact,
  SessionFact,
  SessionFacts,
  SessionIdentity,
  WorkItem,
  WorkState
} from './driver-types'
import { DOUBLE_HOLD_TEXT, type DoubleHold, type SiblingListing } from './driver-listed-twice'
import type { ForgePart, PinFact } from './driver-forge-types'
import { isPaused } from './session-driver-guards'
import type { BesideSupervisor } from './driver-supervisor'
import type { WorktreeMerge } from './session-driver-merge'
import {
  commitStep,
  continueStep,
  exitRoutineStep,
  fixCiStep,
  fixGatesStep,
  fixReviewStep,
  interruptedStep,
  mergeStep,
  openPrStep,
  pushStep,
  resolveConflictStep,
  runReviewStep,
  undraftStep,
  type NudgeStep
} from './session-driver-nudges'
import { newsAbout, type Verdict } from './session-driver-verdict'
import { chatReading, wordRules } from './session-driver-words'
import { blockedMerge, checkUnread, couldNotRun, findingsStand, isInIntegration, landedElsewhere, restsOnWholeReview, forgeSilence, maybeDeletedAtMerge, mergeCoverage, nameList, pullUnread, quoteName, quotedNames, remoteBranch, shortSha, targetsOtherBase, tipInBase, undecidedMerge, oneLine, unreadRemote } from './work-item'

export { newsAbout } from './session-driver-verdict'
export type { Verdict } from './session-driver-verdict'
export { offersDueStep } from './session-driver-words'

export interface Context {
  input: DecideInput
  work: WorkItem | null
  /** Why there is no work item. */
  noWork: string
  /** The work the record keeps although this pass has none to decide on. */
  undriven?: WorkItem
  criteria: CriterionResult[]
  /** The checks the merge went ahead without. Nothing is due for them any more; they are reported. */
  unverified: CriterionKind[]
  /** The merges without all their checks that the owner has not acknowledged, of this work and of the branches the session left. */
  unacknowledged: OpenMerge[]
  /** Those, and the ones other sessions made in this worktree. While there is one, nobody is asked to close out. */
  mergesInWorktree: WorktreeMerge[]
  interrupted: boolean
  failedGateTips: string[]
  failedCiHeads: string[]
  failedReviewHeads: string[]
  /** The cap an earlier pass ran into and that still holds. */
  roundCap?: RoundCap
}

/** The context once git was read and the session has a work item. */
export interface WorkContext extends Context {
  work: WorkItem
  git: GitFact
}

export interface DecideInput {
  record: DriverRecord | null
  identity: SessionIdentity
  facts: SessionFacts
  policy: ProjectPolicy | null
  settings: DriverSettings
  now: number
  ownerCriteria?: readonly Criterion[]
  /** Merges other sessions made in the same worktree that wait for the owner: closing out may remove what the owner wants to look at. */
  worktreeMerges?: readonly WorktreeMerge[]
  /** Label of the session in the same worktree that carries the work. This one is then not driven. */
  shadowedBy?: string
}

/**
 * The label of the session that carries this one's work, or undefined. A session that is gone gives its
 * work up only to one that is on the same branch; when git was not read on it, that is not known.
 */
export const carriedBy = ({ shadowedBy, facts: { session, git, worktreeOn } }: DecideInput): string | undefined =>
  session.present || (git && worktreeOn === undefined) ? shadowedBy : undefined

const PR_KINDS: readonly CriterionKind[] = ['pr-open', 'ci-green', 'review-clean', 'pr-merged']
const MERGE_KINDS: readonly CriterionKind[] = ['pr-merged', 'merged-to-base']
/** A merge cannot be taken back, so a file and the owner's word come before it like any check. */
const BEFORE_MERGE: readonly CriterionKind[] = ['committed', 'pushed', 'gates-pass', 'pr-open', 'ci-green', 'review-clean', 'file-exists', 'owner-accepted']

const wants = (ctx: Context, kind: CriterionKind): boolean => ctx.criteria.some((c) => c.kind === kind)
/** The criteria something is still to be done for: not met, and no check a merge went ahead without. */
const openCriteria = (ctx: Context): CriterionResult[] => ctx.criteria.filter((c) => c.status !== 'met' && !ctx.unverified.includes(c.kind))
/** The work has this criterion and something is still to be done for it. */
const lacks = (ctx: Context, kind: CriterionKind): boolean => openCriteria(ctx).some((c) => c.kind === kind)

const nudge = (state: WorkState, rule: RuleId, reason: string, step: NudgeStep): Verdict => ({
  state,
  rule,
  reason,
  next: step.short,
  due: { kind: 'nudge', step }
})

const factsUnknown = (reason: string, unread?: ForgePart): Verdict => ({ state: 'unknown', rule: 'facts-unknown', reason, ...(unread ? { unread } : {}) })
const unverifiable = (newsKey: string, reason: string, next: string, alarm = 'criterion-unverifiable'): Verdict => ({
  state: 'blocked',
  rule: 'unverifiable',
  reason,
  next,
  alarm,
  escalate: true,
  newsKey
})
const capped = (cap: RoundCap): Verdict => ({
  state: 'blocked',
  rule: 'round-cap',
  reason: cap.reason,
  next: 'decide how to go on',
  alarm: 'round-cap',
  escalate: true,
  cap,
  newsKey: `round-cap:${cap.rule}:${cap.tip}`
})
const roundCap = (ctx: WorkContext, rule: RoundCap['rule'], reason: string): Verdict => capped({ rule, tip: ctx.git.tip, reason, at: ctx.input.now })

const MAX_PROBLEM_CHARS = 400

const gitUnknown = ({ gitProblem, pinProblem }: SessionFacts & PinFact): Verdict => factsUnknown(pinProblem ? `Nothing is done here: ${oneLine(pinProblem, MAX_PROBLEM_CHARS)}.` : gitProblem ? `Git was not read: ${oneLine(gitProblem, MAX_PROBLEM_CHARS)}.` : 'Git could not be read in the worktree.')

/** A file under a git filter may have changed. No step is asked for on a tree nobody knows. */
const treeUnknown = (reason: string): Verdict => factsUnknown(`It is not known whether the worktree is clean: ${oneLine(reason, MAX_PROBLEM_CHARS)}.`)

/** The merges that wait for the owner: the oldest, and how many more. */
function mergesText([first, ...more]: readonly OpenMerge[]): string {
  const rest = more.length > 0 ? ` (and ${more.length} more such ${more.length === 1 ? 'merge' : 'merges'})` : ''
  return `PR #${first.pr} of ${quoteName(first.branch)} was merged without ${first.unverified.join(', ')}${rest}`
}

/** Merges only other sessions made: this one waits for the owner's word on them, which is given on their rows. */
export const waitsOnMergeOfOthers = ({ unacknowledged, mergesInWorktree }: Pick<Context, 'unacknowledged' | 'mergesInWorktree'>): boolean => unacknowledged.length === 0 && mergesInWorktree.length > 0

/** Rule 5a. */
function unacknowledgedMerge(ctx: Context): Verdict {
  const reason = `${mergesText(ctx.mergesInWorktree)}, and the owner has not acknowledged that.`
  if (!waitsOnMergeOfOthers(ctx)) return { state: 'merged', rule: 'merged-unverified', reason, next: 'acknowledge the merge in the Driver tab' }
  // One is enough: when its merges are acknowledged, the next one is named.
  const [{ session = '' }] = ctx.mergesInWorktree
  const by = quoteName(session, 80)
  return { state: 'merged', rule: 'merged-unverified', reason: `${reason} The merge is of session ${by}, and this session closes out after it.`, next: `acknowledge the merge at session ${by} in the Driver tab` }
}

/** States in which a session shows something of its own over finished work. */
const OVER_FINISHED: ReadonlySet<WorkState> = new Set<WorkState>(['needs_owner', 'blocked', 'working'])

/** What the stored criteria say of work whose session showed something else at the last pass. */
function finishedUnder({ state, criteria, unverified = [] }: DriverRecord): 'merged' | 'done' | null {
  if (!OVER_FINISHED.has(state) || criteria.length === 0) return null
  if (criteria.some((c) => c.status !== 'met' && !unverified.includes(c.kind))) return null
  return criteria.some((c) => MERGE_KINDS.includes(c.kind)) ? 'merged' : 'done'
}

/**
 * How the work stood at this tip when it was finished and nothing has been read since that says otherwise.
 * A pass that did not read what the work needs of the forge decided nothing about that.
 */
function finishedBefore(record: DriverRecord | null, tip: string | undefined): 'merged' | 'done' | null {
  const { finished, held } = record?.unread ?? {}
  if (finished && record?.unread?.tip === tip) return finished
  const [state, at] = held ? [held.from, held.fromTip] : [record?.state, record?.lastTip]
  if (at !== tip) return null
  if (state === 'merged' || state === 'done') return state
  return record && !record.unread ? finishedUnder(record) : null
}

/** Rule 3a. The session and its worktree are gone: what was finished then stays as it was, and there is nothing left to read. */
function goneForGood({ input: { record, facts }, unacknowledged }: Context): Verdict | null {
  // The folder is gone, with the session or after it: a worktree retired once its work merged. A session still listed has nothing to read either.
  if (!facts.folderGone && (!facts.worktreeGone || facts.session.present)) return null
  // Work that was not driven for want of usable criteria is nothing left behind when it was finished before that.
  if (record?.state === 'unmanaged' && (!record.work || record.previous === 'merged' || record.previous === 'done')) return { state: 'unmanaged', rule: 'no-work', reason: facts.session.present ? 'The worktree is gone.' : 'The session and its worktree are gone.' }
  // Removed from the disk and from Orca: there is nothing to read and nobody to ask. What was not finished is not called unknown.
  // A session that is gone with work the record knows of is left as it is: that work may have been lost, and it is told.
  if (facts.folderGone && facts.worktreeUnlisted && (facts.session.present || !record?.work) && !finishedBefore(record, record?.lastTip)) return { state: 'unmanaged', rule: 'no-work', reason: 'The worktree was removed in Orca and nothing is left to read.' }
  if (!finishedBefore(record, record?.lastTip)) return null
  const missing = unacknowledged.length > 0 ? `, and ${mergesText(unacknowledged)}` : ''
  return { state: 'done', rule: 'done', reason: `${facts.session.present ? 'The worktree is gone' : 'The session and its worktree are gone'}${missing}.` }
}

/** What no pull request can account for once the worktree is on another branch. */
const NOT_BY_MERGE: readonly CriterionKind[] = ['committed', 'file-exists', 'owner-accepted']

/** What the forge did not say about the work of a session whose worktree moved, when that decides whether the work is finished; else null. */
function mergeUnread(ctx: Context, work: WorkItem): Verdict | null {
  const { facts } = ctx.input
  const { git, pr, prSource } = facts
  if (!git) return prSource === 'error' ? pullNotKnown(facts) : null
  const isKnownOpen = pr !== null && (pr === 'none' || !pr.merged)
  if (isKnownOpen || NOT_BY_MERGE.some((kind) => lacks(ctx, kind))) return null
  const unread = unreadFact({ ...ctx, git, work })
  return unread?.unread ? unread : null
}

/** Rules 3a and 3b, for a session that is gone and whose worktree somebody took to another branch: its work stays what it was. */
function worktreeMoved(ctx: Context): Verdict | null {
  const { input: { record, facts }, work, unacknowledged } = ctx
  const { worktreeOn: on } = facts
  if (on === undefined || !work) return null
  const where = `The session is gone, and the worktree is now on ${on === '' ? 'no branch' : `another branch (${quoteName(on)})`}`
  const prior = finishedBefore(record, record?.lastTip)
  const detachedMerge = on === '' && prior !== 'done' && ctx.input.settings.verifyRetirement &&
    (prior === 'merged' || (work.retirementTip && work.retirementTip === record?.lastTip) ||
      (isFinished(ctx) && MERGE_KINDS.some((kind) => wants(ctx, kind))))
  if (detachedMerge) {
    return pausedRule(ctx) ?? {
      state: 'blocked', rule: 'exit-routine', reason: `${where}. Cleanup is unverified.`,
      next: 'inspect the detached worktree before cleanup', escalate: true, newsKey: newsAbout('detached-retirement', work, facts.git)
    }
  }
  if (prior) return { state: 'done', rule: 'done', reason: `${where}${unacknowledged.length > 0 ? `, and ${mergesText(unacknowledged)}` : ''}.` }
  if (isPaused(facts.holds)) return null
  const finished = facts.git && finishedRules({ ...ctx, git: facts.git, work })
  if (finished) return { ...finished, reason: `${where}. ${finished.reason}` }
  const unread = mergeUnread(ctx, work)
  if (unread) return factsUnknown(`${where}, and it is not known whether its work on ${quoteName(work.branch)} is finished. ${unread.reason}`, unread.unread)
  const tip = record?.lastTip
  return {
    state: 'session_lost',
    rule: 'session-lost',
    reason: `${where}. Its work on ${quoteName(work.branch)} was not finished, and what became of changes that were not committed cannot be told.`,
    next: 'look for its changes in the worktree',
    escalate: true,
    newsKey: newsAbout('session-lost', work, tip === undefined ? null : { tip })
  }
}

/** The worktree's work stays with a session that is held and that Orca lists twice: this one shows the hold. */
function heldWithDouble(held: DoubleHold): Verdict {
  const reason = DOUBLE_HOLD_TEXT[held]
  if (held === 'paused') return { state: 'paused', rule: 'paused', reason }
  if (held === 'owner-question') return { state: 'needs_owner', rule: 'owner-question', reason, next: 'answer the open question' }
  return factsUnknown(reason)
}

/** Rule 5. */
function pausedRule({ input: { facts: { holds } } }: Context): Verdict | null {
  if (!isPaused(holds)) return null
  return { state: 'paused', rule: 'paused', reason: `The ${holds.projectPaused ? 'project' : 'agent'} is paused.` }
}

/** Rules 1 to 5: sessions the driver leaves alone, and facts without which there is no work item. */
function leaveAloneRules(ctx: Context): Verdict | null {
  const { holds, git } = ctx.input.facts
  const role: RoleFact & BesideSupervisor = ctx.input.facts.role
  const leave = (rule: RuleId, reason: string): Verdict => ({ state: 'unmanaged', rule, reason })
  if (role.unknown) return leave('role', 'Mentat could not tell whether this session has a role of its own.')
  if (role.supervisor) return leave('role', role.besideSupervisor ? "This session is in the supervisor's worktree, where the driver leaves every session alone." : 'This is the supervisor session.')
  if (role.question) return leave('role', 'This is a question session Mentat started.')
  if (role.briefing) return leave('role', 'This is a briefing agent session.')
  if (holds.projectExcluded) return leave('role', 'The project is excluded.')
  if (ctx.input.facts.noRepository) return leave('no-work', 'There is no work item: Orca names no repository for this session.')
  const carrier = carriedBy(ctx.input)
  const { doubleHeld }: SessionFact & SiblingListing = ctx.input.facts.session
  if (carrier !== undefined) return leave('no-work', `Another session in this worktree carries the work: ${quoteName(carrier, 80)}.`)
  if (ctx.input.settings.verifyRetirement && ctx.input.facts.worktreeGone && ctx.work?.retirementDirty) {
    return pausedRule(ctx) ?? {
      state: 'session_lost', rule: 'session-lost', reason: 'The merged worktree disappeared with uncommitted changes at the last check.',
      next: 'look for the lost edits', escalate: true, newsKey: newsAbout('lost-edits', ctx.work, git)
    }
  }
  if (ctx.input.facts.retirementProblem) {
    return pausedRule(ctx) ?? {
      state: 'blocked', rule: 'session-lost', reason: ctx.input.facts.retirementProblem, next: 'verify the branch and its registration in Orca',
      escalate: true, newsKey: newsAbout('retirement', ctx.work, git)
    }
  }
  const moved = worktreeMoved(ctx)
  if (moved) return moved
  // A pause is known whatever git says: what cannot be read is no news while the owner wants nothing done.
  if (!git && ctx.input.facts.worktreeOn === undefined) return goneForGood(ctx) ?? pausedRule(ctx) ?? gitUnknown(ctx.input.facts)
  if (!ctx.work && doubleHeld) return heldWithDouble(doubleHeld)
  if (!ctx.work) return leave('no-work', ctx.undriven ? `The work on ${quoteName(ctx.undriven.branch)} is not driven: ${ctx.noWork}.` : `There is no work item: ${ctx.noWork}.`)
  return pausedRule(ctx)
}

/** Rules 5a to 7, before the holds. */
function finishedRules(ctx: WorkContext): Verdict | null {
  if (!isFinished(ctx)) return null
  const { present } = ctx.input.facts.session
  if (present && ctx.mergesInWorktree.length > 0) {
    return unacknowledgedMerge(ctx)
  }
  const merged = MERGE_KINDS.some((kind) => wants(ctx, kind))
  if (merged && ctx.input.settings.verifyRetirement && ctx.input.facts.worktreeOn === undefined && !ctx.input.facts.worktreeGone) {
    const gone = goneText(ctx.input.facts.session)
    if (gone) return {
      state: 'blocked', rule: 'exit-routine', reason: `${gone} and the merged worktree remains.`,
      next: 'verify the worktree and finish cleanup', escalate: true, newsKey: newsAbout('cleanup', ctx.work, ctx.git)
    }
  }
  if (present && merged) {
    // The exit routine may remove the worktree.
    if (ctx.git.treeUnknown !== undefined) return treeUnknown(ctx.git.treeUnknown)
    return nudge('merged', 'exit-routine', `The work is merged${ctx.unverified.length > 0 ? ` without ${ctx.unverified.join(', ')}` : ''} and its session is still open.`, exitRoutineStep(ctx.git.tip))
  }
  const reason = ctx.unverified.length > 0 ? `The work is merged, without ${ctx.unverified.join(', ')}.` : 'Every completion criterion is met.'
  return { state: 'done', rule: 'done', reason }
}

/** Nothing is left to do for any criterion. */
const isFinished = (ctx: Context): boolean => ctx.criteria.length > 0 && openCriteria(ctx).length === 0

/** Why the fact behind an open criterion was not read, or null when it was, or when nobody can ever read it (no forge set up, no CI). */
function unreadFact(ctx: WorkContext): Verdict | null {
  // The pipeline for one criterion says whether it waits for a fact.
  const verdicts = openCriteria(ctx).map((c) => pipelineRules({ ...ctx, criteria: [c] }))
  const unread = verdicts.find((v) => v.rule === 'facts-unknown')
  if (unread) return unread
  // A session that is there gets the merge step all the same; of one that is gone nobody says that its work is not in.
  return lacks(ctx, 'merged-to-base') && pullUnread(ctx.input.facts) ? pullNotKnown(ctx.input.facts) : null
}

/** How a session that is gone or cannot be reached is named, or null when it is there. */
function goneText({ present, reachable }: SessionFacts['session']): string | null {
  if (present && reachable) return null
  return present ? 'The session cannot be reached' : 'Orca no longer lists the session'
}

/** Rules 8 and 8a. Work is called unfinished only when something is known to be missing. */
function lostRule(ctx: WorkContext): Verdict | null {
  const gone = goneText(ctx.input.facts.session)
  if (gone === null) return null
  const isUnfinished = openCriteria(ctx).some((c) => c.status === 'unmet')
  const unread = isUnfinished ? null : unreadFact(ctx)
  if (unread) return factsUnknown(`${gone}, and it is not known whether its work is finished. ${unread.reason}`, unread.unread)
  const reason = isUnfinished ? `${gone} and its work is unfinished.` : `${gone}, and it is not known whether its work is finished.`
  return { state: 'session_lost', rule: 'session-lost', reason, next: 'resume or replace the session', escalate: true, newsKey: newsAbout('session-lost', ctx.work, ctx.git) }
}

/** Rules 9 to 12 and 14: what keeps every nudge back, whatever the work needs. `pipeline` is what the work itself needs. */
function sessionRules(ctx: WorkContext, pipeline: Verdict | null, { isFinished = false } = {}): Verdict | null {
  const { holds, session } = ctx.input.facts
  if (session.permissionWait === true || session.status === 'waiting') {
    return { state: 'needs_owner', rule: 'permission-wait', reason: 'The session waits on a prompt only a person may answer.', next: 'answer the prompt in the session' }
  }
  if (holds.ownerQuestionOpen) {
    return { state: 'needs_owner', rule: 'owner-question', reason: 'An owner question from this session is open.', next: 'answer the open question' }
  }
  if (session.status === 'working') return { state: 'working', rule: 'working', reason: 'The agent is in a turn.' }
  return wordRules(ctx, pipeline, isFinished)
}

/**
 * What the session shows over finished work. A prompt, an open owner question and a reported blocker (Orca's
 * own status, or the line "BLOCKED: ...") always do. A
 * running turn does over `done`, while merged work is not shown as working on its exit routine. A mere
 * question in the last message holds only the exit routine: "Want me to do more?" must not keep finished
 * work on the list. A session that is gone or cannot be reached shows nothing over `done`.
 */
function finishedSession(ctx: WorkContext, verdict: Verdict, state: WorkState): Verdict | null {
  const isDone = state === 'done'
  if (isDone && goneText(ctx.input.facts.session) !== null) return null
  const held = sessionRules(ctx, verdict, { isFinished: true })
  if (held?.rule === 'working' && !isDone) return null
  if (held?.rule === 'asked-owner' && (isDone || ctx.mergesInWorktree.length > 0)) return null
  return held
}

/**
 * Rule 13. Work code has no step for stays escalated: a cut-off turn is no reason to push on past a cap.
 * Nor is it one while the state of the work is not known: something nobody read may have stopped it.
 */
function interruptedRule(ctx: WorkContext, pipeline: Verdict): Verdict | null {
  if (!ctx.interrupted || pipeline.escalate || pipeline.rule === 'facts-unknown') return null
  const { due } = pipeline
  const step = due?.kind === 'nudge' ? due.step : null
  return { ...nudge('interrupted', 'interrupted', "The agent's last turn was cut off.", interruptedStep(step)), ...(step ? { then: pipeline.rule } : {}) }
}

/** Rule 18a: the worker cannot fix a gate that did not start, so it is no fix round. */
function brokenGates({ work, git }: WorkContext, broken: readonly GateFailure[], tip: string): Verdict {
  const line = broken[0].logTail.split(/\r?\n/).filter((l) => l.trim()).pop() ?? ''
  const why = line ? `: ${quoteName(line.trim(), 160)}` : ''
  const reason = `Gate ${quotedNames(broken.map((f) => f.id))} could not be run on ${shortSha(tip)}${why}.`
  return unverifiable(newsAbout('gate-broken', work, git, broken.map((f) => f.id).sort()), reason, 'fix the gate command or the machine', 'gate-broken')
}

/** Rule 15. */
const commitVerdict = ({ dirty, untracked }: GitFact): Verdict =>
  nudge('needs_commit', 'commit', `The worktree has ${dirty} modified and ${untracked} untracked files.`, commitStep())

/** Why the gates of this work cannot be judged at all, or not now. */
function gatePlanProblem(ctx: WorkContext, gates: GatesFact | null): Verdict | null {
  const about = (what: string): string => newsAbout(what, ctx.work, ctx.git)
  if (gates && !gates.configured) return unverifiable(about('no-gates'), 'The project has no quality gates, so gates-pass cannot be checked.', 'define gates or drop the criterion', 'no-gates')
  if (gates && !gates.approved) return unverifiable(about('gates-unapproved'), 'The gate definitions are not the ones the owner approved.', 'approve the project rules', 'gates-unapproved')
  const waiting = !gates || gates.due.length + gates.failing.length > 0
  if (!ctx.input.settings.runGates && waiting) return unverifiable(about('gate-runs-off'), 'Gate runs are turned off, so gates-pass cannot be checked.', 'turn gate runs on or drop the criterion')
  return gates ? null : factsUnknown('The gate plan could not be read.')
}

/** Rule 19: start the gates that a run can settle. A diff guard without a merge base is not one of them. */
function runGatesRule(gates: GatesFact, ids: readonly string[]): Verdict {
  const state = { state: 'gates_due', rule: 'run-gates' } as const
  if (ids.length === 0) {
    const names = quotedNames(gates.noMergeBase ?? [])
    return { ...state, reason: `Gate ${names} waits: the merge base with the base branch is not known.`, next: 'make the base branch readable in the worktree', wait: 'merge-base' }
  }
  return {
    ...state,
    reason: `Required gates have not run on ${shortSha(gates.tip)}.`,
    next: `run the gates: ${quotedNames(ids)}`,
    due: { kind: 'run-gates', gates: [...ids], tip: gates.tip }
  }
}

/** Rules 16 to 19. A receipt that is there counts, also when gate runs are off now. Gates need a clean tree. */
function gateRules(ctx: WorkContext): Verdict | null {
  if (!lacks(ctx, 'gates-pass')) return null
  const { gates } = ctx.input.facts
  const problem = gatePlanProblem(ctx, gates)
  if (problem || !gates) return problem
  if (gates.running) return { state: 'gates_running', rule: 'gates-running', reason: 'A gate run for this work is in progress.' }
  if (gates.tip !== ctx.git.tip) return factsUnknown('The gate plan is for another commit than the tip.')
  const dirty = ctx.git.dirty + ctx.git.untracked > 0
  const runnable = (ids: readonly string[] = []): string[] => ids.filter((id) => !gates.noMergeBase?.includes(id))
  const failed = gates.failing.filter((f) => !couldNotRun(f))
  // A gate that could not be run gets its next try before the worker is asked to fix the others.
  const retry = runnable(gates.retryDue)
  if (failed.length > 0 && retry.length > 0 && !dirty) return runGatesRule(gates, retry)
  if (failed.length > 0) return failedGates(ctx, failed)
  const broken = gates.failing.filter(couldNotRun)
  if (broken.length > 0 && retry.length === 0) return brokenGates(ctx, broken, gates.tip)
  return dirty ? commitVerdict(ctx.git) : runGatesRule(gates, runnable(gates.due))
}

/** Rule 18. */
function failedGates(ctx: WorkContext, failed: readonly GateFailure[]): Verdict {
  const { maxGateRounds } = ctx.input.settings
  const rounds = ctx.failedGateTips.length
  const names = quotedNames(failed.map((f) => f.id))
  if (rounds > maxGateRounds) return roundCap(ctx, 'fix-gates', `Required gates failed on ${rounds} commits (limit ${maxGateRounds}), last: ${names}.`)
  return nudge('gates_failed', 'fix-gates', `Required gates failed on ${shortSha(ctx.git.tip)}: ${names}.`, fixGatesStep(failed))
}

/** Rule 22a: a new pull request may only be asked for when the facts show commits the merge lacks. */
const coverageUnknown = (pr: PrFact): Verdict =>
  factsUnknown(`PR #${pr.number} is merged at ${shortSha(pr.head)}, and it is not known whether that has the tip of the branch.`)

/** Rule 24a: a pull request into another branch does not deliver this work, whether it is open or merged. */
function baseMismatch(pr: PrFact, { work, git }: WorkContext): Verdict {
  const verb = pr.merged ? 'was merged into' : 'targets'
  return {
    state: 'blocked',
    rule: 'pr-base-mismatch',
    reason: `PR #${pr.number} ${verb} ${quoteName(pr.base)}, and the base of this work is ${quoteName(work.base)}.`,
    next: 'decide where the work goes: change the base of the pull request or the project rules',
    alarm: 'pr-base-mismatch',
    escalate: true,
    newsKey: newsAbout('pr-base-mismatch', work, git, pr.number, pr.base, work.base, pr.merged)
  }
}

/** Rule 24a before a push is asked for: the remote branch may have been deleted at that merge. */
function mergedElsewhere(ctx: WorkContext): Verdict | null {
  const { pr } = ctx.input.facts
  if (!pr || pr === 'none' || !pr.merged || !PR_KINDS.some((kind) => wants(ctx, kind))) return null
  return targetsOtherBase(pr, ctx.work, ctx.input.facts.git) ? baseMismatch(pr, ctx) : null
}

/** Rule 20. */
function pushRule(ctx: WorkContext): Verdict | null {
  if (!lacks(ctx, 'pushed')) return null
  const { name, ahead } = remoteBranch(ctx.git, ctx.work)
  if (maybeDeletedAtMerge(ctx.input.facts, ctx.work)) {
    const { pr } = ctx.input.facts
    return pr && pr !== 'none' ? coverageUnknown(pr) : factsUnknown('The remote branch is gone and the forge could not be read.', 'pr')
  }
  const unread = unreadRemote(ctx.git)
  if (unread !== null) {
    // Without the tip: where the branch goes is told of once, however many commits follow.
    const { kind, remote } = unread.about
    return unverifiable(`${kind}:${ctx.work.key}:${remote}`, `Pushed cannot be checked: ${unread.reason}.`, unread.next)
  }
  const lacking = name === null ? `The branch ${quoteName(ctx.git.branch)} is not on origin.` : `The remote branch ${quoteName(name)} no longer exists.`
  return nudge('needs_push', 'push', ahead === null ? lacking : `${ahead} commits are not on ${quoteName(name ?? '')}.`, pushStep(ctx.git.branch))
}

/** Rules 27 to 29. */
function ciRules(ctx: WorkContext, pr: PrFact): Verdict | null {
  if (!lacks(ctx, 'ci-green')) return null
  const { maxCiRounds } = ctx.input.settings
  const where = `PR #${pr.number} at ${shortSha(pr.head)}`
  if (pr.ci === 'pending') {
    const blocked = blockedMerge(pr, where)
    return { state: 'ci_pending', rule: 'wait-ci', reason: `${blocked ?? `CI is running on ${where}`}.`, wait: blocked ? 'blocked' : 'ci' }
  }
  if (pr.ci === 'failure') {
    const rounds = ctx.failedCiHeads.length
    if (rounds > maxCiRounds) return roundCap(ctx, 'fix-ci', `CI failed on ${rounds} heads (limit ${maxCiRounds}), the last in PR #${pr.number}.`)
    return nudge('ci_failed', 'fix-ci', `CI failed on ${where}.`, fixCiStep(pr))
  }
  if (pr.ci === 'none') return unverifiable(newsAbout('no-ci', ctx.work, ctx.git, pr.number, pr.head), `${where} has no CI, so ci-green cannot be checked.`, 'set up CI or drop the criterion')
  return factsUnknown(`${undecidedMerge(pr, where) ?? `The CI state of ${where} could not be read`}.`, checkUnread('ci-green', ctx.input.facts) ? 'ci' : undefined)
}

/** Rules 30 to 32. */
/** A Critical or High finding in the last whole round or in a delta review: fix it while delta reviews are left, else the owner decides. */
function blockingAfterCap(ctx: WorkContext, pr: PrFact, review: ReviewFact, standing: ReviewStanding): Verdict {
  const { deltaNumber, deltaCap } = standing
  if (standing.stage === 'delta' && deltaNumber !== undefined && deltaCap !== undefined && deltaNumber >= deltaCap) {
    const found = standing.finding ? ` The finding, as the reviewer wrote it: ${quoteName(standing.finding, 320)}.` : ''
    const reason = `Delta review ${deltaNumber} of ${deltaCap} on PR #${pr.number} still has a finding that blocks, in a file the delta changed or in a place that could not be told.${found} Whether it can occur in the shipped program is not known to the driver. The owner decides: merge and file it as a follow-up, fix it and review once more, or hold the pull request.`
    return { state: 'needs_owner', rule: 'delta-cap', reason, next: 'decide whether to merge, fix and review once more, or hold', alarm: 'delta-cap', escalate: true, newsKey: newsAbout('delta-cap', ctx.work, ctx.git, pr.number, review.head) }
  }
  // Whole rounds past the cap are not the process's own (the tool reviews deltas then), so the heads that failed are bounded too. A delta has its own count.
  const heads = ctx.failedReviewHeads.length
  if (standing.stage === 'at-cap' && heads >= standing.wholeCap + standing.deltaCap) return roundCap(ctx, 'fix-review', `The reviews of ${heads} heads had findings (limit ${standing.wholeCap + standing.deltaCap}), the last in PR #${pr.number}.`)
  return nudge('review_findings', 'fix-review', `The review of PR #${pr.number} at ${shortSha(pr.head)} has a finding that blocks at this stage.`, fixReviewStep(pr, review))
}

function reviewRules(ctx: WorkContext, pr: PrFact): Verdict | null {
  if (!lacks(ctx, 'review-clean')) return null
  const { facts, settings } = ctx.input
  const { review } = facts
  const where = `PR #${pr.number} at ${shortSha(pr.head)}`
  if (!review) {
    if (facts.reviewSource === 'unconfigured') return unverifiable(newsAbout('no-review-tool', ctx.work, ctx.git), 'The review tool is not set up, so review-clean cannot be checked.', 'set up the review tool or drop the criterion')
    return factsUnknown('The review verdict could not be read.', 'review')
  }
  if (review === 'none' || review.head !== pr.head || review.verdict === 'error') {
    return nudge('review_due', 'run-review', `${where} has no finished review.`, runReviewStep(pr))
  }
  if (review.verdict === 'clean') {
    return { ...nudge('review_due', 'run-review', `The clean review of ${where} covers only a delta that no whole-PR review leads up to.`, runReviewStep(pr, true)), wait: 'whole-review' }
  }
  // The owner's merge rules (docs/review-process.md) cap the whole rounds and the delta reviews themselves; the cap below is for a verdict whose severities were not read.
  const { standing } = review
  if (standing && standing.stage !== 'before-cap' && standing.blocks && restsOnWholeReview(review)) return blockingAfterCap(ctx, pr, review, standing)
  // Findings that do not block, of a delta that no whole rounds lead up to: what is missing is a whole review, as after a clean one.
  if (standing && standing.stage === 'delta' && !standing.blocks && !restsOnWholeReview(review)) {
    return { ...nudge('review_due', 'run-review', `The review of ${where} covers only a delta that no whole-PR review leads up to.`, runReviewStep(pr, true)), wait: 'whole-review' }
  }
  const { maxReviewRounds } = settings
  // A verdict whose severities were read is bounded by the rounds of the process and by the heads that failed, not by the tool's own count.
  if (!standing && review.round >= maxReviewRounds) return roundCap(ctx, 'fix-review', `Review round ${review.round} of ${maxReviewRounds} on PR #${pr.number} still has findings.`)
  // The review tool counts whole reviews only.
  const heads = ctx.failedReviewHeads.length
  // Heads whose review was not fully answered also count as failed, so a verdict with severities read is bounded by the whole process, not by the whole-round cap alone.
  const headLimit = standing ? standing.wholeCap + standing.deltaCap : maxReviewRounds
  if (heads >= headLimit) return roundCap(ctx, 'fix-review', `The reviews of ${heads} heads had findings (limit ${headLimit}), the last in PR #${pr.number}.`)
  return nudge('review_findings', 'fix-review', `The review of ${where} has findings.`, fixReviewStep(pr, review))
}

const pullNotKnown = (facts: SessionFacts): Verdict => factsUnknown(facts.prFailure ? `The pull request is not known: ${forgeSilence(facts)}.` : 'The pull request could not be read from the forge.', 'pr')

/** Rules 21 to 26, which read the pull request itself, or null when it is open at the tip and has no conflict, or is not asked for. */
function pullRules(ctx: WorkContext): Verdict | null {
  if (!PR_KINDS.some((kind) => wants(ctx, kind))) return null
  const { pr, prSource } = ctx.input.facts
  if (!pr) {
    if (prSource === 'unconfigured') return unverifiable(newsAbout('no-forge', ctx.work, ctx.git), 'No forge is set up for this repository, so its pull request cannot be checked.', 'set up the forge or drop the criteria')
    return pullNotKnown(ctx.input.facts)
  }
  if (pr === 'none' && isInIntegration(ctx.input.facts)) return null
  if (pr === 'none') return nudge('needs_pr', 'open-pr', 'The branch has no pull request.', openPrStep(ctx.work.base))
  if (targetsOtherBase(pr, ctx.work, ctx.input.facts.git) && (pr.merged || !pr.closed)) return baseMismatch(pr, ctx)
  // Closed, and the work is on the base through another pull request: nothing is left to do on this one.
  if (landedElsewhere(ctx.input.facts, ctx.work)) return null
  const merge = mergeCoverage(ctx.input.facts, ctx.work)?.state
  // Merged work can no longer be reviewed, fixed or marked ready on this pull request.
  if (merge === 'covered') return null
  if (merge === 'unknown') return coverageUnknown(pr)
  if (merge === 'not-covered') {
    return nudge('needs_pr', 'open-pr', `PR #${pr.number} is merged and lacks commits of this branch, so they need a new pull request.`, openPrStep(ctx.work.base, pr))
  }
  if (pr.closed) {
    return { state: 'blocked', rule: 'pr-closed', reason: `PR #${pr.number} was closed without a merge.`, next: 'decide whether the work goes on', escalate: true, newsKey: newsAbout('pr-closed', ctx.work, ctx.git, pr.number) }
  }
  if (pr.head !== ctx.git.tip) {
    return { state: 'ci_pending', rule: 'wait-ci', reason: `PR #${pr.number} is at ${shortSha(pr.head)}, not at the local tip ${shortSha(ctx.git.tip)}.`, wait: 'head' }
  }
  if (pr.mergeable === 'no') return nudge('conflict', 'resolve-conflict', `PR #${pr.number} conflicts with its base.`, resolveConflictStep(pr))
  return null
}

/** Rules 27 to 33: what is read about the head of the pull request. Of a merged one only a check that was not read is still open. */
function headRules(ctx: WorkContext): Verdict | null {
  const { pr } = ctx.input.facts
  if (!pr || pr === 'none' || !PR_KINDS.some((kind) => wants(ctx, kind))) return null
  const checks = ciRules(ctx, pr) ?? reviewRules(ctx, pr)
  // A pull request closed with its work on the base is fixed, reviewed and waited for no more; only a check nobody could read is still said.
  if (landedElsewhere(ctx.input.facts, ctx.work)) return checks && (checks.rule === 'facts-unknown' || checks.rule === 'unverifiable') ? checks : null
  if (checks) return checks
  return pr.draft && !pr.merged ? nudge('pr_draft', 'undraft', `PR #${pr.number} is a draft.`, undraftStep(pr)) : null
}

/** Rule 33a: only a forge that says the pull request can be merged allows the merge nudge. */
function mergeableUnknown(pr: PrFact): Verdict {
  const reason = pr.conflictSuspected
    ? `The forge reported a conflict on PR #${pr.number} once and it is not confirmed yet.`
    : `The forge has not said whether PR #${pr.number} can be merged.`
  return { state: 'ci_pending', rule: 'wait-ci', reason, wait: 'mergeable' }
}

/** Rule 34. Null while anything before the merge is missing, a file and the acceptance (rules 35 and 36) among them. */
function mergeRule(ctx: WorkContext): Verdict | null {
  if (!MERGE_KINDS.some((kind) => lacks(ctx, kind))) return null
  if (BEFORE_MERGE.some((kind) => lacks(ctx, kind))) return null
  const { git, work } = ctx
  const inBase = tipInBase(git, work.base)
  if (!lacks(ctx, 'pr-merged') && inBase.merged === null) {
    const base = work.base ? `branch ${quoteName(work.base)}` : 'branch'
    if (!inBase.known) return unverifiable(newsAbout('base-unknown', work, git, work.base), `The base ${base} could not be compared with the tip, so merged-to-base cannot be checked.`, 'make the base branch readable or name another in the project rules')
    return factsUnknown('Whether the base branch has the tip could not be read.')
  }
  const { pr } = ctx.input.facts
  const known = PR_KINDS.some((kind) => wants(ctx, kind)) && pr && pr !== 'none' ? pr : null
  if (known && known.mergeable !== 'yes') return mergeableUnknown(known)
  const reviewed = wants(ctx, 'review-clean')
  const reason = `Every criterion before the merge is met.${reviewed ? '' : ' No review was checked by the driver.'}`
  return nudge('merge_ready', 'merge', reason, mergeStep(known, work.base || known?.base || '', reviewed))
}

/** Rules 35 to 37. The first two also come before a merge. */
function remainingRules(ctx: WorkContext): Verdict {
  const { files } = ctx.input.facts
  const wanted = ctx.work.criteria.filter((c) => c.kind === 'file-exists').map((c) => c.path)
  const paths = wanted.filter((p): p is string => Boolean(p))
  const missing = paths.filter((p) => Object.hasOwn(files, p) && !files[p])
  if (missing.length > 0) return nudge('unfinished', 'continue', 'A file the work has to deliver is missing or empty.', continueStep(missing))
  if (paths.some((p) => !Object.hasOwn(files, p))) return factsUnknown('A file the work has to deliver was not looked at.')
  if (paths.length < wanted.length) return unverifiable(newsAbout('file-unnamed', ctx.work, ctx.git), 'A file-exists criterion names no file.', 'name the file or drop the criterion')
  const open = openCriteria(ctx)
  // A merge that is still open waits for the acceptance.
  const isBeforeMerge = open.some((c) => MERGE_KINDS.includes(c.kind))
  if (lacks(ctx, 'owner-accepted') && open.every((c) => c.kind === 'owner-accepted' || MERGE_KINDS.includes(c.kind))) {
    const reason = `Only the acceptance by the owner is missing${isBeforeMerge ? ' before the merge' : ''}.`
    return { state: 'needs_owner', rule: 'owner-accept', reason, next: 'accept the work in Mentat' }
  }
  const names = open.map((c) => `${c.id} ${c.kind}`)
  return { state: 'blocked', rule: 'no-rule', reason: `No rule covers what is left: ${nameList(names) || 'no criteria'}.`, escalate: true, newsKey: newsAbout('no-rule', ctx.work, ctx.git, names) }
}

/** The criterion a capped step works towards. */
const CAPPED_KIND: Record<RoundCap['rule'], CriterionKind> = { 'fix-gates': 'gates-pass', 'fix-ci': 'ci-green', 'fix-review': 'review-clean' }

/** Whether the work got past the check it was capped at: a new tip meets it, or it is no longer asked for. */
export function capIsPast(cap: RoundCap, tip: string | undefined, criteria: readonly CriterionResult[]): boolean {
  const results = criteria.filter((c) => c.kind === CAPPED_KIND[cap.rule])
  if (criteria.length === 0) return false
  return results.length === 0 || (tip !== undefined && tip !== cap.tip && results.every((c) => c.status === 'met'))
}

/**
 * The pipeline with a cap that was reached: at the same tip the work stays blocked whatever else
 * changes, and at a new one no message goes out until the check that failed is met.
 */
function cappedPipeline(ctx: WorkContext): Verdict {
  const verdict = pipelineRules(ctx)
  const { roundCap: cap } = ctx
  if (!cap || verdict.escalate) return verdict
  return ctx.git.tip === cap.tip || verdict.due?.kind === 'nudge' ? capped(cap) : verdict
}

/** Rules 15 to 37: the next step the work itself needs. */
function pipelineRules(ctx: WorkContext): Verdict {
  if (ctx.git.treeUnknown !== undefined) return treeUnknown(ctx.git.treeUnknown)
  return (
    (lacks(ctx, 'committed') ? commitVerdict(ctx.git) : gateRules(ctx)) ??
    mergedElsewhere(ctx) ??
    pushRule(ctx) ??
    pullRules(ctx) ??
    headRules(ctx) ??
    mergeRule(ctx) ??
    remainingRules(ctx)
  )
}

/** Merged work whose tree nobody knows waits for that fact: a question in the last message ("Want me to clean up?") does not make it one for the owner. */
function unsureAfterMerge({ git, work, input: { facts } }: WorkContext, verdict: Verdict | null): Verdict | null {
  const isUnsure = git.treeUnknown !== undefined && mergeCoverage(facts, work)?.state === 'covered'
  return isUnsure && verdict?.rule === 'asked-owner' ? null : verdict
}

/** The verdict, and the fix-round cap to remember, also while something else hides it. */
export interface Judged {
  verdict: Verdict
  /** The merge criterion was met before guards or session holds decided what to do. */
  retirementDue?: boolean
  roundCap?: RoundCap
  /** The rule of the step the work itself needs, whatever hides it. */
  workStep?: RuleId
  /** The work is finished while something of the forge was not read: seen in this pass, or before and nothing says otherwise. */
  finished?: 'merged' | 'done'
  /** What a chat's message was read as in this pass, which had the whole of it. */
  chatReading?: ChatReading
}

export function applyRules(ctx: Context): Judged {
  const alone = leaveAloneRules(ctx)
  const keep = ctx.roundCap ? { roundCap: ctx.roundCap } : {}
  if (alone) {
    // A pause suppresses the action, but must not erase a merge first seen during the pause.
    const pausedMerge = alone.rule === 'paused' && !!ctx.work && isFinished(ctx) && MERGE_KINDS.some((kind) => wants(ctx, kind))
    return { verdict: alone, retirementDue: alone.rule === 'exit-routine' || pausedMerge, ...keep }
  }
  const { git } = ctx.input.facts
  if (!git || !ctx.work) return { verdict: gitUnknown(ctx.input.facts), ...keep }
  const withWork: WorkContext = { ...ctx, git, work: ctx.work }
  const finished = finishedRules(withWork)
  if (finished) {
    const { state } = finished
    // An outage that is not over must not lose that the work was finished.
    const isKept = ctx.input.record?.unread !== undefined && (state === 'merged' || state === 'done')
    const retirementDue = state === 'merged' || finished.rule === 'exit-routine'
    return { verdict: finishedSession(withWork, finished, state) ?? finished, retirementDue, ...(isKept ? { finished: state } : {}), ...chatReading(withWork, finished, true) }
  }
  // The step the work needs comes first: a question may be answered only when it is about that step.
  const pipeline = cappedPipeline(withWork)
  const cap = pipeline.cap ?? ctx.roundCap
  const due = pipeline.due ? pipeline.rule : null
  const wasFinished = pipeline.unread && ctx.input.record?.work?.key === ctx.work.key ? finishedBefore(ctx.input.record, git.tip) : null
  const bySession = wasFinished ? finishedSession(withWork, pipeline, wasFinished) : unsureAfterMerge(withWork, sessionRules(withWork, pipeline))
  const verdict = lostRule(withWork) ?? bySession ?? interruptedRule(withWork, pipeline) ?? pipeline
  return { verdict, ...(due ? { workStep: due } : {}), ...(cap ? { roundCap: cap } : {}), ...(wasFinished ? { finished: wasFinished } : {}), ...chatReading(withWork, pipeline, wasFinished !== null) }
}

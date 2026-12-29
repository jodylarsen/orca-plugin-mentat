/**
 * The rule table of the session driver (docs/session-driver.md, section 4): from the facts about one
 * session and its work to the one state that holds and the step it calls for, before the guards. The
 * rules are checked in the order of the table; the first that holds gives the state. A fact that was
 * not read is never taken as met, as "none" or as passed.
 */
import type {
  Criterion,
  CriterionKind,
  CriterionResult,
  DriverRecord,
  DriverSettings,
  GateFailure,
  GitFact,
  PrFact,
  ProjectPolicy,
  RuleId,
  SessionFacts,
  SessionIdentity,
  WorkItem,
  WorkState
} from './driver-types'
import type { Due } from './session-driver-guards'
import { blockerReason, classifyLastMessage, namesNextStep } from './session-driver-messages'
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
import { allMet, couldNotRun, maybeDeletedAtMerge, mergeCoverage, nameList, quoteName, quotedNames, shortSha } from './work-item'

/** What one rule says, before the guards. */
export interface Verdict {
  state: WorkState
  rule: RuleId
  reason: string
  next?: string
  due?: Due
  /** Alarm kind that goes with the rule. */
  alarm?: string
  /** `lasting`: only once the state has lasted `stallMinutes`. */
  escalate?: 'now' | 'lasting'
}

export interface Context {
  input: DecideInput
  work: WorkItem | null
  /** Why there is no work item. */
  noWork: string
  criteria: CriterionResult[]
  interrupted: boolean
  failedGateTips: string[]
  failedCiHeads: string[]
}

/** The context once git was read and the session has a work item. */
interface WorkContext extends Context {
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
  /** Label of the session in the same worktree that carries the work. This one is then not driven. */
  shadowedBy?: string
}

const PR_KINDS: readonly CriterionKind[] = ['pr-open', 'ci-green', 'review-clean', 'pr-merged']
const MERGE_KINDS: readonly CriterionKind[] = ['pr-merged', 'merged-to-base']
const BEFORE_MERGE: readonly CriterionKind[] = ['committed', 'pushed', 'gates-pass', 'pr-open', 'ci-green', 'review-clean']

const wants = (ctx: Context, kind: CriterionKind): boolean => ctx.criteria.some((c) => c.kind === kind)
/** The work has this criterion and it is not met. */
const lacks = (ctx: Context, kind: CriterionKind): boolean => ctx.criteria.some((c) => c.kind === kind && c.status !== 'met')

const nudge = (state: WorkState, rule: RuleId, reason: string, step: NudgeStep): Verdict => ({
  state,
  rule,
  reason,
  next: step.short,
  due: { kind: 'nudge', step }
})
const factsUnknown = (reason: string): Verdict => ({ state: 'unknown', rule: 'facts-unknown', reason, escalate: 'lasting' })
const unverifiable = (reason: string, next: string, alarm = 'criterion-unverifiable'): Verdict => ({
  state: 'blocked',
  rule: 'unverifiable',
  reason,
  next,
  alarm,
  escalate: 'now'
})
const roundCap = (reason: string): Verdict => ({
  state: 'blocked',
  rule: 'round-cap',
  reason,
  next: 'decide how to go on',
  alarm: 'round-cap',
  escalate: 'now'
})

/** Rules 1 to 5: sessions the driver leaves alone, and facts without which there is no work item. */
function leaveAloneRules(ctx: Context): Verdict | null {
  const { role, holds, git } = ctx.input.facts
  const leave = (rule: RuleId, reason: string): Verdict => ({ state: 'unmanaged', rule, reason })
  if (role.unknown) return leave('role', 'Mentat could not tell whether this session has a role of its own.')
  if (role.supervisor) return leave('role', 'This is the supervisor session.')
  if (role.question) return leave('role', 'This is a question session Mentat started.')
  if (role.briefing) return leave('role', 'This is a briefing agent session.')
  if (holds.projectExcluded) return leave('role', 'The project is excluded.')
  const { shadowedBy } = ctx.input
  if (shadowedBy !== undefined) return leave('no-work', `Another session in this worktree carries the work: ${quoteName(shadowedBy, 80)}.`)
  if (!git) return factsUnknown('Git could not be read in the worktree.')
  if (!ctx.work) return leave('no-work', `There is no work item: ${ctx.noWork}.`)
  if (holds.projectPaused) return { state: 'paused', rule: 'paused', reason: 'The project is paused.' }
  if (holds.agentPaused) return { state: 'paused', rule: 'paused', reason: 'The agent is paused.' }
  return null
}

/** Rules 6 and 7. */
function finishedRules(ctx: WorkContext): Verdict | null {
  if (!allMet(ctx.criteria)) return null
  const merged = MERGE_KINDS.some((kind) => wants(ctx, kind))
  if (merged && ctx.input.facts.session.present) {
    return nudge('merged', 'exit-routine', 'The work is merged and its session is still open.', exitRoutineStep())
  }
  return { state: 'done', rule: 'done', reason: 'Every completion criterion is met.' }
}

function lastMessageRules(ctx: WorkContext): Verdict | null {
  const { settings, facts } = ctx.input
  const { lastMessage } = facts.session
  const kind = classifyLastMessage(lastMessage)
  // The answer a nudge asks for ("BLOCKED: ...") does not make Orca or Mentat report the status as blocked.
  if (kind === 'blocker') return { state: 'blocked', rule: 'agent-blocked', reason: blockerReason(lastMessage), escalate: 'now' }
  if (kind === 'none') return null
  if (kind === 'question' && settings.answerNextStep && namesNextStep(lastMessage)) return null
  return { state: 'needs_owner', rule: 'asked-owner', reason: "The agent's last message asks the owner something.", next: "answer the agent's question" }
}

/** Rules 8 to 14: what the session itself is doing. */
function sessionRules(ctx: WorkContext): Verdict | null {
  const { session, holds } = ctx.input.facts
  if (!session.present || !session.reachable) {
    const reason = session.present ? 'The session cannot be reached and its work is unfinished.' : 'Orca no longer lists the session and its work is unfinished.'
    return { state: 'session_lost', rule: 'session-lost', reason, next: 'resume or replace the session', escalate: 'now' }
  }
  if (session.permissionWait === true || session.status === 'waiting') {
    return { state: 'needs_owner', rule: 'permission-wait', reason: 'The session waits on a prompt only a person may answer.', next: 'answer the prompt in the session' }
  }
  if (holds.ownerQuestionOpen) {
    return { state: 'needs_owner', rule: 'owner-question', reason: 'An owner question from this session is open.', next: 'answer the open question' }
  }
  if (session.status === 'blocked') return { state: 'blocked', rule: 'agent-blocked', reason: blockerReason(session.lastMessage), escalate: 'now' }
  if (session.status === 'working') return { state: 'working', rule: 'working', reason: 'The agent is in a turn.' }
  if (ctx.interrupted) {
    const after = pipelineRules(ctx)
    const step = after.due?.kind === 'nudge' ? after.due.step : null
    return nudge('interrupted', 'interrupted', "The agent's last turn was cut off.", interruptedStep(step))
  }
  return lastMessageRules(ctx)
}

/** Rule 18a: the worker cannot fix a gate that did not start, so it is no fix round. */
function brokenGates(broken: readonly GateFailure[], tip: string): Verdict {
  const line = broken[0].logTail.split(/\r?\n/).filter((l) => l.trim()).pop() ?? ''
  const why = line ? `: ${quoteName(line.trim(), 160)}` : ''
  const reason = `Gate ${quotedNames(broken.map((f) => f.id))} could not be run on ${shortSha(tip)}${why}.`
  return unverifiable(reason, 'fix the gate command or the machine', 'gate-broken')
}

/** Rules 16 to 19. A receipt that is there counts, also when gate runs are off now. */
function gateRules(ctx: WorkContext): Verdict | null {
  if (!lacks(ctx, 'gates-pass')) return null
  const { facts, settings } = ctx.input
  const { gates } = facts
  if (gates && !gates.configured) return unverifiable('The project has no quality gates, so gates-pass cannot be checked.', 'define gates or drop the criterion', 'no-gates')
  if (gates && !gates.approved) return unverifiable('The gate definitions are not the ones the owner approved.', 'approve the project rules', 'gates-unapproved')
  if (!settings.runGates) return unverifiable('Gate runs are turned off, so gates-pass cannot be checked.', 'turn gate runs on or drop the criterion')
  if (!gates) return factsUnknown('The gate plan could not be read.')
  if (gates.running) return { state: 'gates_running', rule: 'gates-running', reason: 'A gate run for this work is in progress.' }
  if (gates.tip !== ctx.git.tip) return factsUnknown('The gate plan is for another commit than the tip.')
  const broken = gates.failing.filter(couldNotRun)
  if (broken.length > 0) return brokenGates(broken, gates.tip)
  if (gates.failing.length > 0) {
    const rounds = ctx.failedGateTips.length
    const names = quotedNames(gates.failing.map((f) => f.id))
    if (rounds > settings.maxGateRounds) return roundCap(`Required gates failed on ${rounds} commits (limit ${settings.maxGateRounds}), last: ${names}.`)
    return nudge('gates_failed', 'fix-gates', `Required gates failed on ${shortSha(gates.tip)}: ${names}.`, fixGatesStep(gates.failing))
  }
  return {
    state: 'gates_due',
    rule: 'run-gates',
    reason: `Required gates have not run on ${shortSha(gates.tip)}.`,
    next: `run the gates: ${quotedNames(gates.due)}`,
    due: { kind: 'run-gates', gates: [...gates.due], tip: gates.tip }
  }
}

/** Rule 20. */
function pushRule(ctx: WorkContext): Verdict | null {
  if (!lacks(ctx, 'pushed')) return null
  const { upstream, ahead } = ctx.git
  if (maybeDeletedAtMerge(ctx.input.facts)) return factsUnknown('The remote branch is gone and the forge could not be read.')
  const reason = !upstream ? 'The branch has no remote branch.' : ahead === null ? 'The remote branch no longer exists.' : `${ahead} commits are not on the remote branch.`
  return nudge('needs_push', 'push', reason, pushStep())
}

/** Rules 27 to 29. */
function ciRules(ctx: WorkContext, pr: PrFact): Verdict | null {
  if (!lacks(ctx, 'ci-green')) return null
  const { maxCiRounds } = ctx.input.settings
  const where = `PR #${pr.number} at ${shortSha(pr.head)}`
  if (pr.ci === 'pending') return { state: 'ci_pending', rule: 'wait-ci', reason: `CI is running on ${where}.` }
  if (pr.ci === 'failure') {
    const rounds = ctx.failedCiHeads.length
    if (rounds > maxCiRounds) return roundCap(`CI failed on ${rounds} heads of PR #${pr.number} (limit ${maxCiRounds}).`)
    return nudge('ci_failed', 'fix-ci', `CI failed on ${where}.`, fixCiStep(pr))
  }
  if (pr.ci === 'none') return unverifiable(`${where} has no CI, so ci-green cannot be checked.`, 'set up CI or drop the criterion')
  return factsUnknown(`The CI state of ${where} could not be read.`)
}

/** Rules 30 to 32. */
function reviewRules(ctx: WorkContext, pr: PrFact): Verdict | null {
  if (!lacks(ctx, 'review-clean')) return null
  const { facts, settings } = ctx.input
  const { review } = facts
  const where = `PR #${pr.number} at ${shortSha(pr.head)}`
  if (!review) {
    if (facts.reviewSource === 'unconfigured') return unverifiable('The review tool is not set up, so review-clean cannot be checked.', 'set up the review tool or drop the criterion')
    return factsUnknown('The review verdict could not be read.')
  }
  const noVerdict = review === 'none' || review.head !== pr.head || review.verdict === 'error'
  // Merged work cannot be reviewed or fixed on this pull request any more; findings fall through to rule 37.
  if (pr.merged) return noVerdict ? unverifiable(`${where} was merged without a readable review verdict.`, 'check the merged change') : null
  if (noVerdict) return nudge('review_due', 'run-review', `${where} has no finished review.`, runReviewStep(pr))
  if (review.round >= settings.maxReviewRounds) return roundCap(`Review round ${review.round} of ${settings.maxReviewRounds} on PR #${pr.number} still has findings.`)
  return nudge('review_findings', 'fix-review', `The review of ${where} has findings.`, fixReviewStep(pr, review))
}

/** Rules 21 to 33: only for work with a pull-request criterion. */
function pullRequestRules(ctx: WorkContext): Verdict | null {
  if (!PR_KINDS.some((kind) => wants(ctx, kind))) return null
  const { pr, prSource } = ctx.input.facts
  if (!pr) {
    if (prSource === 'unconfigured') return unverifiable('No forge is set up for this repository, so its pull request cannot be checked.', 'set up the forge or drop the criteria')
    return factsUnknown('The pull request could not be read from the forge.')
  }
  if (pr === 'none') return nudge('needs_pr', 'open-pr', 'The branch has no pull request.', openPrStep(ctx.work.base))
  if (mergeCoverage(ctx.input.facts)?.state === 'left-behind') {
    return nudge('needs_pr', 'open-pr', `PR #${pr.number} is merged and lacks commits of this branch, so they need a new pull request.`, openPrStep(ctx.work.base, pr))
  }
  if (pr.merged) return reviewRules(ctx, pr)
  if (pr.closed) {
    return { state: 'blocked', rule: 'pr-closed', reason: `PR #${pr.number} was closed without a merge.`, next: 'decide whether the work goes on', escalate: 'now' }
  }
  if (pr.head !== ctx.git.tip) {
    return { state: 'ci_pending', rule: 'wait-ci', reason: `PR #${pr.number} is at ${shortSha(pr.head)}, not at the local tip ${shortSha(ctx.git.tip)}.` }
  }
  if (pr.mergeable === 'no') return nudge('conflict', 'resolve-conflict', `PR #${pr.number} conflicts with its base.`, resolveConflictStep(pr))
  const checks = ciRules(ctx, pr) ?? reviewRules(ctx, pr)
  if (checks) return checks
  return pr.draft ? nudge('pr_draft', 'undraft', `PR #${pr.number} is a draft.`, undraftStep(pr)) : null
}

/** Rule 34. */
function mergeRule(ctx: WorkContext): Verdict | null {
  if (!MERGE_KINDS.some((kind) => lacks(ctx, kind))) return null
  if (BEFORE_MERGE.some((kind) => lacks(ctx, kind))) return null
  const { git, work } = ctx
  if (!lacks(ctx, 'pr-merged') && git.mergedIntoBase === null) {
    if (git.base === null) return unverifiable('The base branch could not be resolved, so merged-to-base cannot be checked.', 'name the base branch in the project rules')
    return factsUnknown('Whether the base branch has the tip could not be read.')
  }
  const { pr } = ctx.input.facts
  const known = PR_KINDS.some((kind) => wants(ctx, kind)) && pr && pr !== 'none' ? pr : null
  return nudge('merge_ready', 'merge', 'Every criterion before the merge is met.', mergeStep(known, work.base || known?.base || ''))
}

/** Rules 35 to 37. */
function remainingRules(ctx: WorkContext): Verdict {
  const { files } = ctx.input.facts
  const wanted = ctx.work.criteria.filter((c) => c.kind === 'file-exists').map((c) => c.path)
  const paths = wanted.filter((p): p is string => Boolean(p))
  const missing = paths.filter((p) => Object.hasOwn(files, p) && !files[p])
  if (missing.length > 0) return nudge('unfinished', 'continue', 'A file the work has to deliver is missing or empty.', continueStep(missing))
  if (paths.some((p) => !Object.hasOwn(files, p))) return factsUnknown('A file the work has to deliver was not looked at.')
  if (paths.length < wanted.length) return unverifiable('A file-exists criterion names no file.', 'name the file or drop the criterion')
  const open = ctx.criteria.filter((c) => c.status !== 'met')
  if (open.length > 0 && open.every((c) => c.kind === 'owner-accepted')) {
    return { state: 'needs_owner', rule: 'owner-accept', reason: 'Only the acceptance by the owner is missing.', next: 'accept the work in Mentat' }
  }
  const names = open.map((c) => `${c.id} ${c.kind}`)
  return { state: 'blocked', rule: 'no-rule', reason: `No rule covers what is left: ${nameList(names) || 'no criteria'}.`, escalate: 'now' }
}

/** Rules 15 to 37: the next step the work itself needs. */
function pipelineRules(ctx: WorkContext): Verdict {
  if (lacks(ctx, 'committed')) {
    const { dirty, untracked } = ctx.git
    return nudge('needs_commit', 'commit', `The worktree has ${dirty} modified and ${untracked} untracked files.`, commitStep())
  }
  return gateRules(ctx) ?? pushRule(ctx) ?? pullRequestRules(ctx) ?? mergeRule(ctx) ?? remainingRules(ctx)
}

export function applyRules(ctx: Context): Verdict {
  const alone = leaveAloneRules(ctx)
  if (alone) return alone
  const { git } = ctx.input.facts
  if (!git || !ctx.work) return factsUnknown('Git could not be read in the worktree.')
  const withWork: WorkContext = { ...ctx, git, work: ctx.work }
  return finishedRules(withWork) ?? sessionRules(withWork) ?? pipelineRules(withWork)
}

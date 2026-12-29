/**
 * The session driver's rules (docs/session-driver.md, section 4): from the facts about one session to
 * the state of its work and the one next step code can take. No model is called and nothing is read
 * or sent here; the runner collects the facts and carries out the action.
 *
 * The rules are checked in the order of the table in the design; the first that holds gives the
 * state. A fact that was not read is never taken as met, as "none" or as passed.
 */
import { createHash } from 'node:crypto'
import type {
  Criterion,
  CriterionKind,
  CriterionResult,
  DriverAction,
  DriverAlarm,
  DriverDecision,
  DriverIntent,
  DriverRecord,
  DriverSettings,
  GateFailure,
  GateReceipt,
  GitFact,
  NudgeRecord,
  PrFact,
  ProjectPolicy,
  RuleId,
  SessionFacts,
  SessionIdentity,
  WorkItem,
  WorkState
} from './driver-types'
import {
  blockerReason,
  classifyLastMessage,
  commitStep,
  continueStep,
  exitRoutineStep,
  fixCiStep,
  fixGatesStep,
  fixReviewStep,
  heldReason,
  interruptedStep,
  mergeStep,
  namesNextStep,
  nudgeBudget,
  nudgeText,
  objectsIn,
  openPrStep,
  pushStep,
  resolveConflictStep,
  runReviewStep,
  undraftStep,
  type Due,
  type NudgeStep
} from './session-driver-nudges'
import {
  adoptWork,
  allMet,
  buildCriteria,
  couldNotRun,
  criteriaProblems,
  effectiveDefaultCriteria,
  evaluateCriteria,
  maybeDeletedAtMerge,
  mergeCoverage,
  nameList,
  newWorkItem,
  oneLine,
  quoteName,
  quotedNames,
  shortSha,
  workKey
} from './work-item'
import { transitionKind } from './work-states'

export { classifyLastMessage, driverNote, sessionView } from './session-driver-nudges'

const MINUTE_MS = 60_000
const MAX_ROUND_ENTRIES = 10
const MAX_ESCALATED = 20
const MAX_ALARMS_RAISED = 50
/** Nudges kept in a record; well above any daily cap. */
const MAX_NUDGE_HISTORY = 200

export const DEFAULT_DRIVER_SETTINGS: DriverSettings = {
  mode: 'observe',
  actProjects: new Set<string>(),
  defaultCriteria: ['committed', 'pushed', 'pr-open', 'ci-green', 'pr-merged'],
  idleMinutes: 10,
  renudgeMinutes: 60,
  maxNudgesPerFacts: 2,
  maxNudgesPerDay: 8,
  maxGateRounds: 3,
  maxCiRounds: 2,
  maxReviewRounds: 3,
  stuckMinutes: 90,
  stallMinutes: 120,
  runGates: false,
  answerNextStep: true
}

// ---------------------------------------------------------------------------
// The facts key
// ---------------------------------------------------------------------------

/**
 * A hash of the state and the facts behind it: 16 hex characters. Time, the session's status and its
 * last message are not in it, so a session that ignores a nudge keeps its key and runs into the cap.
 */
export function computeFactsKey(state: WorkState, facts: SessionFacts): string {
  const { git, pr, review, gates } = facts
  const basis = [
    state,
    git && [git.tip, git.branch, git.dirty > 0, git.untracked > 0, git.upstream, git.ahead, git.mergedIntoBase],
    pr && pr !== 'none'
      ? [pr.number, pr.head, pr.ci, [...pr.ciFailing].sort(), pr.draft, pr.mergeable === 'no', pr.merged, pr.closed]
      : [pr, facts.prSource],
    review && review !== 'none' ? [review.head, review.verdict, review.round] : [review, facts.reviewSource],
    gates && [
      gates.configured,
      gates.approved,
      gates.tip,
      [...gates.due].sort(),
      gates.failing.map((f) => `${f.id}:${f.exit}:${f.timedOut}`).sort()
    ],
    Object.keys(facts.files)
      .sort()
      .map((path) => [path, facts.files[path]])
  ]
  return createHash('sha256').update(JSON.stringify(basis)).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** What one rule says, before the guards. */
interface Verdict {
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

interface Context {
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

function applyRules(ctx: Context): Verdict {
  const alone = leaveAloneRules(ctx)
  if (alone) return alone
  const { git } = ctx.input.facts
  if (!git || !ctx.work) return factsUnknown('Git could not be read in the worktree.')
  const withWork: WorkContext = { ...ctx, git, work: ctx.work }
  return finishedRules(withWork) ?? sessionRules(withWork) ?? pipelineRules(withWork)
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

interface Guarded {
  verdict: Verdict
  actions: DriverAction[]
  held?: string
}

/** The action the verdict asks for, or why it does not go out; at a nudge cap the state becomes `blocked`. */
function applyGuards(ctx: Context, verdict: Verdict, factsKey: string): Guarded {
  const { due } = verdict
  if (!due) return { verdict, actions: [] }
  const held = heldReason(ctx.input, due)
  if (due.kind === 'run-gates') {
    return held ? { verdict, actions: [], held } : { verdict, actions: [{ kind: 'run-gates', rule: verdict.rule, gates: due.gates, tip: due.tip }] }
  }
  const budget = nudgeBudget(ctx.input, verdict.rule, factsKey)
  if (budget.capped) {
    const reason = `${budget.capped}. Still due: ${due.step.short}.`
    return { verdict: { state: 'blocked', rule: 'nudge-cap', reason, next: verdict.next, alarm: 'nudge-cap', escalate: 'now' }, actions: [] }
  }
  const why = held ?? budget.held
  if (why) return { verdict, actions: [], held: why }
  const text = nudgeText({
    branch: ctx.work?.branch ?? '',
    worktreePath: ctx.input.identity.worktreePath,
    state: verdict.state,
    reason: verdict.reason,
    criteria: ctx.criteria,
    step: due.step,
    count: budget.sent + 1,
    max: budget.max
  })
  return { verdict, actions: [{ kind: 'nudge', rule: verdict.rule, ...text }] }
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

export function initialRecord(identity: SessionIdentity, now: number): DriverRecord {
  return {
    schema: 1,
    key: identity.key,
    host: identity.host,
    sessionId: identity.sessionId,
    ...identityFields(identity),
    kind: identity.kind,
    work: null,
    state: 'unknown',
    stateSince: now,
    rule: 'facts-unknown',
    reason: 'The session has not been looked at yet.',
    next: null,
    criteria: [],
    failedGateTips: [],
    failedCiHeads: [],
    nudges: [],
    intent: null,
    receipts: [],
    alarmsRaised: [],
    escalated: [],
    lastProgressAt: now,
    lastSeenAt: now,
    rev: 0
  }
}

/** The identity fields that are known, so a missing one does not erase the last seen value. */
function identityFields(identity: SessionIdentity): Pick<DriverRecord, 'handle' | 'agent' | 'label' | 'project' | 'worktreePath'> {
  const { handle, agent, label, project, worktreePath } = identity
  return {
    ...(handle ? { handle } : {}),
    ...(agent ? { agent } : {}),
    ...(label ? { label } : {}),
    ...(project ? { project } : {}),
    ...(worktreePath ? { worktreePath } : {})
  }
}

interface ResolvedWork {
  /** The work item to decide on. */
  work: WorkItem | null
  /** The work item the record keeps. It outlives a pass that cannot tell the branch (a rebase, a failed read). */
  kept: WorkItem | null
  none: string
  /** Another branch than before, or the work item was dropped: rounds and escalations start again. */
  changed: boolean
  /** The criteria follow new rules or settings: what was given up on may be raised again. */
  newCriteria?: boolean
}

/** Default criteria follow the project rules and the settings at every pass; the owner's own stay as set. */
function refreshDefaults(current: WorkItem, { policy, settings }: DecideInput): ResolvedWork {
  const same: ResolvedWork = { work: current, kept: current, none: '', changed: false }
  if (current.source !== 'default') return same
  const criteria = buildCriteria(policy?.criteria ?? effectiveDefaultCriteria(policy, settings))
  if (criteria.length === 0) return { work: null, kept: null, none: 'no completion criteria are set for this work', changed: true }
  if (criteria.map((c) => c.kind).join() === current.criteria.map((c) => c.kind).join()) return same
  const work: WorkItem = { ...current, criteria }
  return { work, kept: work, none: '', changed: false, newCriteria: true }
}

/** The record's work item without criteria that are not objects. */
function readableWork(record: DriverRecord | null): WorkItem | null {
  const work = record?.work
  if (!work) return null
  const criteria = objectsIn(work.criteria)
  return criteria.length === work.criteria?.length ? work : { ...work, criteria }
}

function resolveWork(input: DecideInput): ResolvedWork {
  const { identity, facts, policy, settings, now, ownerCriteria } = input
  const { git, role, holds } = facts
  const current = readableWork(input.record)
  const keep = (none: string, work: WorkItem | null = null): ResolvedWork => ({ work, kept: current, none, changed: false })
  if (role.unknown || role.supervisor || role.question || role.briefing || holds.projectExcluded) return keep('the driver leaves this session alone')
  if (input.shadowedBy !== undefined) return { work: null, kept: null, none: 'another session carries the work', changed: current !== null }
  if (!git) return keep('git was not read', current)
  if (!git.branch) return keep('HEAD is not on a branch')
  if (current && current.key === workKey(identity.host, identity.worktreePath, git.branch)) return refreshDefaults(current, input)
  const changed = current !== null
  if (ownerCriteria && ownerCriteria.length > 0) {
    const problems = criteriaProblems(ownerCriteria)
    if (problems.length > 0) return { work: null, kept: null, none: `the criteria the owner set cannot be used (${oneLine(problems.join('; '))})`, changed }
    const work = newWorkItem({ identity, git, policy, criteria: ownerCriteria, source: 'owner', now })
    return { work, kept: work, none: '', changed }
  }
  const adopted = adoptWork({ identity, git, policy, defaultCriteria: effectiveDefaultCriteria(policy, settings), now })
  if ('none' in adopted) return { work: null, kept: null, none: adopted.none, changed }
  return { work: adopted.work, kept: adopted.work, none: '', changed }
}

/** When the last turn was cut off (design 4.1), or undefined. Cleared once the session works again. */
function trackInterruption(before: number | undefined, input: DecideInput): number | undefined {
  const { record, facts, now } = input
  const { session, bootAt, orcaStartedAt } = facts
  if (!session.present) return before
  if (session.status === 'working') return undefined
  if (before !== undefined || session.lastTurnOutcome === 'cancellation') return before
  const failed = session.lastTurnOutcome === 'failure' || session.lastTurnOutcome === 'interruption' || session.status === 'error'
  const restartedAt = Math.max(bootAt ?? 0, orcaStartedAt ?? 0)
  const cutOff = record?.lastStatus === 'working' && restartedAt > record.lastSeenAt
  return failed || cutOff ? now : undefined
}

function addCapped(list: readonly string[], value: string, max: number): string[] {
  return list.includes(value) ? [...list] : [...list, value].slice(-max)
}

/** One fix round per distinct tip whose required gates ran and failed. The list always has room to pass the cap. */
function trackGateRounds(list: readonly string[], work: WorkItem | null, { facts, settings }: DecideInput): string[] {
  const { git, gates } = facts
  const failed = gates && git && gates.tip === git.tip && gates.failing.some((f) => !couldNotRun(f)) && work?.criteria.some((c) => c.kind === 'gates-pass')
  return failed ? addCapped(list, git.tip, Math.max(MAX_ROUND_ENTRIES, settings.maxGateRounds + 1)) : [...list]
}

/** One fix round per distinct head whose CI failed. */
function trackCiRounds(list: readonly string[], work: WorkItem | null, { facts, settings }: DecideInput): string[] {
  const { pr } = facts
  const failed = pr && pr !== 'none' && !pr.merged && pr.ci === 'failure' && work?.criteria.some((c) => c.kind === 'ci-green')
  return failed ? addCapped(list, pr.head, Math.max(MAX_ROUND_ENTRIES, settings.maxCiRounds + 1)) : [...list]
}

// ---------------------------------------------------------------------------
// Alarms and escalation
// ---------------------------------------------------------------------------

const STALL_STATES: ReadonlySet<WorkState> = new Set<WorkState>(['ci_pending', 'merge_ready', 'merged', 'needs_owner'])

interface Timing {
  stateSince: number
  lastProgressAt: number
  /** The state before this pass, when it is about the same work. */
  from?: WorkState
}

/** Every alarm the state calls for; the caller drops those already raised. */
function dueAlarms(verdict: Verdict, timing: Timing, { facts, settings, now }: DecideInput): DriverAlarm[] {
  const alarms: DriverAlarm[] = []
  const minutes = (since: number): number => Math.floor((now - since) / MINUTE_MS)
  if (verdict.alarm) alarms.push({ kind: verdict.alarm, detail: verdict.reason })
  if (verdict.state === 'working') {
    const since = Math.max(facts.session.statusSince, timing.lastProgressAt)
    if (now - since > settings.stuckMinutes * MINUTE_MS) alarms.push({ kind: 'stuck', detail: `working for ${minutes(since)} minutes with no new commit` })
  }
  // A new commit starts the time again: CI on a new head is not a stall.
  const quietSince = Math.max(timing.stateSince, timing.lastProgressAt)
  if (STALL_STATES.has(verdict.state) && now - quietSince > settings.stallMinutes * MINUTE_MS) {
    alarms.push({ kind: 'stall', detail: `no change for ${minutes(quietSince)} minutes: ${verdict.reason}` })
  }
  if (transitionKind(timing.from, verdict.state) === 'reopen') {
    alarms.push({ kind: 'reopened', detail: `the work was finished and has a step to do again: ${verdict.reason}` })
  }
  return alarms
}

function escalationDue(verdict: Verdict, stateSince: number, { settings, now }: DecideInput): boolean {
  if (verdict.escalate === 'now') return true
  return verdict.escalate === 'lasting' && now - stateSince >= settings.stallMinutes * MINUTE_MS
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

function buildContext(input: DecideInput, base: DriverRecord, resolved: ResolvedWork): Context & { interruptedAt?: number } {
  const { work, changed } = resolved
  const interruptedAt = trackInterruption(changed ? undefined : base.interruptedAt, input)
  return {
    input,
    work,
    noWork: resolved.none,
    criteria: work ? evaluateCriteria(work, input.facts, input.settings.runGates) : [],
    interrupted: interruptedAt !== undefined,
    interruptedAt,
    failedGateTips: trackGateRounds(changed ? [] : base.failedGateTips, work, input),
    failedCiHeads: trackCiRounds(changed ? [] : base.failedCiHeads, work, input)
  }
}

interface Outcome {
  ctx: ReturnType<typeof buildContext>
  kept: WorkItem | null
  decision: DriverDecision
  stateSince: number
  lastProgressAt: number
  tip?: string
  alarmKeys: string[]
  escalated: string[]
}

/** The record after this pass. Nudges, intent, receipts and `rev` stay as they are. */
function nextRecord({ record: before, facts, identity, now }: DecideInput, base: DriverRecord, outcome: Outcome): DriverRecord {
  const { ctx, decision, tip } = outcome
  const { held: _held, interruptedAt: _interruptedAt, ...rest } = base
  return {
    ...rest,
    ...identityFields(identity),
    work: outcome.kept,
    state: decision.state,
    stateSince: outcome.stateSince,
    ...(before && before.state !== decision.state ? { previous: before.state } : {}),
    rule: decision.rule,
    reason: decision.reason,
    next: decision.next,
    criteria: decision.criteria,
    ...(decision.held ? { held: decision.held } : {}),
    // A session Orca does not list was not seen: its last status still tells whether a turn was cut off.
    ...(facts.session.present ? { lastStatus: facts.session.status, lastSeenAt: now } : {}),
    ...(tip !== undefined ? { lastTip: tip } : {}),
    ...(ctx.interruptedAt !== undefined ? { interruptedAt: ctx.interruptedAt } : {}),
    failedGateTips: ctx.failedGateTips,
    failedCiHeads: ctx.failedCiHeads,
    alarmsRaised: outcome.alarmKeys.reduce((list, key) => addCapped(list, key, MAX_ALARMS_RAISED), [...base.alarmsRaised]),
    escalated: outcome.escalated,
    lastProgressAt: outcome.lastProgressAt
  }
}

/** The whole rule set for one session: the next record and the decision. The input is not changed. */
export function decideSession(input: DecideInput): { record: DriverRecord; decision: DriverDecision } {
  const { facts, identity, now } = input
  const base = input.record ?? initialRecord(identity, now)
  const resolved = resolveWork(input)
  const ctx = buildContext(input, base, resolved)
  const ruled = applyRules(ctx)
  // The key of the state the rules gave: at a nudge cap it stays the key the nudges were counted for.
  const factsKey = computeFactsKey(ruled.state, facts)
  const { verdict, actions: guarded, held } = applyGuards(ctx, ruled, factsKey)

  const stateChanged = input.record !== null && base.state !== verdict.state
  const tip = facts.git?.tip ?? base.lastTip
  const tipChanged = base.lastTip !== undefined && tip !== base.lastTip
  const stateSince = stateChanged ? now : base.stateSince
  const lastProgressAt = stateChanged || tipChanged ? now : base.lastProgressAt

  const from = input.record && !resolved.changed ? base.state : undefined
  const alarmKey = (a: DriverAlarm): string => `${a.kind}:${verdict.state}:${factsKey}`
  const alarms = dueAlarms(verdict, { stateSince, lastProgressAt, from }, input).filter((a) => !base.alarmsRaised.includes(alarmKey(a)))

  const escalatedBefore = resolved.changed || resolved.newCriteria ? [] : base.escalated
  const escalate = escalationDue(verdict, stateSince, input) && !escalatedBefore.includes(factsKey)
  const summary = oneLine(`${ctx.work ? `${quoteName(ctx.work.branch)}: ` : ''}${verdict.reason}`, 1_000)
  const actions: DriverAction[] = escalate ? [{ kind: 'escalate', rule: verdict.rule, summary }] : guarded

  const decision: DriverDecision = {
    state: verdict.state,
    rule: verdict.rule,
    reason: verdict.reason,
    criteria: ctx.criteria,
    next: verdict.next ?? null,
    actions,
    ...(held ? { held } : {}),
    alarms,
    factsKey
  }
  const record = nextRecord(input, base, {
    ctx,
    kept: resolved.kept,
    decision,
    stateSince,
    lastProgressAt,
    tip,
    alarmKeys: alarms.map(alarmKey),
    escalated: escalate ? addCapped(escalatedBefore, factsKey, MAX_ESCALATED) : [...escalatedBefore]
  })
  return { record, decision }
}

// ---------------------------------------------------------------------------
// Bookkeeping for the runner
// ---------------------------------------------------------------------------

/** Bookkeeping after the runner carried out (or failed) a nudge. */
export function recordNudge(record: DriverRecord, sent: NudgeRecord): DriverRecord {
  return { ...record, nudges: [...record.nudges, { ...sent }].slice(-MAX_NUDGE_HISTORY) }
}

export function withIntent(record: DriverRecord, intent: DriverIntent | null): DriverRecord {
  return { ...record, intent: intent && { ...intent } }
}

/** Add gate receipts: the newest per gate, tip and command, for the two tips with the newest runs. */
export function withReceipts(record: DriverRecord, receipts: readonly GateReceipt[]): DriverRecord {
  const newest = new Map<string, GateReceipt>()
  for (const r of [...objectsIn(record.receipts), ...receipts]) {
    const key = JSON.stringify([r.gateId, r.tip, r.commandHash])
    const known = newest.get(key)
    if (!known || r.at >= known.at) newest.set(key, r)
  }
  const sorted = [...newest.values()].sort((a, b) => a.at - b.at)
  const tips = new Set([...new Set([...sorted].reverse().map((r) => r.tip))].slice(0, 2))
  return { ...record, receipts: sorted.filter((r) => tips.has(r.tip)) }
}

/**
 * The owner's criteria for this work. The caller has checked them with `criteriaProblems`. Work the
 * driver had given up on is looked at afresh, so its escalations may be raised again. A record with
 * no work item is returned as it is: pass the criteria to `decideSession` as `ownerCriteria`.
 */
export function withOwnerCriteria(record: DriverRecord, criteria: readonly Criterion[], now: number): DriverRecord {
  if (!record.work) return record
  const work: WorkItem = { ...record.work, criteria: criteria.map((c) => ({ ...c })), source: 'owner' }
  return { ...record, work, escalated: [], lastProgressAt: now }
}

/** The owner pressed Accept. A record with no work item is returned as it is. */
export function withOwnerAccepted(record: DriverRecord, now: number): DriverRecord {
  return record.work ? { ...record, work: { ...record.work, acceptedAt: now } } : record
}

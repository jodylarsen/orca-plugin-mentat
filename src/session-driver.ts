/**
 * The session driver's rules (docs/session-driver.md, section 4): from the facts about one session to
 * the state of its work and the one next step code can take. No model is called and nothing is read
 * or sent here; the runner collects the facts and carries out the action.
 *
 * The rules are checked in the order of the table in the design; the first that holds gives the
 * state. A fact that was not read is never taken as met, as "none" or as passed.
 */
import { createHash } from 'node:crypto'
import type { Criterion, CriterionKind, DriverAction, DriverAlarm, DriverDecision, DriverRecord, DriverSettings, DueStep, GitFact, RoundCap, RuleId, SessionFacts, SessionIdentity, WorkItem, WorkState } from './driver-types'
import { heldReason, nudgeBudget, objectsIn, progressKey, type BudgetStep, type NudgeBudget } from './session-driver-guards'
import { nudgeText } from './session-driver-nudges'
import { applyRules, capIsPast, type Context, type DecideInput, type Verdict } from './session-driver-rules'
import { adoptWork, baseBranch, buildCriteria, couldNotRun, criteriaProblems, effectiveDefaultCriteria, evaluateCriteria, mergedWithout, newWorkItem, oneLine, quoteName, workKey } from './work-item'
import { STALL_STATES, hasStalled, transitionKind } from './work-states'

export { classifyLastMessage } from './session-driver-messages'
export { driverNote, needsDecision, sessionView } from './session-driver-nudges'
export { recordNudge, withIntent, withOwnerAccepted, withOwnerCriteria, withOwnerReset, withReceipts } from './session-driver-records'
export type { DecideInput } from './session-driver-rules'

const MINUTE_MS = 60_000
const MAX_ROUND_ENTRIES = 10
const MAX_ESCALATED = 20
const MAX_ALARMS_RAISED = 50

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
    git && [git.tip, git.branch, git.dirty > 0, git.untracked > 0, git.upstream, git.ahead, git.mergedIntoBase, git.base, git.baseRef],
    pr && pr !== 'none'
      ? [pr.number, pr.head, pr.base, pr.ci, [...pr.ciFailing].sort(), pr.draft, pr.mergeable === 'no', pr.merged, pr.closed]
      : [pr, facts.prSource],
    review && review !== 'none' ? [review.head, review.verdict, review.round, review.basis] : [review, facts.reviewSource],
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
// Guards
// ---------------------------------------------------------------------------

interface Guarded {
  verdict: Verdict
  actions: DriverAction[]
  held?: string
  /** The nudge that is due, whether it goes out or not. */
  step?: DueStep
}

/** The budget of the due step. For a cut-off turn the step after it is in the same message, so its limits hold too. */
function budgetOf(ctx: Context, verdict: Verdict, step: DueStep): NudgeBudget {
  const { work, input } = ctx
  const tip = input.facts.git?.tip
  const stepOf = (key: DueStep): BudgetStep => ({ ...key, exitAsked: key.rule === 'exit-routine' && tip !== undefined && work?.exitAskedTip === tip })
  const own = nudgeBudget(input, stepOf(step))
  if (!verdict.then) return own
  const after = nudgeBudget(input, stepOf(dueStep(ctx, verdict.then, step.factsKey)))
  if (after.capped || (after.uncertain && !own.capped)) return after
  return own
}

function dueStep({ input, work }: Context, rule: RuleId, factsKey: string): DueStep {
  return { rule, factsKey, progressKey: progressKey(rule, input.facts, work?.key ?? '') }
}

/** At a nudge cap the work is blocked. Finished work is not: only its exit routine is not asked for. */
function atNudgeCap(verdict: Verdict, { rule, reason }: NonNullable<NudgeBudget['capped']>, step: DueStep, short: string): Guarded {
  const newsKey = `${rule}:${step.progressKey}`
  if (verdict.rule === 'exit-routine') return { verdict: { ...verdict, alarm: rule, newsKey }, actions: [], held: reason, step }
  const text = `${reason}. Still due: ${short}.`
  return { verdict: { state: 'blocked', rule, reason: text, next: verdict.next, alarm: rule, escalate: true, newsKey }, actions: [], step }
}

/** The action the verdict asks for, or why it does not go out; at a nudge cap the state becomes `blocked`. */
function applyGuards(ctx: Context, verdict: Verdict, factsKey: string): Guarded {
  const { due } = verdict
  if (!due) return { verdict, actions: [] }
  const held = heldReason(ctx.input, due)
  if (due.kind === 'run-gates') {
    return held ? { verdict, actions: [], held } : { verdict, actions: [{ kind: 'run-gates', rule: verdict.rule, gates: due.gates, tip: due.tip }] }
  }
  const step = dueStep(ctx, verdict.rule, factsKey)
  const budget = budgetOf(ctx, verdict, step)
  if (budget.capped) return atNudgeCap(verdict, budget.capped, step, due.step.short)
  // An uncertain message is the reason to tell: the other holds pass by themselves.
  const why = budget.uncertain ? budget.held : (held ?? budget.held)
  if (why) return { verdict, actions: [], held: why, step }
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
  return { verdict, actions: [{ kind: 'nudge', rule: verdict.rule, ...text }], step }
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

/** The base and the criteria of default work follow the project rules and the settings at every pass; the owner's own stay as set. */
function refreshDefaults(current: WorkItem, git: GitFact, { policy, settings }: DecideInput): ResolvedWork {
  const same: ResolvedWork = { work: current, kept: current, none: '', changed: false }
  const base = (current.source === 'default' || !current.base ? baseBranch(policy, git) : '') || current.base
  if (current.source !== 'default') return base === current.base ? same : refreshed({ ...current, base })
  const criteria = buildCriteria(policy?.criteria ?? effectiveDefaultCriteria(policy, settings))
  if (criteria.length === 0) return { work: null, kept: null, none: 'no completion criteria are set for this work', changed: true }
  const list = (all: readonly Criterion[]): string => JSON.stringify(all.map((c) => [c.kind, c.path]))
  return base === current.base && list(criteria) === list(current.criteria) ? same : refreshed({ ...current, base, criteria })
}

/** Work whose terms changed: an owner action that was shown the old ones no longer applies. */
function refreshed(changed: WorkItem): ResolvedWork {
  const work: WorkItem = { ...changed, rev: (changed.rev ?? 0) + 1 }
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
  if (current && current.key === workKey(identity.host, identity.worktreePath, git.branch)) return refreshDefaults(current, git, input)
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

/**
 * When the last turn was cut off (design 4.1), or undefined. It is over once there is evidence of a
 * newer turn: the session works, or a turn ended well after it. A turn the owner cancelled is a
 * decision of the owner, so it is no interruption and ends an earlier one.
 */
function trackInterruption(before: number | undefined, input: DecideInput): number | undefined {
  const { record, facts, now } = input
  const { session, bootAt, orcaStartedAt } = facts
  const { lastTurnOutcome: outcome, lastTurnEndedAt } = session
  if (!session.present) return before
  if (session.status === 'working' || outcome === 'cancellation') return undefined
  const endedWellAfter = (at: number): boolean => outcome === 'success' && lastTurnEndedAt !== undefined && lastTurnEndedAt > at
  if (before !== undefined && !endedWellAfter(before)) return before
  const failed = outcome === 'failure' || outcome === 'interruption' || session.status === 'error'
  const restartedAt = Math.max(bootAt ?? 0, orcaStartedAt ?? 0)
  const cutOff = record?.lastStatus === 'working' && restartedAt > record.lastSeenAt && !endedWellAfter(record.lastSeenAt)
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

interface Timing {
  /** Since when nothing moved: neither the state nor the tip. */
  quietSince: number
  lastProgressAt: number
  /** The state before this pass, when it is about the same work. */
  from?: WorkState
}

/** Something to tell once: `key` says what it is about. */
interface News {
  alarm: DriverAlarm
  key: string
}

/** Every alarm the state calls for; the caller drops those already raised. */
function dueAlarms(verdict: Verdict, factsKey: string, timing: Timing, unverified: readonly CriterionKind[], { facts, settings, now }: DecideInput): News[] {
  const news: News[] = []
  const minutes = (since: number): number => Math.floor((now - since) / MINUTE_MS)
  const tell = (kind: string, detail: string, about = factsKey): void => void news.push({ alarm: { kind, detail }, key: `${kind}:${verdict.state}:${about}` })
  if (verdict.alarm) tell(verdict.alarm, verdict.reason, verdict.newsKey)
  const { pr, git } = facts
  if (unverified.length > 0 && pr && pr !== 'none') {
    const detail = `PR #${pr.number} was merged without ${unverified.join(', ')}`
    news.push({ alarm: { kind: 'merged-unverified', detail }, key: `merged-unverified:${pr.number}:${git?.tip ?? ''}` })
  }
  if (verdict.state === 'working') {
    const since = Math.max(facts.session.statusSince, timing.lastProgressAt)
    if (now - since > settings.stuckMinutes * MINUTE_MS) tell('stuck', `working for ${minutes(since)} minutes with no new commit`)
  }
  // A new commit starts the time again: CI on a new head is not a stall. An unknown state is only listed.
  if (verdict.state !== 'unknown' && STALL_STATES.has(verdict.state) && hasStalled(timing.quietSince, { now, stallMinutes: settings.stallMinutes })) {
    tell('stall', `no change for ${minutes(timing.quietSince)} minutes: ${verdict.reason}`, String(timing.quietSince))
  }
  if (transitionKind(timing.from, verdict.state) === 'reopen') tell('reopened', `the work was finished and has a step to do again: ${verdict.reason}`)
  return news
}

/** What an escalation is about, or null when none is due. A stall is one episode, whatever other facts change meanwhile. */
function escalationKey(verdict: Verdict, factsKey: string, quietSince: number, { settings, now }: DecideInput): string | null {
  if (verdict.escalate) return verdict.newsKey ?? factsKey
  return STALL_STATES.has(verdict.state) && hasStalled(quietSince, { now, stallMinutes: settings.stallMinutes }) ? `stall:${verdict.state}:${quietSince}` : null
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

function buildContext(input: DecideInput, base: DriverRecord, resolved: ResolvedWork): Context & { interruptedAt?: number } {
  const { work, changed } = resolved
  const interruptedAt = trackInterruption(changed ? undefined : base.interruptedAt, input)
  const criteria = work ? evaluateCriteria(work, input.facts, input.settings.runGates) : []
  const cap = changed ? undefined : base.roundCap
  const past = cap && capIsPast(cap, input.facts.git?.tip, criteria) ? cap.rule : null
  return {
    input,
    work,
    noWork: resolved.none,
    criteria,
    unverified: work ? mergedWithout(work, input.facts, criteria) : [],
    interrupted: interruptedAt !== undefined,
    interruptedAt,
    // Work that got past the check starts its rounds again.
    failedGateTips: trackGateRounds(changed || past === 'fix-gates' ? [] : base.failedGateTips, work, input),
    failedCiHeads: trackCiRounds(changed || past === 'fix-ci' ? [] : base.failedCiHeads, work, input),
    ...(cap && !past ? { roundCap: cap } : {})
  }
}

interface Outcome {
  ctx: ReturnType<typeof buildContext>
  kept: WorkItem | null
  decision: DriverDecision
  stateSince: number
  lastProgressAt: number
  tip?: string
  step?: DueStep
  roundCap?: RoundCap
  alarmKeys: string[]
  escalated: string[]
}

/** The record after this pass. Nudges, intent, receipts and `rev` stay as they are. */
function nextRecord({ record: before, facts, identity, now }: DecideInput, base: DriverRecord, outcome: Outcome): DriverRecord {
  const { ctx, decision, tip } = outcome
  const { held: _held, interruptedAt: _interruptedAt, step: _step, roundCap: _roundCap, unverified: _unverified, ...rest } = base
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
    ...(outcome.step ? { step: outcome.step } : {}),
    ...(outcome.roundCap ? { roundCap: outcome.roundCap } : {}),
    ...(decision.unverified ? { unverified: decision.unverified } : {}),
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
  const { verdict: ruled, roundCap } = applyRules(ctx)
  // The key of the state the rules gave: at a nudge cap it stays the key the nudges were counted for.
  const factsKey = computeFactsKey(ruled.state, facts)
  const { verdict, actions: guarded, held, step } = applyGuards(ctx, ruled, factsKey)

  const stateChanged = input.record !== null && base.state !== verdict.state
  const tip = facts.git?.tip ?? base.lastTip
  const tipChanged = base.lastTip !== undefined && tip !== base.lastTip
  const stateSince = stateChanged ? now : base.stateSince
  const lastProgressAt = stateChanged || tipChanged ? now : base.lastProgressAt

  const from = input.record && !resolved.changed ? base.state : undefined
  const quietSince = Math.max(stateSince, lastProgressAt)
  const news = dueAlarms(verdict, factsKey, { quietSince, lastProgressAt, from }, ctx.unverified, input).filter((n) => !base.alarmsRaised.includes(n.key))

  const escalatedBefore = resolved.changed || resolved.newCriteria ? [] : base.escalated
  const about = escalationKey(verdict, factsKey, quietSince, input)
  // A stall must not take the place of the step that is due.
  const escalate = about !== null && !escalatedBefore.includes(about) && (verdict.escalate || guarded.length === 0)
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
    alarms: news.map((n) => n.alarm),
    factsKey,
    ...(step ? { progressKey: step.progressKey } : {}),
    ...(ctx.unverified.length > 0 ? { unverified: [...ctx.unverified] } : {})
  }
  const record = nextRecord(input, base, {
    ctx,
    kept: resolved.kept,
    decision,
    stateSince,
    lastProgressAt,
    tip,
    step,
    roundCap,
    alarmKeys: news.map((n) => n.key),
    escalated: escalate ? addCapped(escalatedBefore, about, MAX_ESCALATED) : [...escalatedBefore]
  })
  return { record, decision }
}

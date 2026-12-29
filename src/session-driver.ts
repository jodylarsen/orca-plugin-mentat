/**
 * The session driver's rules (docs/session-driver.md, section 4): from the facts about one session to
 * the state of its work and the one next step code can take. No model is called and nothing is read
 * or sent here; the runner collects the facts and carries out the action.
 *
 * The rules are checked in the order of the table in the design; the first that holds gives the
 * state. A fact that was not read is never taken as met, as "none" or as passed.
 */
import { createHash } from 'node:crypto'
import type { DriverAction, DriverAlarm, DriverDecision, DriverRecord, DriverSettings, SessionFacts, SessionIdentity, WorkItem, WorkState } from './driver-types'
import { heldReason, nudgeBudget, objectsIn } from './session-driver-guards'
import { nudgeText } from './session-driver-nudges'
import { applyRules, type Context, type DecideInput, type Verdict } from './session-driver-rules'
import { adoptWork, buildCriteria, couldNotRun, criteriaProblems, effectiveDefaultCriteria, evaluateCriteria, newWorkItem, oneLine, quoteName, workKey } from './work-item'
import { transitionKind } from './work-states'

export { classifyLastMessage } from './session-driver-messages'
export { driverNote, sessionView } from './session-driver-nudges'
export { recordNudge, withIntent, withOwnerAccepted, withOwnerCriteria, withReceipts } from './session-driver-records'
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

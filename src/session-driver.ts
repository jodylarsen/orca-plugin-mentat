/**
 * The session driver's rules (docs/session-driver.md, section 4): from the facts about one session to
 * the state of its work and the one next step code can take. No model is called and nothing is read
 * or sent here; the runner collects the facts and carries out the action.
 *
 * The rules are checked in the order of the table in the design; the first that holds gives the
 * state. A fact that was not read is never taken as met, as "none" or as passed.
 */
import { createHash } from 'node:crypto'
import type { UnreadStretch } from './driver-forge-types'
import type { ChatReading, CriterionResult, DriverAction, DriverAlarm, DriverDecision, DriverHold, DriverRecord, DriverSettings, DueStep, GuardId, PastWork, RoundCap, RuleId, SessionFacts, SessionIdentity, WorkItem, WorkState } from './driver-types'
import { IDLE_TURNS_AT, idleTurnsDetail, progressKeyOf, trackIdleTurns, type IdleTurns } from './driver-idle-turns'
import { ownerWaitNews } from './driver-owner-wait'
import { siblingNote } from './driver-listed-twice'
import { MERGE_NOT_ASKED, afterTree, heldGuards, nudgeBudget, objectsIn, progressKey, quietSince as quietSinceOf, slotReason, stallMinutesOf, treeGuard, waitsForMerge, type BudgetStep, type Held, type NudgeBudget } from './session-driver-guards'
import { nudgeText } from './session-driver-nudges'
import { mergeNews, openMergesOf, shownUnverified, withKnownMerge, withMergesOfOthers, withMergeMarks, withMergeRead } from './session-driver-merge'
import { applyRules, capIsPast, newsAbout, offersDueStep, waitsOnMergeOfOthers, type Context, type DecideInput, type Judged, type Verdict } from './session-driver-rules'
import { trackInterruption, type Interruption } from './session-driver-interruption'
import { baseKept, resolveWork, type ResolvedWork, type Rounds } from './session-driver-work'
import { couldNotRun, evaluateCriteria, isForgeRead, mergeCoverage, isWholeReview, mergedWithout, findingsStand, targetsOtherBase, tipInBase, oneLine, quoteName } from './work-item'
import { stallKey, stallText, trackWait, type StallClock } from './session-driver-stall'
import { transitionKind } from './work-states'

export { classifyLastMessage } from './session-driver-messages'
export { MAX_NOTE_CHARS, NUDGE_RULES, driverNote, needsDecision, sessionView } from './session-driver-nudges'
export { applyOwnerAction, recordNudge, withAdvisoryRun, withIntent, withOwnerAccepted, withOwnerCriteria, withOwnerReset, withReceipts } from './session-driver-records'
export type { OwnerAction, ShownWork } from './session-driver-records'
export { transferWork } from './session-driver-work'
export type { DecideInput } from './session-driver-rules'

const MINUTE_MS = 60_000
const NO_ROUNDS: Rounds = { failedGateTips: [], failedCiHeads: [] }
const MAX_ROUND_ENTRIES = 10
const MAX_ESCALATED = 20
const MAX_ALARMS_RAISED = 50
const GIT_CONFIG_CHANGED = 'the git filters in the configuration of the repository changed while the driver read it, so a filter program may have run once'
/** Gates that waited this long for the slot of the machine are told of, once. */
export const GATE_SLOT_WAIT_ALARM_MINUTES = 120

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
  answerNextStep: true,
  driveChats: false,
  // A merge has rules of its own, such as a review or the owner's word, that the default criteria do not check.
  disabledRules: new Set<RuleId>(['merge'])
}

// ---------------------------------------------------------------------------
// The facts key
// ---------------------------------------------------------------------------

/**
 * A hash of the state and the facts behind it: 16 hex characters. Time, the session's status and its
 * last message are not in it, so a session that ignores a nudge keeps its key and runs into the cap.
 * `asksForGates` false: nothing waits for the project's gates, so what a run of them finds is no news.
 * `asksForConflict` false: the step is not about a conflict. A forge works that out late and again after
 * each change of the base, so for work that is blocked by something else it is no news.
 */
export function computeFactsKey(state: WorkState, facts: SessionFacts, { asksForGates = true, asksForConflict = true } = {}): string {
  const { git, pr, review, gates } = facts
  const basis = [
    state,
    git && [git.tip, git.branch, git.dirty > 0, git.untracked > 0, git.upstream, git.ahead, git.mergedIntoBase, git.base, git.baseRef, ...(git.tracked ? [git.tracked.name, git.tracked.ahead] : []), ...(git.otherRemote !== undefined ? ['remote', git.otherRemote] : []), ...(git.pushRemote ? ['push remote', git.pushRemote.name, git.pushRemote.from] : []), ...(git.treeUnknown !== undefined ? ['tree unknown'] : [])],
    pr && pr !== 'none'
      ? [pr.number, pr.head, pr.base, pr.ci, [...pr.ciFailing].sort(), pr.draft, asksForConflict && pr.mergeable === 'no', pr.merged, pr.closed]
      : [pr, facts.prSource],
    review && review !== 'none' ? [review.head, review.verdict, review.round, review.basis] : [review, facts.reviewSource],
    gates && [
      gates.configured,
      gates.approved,
      gates.tip,
      asksForGates ? [...gates.due].sort() : [],
      asksForGates ? gates.failing.map((f) => `${f.id}:${f.exit}:${f.timedOut}`).sort() : []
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
  /** Everything that keeps the due action back, by name; `held` is the reason of the first. */
  guards?: GuardId[]
  /** The nudge that is due, whether it goes out or not. */
  step?: DueStep
  /** Only the gate slot of the machine keeps the due run back. */
  slotWait?: boolean
  /** What about its messages the owner can lift. */
  hold?: DriverHold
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
  // Every message about that step went out: this one would be another. Until their waiting time is over that is the reason.
  if (after.held && after.sent >= after.max && !own.capped) return after
  return own
}

function dueStep({ input, work }: Context, rule: RuleId, factsKey: string): DueStep {
  return { rule, factsKey, progressKey: progressKey(rule, input.facts, work?.key ?? '') }
}

/** At a nudge cap only an optional exit routine leaves work finished. */
function atNudgeCap(verdict: Verdict, { rule, reason, daily }: NonNullable<NudgeBudget['capped']>, step: DueStep, short: string, verifyRetirement?: boolean): Guarded {
  const hold = daily ? {} : { hold: 'cap' as const }
  const newsKey = `${rule}:${step.progressKey}`
  const guards: GuardId[] = [daily ? 'daily-limit' : rule]
  if (verdict.rule === 'exit-routine' && !verifyRetirement) return { verdict: { ...verdict, alarm: rule, newsKey }, actions: [], held: reason, guards, step, ...hold }
  const text = verdict.rule === 'exit-routine' ? `Worktree cleanup is still pending. ${reason}.` : `${reason}. Still due: ${short}.`
  return { verdict: { state: 'blocked', rule, reason: text, next: verdict.next, alarm: rule, escalate: true, newsKey }, actions: [], guards, step, ...hold }
}

const heldBy = (list: readonly Held[]): Pick<Guarded, 'held' | 'guards'> => ({ held: list[0].reason, guards: list.map((h) => h.guard) })

/**
 * The owner switched this kind of nudge off. A message to a cut-off turn also asks for the step after
 * it, so that step's switch holds it too.
 */
function switchedOff({ rule, then }: Verdict, { disabledRules }: DriverSettings): Held[] {
  const off = [rule, then].find((r) => r !== undefined && disabledRules?.has(r))
  return off ? [{ guard: 'rule-off', reason: off === 'merge' ? MERGE_NOT_ASKED : 'this kind of nudge is switched off' }] : []
}

/** The action the verdict asks for, or why it does not go out; at a nudge cap the state becomes `blocked`. */
function applyGuards(ctx: Context, ruled: Verdict, factsKey: string): Guarded {
  const { due } = ruled
  if (!due) return { verdict: ruled, actions: [] }
  const tree = treeGuard(ctx.input.facts, [ruled.rule, ruled.then])
  const verdict: Verdict = ruled.next && tree.length > 0 ? { ...ruled, next: afterTree(tree, ruled.next) } : ruled
  const held = [...heldGuards(ctx.input, due), ...tree]
  if (due.kind === 'run-gates') {
    const slot = slotReason(ctx.input.facts)
    const all: Held[] = slot ? [...held, { guard: 'gate-slot', reason: slot }] : held
    if (all.length > 0) return { verdict, actions: [], ...heldBy(all), slotWait: held.length === 0 }
    return { verdict, actions: [{ kind: 'run-gates', rule: verdict.rule, gates: due.gates, tip: due.tip }] }
  }
  const step = dueStep(ctx, verdict.rule, factsKey)
  const off = switchedOff(verdict, ctx.input.settings)
  // Before the caps: a nudge that is not wanted does not block the work.
  if (off.length > 0) return { verdict, actions: [], ...heldBy([...off, ...held]), step }
  const budget = budgetOf(ctx, verdict, step)
  if (budget.held?.guard === 'exit-asked' && ctx.input.settings.verifyRetirement) {
    return { verdict: { state: 'blocked', rule: 'exit-routine', reason: budget.held.reason,
      next: 'check cleanup in the owning session', escalate: true, newsKey: `receipt:${step.progressKey}` },
      actions: [], ...heldBy([budget.held]), step }
  }
  if (budget.capped) return atNudgeCap(verdict, budget.capped, step, afterTree(tree, due.step.short), ctx.input.settings.verifyRetirement)
  // An uncertain message is the reason to tell: the other holds pass by themselves.
  const own = budget.held ? [budget.held] : []
  const why = budget.uncertain ? [...own, ...held] : [...held, ...own]
  if (why.length > 0) return { verdict, actions: [], ...heldBy(why), step, ...(budget.uncertain ? { hold: 'uncertain' as const } : {}) }
  const text = nudgeText({
    branch: ctx.work?.branch ?? '',
    worktreePath: ctx.input.identity.worktreePath,
    state: verdict.state,
    reason: verdict.reason,
    criteria: ctx.criteria,
    step: due.step,
    // Of the last message alone: a message after an earlier offer may have put a condition on it, so the words of a nudge never rest on an earlier one.
    answersOffer: offersDueStep(ctx.input.facts.session.lastMessage, verdict.then ?? verdict.rule, ctx.input.facts),
    count: budget.sent + 1,
    max: budget.max
  })
  return { verdict, actions: [{ kind: 'nudge', rule: verdict.rule, ...text }], step }
}

/** Rules after which a session or its work is left alone, or something about it is not known. */
const NO_ADVISORY: ReadonlySet<RuleId> = new Set<RuleId>([
  'role', 'no-work', 'paused', 'permission-wait', 'owner-question', 'asked-owner', 'agent-blocked', 'working', 'interrupted', 'session-lost', 'facts-unknown', 'exit-routine', 'merged-unverified'
])

/** Advisory gates that may run now, when no other action goes out. The state and the next step stay as they are. */
function advisoryRun({ input, work }: Context, { rule }: Verdict): DriverAction[] {
  const { facts, settings } = input
  const { gates, git } = facts
  const ids = gates?.advisoryDue ?? []
  if (!work || !git || !gates || ids.length === 0 || !settings.runGates || !gates.approved || NO_ADVISORY.has(rule)) return []
  if (gates.running || gates.slotHeldBy !== undefined || gates.advisoryRunning || gates.tip !== git.tip) return []
  if (mergeCoverage(facts, work)?.state === 'covered' || tipInBase(git, work.base).merged === true) return []
  if (heldGuards(input, { kind: 'run-gates', gates: ids, tip: gates.tip }).length > 0) return []
  return [{ kind: 'run-gates', rule: 'run-gates', gates: [...ids], tip: gates.tip, advisory: true }]
}

/**
 * What the owner can lift. At the tip a review cap was reached on by the review tool's own count, or while
 * the verdict is not read, there is nothing to lift. The daily limit passes by itself.
 */
function liftableHolds({ hold }: Guarded, cap: RoundCap | undefined, { work, input }: Context): DriverHold[] {
  if (!work) return []
  const { review, git } = input.facts
  const isCounted = review !== null && review !== 'none' && review.round < input.settings.maxReviewRounds
  const capped = hold === 'cap' || (cap !== undefined && (cap.rule !== 'fix-review' || cap.tip !== git?.tip || isCounted))
  return [...(hold === 'uncertain' ? [hold] : []), ...(capped ? ['cap' as const] : [])]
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

/**
 * One fix round per distinct head whose review has findings, of the whole pull request or of a delta. A
 * clean review of the whole pull request at a head that is not among them starts the count again.
 */
function trackReviewRounds(list: readonly string[], work: WorkItem | null, { facts, settings }: DecideInput): string[] {
  const { pr, review } = facts
  if (!pr || pr === 'none' || pr.merged || !review || review === 'none' || review.head !== pr.head) return [...list]
  if (review.verdict === 'clean' && isWholeReview(review) && !list.includes(pr.head)) return []
  const failed = review.verdict === 'findings' && !findingsStand(review) && work?.criteria.some((c) => c.kind === 'review-clean')
  return failed ? addCapped(list, pr.head, Math.max(MAX_ROUND_ENTRIES, settings.maxReviewRounds + 1)) : [...list]
}

/**
 * The rounds as they count after what this pass read of the pull request. Those of CI and the review, and
 * a cap on them, end with a merge into the base: what follows on the branch is new work. A pull request
 * that was closed, or not read, ends nothing, or opening another one would be a way past the cap. The
 * numbers of a repository only go up, so a lower one is an earlier pull request and says nothing here.
 */
function roundsForPull(rounds: Rounds, facts: SessionFacts, work: WorkItem | null): Rounds {
  const { pr } = facts
  const { failedReviewHeads: _heads, roundsPr, roundCap, ...rest } = rounds
  if (!work || !pr || pr === 'none' || (roundsPr !== undefined && pr.number < roundsPr)) return rounds
  if (!pr.merged || targetsOtherBase(pr, work, facts.git)) return { ...rounds, roundsPr: pr.number }
  return { ...rest, failedCiHeads: [], ...(roundCap?.rule === 'fix-gates' ? { roundCap } : {}) }
}

// ---------------------------------------------------------------------------
// Alarms and escalation
// ---------------------------------------------------------------------------

interface Timing extends StallClock {
  lastProgressAt: number
  /** The gates of this tip wait for the slot. */
  slotWait?: DriverRecord['slotWait']
  /** What the work waits for, by name. */
  waitsOn: string
  waitsForMerge?: boolean
  /** Turns that changed nothing after a message, as of this pass. */
  idleTurns?: IdleTurns
  /** The state before this pass, when it is about the same work. */
  from?: WorkState
}

/** Something to tell once: `key` says what it is about. */
interface News {
  alarm: DriverAlarm
  key: string
}

/** Every alarm the state calls for; the caller drops those `raised` already. */
function dueAlarms(verdict: Verdict, factsKey: string, timing: Timing, raised: readonly string[], { work, criteria }: Context, { facts, settings, now, shadowedBy }: DecideInput): News[] {
  const news: News[] = []
  const minutes = (since: number): number => Math.floor((now - since) / MINUTE_MS)
  const tell = (kind: string, detail: string, about = factsKey): void => void news.push({ alarm: { kind, detail }, key: `${kind}:${verdict.state}:${about}` })
  // One key for ever: a configuration that keeps changing is told of once for the session.
  if (facts.gitConfigChanged && verdict.rule !== 'role' && shadowedBy === undefined) news.push({ alarm: { kind: 'git-config-changed', detail: GIT_CONFIG_CHANGED }, key: 'git-config-changed' })
  if (verdict.alarm) tell(verdict.alarm, verdict.reason, verdict.newsKey)
  // A wait for a person is news after one idle window, once for each wait (`since` tells one from the next).
  const waiting = shadowedBy === undefined ? ownerWaitNews({ rule: verdict.rule, session: facts.session, idleMinutes: settings.idleMinutes, now }) : null
  // Its key is the wait alone (not the state of the work), so a change of verdict during one wait does not tell it again.
  if (waiting) news.push({ alarm: { kind: 'owner-wait', detail: waiting.detail }, key: waiting.key })
  if (work) for (const { key, detail } of mergeNews(work, facts, criteria, raised)) news.push({ alarm: { kind: 'merged-unverified', detail }, key })
  if (verdict.state === 'working') {
    const since = Math.max(facts.session.statusSince, timing.lastProgressAt)
    if (now - since > settings.stuckMinutes * MINUTE_MS) tell('stuck', `working for ${minutes(since)} minutes with no new commit`, newsAbout('stuck', work, facts.git))
  }
  // A new commit starts the time again: CI on a new head is not a stall. An unknown state is only listed.
  const stall = verdict.state === 'unknown' ? null : stallKey(verdict.state, timing, timing.waitsOn, { now, told: raised })
  if (stall !== null) news.push({ alarm: { kind: 'stall', detail: `${stallText(timing, now, timing.waitsForMerge === true)}: ${verdict.reason}${siblingNote(facts.session)}` }, key: stall })
  const { slotWait } = timing
  if (slotWait && now - slotWait.since >= GATE_SLOT_WAIT_ALARM_MINUTES * MINUTE_MS && facts.gates?.slotHeldBy !== undefined) {
    const detail = `waited ${minutes(slotWait.since)} minutes for the gate slot, held by ${quoteName(facts.gates.slotHeldBy, 80)}`
    news.push({ alarm: { kind: 'gate-slot', detail }, key: `gate-slot:${slotWait.tip}:${slotWait.since}` })
  }
  const idle = timing.idleTurns
  if (idle && idle.turns >= IDLE_TURNS_AT) news.push({ alarm: { kind: 'idle-turns', detail: idleTurnsDetail(idle) }, key: `idle-turns:${idle.key}:${idle.since}` })
  if (transitionKind(timing.from, verdict.state) === 'reopen') tell('reopened', `the work was finished and has a step to do again: ${verdict.reason}`, newsAbout('reopened', work, facts.git, verdict.rule))
  return news
}

/**
 * The wait for the gate slot, from the first pass that found it taken. It goes on while the same gates
 * are due, also in a pass that found the slot free: another session may get it first. It is what the
 * `gate-slot` alarm counts from; what a stall is counted from is `excusedUntil`.
 */
function trackSlotWait({ slotWait, actions }: Guarded, before: DriverRecord['slotWait'], { facts, now }: DecideInput): DriverRecord['slotWait'] {
  const tip = facts.gates?.tip
  const known = before && before.tip === tip ? before : undefined
  if (slotWait && tip !== undefined) return known ?? { since: now, tip }
  return known && actions.some((a) => a.kind === 'run-gates' && !a.advisory) ? known : undefined
}

/**
 * What an escalation is about, or null when none is due. A stall is told of by `stallKey`, whatever other
 * facts change meanwhile. Work whose state is not known for an unread fact is told of once for its tip.
 */
function escalationKey(verdict: Verdict, factsKey: string, timing: Timing, told: readonly string[], { work, input: { facts, now } }: Context): string | null {
  if (verdict.escalate) return verdict.newsKey ?? factsKey
  const stall = stallKey(verdict.state, timing, timing.waitsOn, { now, told })
  return stall !== null && verdict.unread ? newsAbout('not-read', work, facts.git) : stall
}

/**
 * The passes in which something the work needs of the forge was not read: from the first one whose state
 * is not known for it, until everything was read again. A pass that did not come to look (git not read,
 * no branch) ends nothing.
 */
function trackUnread({ verdict, finished }: Pick<Judged, 'verdict' | 'finished'>, base: DriverRecord, isOtherWork: boolean, { work, input: { facts, now } }: Context): UnreadStretch | undefined {
  const before = isOtherWork ? undefined : base.unread
  if (!work || !facts.git) return before && { tip: before.tip, since: before.since }
  const { tip } = facts.git
  const stretch = { tip, since: before?.tip === tip ? before.since : now, ...(finished ? { finished } : {}) }
  if (!verdict.unread) return (before || finished) && !isForgeRead(work, facts) ? stretch : undefined
  const state = before?.held ?? { from: isOtherWork ? ('unknown' as const) : base.state, ...(base.lastTip !== undefined ? { fromTip: base.lastTip } : {}) }
  return { ...stretch, held: { ...state, part: verdict.unread } }
}

/** What the session itself says is read in every pass, so one of these that no longer holds is over. */
const SAID_BY_SESSION: ReadonlySet<RuleId> = new Set<RuleId>(['permission-wait', 'owner-question', 'asked-owner', 'agent-blocked'])

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

interface PassContext extends Context {
  interruption: Interruption
  roundsPr?: number
}

function buildContext(input: DecideInput, base: DriverRecord, resolved: ResolvedWork): PassContext {
  const { work: found, changed } = resolved
  const { interruptedAt, interruptedTip, interruptionOverAt } = base
  const interruption = trackInterruption({ ...(changed ? {} : { interruptedAt, interruptedTip }), interruptionOverAt }, input)
  const criteria = found ? evaluateCriteria(found, input.facts, input.settings.runGates) : []
  const work = found && withMergeMarks(found, input.facts, criteria, input.now)
  const rounds = roundsForPull(changed ? (resolved.rounds ?? NO_ROUNDS) : base, input.facts, work)
  const cap = rounds.roundCap
  const past = cap && capIsPast(cap, input.facts.git?.tip, criteria) ? cap.rule : null
  // Of every branch: the session is asked to close out as a whole.
  const unacknowledged = [...(work ? [work] : []), ...resolved.pastWork.map((p) => p.work)].flatMap(openMergesOf)
  return {
    input,
    work,
    noWork: resolved.none,
    ...(!found && resolved.kept ? { undriven: resolved.kept } : {}),
    criteria,
    unverified: work ? mergedWithout(work, input.facts, criteria) : [],
    unacknowledged,
    mergesInWorktree: withMergesOfOthers(unacknowledged, input.worktreeMerges),
    interrupted: interruption.interruptedAt !== undefined,
    interruption,
    // Work that got past the check starts its rounds again.
    failedGateTips: trackGateRounds(past === 'fix-gates' ? [] : rounds.failedGateTips, work, input),
    failedCiHeads: trackCiRounds(past === 'fix-ci' ? [] : rounds.failedCiHeads, work, input),
    failedReviewHeads: trackReviewRounds(past === 'fix-review' ? [] : (rounds.failedReviewHeads ?? []), work, input),
    ...(rounds.roundsPr !== undefined ? { roundsPr: rounds.roundsPr } : {}),
    ...(cap && !past ? { roundCap: cap } : {})
  }
}

interface Outcome {
  ctx: PassContext
  kept: WorkItem | null
  pastWork: PastWork[]
  decision: DriverDecision
  stateSince: number
  lastProgressAt: number
  slotWait?: DriverRecord['slotWait']
  excusedUntil?: number
  unread?: UnreadStretch
  wait?: DriverRecord['wait']
  idleTurns?: IdleTurns
  escalationOpen: boolean
  tip?: string
  step?: DueStep
  roundCap?: RoundCap
  holds: DriverHold[]
  alarmKeys: string[]
  escalated: string[]
  chatReading?: ChatReading
}

const withoutUndefined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T

/** Since when the worktree of a session that is gone is on another branch than its work. A pass that finds it on no branch, or cannot read it, changes nothing. */
function trackLeftBranch({ leftBranchAt }: DriverRecord, kept: WorkItem | null, { session, git, worktreeOn }: SessionFacts, now: number): number | undefined {
  if (session.present || !kept || (git && worktreeOn === undefined)) return undefined
  return leftBranchAt ?? (worktreeOn ? now : undefined)
}

/** Statuses in which the turn of a session is over, so that its last reported end is its own. A turn that ended in `error` is over, and is passed over without being counted. */
const TURN_OVER: ReadonlySet<string> = new Set(['done', 'idle', 'error'])

/** Turns after a message that changed nothing. A session Orca does not list, or one without a turn reported, keeps its count. */
function idleTurnsOf({ facts, record }: Pick<DecideInput, 'facts' | 'record'>, base: DriverRecord, { otherWork, criteria, interrupted }: { otherWork: boolean; criteria: readonly CriterionResult[]; interrupted: boolean }): IdleTurns | undefined {
  const before = otherWork ? undefined : base.idleTurns
  // Only a session whose turn is over is looked at: while one runs, waits at a prompt or is cut off, the last reported end is the one before it.
  if (!facts.session.present || !TURN_OVER.has(facts.session.status)) return before
  const { git, pr, review, holds } = facts
  // A part that was not read (the forge failed) is no sign of progress or of none: the count stays as it was.
  if (!git || facts.prSource === 'error' || facts.reviewSource === 'error') return before
  const progressKey = progressKeyOf({
    tip: git.tip,
    dirty: git.dirty,
    untracked: git.untracked,
    ahead: git.ahead,
    pushed: git.upstream !== null && git.upstream !== undefined,
    ...(pr && pr !== 'none' ? { prHead: pr.head, prMerged: pr.merged } : {}),
    ...(review && review !== 'none' ? { reviewHead: review.head } : {}),
    ownerQuestionOpen: holds.ownerQuestionOpen,
    // What the driver itself does (it runs the gates) is left out: only the criteria a session moves count, and the gate criterion is the driver's.
    checks: criteria.filter((c) => c.kind !== 'gates-pass').map((c) => `${c.id}:${c.status}`).join(',')
  })
  // The newest message before the turn ended: one sent after it belongs to the next turn.
  const ended = facts.session.lastTurnEndedAt ?? before?.countedEnd ?? 0
  // A nudge counts when it is well formed and is recorded as sent: one that may not have arrived is no proof of a message that was read; the newest is found without spreading the list.
  const lastMessageAt = objectsIn(record?.nudges).reduce<number | undefined>(
    (newest, n) => (Number.isFinite(n.at) && n.result === 'sent' && typeof n.rule === 'string' && typeof n.factsKey === 'string' && n.clearedAt === undefined && n.at < ended && (newest === undefined || n.at > newest) ? n.at : newest),
    undefined
  )
  return trackIdleTurns({ ...(before ? { before } : {}), progressKey, lastTurnEndedAt: ended, interrupted: interrupted || facts.session.status === 'error', ...(lastMessageAt !== undefined ? { lastMessageAt } : {}) })
}

/** The record after this pass. Nudges, intent, receipts and `rev` stay as they are. */
function nextRecord({ record: before, facts, identity, now }: DecideInput, base: DriverRecord, outcome: Outcome): DriverRecord {
  const { ctx, decision, tip } = outcome
  const { held: _held, interruptedAt: _interruptedAt, interruptedTip: _tip, interruptionOverAt: _over, step: _step, roundCap: _roundCap, unverified: _unverified, holds: _holds, pastWork: _pastWork, slotWait: _slotWait, excusedUntil: _excusedUntil, unread: _unread, escalationOpen: _open, failedReviewHeads: _heads, roundsPr: _pr, wait: _wait, leftBranchAt: _leftBranch, idleTurns: _idle, notedStop, ...rest } = base
  const leftBranchAt = trackLeftBranch(base, outcome.kept, facts, now)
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
    ...(leftBranchAt !== undefined ? { leftBranchAt } : {}),
    ...(tip !== undefined ? { lastTip: tip } : {}),
    ...withoutUndefined(ctx.interruption),
    failedGateTips: ctx.failedGateTips,
    failedCiHeads: ctx.failedCiHeads,
    ...(ctx.failedReviewHeads.length > 0 ? { failedReviewHeads: ctx.failedReviewHeads } : {}),
    ...(ctx.roundsPr !== undefined && ctx.failedCiHeads.length + ctx.failedReviewHeads.length > 0 ? { roundsPr: ctx.roundsPr } : {}),
    // A turn that runs ends the stop.
    ...(notedStop && facts.session.status !== 'working' ? { notedStop } : {}),
    ...(outcome.slotWait ? { slotWait: outcome.slotWait } : {}),
    ...(outcome.excusedUntil !== undefined ? { excusedUntil: outcome.excusedUntil } : {}),
    ...(outcome.unread ? { unread: outcome.unread } : {}),
    // A pass that has not the whole message leaves the last reading, which names its message, as it is.
    ...(outcome.chatReading ? { chatReading: outcome.chatReading } : {}),
    ...(outcome.wait ? { wait: outcome.wait } : {}),
    ...(outcome.idleTurns ? { idleTurns: outcome.idleTurns } : {}),
    ...(outcome.escalationOpen ? { escalationOpen: true as const } : {}),
    ...(outcome.step ? { step: outcome.step } : {}),
    ...(outcome.roundCap ? { roundCap: outcome.roundCap } : {}),
    ...(decision.unverified ? { unverified: decision.unverified } : {}),
    ...(outcome.holds.length > 0 ? { holds: outcome.holds } : {}),
    ...(outcome.pastWork.length > 0 ? { pastWork: outcome.pastWork } : {}),
    alarmsRaised: outcome.alarmKeys.reduce((list, key) => addCapped(list, key, MAX_ALARMS_RAISED), [...base.alarmsRaised]),
    escalated: outcome.escalated,
    lastProgressAt: outcome.lastProgressAt
  }
}

/** The judgement with a reason that says so when the base the project's rules name is not there and the work goes on with the one it has. */
function withBaseNote(judged: Judged, { work, input: { policy, facts } }: Context): Judged {
  const note = baseKept(work, policy, facts.git)
  return note ? { ...judged, verdict: { ...judged.verdict, reason: `${judged.verdict.reason} Mind that ${note}.` } } : judged
}

/** The whole rule set for one session: the next record and the decision. The input is not changed. */
export function decideSession(given: DecideInput): { record: DriverRecord; decision: DriverDecision } {
  const { identity, now } = given
  const base = given.record ?? initialRecord(identity, now)
  const found = resolveWork(given)
  const known = found.work && withMergeRead(found.work, given.facts, now)
  const resolved: ResolvedWork = { ...found, work: known, kept: known && found.kept?.key === known.key ? known : found.kept }
  // The one place where the merge that was read before stands in; everything after it sees these facts only.
  const facts = known ? withKnownMerge(given.facts, known) : given.facts
  const input: DecideInput = { ...given, facts }
  const ctx = buildContext(input, base, resolved)
  const { verdict: ruled, roundCap, workStep, finished, retirementDue, chatReading } = withBaseNote(applyRules(ctx), ctx)
  // The key of the state the rules gave: at a nudge cap it stays the key the nudges were counted for.
  const factsKey = computeFactsKey(ruled.state, facts, {
    asksForGates: ctx.criteria.some((c) => c.kind === 'gates-pass'),
    asksForConflict: [ruled.rule, ruled.then].includes('resolve-conflict')
  })
  const guards = applyGuards(ctx, ruled, factsKey)
  const { verdict, actions: guarded, held, step } = guards

  // A pass whose state is not known for an unread fact moves no clock: the state before goes on through it and after it.
  const isHeld = verdict.unread !== undefined
  const was = base.unread?.held?.from ?? base.state
  const stateChanged = input.record !== null && was !== verdict.state && (!isHeld || resolved.changed)
  const tip = facts.git?.tip ?? base.lastTip
  const tipChanged = base.lastTip !== undefined && tip !== base.lastTip
  const stateSince = stateChanged ? now : base.stateSince
  const lastProgressAt = stateChanged || tipChanged ? now : base.lastProgressAt

  const unread = trackUnread({ verdict, finished }, base, resolved.changed, ctx)
  const from = input.record && !resolved.changed ? was : undefined
  const waited = resolved.changed ? undefined : base.slotWait
  const slotWait = isHeld ? waited : trackSlotWait(guards, waited, input)
  // Only while another session is seen in the slot: a run that could start and does not is a standstill.
  // A run of the required gates has a state of its own, which is no stall. A merge of another session is told of there.
  const waitsForOthers = verdict.rule === 'merged-unverified' && waitsOnMergeOfOthers(ctx)
  const excused = guards.slotWait === true || facts.gates?.advisoryRunning === true || waitsForOthers
  const excusedUntil = excused ? now : base.excusedUntil
  const quietSince = isHeld && unread ? unread.since : quietSinceOf({ stateSince, lastProgressAt, excusedUntil })
  const wait = trackWait(verdict, base.wait, now)
  const idleTurns = idleTurnsOf(input, base, { otherWork: resolved.changed, criteria: ctx.criteria, interrupted: ctx.interrupted })
  const waiting = { state: verdict.state, ...(held ? { held } : {}) }
  const timing: Timing = { quietSince, ...(wait && !isHeld ? { waitSince: wait.since } : {}), waitsOn: wait?.on ?? verdict.rule, lastProgressAt, ...(slotWait && !isHeld ? { slotWait } : {}), stallMinutes: stallMinutesOf(waiting, input.settings.stallMinutes), waitsForMerge: waitsForMerge(waiting), from, ...(idleTurns ? { idleTurns } : {}) }
  const news = dueAlarms(verdict, factsKey, timing, base.alarmsRaised, ctx, input).filter((n) => !base.alarmsRaised.includes(n.key))

  const escalatedBefore = resolved.changed || resolved.newCriteria ? [] : base.escalated
  const about = escalationKey(verdict, factsKey, timing, escalatedBefore, ctx)
  const isNews = about !== null && !escalatedBefore.includes(about)
  // A stall must not take the place of the step that is due. Its alarm tells of it in this pass, so it is no news in the next one.
  const escalate = isNews && (verdict.escalate || guarded.length === 0)
  const escalated = isNews ? addCapped(escalatedBefore, about, MAX_ESCALATED) : [...escalatedBefore]
  // While nothing is known of the work, what was open stays open.
  const isOpen = about !== null ? escalated.includes(about) : isHeld && escalated.length > 0 && base.escalationOpen === true && !SAID_BY_SESSION.has(base.rule)
  const summary = oneLine(`${ctx.work ? `${quoteName(ctx.work.branch)}: ` : ''}${verdict.reason}`, 1_000)
  const actions: DriverAction[] = escalate ? [{ kind: 'escalate', rule: verdict.rule, summary }] : guarded.length > 0 ? guarded : advisoryRun(ctx, verdict)

  const unverified = ctx.work ? shownUnverified(ctx.work, facts, ctx.criteria) : []
  const decision: DriverDecision = {
    state: verdict.state,
    rule: verdict.rule,
    reason: verdict.reason,
    criteria: ctx.criteria,
    next: verdict.next ?? null,
    actions,
    ...(held ? { held } : {}),
    ...(guards.guards?.length ? { guards: guards.guards } : {}),
    ...(workStep ? { workStep: { rule: workStep, progressKey: progressKey(workStep, facts, ctx.work?.key ?? '') } } : {}),
    alarms: news.map((n) => n.alarm),
    factsKey,
    ...(step ? { progressKey: step.progressKey } : {}),
    ...(unverified.length > 0 ? { unverified } : {})
  }
  const kept = ctx.work && resolved.kept?.key === ctx.work.key ? ctx.work : resolved.kept
  // An existing merge can predate verification. A failed registration check has no git
  // facts and changes the verdict, so retain the earlier tip before that happens.
  const previousMerge = kept && base.work?.key === kept.key && base.lastTip === tip &&
    (base.state === 'merged' || base.rule === 'exit-routine' || kept.retirementTip === tip || kept.exitAskedTip === tip)
  const retiring = kept && input.settings.verifyRetirement && tip && !facts.worktreeOn &&
    (previousMerge || (retirementDue && facts.git))
  const dirty = facts.git && facts.worktreeOn === undefined && facts.git.treeUnknown === undefined
    ? facts.git.dirty + facts.git.untracked > 0
    : kept?.retirementDirty || base.state === 'needs_commit'
  const record = nextRecord(input, base, {
    ctx,
    kept: kept && retiring ? { ...kept, retirementTip: tip, retirementDirty: dirty } : kept,
    pastWork: resolved.pastWork,
    decision,
    stateSince,
    lastProgressAt,
    ...(slotWait ? { slotWait } : {}),
    ...(excusedUntil !== undefined ? { excusedUntil } : {}),
    ...(unread ? { unread } : {}),
    ...(chatReading ? { chatReading } : {}),
    ...(wait ? { wait } : {}),
    ...(idleTurns ? { idleTurns } : {}),
    escalationOpen: isOpen,
    tip,
    step,
    roundCap,
    holds: liftableHolds(guards, roundCap, ctx),
    alarmKeys: news.map((n) => n.key),
    escalated
  })
  return { record, decision }
}

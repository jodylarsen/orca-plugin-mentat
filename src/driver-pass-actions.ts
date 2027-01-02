/**
 * Carrying out what a pass decided (docs/session-driver.md sections 4.2 and 7): the messages to
 * sessions, the start of a gate run, and the `would` lines for what was held back.
 *
 * Every action has the same order: the intent goes to disk, everything is read again and decided
 * again, and only the same decision on fresh facts is carried out. Escalations send nothing.
 */
import { isDeepStrictEqual } from 'node:util'
import { HOUR_MS, MAX_NUDGES_PER_HOUR, type DeliveryLedger } from './driver-deliveries'
import { holdFact, holdReason, promptBinding } from './driver-facts'
import { sessionLabel, type RemoteFacts, type Target } from './driver-pass-facts'
import { canonicalPath } from './driver-place'
import { changedReason, draftProblem, planFor, rememberSimulated, secondLook, type Plan, type SecondLook } from './driver-pass-look'
import { entryFor, errorText, journal, updateOutcome, type GateRunRequest, type NudgeSendResult, type Outcome, type PassRun } from './driver-pass-run'
import type { DriverAction, DriverDecision, DriverRecord, GateBinding, GateDef, GuardId, NoWorkCode, NudgeRecord } from './driver-types'
import { dueAdvisoryGates, gateCommandHash, isDiffGuardsGate } from './quality-gates'
import { currentStop, hasOpenWork, noWorkCode, noWorkNote, stopNote, stopText, withStop } from './driver-stops'
import { recordNudge, withAdvisoryRun, withIntent } from './session-driver'
import { hostNamesOf } from './driver-host-names'
import { isTimeWait, waitsForMerge } from './session-driver-guards'
import { baseNotFound } from './work-item'

export const MAX_NUDGES_PER_PASS = 3
/** Attempts Orca refused in one pass. They are no messages, so they do not use up the limit on those. */
export const MAX_REFUSED_PER_PASS = 10
/** Orca refused a message: the same one is not tried again for this long. */
const REFUSED_WAIT_MS = 30 * 60_000
const MAX_WOULD_SEEN = 5_000

type Nudge = Extract<DriverAction, { kind: 'nudge' }>
type GateRun = Extract<DriverAction, { kind: 'run-gates' }>

const nudgeOf = (d: DriverDecision): Nudge | undefined => d.actions.find((a): a is Nudge => a.kind === 'nudge')
const gateRunOf = (d: DriverDecision): GateRun | undefined => d.actions.find((a): a is GateRun => a.kind === 'run-gates')

// ---------------------------------------------------------------------------
// The journal lines for what was not done
// ---------------------------------------------------------------------------

type Doing = 'nudge' | 'run-gates'

/** What a line is about. One about a run of advisory gates is about the commit, whatever else is going on with the work; one about a message never is. */
function subjectOf(decision: DriverDecision, event: Doing): string {
  const run = event === 'run-gates' ? gateRunOf(decision) : undefined
  return run?.advisory ? `advisory ${run.tip} ${run.gates.join()}` : decision.factsKey
}

const onceKey = ({ o, decision }: Plan, event: Doing, held: boolean, guard?: GuardId): string => JSON.stringify([o.target.identity.key, guard, subjectOf(decision, event), `${held ? 'held ' : ''}${event}`])

const wasRemembered = (run: PassRun, plan: Plan, event: Doing, held = false): boolean => run.deps.memory.wouldSeen.has(onceKey(plan, event, held))

/** False when it was remembered already. */
function rememberOnce(run: PassRun, plan: Plan, event: Doing, held = false, guard?: GuardId): boolean {
  const { wouldSeen } = run.deps.memory
  const key = onceKey(plan, event, held, guard)
  if (wouldSeen.has(key)) return false
  if (wouldSeen.size >= MAX_WOULD_SEEN) wouldSeen.clear()
  wouldSeen.add(key)
  return true
}

function noteNotDone(run: PassRun, { o, decision }: Plan, event: Doing, why: string, held: boolean, guard?: GuardId): void {
  const gates = event === 'run-gates' ? gateRunOf(decision) : undefined
  const next = gates?.advisory ? `; ${namesOf(gates.gates, true)}` : decision.next ? `; next: ${decision.next}` : ''
  journal(run, [entryFor(run, { target: o.target, decision }, { event, result: 'would', ...(gates ? { rule: gates.rule } : {}), detail: `${why}${next}`, ...(held ? { held } : {}), ...(guard ? { guard } : {}) })])
}

/** What is due and was held back, and why: one line per session and facts key. */
function noteHold(run: PassRun, plan: Plan, event: Doing, why: string, guard?: GuardId): void {
  if (rememberOnce(run, plan, event, true, guard)) noteNotDone(run, plan, event, why, true, guard)
}

/** It would have been done now, were the driver allowed to act here; the decision made with the real settings says why it is not. */
function noteWould(run: PassRun, plan: Plan, event: Doing): void {
  const { mode } = run.deps.settings
  noteNotDone(run, plan, event, plan.o.decision.held ?? (mode === 'observe' ? 'observe mode' : 'the driver may not act here'), false)
}

// ---------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------

/** Where the intent of an action is kept: a run of advisory gates holds no message back. */
const intentOf = (action: Nudge | GateRun): typeof withIntent => (action.kind === 'run-gates' && action.advisory ? withAdvisoryRun : withIntent)

function writeIntent(run: PassRun, o: Outcome, action: Nudge | GateRun, binding?: GateBinding): string | null {
  const requestKey = run.deps.requestKey()
  const { factsKey } = o.decision
  const intent = { action: action.kind, rule: action.rule, factsKey, requestKey, startedAt: run.deps.now(), ...(binding ? { binding } : {}) }
  return updateOutcome(run, o, (r) => intentOf(action)(r, intent)) ? requestKey : null
}

/** The action is off: clear its intent and say why. */
function cancel(run: PassRun, o: Outcome, action: Nudge | GateRun, why: string): void {
  updateOutcome(run, o, (r) => intentOf(action)(r, null))
  journal(run, [entryFor(run, o, { event: action.kind, result: 'would', held: true, rule: action.rule, detail: `called off: ${why}` })])
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Messages of the last hour, over all sessions; text when that is not known. */
function sentLastHour({ deps }: PassRun, real: boolean): number | string {
  try {
    return [...deps.deliveries.times(), ...(real ? [] : deps.memory.simulatedTimes)].filter((at) => deps.now() - at < HOUR_MS).length
  } catch (err: unknown) {
    return `it is not known how many messages went out: ${errorText(err)}`
  }
}

/** Orca refused a message about this very step a short time ago. */
function refusedLately({ record, decision }: Plan, now: number): boolean {
  const isSame = (n: NudgeRecord): boolean => (n.progressKey !== undefined ? n.progressKey === decision.progressKey : n.factsKey === decision.factsKey)
  return record.nudges.some((n) => n.result === 'failed' && n.clearedAt === undefined && isSame(n) && now - n.at < REFUSED_WAIT_MS)
}

/** Why no message goes out now whatever the session needs, or null. */
function sendingStopped(run: PassRun, plan: Plan): string | null {
  const { deps, simulated } = run
  if (run.blocked) return run.blocked
  const lastHour = sentLastHour(run, plan.real)
  const sent = run.sent + (plan.real ? 0 : simulated.sent)
  const refused = run.refused + (plan.real ? 0 : simulated.refused)
  if (typeof lastHour === 'string') return lastHour
  if (sent >= MAX_NUDGES_PER_PASS) return `${MAX_NUDGES_PER_PASS} messages went out in this pass`
  if (refused >= MAX_REFUSED_PER_PASS) return `Orca refused ${refused} messages in this pass`
  if (lastHour >= MAX_NUDGES_PER_HOUR) return `${lastHour} messages went out in the last hour (limit ${MAX_NUDGES_PER_HOUR})`
  if (refusedLately(plan, deps.now())) return 'Orca refused this message a short time ago'
  return plan.real ? deps.mayAct(plan.o.target.identity.project, hostNamesOf(plan.o.target.identity)) : null
}

interface ConfirmedNudge {
  look: SecondLook
  nudge: Nudge
  processIncarnation?: string
  ptyId?: string
}

async function trySend(run: PassRun, { look, nudge, processIncarnation, ptyId }: ConfirmedNudge, requestKey: string, version: number | undefined): Promise<NudgeSendResult> {
  try {
    const { deps } = run
    const { identity } = look.target
    const settings = deps.settingsNow()
    const authorizationProblem = () => {
      if (deps.inputVersion?.(identity) !== version) return 'a session changed during the second look'
      const stopped = deps.mayAct(identity.project)
      if (stopped) return stopped
      const current = deps.settingsNow()
      if (current.mode !== 'act' || !isDeepStrictEqual(settings, current)) return 'the driver settings changed'
      const policy = deps.readPolicy()
      if (policy.error || policy.approvedSha256 !== look.policySha256) return 'the approved project rules changed'
      const holds = deps.holds(undefined, deps.memory.repoNames ?? undefined)
      if ('error' in holds) return 'the current holds could not be read'
      return holdReason(holdFact(identity, holds.sources))
    }
    // Keep the conversation in the pass. The transport receives a comparison, never a copy.
    const { updatedAt, lastAssistantMessage } = (look.target.entry?.agent ?? {}) as Record<string, unknown>
    const sameTurn = (fresh: unknown) => {
      const row = fresh as Record<string, unknown>
      return row.updatedAt === updatedAt && row.lastAssistantMessage === lastAssistantMessage
    }
    return await deps.sendNudge({ identity, authorizationProblem, subject: nudge.subject, body: nudge.body, requestKey, ...(processIncarnation ? { processIncarnation, ptyId, sameTurn } : {}) })
  } catch (err: unknown) {
    // It broke somewhere on the way: the message may have been delivered.
    return { result: 'unknown', detail: errorText(err) }
  }
}

/** Change the ledger; when that fails nothing more goes out in this pass, and the text says why. */
function inLedger(run: PassRun, change: (ledger: DeliveryLedger) => void): string | null {
  try {
    change(run.deps.deliveries)
    return null
  } catch (err: unknown) {
    const why = `the list of messages sent could not be written: ${errorText(err)}`
    run.errors.push(why)
    run.blocked ??= why
    return why
  }
}

const JOURNAL_RESULT = { sent: 'done', failed: 'failed', unknown: 'unknown' } as const

/** The message, when the second look calls for the very one that was planned; else why it is off. */
async function confirmNudge(run: PassRun, plan: Plan): Promise<ConfirmedNudge | string> {
  const look = await secondLook(run, plan)
  if (typeof look === 'string') return look
  const nudge = nudgeOf(look.decision)
  const { factsKey, progressKey } = plan.decision
  const isSame = nudge?.rule === nudgeOf(plan.decision)?.rule && look.decision.factsKey === factsKey && look.decision.progressKey === progressKey
  if (!nudge || !isSame) return changedReason(look.decision)
  if (look.target.identity.kind === 'terminal') {
    const first = plan.o.target.entry
    const last = look.target.entry
    const binding = first && promptBinding(first.agent, first.terminal)
    if (!binding || !last || !isDeepStrictEqual(binding, promptBinding(last.agent, last.terminal)) ||
        first.identity.paneKey !== last.identity.paneKey || first.identity.agent !== last.identity.agent) {
      return 'could not confirm the same live agent in the worker terminal'
    }
    return { look, nudge, processIncarnation: binding.incarnation, ptyId: binding.ptyId }
  }
  return { look, nudge }
}

const nudgeRecord = ({ decision }: Plan, rule: NudgeRecord['rule'], at: number, result: NudgeRecord['result']): NudgeRecord => ({
  at,
  rule,
  factsKey: decision.factsKey,
  ...(decision.progressKey !== undefined ? { progressKey: decision.progressKey } : {}),
  result
})

/** The prompt waits for the supervisor to be identified (the guard `no-sender`). It was not sent and not refused: nothing is counted against the work. */
function waitForSender(run: PassRun, plan: Plan, why: string): void {
  if (plan.real) run.waitingForSender += 1
  noteHold(run, plan, 'nudge', why)
}

/** Everything but the message: observe mode, or a project the driver may not act in. */
async function simulateSend(run: PassRun, plan: Plan): Promise<void> {
  const confirmed = await confirmNudge(run, plan)
  if (typeof confirmed === 'string') return noteHold(run, plan, 'nudge', `called off: ${confirmed}`, plan.o.retirementHold ? 'retirement' : undefined)
  const nobody = run.deps.senderProblem()
  if (nobody) return waitForSender(run, plan, nobody)
  rememberSimulated(run, plan.record, nudgeRecord(plan, confirmed.nudge.rule, run.deps.now(), 'sent'))
  run.simulated.sent += 1
  noteWould(run, plan, 'nudge')
}

async function sendOne(run: PassRun, plan: Plan): Promise<void> {
  const { o } = plan
  const planned = nudgeOf(plan.decision)!
  const version = run.deps.inputVersion?.(o.target.identity)
  const requestKey = writeIntent(run, o, planned)
  if (!requestKey) return
  const confirmed = await confirmNudge(run, plan)
  if (o.retirementHold) {
    updateOutcome(run, o, (r) => withIntent(r, null))
    return noteHold(run, plan, 'nudge', o.retirementHold, 'retirement')
  }
  if (typeof confirmed === 'string') return cancel(run, o, planned, confirmed)
  const { nudge } = confirmed
  // Asked again, with nothing awaited from here to the sending: without a sender Orca is not asked, so it is no refusal.
  const nobody = run.deps.senderProblem()
  if (nobody) {
    run.waitingForSender += 1
    return cancel(run, o, planned, nobody)
  }
  const at = run.deps.now()
  // Entered first: a message that is not in the ledger must not go out.
  const notEntered = inLedger(run, (ledger) => ledger.note({ id: requestKey, at, result: 'unknown' }))
  if (notEntered) return cancel(run, o, planned, notEntered)
  const { result, requestId, detail, held, verificationTimeout } = await trySend(run, confirmed, requestKey, version)
  if (verificationTimeout) run.verificationProblem = 'verification of worker input timed out'
  if (held && result === 'failed') {
    inLedger(run, ledger => ledger.settle(requestKey, result))
    o.inputHold = detail ?? 'input was held before writing'
    return cancel(run, o, planned, o.inputHold)
  }
  if (result === 'failed') run.refused += 1
  else run.sent += 1
  inLedger(run, (ledger) => ledger.settle(requestKey, result))
  updateOutcome(run, o, (r) => withIntent(recordNudge(r, { ...nudgeRecord(plan, nudge.rule, at, result), ...(requestId ? { requestId } : {}) }), null))
  journal(run, [entryFor(run, o, { event: 'nudge', result: JOURNAL_RESULT[result], detail: detail ?? nudge.subject })])
}

/** What really goes out comes first, so that nothing that is only noted takes its place; then the longest idle. */
const inOrder = (a: Plan, b: Plan): number => Number(b.real) - Number(a.real) || a.o.facts.session.statusSince - b.o.facts.session.statusSince

/** Send the messages that are due, within the caps of the pass and the hour. */
async function sendNudges(run: PassRun, plans: readonly Plan[]): Promise<void> {
  const due = plans.filter(p => nudgeOf(p.decision) && !p.o.recovered)
  const terminals = due.filter(p => p.real && p.o.target.identity.kind === 'terminal')
  if (terminals.length && !run.world.entries.some(e => e.reachable && promptBinding(e.agent, e.terminal))) {
    run.missingBindings = 'Orca could not verify a live process for any local agent terminal'
  }
  for (const plan of due) {
    // Old hosts and panes that have returned to a shell can stay listed indefinitely.
    // Hold once before writing an intent. confirmNudge repeats the check on the fresh listing.
    const { entry, identity } = plan.o.target
    if (identity.kind === 'chat' && run.deps.chatNudgeProblem) {
      plan.o.inputHold = run.deps.chatNudgeProblem
      noteHold(run, plan, 'nudge', run.deps.chatNudgeProblem)
      continue
    }
    if (identity.kind === 'terminal' && (!entry || !promptBinding(entry.agent, entry.terminal))) {
      plan.o.inputHold = 'could not verify a live worker process in the terminal'
      noteHold(run, plan, 'nudge', plan.o.inputHold)
      continue
    }
    const nobody = run.blocked ? null : run.deps.senderProblem()
    if (nobody) {
      waitForSender(run, plan, nobody)
      continue
    }
    // The draft is looked for first: while there is one, the longer look is not worth its reads.
    const stopped = sendingStopped(run, plan) ?? (await draftProblem(run, plan.o.target.identity))
    if (stopped) noteHold(run, plan, 'nudge', stopped)
    else await (plan.real ? sendOne : simulateSend)(run, plan)
  }
}

// ---------------------------------------------------------------------------
// Gate runs
// ---------------------------------------------------------------------------

/** What a decision to run gates comes down to: the gates, and everything they were decided on. */
interface GatePlan {
  gates: GateDef[]
  advisory: boolean
  binding: GateBinding
}

function gatePlan({ identity }: Target, action: GateRun, remote: RemoteFacts, record: DriverRecord, policySha256: string, now: number): GatePlan {
  const { policy, mergeBase, git } = remote
  const wanted = new Set([...action.gates, ...dueAdvisoryGates(policy, action.tip, record.receipts, { mergeBase, now })])
  // Without a merge base a diff guard settles nothing.
  const gates = (policy?.gates ?? []).filter((g) => wanted.has(g.id) && (mergeBase || !isDiffGuardsGate(g)))
  const commands = Object.fromEntries(gates.map((g) => [g.id, gateCommandHash(g, mergeBase, { projectGates: policy?.gates })]))
  return { gates, advisory: action.advisory === true, binding: { project: identity.project, worktreePath: canonicalPath(identity.worktreePath), branch: git?.branch ?? '', tip: action.tip, policySha256, commands } }
}

const BOUND_TO: ReadonlyArray<[keyof GateBinding, string]> = [
  ['project', 'project'],
  ['worktreePath', 'worktree'],
  ['branch', 'branch'],
  ['tip', 'tip'],
  ['policySha256', 'approved project rules'],
  ['commands', 'commands']
]

/** What of the decision no longer holds, or null. */
function bindingProblem(before: GateBinding, now: GateBinding): string | null {
  const changed = BOUND_TO.find(([field]) => !isDeepStrictEqual(before[field], now[field]))
  return changed ? `the ${changed[1]} changed` : null
}

/** The request, made from the second look only, or why the run is off. */
function gateRequest(run: PassRun, look: SecondLook | string, planned: GatePlan, requestKey: string): GateRunRequest | string {
  if (typeof look === 'string') return look
  const action = gateRunOf(look.decision)
  const { identity } = look.target
  if (!action) return changedReason(look.decision)
  if (Boolean(action.advisory) !== planned.advisory) return 'other gates are due now'
  const { gates, binding } = gatePlan(look.target, action, look.remote, look.record, look.policySha256, run.deps.now())
  const changed = bindingProblem(planned.binding, binding)
  if (changed) return changed
  const { mergeBase, policy } = look.remote
  const currentHashes = new Set((policy?.gates ?? []).map((g) => gateCommandHash(g, mergeBase, { projectGates: policy?.gates })))
  return { key: identity.key, requestKey, identity, policySha256: look.policySha256, worktreePath: binding.worktreePath, tip: action.tip, ...(mergeBase ? { mergeBase } : {}), gates, projectGates: policy?.gates ?? [], ...(action.advisory ? { advisory: true } : {}), currentHashes }
}

/** The gates of a run, for the journal. */
const namesOf = (ids: readonly string[], advisory = false): string => `${advisory ? 'advisory: ' : ''}${ids.join(', ')}`

/** Start the gate job; it asks again before each gate whether it may go on. */
async function startOne(run: PassRun, plan: Plan, planned: GatePlan): Promise<void> {
  const { o } = plan
  const action = gateRunOf(plan.decision)!
  const requestKey = writeIntent(run, o, action, planned.binding)
  if (!requestKey) return
  const request = gateRequest(run, await secondLook(run, plan), planned, requestKey)
  if (typeof request === 'string') return cancel(run, o, action, request)
  if (!run.deps.startGateRun(request)) return cancel(run, o, action, 'another gate run is in progress')
  run.started += 1
  journal(run, [entryFor(run, o, { event: 'run-gates', result: 'done', rule: action.rule, detail: namesOf(request.gates.map((g) => g.id), request.advisory) })])
}

async function simulateStart(run: PassRun, plan: Plan, planned: GatePlan): Promise<void> {
  const request = gateRequest(run, await secondLook(run, plan), planned, '')
  if (typeof request === 'string') return noteHold(run, plan, 'run-gates', `called off: ${request}`)
  run.simulated.started += 1
  rememberOnce(run, plan, 'run-gates')
  noteWould(run, plan, 'run-gates')
}

/** Why no gate job starts for this session now, or null. */
function startStopped(run: PassRun, { o, real }: Plan, { tip, advisory = false }: GateRun): string | null {
  const { deps, simulated } = run
  const { identity } = o.target
  const givenUp = deps.gatesGivenUp(identity.key, tip, advisory)
  // The session may go on while its advisory gates run, so that a run of those is given up is no fault.
  if (givenUp && !advisory) run.errors.push(`${sessionLabel(identity)}: the last gate run was given up: ${givenUp}`)
  const taken = deps.gateJob() || (!real && simulated.started > 0) ? 'another gate run is in progress' : null
  return run.blocked ?? (real ? deps.mayAct(identity.project, hostNamesOf(identity)) : null) ?? deps.readPolicy().refused ?? givenUp ?? taken
}

/** Start one gate job, required gates first, then for the session idle longest. The others wait: one runs on the machine at a time. */
async function startGates(run: PassRun, plans: readonly Plan[]): Promise<void> {
  const isAdvisory = ({ decision }: Plan): boolean => gateRunOf(decision)?.advisory === true
  const due = plans.filter((p) => gateRunOf(p.decision) && !p.o.recovered)
  for (const plan of [...due.filter((p) => !isAdvisory(p)), ...due.filter(isAdvisory)]) {
    const { o, real, decision, record } = plan
    const action = gateRunOf(decision)!
    // Nothing runs, so the gates stay due: once noted, it is the next session's turn.
    if (!real && wasRemembered(run, plan, 'run-gates')) continue
    const stopped = startStopped(run, plan, action)
    const planned = gatePlan(o.target, action, o.remote, record, run.policySha256, run.now)
    if (stopped) noteHold(run, plan, 'run-gates', stopped)
    else await (real ? startOne : simulateStart)(run, plan, planned)
  }
}

/** Why the session has no work item. Null too while it cannot be told whether it is paused. */
function noWorkOf(run: PassRun, { target, facts, record, remote, decision }: Outcome): NoWorkCode | null {
  if (!run.world.holds) return null
  return noWorkCode({ identity: target.identity, ...(target.shadowedBy !== undefined ? { shadowedBy: target.shadowedBy } : {}), decision, facts, record, policy: remote.policy, settings: run.deps.settings })
}

/** Write down once that the session stopped with work left, or without a work item, before anything is sent. */
function noteStop(run: PassRun, { o, decision }: Plan): void {
  const code = noWorkOf(run, o)
  const isWatched = code !== null || (o.record.work !== null && hasOpenWork(decision, o.facts))
  const found = isWatched ? currentStop(o.facts, o.record.notedStop) : null
  if (!found || isDeepStrictEqual(found.stop, o.record.notedStop)) return
  const { stop, isNew } = found
  // Stored first: a line that is missing is better than one that comes again in every pass.
  const counted = (r: DriverRecord): Partial<DriverRecord> => (isNew && code ? { noWorkStops: withStop(r.noWorkStops, stop.at, run.now) } : {})
  if (!updateOutcome(run, o, (r) => ({ ...r, notedStop: stop, ...counted(r) })) || !isNew) return
  const read = code ? noWorkNote(code, o.facts, stop) : stopNote(decision, o.facts, stop, run.deps.settings, run.now)
  const note = nudgeOf(decision) && run.deps.senderProblem() ? { ...read, guards: [...read.guards, 'no-sender' as const] } : read
  const missing = code === 'distance-unknown' ? baseNotFound(o.remote.policy, o.facts.git) : undefined
  journal(run, [entryFor(run, { target: o.target, decision }, { event: 'stop', result: 'done', stop: note, detail: `${stopText(note)}${missing ? `; ${missing}` : ''}` })])
}

/** Do what the pass decided, or note what would have been done where the driver may not act. */
export async function carryOut(run: PassRun): Promise<void> {
  const plans = [...run.outcomes.values()].map((o) => planFor(run, o)).sort(inOrder)
  for (const plan of plans) {
    noteStop(run, plan)
    const { held, rule } = plan.decision
    // A merge the driver does not ask for is no message that waits: the stop line has the step and the guard.
    if (waitsForMerge(plan.decision)) continue
    // Time that has to pass is no news where nothing goes out anyway.
    if (held && (plan.real || !isTimeWait(held))) noteHold(run, plan, rule === 'run-gates' ? 'run-gates' : 'nudge', held)
  }
  await sendNudges(run, plans)
  await startGates(run, plans)
}

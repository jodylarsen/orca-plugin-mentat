/**
 * Carrying out what a pass decided (docs/session-driver.md sections 4.2 and 7): the messages to
 * sessions, the start of a gate run, and the `would` lines for what was held back.
 *
 * Every action has the same order: the intent goes to disk, everything is read again and decided
 * again, and only the same decision on fresh facts is carried out. Escalations send nothing.
 */
import { isDeepStrictEqual } from 'node:util'
import { listSessions, readOwnerDraft, sessionIdentity, terminalOf } from './driver-facts'
import { HOUR_MS, MAX_NUDGES_PER_HOUR, type DeliveryLedger } from './driver-deliveries'
import { gitFactProblem } from './driver-git'
import { LOCAL_HOST, collectRemoteFacts, completeFacts, canonicalPath, createGitReader, drivenByWorktree, readWorld, sessionLabel, shadowOf, type FactContext, type RemoteFacts, type SessionEntry, type Target, type World } from './driver-pass-facts'
import { entryFor, errorText, journal, updateOutcome, type GateRunRequest, type NudgeSendResult, type Outcome, type PassRun } from './driver-pass-run'
import { readRecord } from './driver-store'
import type { DriverAction, DriverDecision, DriverRecord, GateBinding, GateDef, NudgeRecord, SessionFacts, SessionIdentity } from './driver-types'
import { dueAdvisoryGates, gateCommandHash, isDiffGuardsGate } from './quality-gates'
import { decideSession, recordNudge, withIntent } from './session-driver'
import { workStateLabel } from './work-states'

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

/** One `would` line per session and facts key: what is due, and why it was not done. */
function noteWould(run: PassRun, o: Outcome, event: 'nudge' | 'run-gates', why: string): void {
  const { wouldSeen } = run.deps.memory
  const id = JSON.stringify([o.target.identity.key, o.decision.factsKey, event])
  if (wouldSeen.has(id)) return
  if (wouldSeen.size >= MAX_WOULD_SEEN) wouldSeen.clear()
  wouldSeen.add(id)
  const next = o.decision.next ? `; next: ${o.decision.next}` : ''
  journal(run, [entryFor(run, o, { event, result: 'would', detail: `${why}${next}` })])
}

/**
 * Whether the action would go out if the driver might act here. In observe mode the core holds every
 * action for the mode alone; without this look the journal would list steps that act mode holds back.
 */
function dueIfAllowed(run: PassRun, o: Outcome): boolean {
  const { settings } = run.deps
  const { identity, shadowedBy } = o.target
  const allowed = { ...settings, mode: 'act' as const, actProjects: new Set([...settings.actProjects, identity.project]) }
  const { decision } = decideSession({ record: o.record, identity, facts: o.facts, policy: o.remote.policy, settings: allowed, now: run.now, ...(shadowedBy !== undefined ? { shadowedBy } : {}) })
  return Boolean(nudgeOf(decision) ?? gateRunOf(decision))
}

/** Journal the actions a mode, a project list or a guard held back. */
export function noteHeld(run: PassRun): void {
  const { settings } = run.deps
  for (const o of run.outcomes.values()) {
    const { held, rule } = o.decision
    if (!held) continue
    const mayAct = settings.mode === 'act' && settings.actProjects.has(o.target.identity.project)
    if (mayAct || dueIfAllowed(run, o)) noteWould(run, o, rule === 'run-gates' ? 'run-gates' : 'nudge', held)
  }
}

// ---------------------------------------------------------------------------
// The second look, right before an action
// ---------------------------------------------------------------------------

interface SecondLook {
  target: Target
  facts: SessionFacts
  decision: DriverDecision
  record: DriverRecord
  remote: RemoteFacts
  policySha256: string
}

async function draftProblem(run: PassRun, { kind, handle = '' }: SessionIdentity): Promise<string | null> {
  if (kind !== 'terminal') return null
  const draft = await readOwnerDraft(run.deps.cli, handle)
  if (draft === false) return null
  return draft ? 'the owner has unsent text in the session' : 'could not tell whether the owner has unsent text in the session'
}

/** Why this is no longer the session that was judged, or null. */
function movedProblem(judged: SessionIdentity, now: SessionIdentity | undefined): string | null {
  if (!now) return 'Orca no longer lists the session'
  if (now.kind !== judged.kind || now.handle !== judged.handle) return 'the session has another terminal now'
  if (now.project !== judged.project || now.worktreePath !== judged.worktreePath) return 'the session is in another project or worktree now'
  return null
}

/** The session as Orca lists it now; read before git and the forge are asked, so that they are asked about the right place. */
async function relist(run: PassRun, judged: SessionIdentity): Promise<string | null> {
  const listing = await listSessions(run.deps.cli)
  if (!listing.ok) return listing.reason
  const found = listing.agents.map((a) => sessionIdentity(a, terminalOf(a, listing.terminals), LOCAL_HOST)).find((i) => i?.key === judged.key)
  return movedProblem(judged, found ?? undefined)
}

/** The session that carries the work of this worktree now instead of this one, or undefined. */
function shadowNow(run: PassRun, entry: SessionEntry, now: number): string | undefined {
  const group = run.world.entries.filter((e) => e.place === entry.place)
  const records = group.flatMap(({ identity }) => readRecord(run.deps.paths, identity.key, now).record ?? [])
  return shadowOf(entry, drivenByWorktree(group, new Map(records.map((r) => [r.key, r]))))
}

/** The rules as they are approved now, in the pass's context; text when they cannot be used. */
function contextNow(run: PassRun): { ctx: FactContext; policySha256: string } | string {
  const policy = run.deps.readPolicy()
  if (policy.error) return policy.error
  const ctx = { ...run.ctx, settings: run.deps.settingsNow(), rules: policy.config, rulesApproved: policy.approvedSha256 !== '', readGit: createGitReader(run.deps.git) }
  return { ctx, policySha256: policy.approvedSha256 }
}

/**
 * Read everything about the session again and decide again, or say why the action is off. Nothing read
 * earlier in the pass is used. The slow reads (git, the forge) come first; then who the session is and
 * what it does, with the owner's draft; last, in one step with the decision, what can be read at once.
 */
async function lookAgain(run: PassRun, o: Outcome): Promise<SecondLook | string> {
  const { deps } = run
  const judged = o.target.identity
  const moved = await relist(run, judged)
  if (moved) return moved
  const context = contextNow(run)
  if (typeof context === 'string') return context
  const remote = await collectRemoteFacts(context.ctx, o.target, o.record, true)
  const [read, draft] = await Promise.all([readWorld(deps, deps.now()), draftProblem(run, judged)])
  if (!read.ok) return read.reason
  if (draft) return draft
  // From here to the act nothing is waited for.
  const holds = deps.holds()
  if ('error' in holds) return `what holds sessions back could not be read (${holds.error})`
  const world: World = { ...read.world, holds: holds.sources }
  run.world = world
  if (world.problems[0]) return world.problems[0]
  const entry = world.entries.find((e) => e.identity.key === judged.key)
  const movedNow = movedProblem(judged, entry?.identity)
  if (movedNow || !entry) return movedNow ?? 'Orca no longer lists the session'
  const settings = deps.settingsNow()
  if (deps.readPolicy().approvedSha256 !== context.policySha256) return 'the approved project rules changed'
  const now = deps.now()
  const { record: stored, error } = readRecord(deps.paths, judged.key, now)
  if (!stored) return error ?? 'the record is gone'
  // The intent is this action's own; the guard on it is for actions of an earlier pass.
  const record = withIntent(stored, null)
  const shadowedBy = shadowNow(run, entry, now)
  const target: Target = { identity: entry.identity, entry, ...(shadowedBy !== undefined ? { shadowedBy } : {}) }
  const job = deps.gateJob()
  const facts = completeFacts({ ctx: { ...context.ctx, settings }, world, target, remote, record, gatesRunning: job?.key === judged.key && job.tip === remote.git?.tip, now })
  const { decision } = decideSession({ record, identity: target.identity, facts, policy: remote.policy, settings, now, ...(shadowedBy !== undefined ? { shadowedBy } : {}) })
  if (shadowedBy !== undefined) return `the work is carried by another session now: ${shadowedBy}`
  return deps.mayAct(target.identity.project) ?? { target, facts, decision, record, remote, policySha256: context.policySha256 }
}

const changedReason = (d: DriverDecision): string => d.held ?? `the work is now ${workStateLabel(d.state)}`

/** `lookAgain` that never throws. */
async function secondLook(run: PassRun, o: Outcome): Promise<SecondLook | string> {
  try {
    return await lookAgain(run, o)
  } catch (err: unknown) {
    return `the second look failed: ${errorText(err)}`
  }
}

function writeIntent(run: PassRun, o: Outcome, action: 'nudge' | 'run-gates', binding?: GateBinding): string | null {
  const requestKey = run.deps.requestKey()
  const { rule, factsKey } = o.decision
  const ok = updateOutcome(run, o, (r) => withIntent(r, { action, rule, factsKey, requestKey, startedAt: run.deps.now(), ...(binding ? { binding } : {}) }))
  return ok ? requestKey : null
}

/** The action is off: clear its intent and say why. */
function cancel(run: PassRun, o: Outcome, event: 'nudge' | 'run-gates', why: string): void {
  updateOutcome(run, o, (r) => withIntent(r, null))
  journal(run, [entryFor(run, o, { event, result: 'would', detail: `called off: ${why}` })])
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** Messages of the last hour, over all sessions; text when that is not known. */
function sentLastHour({ deps }: PassRun): number | string {
  try {
    return deps.deliveries.times().filter((at) => deps.now() - at < HOUR_MS).length
  } catch (err: unknown) {
    return `it is not known how many messages went out: ${errorText(err)}`
  }
}

/** Orca refused a message about this very step a short time ago. */
function refusedLately({ record, decision }: Outcome, now: number): boolean {
  const isSame = (n: NudgeRecord): boolean => (n.progressKey !== undefined ? n.progressKey === decision.progressKey : n.factsKey === decision.factsKey)
  return record.nudges.some((n) => n.result === 'failed' && n.clearedAt === undefined && isSame(n) && now - n.at < REFUSED_WAIT_MS)
}

/** Why no message goes out now whatever the session needs, or null. */
function sendingStopped(run: PassRun, o: Outcome): string | null {
  const { deps } = run
  if (run.blocked) return run.blocked
  const lastHour = sentLastHour(run)
  if (typeof lastHour === 'string') return lastHour
  if (run.sent >= MAX_NUDGES_PER_PASS) return `${MAX_NUDGES_PER_PASS} messages went out in this pass`
  if (run.refused >= MAX_REFUSED_PER_PASS) return `Orca refused ${run.refused} messages in this pass`
  if (lastHour >= MAX_NUDGES_PER_HOUR) return `${lastHour} messages went out in the last hour (limit ${MAX_NUDGES_PER_HOUR})`
  if (refusedLately(o, deps.now())) return 'Orca refused this message a short time ago'
  return deps.mayAct(o.target.identity.project)
}

async function trySend(run: PassRun, look: SecondLook, nudge: Nudge, requestKey: string): Promise<NudgeSendResult> {
  try {
    return await run.deps.sendNudge({ identity: look.target.identity, subject: nudge.subject, body: nudge.body, requestKey })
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

async function sendOne(run: PassRun, o: Outcome, planned: Nudge): Promise<void> {
  const requestKey = writeIntent(run, o, 'nudge')
  if (!requestKey) return
  const look = await secondLook(run, o)
  if (typeof look === 'string') return cancel(run, o, 'nudge', look)
  const nudge = nudgeOf(look.decision)
  const { factsKey, progressKey } = o.decision
  if (!nudge || nudge.rule !== planned.rule || look.decision.factsKey !== factsKey || look.decision.progressKey !== progressKey) return cancel(run, o, 'nudge', changedReason(look.decision))
  const at = run.deps.now()
  // Entered first: a message that is not in the ledger must not go out.
  const notEntered = inLedger(run, (ledger) => ledger.note({ id: requestKey, at, result: 'unknown' }))
  if (notEntered) return cancel(run, o, 'nudge', notEntered)
  const { result, requestId, detail } = await trySend(run, look, nudge, requestKey)
  if (result === 'failed') run.refused += 1
  else run.sent += 1
  inLedger(run, (ledger) => ledger.settle(requestKey, result))
  updateOutcome(run, o, (r) => withIntent(recordNudge(r, { at, rule: nudge.rule, factsKey, ...(progressKey !== undefined ? { progressKey } : {}), result, ...(requestId ? { requestId } : {}) }), null))
  journal(run, [entryFor(run, o, { event: 'nudge', result: JOURNAL_RESULT[result], detail: detail ?? nudge.subject })])
}

const longestIdleFirst = (a: Outcome, b: Outcome): number => a.facts.session.statusSince - b.facts.session.statusSince

/** Send the messages that are due, longest idle first, within the caps of the pass and the hour. */
export async function sendNudges(run: PassRun): Promise<void> {
  const due = [...run.outcomes.values()].filter((o) => nudgeOf(o.decision) && !o.recovered).sort(longestIdleFirst)
  for (const o of due) {
    // The draft is looked for first: while there is one, the longer look is not worth its reads.
    const stopped = sendingStopped(run, o) ?? (await draftProblem(run, o.target.identity))
    if (stopped) noteWould(run, o, 'nudge', stopped)
    else await sendOne(run, o, nudgeOf(o.decision)!)
  }
}

// ---------------------------------------------------------------------------
// Gate runs
// ---------------------------------------------------------------------------

/** What a decision to run gates comes down to: the gates, and everything they were decided on. */
interface GatePlan {
  gates: GateDef[]
  binding: GateBinding
}

function gatePlan({ identity }: Target, action: GateRun, remote: RemoteFacts, record: DriverRecord, policySha256: string, now: number): GatePlan {
  const { policy, mergeBase, git } = remote
  const wanted = new Set([...action.gates, ...dueAdvisoryGates(policy, action.tip, record.receipts, { mergeBase, now })])
  // Without a merge base a diff guard settles nothing.
  const gates = (policy?.gates ?? []).filter((g) => wanted.has(g.id) && (mergeBase || !isDiffGuardsGate(g)))
  const commands = Object.fromEntries(gates.map((g) => [g.id, gateCommandHash(g, mergeBase)]))
  return { gates, binding: { project: identity.project, worktreePath: canonicalPath(identity.worktreePath), branch: git?.branch ?? '', tip: action.tip, policySha256, commands } }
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
async function gateRequest(run: PassRun, look: SecondLook | string, planned: GatePlan, requestKey: string): Promise<GateRunRequest | string> {
  if (typeof look === 'string') return look
  const action = gateRunOf(look.decision)
  const { identity } = look.target
  if (!action) return changedReason(look.decision)
  const { gates, binding } = gatePlan(look.target, action, look.remote, look.record, look.policySha256, run.deps.now())
  const changed = bindingProblem(planned.binding, binding)
  if (changed) return changed
  // The gate runner runs `git status` itself, which would start a program the worktree's configuration names.
  const problem = await gitFactProblem(run.deps.git, identity.worktreePath)
  if (problem) {
    run.errors.push(`${sessionLabel(identity)}: the gates were not started: ${problem}`)
    return problem
  }
  const { mergeBase, policy } = look.remote
  const currentHashes = new Set((policy?.gates ?? []).map((g) => gateCommandHash(g, mergeBase)))
  return { key: identity.key, requestKey, identity, policySha256: look.policySha256, worktreePath: binding.worktreePath, tip: action.tip, ...(mergeBase ? { mergeBase } : {}), gates, currentHashes }
}

/** Start the gate job; it asks again before each gate whether it may go on. */
async function startOne(run: PassRun, o: Outcome, action: GateRun): Promise<void> {
  const planned = gatePlan(o.target, action, o.remote, o.record, run.policySha256, run.now)
  const requestKey = writeIntent(run, o, 'run-gates', planned.binding)
  if (!requestKey) return
  const request = await gateRequest(run, await secondLook(run, o), planned, requestKey)
  if (typeof request === 'string') return cancel(run, o, 'run-gates', request)
  if (!run.deps.startGateRun(request)) return cancel(run, o, 'run-gates', 'another gate run is in progress')
  run.started += 1
  journal(run, [entryFor(run, o, { event: 'run-gates', result: 'done', detail: request.gates.map((g) => g.id).join(', ') })])
}

/** Start one gate job, for the session idle longest. The others wait: one runs on the machine at a time. */
export async function startGates(run: PassRun): Promise<void> {
  const due = [...run.outcomes.values()].filter((o) => gateRunOf(o.decision) && !o.recovered).sort(longestIdleFirst)
  for (const o of due) {
    const { identity } = o.target
    const planned = gateRunOf(o.decision)!
    const givenUp = run.deps.gatesGivenUp(identity.key, planned.tip)
    if (givenUp) run.errors.push(`${sessionLabel(identity)}: the last gate run was given up: ${givenUp}`)
    const stopped = run.blocked ?? run.deps.mayAct(identity.project) ?? givenUp ?? (run.deps.gateJob() ? 'another gate run is in progress' : null)
    if (stopped) noteWould(run, o, 'run-gates', stopped)
    else await startOne(run, o, planned)
  }
}

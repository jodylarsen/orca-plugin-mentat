/**
 * Carrying out what a pass decided (docs/session-driver.md sections 4.2 and 7): the messages to
 * sessions, the start of a gate run, and the `would` lines for what was held back.
 *
 * Every action has the same order: the intent goes to disk, everything is read again and decided
 * again, and only the same decision on fresh facts is carried out. Escalations send nothing.
 */
import { readOwnerDraft } from './driver-facts'
import { gitFactProblem } from './driver-git'
import { collectRemoteFacts, completeFacts, createGitReader, readWorld, sessionLabel, usableReceipts, type Target } from './driver-pass-facts'
import { entryFor, errorText, journal, updateOutcome, type NudgeSendResult, type Outcome, type PassRun } from './driver-pass-run'
import { readRecord } from './driver-store'
import type { DriverAction, DriverDecision, DriverRecord, SessionFacts } from './driver-types'
import { dueAdvisoryGates } from './quality-gates'
import { decideSession, recordNudge, withIntent } from './session-driver'
import { workStateLabel } from './work-states'

export const MAX_NUDGES_PER_PASS = 3
export const MAX_NUDGES_PER_HOUR = 12
export const HOUR_MS = 60 * 60_000
/** Lists read this recently serve all sends of a pass. */
const REREAD_FRESH_MS = 15_000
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
  mergeBase: string | null
}

/** Fresh lists for the sends of this pass; read once when they come close together. Text: why they cannot be used. */
async function rereadWorld(run: PassRun): Promise<string | null> {
  if (run.world.at !== run.now && run.deps.now() - run.world.at < REREAD_FRESH_MS) return run.world.problems[0] ?? null
  const read = await readWorld(run.deps, run.deps.now())
  if (!read.ok) return read.reason
  run.world = read.world
  return read.world.problems[0] ?? null
}

async function draftProblem(run: PassRun, o: Outcome): Promise<string | null> {
  const { identity } = o.target
  if (identity.kind !== 'terminal') return null
  const draft = await readOwnerDraft(run.deps.cli, identity.handle ?? '')
  if (draft === false) return null
  return draft ? 'the owner has unsent text in the session' : 'could not tell whether the owner has unsent text in the session'
}

/** Read the session again and decide again, or say why the action is off. */
async function lookAgain(run: PassRun, o: Outcome): Promise<SecondLook | string> {
  const stale = await rereadWorld(run)
  if (stale) return stale
  const { key } = o.target.identity
  const entry = run.world.entries.find((e) => e.identity.key === key)
  if (!entry) return 'Orca no longer lists the session'
  const target: Target = { identity: entry.identity, entry }
  const ctx = { ...run.ctx, readGit: createGitReader(run.deps.git) }
  const remote = await collectRemoteFacts(ctx, target, o.record)
  const draft = await draftProblem(run, o)
  if (draft) return draft
  const now = run.deps.now()
  const { record: stored, error } = readRecord(run.deps.paths, key, now)
  if (!stored) return error ?? 'the record is gone'
  // The intent is this action's own; the guard on it is for actions of an earlier pass.
  const record = withIntent(stored, null)
  const job = run.deps.gateJob()
  const facts = completeFacts({ ctx, world: run.world, target, remote, record, gatesRunning: job?.key === key && job.tip === remote.git?.tip, now })
  const { decision } = decideSession({ record, identity: target.identity, facts, policy: remote.policy, settings: run.deps.settings, now })
  return run.deps.mayAct(target.identity.project) ?? { target, facts, decision, record, mergeBase: remote.mergeBase }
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

function writeIntent(run: PassRun, o: Outcome, action: 'nudge' | 'run-gates'): string | null {
  const requestKey = run.deps.requestKey()
  const { rule, factsKey } = o.decision
  const ok = updateOutcome(run, o, (r) => withIntent(r, { action, rule, factsKey, requestKey, startedAt: run.deps.now() }))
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

/** Why no message goes out now whatever the session needs, or null. */
function sendingStopped(run: PassRun, o: Outcome): string | null {
  const { deps } = run
  const lastHour = deps.nudgeTimes().filter((at) => deps.now() - at < HOUR_MS).length
  if (run.blocked) return run.blocked
  if (run.sent >= MAX_NUDGES_PER_PASS) return `${MAX_NUDGES_PER_PASS} messages went out in this pass`
  if (lastHour >= MAX_NUDGES_PER_HOUR) return `${lastHour} messages went out in the last hour (limit ${MAX_NUDGES_PER_HOUR})`
  const refused = o.record.nudges.at(-1)
  if (refused?.result === 'failed' && refused.factsKey === o.decision.factsKey && deps.now() - refused.at < REFUSED_WAIT_MS) return 'Orca refused this message a short time ago'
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

const JOURNAL_RESULT = { sent: 'done', failed: 'failed', unknown: 'unknown' } as const

async function sendOne(run: PassRun, o: Outcome, planned: Nudge): Promise<void> {
  const requestKey = writeIntent(run, o, 'nudge')
  if (!requestKey) return
  const look = await secondLook(run, o)
  if (typeof look === 'string') return cancel(run, o, 'nudge', look)
  const nudge = nudgeOf(look.decision)
  const { factsKey } = o.decision
  if (!nudge || nudge.rule !== planned.rule || look.decision.factsKey !== factsKey) return cancel(run, o, 'nudge', changedReason(look.decision))
  run.sent += 1
  const at = run.deps.now()
  const { result, requestId, detail } = await trySend(run, look, nudge, requestKey)
  if (result !== 'failed') run.deps.noteNudge(at)
  updateOutcome(run, o, (r) => withIntent(recordNudge(r, { at, rule: nudge.rule, factsKey, result, ...(requestId ? { requestId } : {}) }), null))
  journal(run, [entryFor(run, o, { event: 'nudge', result: JOURNAL_RESULT[result], detail: detail ?? nudge.subject })])
}

const longestIdleFirst = (a: Outcome, b: Outcome): number => a.facts.session.statusSince - b.facts.session.statusSince

/** Send the messages that are due, longest idle first, within the caps of the pass and the hour. */
export async function sendNudges(run: PassRun): Promise<void> {
  const due = [...run.outcomes.values()].filter((o) => nudgeOf(o.decision) && !o.recovered).sort(longestIdleFirst)
  for (const o of due) {
    const stopped = sendingStopped(run, o)
    if (stopped) noteWould(run, o, 'nudge', stopped)
    else await sendOne(run, o, nudgeOf(o.decision)!)
  }
}

// ---------------------------------------------------------------------------
// Gate runs
// ---------------------------------------------------------------------------

/** Start the gate job; false when it was called off. */
async function startOne(run: PassRun, o: Outcome, planned: GateRun): Promise<boolean> {
  if (!writeIntent(run, o, 'run-gates')) return false
  const look = await secondLook(run, o)
  const action = typeof look === 'string' ? undefined : gateRunOf(look.decision)
  if (typeof look === 'string' || !action || action.tip !== planned.tip) {
    cancel(run, o, 'run-gates', typeof look === 'string' ? look : changedReason(look.decision))
    return false
  }
  const { policy } = o.remote
  const wanted = new Set([...action.gates, ...dueAdvisoryGates(policy, action.tip, usableReceipts(look.record.receipts, run.deps.now()))])
  const gates = (policy?.gates ?? []).filter((g) => wanted.has(g.id))
  const { key, worktreePath } = look.target.identity
  // The gate runner runs `git status` itself, which would start a program the worktree's configuration names.
  const problem = await gitFactProblem(run.deps.git, worktreePath)
  if (problem) {
    run.errors.push(`${sessionLabel(look.target.identity)}: the gates were not started: ${problem}`)
    cancel(run, o, 'run-gates', problem)
    return false
  }
  const started = run.deps.startGateRun({ key, worktreePath, tip: action.tip, ...(look.mergeBase ? { mergeBase: look.mergeBase } : {}), gates })
  if (!started) {
    cancel(run, o, 'run-gates', 'another gate run is in progress')
    return false
  }
  run.started += 1
  journal(run, [entryFor(run, o, { event: 'run-gates', result: 'done', detail: gates.map((g) => g.id).join(', ') })])
  return true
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

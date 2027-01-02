/**
 * The plan of a pass and the second look right before each action (docs/session-driver.md sections
 * 4.2 and 7). Where the driver may not act (observe mode, a project that is not listed) the plan is
 * what it would do there, made by the same rules and limits, so that the journal's `would` lines are
 * the messages act mode would have sent.
 */
import { holdFact, holdReason, listSessions, readOwnerDraft, sessionIdentity, terminalOf } from './driver-facts'
import { hostNamesOf } from './driver-host-names'
import { doubleHold } from './driver-double-holds'
import { canonicalPath } from './driver-place'
import { LOCAL_HOST, collectRemoteFacts, completeFacts, createGitReader, drivenByWorktree, mergesOfOthers, pinProblemOf, readChatNow, readWorld, rulesFor, shadowOf, type FactContext, type FactDeps, type RemoteFacts, type SessionEntry, type Target, type World } from './driver-pass-facts'
import { errorText, type DriverPassDeps, type GateRunRequest, type Outcome, type PassRun } from './driver-pass-run'
import { cleanText } from './driver-scrub'
import type { DriverRuntimeSettings } from './driver-settings'
import { listRecords, readRecord } from './driver-store'
import type { DriverDecision, DriverRecord, NudgeRecord, SessionFact, SessionFacts, SessionIdentity } from './driver-types'
import { decideSession, withIntent } from './session-driver'
import { isObserved, type CutMessage } from './session-driver-guards'
import { workStateLabel } from './work-states'

const MAX_SIMULATED = 200
const SIMULATED_KEEP_MS = 24 * 60 * 60_000

/** What is to be done about one session: really, or only in the journal. */
export interface Plan {
  o: Outcome
  real: boolean
  decision: DriverDecision
  /** The record the decision was made on. */
  record: DriverRecord
}

/** The settings with the driver switched on for this project, and nothing else changed. */
function asIfAllowed(settings: DriverRuntimeSettings, project: string, hostNames?: readonly string[]): DriverRuntimeSettings {
  const { repoNames: _names, ...rest } = settings
  return { ...rest, mode: 'act', actProjects: new Set([...settings.actProjects, project]), actHosts: new Set([...(settings.actHosts ?? []), ...(hostNames ?? [])]) }
}

/** The hosts a look right before an act reads: that of its session, and for a local session none. */
const onlyHostOf = ({ host }: SessionIdentity): ReadonlySet<string> => new Set(host === LOCAL_HOST ? [] : [host])

/** The record as it would be, had the messages gone out. */
function withSimulated(run: PassRun, record: DriverRecord): DriverRecord {
  const simulated = run.deps.memory.simulated.get(record.key)
  if (!simulated) return record
  const { nudges, exit } = simulated
  const work = record.work && exit?.workKey === record.work.key ? { ...record.work, exitAskedTip: exit.tip } : record.work
  return { ...record, work, nudges: [...record.nudges, ...nudges] }
}

/** Remember a message that would have gone out, or that Orca would have refused. */
export function rememberSimulated(run: PassRun, record: DriverRecord, nudge: NudgeRecord): void {
  const { memory } = run.deps
  const before = memory.simulated.get(record.key)
  const asked = nudge.rule === 'exit-routine' && nudge.result !== 'failed' && record.work && record.lastTip !== undefined
  const exit = asked && record.work && record.lastTip ? { workKey: record.work.key, tip: record.lastTip } : before?.exit
  memory.simulated.set(record.key, { nudges: [...(before?.nudges ?? []), nudge].slice(-MAX_SIMULATED), ...(exit ? { exit } : {}) })
  if (nudge.result !== 'failed') memory.simulatedTimes = [...memory.simulatedTimes.filter((at) => nudge.at - at < SIMULATED_KEEP_MS), nudge.at]
}

/** The plan for one judged session. The decision stored in the record stays the one made with the real settings. */
export function planFor(run: PassRun, o: Outcome): Plan {
  const { settings } = run.deps
  const { identity, shadowedBy } = o.target
  const real = !isObserved(settings, identity.project, hostNamesOf(identity))
  if (real) return { o, real, decision: o.decision, record: o.record }
  const record = withSimulated(run, o.record)
  const { decision } = decideSession({ record, identity, facts: o.facts, policy: o.remote.policy, settings: asIfAllowed(settings, identity.project, hostNamesOf(identity)), now: run.now, worktreeMerges: o.worktreeMerges, ...(shadowedBy !== undefined ? { shadowedBy } : {}) })
  return { o, real, decision, record }
}

// ---------------------------------------------------------------------------
// The second look, right before an action
// ---------------------------------------------------------------------------

export interface SecondLook {
  target: Target
  facts: SessionFacts
  decision: DriverDecision
  record: DriverRecord
  remote: RemoteFacts
  policySha256: string
}

export async function draftProblem(run: PassRun, { kind, handle = '', host }: SessionIdentity): Promise<string | null> {
  if (kind !== 'terminal') return null
  const draft = await readOwnerDraft(run.deps.cli, handle, host)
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
  if (!listing.ok) return cleanText(listing.reason)
  const found = listing.agents.map((a) => sessionIdentity(a, terminalOf(a, listing.terminals), LOCAL_HOST)).find((i) => i?.key === judged.key)
  return movedProblem(judged, found ?? undefined)
}

/** A chat said something else since. When its message is not known whole now, the guard on that says so. */
const isOtherMessage = (judged: SessionFact, now: SessionFact & CutMessage): boolean => now.kind === 'chat' && now.messageMayBeCut !== true && now.lastMessage !== judged.lastMessage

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
async function lookAgain(run: PassRun, { o, real, decision: planned }: Plan): Promise<SecondLook | string> {
  const { deps } = run
  const judged = o.target.identity
  // A paired host's session is looked at again with the whole world below: git is not asked there, and its list is not this machine's.
  const moved = judged.host === LOCAL_HOST ? await relist(run, judged) : null
  if (moved) return moved
  const context = contextNow(run)
  if (typeof context === 'string') return context
  const remote = await collectRemoteFacts(context.ctx, o.target, o.record, true)
  // Retirement reads the live remote and then the terminal and worktree lists. Do it after the
  // slow forge read and before the last look at the agent, draft, pauses and settings.
  if (planned.rule === 'exit-routine') {
    const { git } = o.facts
    let problem: string | null
    try {
      problem = git && deps.retirementProblem
        ? await deps.retirementProblem(judged, git.branch, git.tip)
        : 'the retirement checks are unavailable'
    } catch (err: unknown) {
      problem = `the retirement checks failed: ${errorText(err)}`
    }
    if (problem !== null) {
      o.retirementHold = problem
      return problem
    }
  }
  const read = await readWorld(deps, deps.now(), onlyHostOf(judged))
  if (!read.ok) return read.reason
  // After the list, so that both show the same message: one written meanwhile is not the listed one.
  const listedNow = read.world.entries.find((e) => e.identity.key === judged.key)
  const chats = listedNow && (await readChatNow(deps, listedNow))
  // Do not let the role, wait and conversation reads age the final composer check.
  const draft = await draftProblem(run, judged)
  if (draft) return draft
  // From here to the act nothing is waited for.
  const holds = deps.holds(undefined, deps.memory.repoNames ?? undefined)
  if ('error' in holds) return `what holds sessions back could not be read (${cleanText(holds.error)})`
  const world: World = { ...read.world, holds: holds.sources, ...(chats ? { chats } : {}) }
  run.world = world
  if (world.problems[0]) return world.problems[0]
  const entry = world.entries.find((e) => e.identity.key === judged.key)
  const movedNow = movedProblem(judged, entry?.identity)
  if (movedNow || !entry) return movedNow ?? 'Orca no longer lists the session'
  if (planned.rule === 'exit-routine' && entry.identity.paneKey !== judged.paneKey) return 'the cleanup session moved to another pane'
  const settings = real ? deps.settingsNow() : asIfAllowed(deps.settingsNow(), judged.project, hostNamesOf(judged))
  if (deps.readPolicy().approvedSha256 !== context.policySha256) return 'the approved project rules changed'
  // The facts were read by the rules that the names before this look gave.
  const { rules, settings: before } = context.ctx
  if (rulesFor(rules, judged.project, before) !== rulesFor(rules, judged.project, deps.settingsNow())) return "other rules are for this repository since Orca's list of repositories or the exclusions changed"
  const now = deps.now()
  const { record: stored, error } = readRecord(deps.paths, judged.key, now)
  if (!stored) return error ?? 'the record is gone'
  const all = listRecords(deps.paths, now)
  if (all.errors[0]) return all.errors[0]
  // The intent is this action's own; the guard on it is for actions of an earlier pass.
  const record = real ? withIntent(stored, null) : withSimulated(run, stored)
  const shadowedBy = shadowNow(run, entry, now)
  const target: Target = { identity: entry.identity, entry, ...(shadowedBy !== undefined ? { shadowedBy } : {}) }
  const facts = completeFacts({ ctx: { ...context.ctx, settings }, world, target, remote, record, gateJob: deps.gateJob(), now })
  const { decision } = decideSession({ record, identity: target.identity, facts, policy: remote.policy, settings, now, worktreeMerges: mergesOfOthers(target.identity, all.records), ...(shadowedBy !== undefined ? { shadowedBy } : {}) })
  if (shadowedBy !== undefined) return `the work is carried by another session now: ${shadowedBy}`
  // The same step may come out for other words, and they were not what the plan was made on.
  if (isOtherMessage(o.facts.session, facts.session)) return "the chat's last message changed since it was judged"
  return (real ? deps.mayAct(target.identity.project, hostNamesOf(target.identity)) : null) ?? { target, facts, decision, record, remote, policySha256: context.policySha256 }
}

/**
 * Why a gate may not run now in the worktree of a run that began, or null: what the second look asks of the
 * place, read again. The session's own turn and its message do not matter to a gate.
 */
export async function gatePlaceProblem(deps: Pick<DriverPassDeps, keyof FactDeps | 'now' | 'readPolicy' | 'settingsNow'>, { identity, worktreePath }: Pick<GateRunRequest, 'identity' | 'worktreePath'>): Promise<string | null> {
  const git = await createGitReader(deps.git)(worktreePath, '')
  if (!git) return 'git could not be read in the worktree'
  if ('configChanged' in git) return git.configChanged
  const read = await readWorld(deps, deps.now(), new Set())
  if (!read.ok) return read.reason
  if (read.world.problems[0]) return read.world.problems[0]
  // From here to the gate nothing is waited for.
  const names = deps.memory.repoNames
  const holds = deps.holds(undefined, names ?? undefined)
  if ('error' in holds) return `what holds sessions back could not be read (${cleanText(holds.error)})`
  const own = holdReason(holdFact(identity, holds.sources))
  if (own) return own
  const held = doubleHold(read.world.doubles, canonicalPath(worktreePath), holds.sources)
  if (held) return `another session in this worktree is ${held === 'paused' ? 'paused' : 'waiting for an answer to an owner question'}, and Orca lists it twice`
  const rules = rulesFor(deps.readPolicy().config, identity.project, { ...deps.settingsNow(), repoNames: names })
  return rules ? pinProblemOf(rules, git.fact) : 'the approved rules have no project for this repository'
}

export const changedReason = (d: DriverDecision): string => d.held ?? `the work is now ${workStateLabel(d.state)}`

/** `lookAgain` that never throws. */
export async function secondLook(run: PassRun, plan: Plan): Promise<SecondLook | string> {
  try {
    return await lookAgain(run, plan)
  } catch (err: unknown) {
    return `the second look failed: ${errorText(err)}`
  }
}

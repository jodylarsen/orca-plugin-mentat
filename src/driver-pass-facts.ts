/**
 * What one pass of the session driver reads (docs/session-driver.md sections 2 and 7): Orca's lists,
 * who is who, what holds a session back, and the facts about one session's worktree, pull request and
 * review. Nothing is written or sent here. A read that fails is unknown, never "none".
 */
import {
  holdFact,
  listSessions,
  readFileFacts,
  readPermissionWaits,
  roleFact,
  sessionFact,
  sessionIdentity,
  statusSinceFor,
  terminalOf,
  type HoldSources,
  type RoleSources
} from './driver-facts'
import type { PrLookup, ReviewLookup } from './driver-forge'
import { collectGitFact, type GitRunner } from './driver-git'
import type {
  CriterionKind,
  DriverPolicyConfig,
  DriverRecord,
  DriverSettings,
  GateReceipt,
  GitFact,
  HoldFact,
  ProjectPolicy,
  SessionFact,
  SessionFacts,
  SessionIdentity,
  TurnOutcome
} from './driver-types'
import type { AgentState } from './protocol'
import { planGates } from './quality-gates'
import type { CliRunner } from './supervisor-state'
import { adoptWork, effectiveDefaultCriteria } from './work-item'

/** Only sessions of this machine's Orca are driven in this version. */
export const LOCAL_HOST = 'local'
/** A gate that could not be started is tried again after this long. */
export const GATE_RETRY_MS = 30 * 60_000

/** What the driver remembers between passes. Losing it costs a repeated journal line or a longer idle wait, nothing else. */
export interface DriverMemory {
  /** Per session key: its status and since when. */
  statusSince: Map<string, { status: AgentState; since: number }>
  /** Per pane key: how the last turn ended. */
  turnOutcomes: Map<string, TurnOutcome>
  /** Actions already journalled as `would`. */
  wouldSeen: Set<string>
}

export function createDriverMemory(): DriverMemory {
  return { statusSince: new Map(), turnOutcomes: new Map(), wouldSeen: new Set() }
}

export interface FactDeps {
  cli: CliRunner
  git: GitRunner
  prLookup: (remoteHost: string, repo: string, branch: string, tip?: string) => Promise<PrLookup>
  reviewLookup: (repo: string, number: number, head: string) => ReviewLookup
  roles: () => Promise<RoleSources>
  holds: () => { sources: HoldSources } | { error: string }
  /** The `excludedProjects` setting, which needs no file. */
  excluded: (project: string) => boolean
  readFiles?: typeof readFileFacts
  memory: DriverMemory
}

// ---------------------------------------------------------------------------
// Orca's lists and Mentat's own records
// ---------------------------------------------------------------------------

export interface SessionEntry {
  identity: SessionIdentity
  agent: unknown
  terminal: unknown
  updatedAt: number
  reachable: boolean
  /** The session has a role of its own and is never driven. */
  hasRole: boolean
}

export interface World {
  /** When the reads began: they are at least this fresh. */
  at: number
  entries: SessionEntry[]
  /** Session IDs Orca lists, also of sessions without a usable identity. */
  listed: ReadonlySet<string>
  waits: Map<string, boolean> | null
  roles: RoleSources
  holds: HoldSources | null
  /** Why nothing may be sent or run on what was read here. */
  problems: string[]
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

function readEntry(agent: unknown, terminals: readonly unknown[], roles: RoleSources): SessionEntry | null {
  const host = field(agent, 'hostId')
  if (host !== undefined && host !== null && host !== LOCAL_HOST) return null
  const terminal = terminalOf(agent, terminals)
  const identity = sessionIdentity(agent, terminal, LOCAL_HOST)
  if (!identity) return null
  const updatedAt = field(agent, 'updatedAt')
  const role = roleFact(identity, roles)
  return {
    identity,
    agent,
    terminal,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    reachable: sessionFact(agent, terminal, { statusSince: 0, permissionWait: null, ownerDraft: null }).reachable,
    hasRole: role.supervisor || role.question || role.briefing
  }
}

function unreadRoles(roles: RoleSources): string[] {
  const parts: Array<[string, unknown]> = [
    ['the supervisor session', roles.supervisorHandles],
    ['question sessions', roles.askSessions],
    ['briefing sessions', roles.briefingHandles]
  ]
  return parts.filter(([, value]) => value === null).map(([name]) => name)
}

/**
 * Everything a pass reads once. Not ok when the sessions, or which of them have a role of their own,
 * are not known: then no session may be judged at all.
 */
export async function readWorld(deps: FactDeps, now: number): Promise<{ ok: true; world: World } | { ok: false; reason: string }> {
  const listing = await listSessions(deps.cli)
  if (!listing.ok) return listing
  const [roles, waits] = await Promise.all([deps.roles(), readPermissionWaits(deps.cli, listing.terminals)])
  const unread = unreadRoles(roles)
  if (unread.length > 0) return { ok: false, reason: `it is not known which are ${unread.join(' and ')}` }
  const holds = deps.holds()
  const entries = listing.agents.flatMap((agent) => readEntry(agent, listing.terminals, roles) ?? [])
  const listed = new Set(listing.agents.map((a) => field(a, 'orcaSessionId')).filter((id): id is string => typeof id === 'string'))
  const problems = [
    ...('error' in holds ? [`what holds sessions back could not be read (${holds.error})`] : []),
    ...(waits ? [] : ['permission prompts could not be looked for'])
  ]
  return { ok: true, world: { at: now, entries, listed, waits, roles, holds: 'error' in holds ? null : holds.sources, problems } }
}

// ---------------------------------------------------------------------------
// Which session of a worktree is driven
// ---------------------------------------------------------------------------

/** The one session of a worktree the driver drives: the one that carries the work, else the reachable one with the newest activity. */
export function pickDriven(group: readonly SessionEntry[], records: ReadonlyMap<string, DriverRecord>): SessionEntry | undefined {
  const candidates = group.filter((e) => !e.hasRole)
  const newestFirst = (a: SessionEntry, b: SessionEntry): number => b.updatedAt - a.updatedAt || a.identity.key.localeCompare(b.identity.key)
  const reachable = candidates.filter((e) => e.reachable).sort(newestFirst)
  return reachable.find((e) => records.get(e.identity.key)?.work) ?? reachable[0] ?? candidates[0]
}

export function sessionLabel(identity: Pick<SessionIdentity, 'label' | 'agent' | 'sessionId'>): string {
  return identity.label || identity.agent || identity.sessionId
}

/** Per worktree, its driven session. */
export function drivenByWorktree(entries: readonly SessionEntry[], records: ReadonlyMap<string, DriverRecord>): Map<string, SessionIdentity> {
  const paths = [...new Set(entries.map((e) => e.identity.worktreePath))]
  const picked = paths.map((p) => [p, pickDriven(entries.filter((e) => e.identity.worktreePath === p), records)?.identity] as const)
  return new Map(picked.filter((entry): entry is readonly [string, SessionIdentity] => entry[1] !== undefined))
}

/** Who a session was, from its record, once Orca no longer lists it. */
export function goneIdentity(record: DriverRecord): SessionIdentity {
  return {
    key: record.key,
    host: record.host,
    sessionId: record.sessionId,
    kind: record.kind,
    project: record.work?.project ?? record.project ?? '',
    worktreePath: record.work?.worktreePath ?? record.worktreePath ?? '',
    ...(record.handle ? { handle: record.handle } : {}),
    ...(record.agent ? { agent: record.agent } : {}),
    ...(record.label ? { label: record.label } : {})
  }
}

// ---------------------------------------------------------------------------
// Facts about one session
// ---------------------------------------------------------------------------

type GitRead = { fact: GitFact; mergeBase: string | null } | null
export type GitReader = (worktreePath: string, baseHint: string) => Promise<GitRead>

/** One git read per worktree, shared by the sessions in it. */
export function createGitReader(git: GitRunner): GitReader {
  const reads = new Map<string, Promise<GitRead>>()
  return (worktreePath, baseHint) => {
    const key = JSON.stringify([worktreePath, baseHint])
    const known = reads.get(key)
    if (known) return known
    // A read that breaks is no fact, like one that fails.
    const started = collectGitFact(git, worktreePath, baseHint).catch(() => null)
    reads.set(key, started)
    return started
  }
}

export interface FactContext {
  deps: FactDeps
  settings: DriverSettings
  rules: DriverPolicyConfig
  /** The owner approved a copy of the rules. */
  rulesApproved: boolean
  bootAt: number
  orcaStartedAt?: number
  readGit: GitReader
}

/** One session to look at. */
export interface Target {
  identity: SessionIdentity
  /** Null once Orca no longer lists the session. */
  entry: SessionEntry | null
  shadowedBy?: string
}

/** The facts that need git, the forge or the review tool; what the record decides is added by `completeFacts`. */
export interface RemoteFacts {
  git: GitFact | null
  mergeBase: string | null
  policy: ProjectPolicy | null
  pr: SessionFacts['pr']
  prSource: SessionFacts['prSource']
  review: SessionFacts['review']
  reviewSource: SessionFacts['reviewSource']
  /** Why the forge was not asked, for the pass's error. */
  problem?: string
}

/** Not looked at in this pass, which reads as unknown. */
const NOT_READ = { pr: null, prSource: 'error', review: null, reviewSource: 'error' } as const

function wantedKinds(record: DriverRecord | null, policy: ProjectPolicy | null, settings: DriverSettings): readonly CriterionKind[] {
  if (record?.work?.source === 'owner') return record.work.criteria.map((c) => c.kind)
  return policy?.criteria ?? effectiveDefaultCriteria(policy, settings)
}

/** Whether the session has work, or would be given some, so that its pull request matters. */
function mayHaveWork(target: Target, record: DriverRecord | null, git: GitFact, policy: ProjectPolicy | null, ctx: FactContext): boolean {
  if (target.shadowedBy !== undefined || target.entry?.hasRole || ctx.deps.excluded(target.identity.project)) return false
  if (record?.work) return true
  const defaultCriteria = effectiveDefaultCriteria(policy, ctx.settings)
  return 'work' in adoptWork({ identity: target.identity, git, policy, defaultCriteria, now: 0 })
}

/** The repository a project's rules name (`repo` is `owner/name`). Absent: the worktree's own origin decides. */
export interface RepositoryPin {
  repo?: string
  host?: string
}

const plainRepo = (repo: string): string => repo.trim().toLowerCase().replace(/\.git$/, '')

/** Whether the worktree's origin is the repository the rules name. An origin that is not known does not match a pin. */
export function remoteMatchesPin(pin: RepositoryPin, remoteHost: string | null, remoteRepo: string | null): boolean {
  const hostOk = !pin.host || pin.host.trim().toLowerCase() === remoteHost?.toLowerCase()
  const repoOk = !pin.repo || (remoteRepo !== null && plainRepo(pin.repo) === plainRepo(remoteRepo))
  return hostOk && repoOk
}

export const WRONG_REPOSITORY = "the worktree's origin is not the project's repository"

async function readPullRequest(ctx: FactContext, git: GitFact, pin: RepositoryPin): Promise<PrLookup & { problem?: string }> {
  // Before anything is asked: an agent can change its worktree's origin, and another repository's CI proves nothing.
  if (!remoteMatchesPin(pin, git.remoteHost, git.remoteRepo)) return { pr: null, source: 'error', problem: WRONG_REPOSITORY }
  if (!git.branch || git.branch === git.base) return { pr: null, source: 'error' }
  if (!git.remoteHost || !git.remoteRepo) return { pr: null, source: 'unconfigured' }
  // Also without an upstream: a branch deleted at the merge must still find its merged pull request.
  try {
    return await ctx.deps.prLookup(git.remoteHost, git.remoteRepo, git.branch, git.tip)
  } catch {
    // Not known. The text is left out: it could quote the forge.
    return { pr: null, source: 'error' }
  }
}

export async function collectRemoteFacts(ctx: FactContext, target: Target, record: DriverRecord | null): Promise<RemoteFacts> {
  const { identity } = target
  const policy: (ProjectPolicy & RepositoryPin) | null = Object.hasOwn(ctx.rules.projects, identity.project) ? ctx.rules.projects[identity.project] : null
  const read = await ctx.readGit(identity.worktreePath, policy?.base ?? '')
  if (!read) return { git: null, mergeBase: null, policy, ...NOT_READ }
  const { fact: git, mergeBase } = read
  if (!mayHaveWork(target, record, git, policy, ctx)) return { git, mergeBase, policy, ...NOT_READ }
  const { pr, source: prSource, problem } = await readPullRequest(ctx, git, policy ?? {})
  const asked = pr && pr !== 'none' && git.remoteRepo && wantedKinds(record, policy, ctx.settings).includes('review-clean')
  const { review, source: reviewSource } = asked ? ctx.deps.reviewLookup(git.remoteRepo!, pr.number, pr.head) : { review: null, source: 'error' as const }
  return { git, mergeBase, policy, pr, prSource, review, reviewSource, ...(problem ? { problem } : {}) }
}

/** Receipts that still count: a gate that could not be started is tried again after a while. */
export function usableReceipts(receipts: readonly GateReceipt[], now: number): GateReceipt[] {
  return receipts.filter((r) => r.exit !== null || r.timedOut || now - r.at < GATE_RETRY_MS)
}

/**
 * Since when the session has its status. Orca's own update time moves with every turn, so a turn
 * that began and ended between two passes starts the idle time again.
 */
function statusSince(memory: DriverMemory, key: string, status: AgentState, updatedAt: number, now: number): number {
  const carried = statusSinceFor(memory.statusSince.get(key), status, updatedAt || undefined, now)
  const since = status !== 'working' && updatedAt > carried && updatedAt <= now ? updatedAt : carried
  memory.statusSince.set(key, { status, since })
  return since
}

function presentSession(entry: SessionEntry, world: World, memory: DriverMemory, ownerDraft: boolean | null, now: number): SessionFact {
  const { identity, agent, terminal, updatedAt } = entry
  const permissionWait = identity.handle ? (world.waits?.get(identity.handle) ?? null) : null
  const read = sessionFact(agent, terminal, { statusSince: now, permissionWait, ownerDraft })
  const { paneKey } = identity
  // The outcome is of the turn before the one that runs now.
  if (paneKey && read.status === 'working') memory.turnOutcomes.delete(paneKey)
  const lastTurnOutcome = paneKey ? memory.turnOutcomes.get(paneKey) : undefined
  return { ...read, statusSince: statusSince(memory, identity.key, read.status, updatedAt, now), ...(lastTurnOutcome ? { lastTurnOutcome } : {}) }
}

function goneSession(identity: SessionIdentity, record: DriverRecord | null, now: number): SessionFact {
  return {
    present: false,
    kind: identity.kind,
    rawState: '',
    status: record?.lastStatus ?? 'unknown',
    statusSince: record?.lastSeenAt ?? now,
    reachable: false,
    lastMessage: '',
    permissionWait: null,
    ownerDraft: null
  }
}

/** When the pauses and questions could not be read, what held the session at the last pass still does. Nothing is sent then. */
function carriedHolds(identity: SessionIdentity, record: DriverRecord | null, excluded: FactDeps['excluded']): HoldFact {
  return {
    projectPaused: record?.state === 'paused',
    agentPaused: false,
    projectExcluded: excluded(identity.project),
    ownerQuestionOpen: record?.rule === 'owner-question'
  }
}

/**
 * The whole set of facts, from what was read and the record as it is now. Synchronous, so that no
 * other write can come between this record and the decision made on it.
 */
export function completeFacts(input: {
  ctx: FactContext
  world: World
  target: Target
  remote: RemoteFacts
  record: DriverRecord | null
  gatesRunning: boolean
  ownerDraft?: boolean | null
  now: number
}): SessionFacts {
  const { ctx, world, target, remote, record, gatesRunning, ownerDraft = null, now } = input
  const { identity, entry } = target
  const { git, policy, pr, prSource, review, reviewSource } = remote
  const files = (record?.work?.criteria ?? []).flatMap((c) => (c.kind === 'file-exists' && c.path ? [c.path] : []))
  return {
    observedAt: now,
    session: entry ? presentSession(entry, world, ctx.deps.memory, ownerDraft, now) : goneSession(identity, record, now),
    role: roleFact(identity, world.roles),
    holds: world.holds ? holdFact(identity, world.holds) : carriedHolds(identity, record, ctx.deps.excluded),
    bootAt: ctx.bootAt,
    ...(ctx.orcaStartedAt !== undefined ? { orcaStartedAt: ctx.orcaStartedAt } : {}),
    git,
    pr,
    prSource,
    review,
    reviewSource,
    gates: git
      ? planGates({ policy, approved: ctx.rulesApproved, tip: git.tip, receipts: usableReceipts(record?.receipts ?? [], now), running: gatesRunning })
      : null,
    files: files.length > 0 ? (ctx.deps.readFiles ?? readFileFacts)(identity.worktreePath, files) : {}
  }
}

/** Run `task` for every item, at most `limit` at a time. */
export async function eachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) await task(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

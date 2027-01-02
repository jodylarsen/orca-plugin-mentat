/**
 * What one pass of the session driver reads (docs/session-driver.md sections 2 and 7): Orca's lists,
 * who is who, what holds a session back, and the facts about one session's worktree, pull request and
 * review. Nothing is written or sent here. A read that fails is unknown, never "none".
 */
import { createChatMemory, messageIdOf, pruneChats, readChatAgain, readChats, readsConversation, type ChatMemory, type ChatRead } from './driver-chat-message'
import type { ChatReadCounts } from './driver-chat-types'
import type { CutMessage } from './session-driver-guards'
import type { FolderTold } from './driver-folder-health'
import type { CoordinatorLinks } from './coordinator-links'
import {
  agentWorktree,
  folderSessionIdentity,
  holdFact,
  listSessions,
  readFileFacts,
  readList,
  pruneSessionTimes,
  readPermissionWaits,
  roleFact,
  sessionFact,
  LAST_MESSAGE_MAX_CHARS,
  sessionIdentity,
  statusSinceFor,
  terminalOf,
  type HoldSources,
  type HoldsRead,
  type RoleSources,
  type SessionLists
} from './driver-facts'
import { pinnedHost, remoteMatchesPin, type CachedPrLookup, type PrLookup, type ReviewLookup } from './driver-forge'
import type { ForgeMeter } from './driver-forge-reads'
import { readRepoNames, type RepoNamesRead } from './driver-project-names'
import { entryMeaning, type RepoNames } from './driver-shared-names'
import type { MergeRead, PinFact } from './driver-forge-types'
import { doubleHold, doubleSessions, placesOf, type DoubleSession } from './driver-double-holds'
import { readHostWorlds, type HostsRead, type HostWorld } from './driver-hosts'
import { LOCAL_HOST, canonicalPath } from './driver-place'
import { doubleListingProblems, type DoubleHold, type DoubleListing, type SiblingListing } from './driver-listed-twice'
import { GitConfigChangedError, collectGitFact, gitFactProblem, type GitRunner } from './driver-git'
import type {
  CriterionKind,
  DriverPolicyConfig,
  DriverRecord,
  DriverSettings,
  GatesFact,
  GitFact,
  HoldFact,
  NudgeRecord,
  PrFact,
  ProjectPolicy,
  SessionFact,
  SessionFacts,
  SessionIdentity,
  TurnOutcome,
  WorkItem
} from './driver-types'
import { cleanPr, cleanText } from './driver-scrub'
import type { Stretch } from './driver-sender'
import { lastMergeBase, lastSeenFiles, lastSeenGit } from './driver-moved-worktree'
import type { AgentState } from './agent-state'
import { planGates, projectPolicy, runnableAdvisoryGates } from './quality-gates'
import type { CliRunner } from './supervisor-state'
import { mergeReadAt, openMerges, openMergesIn, workByKey, type WorktreeMerge } from './session-driver-merge'
import { adoptWork, baseBranch, effectiveDefaultCriteria, workKey } from './work-item'

/** Only sessions of this machine's Orca are driven in this version. */
export { LOCAL_HOST }
/** A gate run that was given up is tried again after this long. */
export const GATE_RETRY_MS = 30 * 60_000

/** What the driver remembers between passes. Losing it costs a repeated journal line or a longer idle wait, nothing else. */
export interface DriverMemory {
  /** Session, work and tip absent from the last complete retirement check. */
  absentRetirements?: ReadonlySet<string>
  /** Per session key: its status and since when. */
  statusSince: Map<string, { status: AgentState; since: number }>
  /** Per pane key: how the last turn ended. */
  turnOutcomes: Map<string, { outcome: TurnOutcome; at: number }>
  /** Holds already in the journal, and gate runs that would have been started. */
  wouldSeen: Set<string>
  /** Per session key: the messages it would have got where the driver may not act. */
  simulated: Map<string, SimulatedNudges>
  /** When those messages, of all sessions, would have gone out: the last day. */
  simulatedTimes: number[]
  /** Sessions in whose repository the git filters changed during a read. The look right before an act raises no alarm, so the next pass does. */
  gitConfigChanged: Set<string>
  /** Orca's repositories (`RepoNames.repoNames`), as last read. Null until then, and after a read that failed. */
  repoNames: readonly string[] | null
  /** How long the driver could do nothing, only while the heartbeat cannot be written: then it goes before what the heartbeat says. */
  standstill?: Stretch | undefined
  /** What the owner was told of the driver's folder. Never read from a file: it would lie in that folder. */
  folder: FolderTold
  /** Per session key: takes the marks of news that was withheld out of its record, while that could not be done in the store. */
  untold: Map<string, (record: DriverRecord) => DriverRecord>
  /** By session key and line: news that no mail carried yet, with the project it is about. In memory only: a line still queued at a restart is not mailed (a scheduled check's block may still carry it). */
  /** The tip of each session whose worktree the driver tried to retire and could not, and when: not tried again for an hour. */
  retireTried: Map<string, { tip: string; at: number }>
  unmailed: Map<string, { line: string; project: string; at: number; batch?: number; hostNames?: readonly string[] }>
  /** The names of the paired hosts as last read, by environment ID: a view row has an ID only, and a setting may name the host. */
  hostLabels: Map<string, string>
  /** The ends of the messages that were read from the conversations: the chats' whole last ones, and those before the last one. */
  chats: ChatMemory
}

/** What stands in for a record's nudges in observe mode, where the record itself gets none. */
export interface SimulatedNudges {
  nudges: NudgeRecord[]
  /** The finished work whose exit routine would have been asked for. */
  exit?: { workKey: string; tip: string }
}

export function createDriverMemory(): DriverMemory {
  return { statusSince: new Map(), turnOutcomes: new Map(), wouldSeen: new Set(), simulated: new Map(), simulatedTimes: [], gitConfigChanged: new Set(), repoNames: null, hostLabels: new Map(), folder: {}, untold: new Map(), unmailed: new Map(), retireTried: new Map(), chats: createChatMemory() }
}

/** A copy that can be written to with no effect on the memory the passes and the events of the sessions share. */
export function copyOfMemory(memory: DriverMemory): DriverMemory {
  const { statusSince, turnOutcomes, wouldSeen, simulated, simulatedTimes, gitConfigChanged } = memory
  return { ...memory, statusSince: new Map(statusSince), turnOutcomes: new Map(turnOutcomes), wouldSeen: new Set(wouldSeen), simulated: new Map(simulated), simulatedTimes: [...simulatedTimes], gitConfigChanged: new Set(gitConfigChanged), untold: new Map(memory.untold), unmailed: new Map(memory.unmailed), retireTried: new Map(memory.retireTried) }
}

export interface FactDeps {
  /** Read-only retirement checks for one exit routine, before the driver's final look. */
  retirementProblem?: (who: SessionIdentity, branch: string, tip: string) => Promise<string | null>
  /** Retires the worktree of a finished session that no longer acts, after all the retirement tool's own checks: why not, or null when it was removed. */
  retireNow?: (who: SessionIdentity, branch: string, tip: string, stillAllowed: () => boolean) => Promise<string | null>
  cli: CliRunner
  git: GitRunner
  prLookup: CachedPrLookup
  /** Where `prLookup` counts how its requests end. */
  forgeMeter: ForgeMeter
  reviewLookup: (repo: string, number: number, head: string) => ReviewLookup
  /** Who has a role of its own, among the sessions of one complete listing. */
  roles: (lists: SessionLists) => Promise<RoleSources>
  /** Whose workers there are, for the holds; see `SessionLists.coordinators`. */
  coordinators?: () => Promise<CoordinatorLinks | null | undefined>
  /** `lists`: the same listing, from which holds learn whose they are. Without it, what they learned before counts. `repoNames`: see `RepoNames`. */
  holds: (lists?: SessionLists, repoNames?: readonly string[]) => HoldsRead
  /** The `excludedProjects` setting, which needs no file. */
  excluded: (project: string, repoNames?: readonly string[]) => boolean
  /** Whether a worktree's folder exists. */
  worktreeExists: (worktreePath: string) => boolean
  readFiles?: typeof readFileFacts
  memory: DriverMemory
}

// ---------------------------------------------------------------------------
// Orca's lists and Mentat's own records
// ---------------------------------------------------------------------------

export interface SessionEntry {
  identity: SessionIdentity
  /** The worktree with links resolved: what sessions of one worktree have in common. */
  place: string
  agent: unknown
  terminal: unknown
  updatedAt: number
  reachable: boolean
  /** The session has a role of its own, or its rows disagree so that it may have one: it is never driven and carries no work. */
  hasRole: boolean
}

export interface World {
  /** When the reads began: they are at least this fresh. */
  at: number
  entries: SessionEntry[]
  /** Sessions Orca places in no repository: never driven, only their stops are counted. */
  homeless: SessionEntry[]
  /** The rows of `agent list` whose agent is in a turn, waits for input or cannot be told, by worktree. */
  busy: ReadonlyArray<{ place: string; agent: unknown; listedTwice?: true }>
  /** The sessions of this machine that Orca lists twice. */
  doubles: readonly DoubleSession[]
  /** Session IDs Orca lists, also of sessions without a usable identity. */
  listed: ReadonlySet<string>
  waits: Map<string, boolean> | null
  roles: RoleSources
  /** Null when they could not be read. */
  holds: HoldSources | null
  /** Then: who is held as far as that was read or is remembered. */
  rememberedHolds?: HoldSources
  /** `rememberedHolds` leaves out holds nobody knows of. */
  holdsPartly?: true
  /** Why nothing may be sent or run on what was read here. */
  problems: string[]
  repos: RepoNamesRead
  /** What else is wrong with the lists, for the pass's error. */
  warnings: string[]
  /** What was read of the conversations, by session ID: of the chats whose message the list may cut, and of the others for the messages before the last one. Absent until that was done. */
  chats?: ReadonlyMap<string, ChatRead>
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}

function readEntry(agent: unknown, terminals: readonly unknown[], roles: RoleSources, identityOf: typeof sessionIdentity): SessionEntry | null {
  const host = field(agent, 'hostId')
  if (host !== undefined && host !== null && host !== LOCAL_HOST) return null
  const terminal = terminalOf(agent, terminals)
  const read = identityOf(agent, terminal, LOCAL_HOST)
  if (!read) return null
  const identity = read.label ? { ...read, label: cleanText(read.label) } : read
  const updatedAt = field(agent, 'updatedAt')
  const role = roleFact(identity, roles)
  return {
    identity,
    place: identity.worktreePath ? canonicalPath(identity.worktreePath) : '',
    agent,
    terminal,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    reachable: sessionFact(agent, terminal, { statusSince: 0, permissionWait: null, ownerDraft: null }).reachable,
    hasRole: role.supervisor || role.question || role.briefing || roles.ambiguousSessions?.has(identity.sessionId) === true
  }
}

/**
 * A session of a paired host. Its worktree is a folder of another machine: `place` carries the host, so that the
 * same path on two machines is two worktrees, and nothing here opens the path. `hostLabel` is the host's name.
 */
function hostEntry({ host, agents: _agents, terminals }: HostWorld, agent: unknown, roles: RoleSources): SessionEntry | null {
  const terminal = terminalOf(agent, terminals)
  const read = sessionIdentity(agent, terminal, host.host)
  if (!read) return null
  const identity: SessionIdentity = { ...read, hostLabel: host.label, ...(read.label ? { label: cleanText(read.label) } : {}) }
  const updatedAt = field(agent, 'updatedAt')
  // The roles are those of this machine's sessions: a handle on a host may equal one of theirs.
  const role = roleFact(identity, { ...roles, supervisorHandles: [], supervisorSessionIds: [], askSessions: [], briefingHandles: [], protectedSessions: undefined, besideSupervisor: undefined, ambiguousSessions: undefined })
  return {
    identity,
    place: `${host.host}:${identity.worktreePath}`,
    agent,
    terminal,
    updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    reachable: sessionFact(agent, terminal, { statusSince: 0, permissionWait: null, ownerDraft: null }).reachable,
    // The ambiguous sessions of roles are of this machine's listing: a host session is none of them.
    hasRole: role.supervisor || role.question || role.briefing
  }
}

/** Statuses in which an agent neither works nor waits for anybody. */
const AT_REST: ReadonlySet<AgentState> = new Set<AgentState>(['done', 'idle', 'error'])

/** Whether an agent holds its worktree: in a turn, waiting for input, or not to be told. One whose terminal is gone does not. */
function isBusy(agent: unknown, terminal: unknown, waits: ReadonlyMap<string, boolean> | null): boolean {
  const { status, reachable } = sessionFact(agent, terminal, { statusSince: 0, permissionWait: null, ownerDraft: null })
  const handle = field(terminal, 'handle') ?? field(agent, 'terminalHandle')
  return reachable && (!AT_REST.has(status) || (typeof handle === 'string' && waits?.get(handle) === true))
}

/** Whether one row of a session that is listed twice leaves a doubt that the session is at rest. Its terminal may be the other row's, so one that is gone says nothing. */
function mayBeBusy(row: unknown, terminal: unknown, waits: ReadonlyMap<string, boolean> | null): boolean {
  const { kind, status } = sessionFact(row, terminal, { statusSince: 0, permissionWait: null, ownerDraft: null })
  const handle = field(terminal, 'handle') ?? field(row, 'terminalHandle')
  return !AT_REST.has(status) || (kind === 'terminal' && (typeof handle !== 'string' || waits?.get(handle) !== false))
}

/** A session listed twice holds every worktree one of its rows names, as soon as one of them may be busy. */
function busyDoubles(doubles: readonly DoubleListing[], terminals: readonly unknown[], waits: ReadonlyMap<string, boolean> | null): World['busy'] {
  return doubles.flatMap(({ agent, rows }) => {
    const seen = rows.map((row) => ({ row, terminal: terminalOf(row, terminals) }))
    if ((field(agent, 'hostId') ?? LOCAL_HOST) !== LOCAL_HOST || !seen.some(({ row, terminal }) => mayBeBusy(row, terminal, waits))) return []
    return placesOf(seen).map((place) => ({ place, agent, listedTwice: true as const }))
  })
}

export function busyAgents({ agents, terminals, doubles = [] }: SessionLists, waits: ReadonlyMap<string, boolean> | null): World['busy'] {
  const isDouble = new Set(doubles.map(({ agent }) => agent))
  const once = agents.filter((agent) => !isDouble.has(agent)).flatMap((agent) => {
    const host = field(agent, 'hostId') ?? LOCAL_HOST
    const terminal = terminalOf(agent, terminals)
    const worktree = agentWorktree(agent, terminal)
    return host === LOCAL_HOST && worktree && isBusy(agent, terminal, waits) ? [{ place: canonicalPath(worktree), agent }] : []
  })
  return [...once, ...busyDoubles(doubles, terminals, waits)]
}

/** The agents of the paired hosts that hold their worktree, by `host:path`. */
function hostBusy(worlds: readonly HostWorld[]): World['busy'] {
  return worlds.flatMap((w) => [
    ...w.agents.flatMap((agent) => {
      const terminal = terminalOf(agent, w.terminals)
      const worktree = agentWorktree(agent, terminal)
      return worktree && isBusy(agent, terminal, w.waits) ? [{ place: `${w.host.host}:${worktree}`, agent }] : []
    }),
    // A session listed twice may be in a turn: it holds every worktree a row names.
    ...w.doubled.flatMap((agent) => {
      const worktree = agentWorktree(agent, terminalOf(agent, w.terminals))
      return worktree ? [{ place: `${w.host.host}:${worktree}`, agent, listedTwice: true as const }] : []
    })
  ])
}

function unreadRoles(roles: RoleSources): string[] {
  const parts: Array<[string, unknown]> = [
    ['the supervisor session', roles.supervisorHandles],
    ['question sessions', roles.askSessions],
    ['briefing sessions', roles.briefingHandles],
    // Handles change: without the memory by session ID a protected session could come back as a worker.
    ['protected sessions', roles.protectedSessions]
  ]
  return parts.filter(([, value]) => value === null || value === undefined).map(([name]) => name)
}

/** Forget what is kept of sessions and panes that are gone. An event may name a pane newer than the list: only what was known before it goes. */
function pruneMemory(memory: DriverMemory, agents: readonly unknown[], known: { sessions: ReadonlySet<string>; panes: ReadonlySet<string> }, unread: HostsRead['unread']): void {
  // The sessions of a host that was not listed keep what is known of them.
  const ofUnread = (k: string): boolean => (unread.all ? !k.startsWith(`${LOCAL_HOST}:`) : unread.hosts.some((h) => k.startsWith(`${h}:`)))
  const keep = (map: Map<string, unknown>, before: ReadonlySet<string>, present: readonly string[], byHost = false): void =>
    pruneSessionTimes(map, new Set([...present, ...[...map.keys()].filter((k) => !before.has(k) || (byHost && ofUnread(k)))]))
  const sessions = agents.flatMap((a) => (typeof field(a, 'orcaSessionId') === 'string' ? [`${field(a, 'hostId') ?? LOCAL_HOST}:${field(a, 'orcaSessionId')}`] : []))
  keep(memory.statusSince, known.sessions, sessions, true)
  keep(memory.simulated, known.sessions, sessions, true)
  // Turn outcomes come from this machine's events and chats are read here only: what a paired host lists adds to neither.
  const here = agents.filter((a) => (field(a, 'hostId') ?? LOCAL_HOST) === LOCAL_HOST)
  const hereListed = (key: string): string[] => here.flatMap((a) => (typeof field(a, key) === 'string' ? [field(a, key) as string] : []))
  keep(memory.turnOutcomes, known.panes, hereListed('paneKey'))
  pruneChats(memory.chats, new Set(hereListed('orcaSessionId')))
}

/**
 * Everything a pass reads once. Not ok when the sessions, or which of them have a role of their own,
 * are not known: then no session may be judged at all.
 */
/** `settings`: those of the pass, as far as the paired hosts it reads are concerned. `onlyHosts`: the IDs of the only paired hosts to read; a look at a local session names none. */
export async function readWorld(deps: FactDeps & { settings?: { hostsOff?: ReadonlySet<string> } }, now: number, onlyHosts?: ReadonlySet<string>): Promise<{ ok: true; world: World } | { ok: false; reason: string }> {
  const known = { sessions: new Set(deps.memory.statusSince.keys()), panes: new Set(deps.memory.turnOutcomes.keys()) }
  const listing = await listSessions(deps.cli)
  if (!listing.ok) return { ok: false, reason: cleanText(listing.reason) }
  // The paired hosts, whole or left out: what goes wrong there never stops this machine's sessions.
  const hosts = await readHostWorlds(deps.cli, deps.settings?.hostsOff, onlyHosts)
  // Only a read of every host says what they are called; a look at one session leaves the names as they were.
  if (onlyHosts === undefined && hosts.labels) deps.memory.hostLabels = new Map(hosts.labels)
  pruneMemory(deps.memory, [...listing.agents, ...hosts.worlds.flatMap((w) => [...w.agents, ...w.doubled])], known, hosts.unread)
  const [roles, waits, links] = await Promise.all([deps.roles(listing), readPermissionWaits(deps.cli, listing.terminals), deps.coordinators?.()])
  // A handle is a host's own: the waits of a host are kept under `<host>:<handle>`, a local one under the handle.
  // A host's prompts stay known when this machine's could not be read; that failure is a problem of its own below.
  const allWaits = !waits && hosts.worlds.length === 0 ? null : new Map([...(waits ?? []), ...hosts.worlds.flatMap((w) => [...w.waits].map(([handle, wait]): [string, boolean] => [`${w.host.host}:${handle}`, wait]))])
  const unread = unreadRoles(roles)
  if (unread.length > 0) {
    const why = roles.supervisorHandles === null && roles.supervisorProblem ? `: ${cleanText(roles.supervisorProblem)}` : ''
    return { ok: false, reason: `it is not known which are ${unread.join(' and ')}${why}` }
  }
  const read = (identityOf: typeof sessionIdentity): SessionEntry[] => listing.agents.flatMap((agent) => readEntry(agent, listing.terminals, roles, identityOf) ?? [])
  const local = read(sessionIdentity)
  const entries = [...local, ...hosts.worlds.flatMap((w) => w.agents.flatMap((agent) => hostEntry(w, agent, roles) ?? []))]
  const repos = await readRepoNames(deps.cli, local.map((e) => e.identity.project))
  // An earlier list says nothing of a repository added since: unread names are not known.
  deps.memory.repoNames = repos.ok ? repos.names : null
  // The supervisor's workers are not paused with it: its own pause is the clock's, not a session's.
  const supervisor = new Set(roles.supervisorHandles)
  const coordinators = links && new Map([...links].filter(([, handle]) => !supervisor.has(handle)))
  const paired = entries.filter((e) => e.identity.host !== LOCAL_HOST).map((e) => e.identity)
  const holds = deps.holds({ ...listing, ...(paired.length > 0 ? { paired } : {}), ...(coordinators !== undefined ? { coordinators } : {}) }, deps.memory.repoNames ?? undefined)
  const listed = new Set(listing.agents.map((a) => field(a, 'orcaSessionId')).filter((id): id is string => typeof id === 'string'))
  const problems = [
    ...('error' in holds ? [`what holds sessions back could not be read (${cleanText(holds.error)})`] : []),
    ...(repos.ok ? [] : [`the repositories could not be read, so which one a name means is not known (${repos.reason})`]),
    ...(waits ? [] : ['permission prompts could not be looked for'])
  ]
  return { ok: true, world: { at: now, entries, repos, homeless: read(folderSessionIdentity), busy: [...busyAgents(listing, waits), ...hostBusy(hosts.worlds)], doubles: doubleSessions(listing.doubles ?? [], listing.terminals), listed, waits: allWaits, roles, ...('error' in holds ? { holds: null, ...(holds.remembered ? { rememberedHolds: holds.remembered } : {}), ...(holds.partly ? { holdsPartly: true as const } : {}) } : { holds: holds.sources }), problems, warnings: [...doubleListingProblems(listing.doubles?.length ?? 0), ...hosts.warnings.map(cleanText)] } }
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

/** Per worktree (`SessionEntry.place`), its driven session. */
export function drivenByWorktree(entries: readonly SessionEntry[], records: ReadonlyMap<string, DriverRecord>): Map<string, SessionIdentity> {
  const places = [...new Set(entries.map((e) => e.place))]
  const picked = places.map((p) => [p, pickDriven(entries.filter((e) => e.place === p), records)?.identity] as const)
  return new Map(picked.filter((entry): entry is readonly [string, SessionIdentity] => entry[1] !== undefined))
}

/** The label of the session that carries the work of this one's worktree instead of it, or undefined. */
export function shadowOf(entry: SessionEntry, driven: ReadonlyMap<string, SessionIdentity>): string | undefined {
  const other = driven.get(entry.place)
  return other && other.key !== entry.identity.key && !entry.hasRole ? sessionLabel(other) : undefined
}

/** The merges that wait for the owner and were made in the worktree of this session by another one. */
export function mergesOfOthers({ key, worktreePath }: SessionIdentity, records: Iterable<DriverRecord>): WorktreeMerge[] {
  const waiting = [...records].filter((r) => r.key !== key && openMerges(r).length > 0)
  if (waiting.length === 0 || !worktreePath) return []
  const place = canonicalPath(worktreePath)
  const isHere = (other: string): boolean => other === worktreePath || canonicalPath(other) === place
  return waiting.flatMap((r) => openMergesIn(r, isHere).map((merge) => ({ ...merge, session: cleanText(sessionLabel(r)) })))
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
/** `configChanged`: the read is not used, because the git filters changed meanwhile; the reason. */
export type GitReader = (worktreePath: string, baseHint: string) => Promise<GitRead | { configChanged: string }>

/** One git read per worktree, shared by the sessions in it. */
export function createGitReader(git: GitRunner): GitReader {
  const reads = new Map<string, ReturnType<GitReader>>()
  return (worktreePath, baseHint) => {
    const key = JSON.stringify([worktreePath, baseHint])
    const known = reads.get(key)
    if (known) return known
    // A read that breaks is no fact, like one that fails.
    const started = collectGitFact(git, worktreePath, baseHint).catch((err: unknown) => (err instanceof GitConfigChangedError ? { configChanged: err.message } : null))
    reads.set(key, started)
    return started
  }
}

export interface FactContext {
  deps: FactDeps
  settings: DriverSettings & RepoNames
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
  /** Orca places the session in no repository. */
  noRepository?: true
  /** The session is gone and so is its worktree. */
  worktreeGone?: boolean
  /** The folder is gone but Orca has not confirmed its removal. */
  retirementProblem?: string
}

/** The facts that need git, the forge or the review tool; what the record decides is added by `completeFacts`. */
export interface RemoteFacts {
  git: GitFact | null
  /** Why `git` is null. */
  gitProblem?: string
  gitConfigChanged?: true
  /** As in `SessionFacts`. */
  folderGone?: true
  /** The folder is gone and Orca's list of worktrees, read whole, no longer has it. */
  worktreeUnlisted?: true
  worktreeOn?: string
  /** The rules are for another repository; `git` is null then too. */
  pinProblem?: string
  mergeBase: string | null
  policy: ProjectPolicy | null
  pr: SessionFacts['pr']
  prSource: SessionFacts['prSource']
  prFailure?: SessionFacts['prFailure']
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

const MERGED_PR: Omit<PrFact, 'head' | 'base'> = { number: 0, url: '', draft: false, merged: true, closed: true, mergeable: 'unknown', ci: 'unknown', ciFailing: [] }

const excludedNow = ({ excluded, memory }: FactDeps, project: string): boolean => excluded(project, memory.repoNames ?? undefined)

/** Whether the session has work, or would be given some, so that its pull request matters. */
function mayHaveWork(target: Target, record: DriverRecord | null, git: GitFact, policy: ProjectPolicy | null, ctx: FactContext): boolean {
  if (target.shadowedBy !== undefined || target.entry?.hasRole || excludedNow(ctx.deps, target.identity.project)) return false
  if (record?.work) return true
  const defaultCriteria = effectiveDefaultCriteria(policy, ctx.settings)
  // A clean branch is work only when its tip was merged, which its pull request tells: supposed here, looked up next.
  const pr: PrFact = { ...MERGED_PR, head: git.tip, base: baseBranch(policy, git) }
  return 'work' in adoptWork({ identity: target.identity, git, pr, policy, defaultCriteria, now: 0 })
}

/** Why the rules are not for a worktree: its origin is not the repository the project's rules name. */
function wrongRepository(pin: ProjectPolicy, git: GitFact): string {
  const named = (host: string | null | undefined, repo: string | null | undefined): string => JSON.stringify([host, repo].filter(Boolean).join('/') || 'no remote')
  return `the project's rules are for another repository: the worktree's origin is ${named(git.remoteHost, git.remoteRepo)}, the project's rules name ${named(pin.host && pinnedHost(pin.host), pin.repo)}`
}

async function readPullRequest(ctx: FactContext, git: GitFact, fresh: boolean): Promise<PrLookup> {
  if (!git.branch || git.branch === git.base) return { pr: null, source: 'error' }
  if (!git.remoteHost || !git.remoteRepo) return { pr: null, source: 'unconfigured' }
  // Also without a remote branch: a branch deleted at the merge must still find its merged pull request.
  try {
    return await ctx.deps.prLookup(git.remoteHost, git.remoteRepo, git.branch, git.tip, ...(fresh ? [{ fresh }] : []))
  } catch {
    // Not known. The text is left out: it could quote the forge.
    return { pr: null, source: 'error', failure: 'notUnderstood' }
  }
}

/** The merge the record remembers for the branch the worktree is on. */
function knownMerge(record: DriverRecord, { host, worktreePath }: SessionIdentity, git: GitFact): MergeRead | null {
  const work = workByKey(record, workKey(host, worktreePath, git.branch))
  return work ? mergeReadAt(work, git) : null
}

/** The rules of a repository. Those under a name that several have are nobody's. */
export const rulesFor = (rules: DriverPolicyConfig, project: string, repos: RepoNames): ProjectPolicy | null =>
  entryMeaning(Object.keys(rules.projects), project, repos) === undefined ? null : projectPolicy(rules, project)

/** Why the rules are not for the worktree of `git`, or null. An agent can change its worktree's origin. */
export const pinProblemOf = (pin: ProjectPolicy | null, git: GitFact): string | null =>
  pin === null || remoteMatchesPin(pin, git.remoteHost ?? '', git.remoteRepo ?? '') ? null : cleanText(wrongRepository(pin, git))

/**
 * The facts of a session of which it is not known whether the project's rules are for it: of these rules
 * nothing counts, the base included. A session with work, or that would get some, is not driven and says
 * why; its work stays as it was. Any other has nothing to do with the rules. `git`: read without them.
 */
function withoutRules(ctx: FactContext, target: Target, record: DriverRecord | null, git: GitFact | null, why: string): RemoteFacts {
  if (git && !mayHaveWork(target, record, git, null, ctx)) return { git, mergeBase: null, policy: null, ...NOT_READ }
  return { git: null, pinProblem: why, mergeBase: null, policy: null, ...NOT_READ }
}

/** The same for a worktree whose origin is not the repository the project's rules name. */
async function elsewhere(ctx: FactContext, target: Target, record: DriverRecord | null, why: string): Promise<RemoteFacts> {
  const again = await ctx.readGit(target.identity.worktreePath, '')
  const facts = withoutRules(ctx, target, record, again && 'fact' in again ? again.fact : null, why)
  return facts.pinProblem === undefined ? facts : { ...facts, prSource: 'not-asked', problem: facts.pinProblem }
}

/** The facts with what the forge and the review tool say about the branch and its tip. */
async function readForge(ctx: FactContext, identity: SessionIdentity, record: DriverRecord | null, { git, mergeBase, policy }: { git: GitFact; mergeBase: string | null; policy: ProjectPolicy | null }, fresh: boolean): Promise<RemoteFacts> {
  const { pr: found, source: prSource, failure: prFailure } = await readPullRequest(ctx, git, fresh)
  const pr = found && found !== 'none' ? cleanPr(found) : found
  // The verdicts are files of this machine: those of a merge that was read before can be read without the forge.
  const known = pr === null && record ? knownMerge(record, identity, git) : null
  const pull = known?.pr ?? pr
  const repo = known ? known.repo : git.remoteRepo
  const asked = pull && pull !== 'none' && repo && wantedKinds(record, policy, ctx.settings).includes('review-clean')
  const { review, source: reviewSource } = asked ? ctx.deps.reviewLookup(repo, pull.number, pull.head) : { review: null, source: 'error' as const }
  return { git, mergeBase, policy, pr, prSource, ...(prFailure ? { prFailure } : {}), review, reviewSource }
}

/**
 * The facts of a session that is gone and whose worktree is on another branch: `git` as it is there. What
 * somebody does in it is not the session's work, but the pull request of its own branch may be merged by now.
 */
async function movedAway(ctx: FactContext, identity: SessionIdentity, record: DriverRecord, work: WorkItem, { git, policy, isNameKnown }: { git: GitFact; policy: ProjectPolicy | null; isNameKnown: boolean }, fresh: boolean): Promise<RemoteFacts> {
  const where = { git: null, worktreeOn: git.branch, mergeBase: null, ...NOT_READ }
  const { lastTip: tip } = record
  if (tip === undefined || excludedNow(ctx.deps, identity.project)) return { ...where, policy, prSource: 'not-asked' }
  if (!isNameKnown) return { ...where, policy }
  const isElsewhere = pinProblemOf(policy, git)
  if (isElsewhere) return { ...where, policy: null, prSource: 'not-asked', problem: isElsewhere }
  const own = lastSeenGit(record, work, tip, git)
  return { ...(await readForge(ctx, identity, record, { git: own, mergeBase: lastMergeBase(record, tip), policy }, fresh)), worktreeOn: git.branch }
}

/** `fresh`: the forge is asked now, past the memory of its answers, as before an action. */
/** The folders of the worktrees Orca lists on this machine, as paths; null when the list was not read whole. One read for a pass (its context). */
const listedFolders = new WeakMap<FactContext, Promise<ReadonlySet<string> | null>>()
function orcaListsFolders(ctx: FactContext): Promise<ReadonlySet<string> | null> {
  const { deps } = ctx
  const known = listedFolders.get(ctx)
  if (known) return known
  const read = (async (): Promise<ReadonlySet<string> | null> => {
    const result = await readList(deps.cli, ['worktree', 'list', '--environment', 'local', '--limit', '2000'], 'worktrees')
    if (!result.ok || result.items.length >= 2000) return null
    const folders = new Set<string>()
    for (const entry of result.items) {
      if (!entry || typeof entry !== 'object' || !('hostId' in entry) || typeof entry.hostId !== 'string' || !entry.hostId) return null
      if (!('path' in entry) || typeof entry.path !== 'string' || !entry.path) return null
      if (entry.hostId !== LOCAL_HOST) continue
      folders.add(canonicalPath(entry.path))
    }
    return folders
  })().catch(() => null)
  listedFolders.set(ctx, read)
  return read
}

export async function collectRemoteFacts(ctx: FactContext, target: Target, record: DriverRecord | null, fresh = false): Promise<RemoteFacts> {
  const { identity } = target
  if (target.noRepository) return { git: null, mergeBase: null, policy: null, ...NOT_READ }
  // The worktree of a paired host's session is a folder of another machine: git and the forge are not asked about it, and no path of it reaches a local git.
  if (identity.host !== LOCAL_HOST) return { git: null, gitProblem: cleanText(`the worktree is on the paired host ${identity.hostLabel ?? identity.host}, where git and the forge are not read from here`), mergeBase: null, policy: null, ...NOT_READ }
  const isNameKnown = ctx.settings.repoNames !== null || projectPolicy(ctx.rules, identity.project) === null
  const policy = isNameKnown ? rulesFor(ctx.rules, identity.project, ctx.settings) : null
  const read = await ctx.readGit(identity.worktreePath, policy?.base ?? '')
  if (read && 'configChanged' in read) return { git: null, gitProblem: read.configChanged, gitConfigChanged: true, mergeBase: null, policy, ...NOT_READ }
  if (!read) {
    const gitProblem = await gitFactProblem(ctx.deps.git, identity.worktreePath).catch(() => null)
    const folderGone = !ctx.deps.worktreeExists(identity.worktreePath)
    // Gone from the disk and from Orca's list too (a list that was read whole): removed on purpose, nothing is left to read.
    const listed = folderGone ? await orcaListsFolders(ctx) : null
    const unlisted = folderGone && listed !== null && !listed.has(canonicalPath(identity.worktreePath))
    return { git: null, ...(gitProblem ? { gitProblem: cleanText(gitProblem) } : {}), ...(folderGone ? { folderGone: true as const } : {}), ...(unlisted ? { worktreeUnlisted: true as const } : {}), mergeBase: null, policy, ...NOT_READ }
  }
  const { fact: git, mergeBase } = read
  // What somebody does in its worktree later is not the work of a session that is gone.
  if (!target.entry && record?.work && git.branch !== record.work.branch) return movedAway(ctx, identity, record, record.work, { git, policy, isNameKnown }, fresh)
  if (!isNameKnown) return withoutRules(ctx, target, record, git, 'the repositories could not be read, so whether the rules under this name are for this one is not known')
  // Before the rules are used or a forge is asked: another repository's CI proves nothing.
  const isElsewhere = pinProblemOf(policy, git)
  if (isElsewhere) return elsewhere(ctx, target, record, isElsewhere)
  if (!mayHaveWork(target, record, git, policy, ctx)) return { git, mergeBase, policy, ...NOT_READ }
  return readForge(ctx, identity, record, { git, mergeBase, policy }, fresh)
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

/** What holds a session of this one's worktree that Orca lists twice, or undefined. */
export const heldDoubleOf = ({ doubles, holds, rememberedHolds }: World, { place }: SessionEntry): DoubleHold | undefined => doubleHold(doubles, place, holds, rememberedHolds)

export function presentSession(entry: SessionEntry, world: World, memory: DriverMemory, ownerDraft: boolean | null, now: number): SessionFact & SiblingListing & CutMessage {
  const { identity, agent, terminal, updatedAt } = entry
  const permissionWait = identity.handle ? (world.waits?.get(identity.host === LOCAL_HOST ? identity.handle : `${identity.host}:${identity.handle}`) ?? null) : null
  const chat = identity.host === LOCAL_HOST ? world.chats?.get(identity.sessionId) : undefined
  const read = sessionFact(agent, terminal, { statusSince: now, permissionWait, ownerDraft, ...(chat ? { chat } : {}) })
  // Turn outcomes are events of this machine, keyed by its pane keys: a pane key of a host may equal one of them.
  const paneKey = identity.host === LOCAL_HOST ? identity.paneKey : undefined
  const message = field(agent, 'lastAssistantMessage')
  // Redacted whole and then cut: half a secret would no longer be recognised. What was kept of a chat has nothing to redact.
  const quotable = chat && 'message' in chat ? read.lastMessage : typeof message === 'string' ? cleanText(message).slice(-LAST_MESSAGE_MAX_CHARS) : ''
  // The outcome is of the turn before the one that runs now.
  if (paneKey && read.status === 'working') memory.turnOutcomes.delete(paneKey)
  const ended = paneKey ? memory.turnOutcomes.get(paneKey) : undefined
  const doubleHeld = heldDoubleOf(world, entry)
  const holding = world.busy.filter((b) => b.place === entry.place && b.agent !== agent)
  return { ...read, ...(chat ? { messageId: messageIdOf(agent) } : {}), quotable, statusSince: statusSince(memory, identity.key, read.status, updatedAt, now), ...(ended ? { lastTurnOutcome: ended.outcome, lastTurnEndedAt: ended.at } : {}), ...(holding.length > 0 ? { siblingBusy: true } : {}), ...(holding.some((b) => b.listedTwice) ? { siblingListedTwice: true as const } : {}), ...(doubleHeld ? { doubleHeld } : {}) }
}

/**
 * Whether the words of this session decide anything in this pass, and its conversation has more of them than the list: the
 * end of a chat's long message, or what the agent said before its last message. The conversation of a project or session the
 * owner keeps the driver out of is not read, and none is while nobody knows whom that is.
 */
function isChatToRead({ identity, entry, shadowedBy, noRepository }: Target, world: World, deps: FactDeps): boolean {
  // The conversation of a paired host's chat is read on that host, which is not asked: the listed message stands.
  if (!entry || entry.identity.host !== LOCAL_HOST || !readsConversation(entry.agent) || entry.hasRole || shadowedBy !== undefined || noRepository || excludedNow(deps, identity.project)) return false
  if (!knowsHolds(world)) return false
  const holds = world.holds ?? world.rememberedHolds
  const held = holds && holdFact(identity, holds)
  return !held?.projectPaused && !held?.agentPaused
}

/** Read the conversations of the targets into `world`, before any of them is judged: the whole messages of the chats, and the messages before the last one. */
export async function readChatMessages(deps: FactDeps, world: World, targets: readonly Target[], now: number): Promise<ChatReadCounts> {
  const agents = targets.flatMap((target) => (isChatToRead(target, world, deps) ? [target.entry?.agent] : []))
  const { chats, counts } = await readChats(deps.cli, agents, deps.memory.chats, now)
  world.chats = chats
  return counts
}

/** The conversation of this one session as Orca has it now, as before an action. */
export async function readChatNow({ cli, memory }: FactDeps, { identity, agent }: SessionEntry): Promise<World['chats']> {
  return identity.host === LOCAL_HOST && readsConversation(agent) ? new Map([[identity.sessionId, await readChatAgain(cli, agent, memory.chats)]]) : undefined
}

/** What `completeFacts` puts together. */
interface FactInput {
  ctx: FactContext
  world: World
  target: Target
  remote: RemoteFacts
  record: DriverRecord | null
  gateJob: GateJobLike | null
  ownerDraft?: boolean | null
  now: number
}

/** What is asked of a gate job here. */
interface GateJobLike {
  key: string
  tip: string
  advisory?: boolean
  identity: SessionIdentity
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

/**
 * When a part of the holds could not be read, those the driver remembers count for it, and what held the
 * session at the last pass still does, unless that source was read and says otherwise. Nothing is sent then.
 */
function carriedHolds(identity: SessionIdentity, record: DriverRecord | null, { rememberedHolds, holdsPartly }: World, deps: FactDeps): HoldFact {
  const remembered = rememberedHolds && holdFact(identity, rememberedHolds)
  const isPaused = remembered?.projectPaused || remembered?.agentPaused
  const unread = rememberedHolds && !holdsPartly ? rememberedHolds.unread : undefined
  const pausesRead = unread?.pauses === false
  const questionsRead = unread !== undefined && unread.questions !== 'all' && unread.questions.size === 0
  return {
    projectPaused: remembered?.projectPaused || (!isPaused && !pausesRead && record?.state === 'paused'),
    agentPaused: remembered?.agentPaused ?? false,
    projectExcluded: excludedNow(deps, identity.project),
    ownerQuestionOpen: remembered?.ownerQuestionOpen || (!questionsRead && record?.rule === 'owner-question')
  }
}

/** A worktree is held with the session in it that Orca lists twice: whose work it is cannot be told apart. */
const withDoubleHold = (holds: HoldFact, held: DoubleHold | undefined): HoldFact => ({
  ...holds,
  agentPaused: holds.agentPaused || held === 'paused',
  ownerQuestionOpen: holds.ownerQuestionOpen || held === 'owner-question'
})

/** Whether a pass can tell who is held. When it cannot, any session may be a paused one. */
export const knowsHolds = ({ holds, rememberedHolds, holdsPartly }: World): boolean => holds !== null || (rememberedHolds !== undefined && !holdsPartly)

/** The gate plan of the tip, with the advisory gates a run can settle now. */
function gatesFact({ ctx, target: { identity }, remote: { git, policy, mergeBase }, record, gateJob, now }: FactInput): GatesFact | null {
  if (!git) return null
  const gatesRunning = runningGates(gateJob, identity.key, git.tip)
  const receipts = record?.receipts ?? []
  const plan = planGates({ policy, approved: ctx.rulesApproved, tip: git.tip, mergeBase, now, receipts, running: gatesRunning === 'required' })
  const advisoryDue = ctx.rulesApproved ? runnableAdvisoryGates(policy, git.tip, receipts, { mergeBase, now }) : []
  return { ...plan, ...(advisoryDue.length > 0 ? { advisoryDue } : {}), ...(gatesRunning === 'advisory' ? { advisoryRunning: true } : {}), ...(gateJob && gatesRunning !== 'required' ? { slotHeldBy: sessionLabel(gateJob.identity) } : {}) }
}

/** What the gate job in flight is to this session: a run of its required gates on this tip, of its advisory ones, or nothing. */
function runningGates(job: GateJobLike | null, key: string, tip: string | undefined): 'required' | 'advisory' | null {
  if (job?.key !== key) return null
  if (job.advisory) return 'advisory'
  return job.tip === tip ? 'required' : null
}

/**
 * The whole set of facts, from what was read and the record as it is now. Synchronous, so that no
 * other write can come between this record and the decision made on it.
 */
export function completeFacts(input: FactInput): SessionFacts & PinFact {
  const { ctx, world, target, remote, record, ownerDraft = null, now } = input
  const { identity, entry } = target
  const { git, pr, prSource, prFailure, review, reviewSource } = remote
  const { gitConfigChanged } = ctx.deps.memory
  if (remote.gitConfigChanged) gitConfigChanged.add(identity.key)
  const files = (record?.work?.criteria ?? []).flatMap((c) => (c.kind === 'file-exists' && c.path ? [c.path] : []))
  return {
    observedAt: now,
    session: entry ? presentSession(entry, world, ctx.deps.memory, ownerDraft, now) : goneSession(identity, record, now),
    role: identity.host === LOCAL_HOST ? roleFact(identity, world.roles) : roleFact(identity, { ...world.roles, supervisorHandles: [], supervisorSessionIds: [], askSessions: [], briefingHandles: [], protectedSessions: undefined, besideSupervisor: undefined, ambiguousSessions: undefined }),
    holds: withDoubleHold(world.holds ? holdFact(identity, world.holds) : carriedHolds(identity, record, world, ctx.deps), entry ? heldDoubleOf(world, entry) : undefined),
    // This machine's boot and Orca start say nothing of another host's sessions: a turn there was not cut off by them.
    ...(identity.host === LOCAL_HOST ? { bootAt: ctx.bootAt } : {}),
    ...(identity.host === LOCAL_HOST && ctx.orcaStartedAt !== undefined ? { orcaStartedAt: ctx.orcaStartedAt } : {}),
    git,
    ...(remote.gitProblem ? { gitProblem: remote.gitProblem } : {}),
    ...(remote.folderGone ? { folderGone: true as const } : {}),
    ...(remote.worktreeUnlisted ? { worktreeUnlisted: true as const } : {}),
    ...(remote.pinProblem ? { pinProblem: remote.pinProblem } : {}),
    ...(gitConfigChanged.has(identity.key) ? { gitConfigChanged: true } : {}),
    pr,
    prSource,
    ...(prFailure ? { prFailure } : {}),
    review,
    reviewSource,
    gates: gatesFact(input),
    ...(target.retirementProblem ? { retirementProblem: target.retirementProblem } : {}),
    ...(target.worktreeGone ? { worktreeGone: true } : {}),
    ...(remote.worktreeOn !== undefined ? { worktreeOn: remote.worktreeOn } : {}),
    ...(target.noRepository ? { noRepository: true } : {}),
    files: record && remote.worktreeOn !== undefined ? lastSeenFiles(record) : files.length > 0 && identity.host === LOCAL_HOST ? (ctx.deps.readFiles ?? readFileFacts)(identity.worktreePath, files) : {}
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

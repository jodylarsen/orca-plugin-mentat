/**
 * Session facts of the driver (docs/session-driver.md §2): who a session is, what it is doing,
 * which role it has and what holds it back, taken from the JSON Orca returns.
 *
 * Fields read, as Orca CLI 1.4.324 returns them:
 * - `agent list`: orcaSessionId, kind, agent, state, mainAgentState, worktreeId, repo, paneKey,
 *   title, lastAssistantMessage, terminalHandle (live terminals only)
 * - `terminal list`: handle, tabId, leafId, worktreePath, connected, writable, verdict,
 *   agentIdentity, ptyId, incarnationId, orphaned, executionHostId
 * - `worktree ps --agent-wait`: worktrees[].agents[] with paneKey, address (the terminal handle, or
 *   `orca_session_id:<id>` for a chat) and agentWait: `{ source, since }` while the agent is parked
 *   on a prompt, null when Orca looked and found none, absent when it did not look
 * - `terminal read --screen`: terminal.source and terminal.draft
 * - `status`: runtime.runtimeId
 *
 * What was not read is `null` or `unknown`, never "none".
 */
import { holdName, terminalPaused } from './agent-pause'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isPausedWithCoordinator, type CoordinatorLinks, type Coordinators } from './coordinator-links'
import type { ChatRead } from './driver-chat-message'
import type { DoubleListing } from './driver-listed-twice'
import type { CutMessage, OwnStatus } from './session-driver-guards'
import { errorText } from './driver-scrub'
import type { HoldFact, RoleFact, SessionFact, SessionIdentity, TurnOutcome } from './driver-types'
import { findProjectName, slugProject } from './project-name'
import type { AgentState } from './agent-state'
import type { DecisionDraft } from './protocol'
import { deriveSessionState } from './session-states'
import type { BesideSupervisor, SupervisorFound, SupervisorUnknown } from './driver-supervisor'
import {
  TERMINAL_LIST_LIMIT,
  isProjectExcluded,
  ledgerWarning,
  readDecisionDrafts,
  readLedgerDetailed,
  type CliRunner,
  type SupervisorPaths
} from './supervisor-state'

/** An agent's last message is kept to this length. */
export const LAST_MESSAGE_MAX_CHARS = 2_000
/**
 * From this length on a chat's listed message may be only its start. `orca agent list` was seen to cut the
 * message of a chat at 200 characters, 199 when a space was last, without a mark; that of a terminal is whole.
 * An observation and no documented limit, so a little less counts too. Only `driver-chat-message.ts` proves one whole.
 */
const CHAT_MESSAGE_CUT_CHARS = 195
const REASON_MAX_CHARS = 200
/** An update time before this is not a time in ms (seconds, zero, a counter). */
const EARLIEST_SANE_MS = Date.UTC(2020, 0, 1)
const WORKTREE_PS_LIMIT = '2000'
const TERMINAL_HANDLE_PREFIX = 'term_'

type Json = Readonly<Record<string, unknown>>

function rec(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}
}

/** A non-empty string, or undefined. */
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function list(v: unknown): readonly unknown[] | null {
  return Array.isArray(v) ? v : null
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export function isChat(agent: Json): boolean {
  return agent.kind === 'chat'
}

function paneKeyOf(terminal: Json): string | undefined {
  const tab = str(terminal.tabId)
  const leaf = str(terminal.leafId)
  return tab && leaf ? `${tab}:${leaf}` : undefined
}

/** The terminal an agent runs in: by handle, else by pane. Chats have none. */
export function terminalOf(agent: unknown, terminals: readonly unknown[]): unknown | undefined {
  const a = rec(agent)
  if (isChat(a)) return undefined
  const handle = str(a.terminalHandle)
  const byHandle = handle ? terminals.find((t) => rec(t).handle === handle) : undefined
  if (byHandle) return byHandle
  const pane = str(a.paneKey)
  return pane ? terminals.find((t) => paneKeyOf(rec(t)) === pane) : undefined
}

/** `<repo>::<path>`; a folder workspace (`folder:<id>`) has neither part. */
function splitWorktreeId(worktreeId: string | undefined): { repo?: string; path?: string } {
  const at = worktreeId?.indexOf('::') ?? -1
  if (!worktreeId || at < 0) return {}
  return { repo: str(worktreeId.slice(0, at).split(/[\\/]/).at(-1)), path: str(worktreeId.slice(at + 2)) }
}

/** What a session is called, and by what it is reached. */
function namesOf(a: Json, handle: string | undefined): Pick<SessionIdentity, 'handle' | 'agent' | 'label' | 'paneKey'> {
  const agent = str(a.agent)
  const label = str(a.title) ?? str(a.workspace)
  const paneKey = str(a.paneKey)
  return { ...(handle ? { handle } : {}), ...(agent ? { agent } : {}), ...(label ? { label } : {}), ...(paneKey?.trim() ? { paneKey } : {}) }
}

/** How Orca addresses the session, or null when it has no address. */
export function addressOf({ kind, handle, sessionId }: SessionIdentity): string | null {
  if (kind === 'terminal') return handle || null
  return sessionId ? `orca_session_id:${sessionId}` : null
}

/**
 * Who a session is. Null when Orca gives no session ID (a terminal agent before its first report),
 * no worktree path or no project.
 */
export function sessionIdentity(agent: unknown, terminal: unknown | undefined, host: string): SessionIdentity | null {
  const a = rec(agent)
  const t = rec(terminal)
  const fromId = splitWorktreeId(str(a.worktreeId))
  const sessionId = str(a.orcaSessionId)
  const worktreePath = str(t.worktreePath) ?? fromId.path
  const project = (str(a.repo) ?? fromId.repo)?.toLowerCase()
  if (!sessionId || !worktreePath || !project) return null
  const handle = isChat(a) ? undefined : str(t.handle) ?? str(a.terminalHandle)
  return {
    key: `${host}:${sessionId}`,
    host,
    sessionId,
    kind: isChat(a) ? 'chat' : 'terminal',
    project,
    worktreePath,
    ...namesOf(a, handle)
  }
}

/**
 * Who a session is that Orca places in no repository (a folder, or nowhere). It has no work to drive,
 * only stops to count. Null when it has a repository or no session ID, and when only a part of the
 * answer is there: what is missing then is not known.
 */
export function folderSessionIdentity(agent: unknown, terminal: unknown | undefined, host: string): SessionIdentity | null {
  const a = rec(agent)
  const sessionId = str(a.orcaSessionId)
  const { repo, path } = splitWorktreeId(str(a.worktreeId))
  if (!sessionId || str(a.repo) || repo || path) return null
  const handle = isChat(a) ? undefined : str(rec(terminal).handle) ?? str(a.terminalHandle)
  return { key: `${host}:${sessionId}`, host, sessionId, kind: isChat(a) ? 'chat' : 'terminal', project: '', worktreePath: '', ...namesOf(a, handle) }
}

/**
 * A pane match can find a session for display even after the agent exits to a shell. Direct
 * input needs positive evidence of the live agent and the same terminal process on both reads.
 */
export function promptBinding(agent: unknown, terminal: unknown): { ptyId: string; incarnation: string } | undefined {
  const a = rec(agent)
  const t = rec(terminal)
  if (a.kind !== 'terminal' || !str(a.terminalHandle) || a.terminalHandle !== t.handle ||
      !str(a.paneKey) || a.paneKey !== paneKeyOf(t) || !str(a.agent) || a.agent !== t.agentIdentity ||
      t.orphaned !== false || t.verdict !== 'live' || !isReachable(a, t) || t.executionHostId !== 'local') return undefined
  const ptyId = str(t.ptyId)
  const incarnation = str(t.incarnationId)
  return ptyId && incarnation ? { ptyId, incarnation } : undefined
}

/** The worktree an agent row is in, also when it has no session ID yet. */
export function agentWorktree(agent: unknown, terminal: unknown | undefined): string | undefined {
  return str(rec(terminal).worktreePath) ?? splitWorktreeId(str(rec(agent).worktreeId)).path
}

// ---------------------------------------------------------------------------
// Session fact
// ---------------------------------------------------------------------------

export interface SessionSignals {
  statusSince: number
  permissionWait: boolean | null
  ownerDraft: boolean | null
  lastTurnOutcome?: TurnOutcome
  /** What was read of the session's conversation: a chat's whole message when the list may have only its start, and the messages before the last one. */
  chat?: ChatRead
}

/** Statuses that hold for the whole session even when the main agent itself is idle or working. */
const NEEDS_ATTENTION: ReadonlySet<string> = new Set(['waiting', 'blocked', 'error'])

/** Orca's `workingMode` for a session whose main agent is idle behind a background loop. */
const MONITORING_MODE = 'monitoring'

/**
 * The raw state the status is derived from. A session Orca reports as working is working, also when
 * its main agent has ended its turn: background agents may still run. Only in monitoring mode does
 * the main agent's state decide, and never over a `state` that needs a person or failed.
 */
function effectiveRawState(agent: Json): string | undefined {
  const state = str(agent.state)
  const mainDecides = agent.workingMode === MONITORING_MODE && !NEEDS_ATTENTION.has(deriveSessionState(state))
  return mainDecides ? str(agent.mainAgentState) ?? state : state
}

function isReachable(agent: Json, terminal: unknown | undefined): boolean {
  if (isChat(agent)) return true
  const t = rec(terminal)
  return t.connected === true && t.writable === true && t.verdict !== 'exited'
}

/** Orca's own status of a session, whatever its last message says. */
export const ownStateOf = (agent: unknown): AgentState => deriveSessionState(effectiveRawState(rec(agent)))

export type AgentStatus = Pick<SessionFact, 'status'> & OwnStatus

/** The status with this last message, which can turn Orca's own into another one. */
export function statusFrom(agent: unknown, message: string): AgentStatus {
  const status = deriveSessionState(effectiveRawState(rec(agent)), message)
  const ownStatus = ownStateOf(agent)
  return { status, ...(status === 'blocked' && ownStatus !== 'blocked' ? { ownStatus } : {}) }
}

/** Whether Orca lists perhaps only the start of this session's last message. */
export function chatMayBeCut(agent: unknown): boolean {
  const a = rec(agent)
  return isChat(a) && (str(a.lastAssistantMessage) ?? '').length >= CHAT_MESSAGE_CUT_CHARS
}

/** The last message: as listed, or as read whole from the conversation of a chat. With it the agent's messages before it, when the conversation gave them. */
function messageOf(a: Json, chat: ChatRead | undefined): Pick<SessionFact, 'status' | 'lastMessage' | 'earlierMessages'> & OwnStatus & CutMessage {
  const listed = str(a.lastAssistantMessage) ?? ''
  const isCut = chatMayBeCut(a)
  const before = chat && 'earlier' in chat ? { earlierMessages: chat.earlier } : {}
  if (isCut && chat && 'message' in chat) {
    const { tail: lastMessage, ...status } = chat.message
    return { ...status, lastMessage, ...before }
  }
  return { ...statusFrom(a, listed), lastMessage: listed.slice(-LAST_MESSAGE_MAX_CHARS), ...(isCut ? { messageMayBeCut: true as const, ...(chat && 'problem' in chat ? { messageProblem: chat.problem } : {}) } : before) }
}

/** What a session is doing. The end of a long last message is kept, as that is where an agent asks. */
export function sessionFact(agent: unknown, terminal: unknown | undefined, signals: SessionSignals): SessionFact & OwnStatus & CutMessage {
  const a = rec(agent)
  return {
    present: true,
    kind: isChat(a) ? 'chat' : 'terminal',
    rawState: (str(a.state) ?? '').toLowerCase(),
    ...messageOf(a, signals.chat),
    statusSince: signals.statusSince,
    reachable: isReachable(a, terminal),
    permissionWait: signals.permissionWait,
    ownerDraft: signals.ownerDraft,
    ...(signals.lastTurnOutcome ? { lastTurnOutcome: signals.lastTurnOutcome } : {})
  }
}

// ---------------------------------------------------------------------------
// Roles and holds
// ---------------------------------------------------------------------------

/** A role the driver never touches. */
export type ProtectedRole = 'supervisor' | 'question' | 'briefing'

/** Where roles are read from. `null`: could not be read. */
export interface RoleSources {
  supervisorHandles: readonly string[] | null
  supervisorSessionIds?: readonly string[]
  askSessions: readonly string[] | null
  briefingHandles: readonly string[] | null
  /** Treat "no supervisor is known at all" as not known, rather than as there being none. */
  requireSupervisor?: boolean
  /**
   * Roles by Orca session ID, which stays when the handle changes: what the sources say now and
   * what they said before. Null: not known, so no session may be driven. Absent: no memory is
   * wired, and only the handles protect a session.
   */
  protectedSessions?: ReadonlyMap<string, ProtectedRole> | null
  /** Sessions Orca listed twice with different facts: which handle is theirs is not known, so neither is their role. */
  ambiguousSessions?: ReadonlySet<string>
  /** Session IDs of everybody in the supervisor's worktree, whichever of them is the supervisor. */
  besideSupervisor?: ReadonlySet<string>
  /** Why `supervisorHandles` is null. */
  supervisorProblem?: string
}

export function roleFact(identity: SessionIdentity, sources: RoleSources): RoleFact & BesideSupervisor {
  const { supervisorHandles, supervisorSessionIds = [], askSessions, briefingHandles, requireSupervisor = false, protectedSessions } = sources
  const holdsHandle = (handles: readonly string[] | null): boolean => identity.handle !== undefined && (handles ?? []).includes(identity.handle)
  const remembered = protectedSessions?.get(identity.sessionId)
  const noSupervisorKnown = (supervisorHandles ?? []).length === 0 && supervisorSessionIds.length === 0
  const unread = [supervisorHandles, askSessions, briefingHandles, protectedSessions].includes(null) || sources.ambiguousSessions?.has(identity.sessionId) === true
  const isSupervisor = holdsHandle(supervisorHandles) || supervisorSessionIds.includes(identity.sessionId) || remembered === 'supervisor'
  const isBeside = !isSupervisor && sources.besideSupervisor?.has(identity.sessionId) === true
  return {
    supervisor: isSupervisor || isBeside,
    ...(isBeside ? { besideSupervisor: true as const } : {}),
    question: holdsHandle(askSessions) || remembered === 'question',
    briefing: holdsHandle(briefingHandles) || remembered === 'briefing',
    unknown: unread || (requireSupervisor && noSupervisorKnown)
  }
}

export interface HoldSources {
  pausedProjects: ReadonlySet<string>
  pausedAgents: ReadonlySet<string>
  excluded: (project: string) => boolean
  openQuestionHandles: ReadonlySet<string>
  /** Orca session IDs that holds were made for: held as well as everybody under the names in the sets above. */
  heldSessions?: { paused: ReadonlySet<string>; asked: ReadonlySet<string> }
  /** The open questions behind `openQuestionHandles`, each by itself: one terminal can have several. */
  openQuestions?: readonly OpenQuestion[]
  /** Whose workers there are, as Orca or the memory has it: a worker is paused with its coordinator. */
  coordinators?: Coordinators
  /** What could not be read, so that the sets above say nothing of it. Absent when everything was. */
  unread?: { pauses: boolean; /** The projects whose questions are not known. */ questions: ReadonlySet<string> | 'all' }
}

/**
 * `remembered`: when a part of the holds cannot be read, what was read, and for the rest what the driver
 * remembers. `partly`: it does not remember that whole, so a session that is not in it may be held.
 */
export type HoldsRead = { sources: HoldSources } | { error: string; remembered?: HoldSources; partly?: true }

export interface OpenQuestion {
  /** Names the question, whatever session has its handle now. */
  key: string
  handle: string
}

const isExcludedProject = (project: string, { excluded }: HoldSources): boolean => [project, slugProject(project)].some((name) => excluded(name))

/** Whether the session at `handle` is paused with its coordinator. The mind map goes by this too. */
export function isPausedAsWorker(handle: string | undefined, sources: HoldSources): boolean {
  if (handle === undefined || !sources.coordinators) return false
  // An excluded project is not supervised, so a pause of it says nothing.
  const isPausedProject = (project: string): boolean => findProjectName(sources.pausedProjects, project) !== undefined && !isExcludedProject(project, sources)
  // Orchestration gives only the terminal UUID, including when the coordinator is on a paired host.
  return isPausedWithCoordinator(handle, sources.coordinators, (c) => terminalPaused(sources.pausedAgents, c.handle) || c.projects.some(isPausedProject))
}

/**
 * What holds a session back. A project is paused or excluded under any spelling of its name. The panel pauses a session by its terminal handle, or
 * by its node ID (`agent:<host>:<pane>`) when it has none. Either that name or the session's ID is
 * enough: a session is never let go because the hold is also known to be another's. A worker is paused with its coordinator.
 */
export function holdFact(identity: SessionIdentity, sources: HoldSources): HoldFact {
  const id = holdName(identity.host, identity.sessionId)
  const handle = identity.handle && holdName(identity.host, identity.handle)
  // Explicit pauses and owner questions may already be stored under the Orca terminal UUID.
  // Only host-scoped bindings can follow a paired session across reconnects.
  const pane = identity.paneKey ?? identity.sessionId
  const pauseKeys = [identity.handle, handle, `agent:${identity.host}:${pane}`, identity.hostLabel && `agent:${identity.hostLabel}:${pane}`]
  return {
    projectPaused: findProjectName(sources.pausedProjects, identity.project) !== undefined,
    agentPaused: sources.heldSessions?.paused.has(id) === true || pauseKeys.some((k) => k !== undefined && sources.pausedAgents.has(k)) || isPausedAsWorker(identity.handle, sources),
    projectExcluded: isExcludedProject(identity.project, sources),
    ownerQuestionOpen: sources.heldSessions?.asked.has(id) === true || [identity.handle, handle].some((key) => key !== undefined && sources.openQuestionHandles.has(key))
  }
}

/** Why the owner's holds keep a session back; null when none does. Every hold of `HoldFact` is in it, for a check that has no other rules. */
export function holdReason({ projectPaused, agentPaused, projectExcluded, ownerQuestionOpen }: HoldFact): string | null {
  if (projectPaused || agentPaused) return `the ${projectPaused ? 'project' : 'session'} is paused`
  if (projectExcluded) return 'the project is excluded'
  return ownerQuestionOpen ? 'an owner question from this session is open' : null
}

/** A project's owner questions without an answer. `error`: they could not be read, and `drafts` says nothing. */
export interface OpenDrafts {
  project: string
  drafts: readonly DecisionDraft[]
  error?: string
}

/** The terminals of the sessions that raised these questions. The caller must check for an `error` first. */
export function openQuestionHandles(open: readonly OpenDrafts[]): Set<string> {
  return new Set(openQuestions(open).map((q) => q.handle))
}

export const openQuestions = (open: readonly OpenDrafts[]): OpenQuestion[] =>
  open.flatMap(({ project, drafts }) => drafts.flatMap(({ id, terminal }) => (str(terminal) ? [{ key: JSON.stringify([project, String(id), terminal]), handle: String(terminal) }] : [])))

/** A part of the key of an `OpenQuestion`; undefined for any other text. */
function questionPart(key: string, index: number): string | undefined {
  try {
    const parts: unknown = JSON.parse(key)
    return Array.isArray(parts) ? str(parts[index]) : undefined
  } catch {
    // Not a key made above: it names nothing.
    return undefined
  }
}

export const questionProject = (key: string): string | undefined => questionPart(key, 0)
export const questionHandle = (key: string): string | undefined => questionPart(key, 2)

/**
 * Every decision draft the owner has not answered. One that was handed to a session (`sent`) is
 * still open: that only says who asks. `getBriefingStatuses` leaves those out of `pendingDrafts`.
 */
export function readOpenDrafts(paths: SupervisorPaths, excludedProjects?: string): OpenDrafts[] {
  const projects = (readTextIfPresent(path.join(paths.plansDir, 'projects')) ?? '').split(/\s+/).filter((p) => /^[a-z0-9-]+$/.test(p))
  const ledger = readLedgerDetailed(paths)
  const ledgerError = ledgerWarning(ledger)
  return projects
    .filter((project) => !isProjectExcluded(project, excludedProjects))
    .map((project) => {
      const { drafts, error: draftError } = readDecisionDrafts(paths, project)
      const answered = new Set(ledger.events.filter((e) => e.project === project && e.kind === 'answer').flatMap((e) => (e.ids ?? []).map(String)))
      const error = [draftError, ledgerError].filter(Boolean).join('; ')
      return { project, drafts: drafts.filter((d) => !answered.has(String(d.id))), ...(error ? { error } : {}) }
    })
}

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------

/**
 * When a session entered its status, carried from pass to pass. A session first seen takes Orca's
 * own update time when that is a sane past time, else now.
 */
export function statusSinceFor(previous: { status: string; since: number } | undefined, status: string, updatedAt: number | undefined, now: number): number {
  if (previous) return previous.status === status ? previous.since : now
  return updatedAt !== undefined && updatedAt >= EARLIEST_SANE_MS && updatedAt <= now ? updatedAt : now
}

const MAX_SESSION_TIMES = 2_000

/**
 * Keeps a memory of session times (or anything else by session or pane key) from growing without
 * end: drops the keys not in `present`, which must come from a complete list, then those set first.
 * Changes `memory` itself, which lives as long as the driver.
 */
export function pruneSessionTimes(memory: Map<string, unknown>, present: ReadonlySet<string>, limit: number = MAX_SESSION_TIMES): void {
  for (const key of [...memory.keys()]) if (!present.has(key)) memory.delete(key)
  for (const key of [...memory.keys()].slice(0, Math.max(0, memory.size - limit))) memory.delete(key)
}

/** When this machine booted, from the current time and `os.uptime()`. */
export function bootTimeMs(now: number, uptimeSeconds: number): number {
  return now - uptimeSeconds * 1000
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------

export function reasonOf(what: string, err: unknown): string {
  // Redacted before it is cut to length.
  return `${what}: ${errorText(err).replace(/\s+/g, ' ').trim()}`.slice(0, REASON_MAX_CHARS)
}

/** One complete list from Orca, or why it cannot be used. */
export async function readList(cli: CliRunner, args: string[], key: string): Promise<{ ok: true; items: unknown[] } | { ok: false; reason: string }> {
  const what = args.slice(0, 2).join(' ')
  try {
    const res = rec(await cli(args))
    const items = list(res[key])
    if (!items) return { ok: false, reason: `${what}: no ${key} in the answer` }
    const short = typeof res.totalCount === 'number' && res.totalCount > items.length
    return res.truncated === true || short ? { ok: false, reason: `${what}: the list is truncated` } : { ok: true, items: [...items] }
  } catch (err: unknown) {
    return { ok: false, reason: reasonOf(what, err) }
  }
}

/** What a session is doing. Left out of a session whose rows disagree, so that its status is unknown. */
const ACTIVITY_FIELDS: ReadonlySet<string> = new Set(['state', 'mainAgentState', 'workingMode', 'lastAssistantMessage', 'updatedAt'])

/** What all rows of one session agree on, without its activity. */
function agreedRow(rows: readonly Json[]): Json {
  return Object.fromEntries(Object.entries(rows[0]).filter(([key, value]) => !ACTIVITY_FIELDS.has(key) && rows.every((r) => isDeepStrictEqual(r[key], value))))
}

/** One row for each session: equal rows are one, and rows that disagree leave only what they agree on. */
function uniqueSessions(agents: readonly unknown[]): { agents: unknown[]; doubles: DoubleListing[] } {
  const groups = new Map<unknown, Json[]>()
  for (const agent of agents) {
    const row = rec(agent)
    const id = str(row.orcaSessionId)
    // A row without an ID is nobody's double: it stands by itself.
    const key = id ? JSON.stringify([row.hostId ?? 'local', id]) : agent
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const all = [...groups.values()].map((rows): DoubleListing => (rows.every((r) => isDeepStrictEqual(r, rows[0])) ? { agent: rows[0], rows: [rows[0]] } : { agent: agreedRow(rows), rows }))
  return { agents: all.map(({ agent }) => agent), doubles: all.filter(({ rows }) => rows.length > 1) }
}

/** Every agent and terminal of this machine's Orca. Not ok when either list failed or is incomplete: the pass then does nothing. A session listed twice with different facts is in `ambiguous`, and with all its rows in `doubles`. */
export async function listSessions(
  cli: CliRunner
): Promise<{ ok: true; agents: unknown[]; terminals: unknown[]; ambiguous?: ReadonlySet<string>; doubles?: readonly DoubleListing[] } | { ok: false; reason: string }> {
  const [agents, terminals] = await Promise.all([
    readList(cli, ['agent', 'list', '--environment', 'local'], 'agents'),
    readList(cli, ['terminal', 'list', '--environment', 'local', '--limit', String(TERMINAL_LIST_LIMIT)], 'terminals')
  ])
  if (!agents.ok) return agents
  if (!terminals.ok) return terminals
  const unique = uniqueSessions(agents.items)
  const ambiguous = new Set(unique.doubles.flatMap(({ agent }) => str(rec(agent).orcaSessionId) ?? []))
  return { ok: true, agents: unique.agents, terminals: terminals.items, ...(ambiguous.size > 0 ? { ambiguous, doubles: unique.doubles } : {}) }
}

/** `true` or `false` where Orca gave a verdict, undefined where it did not look. */
function waitVerdict(row: Json): boolean | undefined {
  if (row.agentWait === null) return false
  return typeof row.agentWait === 'object' ? true : undefined
}

/**
 * Whether each terminal's agent is parked on a prompt only a person may answer, by handle. Null when
 * the call failed or its list is incomplete. A handle missing from the map was not looked at. Rows carry their handle in
 * `address`; pass the terminals of the same pass to join by pane as well.
 */
export async function readPermissionWaits(
  cli: CliRunner,
  terminals: readonly unknown[] = [],
  environment = 'local',
  /** Asked with the answer's `hostScope`; a reason says the answer does not cover the host, and nothing was looked at everywhere. */
  scopeProblem?: (scope: unknown) => string | null
): Promise<Map<string, boolean> | null> {
  let scope: unknown
  const seeing: CliRunner = async (args, options) => {
    const answer = await cli(args, options)
    scope = rec(answer).hostScope
    return answer
  }
  const read = await readList(seeing, ['worktree', 'ps', '--environment', environment, '--agent-wait', '--limit', WORKTREE_PS_LIMIT], 'worktrees')
  // Not looked at everywhere, which is what null says.
  if (!read.ok || scopeProblem?.(scope)) return null
  const waits = new Map<string, boolean>()
  // On a paired host the rows of hosts that host paired itself are not its sessions.
  const ownRow = (row: Record<string, unknown>): boolean => environment === 'local' || row.hostId === undefined || row.hostId === null || row.hostId === 'local'
  for (const row of read.items.map(rec).filter(ownRow).flatMap((w) => list(w.agents) ?? []).map(rec).filter(ownRow)) {
    const address = str(row.address)
    const handle = str(rec(terminalOf(row, terminals)).handle) ?? (address?.startsWith(TERMINAL_HANDLE_PREFIX) ? address : undefined)
    const verdict = waitVerdict(row)
    if (handle && verdict !== undefined) waits.set(handle, verdict || waits.get(handle) === true)
  }
  return waits
}

/**
 * Whether the owner has unsent text in a terminal's composer. Orca adds `draft` only when it finds
 * text, and only to a read of the rendered screen, so "no" needs `source: 'screen'`. Null when the
 * call failed, the screen could not be rendered, or there is no handle (a chat).
 */
export async function readOwnerDraft(cli: CliRunner, handle: string, environment = 'local'): Promise<boolean | null> {
  if (!handle) return null
  try {
    const terminal = rec(rec(await cli(['terminal', 'read', '--environment', environment, '--terminal', handle, '--screen', '--limit', '1'])).terminal)
    if (str(terminal.draft)) return true
    return terminal.source === 'screen' ? false : null
  } catch {
    // Not known, which is what null says.
    return null
  }
}

/** Orca's runtime ID, which is new each time the app starts. Null when it cannot be read. */
export async function orcaRuntimeId(cli: CliRunner): Promise<string | null> {
  try {
    return str(rec(rec(await cli(['status', '--environment', 'local'])).runtime).runtimeId) ?? null
  } catch {
    // Not known, which is what null says.
    return null
  }
}

// ---------------------------------------------------------------------------
// Strict readers of Mentat's own records
// ---------------------------------------------------------------------------

function errorCode(err: unknown): unknown {
  return rec(err).code
}

/** A file's text, or null when it does not exist. Any other failure is thrown. */
export function readTextIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return null
    throw err
  }
}

export interface RoleSourceDeps {
  /** The supervisor among the listed sessions. `taken`: the handles of question and briefing sessions. */
  findSupervisor: (lists: SessionLists, taken: ReadonlySet<string>) => Promise<SupervisorFound | SupervisorUnknown>
  /** Text of `ask-sessions.json`, or null when there is no such file: `() => readTextIfPresent(paths.askSessionsPath)`. */
  readAskSessions: () => string | null
  /** The briefing runner's record as stored (`briefing.ledger`); nothing when none was stored yet. */
  readBriefingRecord: () => Promise<unknown>
  /** What keeps a role when a handle changes or a record forgets a session. Pass the session lists along with it. */
  protectedMemory?: ProtectedMemory
}

/** The strings of a list, or null when it is not a list of non-empty strings only. */
function handleList(v: unknown): string[] | null {
  const items = list(v)?.map(str)
  return items?.every((h) => h !== undefined) ? items : null
}

function parseAskSessions(text: string | null): string[] | null {
  return text === null ? [] : handleList(JSON.parse(text))
}

function parseBriefingHandles(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return []
  const sessions = rec(raw).sessions
  if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) return null
  const lists = Object.values(sessions).map(handleList)
  return lists.every((l) => l !== null) ? [...new Set(lists.flat())] : null
}

/** Null for a source whose read throws, so it is never taken as an empty list. */
async function orNull<T>(read: () => T | Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

/** What `listSessions` read, as far as roles need it. */
export interface SessionLists {
  /** Additional names to bind to holds. Paired sessions are never local agent or terminal rows. */
  paired?: readonly Pick<SessionIdentity, 'key' | 'host' | 'hostLabel' | 'sessionId' | 'paneKey' | 'handle'>[]
  agents: readonly unknown[]
  terminals: readonly unknown[]
  ambiguous?: ReadonlySet<string>
  /** Whose workers there are; null when Orca did not say. Absent when nobody asked, because nothing is paused. */
  coordinators?: CoordinatorLinks | null
  /** The rows of the sessions in `ambiguous`, of which `agents` has only what they agree on. */
  doubles?: readonly DoubleListing[]
}

/** The sessions the handles in `sources` belong to now, with their role. */
function rolesByListing({ agents, terminals }: SessionLists, sources: RoleSources): Map<string, ProtectedRole> {
  const byRole: Array<[ProtectedRole, readonly string[] | null]> = [
    ['supervisor', sources.supervisorHandles],
    ['question', sources.askSessions],
    ['briefing', sources.briefingHandles]
  ]
  const entries = agents.map(rec).flatMap((agent): Array<[string, ProtectedRole]> => {
    const sessionId = str(agent.orcaSessionId)
    const handles = [str(rec(terminalOf(agent, terminals)).handle), str(agent.terminalHandle)]
    const role = byRole.find(([, known]) => handles.some((h) => h !== undefined && known?.includes(h)))?.[0]
    return sessionId && role ? [[sessionId, role]] : []
  })
  return new Map(entries)
}

/** Adds the roles seen now to the memory and gives both. Throws when the memory cannot be read or written. */
function rememberRoles(memory: ProtectedMemory, lists: SessionLists, now: ReadonlyMap<string, ProtectedRole>): Map<string, ProtectedRole> {
  memory.noteListed(new Set(lists.agents.flatMap((a) => str(rec(a).orcaSessionId) ?? [])))
  const known = memory.readProtected()
  for (const [sessionId, role] of now) if (!known.has(sessionId)) memory.rememberProtected(sessionId, role)
  return new Map([...now, ...known])
}

/**
 * Where every role is read from. A source that cannot be read, or holds something else than handles,
 * is null. With `lists` the supervisor's session ID is given too, and with a memory every session
 * once seen with a role. A memory without the lists could miss a new session, so it counts as unread.
 */
export async function collectRoleSources(deps: RoleSourceDeps, lists?: SessionLists): Promise<RoleSources> {
  const [askSessions, briefingHandles] = await Promise.all([
    orNull(() => parseAskSessions(deps.readAskSessions())),
    orNull(async () => parseBriefingHandles(await deps.readBriefingRecord()))
  ])
  const taken = new Set([...(askSessions ?? []), ...(briefingHandles ?? [])])
  const supervisor = await deps.findSupervisor(lists ?? { agents: [], terminals: [] }, taken).catch((err: unknown) => ({ problem: errorText(err) }))
  const who = 'problem' in supervisor ? { supervisorHandles: null, supervisorProblem: supervisor.problem } : { supervisorHandles: supervisor.handles, ...(supervisor.sessionsThere.size > 0 ? { besideSupervisor: supervisor.sessionsThere } : {}) }
  const sources: RoleSources = { ...who, askSessions, briefingHandles }
  const seen = lists ? rolesByListing(lists, sources) : null
  const { protectedMemory: memory } = deps
  return {
    ...sources,
    ...(seen ? { supervisorSessionIds: [...seen].filter(([, role]) => role === 'supervisor').map(([id]) => id) } : {}),
    ...(lists?.ambiguous ? { ambiguousSessions: lists.ambiguous } : {}),
    ...(memory ? { protectedSessions: seen && lists ? await orNull(() => rememberRoles(memory, lists, seen)) : null } : {})
  }
}

/** Remembers which sessions were seen with a role. Every method throws when the store fails. */
export interface ProtectedMemory {
  readProtected: () => ReadonlyMap<string, ProtectedRole>
  rememberProtected: (sessionId: string, role: ProtectedRole) => void
  /** Told which sessions Orca lists, from a complete list only: the others are forgotten after a while. */
  noteListed: (sessionIds: ReadonlySet<string>) => void
}

export interface ProtectedStore {
  /** The stored text; null when nothing was stored yet: `() => readTextIfPresent(file)`. */
  read: () => string | null
  /** Must replace the text whole (temporary file, then rename). */
  write: (text: string) => void
  now: () => number
}

/** A session Orca no longer lists keeps its role this long: a resumed session comes back with its ID. */
const PROTECTED_KEEP_MS = 30 * 24 * 60 * 60_000
/** How far behind the stored "last listed" time may be, so that not every pass writes. */
const PROTECTED_REFRESH_MS = 60 * 60_000
const PROTECTED_LIMIT = 2_000
const PROTECTED_SCHEMA = 1
const PROTECTED_ROLES: ReadonlySet<unknown> = new Set<ProtectedRole>(['supervisor', 'question', 'briefing'])

type ProtectedEntries = ReadonlyArray<readonly [string, { role: ProtectedRole; seenAt: number }]>

function parseProtected(text: string | null): ProtectedEntries {
  if (text === null) return []
  const raw = rec(JSON.parse(text))
  const { sessions } = raw
  if (raw.schema !== PROTECTED_SCHEMA || sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) throw new Error('not a list of protected sessions')
  return Object.entries(sessions).map(([id, value]) => {
    const { role, seenAt } = rec(value)
    if (!PROTECTED_ROLES.has(role) || typeof seenAt !== 'number') throw new Error('a protected session has no role or time')
    return [id, { role: role as ProtectedRole, seenAt }] as const
  })
}

/**
 * The memory over one stored text, read each time so that it outlives a reload and another window's
 * writes are seen. At `limit` sessions the longest unlisted make room; when all are still listed,
 * remembering throws, and the roles are then unknown rather than forgotten.
 */
export function createProtectedMemory(store: ProtectedStore, limit: number = PROTECTED_LIMIT): ProtectedMemory {
  const load = (): ProtectedEntries => parseProtected(store.read())
  const save = (entries: ProtectedEntries): void => store.write(`${JSON.stringify({ schema: PROTECTED_SCHEMA, sessions: Object.fromEntries(entries) })}\n`)
  return {
    readProtected: () => new Map(load().map(([id, { role }]) => [id, role])),
    rememberProtected: (sessionId, role) => {
      const now = store.now()
      const others = load().filter(([id]) => id !== sessionId)
      const excess = Math.max(0, others.length + 1 - limit)
      const unlisted = others.filter(([, e]) => now - e.seenAt > 2 * PROTECTED_REFRESH_MS).sort(([, a], [, b]) => a.seenAt - b.seenAt)
      if (unlisted.length < excess) throw new Error(`more than ${limit} sessions have a role`)
      const dropped = new Set(unlisted.slice(0, excess).map(([id]) => id))
      save([...others.filter(([id]) => !dropped.has(id)), [sessionId, { role, seenAt: now }]])
    },
    noteListed: (sessionIds) => {
      const now = store.now()
      const entries = load()
      const isStale = ([id, e]: ProtectedEntries[number]): boolean => (sessionIds.has(id) ? now - e.seenAt > PROTECTED_REFRESH_MS : now - e.seenAt > PROTECTED_KEEP_MS)
      if (!entries.some(isStale)) return
      save(entries.flatMap((entry) => (!isStale(entry) ? [entry] : sessionIds.has(entry[0]) ? [[entry[0], { ...entry[1], seenAt: now }] as const] : [])))
    }
  }
}

// ---------------------------------------------------------------------------
// Deliverable files
// ---------------------------------------------------------------------------

export interface FileReader {
  realpath: (file: string) => string
  stat: (file: string) => { isFile(): boolean; size: number }
}

const nodeFileReader: FileReader = { realpath: (file) => fs.realpathSync(file), stat: (file) => fs.statSync(file) }
const MISSING_CODES: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR'])

/** Relative on every system, and without a step up. */
function isPlainRelative(file: string): boolean {
  return file !== '' && !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file) && !/^[A-Za-z]:/.test(file) && !file.split(/[\\/]/).includes('..')
}

function isInside(root: string, file: string): boolean {
  const rel = path.relative(root, file)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Undefined when the file could not be looked at. */
function isDeliverable(root: string, worktreePath: string, file: string, reader: FileReader): boolean | undefined {
  try {
    const real = reader.realpath(path.join(worktreePath, file))
    if (!isInside(root, real)) return false
    const stat = reader.stat(real)
    return stat.isFile() && stat.size > 0
  } catch (err: unknown) {
    return MISSING_CODES.has(errorCode(err)) ? false : undefined
  }
}

/**
 * Whether each path is a non-empty regular file inside the worktree, links followed. An absolute
 * path, one with `..` and one that leads outside are false. A path that could not be looked at is
 * left out, as is every path of a worktree that is itself not there.
 */
export function readFileFacts(worktreePath: string, paths: readonly string[], reader: FileReader = nodeFileReader): Record<string, boolean> {
  let root: string | null = null
  try {
    root = reader.realpath(worktreePath)
  } catch {
    // No worktree to look in: the paths below stay out of the result.
  }
  const looked = paths.map((file): [string, boolean | undefined] => {
    if (!isPlainRelative(file)) return [file, false]
    return [file, root === null ? undefined : isDeliverable(root, worktreePath, file, reader)]
  })
  return Object.fromEntries(looked.filter((entry): entry is [string, boolean] => entry[1] !== undefined))
}

// ---------------------------------------------------------------------------
// Turn outcomes
// ---------------------------------------------------------------------------

// Keyed by TurnOutcome so the compiler rejects a missing or an invented one.
const TURN_OUTCOMES: Record<TurnOutcome, true> = {
  success: true,
  failure: true,
  cancellation: true,
  superseded: true,
  interruption: true,
  unconfirmed: true
}

function isTurnOutcome(v: unknown): v is TurnOutcome {
  return typeof v === 'string' && Object.hasOwn(TURN_OUTCOMES, v)
}

export interface TurnOutcomeEvent {
  /** Equal to `SessionIdentity.paneKey`: the key to join by. */
  paneKey: string
  /** The agent tool's own session ID (what `agent.resume` takes). It is NOT Orca's `orcaSessionId`. */
  sessionId?: string
  outcome: TurnOutcome
}

/**
 * How a turn ended, from an `agent.status.changed` event (field names from Orca's plugin types).
 * Null when the event carries no known outcome, as while the agent works.
 */
export function turnOutcomeFromEvent(payload: unknown): TurnOutcomeEvent | null {
  const event = rec(payload)
  const outcome = rec(event.mainAgent).outcome
  const paneKey = str(event.paneKey)
  const sessionId = str(event.sessionId)
  return paneKey && isTurnOutcome(outcome) ? { paneKey, outcome, ...(sessionId ? { sessionId } : {}) } : null
}

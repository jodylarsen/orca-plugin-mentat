/**
 * Which session is the supervisor, for the session driver (docs/session-driver.md section 2). It is
 * worked out in every pass from that pass's own lists, with the functions the wake uses, so that the
 * session of a newly picked target is protected before any wake has found it, also with the clock off.
 */
import { agentWorktree, readList, terminalOf, type SessionLists } from './driver-facts'
import { canonicalPath } from './driver-place'
import { MENTAT_WORKTREE_NAME, findMentatWorktree, findTargetProject, parseSupervisorTarget, pickWorktreeSession } from './supervisor-target'
import { TERMINAL_LIST_LIMIT, type CliRunner } from './supervisor-state'
import { identityOf, resolveSessionHandle, type SessionIdentityRecord } from './supervisor-handle'

type Row = Record<string, unknown>

export interface SupervisorQuery {
  /** The `supervisorTarget` setting. */
  target: string | undefined
  /** What the last wake or snapshot found; '' when there is none, null before the first. */
  resolved: string | null
  /** The `supervisorTerminal` setting. */
  configured: string
  /** The folder of the supervisor home. */
  home: string
  cli: CliRunner
  /** What is kept of the picked session, for finding it again after a restart gave it another handle. */
  identity?: SupervisorIdentityStore
}

/** The record of a picked `session:<handle>` target: `target` is the handle as picked, `identity` the session as last seen live. */
export interface StoredSupervisorIdentity {
  target: string
  identity: SessionIdentityRecord
}

export interface SupervisorIdentityStore {
  read: () => StoredSupervisorIdentity | undefined
  write: (value: StoredSupervisorIdentity) => void
}

export interface SupervisorFound {
  handles: string[]
  /** Session IDs of everybody in the supervisor's worktree, the supervisor among them: none is driven. */
  sessionsThere: ReadonlySet<string>
  /** The terminal messages are sent as; '' when no supervisor session runs. */
  sender: string
  /** Why there is no sender, when a picked session could not be found; the owner is shown it. */
  why?: string
}

/** Part of a session's role: it has the supervisor's only because it is in the supervisor's worktree. */
export interface BesideSupervisor {
  besideSupervisor?: true
}

/** Why the supervisor cannot be told, for the owner. */
export interface SupervisorUnknown {
  problem: string
}

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
const rowsOf = (list: readonly unknown[]): Row[] => list.filter(isRow)

/** The IDs of the sessions in any of these folders, links resolved. */
function sessionsIn(folders: readonly unknown[], { agents, terminals }: SessionLists): Set<string> {
  const places = new Set(folders.filter((f): f is string => typeof f === 'string' && f !== '').map(canonicalPath))
  return new Set(
    rowsOf(agents).flatMap((agent) => {
      const folder = agentWorktree(agent, terminalOf(agent, terminals))
      return folder && places.has(canonicalPath(folder)) && typeof agent.orcaSessionId === 'string' ? [agent.orcaSessionId] : []
    })
  )
}

/** The supervisor with one of these handles, and everybody beside it. */
function byHandles(handles: readonly string[], folders: readonly string[], lists: SessionLists, sender: string): SupervisorFound {
  const known = [...new Set(handles.filter(Boolean))]
  const own = rowsOf(lists.terminals).filter((t) => known.includes(String(t.handle)))
  return { handles: known, sessionsThere: sessionsIn([...folders, ...own.map((t) => t.worktreePath)], lists), sender }
}

/** The one session in the project's own worktree: the one in use, else the only one there with an agent. */
function inWorktree(worktree: Row, query: SupervisorQuery, lists: SessionLists, taken: ReadonlySet<string>): SupervisorFound | null {
  const agents = rowsOf(lists.agents)
  const terminals = rowsOf(lists.terminals).filter((t) => !taken.has(String(t.handle)))
  const sessionsThere = sessionsIn([worktree.path], lists)
  const found = (handle: string): SupervisorFound => ({ handles: handle ? [handle] : [], sessionsThere, sender: handle })
  for (const preferred of [query.resolved, query.configured]) {
    if (preferred && pickWorktreeSession(worktree, terminals, agents, preferred)?.handle === preferred) return found(preferred)
  }
  const first = pickWorktreeSession(worktree, terminals, agents)
  const second = first && pickWorktreeSession(worktree, terminals.filter((t) => t !== first), agents)
  return second ? null : found(first ? String(first.handle) : '')
}

async function ofProject(key: string, query: SupervisorQuery, lists: SessionLists, taken: ReadonlySet<string>): Promise<SupervisorFound | SupervisorUnknown> {
  const [projects, worktrees] = await Promise.all([
    readList(query.cli, ['project', 'list', '--environment', 'local'], 'projects'),
    readList(query.cli, ['worktree', 'list', '--environment', 'local', '--limit', String(TERMINAL_LIST_LIMIT)], 'worktrees')
  ])
  if (!projects.ok) return { problem: projects.reason }
  if (!worktrees.ok) return { problem: worktrees.reason }
  const project = findTargetProject(rowsOf(projects.items), key)
  if (!project) return { problem: `the picked project ${JSON.stringify(key)} is no git project in Orca` }
  const worktree = findMentatWorktree(project, rowsOf(worktrees.items))
  if (!worktree) return { problem: `the picked project ${JSON.stringify(key)} has no worktree called "${MENTAT_WORKTREE_NAME}" yet` }
  return inWorktree(worktree, query, lists, taken) ?? { problem: `several sessions run in the "${MENTAT_WORKTREE_NAME}" worktree of the picked project ${JSON.stringify(key)}` }
}

/**
 * The picked session, followed across a restart that gave it another handle: by what Orca keeps of it (its
 * session ID, its pane), else by worktree and title when exactly one live session has both. Never one of two.
 */
function ofSession(handle: string, query: SupervisorQuery, lists: SessionLists): SupervisorFound {
  const stored = query.identity?.read()
  const record = stored?.target === handle ? stored.identity : { handle }
  const resolution = resolveSessionHandle(record, lists.agents, lists.terminals)
  if (resolution.kind === 'ambiguous') {
    return { ...byHandles([handle], [], lists, ''), why: `${resolution.candidates} live sessions match the picked session ${handle}, which Orca no longer lists under that handle` }
  }
  if (resolution.kind === 'gone') return { ...byHandles([handle], [], lists, ''), why: `the picked session ${handle} is not listed any more and nothing identifies it again` }
  const seen = identityOf(resolution.handle, lists.agents, lists.terminals)
  if (JSON.stringify(seen) !== JSON.stringify(stored?.identity)) query.identity?.write({ target: handle, identity: seen })
  return byHandles([resolution.handle, handle], [], lists, resolution.handle)
}

/** The supervisor among the sessions of `lists`, a complete listing. `taken`: handles with another role, which are never it. */
export async function findSupervisor(query: SupervisorQuery, lists: SessionLists, taken: ReadonlySet<string>): Promise<SupervisorFound | SupervisorUnknown> {
  const target = parseSupervisorTarget(query.target)
  if (target.kind === 'project') return ofProject(target.project, query, lists, taken)
  if (target.kind === 'session') return ofSession(target.handle, query, lists)
  if (query.resolved === null) return { problem: 'Mentat has not looked for it yet' }
  return byHandles([query.resolved, query.configured], [query.home], lists, query.resolved)
}

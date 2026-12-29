/**
 * Which session the Mentat wakes use, as the owner picked it in the Clock & Precheck card.
 *
 * The `supervisorTarget` setting is one of:
 * - empty: the supervisor home (the default);
 * - `project:<project id>`: a session in that project's own worktree called "mentat", which the
 *   wake creates when it is missing;
 * - `session:<terminal handle>`: that session and no other.
 *
 * Everything here is pure: no CLI call and no file access. The wake (`performWake`) and the
 * snapshot both decide with these functions, so they cannot disagree.
 */

/** Name of the worktree a project's supervisor session lives in. */
export const MENTAT_WORKTREE_NAME = 'mentat'

const PROJECT_PREFIX = 'project:'
const SESSION_PREFIX = 'session:'
/** A terminal handle, or an automation ID. */
export const HANDLE_RE = /^[\w:.-]{1,120}$/
const MAX_PROJECT_KEY_CHARS = 200
/** No control characters in a project key: it is shown in messages and passed to the CLI. */
const PROJECT_KEY_RE = /^[^\u0000-\u001f\u007f]+$/

export type SupervisorTarget =
  | { kind: 'home' }
  | { kind: 'project'; project: string }
  | { kind: 'session'; handle: string }

/** Reads a `supervisorTarget` value; anything unreadable is the default (the supervisor home). */
export function parseSupervisorTarget(value: unknown): SupervisorTarget {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.startsWith(SESSION_PREFIX)) {
    const handle = text.slice(SESSION_PREFIX.length)
    return HANDLE_RE.test(handle) ? { kind: 'session', handle } : { kind: 'home' }
  }
  if (text.startsWith(PROJECT_PREFIX)) {
    const project = text.slice(PROJECT_PREFIX.length).trim()
    const valid = project.length > 0 && project.length <= MAX_PROJECT_KEY_CHARS && PROJECT_KEY_RE.test(project)
    return valid ? { kind: 'project', project } : { kind: 'home' }
  }
  return { kind: 'home' }
}

export function formatSupervisorTarget(target: SupervisorTarget): string {
  if (target.kind === 'project') return `${PROJECT_PREFIX}${target.project}`
  if (target.kind === 'session') return `${SESSION_PREFIX}${target.handle}`
  return ''
}

/** True when `value` is empty or a well-formed target; a panel request with anything else is refused. */
export function isSupervisorTargetValue(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return text === '' || formatSupervisorTarget(parseSupervisorTarget(text)) === text
}

interface ProjectRow {
  id?: unknown
  projectId?: unknown
  displayName?: unknown
  name?: unknown
  kind?: unknown
  sourceRepoIds?: unknown
}

interface WorktreeRow {
  id?: unknown
  path?: unknown
  displayName?: unknown
  projectId?: unknown
  repoId?: unknown
  isMainWorktree?: unknown
  isArchived?: unknown
  isBare?: unknown
}

interface TerminalRow {
  handle?: unknown
  title?: unknown
  worktreeId?: unknown
  worktreePath?: unknown
  tabId?: unknown
  leafId?: unknown
  connected?: unknown
  writable?: unknown
}

interface AgentRow {
  paneKey?: unknown
  state?: unknown
  title?: unknown
}

const projectIdOf = (p: ProjectRow): string => String(p.id || p.projectId || '')
const projectNameOf = (p: ProjectRow): string => String(p.displayName || p.name || projectIdOf(p))
const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
const repoIdsOf = (p: ProjectRow): Set<string> => new Set((Array.isArray(p.sourceRepoIds) ? p.sourceRepoIds : []).map(String))
const paneOf = (t: TerminalRow): string => `${t.tabId}:${t.leafId}`
const lastSegment = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
/** A terminal's `worktreeId` is `<repo id>::<path>`. */
const repoIdOfTerminal = (t: TerminalRow): string => String(t.worktreeId || '').split('::')[0]

/** The git project a target names: by id first, else by display name or its slug (older settings stored a name). */
export function findTargetProject<P extends ProjectRow>(projects: P[], key: string): P | undefined {
  const git = projects.filter((p) => p.kind !== 'folder' && projectIdOf(p))
  const byId = git.find((p) => projectIdOf(p) === key)
  if (byId) return byId
  const wanted = key.trim().toLowerCase()
  if (!wanted) return undefined
  return git.find((p) => {
    const name = projectNameOf(p).toLowerCase()
    return name === wanted || slugOf(name) === wanted
  })
}

function inProject(project: ProjectRow, w: WorktreeRow): boolean {
  return String(w.projectId || '') === projectIdOf(project) || repoIdsOf(project).has(String(w.repoId || ''))
}

/**
 * The project's worktree called "mentat": a linked (not main) worktree whose folder or Orca name
 * is `mentat`. The folder name is checked first because Orca renames the display name on its own.
 */
export function findMentatWorktree<W extends WorktreeRow>(project: ProjectRow, worktrees: W[]): W | undefined {
  const own = worktrees.filter(
    (w) => inProject(project, w) && !w.isMainWorktree && !w.isArchived && !w.isBare && typeof w.path === 'string' && w.path
  )
  return (
    own.find((w) => lastSegment(String(w.path)).toLowerCase() === MENTAT_WORKTREE_NAME) ||
    own.find((w) => String(w.displayName || '').trim().toLowerCase() === MENTAT_WORKTREE_NAME)
  )
}

/**
 * The session to wake in a worktree. The one already in use (`preferredHandle`) wins while its
 * terminal is connected and writable there, even with no agent row yet (a session Mentat has just
 * launched), so it is never replaced by a second launch. Otherwise a connected, writable terminal
 * with an agent in it, the lowest handle first, so the choice never depends on list order.
 */
export function pickWorktreeSession<T extends TerminalRow>(
  worktree: WorktreeRow,
  terminals: T[],
  agents: AgentRow[],
  preferredHandle?: string
): T | undefined {
  const agentPanes = new Set(agents.map((a) => String(a.paneKey || '')).filter(Boolean))
  const usable = terminals
    .filter(
      (t) =>
        t.connected &&
        t.writable &&
        t.handle &&
        ((worktree.id && t.worktreeId === worktree.id) || (worktree.path && t.worktreePath === worktree.path))
    )
    .sort((a, b) => String(a.handle).localeCompare(String(b.handle)))
  return usable.find((t) => preferredHandle && t.handle === preferredHandle) || usable.find((t) => agentPanes.has(paneOf(t)))
}

export interface SupervisorTargetSession {
  handle: string
  label: string
}

export interface SupervisorTargetProject {
  id: string
  name: string
  /** False for a folder project, which has no worktrees to make a "mentat" one in. */
  canHostMentat: boolean
  sessions: SupervisorTargetSession[]
}

const byText = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base' }) || a.localeCompare(b)

/**
 * The picker's contents: every project in alphabetical order, each with its connected agent
 * sessions (also in alphabetical order). A terminal with no agent in it is a shell, which a wake
 * cannot use, so it is not listed. Two copies of one project (same id) are listed once.
 */
export function supervisorTargetProjects(projects: ProjectRow[], terminals: TerminalRow[], agents: AgentRow[]): SupervisorTargetProject[] {
  const agentByPane = new Map(agents.map((a) => [String(a.paneKey || ''), a]))
  const byId = new Map<string, SupervisorTargetProject & { repoIds: Set<string> }>()
  for (const p of projects) {
    const id = projectIdOf(p)
    if (!id) continue
    const entry = byId.get(id) ?? { id, name: projectNameOf(p), canHostMentat: p.kind !== 'folder', sessions: [], repoIds: new Set<string>() }
    for (const rid of repoIdsOf(p)) entry.repoIds.add(rid)
    byId.set(id, entry)
  }
  const live = terminals.filter((t) => t.connected && t.handle && agentByPane.has(paneOf(t)))
  return [...byId.values()]
    .map(({ repoIds, ...project }) => ({
      ...project,
      sessions: live
        .filter((t) => repoIds.has(repoIdOfTerminal(t)))
        .map((t) => {
          const agent = agentByPane.get(paneOf(t))
          const where = lastSegment(String(t.worktreePath || ''))
          const title = String(t.title || agent?.title || t.handle)
          const state = String(agent?.state || 'agent')
          return { handle: String(t.handle), label: `${where ? `${where} · ` : ''}${title} (${state})` }
        })
        .sort((a, b) => byText(a.label, b.label) || byText(a.handle, b.handle))
    }))
    .sort((a, b) => byText(a.name, b.name) || byText(a.id, b.id))
}

/**
 * The picker value for a target: a project stored by name (an older setting) becomes its
 * `project:<id>`, which is what the picker offers. Anything else is returned unchanged.
 */
export function supervisorTargetForPicker(value: string, projects: SupervisorTargetProject[]): string {
  const target = parseSupervisorTarget(value)
  if (target.kind !== 'project') return value
  const found = findTargetProject(
    projects.filter((p) => p.canHostMentat).map((p) => ({ id: p.id, displayName: p.name })),
    target.project
  )
  return found ? formatSupervisorTarget({ kind: 'project', project: found.id }) : value
}

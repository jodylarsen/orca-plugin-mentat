import * as fs from 'node:fs'
import * as path from 'node:path'

/** Folder inside a project's main checkout that holds its `.mentat` briefing. */
export const MENTAT_DIR = '.mentat'
const EXCLUDE_LINE = `/${MENTAT_DIR}/`

export interface WorkspaceRef {
  /** Orca workspace id, as `editor.open` takes it. */
  id: string
  path: string
}

export interface MentatLocation {
  filePath: string
  /** Workspace to open the file in, and the file's path relative to it; absent when no listed workspace contains it. */
  workspace?: WorkspaceRef
  relPath?: string
  /** The project's main checkout, when the briefing lives in it. */
  repoDir?: string
}

interface WorktreeRow {
  id?: unknown
  path?: unknown
  projectId?: unknown
  repoId?: unknown
  hostId?: unknown
  isMainWorktree?: unknown
  isBare?: unknown
}

export interface ProjectRef {
  id: string
  repoIds: string[]
}

interface ProjectRow {
  id?: unknown
  displayName?: unknown
  name?: unknown
  kind?: unknown
  sourceRepoIds?: unknown
}

/** The Orca git project whose name has the slug `project`, from `orca project list` rows. */
export function findProject(projects: unknown[], project: string): ProjectRef | undefined {
  const row = (projects as ProjectRow[]).find(
    (p) =>
      p &&
      p.kind !== 'folder' &&
      typeof p.id === 'string' &&
      String(p.displayName ?? p.name ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-') === project
  )
  if (!row) return undefined
  const repoIds = Array.isArray(row.sourceRepoIds) ? row.sourceRepoIds.map(String) : []
  return { id: String(row.id), repoIds }
}

/** The local main checkout of an Orca project, from `orca worktree list` rows. */
export function mainWorktreeFor(worktrees: unknown[], project: ProjectRef): WorkspaceRef | undefined {
  const row = (worktrees as WorktreeRow[]).find(
    (w) =>
      w &&
      (w.projectId === project.id || project.repoIds.includes(String(w.repoId))) &&
      w.isMainWorktree === true &&
      w.isBare !== true &&
      (w.hostId === undefined || w.hostId === null || w.hostId === 'local') &&
      typeof w.id === 'string' &&
      typeof w.path === 'string'
  )
  return row ? { id: String(row.id), path: String(row.path) } : undefined
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/** The listed workspace with the longest path that contains `file`. */
export function containingWorkspace(worktrees: unknown[], file: string): WorkspaceRef | undefined {
  let best: WorkspaceRef | undefined
  for (const w of worktrees as WorktreeRow[]) {
    if (!w || typeof w.id !== 'string' || typeof w.path !== 'string') continue
    if (w.hostId !== undefined && w.hostId !== null && w.hostId !== 'local') continue
    const dir = path.resolve(w.path)
    if (isInside(path.resolve(file), dir) && (!best || dir.length > best.path.length)) best = { id: w.id, path: dir }
  }
  return best
}

/**
 * Where a project's briefing lives: `<main checkout>/.mentat/<project>.mentat` when the project
 * has a local checkout, otherwise `<fallbackDir>/<project>.mentat`.
 */
export function mentatLocation(
  project: string,
  fallbackDir: string,
  worktrees: unknown[],
  projectRef?: ProjectRef
): MentatLocation {
  const main = projectRef ? mainWorktreeFor(worktrees, projectRef) : undefined
  if (main && fs.existsSync(main.path)) {
    const filePath = path.join(main.path, MENTAT_DIR, `${project}.mentat`)
    return { filePath, workspace: main, relPath: path.relative(main.path, filePath), repoDir: main.path }
  }
  const filePath = path.join(fallbackDir, `${project}.mentat`)
  const workspace = containingWorkspace(worktrees, filePath)
  return workspace ? { filePath, workspace, relPath: path.relative(workspace.path, filePath) } : { filePath }
}

/** The repository's shared git directory, which holds `info/exclude` for every worktree. */
function gitCommonDir(repoDir: string): string | undefined {
  const dotGit = path.join(repoDir, '.git')
  let stat: fs.Stats
  try {
    stat = fs.statSync(dotGit)
  } catch {
    return undefined
  }
  if (stat.isDirectory()) return dotGit
  const gitdir = fs.readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)\s*$/m)?.[1]
  if (!gitdir) return undefined
  const resolved = path.resolve(repoDir, gitdir)
  const commonFile = path.join(resolved, 'commondir')
  return fs.existsSync(commonFile) ? path.resolve(resolved, fs.readFileSync(commonFile, 'utf8').trim()) : resolved
}

/**
 * Keep the briefing folder out of git without touching tracked files: add it to the
 * repository's local `info/exclude`. Returns false when the checkout has no git directory.
 */
export function ensureGitExcluded(repoDir: string): boolean {
  const common = gitCommonDir(repoDir)
  if (!common) return false
  const excludePath = path.join(common, 'info', 'exclude')
  const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
  const lines = current.split(/\r?\n/).map((l) => l.trim())
  if (lines.includes(EXCLUDE_LINE) || lines.includes(`${MENTAT_DIR}/`) || lines.includes(MENTAT_DIR)) return true
  fs.mkdirSync(path.dirname(excludePath), { recursive: true })
  const sep = current === '' || current.endsWith('\n') ? '' : '\n'
  fs.appendFileSync(excludePath, `${sep}# Mentat owner briefings (local only)\n${EXCLUDE_LINE}\n`, 'utf8')
  return true
}

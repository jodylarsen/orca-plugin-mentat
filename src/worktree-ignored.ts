/**
 * Which ignored paths of a finished worktree may be discarded with it, and which are moved aside first.
 * Only a path git already ignores is ever judged here: a tracked or untracked file is never touched by this module.
 *
 * Discardable: regenerated build output (a folder of a well-known name), the settings and lock files that the
 * agent tools write themselves (`AGENT_FILES`, exactly these two names, at the top of the worktree), and the
 * paths the repository declares regenerable in `REGENERABLE_FILE`. Anything else is kept by the judgement,
 * and the run moves it aside, as it does for the leftovers of a review worktree.
 */
import fs from 'node:fs'
import path from 'node:path'

/** Ignored directory names that are regenerated build output, at any depth. A file of such a name is not build output. */
export const BUILD_OUTPUT_NAMES: ReadonlySet<string> = new Set(['node_modules', 'target', 'dist', 'build', '.next', 'coverage', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache'])
/** Files the agent tools write into a worktree themselves (Claude Code's local settings and scheduled-task lock). */
export const AGENT_FILES: ReadonlySet<string> = new Set(['.claude/settings.local.json', '.claude/scheduled_tasks.lock'])
/** The tracked file, at the top of a repository, in which it declares regenerable ignored paths: one relative path a line, a folder with a trailing slash. */
export const REGENERABLE_FILE = '.mentat-regenerable'

const MAX_REGENERABLE_CHARS = 8192
const MAX_REGENERABLE_PATHS = 200
/** How many paths one worktree's ignored folders may expand to before the folders are kept whole . */
export const MAX_EXPANDED = 5000

const lastSegment = (entry: string): string => entry.split('/').filter(Boolean).pop() ?? ''
const isBuildOutput = (entry: string): boolean => entry.endsWith('/') && BUILD_OUTPUT_NAMES.has(lastSegment(entry))

/** The declared paths a repository's regenerable file holds; every line that could reach further than it says is dropped. */
export function parseRegenerable(text: string): string[] {
  if (text.length > MAX_REGENERABLE_CHARS || text.includes('\0')) return []
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    if (/[\\*?[\]]/.test(line) || line.startsWith('/')) continue
    const parts = line.replace(/\/$/, '').split('/')
    if (parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')) continue
    out.push(line)
    if (out.length >= MAX_REGENERABLE_PATHS) break
  }
  return out
}

const declaredCovers = (declared: readonly string[], entry: string): boolean =>
  declared.some((d) => (d.endsWith('/') ? entry === d || entry.startsWith(d) : entry === d))

/** What a review worktree keeps: everything but build-output folders. A review's tip is a pull request head, so it declares nothing and its agent files are moved like any other. */
export const keptNotBuildOutput = (entries: readonly string[]): string[] => entries.filter((e) => !isBuildOutput(e))

/** The ignored entries that removal would discard and that nothing marks as regenerable: what is moved aside first. */
export const keptIgnoredEntries = (entries: readonly string[], declared: readonly string[] = []): string[] =>
  entries.filter((e) => !(isBuildOutput(e) || AGENT_FILES.has(e) || declaredCovers(declared, e)))

/** The files of a folder, build-output folders as entries of their own. Returns why it cannot be judged, or null. */
function walk(root: string, rel: string, into: string[], budget: { left: number }): string | null {
  let names: fs.Dirent[]
  try {
    names = fs.readdirSync(path.join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true })
  } catch {
    return `${rel} could not be read`
  }
  // Another checkout inside an ignored folder is someone's work in progress: never moved or discarded unseen.
  if (names.some((d) => d.name === '.git')) return `${rel} holds another checkout`
  for (const d of names) {
    budget.left -= 1
    if (budget.left < 0) return 'it holds too many paths to look at'
    const child = `${rel}${d.name}`
    if (d.isDirectory()) {
      if (BUILD_OUTPUT_NAMES.has(d.name)) into.push(`${child}/`)
      else {
        const why = walk(root, `${child}/`, into, budget)
        if (why !== null) return why
      }
    } else if (d.isFile()) into.push(child)
    else return `${child} is a link or a special file`
  }
  return null
}

/** What `expandIgnored` made of git's listing: the paths to judge one by one, and the folders that could not be judged (with why). */
export interface ExpandedIgnored {
  entries: string[]
  opaque: Array<{ entry: string; why: string }>
}

/**
 * Git lists a wholly ignored folder as one entry (`.claude/`), which hides the files in it. This names the
 * files instead, so that each can be judged, and takes the nested repeats of git's listing once. A folder
 * that cannot be read, holds another checkout, a link or a special file, or is too large is `opaque`: it is
 * never discarded or moved, and the worktree is kept.
 */
export function expandIgnored(root: string, entries: readonly string[], limits: { maxEntries?: number } = {}): ExpandedIgnored {
  const budget = { left: limits.maxEntries ?? MAX_EXPANDED }
  const folders = entries.filter((e) => e.endsWith('/'))
  const under = (e: string): boolean => folders.some((f) => f !== e && e.startsWith(f))
  const out = new Set<string>()
  const opaque: Array<{ entry: string; why: string }> = []
  for (const e of entries) {
    if (under(e)) continue
    if (!e.endsWith('/') || isBuildOutput(e)) {
      out.add(e)
      continue
    }
    const found: string[] = []
    const why = walk(root, e, found, budget)
    if (why === null) for (const f of found) out.add(f)
    else opaque.push({ entry: e, why })
  }
  return { entries: [...out].sort(), opaque }
}

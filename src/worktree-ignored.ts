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

/** What a name with a byte that is no UTF-8 decodes to: the name cannot be told apart from another, so it is never judged. */
const BAD_BYTE = '\uFFFD'
export const MAX_REGENERABLE_BYTES = 8192
const MAX_REGENERABLE_PATHS = 2000
/** How many paths one worktree's ignored folders may hold before they cannot be judged (`ignored-unread`). */
export const MAX_EXPANDED = 5000

const lastSegment = (entry: string): string => entry.split('/').filter(Boolean).pop() ?? ''
const isBuildOutput = (entry: string): boolean => entry.endsWith('/') && BUILD_OUTPUT_NAMES.has(lastSegment(entry))

/** The declared paths a repository's regenerable file holds; every line that could reach further than it says is dropped. */
export function parseRegenerable(text: string): string[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_REGENERABLE_BYTES || text.includes('\0')) return []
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

/** Reads a folder one entry at a time, charging each to the budget; `visit` returns a reason to stop. Returns why it cannot be judged, or null. */
function eachEntry(dir: string, budget: { left: number }, visit: (d: fs.Dirent) => string | null): string | null {
  let handle: fs.Dir
  try {
    handle = fs.opendirSync(dir)
  } catch {
    return 'it could not be read'
  }
  const bare = new Set<string>()
  try {
    for (let d = handle.readSync(); d !== null; d = handle.readSync()) {
      if (d.name === 'HEAD' || d.name === 'objects' || d.name === 'refs') bare.add(d.name)
      budget.left -= 1
      if (budget.left < 0) return 'it holds too many paths to look at'
      // Another checkout inside an ignored folder is someone's work in progress: never moved or discarded unseen.
      // Compared without regard to case: on a case-insensitive file system `.Git` is the same entry.
      if (d.name.toLowerCase() === '.git') return 'it holds another checkout'
      const why = visit(d)
      if (why !== null) return why
    }
    // A bare repository has empty folders (`refs/heads`) that git needs and that moving its files one by one would drop.
    return bare.size === 3 ? 'it holds a bare repository' : null
  } catch {
    return 'it could not be read'
  } finally {
    handle.closeSync()
  }
}

/** The files of a folder, every one named (a build-named folder inside it is walked like any other, unless git listed it too: only git's own listing makes build output). Returns why it cannot be judged, or null. */
function walk(root: string, rel: string, into: string[], budget: { left: number }, listedBuild: ReadonlySet<string>): string | null {
  const why = eachEntry(path.join(root, ...rel.split('/').filter(Boolean)), budget, (d) => {
    const child = `${rel}${d.name}`
    if (d.name.includes(BAD_BYTE)) return `${child} has a name that is not valid text`
    if (d.isDirectory()) {
      // A build folder that git itself listed (inside a listed parent) is build output, unopened.
      if (listedBuild.has(`${child}/`)) {
        into.push(`${child}/`)
        return null
      }
      return walk(root, `${child}/`, into, budget, listedBuild)
    }
    if (!d.isFile()) return `${child} is a link or a special file`
    into.push(child)
    return null
  })
  return why
}

/** What is at a listed path, looked at part by part from the top: `lstat` does not follow only the last part, so a link earlier in the path would be followed. */
type Look = { state: 'bad'; why: string } | { state: 'gone' } | { state: 'ok'; last: fs.Stats }

function look(root: string, entry: string): Look {
  const parts = entry.split('/').filter(Boolean)
  let last: fs.Stats | undefined
  for (let n = 1; n <= parts.length; n++) {
    try {
      last = fs.lstatSync(path.join(root, ...parts.slice(0, n)))
    } catch (err: unknown) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'gone' } : { state: 'bad', why: 'it could not be read' }
    }
    if (n < parts.length && !last.isDirectory()) return { state: 'bad', why: 'a folder above it is not a folder any more, or is a link' }
  }
  return last === undefined ? { state: 'gone' } : { state: 'ok', last }
}

/** Why a listed build folder is not one to discard unseen: only a real folder, or one that is gone below real folders, is accepted. */
const buildFolderProblem = (root: string, entry: string): string | null => {
  const found = look(root, entry)
  if (found.state === 'bad') return found.why
  return found.state === 'ok' && !found.last.isDirectory() ? 'it is not a folder any more, or is a link' : null
}

const isRealFolder = (root: string, entry: string): boolean => {
  const found = look(root, entry)
  return found.state === 'ok' && found.last.isDirectory()
}

const isRegularFile = (root: string, entry: string): boolean => {
  const found = look(root, entry)
  return found.state === 'ok' && found.last.isFile()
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
  const limit = limits.maxEntries ?? MAX_EXPANDED
  // What git hands in counts too: a listing past the limit cannot be looked through, and the rest of the budget is what the walks may use.
  if (entries.length > limit) return { entries: [], opaque: [{ entry: '(the ignored files)', why: 'git lists too many ignored paths to look at' }] }
  const budget = { left: limit - entries.length }
  const listed = new Set(entries)
  // The folders that have something listed beneath them: git listed such a folder only as a collapsed parent, so it is not itself ignored.
  const collapsed = new Set<string>()
  for (const e of entries) {
    const bare = e.replace(/\/$/, '')
    for (let at = bare.lastIndexOf('/'); at > 0; at = bare.lastIndexOf('/', at - 1)) collapsed.add(bare.slice(0, at + 1))
  }
  // Only a build folder that git listed alone is build output; one with entries beneath it is walked like any other folder.
  const listedBuild = new Set(entries.filter((e) => isBuildOutput(e) && !collapsed.has(e)))
  // An entry lies under another listed folder when one of its ancestors is listed: a lookup for each ancestor, not a scan of the list.
  const under = (e: string): boolean => {
    const bare = e.replace(/\/$/, '')
    for (let at = bare.lastIndexOf('/'); at > 0; at = bare.lastIndexOf('/', at - 1)) if (listed.has(bare.slice(0, at + 1))) return true
    return false
  }
  const out = new Set<string>()
  const opaque: Array<{ entry: string; why: string }> = []
  for (const e of entries) {
    if (under(e)) continue
    if (e.includes(BAD_BYTE)) {
      opaque.push({ entry: e, why: 'its name is not valid text' })
      continue
    }
    if (listedBuild.has(e)) {
      // A build folder that git lists by itself is build output, as it always was; it is not opened. One that is a link or a file now is not a folder to discard unseen.
      const problem = buildFolderProblem(root, e)
      if (problem !== null) opaque.push({ entry: e, why: problem })
      else out.add(e)
      continue
    }
    if (!e.endsWith('/')) {
      // Git lists a link as a plain entry; only a regular file may be judged by its name.
      if (isRegularFile(root, e)) out.add(e)
      else opaque.push({ entry: e, why: 'it is a link, a special file or cannot be read' })
      continue
    }
    // A folder that became a link after git listed it would be followed by the walk.
    if (!isRealFolder(root, e)) {
      opaque.push({ entry: e, why: 'it is not a folder any more, or is a link' })
      continue
    }
    const found: string[] = []
    const why = walk(root, e, found, budget, listedBuild)
    if (why === null) for (const f of found) out.add(f)
    else opaque.push({ entry: e, why })
  }
  return { entries: [...out].sort(), opaque }
}

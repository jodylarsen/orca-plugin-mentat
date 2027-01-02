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
const MAX_REGENERABLE_BYTES = 8192
const MAX_REGENERABLE_PATHS = 200
/** How many paths one worktree's ignored folders may hold before they cannot be judged (`ignored-unread`). */
export const MAX_EXPANDED = 5000
/** How many paths a build-output folder inside a walked folder is searched for another checkout. */
const MAX_BUILD_SCAN = 20000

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
  try {
    for (let d = handle.readSync(); d !== null; d = handle.readSync()) {
      budget.left -= 1
      if (budget.left < 0) return 'it holds too many paths to look at'
      // Another checkout inside an ignored folder is someone's work in progress: never moved or discarded unseen.
      if (d.name === '.git') return 'it holds another checkout'
      const why = visit(d)
      if (why !== null) return why
    }
    return null
  } catch {
    return 'it could not be read'
  } finally {
    handle.closeSync()
  }
}

/** A build-output folder inside a walked folder is discarded, so it is searched for another checkout first (links there are normal: they go with it). */
function scanBuild(root: string, rel: string, budget: { left: number }): string | null {
  return eachEntry(path.join(root, ...rel.split('/').filter(Boolean)), budget, (d) => {
    // Two names that differ in a byte that is no text read alike: a checkout could hide behind the other one.
    if (d.name.includes(BAD_BYTE)) return `${rel}${d.name} has a name that is not valid text`
    return d.isDirectory() ? scanBuild(root, `${rel}${d.name}/`, budget) : null
  })
}

/** How deep, and through how many paths, a build folder listed by git is searched for another checkout. Past the limit it counts as build output. */
const SHALLOW_DEPTH = 3
const SHALLOW_BUDGET = 2000

/** Why a build folder holds another checkout within the first levels; null when none was seen within the limit. */
function shallowCheckout(root: string, rel: string): string | null {
  const budget = { left: SHALLOW_BUDGET }
  const look = (at: string, depth: number): string | null => {
    const why = eachEntry(path.join(root, ...at.split('/').filter(Boolean)), budget, (d) => (d.isDirectory() && depth < SHALLOW_DEPTH ? look(`${at}${d.name}/`, depth + 1) : null))
    // Running out of budget or an unreadable folder is no proof of a checkout: the folder is build output, as it always was.
    return why === 'it holds another checkout' || (why !== null && why.includes('checkout')) ? why : null
  }
  return look(rel, 0)
}

/** The files of a folder, build-output folders as entries of their own. Returns why it cannot be judged, or null. */
function walk(root: string, rel: string, into: string[], budget: { left: number }): string | null {
  const before = into.length
  let seen = 0
  const why = eachEntry(path.join(root, ...rel.split('/').filter(Boolean)), budget, (d) => {
    seen += 1
    const child = `${rel}${d.name}`
    if (d.name.includes(BAD_BYTE)) return `${child} has a name that is not valid text`
    if (d.isDirectory()) {
      if (!BUILD_OUTPUT_NAMES.has(d.name)) return walk(root, `${child}/`, into, budget)
      const inside = scanBuild(root, `${child}/`, { left: MAX_BUILD_SCAN })
      if (inside !== null) return `${child}/ ${inside}`
      into.push(`${child}/`)
      return null
    }
    if (!d.isFile()) return `${child} is a link or a special file`
    into.push(child)
    return null
  })
  // An empty folder holds nothing to lose, but it is the owner's layout: it is moved like a file, never dropped unseen.
  if (why === null && seen === 0 && into.length === before) into.push(rel)
  return why
}

const isRegularFile = (root: string, entry: string): boolean => {
  try {
    return fs.lstatSync(path.join(root, ...entry.split('/'))).isFile()
  } catch {
    return false
  }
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
    if (e.includes(BAD_BYTE)) {
      opaque.push({ entry: e, why: 'its name is not valid text' })
      continue
    }
    if (isBuildOutput(e)) {
      // Git lists a build folder without opening it. A checkout a few levels down is looked for; a huge folder (`target/`) is not read to its end.
      const nested = shallowCheckout(root, e)
      if (nested === null) out.add(e)
      else opaque.push({ entry: e, why: nested })
      continue
    }
    if (!e.endsWith('/')) {
      // Git lists a link as a plain entry; only a regular file may be judged by its name.
      if (isRegularFile(root, e)) out.add(e)
      else opaque.push({ entry: e, why: 'it is a link, a special file or cannot be read' })
      continue
    }
    const found: string[] = []
    const why = walk(root, e, found, budget)
    if (why === null) for (const f of found) out.add(f)
    else opaque.push({ entry: e, why })
  }
  return { entries: [...out].sort(), opaque }
}

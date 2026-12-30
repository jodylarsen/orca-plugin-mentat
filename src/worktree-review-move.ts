/**
 * Moving what a review worktree leaves behind (untracked and ignored files) out of it before it is
 * removed, into `<queueRoot>/<repo>-<worktree>/files/`, owner-only. Refuses on any doubt and never
 * overwrites: a link or special file in the way, a path that leaves the worktree or reaches `.git`, a
 * queue folder that exists already, a folder another user could write to, a move across file systems.
 * Nothing is deleted, copied or followed through a link. Plain `node:fs`, no process is started.
 */
import fs from 'node:fs'
import path from 'node:path'
import { outermost } from './worktree-retire'

const MAX_PATHS = 20000

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_') || '_'

/** The relative path of an entry git printed, or why it is not a path to move. */
function relativeOf(entry: string): string | { problem: string } {
  const clean = entry.replace(/\/+$/, '')
  if (clean === '' || path.isAbsolute(clean) || clean.includes('\0')) return { problem: `${JSON.stringify(entry.slice(0, 80))} is not a path inside the worktree` }
  const parts = clean.split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return { problem: `${JSON.stringify(entry.slice(0, 80))} leaves the worktree` }
  if (parts[0] === '.git') return { problem: 'a path under .git is never moved' }
  return clean
}

/** Walks a folder with `lstat`; a link, a device, a socket or a pipe anywhere is a problem. */
function walk(file: string, shown: string, count: { n: number }): string | null {
  if (++count.n > MAX_PATHS) return `more than ${MAX_PATHS} paths to move`
  const st = fs.lstatSync(file)
  if (st.isSymbolicLink()) return `${shown} is a symbolic link`
  if (st.isFile()) return null
  if (!st.isDirectory()) return `${shown} is not a regular file or folder`
  for (const child of fs.readdirSync(file)) {
    const problem = walk(path.join(file, child), `${shown}/${child}`, count)
    if (problem !== null) return problem
  }
  return null
}

/** Why `entries` of the worktree `root` cannot be moved safely; null when they can. Reads only. */
export function moveProblem(root: string, entries: readonly string[]): string | null {
  const count = { n: 0 }
  try {
    for (const entry of entries) {
      const rel = relativeOf(entry)
      if (typeof rel !== 'string') return rel.problem
      // No folder on the way may be a link: it would lead out of the worktree.
      let at = root
      const parts = rel.split('/')
      for (const part of parts.slice(0, -1)) {
        at = path.join(at, part)
        if (fs.lstatSync(at).isSymbolicLink()) return `${rel} lies behind a symbolic link`
      }
      const problem = walk(path.join(root, rel), rel, count)
      if (problem !== null) return problem
    }
  } catch (err: any) {
    return `a path could not be read: ${err?.code ?? err?.message ?? err}`
  }
  return null
}

export interface MoveResult {
  queueDir: string
  moved: number
}

/** A new queue folder for this worktree: the plain name, or the first of `-2`, `-3`, ... that does not exist; never an existing one. */
function newQueueFolder(queueRoot: string, base: string): string {
  for (let n = 1; n <= 50; n++) {
    const dir = path.join(queueRoot, n === 1 ? base : `${base}-${n}`)
    try {
      fs.mkdirSync(dir, { mode: 0o700 })
      return dir
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw new Error(`not moved: ${err?.message ?? err}`)
    }
  }
  throw new Error(`not moved: ${base} and its numbered folders exist already in the review queue; nothing is overwritten`)
}

/** Removes `dir` and every folder under it, but only while all are empty; false when something else is in it. */
function removeEmptyTree(dir: string): boolean {
  try {
    for (const child of fs.readdirSync(dir)) {
      const at = path.join(dir, child)
      if (!fs.lstatSync(at).isDirectory() || !removeEmptyTree(at)) return false
    }
    fs.rmdirSync(dir)
    return true
  } catch {
    return false
  }
}

/** Whether `file` is still inside `root` once every link on the way is resolved. */
function insideRoot(root: string, file: string): boolean {
  const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(path.dirname(file)))
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Moves `entries` of `root` into a new queue folder. On any doubt it throws with nothing overwritten, and a
 * move that fails halfway is put back (an entry whose old place is taken again stays in the queue, and the
 * manifest, written first, says which). The checks guard against links and clashes that are there, not
 * against another process of the same user that changes the worktree during the move: the plan is re-read
 * after the move for new files, and Orca's own removal refuses a worktree it cannot prove idle.
 */
export function moveToQueue(options: { root: string; queueRoot: string; repo: string; name: string; entries: readonly string[]; note: string }): MoveResult {
  const { root, queueRoot } = options
  const entries = outermost(options.entries)
  const problem = moveProblem(root, entries)
  if (problem !== null) throw new Error(`not moved: ${problem}`)
  if (path.resolve(queueRoot) === path.resolve(root) || path.resolve(queueRoot).startsWith(path.resolve(root) + path.sep)) throw new Error('not moved: the review queue lies inside the worktree')
  fs.mkdirSync(queueRoot, { recursive: true, mode: 0o700 })
  const rootStat = fs.lstatSync(queueRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('not moved: the review queue is not a plain folder')
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && rootStat.uid !== process.getuid()) throw new Error('not moved: the review queue belongs to another user')
    if ((rootStat.mode & 0o077) !== 0) throw new Error('not moved: the review queue can be opened by other users')
  }
  const queueDir = newQueueFolder(queueRoot, `${safeName(options.repo)}-${safeName(options.name)}`)
  const manifest = path.join(queueDir, 'manifest.json')
  const rels = entries.map((e) => relativeOf(e) as string)
  const done: string[] = []
  const write = (extra: Record<string, unknown>): void => fs.writeFileSync(manifest, `${JSON.stringify({ note: options.note, from: root, planned: rels, moved: done, ...extra }, null, 2)}\n`, { mode: 0o600 })
  const files = path.join(queueDir, 'files')
  try {
    // The manifest comes first: whatever happens next, the queue says where the files came from.
    write({ complete: false })
    fs.mkdirSync(files, { mode: 0o700 })
    for (const rel of rels) {
      const from = path.join(root, rel)
      const to = path.join(files, rel)
      if (!insideRoot(root, from)) throw new Error(`${rel} lies behind a symbolic link`)
      fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
      let exists = true
      try {
        fs.lstatSync(to)
      } catch {
        exists = false
      }
      if (exists) throw new Error(`${rel} is in the queue already; nothing is overwritten`)
      try {
        fs.renameSync(from, to)
      } catch (err: any) {
        throw new Error(err?.code === 'EXDEV' ? `${rel}: the queue is on another file system, so it is not moved` : `${rel}: ${err?.message ?? err}`)
      }
      done.push(rel)
    }
    write({ complete: true })
  } catch (err: any) {
    // Put back what moved, newest first; what cannot go back stays, and the manifest says so.
    const stuck: string[] = []
    for (const rel of [...done].reverse()) {
      try {
        if (fs.existsSync(path.join(root, rel))) throw new Error('the place is taken')
        fs.renameSync(path.join(files, rel), path.join(root, rel))
        done.splice(done.indexOf(rel), 1)
      } catch {
        stuck.push(rel)
      }
    }
    if (stuck.length === 0) {
      // Everything is back: take away the folders made for it, deepest first. One that is not empty stays, with the manifest.
      // `files` is not made yet when the first write failed: nothing to clear then.
      if (!fs.existsSync(files) || removeEmptyTree(files)) {
        fs.rmSync(manifest, { force: true })
        try {
          fs.rmdirSync(queueDir)
        } catch {
          // another file in it: it stays
        }
        throw new Error(`not moved, and put back: ${err?.message ?? err}`)
      }
      throw new Error(`not moved, and put back, but the folder ${queueDir} could not be cleared: ${err?.message ?? err}`)
    }
    try {
      write({ complete: false, failed: String(err?.message ?? err), notPutBack: stuck })
    } catch {
      // the folder itself says what it holds
    }
    throw new Error(`stopped (${err?.message ?? err}); these could not be put back and are in ${queueDir}: ${stuck.join(', ')}`)
  }
  return { queueDir, moved: done.length }
}

/**
 * When the worktree last changed: the newest modification time of its HEAD file and of everything that would
 * be moved (a folder is walked, with `lstat`, and a link is not followed). Null when something could not be
 * read or there is too much to look at: then nothing is known and the worktree is not called quiet.
 */
export function newestChangeMs(root: string, entries: readonly string[], headFile: string): number | null {
  let newest = 0
  let n = 0
  const look = (file: string): boolean => {
    if (++n > MAX_PATHS) return false
    const st = fs.lstatSync(file)
    newest = Math.max(newest, st.mtimeMs, st.ctimeMs)
    if (st.isDirectory() && !st.isSymbolicLink()) return fs.readdirSync(file).every((c) => look(path.join(file, c)))
    return true
  }
  try {
    if (!look(headFile)) return null
    for (const entry of entries) {
      const rel = relativeOf(entry)
      if (typeof rel !== 'string' || !look(path.join(root, rel))) return null
    }
  } catch {
    return null
  }
  return newest
}

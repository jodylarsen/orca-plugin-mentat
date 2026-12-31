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
  /** Puts everything back, as far as nothing is in the way. `ok` is false when something stayed in the queue. */
  undo: () => { ok: boolean; detail: string }
}

/**
 * `p` with every link on the way resolved, also when its last parts do not exist yet: the nearest folder that exists is resolved and
 * the rest appended. A queue folder that is not made yet can lie behind a link into a worktree; this finds out before it is made.
 */
export function resolveThroughExisting(p: string, realPath: (x: string) => string = (x) => fs.realpathSync.native(x)): string {
  const rest: string[] = []
  let at = path.resolve(p)
  for (;;) {
    try {
      return path.join(realPath(at), ...rest.reverse())
    } catch {
      const up = path.dirname(at)
      if (up === at) return path.resolve(p)
      rest.push(path.basename(at))
      at = up
    }
  }
}

/** Whether `inner` is `outer` or lies under it. */
export const isInside = (outer: string, inner: string): boolean => {
  const rel = path.relative(outer, inner)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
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

/** Writes a file whole: to a temporary file first, then over the old one, so that a failed write leaves the old text as it was. */
function writeWhole(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Moves `entries` of `root` into a new queue folder. On any doubt it throws with nothing overwritten, and a
 * move that fails halfway is put back (an entry whose old place is taken again stays in the queue, and the
 * manifest, written first, says which). The result carries `undo`, for the caller whose next step is refused.
 * The checks guard against links and clashes that are there, not against another process of the same user
 * that changes the worktree during the move: the plan is re-read after the move for new files, and Orca's own
 * removal refuses a worktree it cannot prove idle.
 */
export function moveToQueue(options: { root: string; queueRoot: string; repo: string; name: string; entries: readonly string[]; note: string; adminDir: string }): MoveResult {
  const { root } = options
  const entries = outermost(options.entries)
  const problem = moveProblem(root, entries)
  if (problem !== null) throw new Error(`not moved: ${problem}`)
  // The worktree's private git folder goes with it when Orca removes the worktree, so a queue there is as lost as one inside it.
  if (options.adminDir === '') throw new Error('not moved: the git folder of the worktree is not known')
  const realAdmin = fs.realpathSync.native(options.adminDir)
  // Where the queue really is, also when it is not made yet and a link lies on the way to it.
  const realRoot = fs.realpathSync.native(root)
  const queueRoot = resolveThroughExisting(options.queueRoot)
  if (isInside(realRoot, queueRoot) || isInside(realAdmin, queueRoot) || isInside(path.resolve(root), path.resolve(options.queueRoot))) throw new Error('not moved: the review queue lies inside the worktree')
  fs.mkdirSync(queueRoot, { recursive: true, mode: 0o700 })
  const rootStat = fs.lstatSync(queueRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('not moved: the review queue is not a plain folder')
  const madeAt = fs.realpathSync.native(queueRoot)
  if (isInside(realRoot, madeAt) || isInside(realAdmin, madeAt)) throw new Error('not moved: the review queue lies inside the worktree')
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && rootStat.uid !== process.getuid()) throw new Error('not moved: the review queue belongs to another user')
    if ((rootStat.mode & 0o077) !== 0) throw new Error('not moved: the review queue can be opened by other users')
  }
  const queueDir = newQueueFolder(queueRoot, `${safeName(options.repo)}-${safeName(options.name)}`)
  const manifest = path.join(queueDir, 'manifest.json')
  const rels = entries.map((e) => relativeOf(e) as string)
  const done: string[] = []
  const files = path.join(queueDir, 'files')
  const write = (extra: Record<string, unknown>): void => writeWhole(manifest, `${JSON.stringify({ note: options.note, from: root, planned: rels, moved: done, ...extra }, null, 2)}\n`)

  /** Puts back what moved, newest first. Everything back: the folders made for it go. Anything not: it stays, and the manifest says so. */
  const putBack = (why: string): { ok: boolean; detail: string } => {
    const stuck: string[] = []
    for (const rel of [...done].reverse()) {
      try {
        // lstat: a dangling link in the place is an entry too, and a rename would replace it.
        try {
          fs.lstatSync(path.join(root, rel))
          throw new Error('the place is taken')
        } catch (err: any) {
          if (err?.code !== 'ENOENT') throw err
        }
        fs.renameSync(path.join(files, rel), path.join(root, rel))
        done.splice(done.indexOf(rel), 1)
      } catch {
        stuck.push(rel)
      }
    }
    if (stuck.length === 0) {
      // `files` is not made yet when the first write failed: nothing to clear then.
      if (!fs.existsSync(files) || removeEmptyTree(files)) {
        fs.rmSync(manifest, { force: true })
        try {
          fs.rmdirSync(queueDir)
        } catch {
          // another file in it: it stays
        }
        return { ok: true, detail: 'put back' }
      }
      return { ok: false, detail: `put back, but the folder ${queueDir} could not be cleared` }
    }
    let recorded = ''
    try {
      write({ complete: false, failed: why, notPutBack: stuck })
    } catch (err: any) {
      recorded = `; the manifest could not be updated (${err?.message ?? err})`
    }
    return { ok: false, detail: `these could not be put back and are in ${queueDir}: ${stuck.join(', ')}${recorded}` }
  }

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
    const back = putBack(String(err?.message ?? err))
    if (back.ok) throw new Error(`not moved, and put back: ${err?.message ?? err}`)
    throw Object.assign(new Error(`stopped (${err?.message ?? err}); ${back.detail}`), { strandedIn: queueDir })
  }
  return { queueDir, moved: done.length, undo: () => putBack('the removal of the worktree was refused') }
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

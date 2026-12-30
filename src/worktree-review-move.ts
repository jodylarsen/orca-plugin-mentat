/**
 * Moving what a review worktree leaves behind (untracked and ignored files) out of it before it is
 * removed, into `<queueRoot>/<repo>-<worktree>/files/`, owner-only. Refuses on any doubt and never
 * overwrites: a link or special file in the way, a path that leaves the worktree or reaches `.git`, a
 * queue folder that exists already, a folder another user could write to, a move across file systems.
 * Nothing is deleted, copied or followed through a link. Plain `node:fs`, no process is started.
 */
import fs from 'node:fs'
import path from 'node:path'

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

/** Moves `entries` of `root` into a new queue folder; throws, with nothing overwritten, on any doubt. */
export function moveToQueue(options: { root: string; queueRoot: string; repo: string; name: string; entries: readonly string[]; note: string }): MoveResult {
  const { root, queueRoot, entries } = options
  const problem = moveProblem(root, entries)
  if (problem !== null) throw new Error(`not moved: ${problem}`)
  fs.mkdirSync(queueRoot, { recursive: true, mode: 0o700 })
  const rootStat = fs.lstatSync(queueRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('not moved: the review queue is not a plain folder')
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && rootStat.uid !== process.getuid()) throw new Error('not moved: the review queue belongs to another user')
    if ((rootStat.mode & 0o077) !== 0) throw new Error('not moved: the review queue can be opened by other users')
  }
  const queueDir = path.join(queueRoot, `${safeName(options.repo)}-${safeName(options.name)}`)
  try {
    fs.mkdirSync(queueDir, { mode: 0o700 })
  } catch (err: any) {
    throw new Error(err?.code === 'EEXIST' ? `not moved: ${queueDir} exists already; nothing is overwritten` : `not moved: ${err?.message ?? err}`)
  }
  const files = path.join(queueDir, 'files')
  fs.mkdirSync(files, { mode: 0o700 })
  let moved = 0
  const done: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const rel = relativeOf(entry) as string
    if (seen.has(rel)) continue
    seen.add(rel)
    const to = path.join(files, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
    let exists = true
    try {
      fs.lstatSync(to)
    } catch {
      exists = false
    }
    if (exists) throw new Error(`stopped: ${rel} is in the queue already; nothing is overwritten (moved so far: ${done.join(', ') || 'none'})`)
    try {
      fs.renameSync(path.join(root, rel), to)
    } catch (err: any) {
      throw new Error(`stopped at ${rel}: ${err?.code === 'EXDEV' ? 'the queue is on another file system, so it is not moved' : (err?.message ?? err)} (moved so far: ${done.join(', ') || 'none'})`)
    }
    done.push(rel)
    moved++
  }
  fs.writeFileSync(path.join(queueDir, 'manifest.json'), `${JSON.stringify({ note: options.note, from: root, moved: done }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  return { queueDir, moved }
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

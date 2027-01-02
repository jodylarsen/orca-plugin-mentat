/**
 * Which commit the running plugin worker was loaded from, and whether its folder or `origin/main` has moved on
 * since. The dev plugin is loaded from a checkout and keeps running the code it loaded until it is reloaded, so
 * a merge that reached the checkout is not live. Only files are read (`.git/HEAD`, the ref, `packed-refs`), never
 * a git program: the repository's configuration is not trusted to run anything. Pure apart from the reads, which
 * `LiveCommitFs` supplies.
 *
 * What it says is the commit the folder had out when the worker loaded, not a proof of the loaded files: an
 * uncommitted edit to a source file is not seen.
 */
import fs from 'node:fs'
import path from 'node:path'

/** A file as it was found: its text, or that it is not there, or that it is there and cannot be used (not a regular file, too large, unreadable). */
export type Found = { text: string } | { missing: true } | { unreadable: true }

export interface LiveCommitFs {
  read: (file: string) => Found
}

/** No file of git that is read here is larger than this (`packed-refs` of a large repository is the biggest). */
const MAX_READ_BYTES = 4 * 1024 * 1024

export const nodeLiveCommitFs: LiveCommitFs = {
  read(file) {
    let fd: number | undefined
    try {
      // A link is not followed: a dangling one would read as a missing file and let an older packed ref stand in.
      const link = fs.lstatSync(file, { throwIfNoEntry: false })
      if (link === undefined) return { missing: true }
      // A directory where a loose ref would be holds no value (git tolerates an empty one and looks in `packed-refs`).
      if (link.isDirectory()) return { missing: true }
      if (!link.isFile()) return { unreadable: true }
      // Not blocking: a FIFO in place of a file must not hold the worker's start-up.
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_READ_BYTES) return { unreadable: true }
      const buffer = Buffer.alloc(stat.size)
      const read = fs.readSync(fd, buffer, 0, stat.size, 0)
      return { text: buffer.toString('utf8', 0, read) }
    } catch {
      // Any failure means the file cannot be used. It never reaches the worker's start-up.
      return { unreadable: true }
    } finally {
      if (fd !== undefined) closeQuietly(fd)
    }
  }
}

/** A failed close of a file that was read says nothing about what was read. */
function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd)
  } catch {
    // The text was read or not before this; a close that fails changes neither.
  }
}

const SHA = /^[0-9a-f]{40}$/
const MAX_REF_DEPTH = 5
// What git itself refuses in a ref name, and a backslash: anything else (a non-ASCII letter, `#`, `+`) is a legal branch name.
// eslint-disable-next-line no-control-regex
const REF = /^refs\/[^\\\u0000-\u0020\u007f~^:?*[]+$/u

/** A component of a ref name git accepts: none starts with a dot or ends in `.lock`, and the name does not end in a dot. */
const isRefName = (ref: string): boolean =>
  REF.test(ref) && !ref.includes('..') && !ref.includes('//') && !ref.includes('@{') && !ref.endsWith('/') && !ref.endsWith('.') && ref.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))

const text = (found: Found): string | null | 'unreadable' => ('text' in found ? found.text : 'missing' in found ? null : 'unreadable')
/** The content of a one-line git file without its line end; git's own terminator is the only thing taken off. */
const oneLine = (found: Found): string | null | 'unreadable' => {
  const t = text(found)
  return t === null || t === 'unreadable' ? t : t.replace(/\r?\n$/, '')
}

/** The git folder of a checkout: `.git` itself, or the folder a worktree's `.git` file names. */
function gitDirOf(dir: string, io: LiveCommitFs): string | null {
  const dot = path.join(dir, '.git')
  const found = io.read(dot)
  if ('missing' in found) return dot
  if (!('text' in found)) return dot
  const match = /^gitdir: (.+)\r?\n?$/.exec(found.text)
  return match ? path.resolve(dir, match[1]) : null
}

/** The folder that holds the refs of a worktree's git folder (its `commondir`), or the folder itself. */
function commonDirOf(gitDir: string, io: LiveCommitFs): string {
  const found = io.read(path.join(gitDir, 'commondir'))
  return 'text' in found ? path.resolve(gitDir, found.text.replace(/\r?\n$/, '')) : gitDir
}

function refCommit(ref: string, gitDir: string, common: string, io: LiveCommitFs, depth = 0): string | null {
  if (depth > MAX_REF_DEPTH || !isRefName(ref)) return null
  for (const base of [gitDir, common]) {
    const loose = oneLine(io.read(path.join(base, ref)))
    // A loose ref that is there and cannot be used says nothing: the packed one may be older.
    if (loose === 'unreadable') return null
    if (loose === null) continue
    if (SHA.test(loose)) return loose
    return loose.startsWith('ref: ') ? refCommit(loose.slice(5), gitDir, common, io, depth + 1) : null
  }
  const packed = text(io.read(path.join(common, 'packed-refs')))
  if (packed === null || packed === 'unreadable') return null
  // The whole record: 40 hex characters, one space and the ref. A longer hash (another object format) is not shortened.
  const line = packed.split('\n').map((l) => l.replace(/\r$/, '')).find((l) => l.length === 41 + ref.length && l.endsWith(` ${ref}`) && SHA.test(l.slice(0, 40)))
  return line ? line.slice(0, 40) : null
}

/** The commit a checkout has out, or null when that cannot be read. A detached HEAD is the commit itself. */
export function checkoutCommit(dir: string, io: LiveCommitFs = nodeLiveCommitFs): string | null {
  const gitDir = gitDirOf(dir, io)
  if (!gitDir) return null
  const head = oneLine(io.read(path.join(gitDir, 'HEAD')))
  if (head === null || head === 'unreadable' || head === '') return null
  if (SHA.test(head)) return head
  return head.startsWith('ref: ') ? refCommit(head.slice(5), gitDir, commonDirOf(gitDir, io), io) : null
}

/** The commit `origin/main` had at the last fetch, or null. */
export function originMainCommit(dir: string, io: LiveCommitFs = nodeLiveCommitFs): string | null {
  const gitDir = gitDirOf(dir, io)
  return gitDir ? refCommit('refs/remotes/origin/main', gitDir, commonDirOf(gitDir, io), io) : null
}

export interface LiveCommitView {
  /** The commit the running worker was loaded from; null when it could not be read at load. */
  running: string | null
  /** The commit the plugin's folder has out now. */
  checkout: string | null
  /** `origin/main` at the last fetch. */
  originMain: string | null
  /** The folder has a different commit than the one running: a merge or checkout reached it and the worker was not reloaded. */
  reloadNeeded: boolean
  /** `origin/main` is known and is not the running commit: main has moved on, or the folder is on other work. Which one cannot be told from refs. Needs a fetch to be current. */
  mainDiffers: boolean
  /** One line for the panel and the wake log. */
  text: string
  /** The one command that loads the folder's code, with the folder quoted for a shell. */
  command: string
}

const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : 'unknown')

/** A word for a POSIX shell: as it is when it holds only safe characters, else in single quotes. */
export function shellWord(word: string): string {
  return /^[A-Za-z0-9_./@:+,=-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

/** What is known of the commits, in words: only what is known is claimed, an unknown one is named, and nothing is said of which of two commits is newer, since refs alone do not tell. */
function stateText(running: string | null, checkout: string | null, originMain: string | null, command: string): string {
  const unknown = [running === null && 'the running commit', checkout === null && 'the folder\'s commit'].filter(Boolean).join(' and ')
  const main = running !== null && originMain !== null && running !== originMain ? `; origin/main is ${short(originMain)}, not what runs (if the folder is behind it, fast-forward the folder, then reload)` : ''
  if (unknown) return `${unknown} not known${main}`
  if (running !== checkout) return `the folder is at ${short(checkout)}: reload to run it (${command})${main}`
  if (originMain === null) return 'the folder matches what runs; origin/main not known'
  return running === originMain ? 'the folder and origin/main match what runs' : `the folder matches what runs${main}`
}

/** The view of what runs against what is on disk. An unknown commit never claims the worker is current. */
export function liveCommitView(running: string | null, checkout: string | null, originMain: string | null, folder: string): LiveCommitView {
  const known = running !== null && checkout !== null
  const reloadNeeded = known && running !== checkout
  const mainDiffers = running !== null && originMain !== null && running !== originMain
  const command = `orca plugin dev reload ${shellWord(folder)}`
  return { running, checkout, originMain, reloadNeeded, mainDiffers, command, text: `worker runs ${short(running)}; ${stateText(running, checkout, originMain, command)}` }
}

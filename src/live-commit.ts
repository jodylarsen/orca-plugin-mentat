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

export interface LiveCommitFs {
  /** The text of a regular file, or null when it is missing, is not a regular file, is too large or cannot be read. */
  read: (file: string) => string | null
}

/** No file of git that is read here is larger than this (`packed-refs` of a large repository is the biggest). */
const MAX_READ_BYTES = 4 * 1024 * 1024

export const nodeLiveCommitFs: LiveCommitFs = {
  read(file) {
    let fd: number | undefined
    try {
      // Not blocking: a FIFO in place of a file must not hold the worker's start-up.
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_READ_BYTES) return null
      const buffer = Buffer.alloc(stat.size)
      const read = fs.readSync(fd, buffer, 0, stat.size, 0)
      return buffer.toString('utf8', 0, read)
    } catch {
      // Not there or not readable: the commit is then not known.
      return null
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
}

const SHA = /^[0-9a-f]{40}$/
const MAX_REF_DEPTH = 5
// What git itself refuses in a ref name, and a backslash: anything else (a non-ASCII letter, `#`, `+`) is a legal branch name.
// eslint-disable-next-line no-control-regex
const REF = /^refs\/[^\\\u0000-\u0020\u007f~^:?*[]+$/u

const isRefName = (ref: string): boolean => REF.test(ref) && !ref.includes('..') && !ref.includes('//') && !ref.includes('@{') && !ref.endsWith('/') && !ref.endsWith('.lock')

/** The git folder of a checkout: `.git` itself, or the folder a worktree's `.git` file names. */
function gitDirOf(dir: string, io: LiveCommitFs): string | null {
  const dot = path.join(dir, '.git')
  const text = io.read(dot)
  if (text === null) return dot
  const match = /^gitdir: (.+)\n?$/.exec(text)
  return match ? path.resolve(dir, match[1].trim()) : null
}

/** The folder that holds the refs of a worktree's git folder (its `commondir`), or the folder itself. */
function commonDirOf(gitDir: string, io: LiveCommitFs): string {
  const text = io.read(path.join(gitDir, 'commondir'))
  return text === null ? gitDir : path.resolve(gitDir, text.trim())
}

function refCommit(ref: string, gitDir: string, common: string, io: LiveCommitFs, depth = 0): string | null {
  if (depth > MAX_REF_DEPTH || !isRefName(ref)) return null
  for (const base of [gitDir, common]) {
    const loose = io.read(path.join(base, ref))?.trim()
    if (loose && SHA.test(loose)) return loose
    if (loose?.startsWith('ref: ')) return refCommit(loose.slice(5).trim(), gitDir, common, io, depth + 1)
  }
  const packed = io.read(path.join(common, 'packed-refs'))
  const line = packed?.split('\n').find((l) => l.endsWith(` ${ref}`) && SHA.test(l.slice(0, 40)))
  return line ? line.slice(0, 40) : null
}

/** The commit a checkout has out, or null when that cannot be read. A detached HEAD is the commit itself. */
export function checkoutCommit(dir: string, io: LiveCommitFs = nodeLiveCommitFs): string | null {
  const gitDir = gitDirOf(dir, io)
  if (!gitDir) return null
  const head = io.read(path.join(gitDir, 'HEAD'))?.trim()
  if (!head) return null
  if (SHA.test(head)) return head
  return head.startsWith('ref: ') ? refCommit(head.slice(5).trim(), gitDir, commonDirOf(gitDir, io), io) : null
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
  /** `origin/main` is known and is not the running commit: main has moved on (or the folder is on other work). Needs a fetch to be current. */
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

/** What is known of the commits, in words: only what is known is claimed, and an unknown one is named. */
function stateText(running: string | null, checkout: string | null, originMain: string | null, command: string): string {
  const unknown = [running === null && 'the running commit', checkout === null && 'the folder\'s commit'].filter(Boolean)
  if (unknown.length > 0) return `${unknown.join(' and ')} not known`
  if (running !== checkout) return `the folder is at ${short(checkout)}: reload to run it (${command})`
  if (originMain === null) return 'the folder matches what runs; origin/main not known'
  return running === originMain ? 'the folder and origin/main match what runs' : `origin/main is ${short(originMain)}, not what runs: fast-forward the folder, then reload`
}

/** The view of what runs against what is on disk. An unknown commit never claims the worker is current. */
export function liveCommitView(running: string | null, checkout: string | null, originMain: string | null, folder: string): LiveCommitView {
  const known = running !== null && checkout !== null
  const reloadNeeded = known && running !== checkout
  const mainDiffers = running !== null && originMain !== null && running !== originMain
  const command = `orca plugin dev reload ${shellWord(folder)}`
  return { running, checkout, originMain, reloadNeeded, mainDiffers, command, text: `worker runs ${short(running)}; ${stateText(running, checkout, originMain, command)}` }
}

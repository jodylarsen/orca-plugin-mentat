/**
 * Which commit the running plugin worker was loaded from, and whether its folder or `origin/main` has moved on
 * since. The dev plugin is loaded from a checkout and keeps running the code it loaded until it is reloaded, so
 * a merge that reached the checkout is not live. Only files are read (`.git/HEAD`, the ref, `packed-refs`), never
 * a git program: the repository's configuration is not trusted to run anything. Pure apart from the reads, which
 * `LiveCommitFs` supplies.
 */
import fs from 'node:fs'
import path from 'node:path'

export interface LiveCommitFs {
  /** The text of a file, or null when it is missing or cannot be read. */
  read: (file: string) => string | null
}

export const nodeLiveCommitFs: LiveCommitFs = {
  read(file) {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      // Not there or not readable: the commit is then not known.
      return null
    }
  }
}

const SHA = /^[0-9a-f]{40}$/
const MAX_REF_DEPTH = 5

/** The git folder of a checkout: `.git` itself, or the folder a worktree's `.git` file names. */
function gitDirOf(dir: string, io: LiveCommitFs): string | null {
  const dot = path.join(dir, '.git')
  const text = io.read(dot)
  if (text === null) return path.join(dir, '.git')
  const match = /^gitdir: (.+)\n?$/.exec(text)
  return match ? path.resolve(dir, match[1].trim()) : null
}

/** The folder that holds the refs of a worktree's git folder (its `commondir`), or the folder itself. */
function commonDirOf(gitDir: string, io: LiveCommitFs): string {
  const text = io.read(path.join(gitDir, 'commondir'))
  return text === null ? gitDir : path.resolve(gitDir, text.trim())
}

function refCommit(ref: string, gitDir: string, common: string, io: LiveCommitFs, depth = 0): string | null {
  if (depth > MAX_REF_DEPTH || !/^refs\/[A-Za-z0-9._\/-]+$/.test(ref) || ref.includes('..')) return null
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
  /** `origin/main` is not the running commit: main is ahead of (or differs from) what runs. Needs a fetch to be current. */
  mainDiffers: boolean
  /** One line for the panel and the wake log. */
  text: string
  /** The one command that loads the folder's code. */
  command: string
}

const short = (sha: string | null): string => (sha ? sha.slice(0, 7) : 'unknown')

/** The view of what runs against what is on disk. Unknown commits never claim the worker is current. */
export function liveCommitView(running: string | null, checkout: string | null, originMain: string | null, folder: string): LiveCommitView {
  const reloadNeeded = running === null || checkout === null ? false : running !== checkout
  const mainDiffers = running !== null && originMain !== null && running !== originMain
  const command = `orca plugin dev reload ${folder}`
  const state = running === null || checkout === null ? 'the running commit is not known' : reloadNeeded ? `the folder is at ${short(checkout)}: reload to run it (${command})` : 'the folder matches what runs'
  const main = originMain === null ? '' : mainDiffers ? `; origin/main is ${short(originMain)}, not what runs` : '; origin/main is what runs'
  return { running, checkout, originMain, reloadNeeded, mainDiffers, command, text: `worker runs ${short(running)}; ${state}${main}` }
}

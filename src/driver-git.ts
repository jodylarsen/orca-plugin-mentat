/**
 * Git facts of the session driver (docs/session-driver.md §2): what one worktree holds, read
 * without a fetch, without the network and without taking a lock an agent could run into.
 *
 * A worktree whose required reads do not all succeed gives no fact at all, so a half-read tree
 * can never look clean, pushed or merged.
 */
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { GitFact } from './driver-types'

export interface GitResult {
  /** Exit code; null when git could not be started, was stopped at the time limit or wrote too much. */
  code: number | null
  stdout: string
  stderr: string
}

export type GitRunner = (cwd: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<GitResult>

const GIT_TIMEOUT_MS = 15_000
const GIT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

/** Variables that would point git at another repository. Compared in upper case, as Windows ignores case. */
const DROPPED_ENV: ReadonlySet<string> = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE'
])

function gitEnv(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([key]) => !DROPPED_ENV.has(key.toUpperCase()))
  return { ...Object.fromEntries(kept), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
}

/** Runs git with an argument list and no shell. Never throws: a failure to run is `code: null`. */
export const nodeGitRunner: GitRunner = (cwd, args, opts = {}) =>
  new Promise((resolve) => {
    // fsmonitor off: a repository's config can name a program there, and `status` would start it.
    const argv = ['-C', cwd, '-c', 'core.fsmonitor=false', ...args]
    const options = {
      env: gitEnv(),
      timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT_BYTES,
      encoding: 'utf8' as const,
      windowsHide: true
    }
    try {
      execFile('git', argv, options, (err, stdout, stderr) => {
        if (!err) resolve({ code: 0, stdout, stderr })
        else if (typeof err.code === 'number') resolve({ code: err.code, stdout, stderr })
        else resolve({ code: null, stdout, stderr: stderr || err.message })
      })
    } catch (err: unknown) {
      // An argument git cannot be given at all, such as a path with a NUL in it.
      resolve({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
    }
  })

export interface StatusV2 {
  /** Empty when HEAD is detached. */
  branch: string
  detached: boolean
  upstream: string | null
  /** Null without an upstream, or when the upstream branch no longer exists. */
  ahead: number | null
  behind: number | null
  dirty: number
  untracked: number
}

const HEAD_PREFIX = '# branch.head '
const UPSTREAM_PREFIX = '# branch.upstream '
const AHEAD_BEHIND_RE = /^# branch\.ab \+(\d+) -(\d+)$/
const CHANGED_ENTRY_RE = /^[12u] /
const UNTRACKED_ENTRY_RE = /^\? /

function valueAfter(lines: readonly string[], prefix: string): string | null {
  return lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) || null
}

/** Reads the output of `git status --porcelain=v2 --branch`. Ignored files and unknown headers are skipped. */
export function parseStatusV2(text: string): StatusV2 {
  const lines = text.split(/\r?\n/)
  const head = valueAfter(lines, HEAD_PREFIX) ?? ''
  const detached = head === '(detached)'
  const counts = lines.map((l) => AHEAD_BEHIND_RE.exec(l)).find((m) => m !== null)
  return {
    branch: detached ? '' : head,
    detached,
    upstream: valueAfter(lines, UPSTREAM_PREFIX),
    ahead: counts ? Number(counts[1]) : null,
    behind: counts ? Number(counts[2]) : null,
    dirty: lines.filter((l) => CHANGED_ENTRY_RE.test(l)).length,
    untracked: lines.filter((l) => UNTRACKED_ENTRY_RE.test(l)).length
  }
}

const REMOTE_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:', 'ssh:', 'git:'])
/** `user@host:path`. A host of one letter is a Windows drive, not a host. */
const SCP_RE = /^(?:[^@/\\\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(.+)$/
const REPO_PATH_RE = /^[^\s/\\]+(?:\/[^\s/\\]+)+$/

function hostAndPath(url: string): { host: string; path: string } | null {
  if (url.includes('://')) {
    try {
      const parsed = new URL(url)
      return REMOTE_PROTOCOLS.has(parsed.protocol) && parsed.hostname ? { host: parsed.hostname, path: parsed.pathname } : null
    } catch {
      // Not a URL: nothing to read a host from.
      return null
    }
  }
  const scp = SCP_RE.exec(url)
  return scp ? { host: scp[1], path: scp[2] } : null
}

/**
 * Host and `owner/repo` (or a longer group path) of a remote URL. Null for a local path. User
 * names, passwords and ports are left out, so the result is safe to show and store.
 */
export function parseRemoteUrl(url: string): { host: string; repo: string } | null {
  const found = hostAndPath(url.trim())
  if (!found) return null
  const repo = found.path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '')
  return REPO_PATH_RE.test(repo) ? { host: found.host.toLowerCase(), repo } : null
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

/** A required git read did not succeed. Caught in `collectGitFact`, which then has no fact. */
class GitReadError extends Error {}

type Git = (...args: string[]) => Promise<GitResult>

async function required(git: Git, ...args: string[]): Promise<string> {
  const res = await git(...args)
  if (res.code !== 0) throw new GitReadError(`git ${args[0]} failed`)
  return res.stdout.trim()
}

/** For commands where exit 1 is the answer "no such thing". Any other failure is a failed read. */
async function optional(git: Git, ...args: string[]): Promise<string | null> {
  const res = await git(...args)
  if (res.code === 0) return res.stdout.trim()
  if (res.code === 1) return null
  throw new GitReadError(`git ${args[0]} failed`)
}

/** The worktree's own git folders. Fails unless `cwd` is the top of a work tree. */
async function readLayout(git: Git, cwd: string): Promise<{ mainCheckout: boolean }> {
  const res = await git('rev-parse', '--is-inside-work-tree', '--show-prefix', '--git-dir', '--git-common-dir')
  const [inside, prefix, gitDir, commonDir] = res.stdout.split(/\r?\n/)
  // A prefix means git found a repository further up: a removed worktree's folder inside another checkout.
  if (res.code !== 0 || inside !== 'true' || prefix !== '' || !gitDir || !commonDir) throw new GitReadError('not the top of a work tree')
  return { mainCheckout: path.resolve(cwd, gitDir) === path.resolve(cwd, commonDir) }
}

interface BaseRef {
  name: string
  ref: string
}

const REMOTE_REF_PREFIX = 'refs/remotes/origin/'
const DEFAULT_BRANCH_NAMES: readonly string[] = ['main', 'master']

/** The hint when a ref for it exists (the remote's first), else the remote's default branch, else main or master there. */
async function resolveBase(git: Git, hint: string): Promise<BaseRef | null> {
  const exists = async (ref: string): Promise<boolean> => (await optional(git, 'show-ref', '--verify', '--quiet', ref)) !== null
  const remote = (name: string): BaseRef => ({ name, ref: `${REMOTE_REF_PREFIX}${name}` })
  const hinted = hint ? [remote(hint), { name: hint, ref: `refs/heads/${hint}` }] : []
  for (const candidate of hinted) if (await exists(candidate.ref)) return candidate
  const target = await optional(git, 'symbolic-ref', '--quiet', `${REMOTE_REF_PREFIX}HEAD`)
  const defaults = target?.startsWith(REMOTE_REF_PREFIX) ? [target.slice(REMOTE_REF_PREFIX.length)] : []
  for (const candidate of [...defaults, ...DEFAULT_BRANCH_NAMES].map(remote)) if (await exists(candidate.ref)) return candidate
  return null
}

interface BaseComparison {
  aheadOfBase: number | null
  mergedIntoBase: boolean | null
  mergeBase: string | null
}

const NO_COMPARISON: BaseComparison = { aheadOfBase: null, mergedIntoBase: null, mergeBase: null }
const EXIT_TO_BOOLEAN: Readonly<Record<string, boolean>> = { '0': true, '1': false }

/** How `tip` relates to the base. Each part is null when it could not be read. */
async function compareWithBase(git: Git, tip: string, base: BaseRef): Promise<BaseComparison> {
  const [count, ancestor, common] = await Promise.all([
    git('rev-list', '--count', `${base.ref}..${tip}`),
    git('merge-base', '--is-ancestor', tip, base.ref),
    git('merge-base', tip, base.ref)
  ])
  const ahead = count.stdout.trim()
  return {
    aheadOfBase: count.code === 0 && /^\d+$/.test(ahead) ? Number(ahead) : null,
    mergedIntoBase: EXIT_TO_BOOLEAN[String(ancestor.code)] ?? null,
    mergeBase: common.code === 0 ? common.stdout.trim() || null : null
  }
}

/** Fails when HEAD moved between reading the tip and the status: the two would describe different commits. */
function checkSameCommit(tip: string, statusText: string): void {
  if (/^# branch\.oid (\S+)/m.exec(statusText)?.[1] !== tip) throw new GitReadError('HEAD moved during the read')
}

async function readFact(git: Git, cwd: string, baseHint: string): Promise<{ fact: GitFact; mergeBase: string | null }> {
  const [layout, tip, statusText, remoteUrl, base] = await Promise.all([
    readLayout(git, cwd),
    required(git, 'rev-parse', '--verify', 'HEAD'),
    required(git, '--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=normal'),
    optional(git, 'config', '--get', 'remote.origin.url'),
    resolveBase(git, baseHint)
  ])
  checkSameCommit(tip, statusText)
  const [compared, commitSeconds] = await Promise.all([
    base ? compareWithBase(git, tip, base) : NO_COMPARISON,
    required(git, 'log', '-1', '--no-show-signature', '--format=%ct', tip)
  ])
  if (!/^\d+$/.test(commitSeconds)) throw new GitReadError('git log gave no commit time')
  const status = parseStatusV2(statusText)
  const remote = remoteUrl ? parseRemoteUrl(remoteUrl) : null
  const fact: GitFact = {
    tip,
    branch: status.branch,
    dirty: status.dirty,
    untracked: status.untracked,
    upstream: status.upstream,
    ahead: status.ahead,
    base: base?.name ?? null,
    aheadOfBase: compared.aheadOfBase,
    mergedIntoBase: compared.mergedIntoBase,
    mainCheckout: layout.mainCheckout,
    remoteRepo: remote?.repo ?? null,
    remoteHost: remote?.host ?? null,
    lastCommitAt: Number(commitSeconds) * 1000
  }
  return { fact, mergeBase: compared.mergeBase }
}

/**
 * The git facts of one worktree, and the merge base with its base branch. Null when the folder is
 * missing, is not the top of a work tree, has no commit, or a required read failed. The upstream
 * and base are as of the last fetch: this reads no network.
 */
export async function collectGitFact(git: GitRunner, worktreePath: string, baseHint: string): Promise<{ fact: GitFact; mergeBase: string | null } | null> {
  try {
    return await readFact((...args) => git(worktreePath, args), worktreePath, baseHint)
  } catch (err: unknown) {
    if (err instanceof GitReadError) return null
    throw err
  }
}

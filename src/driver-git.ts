/**
 * Git facts of the session driver (docs/session-driver.md §2): what one worktree holds, read
 * without a fetch, without the network and without taking a lock an agent could run into.
 *
 * A worktree whose required reads do not all succeed gives no fact at all, so a half-read tree
 * can never look clean, pushed or merged.
 *
 * The worktree and its repository's own configuration belong to the agent, so nothing they name is
 * run. Settings that name a program are overridden, and a repository that defines a filter program,
 * which `git status` would run and no setting turns off, is not read at all, unless it is an exact
 * copy of the owner's own.
 */
import { execFile, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { cleanText } from './driver-scrub'
import type { GitFact } from './driver-types'
import { buildTestEnv } from './pr-lifecycle-test'

export interface GitResult {
  /** Exit code; null when git could not be started, was stopped at the time limit or wrote too much. */
  code: number | null
  stdout: string
  stderr: string
}

export type GitRunner = (cwd: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<GitResult>

const GIT_TIMEOUT_MS = 15_000
/** Room for a full file list or the text diff of a large branch. */
export const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const OUTPUT_LIMIT_ERROR = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'

/**
 * The environment git runs in. `source` is cut down to the allowlist gates use, which has no `GIT_`
 * variable and nothing that looks like a secret: a repository can make git start a program, and
 * that program would see all of it. The rest keeps git off the network and off forged history.
 */
export function buildGitEnv(source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return {
    ...buildTestEnv(source).env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: os.devNull,
    GIT_ALLOW_PROTOCOL: '',
    GIT_ASKPASS: ''
  }
}

/** Settings that win over the repository's own, so none of the programs it can name is started. */
const SAFE_CONFIG: readonly string[] = [
  'core.fsmonitor=false',
  `core.hooksPath=${os.devNull}`,
  'protocol.allow=never',
  'core.pager=cat',
  'credential.helper=',
  'diff.external=',
  'core.sshCommand=false',
  // The long forms run a git inside the submodule, where the submodule's own configuration counts.
  'diff.submodule=short',
  // A commit-graph file is only a cache, and a forged one can change what is an ancestor of what.
  'core.commitGraph=false',
  // GIT_GRAFT_FILE is set, and git prints a hint about it on every call.
  'advice.graftFileDeprecated=false'
]
const DIFF_COMMANDS: ReadonlySet<string> = new Set(['diff', 'diff-tree', 'diff-index', 'diff-files', 'log', 'show'])
/** Needed besides the settings: git tries to run an empty `diff.external`, and drivers have names of their own. */
const DIFF_FLAGS: readonly string[] = ['--no-ext-diff', '--no-textconv']
/** Git looks for changes inside a submodule by running there, where the submodule's own filters count. */
const SUBMODULE_FLAG = '--ignore-submodules=dirty'

function safetyFlags(command: string | undefined): readonly string[] {
  if (command === 'status') return [SUBMODULE_FLAG]
  return command !== undefined && DIFF_COMMANDS.has(command) ? [...DIFF_FLAGS, SUBMODULE_FLAG] : []
}

/** Options git takes before the subcommand whose value is the next argument. */
const OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path'])

/** Where the subcommand is in `args`, past any options a caller put before it; -1: there is none. */
function subcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    if (OPTIONS_WITH_VALUE.has(args[i])) i += 1
    else if (!args[i].startsWith('-')) return i
  }
  return -1
}

/** The full argument list for one git call in `cwd`. */
export function buildGitArgs(cwd: string, args: readonly string[]): string[] {
  const at = subcommandIndex(args)
  return ['-C', cwd, ...SAFE_CONFIG.flatMap((c) => ['-c', c]), ...args.slice(0, at + 1), ...safetyFlags(args[at]), ...args.slice(at + 1)]
}

/** Git processes at a time, over every runner and worktree. The time limit of a call starts when its process does. */
export const GIT_MAX_CONCURRENT = 4
let gitRunning = 0
const gitQueue: Array<() => void> = []

/** Runs `task` when a place is free, first come first served. `task` must not wait for another place. */
async function withGitSlot<T>(task: () => Promise<T>): Promise<T> {
  if (gitRunning < GIT_MAX_CONCURRENT) gitRunning += 1
  else await new Promise<void>((resolve) => gitQueue.push(resolve))
  try {
    return await task()
  } finally {
    // The place goes straight to the next call in line, so no later one can take it first.
    const next = gitQueue.shift()
    if (next) next()
    else gitRunning -= 1
  }
}

/**
 * Runs git with an argument list and no shell. Never throws: a failure to run is `code: null`.
 * A command that reads tracked files of the worktree (`status`, `diff` against it) can still run a
 * filter program: ask `gitFactProblem` first.
 */
export const nodeGitRunner: GitRunner = createGitRunner()

/** `execFile` as this file uses it; a test puts its own in place. */
export type GitExec = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  done: (err: ExecFileException | null, stdout: string, stderr: string) => void
) => void

/** `nodeGitRunner` with an output limit of its own. Output over the limit is dropped whole, never cut. */
export function createGitRunner(maxOutputBytes: number = GIT_MAX_OUTPUT_BYTES, exec: GitExec = execFile): GitRunner {
  const run = (cwd: string, args: readonly string[], timeout: number): Promise<GitResult> => new Promise((resolve) => {
    const options = { env: buildGitEnv(), timeout, maxBuffer: maxOutputBytes, encoding: 'utf8' as const, windowsHide: true }
    try {
      exec('git', buildGitArgs(cwd, args), options, (err, stdout, stderr) => {
        if (!err) resolve({ code: 0, stdout, stderr })
        else if ((err as NodeJS.ErrnoException).code === OUTPUT_LIMIT_ERROR) resolve({ code: null, stdout: '', stderr: `git wrote more than ${maxOutputBytes} bytes` })
        else if (typeof err.code === 'number') resolve({ code: err.code, stdout, stderr })
        else resolve({ code: null, stdout, stderr: stderr || err.message })
      })
    } catch (err: unknown) {
      // An argument git cannot be given at all, such as a path with a NUL in it.
      resolve({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
    }
  })
  return (cwd, args, opts = {}) => withGitSlot(() => run(cwd, args, opts.timeoutMs ?? GIT_TIMEOUT_MS))
}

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

/** Scopes the owner controls. Every other scope, or one git does not name, counts as the repository's. */
const OWNER_SCOPES: ReadonlySet<string> = new Set(['system', 'global'])
/** What defines a filter program: git's own keys, and the programs git-lfs runs inside its filter. */
const FILTER_KEY_RE = /^filter\.[^]*\.(?:clean|smudge|process|required)$/i
const LFS_EXTENSION_KEY_RE = /^lfs\.extension\.[^]*\.(?:clean|smudge)$/i
const MAX_KEY_CHARS = 80

interface ConfigEntry {
  owner: boolean
  key: string
  /** Undefined for a key written without a value, which is not the same as an empty one. */
  value: string | undefined
}

/** Reads `config --list --show-scope -z`: scope, then the key and its value on separate lines, each ended by a NUL. */
function parseConfigList(text: string): ConfigEntry[] {
  const fields = text.split('\0')
  return fields.flatMap((field, i) => {
    if (i % 2 === 0) return []
    const at = field.indexOf('\n')
    const [key, value] = at < 0 ? [field, undefined] : [field.slice(0, at), field.slice(at + 1)]
    return [{ owner: OWNER_SCOPES.has(fields[i - 1]), key, value }]
  })
}

/**
 * The first key by which the repository names a program the owner's configuration does not. A copy
 * of the owner's own filter, as `git lfs install --local` writes, runs what the owner trusts
 * already: each value must equal the owner's value in force, which git lists last.
 */
function foreignFilterKey(entries: readonly ConfigEntry[]): string | undefined {
  const trusted = new Map(entries.filter((e) => e.owner).map((e) => [e.key, e.value]))
  const isCopy = (e: ConfigEntry): boolean => trusted.has(e.key) && trusted.get(e.key) === e.value
  return entries.find((e) => !e.owner && (LFS_EXTENSION_KEY_RE.test(e.key) || (FILTER_KEY_RE.test(e.key) && !isCopy(e))))?.key
}

/**
 * Why the driver does not read this repository, as one line with secrets redacted; null when it may. It reads
 * configuration only, so it is safe on any repository, and never quotes a value. Filters from the
 * owner's own global or system configuration, such as git-lfs, and exact copies are no problem.
 */
export async function gitFactProblem(git: GitRunner, worktreePath: string): Promise<string | null> {
  const res = await git(worktreePath, ['config', '--list', '--show-scope', '-z'])
  if (res.code !== 0) return "the repository's git configuration could not be read"
  const foreign = foreignFilterKey(parseConfigList(res.stdout))
  if (foreign === undefined) return null
  const key = cleanText(foreign).replace(/[\p{C}\p{Z}]+/gu, ' ').slice(0, MAX_KEY_CHARS)
  return `the repository's own git configuration defines a filter program (${key}) that is not the owner's; the driver does not run it`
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

/** A base branch, and the ref to compare with; null when the named base has none here. */
type ResolvedBase = BaseRef | { name: string; ref: null }

const REMOTE_REF_PREFIX = 'refs/remotes/origin/'
const LOCAL_REF_PREFIX = 'refs/heads/'
const DEFAULT_BRANCH_NAMES: readonly string[] = ['main', 'master']

/**
 * The named base (the remote's branch first, then a local one). One that is not here has no ref and
 * is never replaced: a comparison with another branch would be reported as one with it. With no base
 * named, the remote's default branch, else main or master there.
 */
async function resolveBase(git: Git, hint: string): Promise<ResolvedBase | null> {
  const exists = async (ref: string): Promise<boolean> => (await optional(git, 'show-ref', '--verify', '--quiet', ref)) !== null
  const remote = (name: string): BaseRef => ({ name, ref: `${REMOTE_REF_PREFIX}${name}` })
  if (hint) {
    for (const ref of [remote(hint).ref, `${LOCAL_REF_PREFIX}${hint}`]) if (await exists(ref)) return { name: hint, ref }
    return { name: hint, ref: null }
  }
  const target = await optional(git, 'symbolic-ref', '--quiet', `${REMOTE_REF_PREFIX}HEAD`)
  const defaults = target?.startsWith(REMOTE_REF_PREFIX) ? [target.slice(REMOTE_REF_PREFIX.length)] : []
  for (const candidate of [...defaults, ...DEFAULT_BRANCH_NAMES].map(remote)) if (await exists(candidate.ref)) return candidate
  return null
}

/** As git shortens it: `origin/main`, or `main` for a local branch. */
function shortRef(ref: string): string {
  return ref.startsWith(LOCAL_REF_PREFIX) ? ref.slice(LOCAL_REF_PREFIX.length) : `origin/${ref.slice(REMOTE_REF_PREFIX.length)}`
}

interface BaseComparison {
  aheadOfBase: number | null
  mergedIntoBase: boolean | null
  mergeBase: string | null
}

const NO_COMPARISON: BaseComparison = { aheadOfBase: null, mergedIntoBase: null, mergeBase: null }
const EXIT_TO_BOOLEAN: Readonly<Record<string, boolean | undefined>> = { '0': true, '1': false }

/**
 * How `tip` relates to the base. Each part is null when it could not be read. All are when the
 * ancestor check fails, as with a missing commit: `rev-list` then still gives a number, a wrong one.
 */
async function compareWithBase(git: Git, tip: string, baseRef: string): Promise<BaseComparison> {
  const [count, ancestor, common] = await Promise.all([
    git('rev-list', '--count', `${baseRef}..${tip}`),
    git('merge-base', '--is-ancestor', tip, baseRef),
    git('merge-base', tip, baseRef)
  ])
  const mergedIntoBase = EXIT_TO_BOOLEAN[String(ancestor.code)]
  if (mergedIntoBase === undefined) return NO_COMPARISON
  const ahead = count.stdout.trim()
  return {
    aheadOfBase: count.code === 0 && /^\d+$/.test(ahead) ? Number(ahead) : null,
    mergedIntoBase,
    mergeBase: common.code === 0 ? common.stdout.trim() || null : null
  }
}

/** Fails when HEAD moved between reading the tip and the status: the two would describe different commits. */
function checkSameCommit(tip: string, statusText: string): void {
  if (/^# branch\.oid (\S+)/m.exec(statusText)?.[1] !== tip) throw new GitReadError('HEAD moved during the read')
}

const NO_UPSTREAM: Pick<GitFact, 'upstream' | 'ahead'> = { upstream: null, ahead: null }

/**
 * The remote branch HEAD tracks. Only a branch of `origin` is one: `status` shortens names, so a
 * local branch called `origin/x`, or another remote's, would look the same there.
 */
async function readUpstream(git: Git, status: StatusV2): Promise<Pick<GitFact, 'upstream' | 'ahead'>> {
  if (status.detached || !status.upstream) return NO_UPSTREAM
  const line = await required(git, 'for-each-ref', '--format=%(upstream:remotename) %(upstream)', `refs/heads/${status.branch}`)
  const [remote, ref = ''] = line.split(' ')
  if (remote !== 'origin' || !ref.startsWith(REMOTE_REF_PREFIX)) return NO_UPSTREAM
  return { upstream: `origin/${ref.slice(REMOTE_REF_PREFIX.length)}`, ahead: status.ahead }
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
  const status = parseStatusV2(statusText)
  const [compared, tracked, commitSeconds] = await Promise.all([
    base?.ref ? compareWithBase(git, tip, base.ref) : NO_COMPARISON,
    readUpstream(git, status),
    required(git, 'log', '-1', '--no-show-signature', '--format=%ct', tip)
  ])
  if (!/^\d+$/.test(commitSeconds)) throw new GitReadError('git log gave no commit time')
  const remote = remoteUrl ? parseRemoteUrl(remoteUrl) : null
  const fact: GitFact = {
    tip,
    branch: status.branch,
    dirty: status.dirty,
    untracked: status.untracked,
    upstream: tracked.upstream,
    ahead: tracked.ahead,
    base: base?.name ?? null,
    baseRef: base?.ref ? shortRef(base.ref) : null,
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
 * missing, is not the top of a work tree, has no commit, defines a filter program (see
 * `gitFactProblem`), or a required read failed. The upstream and base are as of the last fetch: this
 * reads no network. Changes inside a submodule are not counted, only a changed submodule commit is.
 */
export async function collectGitFact(git: GitRunner, worktreePath: string, baseHint: string): Promise<{ fact: GitFact; mergeBase: string | null } | null> {
  if ((await gitFactProblem(git, worktreePath)) !== null) return null
  try {
    return await readFact((...args) => git(worktreePath, args), worktreePath, baseHint)
  } catch (err: unknown) {
    if (err instanceof GitReadError) return null
    throw err
  }
}

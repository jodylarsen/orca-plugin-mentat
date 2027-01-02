/**
 * Git facts of the session driver (docs/session-driver.md §2): what one worktree holds, read
 * without a fetch, without the network and without taking a lock an agent could run into.
 *
 * A worktree whose required reads do not all succeed gives no fact at all, so a half-read tree
 * can never look clean, pushed or merged.
 *
 * Nothing a git configuration names is run, whoever wrote it. Settings that name a program are
 * overridden, and so is every filter (src/driver-git-filters.ts). Without its filter git cannot tell
 * whether a file changed: the tree is then unknown, neither clean nor dirty.
 */
import { landedFacts } from './driver-git-landed'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, type ChildProcess, type ExecFileException, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONFIG_LIST, FILTER_QUESTION, filtersOff, isSameFilters, uncertainChange, withGitOptions } from './driver-git-filters'
import { cleanText } from './driver-scrub'
import { machinePaths, noTrustedFolder, trustedEnvironment, type Environment, type PathLookup } from './driver-trusted-path'
import type { GitFact } from './driver-types'
import { buildTestEnv } from './pr-lifecycle-test'

export interface GitResult {
  /** Exit code; null when git could not be started, was stopped at the time limit or wrote too much. */
  code: number | null
  stdout: string
  stderr: string
  /** Why git was not started at all, in the driver's own words. */
  notRun?: string
}

export interface GitCallOptions {
  timeoutMs?: number
  /** Text for git's standard input. */
  input?: string
}

export type GitRunner = (cwd: string, args: readonly string[], opts?: GitCallOptions) => Promise<GitResult>

const GIT_TIMEOUT_MS = 15_000
/** Room for a full file list or the text diff of a large branch. */
export const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const OUTPUT_LIMIT_ERROR = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'

/**
 * The environment git runs in. `source` is cut down to the allowlist gates use, which has no `GIT_`
 * variable and nothing that looks like a secret: a repository can make git start a program, and
 * that program would see all of it. The rest keeps git off the network and off forged history.
 */
export function buildGitEnv(source: Environment = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  return {
    ...buildTestEnv(source, [], platform).env,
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

/**
 * The environment of one git call in `cwd`: git starts programs by name, and with a relative entry in
 * PATH, or one that leads into the worktree, an agent's own `git` could be one of them. Null when PATH
 * has no folder left; git is not started then.
 */
export function gitEnvironment(cwd: string, source: Environment = process.env, machine: Partial<PathLookup> = {}): Environment | null {
  const { platform = process.platform, pathApi = path } = machine
  return trustedEnvironment(buildGitEnv(source, platform), { ...machinePaths(source, platform), ...machine, worktree: pathApi.resolve(cwd) })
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

/** The place the calls of `inOneGitSlot` run in, for as long as it is held. */
const heldSlot = new AsyncLocalStorage<{ held: boolean }>()

/** Runs `task` when a place is free, first come first served; at once inside a place that is held. */
async function withGitSlot<T>(task: () => Promise<T>): Promise<T> {
  if (heldSlot.getStore()?.held) return task()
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

/** Runs `task` in one place, so that its git calls follow each other and none of them waits in line. It makes one call at a time. */
async function inOneGitSlot<T>(task: () => Promise<T>): Promise<T> {
  return withGitSlot(() => {
    const slot = { held: true }
    return heldSlot.run(slot, async () => {
      try {
        return await task()
      } finally {
        slot.held = false
      }
    })
  })
}

/**
 * Runs git with an argument list and no shell. Never throws: a failure to run is `code: null`.
 * A command that reads tracked files of the worktree (`status`, `diff` against it) can still run a
 * filter program: give it the options of `filtersOff`.
 */
export const nodeGitRunner: GitRunner = createGitRunner()

/** `execFile` as this file uses it; a test puts its own in place. */
export type GitExec = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  done: (err: ExecFileException | null, stdout: string, stderr: string) => void
) => ChildProcess | void

/** Writes git's standard input. That git ended before it read all of it shows in its exit code. */
function feed(child: ChildProcess | void, input: string): void {
  child?.stdin?.on('error', () => {})
  child?.stdin?.end(input)
}

/** `nodeGitRunner` with an output limit of its own. Output over the limit is dropped whole, never cut. */
export function createGitRunner(maxOutputBytes: number = GIT_MAX_OUTPUT_BYTES, exec: GitExec = execFile): GitRunner {
  const run = (cwd: string, args: readonly string[], { timeoutMs: timeout = GIT_TIMEOUT_MS, input }: GitCallOptions): Promise<GitResult> => new Promise((resolve) => {
    const env = gitEnvironment(cwd)
    if (!env) {
      // Of a worktree that is gone nobody can tell what leads into it.
      const notRun = `git is not run: ${fs.existsSync(cwd) ? noTrustedFolder('it') : `the folder ${cwd} cannot be read`}`
      resolve({ code: null, stdout: '', stderr: notRun, notRun })
      return
    }
    const options = { env: { ...env }, timeout, maxBuffer: maxOutputBytes, encoding: 'utf8' as const, windowsHide: true }
    try {
      const child = exec('git', buildGitArgs(cwd, args), options, (err, stdout, stderr) => {
        if (!err) resolve({ code: 0, stdout, stderr })
        else if ((err as NodeJS.ErrnoException).code === OUTPUT_LIMIT_ERROR) resolve({ code: null, stdout: '', stderr: `git wrote more than ${maxOutputBytes} bytes` })
        else if (typeof err.code === 'number') resolve({ code: err.code, stdout, stderr })
        else resolve({ code: null, stdout, stderr: stderr || err.message })
      })
      if (input !== undefined) feed(child, input)
    } catch (err: unknown) {
      // An argument git cannot be given at all, such as a path with a NUL in it.
      resolve({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) })
    }
  })
  return (cwd, args, opts = {}) => withGitSlot(() => run(cwd, args, opts))
}

export interface StatusV2 {
  /** The commit HEAD was at; empty when git gave none. */
  oid: string
  /** Empty when HEAD is detached. */
  branch: string
  detached: boolean
  upstream: string | null
  /** Null without an upstream, or when the upstream branch no longer exists. */
  ahead: number | null
  behind: number | null
  dirty: number
  untracked: number
  /**
   * Files on disk that git compared with the index and found different: the ones whose filter
   * matters. Staged changes, deletions, conflicts and submodules are not among them.
   */
  worktreeChanges: string[]
}

const OID_PREFIX = '# branch.oid '
const HEAD_PREFIX = '# branch.head '
const UPSTREAM_PREFIX = '# branch.upstream '
const AHEAD_BEHIND_RE = /^# branch\.ab \+(\d+) -(\d+)$/
const CHANGED_ENTRY_RE = /^[12u] /
const RENAMED_ENTRY_RE = /^2 /
const UNTRACKED_ENTRY_RE = /^\? /
/** An ordinary or renamed entry that is no submodule: its state in the worktree, and its path after the fields before it. */
const FILE_ENTRY_RE = /^(?:1 .(.) N\S* (?:\S+ ){5}|2 .(.) N\S* (?:\S+ ){6})([^]*)$/
/** Nothing on disk to compare: the same as the index, or gone. */
const NOT_COMPARED: ReadonlySet<string> = new Set(['.', 'D'])

function valueAfter(lines: readonly string[], prefix: string): string | null {
  return lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) || null
}

/** The headers and entries of `git status -z`, without the old name that follows a renamed entry. */
function statusLines(text: string): string[] {
  const fields = text.split('\0')
  const lines: string[] = []
  for (let i = 0; i < fields.length; i += RENAMED_ENTRY_RE.test(fields[i]) ? 2 : 1) lines.push(fields[i])
  return lines
}

function worktreeChange(line: string): string[] {
  const m = FILE_ENTRY_RE.exec(line)
  return m && !NOT_COMPARED.has(m[1] ?? m[2]) ? [m[3]] : []
}

/** Reads the output of `git status --porcelain=v2 -z`, with or without `--branch`. Ignored files and unknown headers are skipped. */
export function parseStatusV2(text: string): StatusV2 {
  const lines = statusLines(text)
  const head = valueAfter(lines, HEAD_PREFIX) ?? ''
  const detached = head === '(detached)'
  const counts = lines.map((l) => AHEAD_BEHIND_RE.exec(l)).find((m) => m !== null)
  return {
    oid: valueAfter(lines, OID_PREFIX) ?? '',
    branch: detached ? '' : head,
    detached,
    upstream: valueAfter(lines, UPSTREAM_PREFIX),
    ahead: counts ? Number(counts[1]) : null,
    behind: counts ? Number(counts[2]) : null,
    dirty: lines.filter((l) => CHANGED_ENTRY_RE.test(l)).length,
    untracked: lines.filter((l) => UNTRACKED_ENTRY_RE.test(l)).length,
    worktreeChanges: lines.flatMap(worktreeChange)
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

/** A filter came or went while the tree was read, so one that was not switched off may have run and the answer is not used. */
export class GitConfigChangedError extends Error {
  constructor() {
    super("the repository's git configuration changed while it was read")
  }
}

type Git = (...args: string[]) => Promise<GitResult>

function requiredOutput(res: GitResult, command: string): string {
  if (res.code !== 0) throw new GitReadError(`git ${command} failed`)
  return res.stdout
}

async function required(git: Git, ...args: string[]): Promise<string> {
  return requiredOutput(await git(...args), args[0]).trim()
}

/** For commands where exit 1 is the answer "no such thing". Any other failure is a failed read. */
async function optional(git: Git, ...args: string[]): Promise<string | null> {
  const res = await git(...args)
  if (res.code === 0) return res.stdout.trim()
  if (res.code === 1) return null
  throw new GitReadError(`git ${args[0]} failed`)
}

/** One git command in the worktree, with this text on its standard input: its output. Throws when it fails. */
export type GitOutput = (args: readonly string[], input?: string) => Promise<string>

export interface TreeStatus {
  /** What `status` printed. */
  output: string
  status: StatusV2
  /** Why it is not known whether the files that look changed are; null when it is known. */
  uncertain: string | null
  /** Options that switch every filter off, for the calls that follow. */
  options: readonly string[]
  /** The configuration, as `CONFIG_LIST` prints it. */
  config: string
}

/**
 * Runs the `status` command with every filter switched off. The filters are found by listing the
 * configuration, so one that comes in between is not switched off and git may run its program. To keep
 * that time short all calls run back to back in one place; to notice it the configuration is listed
 * again right after, and other filters than before throw a `GitConfigChangedError`.
 */
export function readTreeStatus(read: GitOutput, status: readonly string[], question: readonly string[] = FILTER_QUESTION): Promise<TreeStatus> {
  return inOneGitSlot(async () => {
    const config = await read(CONFIG_LIST)
    const off = filtersOff(config)
    if ('problem' in off) throw new GitReadError(off.problem)
    // Looked at also when the status failed: the program of a new filter can be what broke or held it.
    const tried = await read([...off.options, ...status]).then((output) => ({ output }), (failure: unknown) => ({ failure }))
    if (!isSameFilters(off, filtersOff(await read(CONFIG_LIST)))) throw new GitConfigChangedError()
    if ('failure' in tried) throw tried.failure
    const { output } = tried
    const parsed = parseStatusV2(output)
    const uncertain = await uncertainChange(parsed.worktreeChanges, off.names, (paths) => read([...off.options, ...question], paths))
    return { output, status: parsed, uncertain, options: off.options, config }
  })
}

/**
 * Why the driver reads nothing in this repository, as one line with secrets redacted; null when it
 * may: the configuration cannot be read, or it has a filter that cannot be switched off. It reads
 * configuration only, so it is safe on any repository.
 */
export async function gitFactProblem(git: GitRunner, worktreePath: string): Promise<string | null> {
  const res = await git(worktreePath, CONFIG_LIST)
  if (res.code !== 0) return res.notRun ?? 'the git configuration could not be read'
  const off = filtersOff(res.stdout)
  return 'problem' in off ? off.problem : null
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
 * is never replaced: a comparison with another branch would be reported as one with it. `origin/x` is
 * the branch `x` of origin, unless origin has one that is really called `origin/x`. With no base named,
 * the remote's default branch, else main or master there.
 */
async function resolveBase(git: Git, hint: string): Promise<ResolvedBase | null> {
  const exists = async (ref: string): Promise<boolean> => (await optional(git, 'show-ref', '--verify', '--quiet', ref)) !== null
  const remote = (name: string): BaseRef => ({ name, ref: `${REMOTE_REF_PREFIX}${name}` })
  if (hint) {
    const name = hint.replace(/^origin\/(?=.)/, '')
    // Not a local branch called `origin/x`: in short form it could not be told from the one on origin.
    for (const base of [remote(hint), remote(name), { name, ref: `${LOCAL_REF_PREFIX}${name}` }]) if (await exists(base.ref)) return base
    return { name, ref: null }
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
function checkSameCommit(tip: string, { oid }: StatusV2): void {
  if (oid !== tip) throw new GitReadError('HEAD moved during the read')
}

/**
 * The remote `branch` is set to track, from the output of `CONFIG_LIST`; null for `origin`, for a
 * branch of this repository and for none. `status` names no upstream when the remote has no fetch rule
 * or is given as a URL, so the setting itself is read. A URL can hold a password, which is redacted.
 */
function otherRemote(config: string, branch: string): string | null {
  const remote = lastValue(config, `branch.${branch}.remote`)
  return branch === '' || ['', '.', 'origin'].includes(remote) ? null : shownRemote(remote)
}

/** The value of a setting in the output of `CONFIG_LIST`, where the last entry of a key wins; empty when it is not set. */
function lastValue(config: string, key: string): string {
  const prefix = `${key}\n`
  return config.split('\0').filter((entry) => entry.startsWith(prefix)).at(-1)?.slice(prefix.length) ?? ''
}

const shownRemote = (remote: string): string => cleanText(remote.replace(/\/\/[^/]*@/, '//'))

/**
 * The remote git pushes `branch` to by a setting of its own, from the output of `CONFIG_LIST`, which has
 * variable names in lower case; null for `origin` and for none. The branch's setting comes before the
 * repository's. An empty one is none, so what is set for the repository then counts.
 */
function otherPushRemote(config: string, branch: string): GitFact['pushRemote'] | null {
  if (branch === '') return null
  const own = lastValue(config, `branch.${branch}.pushremote`)
  const remote = own || lastValue(config, 'remote.pushdefault')
  return remote === '' || remote === 'origin' ? null : { name: shownRemote(remote), from: own ? 'branch' : 'default' }
}

type RemoteBranches = Pick<GitFact, 'upstream' | 'ahead' | 'tracked'>

/** What HEAD is set to track, by its remote and full ref, whether or not that still exists; null when it is nothing. */
async function trackedRef(git: Git, status: StatusV2): Promise<{ remote: string; ref: string } | null> {
  if (!status.upstream) return null
  // `status` shortens names, so a local branch called `origin/x`, or another remote's, would look the same there.
  const line = await required(git, 'for-each-ref', '--format=%(upstream:remotename) %(upstream)', `${LOCAL_REF_PREFIX}${status.branch}`)
  const [remote, ref = ''] = line.split(' ')
  return { remote, ref }
}

/** Commits on `tip` that `ref` lacks; null when there is no such ref. One that is there and cannot be compared is a failed read. */
async function commitsMissing(git: Git, tip: string, ref: string): Promise<number | null> {
  if ((await optional(git, 'show-ref', '--verify', '--quiet', ref)) === null) return null
  if ((await optional(git, 'merge-base', '--is-ancestor', tip, ref)) !== null) return 0
  const count = await required(git, 'rev-list', '--count', `${ref}..${tip}`)
  if (!/^[1-9]\d*$/.test(count)) throw new GitReadError('git rev-list gave no usable count')
  return Number(count)
}

/**
 * The branches of `origin` that can hold HEAD's work: the one of the same name, which a push updates
 * with or without `-u`, and the one HEAD is set to track when that has another name. Which of them
 * counts is for `remoteBranch` in src/work-item.ts: a branch made from the base tracks the base.
 */
async function readRemoteBranches(git: Git, status: StatusV2, tip: string): Promise<RemoteBranches> {
  if (status.detached) return { upstream: null, ahead: null }
  const own = `${REMOTE_REF_PREFIX}${status.branch}`
  const tracked = await trackedRef(git, status)
  const ofOrigin = tracked?.remote === 'origin' && tracked.ref.startsWith(REMOTE_REF_PREFIX)
  // Another remote is set up to write there, so the reference says nothing about `origin`.
  if (tracked?.ref === own && !ofOrigin) return { upstream: null, ahead: null }
  const other = ofOrigin && tracked.ref !== own ? tracked.ref : null
  const [ahead, otherAhead] = await Promise.all([commitsMissing(git, tip, own), other ? commitsMissing(git, tip, other) : null])
  return {
    upstream: ahead !== null || tracked?.ref === own ? shortRef(own) : null,
    ahead,
    ...(other ? { tracked: { name: shortRef(other), ahead: otherAhead } } : {})
  }
}

const FACT_STATUS: readonly string[] = ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=normal']

/** The fact, from the tree that was read just before. `git` has the filters of that read switched off. */
async function readFact(git: Git, cwd: string, baseHint: string, { status, uncertain, config }: TreeStatus): Promise<{ fact: GitFact; mergeBase: string | null }> {
  const [layout, tip, remoteUrl, base] = await Promise.all([
    readLayout(git, cwd),
    required(git, 'rev-parse', '--verify', 'HEAD'),
    optional(git, 'config', '--get', 'remote.origin.url'),
    resolveBase(git, baseHint)
  ])
  checkSameCommit(tip, status)
  const [compared, remotes, commitSeconds] = await Promise.all([
    base?.ref ? compareWithBase(git, tip, base.ref) : NO_COMPARISON,
    readRemoteBranches(git, status, tip),
    required(git, 'log', '-1', '--no-show-signature', '--format=%ct', tip)
  ])
  if (!/^\d+$/.test(commitSeconds)) throw new GitReadError('git log gave no commit time')
  const landed = compared.mergedIntoBase !== null && base?.ref ? await landedFacts(git, base.ref, tip, compared.mergeBase, compared.mergedIntoBase) : {}
  const remote = remoteUrl ? parseRemoteUrl(remoteUrl) : null
  const other = otherRemote(config, status.branch)
  const pushRemote = other === null ? otherPushRemote(config, status.branch) : null
  const fact: GitFact = {
    tip,
    branch: status.branch,
    dirty: status.dirty,
    untracked: status.untracked,
    ...(uncertain !== null ? { treeUnknown: uncertain } : {}),
    ...remotes,
    ...(other !== null ? { otherRemote: other } : {}),
    ...(pushRemote ? { pushRemote } : {}),
    base: base?.name ?? null,
    baseRef: base?.ref ? shortRef(base.ref) : null,
    aheadOfBase: compared.aheadOfBase,
    mergedIntoBase: compared.mergedIntoBase,
    ...landed,
    mainCheckout: layout.mainCheckout,
    remoteRepo: remote?.repo ?? null,
    remoteHost: remote?.host ?? null,
    lastCommitAt: Number(commitSeconds) * 1000
  }
  return { fact, mergeBase: compared.mergeBase }
}

/**
 * The git facts of one worktree, and the merge base with its base branch. Null when the folder is
 * missing, is not the top of a work tree, has no commit, has a filter that cannot be switched off (see
 * `gitFactProblem`), or a required read failed. The branches of `origin` are as of the last fetch or
 * push: this reads no network. Changes inside a submodule are not counted, only a changed submodule commit is.
 * Throws a `GitConfigChangedError` when a filter came or went while the tree was read.
 */
export async function collectGitFact(git: GitRunner, worktreePath: string, baseHint: string): Promise<{ fact: GitFact; mergeBase: string | null } | null> {
  const read: GitOutput = async (args, input) => requiredOutput(await git(worktreePath, args, input === undefined ? undefined : { input }), args[subcommandIndex(args)] ?? '')
  try {
    const tree = await readTreeStatus(read, FACT_STATUS)
    const off = withGitOptions(git, tree.options)
    return await readFact((...args) => off(worktreePath, args), worktreePath, baseHint, tree)
  } catch (err: unknown) {
    if (err instanceof GitReadError) return null
    throw err
  }
}

/**
 * The one way the PR review tool runs git. The same input must give the same bytes whatever
 * the caller's, the system's or the repository's git settings say, and nothing a repository
 * names (an external diff, a text conversion, a file system monitor, a pager, a replacement
 * object) may change them or run a program.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports
 * only. git runs through `execFile` with an argument list and no shell, from a trusted
 * working folder, and the forge token is never passed to it.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const GIT_TIMEOUT_MS = 120_000
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const STDERR_MAX_CHARS = 300
const STDERR_KEEP_BYTES = 64 * 1024

/** Variables that can point git elsewhere, change how paths match, or add a program. Matched without regard to case. */
const DROPPED_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_COMMON_DIR',
  'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_ATTR_SOURCE', 'GIT_EXEC_PATH', 'GIT_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND',
  'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_LITERAL_PATHSPECS',
  'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_REPLACE_REF_BASE'
])
/** Whole families dropped by prefix: GIT_CONFIG, GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n, GIT_TRACE, GIT_TRACE2_EVENT, ... */
const DROPPED_ENV_PREFIXES = ['GIT_CONFIG', 'GIT_TRACE']

/** A copy of `base` that git can be run with: nothing that redirects it, and the fixed values set. */
export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase()
    if (DROPPED_ENV.has(upper) || DROPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue
    env[key] = value
  }
  return Object.assign(env, {
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_GRAFT_FILE: os.devNull,
    // An empty shallow file: a forged .git/shallow cannot cut the history short. (On git 2.56 this makes a shallow repo
    // show its full history if the objects exist, and fail with a missing-object error if they do not.)
    GIT_SHALLOW_FILE: os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOW_PROTOCOL: '',
    LC_ALL: 'C'
  })
}

/** The leading arguments of every call. */
export const GIT_STABLE_ARGS: readonly string[] = [
  '--no-replace-objects',
  '-c', 'core.quotePath=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'protocol.allow=never',
  '-c', 'core.attributesFile=',
  // A submodule diff runs a child git inside the submodule that gets none of these flags, so a
  // program named in the submodule's own config could run. The short form never opens it.
  '-c', 'diff.submodule=short',
  '-c', 'diff.ignoreSubmodules=none',
  // A commit-graph file can falsify ancestry, and is only a cache.
  '-c', 'core.commitGraph=false',
  '-c', 'gc.writeCommitGraph=false',
  // Settings that change the bytes of a diff.
  '-c', 'diff.suppressBlankEmpty=false',
  '-c', 'diff.renameLimit=32767',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  '-c', 'diff.wsErrorHighlight=none',
  '-c', 'color.diff=false',
  '--literal-pathspecs'
]

/** What a `git diff` needs to print the same text for the same commits. Put them after `diff`. */
export const GIT_DIFF_ARGS: readonly string[] = [
  '--text',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '-U3',
  '--inter-hunk-context=0',
  '--diff-algorithm=myers',
  '--indent-heuristic',
  '--submodule=short',
  '--ignore-submodules=none',
  // No order file: the null device (Git for Windows maps /dev/null too), so diff.orderFile cannot reorder files.
  '-O/dev/null',
  '-M',
  '--full-index'
]

const resolved = new Map<string, string>()

function pathValue(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === 'PATH' && typeof value === 'string') return value
  return ''
}

function isUsableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface ResolveDeps {
  platform?: NodeJS.Platform
  /** Whether `file` is a usable executable. Tests inject a listing. */
  isUsable?: (file: string) => boolean
}

/**
 * The absolute path of git, from absolute PATH entries only: an empty or relative entry (and so
 * the current folder, which Windows searches first) is skipped. On Windows only `git.exe` is
 * taken: an extensionless `git` is a shell wrapper that `execFile` cannot run. The answer is
 * cached per PATH value; a failure is not.
 */
export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env, deps: ResolveDeps = {}): string {
  const platform = deps.platform ?? process.platform
  const isUsable = deps.isUsable ?? isUsableFile
  const flavour = platform === 'win32' ? path.win32 : path.posix
  const value = pathValue(env)
  const key = `${platform}\0${value}`
  const cached = resolved.get(key)
  if (cached) return cached
  const name = platform === 'win32' ? 'git.exe' : 'git'
  for (const dir of value.split(flavour.delimiter)) {
    if (!dir || !flavour.isAbsolute(dir)) continue
    const candidate = flavour.join(dir, name)
    if (isUsable(candidate)) {
      resolved.set(key, candidate)
      return candidate
    }
  }
  throw new Error('git is not installed, or is not in an absolute folder on the PATH')
}

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitRunOptions {
  timeoutMs?: number
  maxBuffer?: number
  /** Text for git's standard input. */
  input?: string
  /**
   * Allow a subcommand outside the read-only allow-list. Nothing uses this: a command that can touch the
   * work tree or the index (status, add, checkout, stash, ...) can run a `filter.*.clean` program the
   * repository names. Only tests that need such a command set it.
   */
  allowUnsafeSubcommand?: boolean
}

/** git could not run, was refused, ran out of time, or printed more than `maxBuffer` (then `partial` holds what it had printed). */
export class GitError extends Error {
  kind: 'spawn' | 'timeout' | 'too-big' | 'refused'
  partial?: string
  constructor(kind: GitError['kind'], message: string, partial?: string) {
    super(message)
    this.name = 'GitError'
    this.kind = kind
    if (partial !== undefined) this.partial = partial
  }
}

/**
 * The only subcommands runGit runs: read-only plumbing and diffs that touch neither the work tree
 * nor the index, so no `filter.*.clean`, hook or fsmonitor program can run.
 */
const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(['rev-parse', 'merge-base', 'diff', 'cat-file', 'ls-tree', 'show-ref', 'rev-list', 'log', 'for-each-ref'])

/** The subcommand of an argument list, skipping options and the values of -c and -C. Undefined when there is none. */
function subcommandOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-c' || a === '-C') i++
    else if (!a.startsWith('-')) return a
  }
  return undefined
}

/** End a process and everything it started, so a grandchild holding the pipes cannot stop the run from ending. */
export function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {})
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
}

/**
 * Run `git -C <repoDir> <stable args> <args>`. `repoDir` is made absolute first, because git
 * runs from the temp folder, never from the caller's folder or the repository. The repository
 * must be owned by the running user: GIT_CONFIG_GLOBAL is the null device, so `safe.directory`
 * is not honoured, and this tool deliberately does not pass `safe.directory=*`. git's
 * "dubious ownership" message comes back in `stderr`.
 */
export function runGit(repoDir: string, args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const sub = subcommandOf(args)
    if (sub !== undefined && !READ_ONLY_SUBCOMMANDS.has(sub) && !opts.allowUnsafeSubcommand) {
      return reject(new GitError('refused', `git ${sub} is not a read-only subcommand the review tool may run`))
    }
    let exe: string
    try {
      exe = resolveGitExecutable()
    } catch (err) {
      return reject(new GitError('spawn', (err as Error).message))
    }
    const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS
    const maxBuffer = opts.maxBuffer ?? GIT_MAX_BUFFER
    const argv = ['-C', path.resolve(repoDir), ...GIT_STABLE_ARGS, ...args]
    // detached: git leads its own process group on POSIX, so a timeout can end it and everything it started.
    const child = spawn(exe, argv, { cwd: os.tmpdir(), env: hardenedGitEnv(), windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let timedOut = false
    let tooBig = false
    let spawnError: Error | undefined
    let stdinError: Error | undefined
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (tooBig) return
      outBytes += chunk.length
      if (outBytes > maxBuffer) {
        tooBig = true
        out.push(chunk.subarray(0, Math.max(0, chunk.length - (outBytes - maxBuffer))))
        killTree(child)
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes >= STDERR_KEEP_BYTES) return
      errBytes += chunk.length
      err.push(chunk)
    })
    child.stdin.on('error', (e) => {
      stdinError = e
    })
    child.on('error', (e) => {
      spawnError = e
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const stderr = Buffer.concat(err).toString('utf8').trim().slice(0, STDERR_MAX_CHARS)
      const stdout = Buffer.concat(out).toString('utf8')
      if (spawnError) return reject(new GitError('spawn', `cannot run git (${(spawnError as NodeJS.ErrnoException).code || 'error'}): ${spawnError.message.slice(0, STDERR_MAX_CHARS)}`))
      if (timedOut) return reject(new GitError('timeout', `git ran over ${timeoutMs} ms`))
      if (tooBig) return reject(new GitError('too-big', `git printed more than ${maxBuffer} bytes`, stdout))
      if (code === null) return reject(new GitError('spawn', `git was ended by a signal: ${stderr}`))
      if (stdinError && code === 0) return reject(new GitError('spawn', `git closed its input early (${(stdinError as NodeJS.ErrnoException).code || stdinError.message})`))
      resolve({ code, stdout, stderr })
    })
    if (opts.input !== undefined) child.stdin.end(opts.input)
    else child.stdin.end()
  })
}

/** The root of the work tree that holds `repoDir`, so callers can name paths from the root. Throws outside a work tree. */
export async function toplevel(repoDir: string): Promise<string> {
  const r = await runGit(repoDir, ['rev-parse', '--show-toplevel'])
  const top = r.stdout.replace(/\r?\n$/, '')
  if (r.code !== 0 || !top) throw new Error(`${path.resolve(repoDir)} is not inside a git work tree`)
  return top
}

/**
 * Cut everything after the closing `@@` of each hunk header. The text there is the function
 * context, which attributes (`diff=<driver>` with a funcname rule) and repository config can
 * change; the rest of the diff cannot be influenced that way. A content line never starts with
 * `@@`, because it is prefixed with a space, `+` or `-`.
 */
export function normalizeHunkHeaders(diffText: string): string {
  // Split on LF only and match each whole line: a lone CR, U+2028 or U+2029 inside a content line must not start a "header".
  const header = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)[\s\S]*$/
  return diffText
    .split('\n')
    .map((line) => line.replace(header, '$1'))
    .join('\n')
}

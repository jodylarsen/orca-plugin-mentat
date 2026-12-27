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
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const GIT_TIMEOUT_MS = 120_000
const GIT_MAX_BUFFER = 16 * 1024 * 1024
const STDERR_MAX_CHARS = 300

/** Variables that can point git elsewhere or add a program. Matched without regard to case. */
const DROPPED_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_COMMON_DIR',
  'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_ATTR_SOURCE', 'GIT_EXEC_PATH', 'GIT_ASKPASS', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND'
])

/** A copy of `base` that git can be run with: nothing that redirects it, and the fixed values set. */
export function hardenedGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase()
    if (DROPPED_ENV.has(upper) || upper.startsWith('GIT_CONFIG')) continue
    env[key] = value
  }
  return Object.assign(env, {
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_GRAFT_FILE: os.devNull,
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
  '-M',
  '--full-index'
]

const resolved = new Map<string, string>()

function pathValue(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === 'PATH' && typeof value === 'string') return value
  return ''
}

function isUsable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The absolute path of git, from absolute PATH entries only: an empty or relative entry (and so
 * the current folder, which Windows searches first) is skipped. The answer is cached per PATH
 * value; a failure is not.
 */
export function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const value = pathValue(env)
  const cached = resolved.get(value)
  if (cached) return cached
  const names = process.platform === 'win32' ? ['git.exe', 'git'] : ['git']
  for (const dir of value.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isUsable(candidate)) {
        resolved.set(value, candidate)
        return candidate
      }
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
}

/** git could not run, ran out of time, or printed more than `maxBuffer`. A non-zero exit is not an error: it is a result. */
export class GitError extends Error {
  kind: 'spawn' | 'timeout' | 'too-big'
  constructor(kind: GitError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

/**
 * Run `git -C <repoDir> <stable args> <args>`. `repoDir` is made absolute first, because git
 * runs from the temp folder, never from the caller's folder or the repository.
 */
export function runGit(repoDir: string, args: readonly string[], opts: GitRunOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    let exe: string
    try {
      exe = resolveGitExecutable()
    } catch (err) {
      return reject(new GitError('spawn', (err as Error).message))
    }
    const argv = ['-C', path.resolve(repoDir), ...GIT_STABLE_ARGS, ...args]
    const child = execFile(
      exe,
      argv,
      { encoding: 'utf8', cwd: os.tmpdir(), env: hardenedGitEnv(), timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER, windowsHide: true },
      (err, stdout, stderr) => {
        const short = String(stderr || '').trim().slice(0, STDERR_MAX_CHARS)
        if (!err) return resolve({ code: 0, stdout, stderr: short })
        const e = err as NodeJS.ErrnoException & { killed?: boolean }
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new GitError('too-big', `git printed more than ${opts.maxBuffer ?? GIT_MAX_BUFFER} bytes`))
        if (typeof e.code === 'number') return resolve({ code: e.code, stdout, stderr: short })
        if (e.killed) return reject(new GitError('timeout', `git ran over ${opts.timeoutMs ?? GIT_TIMEOUT_MS} ms`))
        reject(new GitError('spawn', `cannot run git (${e.code || 'error'}): ${short || e.message.slice(0, STDERR_MAX_CHARS)}`))
      }
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
    else child.stdin?.end()
  })
}

/** The root of the work tree that holds `repoDir`, so callers can name paths from the root. Throws outside a work tree. */
export async function toplevel(repoDir: string): Promise<string> {
  const r = await runGit(repoDir, ['rev-parse', '--show-toplevel'])
  const top = r.stdout.replace(/\r?\n$/, '')
  if (r.code !== 0 || !top) throw new Error(`${path.resolve(repoDir)} is not inside a git work tree`)
  return top
}

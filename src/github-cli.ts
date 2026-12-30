/**
 * How the `mentat` MCP server reaches GitHub: the owner's `gh`, run with an argument list, no shell, a time
 * limit and bounded output, from the temp folder and never from the work tree, which an agent writes.
 * Mentat reads no token for it: `gh` uses its own sign-in. Node runs this without Orca's loader.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hardenedGitEnv, killTree } from './pr-review-git.ts'
import { originUrl, ownerRepoOf, type GitRunner } from './pr-review-work-git.ts'
import { secretReason } from './pr-review-result.ts'
import { publicText } from './public-text.ts'
import { TaskRefused } from './task-store.ts'

export const GH_TIMEOUT_MS = 30_000
const GH_MAX_BYTES = 8 * 1024 * 1024
const MESSAGE_CHARS = 300
const HOSTS: readonly string[] = ['github.com', 'ssh.github.com']
/** What `gh` exits with when it is not signed in: it has sent nothing then. */
const AUTH_EXIT_CODE = 4

export interface GhOutcome {
  /** False when `gh` was not started, so nothing can have happened. */
  started: boolean
  /** Null when it was not started, ran out of time, printed too much or was ended by a signal. */
  code: number | null
  stdout: string
  stderr: string
}

/** Runs `gh` with these arguments, for at most `limitMs` when that is less than the runner's own limit. `worktree` must not supply the program. Never throws. */
export type GhRunner = (args: readonly string[], worktree: string, limitMs?: number) => Promise<GhOutcome>

// ---------------------------------------------------------------------------
// The repository
// ---------------------------------------------------------------------------

function hostOf(url: string): string | null {
  if (!url.includes('://')) return /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):/.exec(url.trim())?.[1].toLowerCase() ?? null
  try {
    return new URL(url.trim()).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** `OWNER/REPO` when `url` is a repository on github.com, else null. */
export const githubRepoOf = (url: string): string | null => (HOSTS.includes(hostOf(url) ?? '') ? ownerRepoOf(url) : null)

/** The GitHub repository `origin` names. Refuses every other forge, naming its host and never the URL, which may hold a password. */
export async function githubOrigin(git: GitRunner, root: string, tool: string): Promise<string> {
  const url = await originUrl(git, root)
  if (!url) throw new TaskRefused(`${tool} works with a repository on github.com, and this work tree has no readable origin. Nothing was sent.`)
  const repo = githubRepoOf(url)
  if (repo) return repo
  throw new TaskRefused(`${tool} supports repositories on github.com only, and origin is on ${hostOf(url) ?? 'no host that could be read'}. Forgejo and other forges are not supported: follow this session's own rules for that forge. Nothing was sent.`)
}

/** Refuses a tool that sends something out while `problem` says why this session may not (`outwardProblem` of task-mcp.ts). */
export async function refuseOutward(problem: () => Promise<string | null>, tool: string): Promise<void> {
  const why = await problem()
  if (why) throw new TaskRefused(`${tool} sends nothing: ${why}.`)
}

// ---------------------------------------------------------------------------
// The program
// ---------------------------------------------------------------------------

const isInside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

const real = (file: string): string | null => {
  try {
    return fs.realpathSync(file)
  } catch {
    return null
  }
}

function isProgram(file: string): boolean {
  try {
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** The folders of PATH that are absolute, exist and do not lie in the work tree, links resolved. */
export function programFolders(pathValue: string, worktree: string): string[] {
  const top = real(worktree) ?? path.resolve(worktree)
  return pathValue.split(path.delimiter).flatMap((dir) => {
    const folder = path.isAbsolute(dir) ? real(dir) : null
    return folder !== null && !isInside(top, folder) ? [folder] : []
  })
}

function findGh(folders: readonly string[], worktree: string): string | null {
  const top = real(worktree) ?? path.resolve(worktree)
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh'
  const found = folders.map((dir) => path.join(dir, name)).find((file) => isProgram(file) && !isInside(top, real(file) ?? file))
  return found ?? null
}

/** Variables that would send `gh` to another repository or host, or make it print what it sends. */
const DROPPED = ['GH_REPO', 'GH_HOST', 'GH_DEBUG', 'DEBUG', 'GH_FORCE_TTY', 'GH_PATH', 'GH_PAGER', 'PAGER', 'PATH']

export function ghEnvironment(env: NodeJS.ProcessEnv, folders: readonly string[]): NodeJS.ProcessEnv {
  const kept = Object.fromEntries(Object.entries(hardenedGitEnv(env)).filter(([name]) => !DROPPED.includes(name.toUpperCase())))
  return { ...kept, PATH: folders.join(path.delimiter), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' }
}

const notStarted = (stderr: string): GhOutcome => ({ started: false, code: null, stdout: '', stderr })

export interface GhRunnerOptions {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxBytes?: number
}

export function createGhRunner(options: GhRunnerOptions = {}): GhRunner {
  const { env = process.env, timeoutMs: longest = GH_TIMEOUT_MS, maxBytes = GH_MAX_BYTES } = options
  return (args, worktree, limitMs = longest) =>
    new Promise((resolve) => {
      const timeoutMs = Math.min(longest, limitMs)
      const pathValue = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
      const folders = programFolders(pathValue, worktree)
      const program = findGh(folders, worktree)
      if (!program) return resolve(notStarted('gh is not installed, or is not in an absolute folder on the PATH outside the work tree'))
      const child = spawn(program, [...args], { cwd: os.tmpdir(), env: ghEnvironment(env, folders), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
      const out: Buffer[] = []
      const err: Buffer[] = []
      let bytes = 0
      let stopped = ''
      let spawnError: Error | null = null
      const stop = (why: string): void => {
        if (stopped) return
        stopped = why
        killTree(child)
      }
      const timer = setTimeout(() => stop(`gh ran over ${timeoutMs} ms`), timeoutMs)
      const keep = (into: Buffer[]) => (chunk: Buffer): void => {
        bytes += chunk.length
        if (bytes > maxBytes) stop(`gh printed more than ${maxBytes} bytes`)
        else into.push(chunk)
      }
      child.stdout.on('data', keep(out))
      child.stderr.on('data', keep(err))
      child.on('error', (e) => {
        spawnError = e
        // A program that never started closes nothing on every platform.
        if (!child.pid) {
          clearTimeout(timer)
          resolve(notStarted(`gh could not be started: ${(e as NodeJS.ErrnoException).code ?? 'unknown error'}`))
        }
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        const stderr = Buffer.concat(err).toString('utf8')
        resolve({ started: true, code: stopped || spawnError ? null : code, stdout: Buffer.concat(out).toString('utf8'), stderr: stopped || stderr })
      })
    })
}

// ---------------------------------------------------------------------------
// Reading an outcome
// ---------------------------------------------------------------------------

/** Whether the call certainly reached nobody: `gh` did not start, or it is not signed in. */
export const reachedNobody = (o: GhOutcome): boolean => !o.started || o.code === AUTH_EXIT_CODE

/** Why a call failed, in words an agent may read: no secret, no home folder, cut. */
export function ghProblem(o: GhOutcome): string {
  if (o.code === AUTH_EXIT_CODE) return 'gh is not signed in to github.com (the owner runs `gh auth login`)'
  const text = publicText(o.stderr).trim().replace(/\s+/g, ' ')
  if (secretReason(text)) return 'gh failed, and its message is withheld because it looks like it holds a secret'
  return text.slice(0, MESSAGE_CHARS) || `gh ended with exit code ${o.code ?? 'unknown'}`
}

/** The HTTP status a failed `gh api` call names, or null. */
export function httpStatus(o: GhOutcome): number | null {
  const found = /\(HTTP (\d{3})\)/.exec(o.stderr)
  return found ? Number(found[1]) : null
}

/** What GitHub says when it limits how fast calls are made, which it also answers with 403. */
const RATE_LIMIT_RE = /rate.?limit|abuse|retry.?after|too quickly/i

/**
 * What a failed `gh api` call means for making it again: GitHub is limiting calls, so nothing more is to be
 * sent for now; it may work later (no answer, a server error); or GitHub has refused it and will do so again.
 */
export function ghFailure(o: GhOutcome): 'rate-limit' | 'transient' | 'permanent' {
  const status = httpStatus(o)
  if (status === 429 || ((status === 403 || status === null) && RATE_LIMIT_RE.test(`${o.stderr}\n${o.stdout}`))) return 'rate-limit'
  // A call that succeeded and printed something unusable will print it again.
  if (status === null) return o.code === 0 ? 'permanent' : 'transient'
  return status === 408 || status >= 500 ? 'transient' : 'permanent'
}

/** The JSON a successful call printed, or undefined. */
export function ghJson(o: GhOutcome): unknown {
  if (o.code !== 0) return undefined
  try {
    return JSON.parse(o.stdout)
  } catch {
    return undefined
  }
}

/** The arguments of a `gh api` call to github.com. */
export const ghApi = (endpoint: string, ...more: string[]): string[] => ['api', '--hostname', 'github.com', endpoint, ...more]

/** Runs `use` with a private file that holds `text`, and removes it afterwards. */
export async function withTextFile<T>(text: string, use: (file: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-body-'))
  try {
    const file = path.join(dir, 'body.md')
    fs.writeFileSync(file, text, { mode: 0o600 })
    return await use(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

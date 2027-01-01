/**
 * The supervisor home: the git repository the supervisor session runs in, by default
 * `<home>/.mentat/supervisor`. Mentat creates it when it is missing (a README-only first commit, then
 * the files it created beside it), registers it with Orca by path, and commits what the supervisor's
 * self-review and the owner's prompt decisions change inside it.
 *
 * Every outside effect goes through `SupervisorHomeIo` (files and git) or a CLI function passed in, so
 * the rules run in tests without a real git; the real ones are `nodeHomeFs` and `nodeGit`. This module
 * imports no other plugin module, so it can be used from `supervisor-state.ts` and `worker.ts` alike.
 * Nothing here ever approves a prompt or touches the approval record.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  SUPERVISOR_GITIGNORE,
  SUPERVISOR_LOCAL_SETTINGS_SKELETON,
  supervisorReadme
} from './supervisor-home-files'
import { KNOWN_PROFILE_BLOBS, supervisorSettingsText } from './supervisor-home-settings'

/** The supervisor home under the user's home folder. */
export const SUPERVISOR_HOME_SUBDIR = '.mentat/supervisor'
/** The prompt folder's default place inside the supervisor home. */
export const SUPERVISOR_PROMPTS_SUBDIR = 'prompts'
/** Where the prompt folder was before the supervisor home existed. */
export const LEGACY_PROMPTS_SUBDIR = 'prompts/orca-supervisor'
/** Who a Mentat commit is by; set per command with `-c`, never in any git configuration. */
export const COMMIT_IDENTITY = { name: 'Mentat', email: 'mentat@localhost' } as const
export const INITIAL_BRANCH = 'main'
/** The ignored file for permissions that belong to one machine. */
export const LOCAL_SETTINGS_FILE = '.claude/settings.local.json'

const README_FILE = 'README.md'
const SETTINGS_FILE = '.claude/settings.json'
const GITIGNORE_FILE = '.gitignore'
const PROMPTS_KEEP_FILE = 'prompts/.gitkeep'
const GIT_TIMEOUT_MS = 30_000

export const supervisorHomeDir = (home: string): string => path.join(home, ...SUPERVISOR_HOME_SUBDIR.split('/'))

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}
/** Runs `git <args>` in `cwd`. Resolves with the exit code; rejects only when git could not be run at all. */
export interface GitOptions {
  /** Written to git's standard input. */
  input?: string
  /** An index file of its own (`GIT_INDEX_FILE`), so the repository's index is not touched. */
  indexFile?: string
}
export type GitRunner = (cwd: string, args: string[], options?: GitOptions) => Promise<GitResult>

export interface HomeFs {
  exists(file: string): boolean
  mkdirp(dir: string): void
  /** Creates `file` with `text` unless it exists; true when it created it. Never overwrites. */
  createExclusive(file: string, text: string): boolean
  /** The bytes of `file` when it is a regular file of at most 1 MiB; null otherwise. Never blocks on a FIFO. */
  read(file: string): Buffer | null
}

export interface SupervisorHomeIo {
  git: GitRunner
  fs: HomeFs
}

/** The environment that keeps git from reading the user's identity, signing or hooks configuration. */
function neutralGitEnv(): NodeJS.ProcessEnv {
  // Inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_COUNT, ...) could point git at another repository.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  return {
    ...inherited,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: COMMIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: COMMIT_IDENTITY.email,
    GIT_COMMITTER_NAME: COMMIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: COMMIT_IDENTITY.email,
    GIT_TERMINAL_PROMPT: '0'
  }
}

export const nodeGit: GitRunner = (cwd, args, options = {}) =>
  new Promise((resolve, reject) => {
    // No hooks and no fsmonitor from the repository's own configuration, whichever command runs.
    const safeArgs = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', ...args]
    const child = execFile('git', safeArgs, { cwd, env: { ...neutralGitEnv(), ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}) }, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
      const code = (err as NodeJS.ErrnoException & { code?: number | string }).code
      // A number is git's exit status; a string (ENOENT, ETIMEDOUT) means git did not run to its end.
      if (typeof code === 'number') return resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      reject(err)
    })
    // Git reads its input to the end or not at all; a pipe it closed early is no error here.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(options.input ?? '')
  })

let tmpCounter = 0
/** The most of a home file Mentat reads; its own settings are far smaller. */
const MAX_HOME_FILE_BYTES = 1024 * 1024

export const nodeHomeFs: HomeFs = {
  exists: (file) => fs.existsSync(file),
  mkdirp: (dir) => {
    fs.mkdirSync(dir, { recursive: true })
  },
  createExclusive(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    tmpCounter += 1
    const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
    fs.writeFileSync(tmp, text, 'utf8')
    try {
      // A hard link fails when `file` exists and makes it appear with its whole content at once otherwise.
      fs.linkSync(tmp, file)
      return true
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false
      // A file system without hard links: create exclusively instead.
      try {
        fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' })
        return true
      } catch (inner: unknown) {
        if ((inner as NodeJS.ErrnoException)?.code === 'EEXIST') return false
        throw inner
      }
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  },
  read(file) {
    // Only a regular file, opened without blocking (a FIFO would stop the worker) and read within a limit.
    let fd: number | undefined
    try {
      if (!fs.lstatSync(file).isFile()) return null
      fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
      if (!fs.fstatSync(fd).isFile()) return null
      const chunks: Buffer[] = []
      let total = 0
      for (;;) {
        const chunk = Buffer.alloc(64 * 1024)
        const read = fs.readSync(fd, chunk, 0, chunk.length, null)
        if (read === 0) break
        total += read
        if (total > MAX_HOME_FILE_BYTES) return null
        chunks.push(chunk.subarray(0, read))
      }
      return Buffer.concat(chunks)
    } catch {
      return null
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }
}

/** Runs one at a time, in the order called; a failure does not stop the ones after it. */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.catch(() => undefined)
    return run
  }
}

const failure = (what: string, res: GitResult): Error =>
  new Error(`${what} failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().split('\n')[0] || 'no message'}`)

async function runGit(io: SupervisorHomeIo, cwd: string, args: string[], what: string, options?: GitOptions): Promise<GitResult> {
  const res = await io.git(cwd, args, options)
  if (res.code !== 0) throw failure(what, res)
  return res
}

/** `git commit` with the neutral identity given per command, no hooks and no signing. */
function commitArgs(message: string, scope: string[] = []): string[] {
  return [
    '-c',
    `user.name=${COMMIT_IDENTITY.name}`,
    '-c',
    `user.email=${COMMIT_IDENTITY.email}`,
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--no-verify',
    '--no-gpg-sign',
    '-m',
    message,
    // With a scope, only that folder's changes are committed, whatever else is already staged.
    ...(scope.length ? ['--', ...scope] : [])
  ]
}

async function initRepository(io: SupervisorHomeIo, dir: string): Promise<void> {
  const first = await io.git(dir, ['init', `--initial-branch=${INITIAL_BRANCH}`])
  if (first.code === 0) return
  // Git before 2.28 has no --initial-branch: init, then point HEAD at main while it has no commits.
  await runGit(io, dir, ['init'], 'git init')
  await runGit(io, dir, ['symbolic-ref', 'HEAD', `refs/heads/${INITIAL_BRANCH}`], 'git symbolic-ref')
}

export interface SupervisorHomeResult {
  dir: string
  /** True when this run ran `git init`. */
  initialised: boolean
  /** Repository-relative paths of the files this run created. */
  created: string[]
  /** Commit subjects this run made, in order. */
  commits: string[]
}

/**
 * Create the supervisor home when it is missing. A folder that is not a repository gets `git init` (branch
 * `main`), a first commit holding only the README, then the other files and a second commit with the
 * files this run created. A folder that already is a repository keeps its history: missing files are
 * created and left uncommitted. An existing file is never overwritten, and only a file this run created
 * is ever committed here. Throws when git is missing or fails; the caller logs it.
 */
export async function ensureSupervisorHome(dir: string, io: SupervisorHomeIo): Promise<SupervisorHomeResult> {
  try {
    const probe = await io.git(os.tmpdir(), ['--version'])
    if (probe.code !== 0) throw failure('git --version', probe)
  } catch (err: unknown) {
    throw new Error(`git is not available, so the supervisor home was not created: ${err instanceof Error ? err.message : String(err)}`)
  }
  io.fs.mkdirp(dir)
  const result: SupervisorHomeResult = { dir, initialised: false, created: [], commits: [] }
  const create = (relative: string, text: string): boolean => {
    const made = io.fs.createExclusive(path.join(dir, ...relative.split('/')), text)
    if (made) result.created.push(relative)
    return made
  }

  const isRepository = io.fs.exists(path.join(dir, '.git'))
  if (!isRepository) {
    await initRepository(io, dir)
    result.initialised = true
  }

  const madeReadme = create(README_FILE, supervisorReadme())
  if (result.initialised && madeReadme) {
    await runGit(io, dir, ['add', '--', README_FILE], 'git add')
    const message = 'docs: add the README of the supervisor home'
    await runGit(io, dir, commitArgs(message), 'git commit')
    result.commits.push(message)
  }

  const tracked: string[] = []
  const track = (relative: string, text: string) => {
    if (create(relative, text)) tracked.push(relative)
  }
  track(SETTINGS_FILE, supervisorSettingsText())
  track(GITIGNORE_FILE, SUPERVISOR_GITIGNORE)
  // Ignored, so never staged: the owner's machine-specific permissions.
  create(LOCAL_SETTINGS_FILE, SUPERVISOR_LOCAL_SETTINGS_SKELETON)
  // Git does not track an empty folder. Mentat writes no prompt file here: the prompt code owns those.
  track(PROMPTS_KEEP_FILE, '')

  if (result.initialised && tracked.length > 0) {
    await runGit(io, dir, ['add', '--', ...tracked], 'git add')
    const message = 'chore: add the supervisor settings, ignore rules and prompt folder'
    await runGit(io, dir, commitArgs(message), 'git commit')
    result.commits.push(message)
  }
  return result
}

export interface SettingsRefreshResult {
  /** True when this run committed the current profile and checked it out. */
  updated: boolean
  /** Why the file differs from the profile and was left as it is. */
  reason?: string
}

export interface SettingsRefreshOptions {
  /** Git blob ids of profiles an earlier Mentat shipped: only these are replaced. */
  knownProfiles?: readonly string[]
}

/** Git's id of `bytes` as a blob, in the repository's hash (`sha1` or `sha256`), with no filter applied. */
function blobId(bytes: Buffer, format: string): string {
  return createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/**
 * Bring the committed `.claude/settings.json` of an existing supervisor home up to date with the profile
 * Mentat ships (`supervisorSettingsText`), so a home made by an older Mentat does not keep an older
 * profile for ever. Only a profile an earlier Mentat shipped (`KNOWN_PROFILE_BLOBS`) is replaced, and
 * only when the file is a regular file that is byte for byte what HEAD holds, nothing is staged for it
 * and no git attribute changes its text. Anything else is the owner's and is left, with the reason.
 * The commit is built in an index of its own; the branch moves only if it still points at the commit
 * that was read, and git's checkout (tried first with `-n`) moves the file; when it refuses, the branch
 * is moved back. `.claude/settings.local.json` is never read or written.
 */
export async function refreshSupervisorSettings(dir: string, io: SupervisorHomeIo, options: SettingsRefreshOptions = {}): Promise<SettingsRefreshResult> {
  const file = path.join(dir, ...SETTINGS_FILE.split('/'))
  const profile = supervisorSettingsText()
  const bytes = io.fs.read(file)
  if (bytes !== null && bytes.equals(Buffer.from(profile, 'utf8'))) return { updated: false }
  const problem = await homeRepositoryProblem(dir, io)
  if (problem) return { updated: false, reason: problem }
  if (bytes === null) return { updated: false, reason: `${SETTINGS_FILE} is not a regular file Mentat can read, so it was not updated` }
  const merging = await io.git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  if (merging.code === 0) return { updated: false, reason: 'a merge is in progress in the repository' }
  // Everything below is bound to this branch and this commit of it.
  const branch = (await runGit(io, dir, ['symbolic-ref', '-q', 'HEAD'], 'git symbolic-ref')).stdout.trim()
  const headRead = await io.git(dir, ['rev-parse', '-q', '--verify', `${branch}^{commit}`])
  const notCommitted = `${SETTINGS_FILE} is not committed in the repository, so it is the owner's file and was not updated`
  if (headRead.code !== 0) return { updated: false, reason: notCommitted }
  const head = headRead.stdout.trim()
  const entry = (await runGit(io, dir, ['ls-tree', head, '--', SETTINGS_FILE], 'git ls-tree')).stdout.trim()
  const [mode, type, oldBlob] = entry.split(/\s+/)
  if (!entry) return { updated: false, reason: notCommitted }
  if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) return { updated: false, reason: `${SETTINGS_FILE} is committed as something other than a plain file, so it was not updated` }
  const format = (await runGit(io, dir, ['rev-parse', '--show-object-format'], 'git rev-parse')).stdout.trim() || 'sha1'
  const newBlob = blobId(Buffer.from(profile, 'utf8'), format)
  // Hashed here, byte for byte: no filter, line-ending change or flag such as skip-worktree can hide an edit.
  const asCommitted = blobId(bytes, format) === oldBlob
  const uncommitted = `${SETTINGS_FILE} has changes that are not committed (it is not byte for byte what HEAD holds${bytes.includes('\r\n') ? '; it has CRLF line endings, as core.autocrlf writes them' : ''}); discard them (Mentat replaces this file with its profile, so your own rules go in ${LOCAL_SETTINGS_FILE})`
  if (oldBlob === newBlob) return asCommitted ? { updated: false } : { updated: false, reason: uncommitted }
  const staged = await io.git(dir, ['diff', '--cached', '--quiet', head, '--', SETTINGS_FILE])
  if (staged.code > 1) throw failure('git diff --cached', staged)
  if (staged.code === 1 || !asCommitted) return { updated: false, reason: uncommitted }
  // The list holds sha1 ids; the bytes are HEAD's blob by now, so they are hashed in sha1 whatever the repository uses.
  if (!(options.knownProfiles ?? KNOWN_PROFILE_BLOBS).includes(blobId(bytes, 'sha1'))) {
    return { updated: false, reason: `${SETTINGS_FILE} is committed with content no earlier Mentat shipped, so it is the owner's and was not updated; move your own rules to ${LOCAL_SETTINGS_FILE} and restore the profile to have it kept up to date` }
  }
  if (await hasFilters(dir, io)) return { updated: false, reason: `${SETTINGS_FILE} has git attributes that change its text (filter, text or eol), so it was not updated` }
  const written = (await runGit(io, dir, ['hash-object', '-w', '--stdin', '--no-filters'], 'git hash-object', { input: profile })).stdout.trim()
  if (written !== newBlob) throw new Error(`git stored the profile as ${written}, not ${newBlob}`)

  // The commit is made from `head` in an index of its own, never from the repository's index or files.
  const commit = await commitProfileBlob(dir, io, head, mode, newBlob)
  // Stat data only (no path, so no content is staged), then git's checkout without writing anything:
  // a stale index, an unmerged entry or a changed file stops the update before the branch moves.
  await io.git(dir, ['update-index', '-q', '--refresh'])
  const dryRun = await io.git(dir, [...CHECKOUT_CONFIG, 'read-tree', '-m', '-u', '-n', head, commit])
  if (dryRun.code !== 0) return { updated: false, reason: `the checkout cannot take the new profile (${firstLine(dryRun)}); nothing was changed` }
  if (!(await stillOn(dir, io, branch))) return { updated: false, reason: 'the repository switched branches while the settings were being updated; nothing was changed' }
  const moved = await io.git(dir, ['update-ref', '-m', SETTINGS_COMMIT_MESSAGE, branch, commit, head])
  if (moved.code !== 0) return { updated: false, reason: `the branch could not be moved (${firstLine(moved)}); nothing was changed` }
  // Git's two-tree checkout moves the index entry and the file, and refuses when either is no longer
  // what `head` had. When it cannot, or a git call fails, the branch goes back, so a later start tries again.
  let why: string
  try {
    const switched = !(await stillOn(dir, io, branch))
    const checkout = switched ? null : await io.git(dir, [...CHECKOUT_CONFIG, 'read-tree', '-m', '-u', head, commit])
    if (checkout && checkout.code === 0) return { updated: true }
    why = checkout ? `the checkout refused (${firstLine(checkout)})` : 'the repository switched branches'
  } catch (err) {
    // The checkout may have finished before git's answer was lost: then it stays, and nothing is undone.
    if (await checkedOut(dir, io, file, format, newBlob)) return { updated: true }
    why = `git failed (${errorText(err)})`
  }
  const back = await io.git(dir, ['update-ref', '-m', `undo: ${SETTINGS_COMMIT_MESSAGE}`, branch, head, commit]).catch((err: unknown) => ({ code: -1, stdout: '', stderr: errorText(err) }))
  if (back.code !== 0) throw new Error(`${why} after ${branch} moved to ${commit}, and moving it back to ${head} failed (${firstLine(back)})`)
  return { updated: false, reason: `${why}; the branch was moved back and nothing was changed` }
}

/** True when both the index entry and the file hold `blob`: the checkout is done. */
async function checkedOut(dir: string, io: SupervisorHomeIo, file: string, format: string, blob: string): Promise<boolean> {
  try {
    const entry = await io.git(dir, ['ls-files', '-s', '--', SETTINGS_FILE])
    const bytes = io.fs.read(file)
    return entry.code === 0 && entry.stdout.trim().split(/\s+/)[1] === blob && bytes !== null && blobId(bytes, format) === blob
  } catch {
    return false
  }
}

/** The checkout writes the blob as it is: no line-ending conversion from the repository's configuration. */
const CHECKOUT_CONFIG = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf']

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** True when git attributes could change how the settings file is stored or checked out. */
async function hasFilters(dir: string, io: SupervisorHomeIo): Promise<boolean> {
  const res = await runGit(io, dir, ['check-attr', 'filter', 'text', 'eol', 'working-tree-encoding', '--', SETTINGS_FILE], 'git check-attr')
  // `unset` (-text) turns a conversion off, so only a set or valued attribute counts.
  return res.stdout.split('\n').some((line) => line && !/: (?:unspecified|unset)$/.test(line))
}

const SETTINGS_COMMIT_MESSAGE = 'chore: update the supervisor settings to the profile of this Mentat'

const firstLine = (res: GitResult): string => (res.stderr || res.stdout).trim().split('\n')[0] || `exit ${res.code}`

async function stillOn(dir: string, io: SupervisorHomeIo, branch: string): Promise<boolean> {
  const now = await io.git(dir, ['symbolic-ref', '-q', 'HEAD'])
  return now.code === 0 && now.stdout.trim() === branch
}

/**
 * The commit of `head` with `.claude/settings.json` set to `blob`, as Mentat, built in a temporary index
 * so names are kept byte for byte and the repository's index is not touched. The branch is not moved here.
 */
async function commitProfileBlob(dir: string, io: SupervisorHomeIo, head: string, mode: string, blob: string): Promise<string> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-settings-'))
  const indexFile = path.join(scratch, 'index')
  try {
    await runGit(io, dir, ['read-tree', head], 'git read-tree', { indexFile })
    await runGit(io, dir, ['update-index', '--cacheinfo', `${mode},${blob},${SETTINGS_FILE}`], 'git update-index', { indexFile })
    const tree = (await runGit(io, dir, ['write-tree'], 'git write-tree', { indexFile })).stdout.trim()
    const identity = ['-c', `user.name=${COMMIT_IDENTITY.name}`, '-c', `user.email=${COMMIT_IDENTITY.email}`, '-c', 'commit.gpgsign=false']
    return (await runGit(io, dir, [...identity, 'commit-tree', '--no-gpg-sign', tree, '-p', head, '-m', SETTINGS_COMMIT_MESSAGE], 'git commit-tree')).stdout.trim()
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

/** Why Mentat may not commit in `dir`, or null: it must be the top level of a repository, on a branch. */
async function homeRepositoryProblem(dir: string, io: SupervisorHomeIo): Promise<string | null> {
  if (!io.fs.exists(path.join(dir, '.git'))) return 'not a git repository'
  // An incomplete .git would make git use a parent repository: commit only where git's top level is this folder.
  const top = await io.git(dir, ['rev-parse', '--show-toplevel'])
  if (top.code !== 0 || !sameRealPath(top.stdout.trim(), dir)) return 'not the top level of a git repository'
  const head = await io.git(dir, ['symbolic-ref', '-q', 'HEAD'])
  if (head.code !== 0) return 'HEAD is not on a branch'
  return null
}

/** `child` is `parent` or inside it (both already real paths). */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * The prompt folder when the setting is empty: `<home>/.mentat/supervisor/prompts`, or the legacy
 * `<home>/prompts/orca-supervisor` when that exists and the new folder holds nothing yet. A new folder
 * that holds only the `.gitkeep` Mentat itself writes still counts as holding nothing, so creating the
 * supervisor home does not move an existing prompt library out from under its owner.
 */
export function defaultPromptDirCandidate(
  home: string,
  fsView: { exists: (p: string) => boolean; entries: (p: string) => string[] }
): string {
  const fresh = path.join(supervisorHomeDir(home), SUPERVISOR_PROMPTS_SUBDIR)
  const legacy = path.join(home, ...LEGACY_PROMPTS_SUBDIR.split('/'))
  const freshHoldsFiles = fsView.exists(fresh) && fsView.entries(fresh).some((name) => name !== '.gitkeep')
  return !freshHoldsFiles && fsView.exists(legacy) ? legacy : fresh
}

/**
 * True when the prompt folder is inside the supervisor home repository, by real path. `resolve` gives the
 * real path of a folder, also one not created yet; null (unknown) counts as not inside.
 */
export function promptDirInsideHome(homeDir: string, promptDir: string, resolve: (p: string) => string | null): boolean {
  const home = resolve(homeDir)
  const prompts = resolve(promptDir)
  return Boolean(home && prompts && isInside(home, prompts))
}

export interface CommitResult {
  committed: boolean
  /** Why nothing was committed, when that is not simply a clean tree. */
  reason?: string
}

/**
 * Commit everything changed or new in the supervisor home repository, as Mentat, if and only if the tree
 * is dirty. `git add -A` is safe here because this repository is Mentat's own and its `.gitignore` keeps
 * the local settings out; the local settings file is unstaged by name as well, and so is every path in
 * `options.exclude` (absolute paths that lie inside the repository). Does nothing without a repository
 * or on a detached HEAD, and never creates a branch.
 */
export async function commitSupervisorHome(
  dir: string,
  message: string,
  io: SupervisorHomeIo,
  options: { exclude?: string[]; only?: string[] } = {}
): Promise<CommitResult> {
  const problem = await homeRepositoryProblem(dir, io)
  if (problem) return { committed: false, reason: problem }
  const excluded = [LOCAL_SETTINGS_FILE]
  const realDir = realOrSelf(dir)
  for (const abs of options.exclude ?? []) {
    const real = realOrSelf(abs)
    const rel = path.relative(realDir, real)
    if (rel && isInside(realDir, real)) excluded.push(rel.split(path.sep).join('/'))
  }
  // `only` limits staging to those folders (inside the repository); without it the whole repository is staged.
  const scope: string[] = []
  for (const abs of options.only ?? []) {
    const real = realOrSelf(abs)
    if (isInside(realDir, real)) scope.push(path.relative(realDir, real).split(path.sep).join('/') || '.')
  }
  if (options.only && !scope.length) return { committed: false, reason: 'nothing to stage inside the repository' }
  await runGit(io, dir, ['add', '-A', '--', ...(scope.length ? scope : ['.'])], 'git add')
  // Unstaged again by name rather than excluded by pathspec: git refuses an exclude that names an ignored file.
  await runGit(io, dir, ['reset', '-q', '--', ...excluded], 'git reset')
  const staged = await io.git(dir, ['diff', '--cached', '--quiet', ...(scope.length ? ['--', ...scope] : [])])
  if (staged.code === 0) return { committed: false }
  if (staged.code !== 1) throw failure('git diff --cached', staged)
  await runGit(io, dir, commitArgs(message, scope), 'git commit')
  return { committed: true }
}

const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const sameRealPath = (a: string, b: string): boolean => {
  const x = realOrSelf(a)
  const y = realOrSelf(b)
  return process.platform === 'win32' || process.platform === 'darwin' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/** The Orca CLI as the plugin calls it: arguments in, parsed `result` out. */
export type HomeCli = (args: string[]) => Promise<any>


const samePath = (a: string, b: string): boolean =>
  process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b

/**
 * Register the supervisor home with Orca as a git repository, once. A repository already registered at
 * the same real path (found by path, never by name: another project may share the name) is left as it is.
 * An unreadable or unexpected list throws instead of adding a duplicate.
 */
export async function registerSupervisorHome(
  dir: string,
  cli: HomeCli,
  realpath: (p: string) => string = realOrSelf
): Promise<{ registered: boolean; id?: string }> {
  const listed = await cli(['repo', 'list', '--environment', 'local'])
  if (!Array.isArray(listed?.repos)) throw new Error('Unexpected answer from orca repo list; the supervisor home was not registered')
  const target = realpath(dir)
  const existing = listed.repos.find((r: any) => typeof r?.path === 'string' && samePath(realpath(r.path), target))
  if (existing) return { registered: false, id: existing.id }
  const added = await cli(['repo', 'add', '--path', dir, '--kind', 'git', '--environment', 'local'])
  return { registered: true, id: added?.repo?.id ?? added?.id }
}

/** The main worktree of `worktrees` (rows of `orca worktree list`) that is the supervisor home, by real path. */
export function findSupervisorHomeWorktree(
  worktrees: any[],
  dir: string,
  realpath: (p: string) => string = realOrSelf
): any | undefined {
  const target = realpath(dir)
  return worktrees.find((w) => w && w.isMainWorktree === true && typeof w.path === 'string' && samePath(realpath(w.path), target))
}

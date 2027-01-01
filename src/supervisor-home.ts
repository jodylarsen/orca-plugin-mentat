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
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  SUPERVISOR_GITIGNORE,
  SUPERVISOR_LOCAL_SETTINGS_SKELETON,
  supervisorReadme
} from './supervisor-home-files'
import { supervisorSettingsText } from './supervisor-home-settings'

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
export type GitRunner = (cwd: string, args: string[], input?: string) => Promise<GitResult>

export interface HomeFs {
  exists(file: string): boolean
  mkdirp(dir: string): void
  /** Creates `file` with `text` unless it exists; true when it created it. Never overwrites. */
  createExclusive(file: string, text: string): boolean
  /** The text of `file`, or null when it cannot be read. */
  read(file: string): string | null
  /**
   * Replaces `file` with `text` through a temporary file and a rename, only while it still holds
   * `expected`; true when it replaced it.
   */
  replaceIf(file: string, expected: string, text: string): boolean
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

export const nodeGit: GitRunner = (cwd, args, input) =>
  new Promise((resolve, reject) => {
    // No hooks and no fsmonitor from the repository's own configuration, whichever command runs.
    const safeArgs = ['-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', ...args]
    const child = execFile('git', safeArgs, { cwd, env: neutralGitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) })
      const code = (err as NodeJS.ErrnoException & { code?: number | string }).code
      // A number is git's exit status; a string (ENOENT, ETIMEDOUT) means git did not run to its end.
      if (typeof code === 'number') return resolve({ code, stdout: String(stdout), stderr: String(stderr) })
      reject(err)
    })
    // Git reads its input to the end or not at all; a pipe it closed early is no error here.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(input ?? '')
  })

let tmpCounter = 0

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
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return null
    }
  },
  replaceIf(file, expected, text) {
    tmpCounter += 1
    const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
    const aside = `${file}.old.${process.pid}.${tmpCounter}`
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
    try {
      if (nodeHomeFs.read(file) !== expected) return false
      // The file is moved aside and its bytes judged there, so an edit saved at the last moment is put
      // back, never overwritten.
      fs.renameSync(file, aside)
      if (nodeHomeFs.read(aside) !== expected) {
        if (!fs.existsSync(file)) fs.renameSync(aside, file)
        else throw new Error(`${file} was written while it was being replaced; the earlier text is kept in ${aside}`)
        return false
      }
      fs.renameSync(tmp, file)
      fs.rmSync(aside, { force: true })
      return true
    } finally {
      fs.rmSync(tmp, { force: true })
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

async function runGit(io: SupervisorHomeIo, cwd: string, args: string[], what: string, input?: string): Promise<GitResult> {
  const res = await io.git(cwd, args, input)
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
  /** True when this run replaced `.claude/settings.json` with the current profile and committed it. */
  updated: boolean
  /** Why the file differs from the profile and was left as it is. */
  reason?: string
}

/**
 * Bring the committed `.claude/settings.json` of an existing supervisor home up to date with the profile
 * Mentat ships (`supervisorSettingsText`), so a home made by an older Mentat does not keep an older
 * profile for ever. The file is replaced only when git has it committed with no change on top: an edit
 * that is not committed, or a file that was never committed, is the owner's and is left alone with the
 * reason. Only that file is staged and committed, as Mentat; `.claude/settings.local.json` is never
 * read or written. Does nothing outside the top level of a repository or on a detached HEAD.
 */
export async function refreshSupervisorSettings(dir: string, io: SupervisorHomeIo): Promise<SettingsRefreshResult> {
  const file = path.join(dir, ...SETTINGS_FILE.split('/'))
  const profile = supervisorSettingsText()
  const current = io.fs.read(file)
  if (current === profile) return { updated: false }
  const problem = await homeRepositoryProblem(dir, io)
  if (problem) return { updated: false, reason: problem }
  if (current === null) return { updated: false, reason: `${SETTINGS_FILE} cannot be read` }
  const merging = await io.git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])
  if (merging.code === 0) return { updated: false, reason: 'a merge is in progress in the repository' }
  const head = (await runGit(io, dir, ['rev-parse', '--verify', 'HEAD'], 'git rev-parse')).stdout.trim()
  const committed = await io.git(dir, ['rev-parse', '-q', '--verify', `${head}:${SETTINGS_FILE}`])
  if (committed.code !== 0) return { updated: false, reason: `${SETTINGS_FILE} is not committed in the repository, so it is the owner's file and was not updated` }
  const oldBlob = committed.stdout.trim()
  const newBlob = (await runGit(io, dir, ['hash-object', '-w', '--stdin', `--path=${SETTINGS_FILE}`], 'git hash-object', profile)).stdout.trim()
  // The file is hashed as git would store it (line endings included), so a checkout git changed is still clean.
  const onDisk = (await runGit(io, dir, ['hash-object', '--', SETTINGS_FILE], 'git hash-object')).stdout.trim()
  const uncommitted = `${SETTINGS_FILE} has changes that are not committed; commit or discard them (machine-specific rules go in ${LOCAL_SETTINGS_FILE})`
  if (oldBlob === newBlob) return onDisk === oldBlob ? { updated: false } : { updated: false, reason: uncommitted }
  // The index and the file itself are both compared with HEAD, so neither a staged edit nor one that
  // skip-worktree or assume-unchanged hides from `git diff` is overwritten.
  const staged = await io.git(dir, ['diff', '--cached', '--quiet', head, '--', SETTINGS_FILE])
  if (staged.code > 1) throw failure('git diff --cached', staged)
  if (staged.code === 1 || onDisk !== oldBlob) return { updated: false, reason: uncommitted }

  // The commit is made from HEAD's own trees, never from the index or the working tree, and the branch
  // moves only if it still points at `head`. Nothing the owner has staged or saved goes into it.
  const commit = await commitProfileBlob(dir, io, head, newBlob)
  const branch = (await runGit(io, dir, ['symbolic-ref', '-q', 'HEAD'], 'git symbolic-ref')).stdout.trim()
  const moved = await io.git(dir, ['update-ref', '-m', SETTINGS_COMMIT_MESSAGE, branch, commit, head])
  if (moved.code !== 0) return { updated: false, reason: `the branch moved while the settings were being updated; nothing was changed` }
  return { updated: true, ...(await syncCheckout(dir, io, oldBlob, newBlob, current, profile)) }
}

const SETTINGS_COMMIT_MESSAGE = 'chore: update the supervisor settings to the profile of this Mentat'

/** A tree listing (`ls-tree -z`) with the entry `name` pointed at `sha`; throws when there is no such entry. */
function withEntry(listing: string, name: string, sha: string): string {
  let found = false
  const entries = listing.split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t')
    if (entry.slice(tab + 1) !== name) return entry
    found = true
    const [mode, type] = entry.slice(0, tab).split(' ')
    return `${mode} ${type} ${sha}\t${name}`
  })
  if (!found) throw new Error(`${name} is missing from the tree git listed`)
  return `${entries.join('\0')}\0`
}

/** The commit of `head` with `.claude/settings.json` set to `blob`, as Mentat; the branch is not moved here. */
async function commitProfileBlob(dir: string, io: SupervisorHomeIo, head: string, blob: string): Promise<string> {
  const [folder, name] = SETTINGS_FILE.split('/')
  const inner = (await runGit(io, dir, ['ls-tree', '-z', `${head}:${folder}`], 'git ls-tree')).stdout
  const innerTree = (await runGit(io, dir, ['mktree', '-z'], 'git mktree', withEntry(inner, name, blob))).stdout.trim()
  const root = (await runGit(io, dir, ['ls-tree', '-z', head], 'git ls-tree')).stdout
  const rootTree = (await runGit(io, dir, ['mktree', '-z'], 'git mktree', withEntry(root, folder, innerTree))).stdout.trim()
  const identity = ['-c', `user.name=${COMMIT_IDENTITY.name}`, '-c', `user.email=${COMMIT_IDENTITY.email}`, '-c', 'commit.gpgsign=false']
  return (await runGit(io, dir, [...identity, 'commit-tree', '--no-gpg-sign', rootTree, '-p', head, '-m', SETTINGS_COMMIT_MESSAGE], 'git commit-tree')).stdout.trim()
}

/**
 * After the commit: the index entry and the file are moved to the new profile only while they still hold
 * the old one, so an edit made meanwhile stays (it then shows as a change against the new commit).
 */
async function syncCheckout(
  dir: string,
  io: SupervisorHomeIo,
  oldBlob: string,
  newBlob: string,
  oldText: string,
  newText: string
): Promise<{ reason?: string }> {
  const kept: string[] = []
  const entry = await io.git(dir, ['ls-files', '-s', '--', SETTINGS_FILE])
  const [mode, sha] = entry.stdout.trim().split(/\s+/)
  if (entry.code === 0 && sha === oldBlob) {
    const set = await io.git(dir, ['update-index', '--cacheinfo', `${mode},${newBlob},${SETTINGS_FILE}`])
    if (set.code !== 0) kept.push('the index')
  } else {
    kept.push('the index')
  }
  if (!io.fs.replaceIf(path.join(dir, ...SETTINGS_FILE.split('/')), oldText, newText)) kept.push('the file')
  return kept.length ? { reason: `committed, but ${kept.join(' and ')} changed meanwhile and still differ from the new commit` } : {}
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

/**
 * Runs a project's quality gates in a session's worktree and returns the receipts
 * (docs/session-driver.md section 5.2). It decides nothing: `planGates` says which gates are due
 * and the caller stores the receipts.
 *
 * A receipt is given only for a gate after which the tip and the tree were still the ones the run
 * started on. The worker controls the worktree, the index, `.git/info` and the repository's own
 * configuration, so the tree check does not take git's plain answer for it. What it does not catch
 * is in section 10 of the design. Text from a command, git or a file name is redacted here, before it
 * is cut to length or stored. Every dependency is injected.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { formatGuardFindings, packageFilesToCompare, scanDiff } from './diff-guards'
import { ensurePrivateDir } from './driver-private-dir'
import type { DriverPolicyConfig, GateDef, GateReceipt } from './driver-types'
import { readTreeStatus, type TreeStatus } from './driver-git'
import { CONFIG_LIST, FILTER_QUESTION, filtersOff, withGitOptions } from './driver-git-filters'
import { cleanText, errorText } from './driver-scrub'
import { scriptsDiffer } from './gate-definitions'
import { scrubSecrets, windowsBatchProblem, type Semaphore, type runTestCommand } from './pr-lifecycle-test'
import { gateCommandHash, isDiffGuardsGate } from './quality-gates'
import { fileIdentity, isInside, leadsInto, realPath, realPathOrSelf, type PathView } from './driver-worktree-paths'
import { quoteName } from './work-item'

export type GitRunner = (
  cwd: string,
  args: readonly string[],
  opts?: { timeoutMs?: number; input?: string }
) => Promise<{ code: number | null; stdout: string; stderr: string }>

export const MAX_GATE_LOG_BYTES = 2 * 1024 * 1024
export const GATE_TAIL_BYTES = 4 * 1024
export const MAX_RECEIPT_TAIL_CHARS = 4000
const GIT_TIMEOUT_MS = 60_000
const MAX_GIT_ERROR_CHARS = 300
const MAX_NAMED_FILES = 3
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'
/**
 * Set for every read that compares files, over the repository's own configuration: no replacement
 * objects, this folder as the work tree whatever `core.worktree` says, no file monitor, and full
 * stat data, so a change that keeps size and time is still seen.
 */
const TREE_READ: readonly string[] = [
  '--no-replace-objects', '--no-optional-locks', '--work-tree=.', '-c', 'core.fsmonitor=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default'
]

/**
 * Untracked files that do not void a run although no `.gitignore` names them. Agent tools keep their
 * own state in these places (settings, locks, nested worktrees, Mentat's briefing) and hide it with
 * private ignore rules, so it is there in ordinary worktrees and says nothing about the work.
 * `anyDepth` names count anywhere in the path, `topLevel` names only as its first folder.
 */
export const AGENT_STATE_NAMES: Readonly<{ anyDepth: readonly string[]; topLevel: readonly string[] }> = {
  anyDepth: ['.claude'],
  topLevel: ['.mentat']
}

export interface GateRunDeps {
  runCommand: typeof runTestCommand
  git: GitRunner
  now: () => number
  /** Folder for this session's gate logs; created when missing. */
  logDir: string
  /** At most one gate run on the machine at a time: a shared semaphore from `createSemaphore(1)`. */
  slot: Semaphore
  /** Where the gate's allowed variables and PATH come from. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
  /** Default `process.platform`. */
  platform?: NodeJS.Platform
}

export interface GateRunInput {
  worktreePath: string
  /** Full SHA the gates were planned for. */
  tip: string
  /** Where the branch left its base, for the built-in diff guards. Without it that gate fails. */
  mergeBase?: string
  gates: readonly GateDef[]
  /** Every approved gate of the project: the diff guards report a change to what these run. Default: `gates`. */
  projectGates?: readonly GateDef[]
  /**
   * Asked right before every gate and once after the last: a reason not to go on (the driver was
   * switched off, the project paused, the lock lost), or null. An error counts as a reason. Default:
   * always go on.
   */
  mayContinue?: () => string | null | Promise<string | null>
  deps: GateRunDeps
}

export interface GateRunOutcome {
  /** One receipt per gate that ran to a result on an unchanged tip and tree. */
  receipts: GateReceipt[]
  /** Why the run stopped early. The gate that was running then, and those after it, have no receipt. */
  voided?: string
  /**
   * What `mayContinue` answered when it ended the run. The receipts are those of the gates that had
   * finished. Nothing was wrong with the tree, so the rest need not wait before they are run again.
   */
  calledOff?: string
}

/** What one gate gave, before the tree is checked again. */
type GateResult = Pick<GateReceipt, 'exit' | 'timedOut' | 'passed' | 'durationMs' | 'logTail'>

const notRun = (logTail: string): GateResult => ({ exit: null, timedOut: false, passed: false, durationMs: 0, logTail })

/** The subcommand in a git argument list, after the global options. */
const gitCommand = (args: readonly string[]): string => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? ''

/** Run git and return its output. Throws with git's own words when it did not exit 0. */
async function readGit(input: GateRunInput, args: readonly string[], stdin?: string): Promise<string> {
  const { code, stdout, stderr } = await input.deps.git(input.worktreePath, args, { timeoutMs: GIT_TIMEOUT_MS, ...(stdin !== undefined ? { input: stdin } : {}) })
  if (code !== 0) throw new Error(`git ${gitCommand(args)} failed (exit ${code}): ${cleanText(stderr).trim().slice(0, MAX_GIT_ERROR_CHARS)}`)
  return stdout
}

const withOptions = (input: GateRunInput, options: readonly string[]): GateRunInput => ({ ...input, deps: { ...input.deps, git: withGitOptions(input.deps.git, options) } })

/**
 * The run with every filter program switched off for its git calls. Read anew each time, because a gate
 * can change the configuration. Throws when a filter cannot be switched off. Not for a `status`: see
 * `readTreeStatus`.
 */
async function withoutFilters(input: GateRunInput): Promise<GateRunInput> {
  const off = filtersOff(await readGit(input, CONFIG_LIST))
  if ('problem' in off) throw new Error(off.problem)
  return withOptions(input, off.options)
}

function isAgentState(file: string): boolean {
  const segments = file.split('/')
  return segments.some((s) => AGENT_STATE_NAMES.anyDepth.includes(s)) || (segments.length > 1 && AGENT_STATE_NAMES.topLevel.includes(segments[0]))
}

function fileExists(file: string): boolean {
  try {
    fs.statSync(file)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

/**
 * The owner's own ignore file, or undefined when there is none. Read at global scope only: the
 * repository's `core.excludesFile` is the worker's to set. A relative path is not used, because git
 * would look for it in the worktree; nor is a file in the worktree or a link into it, which the worker
 * can write. What only such a file hides counts as untracked.
 */
async function globalIgnoreFile(input: GateRunInput): Promise<string | undefined> {
  const { env = process.env, platform = process.platform, git } = input.deps
  const args = ['config', '--global', '--includes', '--type=path', '--get', 'core.excludesFile']
  const { code, stdout, stderr } = await git(input.worktreePath, args, { timeoutMs: GIT_TIMEOUT_MS })
  if (code !== 0 && code !== 1) throw new Error(`git config failed (exit ${code}): ${cleanText(stderr).trim().slice(0, MAX_GIT_ERROR_CHARS)}`)
  const home = envValue(env, 'HOME', platform) || os.homedir()
  const configHome = envValue(env, 'XDG_CONFIG_HOME', platform) || path.join(home, '.config')
  const file = code === 0 ? stdout.replace(/\r?\n$/, '') : path.join(configHome, 'git', 'ignore') // exit 1: not set
  return path.isAbsolute(file) && fileExists(file) && !leadsInto(path.resolve(input.worktreePath), file, { pathApi: path, realPath, identity: fileIdentity }) ? file : undefined
}

/** Untracked files the owner has not agreed to: named by no `.gitignore`, not by the owner's global ignore file, and not agent state. */
async function unexplainedFiles(input: GateRunInput): Promise<string[]> {
  const ignoreFile = await globalIgnoreFile(input)
  const patterns = ['--exclude-per-directory=.gitignore', ...(ignoreFile === undefined ? [] : [`--exclude-from=${ignoreFile}`])]
  const listed = await readGit(input, [...TREE_READ, 'ls-files', '--others', ...patterns, '-z'])
  return listed.split('\0').filter((file) => file !== '' && !isAgentState(file))
}

/**
 * The status of the tracked files. Without the submodule flag git would run inside a submodule, where
 * that repository's own filter programs count and are not switched off; the git runner cannot add it
 * behind the options of TREE_READ.
 */
const TRACKED_STATUS: readonly string[] = [...TREE_READ, 'status', '--porcelain=v2', '-z', '--untracked-files=no', '--ignore-submodules=dirty']

/** Why the tracked files are not, or may not be, the ones of the tip. */
function trackedChange({ output, uncertain }: TreeStatus): string | undefined {
  if (output.trim() === '') return undefined
  return uncertain === null ? 'the worktree has uncommitted changes' : `it is not known whether the worktree is clean: ${uncertain}`
}

/** Why the files on disk are not the ones of the tip, as far as git can tell. */
async function fileProblem(input: GateRunInput, tree: TreeStatus): Promise<string | undefined> {
  // Tags: a lower-case letter is assume-unchanged, S is skip-worktree. Git skips such files in every comparison.
  const hidden = (await readGit(input, [...TREE_READ, 'ls-files', '-v', '-z'])).split('\0').find((entry) => /^[a-zS] /.test(entry))
  if (hidden !== undefined) return `the index hides changes to ${quoteName(cleanText(hidden.slice(2)))}`
  const changed = trackedChange(tree)
  if (changed !== undefined) return changed
  // .git/info/exclude and the repository's core.excludesFile are not in the commit, so they hide nothing here.
  const files = await unexplainedFiles(input)
  if (files.length === 0) return undefined
  const names = files.slice(0, MAX_NAMED_FILES).map((f) => quoteName(cleanText(f))).join(', ')
  const more = files.length > MAX_NAMED_FILES ? ` and ${files.length - MAX_NAMED_FILES} more` : ''
  return `the worktree has untracked files that no .gitignore names: ${names}${more}; list them in .gitignore or remove them`
}

/** Why the worktree is not what the run was planned for, or undefined. A read that fails is a reason too. */
async function treeProblem(run: GateRunInput): Promise<string | undefined> {
  try {
    // First, so that a commit made during the look shows as a moved tip.
    const tree = await readTreeStatus((args, stdin) => readGit(run, args, stdin), TRACKED_STATUS, [...TREE_READ, ...FILTER_QUESTION])
    const input = withOptions(run, tree.options)
    const head = (await readGit(input, ['rev-parse', 'HEAD'])).trim()
    if (head !== input.tip) return `the tip moved from ${input.tip.slice(0, 12)} to ${head.slice(0, 12)}`
    return await fileProblem(input, tree)
  } catch (err) {
    return `could not read the worktree: ${errorText(err)}`
  }
}

/** The real paths of the worktree and the gate's folder, or why the gate cannot run there. */
function gateFolder(worktreePath: string, cwd: string): { worktree: string; folder: string } | { problem: string } {
  const outside = { problem: `the folder ${cwd} is outside the worktree` }
  if (!isInside(path.resolve(worktreePath), path.resolve(worktreePath, cwd), path)) return outside
  try {
    const worktree = realPath(worktreePath)
    const folder = realPath(path.resolve(worktreePath, cwd))
    return isInside(worktree, folder, path) ? { worktree, folder } : outside
  } catch (err) {
    return { problem: `the folder ${cwd} cannot be read: ${errorText(err)}` }
  }
}

// ---------------------------------------------------------------------------
// Which program a command names
// ---------------------------------------------------------------------------

export interface CommandLookup {
  platform: NodeJS.Platform
  /** The PATH the gate gets; undefined when it has none. */
  pathEnv: string | undefined
  /** PATHEXT, used on Windows only. */
  pathExt: string | undefined
  /** The gate's folder, absolute. */
  cwd: string
  /** The worktree, absolute, with links resolved; null when the question is not about one worktree. */
  worktree: string | null
  /** The file exists and can be run. */
  isFile: (file: string) => boolean
  pathApi: path.PlatformPath
  /** Resolves links in a PATH entry before it is compared with the worktree. Default: the entry itself. */
  realPath?: (dir: string) => string
  /** Knows a folder that has two names. Default: no folder is known. */
  identity?: (place: string) => string | null
}

/** The file names Windows tries for a command: as written when it has a known extension, then with each extension. */
function commandNames(name: string, how: CommandLookup): string[] {
  if (how.platform !== 'win32') return [name]
  const extensions = (how.pathExt || DEFAULT_PATHEXT).split(';').filter((e) => e.startsWith('.'))
  const hasExtension = extensions.some((e) => name.toLowerCase().endsWith(e.toLowerCase()))
  return [...(hasExtension ? [name] : []), ...extensions.map((e) => name + e)]
}

const pathView = ({ pathApi, realPath: resolved = (p) => p, identity = () => null }: CommandLookup): PathView => ({ pathApi, realPath: resolved, identity })

/**
 * The folders of PATH that may supply a command: absolute and outside the worktree. On Windows with a
 * drive or a share, and not `\\?\` or `\\.\`, which go round the rules by which paths are compared.
 */
function trustedPathEntries(how: CommandLookup): { trusted: string[]; allTrusted: boolean } {
  const { pathApi, platform } = how
  const entries = (how.pathEnv ?? '').split(pathApi.delimiter).map((e) => (platform === 'win32' ? e.replace(/^"(.*)"$/, '$1') : e))
  const isAbsolute = (dir: string): boolean => (platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/]))/.test(dir) : pathApi.isAbsolute(dir))
  const { worktree } = how
  const isOutside = (dir: string): boolean => worktree === null || !leadsInto(worktree, dir, pathView(how))
  const trusted = entries.filter((dir) => isAbsolute(dir) && isOutside(dir))
  return { trusted, allTrusted: trusted.length === entries.length }
}

const hasFolder = (argv0: string, platform: NodeJS.Platform): boolean => argv0.includes('/') || (platform === 'win32' && argv0.includes('\\'))

/** The first file of these names in the PATH folders that may supply a command. */
function findOnPath(names: readonly string[], how: CommandLookup): string | null {
  return trustedPathEntries(how).trusted.flatMap((dir) => names.map((n) => how.pathApi.join(dir, n))).find(how.isFile) ?? null
}

/**
 * The program to start for a gate's command, or null when there is none. The owner approved a
 * name, so a file in the worktree must not take its place: a bare name is looked up only in PATH
 * folders outside the worktree. Windows would otherwise look in the gate's folder first. Elsewhere
 * the name is returned as it is, unless PATH itself leads into the worktree. A path with a
 * separator is what the owner approved: used as given when absolute, else from the gate's folder.
 */
export function resolveCommand(argv0: string, how: CommandLookup): string | null {
  const { platform, pathApi, isFile } = how
  if (pathApi.isAbsolute(argv0)) return argv0
  const names = commandNames(argv0, how)
  if (platform === 'win32' && argv0.includes(':')) return null // "C:tool" means a folder that depends on the process
  if (hasFolder(argv0, platform)) return names.map((n) => pathApi.resolve(how.cwd, n)).find(isFile) ?? null
  if (platform !== 'win32' && (how.pathEnv === undefined || trustedPathEntries(how).allTrusted)) return argv0
  return findOnPath(names, how)
}

function isRunnableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false
    fs.accessSync(file, fs.constants.X_OK) // on Windows this only checks that the file exists
    return true
  } catch {
    return false // missing or unreadable: not a candidate
  }
}

/** A variable's value; Windows names are matched without regard to case. */
function envValue(env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform): string | undefined {
  const key = platform === 'win32' ? Object.keys(env).find((k) => k.toUpperCase() === name) : name
  return key === undefined ? undefined : env[key]
}

/** What a command lookup needs to know of the machine, whatever the gate and the worktree. */
export type MachineLookup = Omit<CommandLookup, 'cwd' | 'worktree'>

/** The lookup every gate run uses, on this machine. */
export function machineLookup(env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): MachineLookup {
  return {
    platform,
    pathEnv: envValue(env, 'PATH', platform),
    pathExt: envValue(env, 'PATHEXT', platform),
    isFile: isRunnableFile,
    pathApi: path,
    realPath: realPathOrSelf,
    identity: fileIdentity
  }
}

type Environment = Readonly<Record<string, string | undefined>>

const NO_TRUSTED_FOLDER = 'PATH has no folder a gate may take programs from: every entry is relative, empty or inside the worktree'
/** Windows looks in the current folder before PATH, unless this is set. */
const NO_CURRENT_FOLDER = 'NoDefaultCurrentDirectoryInExePath'

/** Whether PATH is set and leaves nothing to look in. Without a PATH the system uses its own folders, which is no danger. */
const hasNoTrustedFolder = (how: CommandLookup): boolean => how.pathEnv !== undefined && trustedPathEntries(how).trusted.length === 0

/**
 * The environment a gate's process gets: PATH has only the folders that may supply a command, so what
 * the gate starts by name (`cargo` starts `rustc`) cannot come from the worktree either. With none
 * left the gate must not run, because an empty PATH means the current folder.
 */
export function gateEnvironment(env: Environment, how: CommandLookup): { env: Environment } | { problem: string } {
  if (hasNoTrustedFolder(how)) return { problem: NO_TRUSTED_FOLDER }
  const isWindows = how.platform === 'win32'
  const isPath = (name: string): boolean => (isWindows ? name.toUpperCase() === 'PATH' : name === 'PATH')
  const key = Object.keys(env).find(isPath)
  const others = Object.fromEntries(Object.entries(env).filter(([name]) => !isPath(name)))
  const pathEnv = how.pathEnv === undefined ? undefined : trustedPathEntries(how).trusted.join(how.pathApi.delimiter)
  return { env: { ...others, ...(key === undefined ? {} : { [key]: pathEnv }), ...(isWindows ? { [NO_CURRENT_FOLDER]: '1' } : {}) } }
}

/** The file a command starts, as far as the driver can tell; null when it is not found or the system decides. */
function programOf(argv0: string, how: CommandLookup): string | null {
  if (how.pathApi.isAbsolute(argv0)) return absoluteNames(argv0, how.platform).find(how.isFile) ?? null
  const resolved = resolveCommand(argv0, how)
  // A bare name that comes back as it is has not been looked up yet: the system does that at the start.
  return resolved === argv0 ? findOnPath([argv0], how) : resolved
}

/**
 * Why the program of a gate must not run, or null. A trusted folder can hold a link into the worktree,
 * as `npm link` makes one, and then the agent writes the program. A command that names a file of the
 * worktree itself is what the owner approved, and the diff guards report a change to it.
 */
export function programProblem(argv0: string, how: CommandLookup): string | null {
  const { platform, pathApi, worktree } = how
  if (worktree === null) return null
  const isOwn = pathApi.isAbsolute(argv0) ? isInside(worktree, argv0, pathApi) : hasFolder(argv0, platform)
  const program = isOwn ? null : programOf(argv0, how)
  return program !== null && leadsInto(worktree, program, pathView(how)) ? `the program ${argv0} is a file of the worktree: ${program} links to it` : null
}

// ---------------------------------------------------------------------------
// Whether the gates can run here
// ---------------------------------------------------------------------------

/**
 * `unknown`: it cannot be told without a worktree (a script of the repository), or the system
 * decides (no PATH). Not a problem in itself.
 */
export interface GateAvailability {
  id: string
  status: 'ok' | 'unavailable' | 'unknown'
  /** Why it is not `ok`. */
  reason?: string
}

/** The names under which the system starts an absolute path. Windows adds an extension that is missing. */
const absoluteNames = (command: string, platform: NodeJS.Platform): string[] => (platform === 'win32' ? [command, `${command}.com`, `${command}.exe`] : [command])

function commandAvailability(argv0: string, how: CommandLookup): Omit<GateAvailability, 'id'> {
  const { platform, pathApi } = how
  const notFound = { status: 'unavailable', reason: `command not found: ${argv0}` } as const
  const isAbsolute = pathApi.isAbsolute(argv0)
  if (hasNoTrustedFolder(how)) return { status: 'unavailable', reason: NO_TRUSTED_FOLDER }
  if (!isAbsolute && hasFolder(argv0, platform)) return { status: 'unknown', reason: `${argv0} is looked up in each worktree` }
  const resolved = resolveCommand(argv0, how)
  if (resolved === null) return notFound
  if (!isAbsolute && resolved === argv0 && how.pathEnv === undefined) return { status: 'unknown', reason: `there is no PATH, so the system decides where ${argv0} is looked up` }
  const program = programOf(argv0, how)
  if (!program) return notFound
  const batch = windowsBatchProblem(program, platform)
  return batch ? { status: 'unavailable', reason: batch } : { status: 'ok' }
}

/**
 * For every gate of the rules, whether its command would be found on this machine, by the lookup a
 * run uses. Nothing is run. PATH folders inside a worktree are skipped at a run and cannot be told
 * apart here.
 */
export function gateAvailability(config: DriverPolicyConfig, lookup: MachineLookup): Array<{ project: string; gates: GateAvailability[] }> {
  const how: CommandLookup = { ...lookup, cwd: '', worktree: null }
  return Object.entries(config.projects).map(([project, { gates }]) => ({
    project,
    gates: gates.map((gate) => ({ id: gate.id, ...(isDiffGuardsGate(gate) ? { status: 'ok' as const } : commandAvailability(gate.argv[0], how)) }))
  }))
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/**
 * The changed package.json files whose `scripts` differ. Read from the commits; `cat-file blob` runs no
 * text conversion. A side that cannot be read counts as a change.
 */
async function changedScripts(input: GateRunInput, diff: string, gates: readonly GateDef[]): Promise<Set<string>> {
  const read = async (commit: string, file: string | null): Promise<string | null> =>
    file === null ? null : readGit(input, ['--no-replace-objects', 'cat-file', 'blob', `${commit}:${file}`]).catch((err: unknown) => `cannot be read: ${errorText(err)}`)
  const changed = new Set<string>()
  for (const { before, after, file } of packageFilesToCompare(diff, gates)) {
    if (scriptsDiffer(await read(input.mergeBase ?? '', before), await read(input.tip, after))) changed.add(file)
  }
  return changed
}

const projectGatesOf = (input: GateRunInput): readonly GateDef[] => input.projectGates ?? input.gates

async function runDiffGuards(run: GateRunInput, logPath: string): Promise<GateResult> {
  if (!run.mergeBase) return notRun('no merge base known')
  const input = await withoutFilters(run)
  const started = input.deps.now()
  const gates = projectGatesOf(input)
  // --text shows a file that attributes mark as binary. The options after it override settings that
  // would change the diff's format or leave files out. A rename is shown as a deletion and an addition, so
  // that a file cannot take or lose the name that gives it its meaning without being seen.
  const diff = await readGit(input, [
    '--no-replace-objects', 'diff', '--unified=0', '--no-color', '--no-renames', '--text', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', `${input.mergeBase}..${input.tip}`
  ])
  const findings = scanDiff(diff, { gates, changedScripts: await changedScripts(input, diff, gates) })
  const log = scrubSecrets(formatGuardFindings(findings, Number.POSITIVE_INFINITY)).text
  fs.writeFileSync(logPath, log === '' ? 'no findings\n' : `${log}\n`, { mode: 0o600 })
  const passed = findings.length === 0
  return { exit: passed ? 0 : 1, timedOut: false, passed, durationMs: input.deps.now() - started, logTail: scrubSecrets(formatGuardFindings(findings)).text }
}

async function runCommandGate(input: GateRunInput, gate: GateDef, logPath: string): Promise<GateResult> {
  const { env = process.env, platform, runCommand } = input.deps
  const place = gateFolder(input.worktreePath, gate.cwd)
  if ('problem' in place) return notRun(`not run: ${place.problem}`)
  const lookup: CommandLookup = { ...machineLookup(env, platform), cwd: place.folder, worktree: place.worktree }
  const environment = gateEnvironment(env, lookup)
  if ('problem' in environment) return notRun(`not run: ${environment.problem}`)
  const command = resolveCommand(gate.argv[0], lookup)
  if (command === null) return notRun(`could not start: command not found: ${gate.argv[0]}`)
  const problem = programProblem(gate.argv[0], lookup)
  if (problem !== null) return notRun(`not run: ${problem}`)
  const result = await runCommand({
    argv: [command, ...gate.argv.slice(1)],
    cwd: place.folder,
    env: environment.env,
    timeoutMs: gate.timeoutSeconds * 1000,
    logPath,
    maxLogBytes: MAX_GATE_LOG_BYTES,
    tailBytes: GATE_TAIL_BYTES
  })
  const { exit, timedOut, durationMs, spawnError, logError } = result
  const notes = [spawnError && `could not start: ${spawnError}`, logError].filter(Boolean)
  // `runTestCommand` redacts its log; its notes are the system's words, which can quote the command.
  return { exit, timedOut, passed: exit === 0 && !timedOut && !spawnError, durationMs, logTail: cleanText([result.logTail, ...notes].filter(Boolean).join('\n')) }
}

/** Run one gate. An error on the way is a failed gate, never a missing or passing one. */
async function runGate(input: GateRunInput, gate: GateDef): Promise<GateReceipt> {
  const logPath = path.join(input.deps.logDir, `${input.tip.slice(0, 12)}-${gate.id}.log`)
  let result: GateResult
  try {
    result = isDiffGuardsGate(gate) ? await runDiffGuards(input, logPath) : await runCommandGate(input, gate, logPath)
  } catch (err) {
    result = notRun(`the gate could not be run: ${errorText(err)}`)
  }
  return {
    gateId: gate.id,
    kind: gate.kind,
    tip: input.tip,
    commandHash: gateCommandHash(gate, input.mergeBase, { projectGates: projectGatesOf(input) }),
    ...(isDiffGuardsGate(gate) && input.mergeBase ? { mergeBase: input.mergeBase } : {}),
    ...result,
    logPath,
    logTail: result.logTail.slice(-MAX_RECEIPT_TAIL_CHARS),
    at: input.deps.now()
  }
}

/** Why the run must not go on, or undefined. */
async function stopReason({ mayContinue }: GateRunInput): Promise<string | undefined> {
  try {
    const reason = (await mayContinue?.()) ?? null
    return reason === null ? undefined : reason || 'the run was called off'
  } catch (err) {
    return `could not tell whether the run may go on: ${errorText(err)}`
  }
}

/** The outcome, with the reason when the run was called off during its last gate. */
async function withLastWord(input: GateRunInput, outcome: GateRunOutcome): Promise<GateRunOutcome> {
  const calledOff = await stopReason(input)
  return calledOff === undefined ? outcome : { ...outcome, calledOff }
}

async function runInSlot(input: GateRunInput): Promise<GateRunOutcome> {
  try {
    const { problem, unsafe } = ensurePrivateDir(input.deps.logDir)
    if (unsafe) return { receipts: [], voided: `the log folder is not private: ${problem}` }
  } catch (err) {
    return { receipts: [], voided: `could not make the log folder: ${errorText(err)}` }
  }
  const before = await treeProblem(input)
  if (before) return { receipts: [], voided: before }
  const receipts: GateReceipt[] = []
  for (const gate of input.gates) {
    const calledOff = await stopReason(input)
    if (calledOff !== undefined) return { receipts, calledOff }
    const receipt = await runGate(input, gate)
    const after = await treeProblem(input)
    if (after) return withLastWord(input, { receipts, voided: `after gate ${gate.id}: ${after}` })
    receipts.push(receipt)
  }
  return withLastWord(input, { receipts })
}

/**
 * Run the gates one after another, all of them also after a failure, so one fix round sees every
 * failure. The tip and the tree are read before the first gate and after each one; a moved tip, a
 * tracked change, an untracked file that is not explained, or a failed read voids the run from
 * that point. `mayContinue` can end the run between two gates; a gate that has begun runs to its end.
 */
export async function runGates(input: GateRunInput): Promise<GateRunOutcome> {
  if (input.gates.length === 0) return { receipts: [] }
  return input.deps.slot.run(() => runInSlot(input))
}

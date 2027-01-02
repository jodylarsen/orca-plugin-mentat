import { currentLiveCommit } from './live-commit-now'
import { terminalPauseName } from './agent-pause'
import { slugProject } from './blocker-document'
import { followSession } from './supervisor-handle'
import { identityFileStore, supervisorIdentityFile } from './supervisor-identity-file'
import { computeBlockerState, opScopeMatchesProject } from './blocker-state'
import { launchArgs, launchNote, readSelection } from './launch'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import {
  ASK_POLICY_MARKER,
  askPolicyInstructions,
  findPriorAnswers,
  formatAskNote,
  oneLine,
  digestStatus,
  digestWindow,
  readDigestSlot,
  readStandingDefaults,
  standingDefaultsPath,
  writeDigestSlot,
  type PriorAnswer,
  type StandingDefaultsRead
} from './ask-policy'
import { restoreCheckRecipient, saveCheckRecipient, writeCheckRecipient } from './check-mcp'
import { CHECK_COMPLETE_MARKER, DEFAULT_SELF_REVIEW_INSTRUCTIONS, DEFAULT_SUPERVISOR_PROMPT, completionInstructions } from './default-supervisor'
import {
  crossTaskPrompt,
  emptyHandoffPlan,
  handoffCount,
  handoffNote,
  planAskHandoff,
  taskSessionMail,
  type HandoffPlan,
  type HandoffQuestion
} from './ask-handoff'
import {
  agentBlockerGaps,
  BRIEF_RULES_MARKER,
  briefInstructions,
  briefProblems,
  formatBriefGapNote,
  type AgentRef,
  type BriefGap
} from './blocker-brief'
import { isExplicitAgentBlocker, normalizeAgentState } from './orca-collector'
import { findSupervisorHomeWorktree, supervisorHomeDir } from './supervisor-home'
import { MENTAT_WORKTREE_NAME, findMentatWorktree, findTargetProject, parseSupervisorTarget, pickWorktreeSession } from './supervisor-target'
import {
  WAKE_STATE_FILE,
  afterWake,
  countWake,
  decideWake,
  endBusyRun,
  readWakeState,
  resendNote,
  selfReviewInterval,
  wakesUntilSelfReview,
  selfReviewWaitsForCheck,
  wakeLimits,
  writeWakeState,
  type SupervisorPresence,
  type WakeDecision,
  type WakeMode,
  type WakeState
} from './wake'
import { WAKE_LOG_FILE, appendWakeLog, readWakeLogTail } from './wake-log'
import {
  BUILTIN_PROMPT_LABEL,
  BUILTIN_PROMPT_NAME,
  isPromptVersionFile,
  listPromptProposals,
  prepareProposalTarget,
  promptMaxChars,
  promptVersionLabel,
  readApprovedRecord,
  resolveActivePrompt
} from './prompt-approval'
import type {
  ClockStatus,
  DecisionDraft,
  LedgerEvent,
  PlanCoverageSummary,
  PluginSettings,
  ProjectBriefingStatus,
  WakeLogEntry
} from './protocol'

const execFileAsync = promisify(execFile)

export const DEFAULT_EXCLUDED = new Set<string>([])

let tmpCounter = 0

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export interface SupervisorPaths {
  home: string
  /** The supervisor home repository, `<home>/.mentat/supervisor`: where the supervisor session runs by default. */
  supervisorHome: string
  stateDir: string
  briefingsDir: string
  ledgerPath: string
  ledgerLockPath: string
  clockLockPath: string
  openprojectIndexPath: string
  completedPath: string
  requestedPath: string
  /** Old self-review counter, read once to seed the wake state. */
  reviewedPath: string
  compactedPath: string
  wakeStatePath: string
  /** One JSON line per wake, including those that sent nothing. */
  wakeLogPath: string
  pausedPath: string
  plansDir: string
  promptDir: string
  promptFile: string
  reviewLogPath: string
  backlogReportPath: string
  opScriptPath: string
  evaluatorWorktreePath: string
  /** Key ("YYYY-MM-DD HH:MM", local) of the last ask batch a dispatched check carried. */
  askDigestPath: string
  /** Handles of the question sessions Mentat started in the supervisor's worktree; never taken for the supervisor. */
  askSessionsPath: string
}

/** `paths` with the supervisor prompt folder (and `current.txt` inside it) moved to `promptDir`. */
export function withPromptDir(paths: SupervisorPaths, promptDir: string): SupervisorPaths {
  return { ...paths, promptDir, promptFile: path.join(promptDir, 'current.txt') }
}

/**
 * The folders and files Mentat uses under `homeDir`. `options.promptDir` (the `supervisorPromptDir`
 * setting, already resolved) replaces the default prompt folder `<home>/prompts/orca-supervisor`.
 */
export function defaultPaths(homeDir = os.homedir(), options: { promptDir?: string } = {}): SupervisorPaths {
  const stateDir = path.join(homeDir, '.local/state/orca-supervisor')
  const briefingsDir = path.join(stateDir, 'briefings')
  const promptDir = options.promptDir ?? path.join(homeDir, 'prompts/orca-supervisor')
  return {
    home: homeDir,
    supervisorHome: supervisorHomeDir(homeDir),
    stateDir,
    briefingsDir,
    ledgerPath: path.join(briefingsDir, 'ledger.jsonl'),
    ledgerLockPath: path.join(briefingsDir, 'ledger.lock'),
    clockLockPath: path.join(stateDir, 'clock.lock'),
    openprojectIndexPath: path.join(briefingsDir, 'openproject.json'),
    completedPath: path.join(stateDir, 'completed'),
    requestedPath: path.join(stateDir, 'requested'),
    reviewedPath: path.join(stateDir, 'self-review-requested'),
    compactedPath: path.join(stateDir, 'compaction-requested'),
    wakeStatePath: path.join(stateDir, WAKE_STATE_FILE),
    wakeLogPath: path.join(stateDir, WAKE_LOG_FILE),
    pausedPath: path.join(stateDir, 'paused.json'),
    plansDir: path.join(homeDir, 'reports/orca-plans'),
    promptDir,
    promptFile: path.join(promptDir, 'current.txt'),
    reviewLogPath: path.join(homeDir, 'reports/orca-supervisor-reviews.md'),
    backlogReportPath: path.join(homeDir, 'reports/orca-backlog.md'),
    opScriptPath: path.join(homeDir, '.claude/skills/openproject/scripts/op'),
    evaluatorWorktreePath: process.env.MENTAT_EVALUATOR_WORKTREE || '',
    askDigestPath: path.join(stateDir, 'ask-digest'),
    askSessionsPath: path.join(stateDir, 'ask-sessions.json')
  }
}

export function resolveOrcaCli(): string {
  const envCli = process.env.ORCA_CLI_COMMAND
  if (envCli && fs.existsSync(envCli)) return envCli
  const userData = process.env.ORCA_USER_DATA_PATH
  if (userData) {
    const candidate = path.join(userData, 'linux-orca-cli-shim/orca')
    if (fs.existsSync(candidate)) return candidate
  }
  const home = os.homedir()
  const shim = path.join(home, '.config/orca/linux-orca-cli-shim/orca')
  if (fs.existsSync(shim)) return shim
  const localBin = path.join(home, '.local/bin/orca-ide')
  if (fs.existsSync(localBin)) return localBin
  const optBin = '/opt/Orca/resources/bin/orca-ide'
  if (fs.existsSync(optBin)) return optBin
  // Never fall back to bare 'orca' on Linux (GNOME Orca screen reader)
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

export type CliRunner = (args: string[], options?: { timeoutMs?: number; stdin?: string }) => Promise<any>

/** An error reported by Orca. A transport failure may still follow successful delivery. */
export class OrcaCliError extends Error {
  readonly code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
  }
}

/** An answer from Orca that still leaves open whether the message was delivered. */
const OPEN_ANSWER_RE = /time[d_ -]*out|unknown|pending|in[_ -]progress|unreachable|unavailable|disconnected|connection|interrupted/i

export function sendRefused(err: unknown): boolean {
  return err instanceof OrcaCliError && ['not_found', 'terminal_not_found', 'denied'].includes(err.code) &&
    !OPEN_ANSWER_RE.test(err.message)
}

export const defaultCliRunner: CliRunner = async (args, options = {}) => {
  const cli = resolveOrcaCli()
  const timeoutMs = options.timeoutMs ?? 20000
  const finalArgs = [...args, '--json']

  return await new Promise((resolve, reject) => {
    const child = execFile(
      cli,
      finalArgs,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ORCA_RUN_ID: undefined }
      },
      (err, stdout, stderr) => {
        const rawOut = (stdout || '').trim()
        if (rawOut) {
          try {
            const parsed = JSON.parse(rawOut)
            if (parsed && parsed.ok === true) {
              resolve(parsed.result)
              return
            }
            const msg = parsed?.error?.message || parsed?.error || `Orca CLI error: ${args.slice(0, 2).join(' ')}`
            reject(parsed?.ok === false ? new OrcaCliError(String(msg), String(parsed.error?.code ?? '')) : new Error(String(msg)))
            return
          } catch {
            // fall through
          }
        }
        if (err) {
          const cleanErr = (stderr || err.message || 'Orca CLI failed').split('\n')[0]
          reject(new Error(cleanErr))
          return
        }
        reject(new Error(`Empty response from ${args.slice(0, 2).join(' ')}`))
      }
    )
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin)
      child.stdin.end()
    }
  })
}

export function escapeNonAsciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => {
    return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
  })
}

export function mergeExcludedProjects(excludedProjectsRaw?: string): Set<string> {
  const excluded = new Set(DEFAULT_EXCLUDED)
  if (excludedProjectsRaw) {
    for (const item of excludedProjectsRaw.split(',')) {
      const clean = item.trim().toLowerCase()
      if (clean) excluded.add(clean)
    }
  }
  return excluded
}

/** The stored pauses. `error`: they could not be read, and the lists say nothing. */
export function readPausedState(paths: SupervisorPaths = defaultPaths()): {
  projects: string[]
  agents: string[]
  error?: string
} {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(paths.pausedPath, 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the file does not hold lists of projects and agents')
    const { projects = [], agents = [] } = raw as { projects?: unknown; agents?: unknown }
    if (!Array.isArray(projects) || !Array.isArray(agents)) throw new Error('the file does not hold lists of projects and agents')
    return { projects: projects.map(String), agents: agents.map(String) }
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { projects: [], agents: [] }
    return { projects: [], agents: [], error: `Corrupt paused.json: ${err?.message || err}` }
  }
}

/**
 * Turns the pause of `id` over, or to `wanted` when that is given: what a button said it would do, however
 * old the page was. Throws, and writes nothing, while the stored pauses cannot be read: they would be lost.
 */
export function togglePausedItem(
  kind: 'project' | 'agent',
  id: string,
  paths: SupervisorPaths = defaultPaths(),
  wanted?: boolean
): { projects: string[]; agents: string[]; paused: boolean } {
  const cur = readPausedState(paths)
  if (cur.error) throw new Error(`The stored pauses could not be read, so nothing was paused or resumed. Repair the file ${paths.pausedPath}, or delete it to start without pauses. ${cur.error}`)
  const key = kind === 'project' ? 'projects' : 'agents'
  const set = new Set(cur[key])
  const paused = wanted ?? !set.has(id)
  if (paused === set.has(id)) return { ...cur, paused }
  if (paused) set.add(id)
  else set.delete(id)
  const next = {
    projects: kind === 'project' ? Array.from(set).sort() : cur.projects,
    agents: kind === 'agent' ? Array.from(set).sort() : cur.agents
  }
  fs.mkdirSync(path.dirname(paths.pausedPath), { recursive: true })
  tmpCounter += 1
  const tmp = `${paths.pausedPath}.tmp.${process.pid}.${tmpCounter}`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  fs.renameSync(tmp, paths.pausedPath)
  return { ...next, paused }
}

export function readCount(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0
  const raw = fs.readFileSync(filePath, 'utf8').trim()
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`Invalid counter value in ${path.basename(filePath)}`)
  }
  return Number.parseInt(raw, 10)
}

export function writeCount(filePath: string, value: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  tmpCounter += 1
  const tmp = `${filePath}.tmp.${process.pid}.${tmpCounter}`
  fs.writeFileSync(tmp, `${value}\n`, 'utf8')
  fs.renameSync(tmp, filePath)
}

export interface LedgerReadResult {
  events: LedgerEvent[]
  /** Number of lines that could not be parsed and were skipped. */
  skipped: number
  /** 1-based line numbers of the skipped lines (first 20). */
  skippedLines: number[]
}

function parseLedgerLine(line: string): LedgerEvent | null {
  try {
    const parsed = JSON.parse(line) as LedgerEvent
    if (!parsed || typeof parsed !== 'object' || typeof parsed.kind !== 'string') return null
    return {
      ...parsed,
      at: typeof parsed.at === 'number' && parsed.at < 1e12 ? parsed.at * 1000 : Number(parsed.at || 0)
    }
  } catch {
    return null
  }
}

/** Read the ledger, skipping (and counting) unparseable lines instead of failing the whole read. */
export function readLedgerDetailed(paths: SupervisorPaths = defaultPaths()): LedgerReadResult {
  if (!fs.existsSync(paths.ledgerPath)) return { events: [], skipped: 0, skippedLines: [] }
  const lines = fs.readFileSync(paths.ledgerPath, 'utf8').split(/\r?\n/)
  const events: LedgerEvent[] = []
  const skippedLines: number[] = []
  let skipped = 0
  lines.forEach((line, i) => {
    if (line.trim().length === 0) return
    const event = parseLedgerLine(line)
    if (event) {
      events.push(event)
      return
    }
    skipped += 1
    if (skippedLines.length < 20) skippedLines.push(i + 1)
  })
  return { events, skipped, skippedLines }
}

export function readLedger(paths: SupervisorPaths = defaultPaths()): LedgerEvent[] {
  return readLedgerDetailed(paths).events
}

export function ledgerWarning(result: LedgerReadResult): string | undefined {
  if (result.skipped === 0) return undefined
  return `ledger.jsonl has ${result.skipped} unreadable line(s) (line ${result.skippedLines.join(', ')}); they were skipped`
}

interface LedgerExtras {
  action?: string
  scope?: string
}

function appendLedger(
  paths: SupervisorPaths,
  kind: LedgerEvent['kind'],
  project: string,
  ids: string[],
  detail: string,
  extras: LedgerExtras = {}
): LedgerEvent {
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  const stampSec = Date.now() / 1000
  const optional: LedgerExtras = {
    ...(extras.action ? { action: extras.action } : {}),
    ...(extras.scope ? { scope: extras.scope } : {})
  }
  const recordObj = { kind, project, ids, detail, at: stampSec, ...optional }
  const fd = fs.openSync(paths.ledgerPath, 'a')
  try {
    fs.writeSync(fd, escapeNonAsciiJson(recordObj) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  return { kind, project, ids, detail, at: stampSec * 1000, ...optional }
}

const LOCK_KILL_GRACE_MS = 500

/**
 * Spawn `flock` holding the lock while `cat` waits on stdin. The holder runs in its own
 * process group because flock's child (sh/cat) inherits the lock fd and must die too.
 */
function spawnLockHolder(flockArgs: string[], lockPath: string): ChildProcess {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const child = spawn('flock', [...flockArgs, lockPath, 'sh', '-c', 'echo LOCKED; exec cat'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true
  })
  // EPIPE on the holder's stdin only means the holder already exited, which is the goal.
  child.stdin?.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') child.emit('error', err)
  })
  return child
}

function signalLockGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  try {
    process.kill(-child.pid, signal)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return
    child.kill(signal)
  }
}

/** End a lock holder: close stdin so `cat` exits, SIGTERM the group, then SIGKILL after a grace period. */
export function endLockHolder(child: ChildProcess | null): void {
  if (!child) return
  child.stdin?.end()
  signalLockGroup(child, 'SIGTERM')
  if (child.exitCode !== null || child.signalCode !== null) return
  const killTimer = setTimeout(() => signalLockGroup(child, 'SIGKILL'), LOCK_KILL_GRACE_MS)
  killTimer.unref()
  child.once('exit', () => clearTimeout(killTimer))
}

function waitForLockHolder(child: ChildProcess, timeoutMs: number, timeoutMessage: string, exitMessage: (code: number | null) => string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buf = ''
    let settled = false
    const settle = (err?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) {
        endLockHolder(child)
        reject(err)
      } else {
        resolve()
      }
    }
    const timer = setTimeout(() => settle(new Error(timeoutMessage)), timeoutMs)
    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString()
      if (buf.includes('LOCKED')) settle()
    })
    child.on('error', (err) => settle(err))
    child.on('exit', (code) => {
      if (!buf.includes('LOCKED')) settle(new Error(exitMessage(code)))
    })
  })
}

/** Acquire OS-level flock on a lockfile while running an async function. */
export async function withFlock<T>(lockPath: string, fn: () => Promise<T> | T, timeoutMs = 10000): Promise<T> {
  const child = spawnLockHolder(['-x'], lockPath)
  await waitForLockHolder(
    child,
    timeoutMs,
    `Timed out after ${timeoutMs} ms waiting for lock ${path.basename(lockPath)}`,
    (code) => `flock exited with code ${code}`
  )
  try {
    return await fn()
  } finally {
    endLockHolder(child)
  }
}

/** Probe whether another process currently holds flock on clock.lock. */
export async function probeClockLock(paths: SupervisorPaths = defaultPaths()): Promise<boolean> {
  if (!fs.existsSync(paths.clockLockPath)) return false
  return await new Promise((resolve) => {
    execFile('flock', ['-n', '-x', paths.clockLockPath, 'true'], { timeout: 2000 }, (err) => {
      resolve(Boolean(err))
    })
  })
}

/** Hold an exclusive non-blocking flock on clock.lock for the lifetime of the built-in clock. */
export async function acquireClockLock(paths: SupervisorPaths = defaultPaths()): Promise<ChildProcess> {
  const child = spawnLockHolder(['-n', '-x'], paths.clockLockPath)
  await waitForLockHolder(
    child,
    3000,
    'Timed out acquiring clock.lock',
    (code) => `clock.lock is already held by another supervisor clock (exit ${code})`
  )
  return child
}

export function releaseClockLock(holder: ChildProcess | null): void {
  endLockHolder(holder)
}

/**
 * Whether a project slug names a project in the `excludedProjects` setting. An entry matches as
 * written (lower-cased) or slugified, so a project can be excluded by its slug or its display name.
 */
export function isProjectExcluded(project: string, excludedProjectsRaw?: string): boolean {
  if (!project) return false
  for (const entry of mergeExcludedProjects(excludedProjectsRaw)) {
    if (entry === project || slugProject(entry) === project) return true
  }
  return false
}

export function readProjectList(paths: SupervisorPaths, excluded: Set<string>): string[] {
  const projectsFile = path.join(paths.plansDir, 'projects')
  if (!fs.existsSync(projectsFile)) {
    throw new Error(`Projects file missing: ${projectsFile}`)
  }
  return fs
    .readFileSync(projectsFile, 'utf8')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((p) => /^[a-z0-9-]+$/.test(p) && !excluded.has(p))
}

function isNonEmptyField(v: unknown): boolean {
  if (v === null || v === undefined) return false
  if (typeof v === 'string') return v.trim().length > 0
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v).length > 0
  return Boolean(v)
}

export function readDecisionDrafts(paths: SupervisorPaths, project: string): { drafts: DecisionDraft[]; error?: string } {
  const filePath = path.join(paths.plansDir, 'decisions', `${project}.json`)
  if (!fs.existsSync(filePath)) return { drafts: [] }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!Array.isArray(raw)) return { drafts: [], error: 'expected a JSON array' }
    const required = ['id', 'tasks', 'evidence', 'question', 'options', 'recommendation', 'impact', 'parallel']
    const ids = new Set<string>()
    const drafts: DecisionDraft[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object' || required.some((k) => !isNonEmptyField((item as any)[k]))) {
        return { drafts: [], error: 'missing decision evidence or fields' }
      }
      const id = String((item as any).id)
      if (ids.has(id)) return { drafts: [], error: `duplicate ID: ${id}` }
      ids.add(id)
      drafts.push(item as DecisionDraft)
    }
    return { drafts }
  } catch (err: any) {
    return { drafts: [], error: err?.message || 'invalid JSON' }
  }
}

function seenIds(events: LedgerEvent[], kind: LedgerEvent['kind']): Set<string> {
  const set = new Set<string>()
  for (const e of events) {
    if (e.kind === kind) {
      for (const id of e.ids || []) set.add(String(id))
    }
  }
  return set
}

export { opScopeMatchesProject }

export function getBriefingStatuses(
  excludedProjectsRaw?: string,
  paths: SupervisorPaths = defaultPaths()
): ProjectBriefingStatus[] {
  const excluded = mergeExcludedProjects(excludedProjectsRaw)
  const projectsFile = path.join(paths.plansDir, 'projects')
  const ledger = readLedgerDetailed(paths)
  const events = ledger.events
  const ledgerError = ledgerWarning(ledger)
  if (!fs.existsSync(projectsFile)) {
    return []
  }
  let opIndex: Record<string, any[]> = {}
  try {
    if (fs.existsSync(paths.openprojectIndexPath)) {
      opIndex = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
    }
  } catch {
    // ignore corrupt openproject index
  }
  const allProjects = fs
    .readFileSync(projectsFile, 'utf8')
    .split(/\s+/)
    .filter((p) => /^[a-z0-9-]+$/.test(p))
  const valid = allProjects.filter((p) => !excluded.has(p))
  const nowMs = Date.now()
  const auditsDir = path.join(paths.plansDir, 'audits')
  const auditFiles = fs.existsSync(auditsDir) ? fs.readdirSync(auditsDir).filter((f) => f.endsWith('.md')) : []

  return valid.map((project) => {
    const es = events.filter((e) => e.project === project)
    const { drafts, error: draftError } = readDecisionDrafts(paths, project)
    const error = [draftError, ledgerError].filter(Boolean).join('; ') || undefined
    const sent = seenIds(es, 'sent')
    const answered = seenIds(es, 'answer')
    const reported = seenIds(es, 'reported')

    const pendingDrafts = draftError ? [] : drafts.filter((d) => !sent.has(String(d.id)) && !answered.has(String(d.id)))

    const unreportedAudits: string[] = []
    for (const file of auditFiles) {
      const stem = file.slice(0, -3)
      if (!stem.startsWith(`${project}-`)) continue
      if (allProjects.some((q) => q.length > project.length && stem.startsWith(`${q}-`))) continue
      const auditId = stem.slice(project.length + 1)
      if (!reported.has(auditId)) unreportedAudits.push(auditId)
    }
    unreportedAudits.sort()

    const activeBlockers = computeBlockerState(es, opIndex, project).active
    const cooldownUntil = es
      .filter((e) => e.kind === 'sent')
      .reduce((max, e) => Math.max(max, e.at + 3600_000), 0)
    const eligible = cooldownUntil <= nowMs

    return {
      project,
      hasPlan: fs.existsSync(path.join(paths.plansDir, `${project}.md`)),
      cooldownUntil,
      eligible,
      pendingDrafts,
      unreportedAudits,
      activeBlockers,
      recentEvents: es.slice(-8).reverse(),
      ...(error ? { error } : {})
    }
  })
}

/** Status name Jira/Linear tickets are moved to when the owner explicitly closes them. */
const TRACKER_CLOSED_STATUS = 'Done'
/** OpenProject status name used for an explicit close; resolved to an href via GET /statuses. */
const OPENPROJECT_CLOSED_STATUS = 'Closed'
const OP_SCRIPT_TIMEOUT_MS = 10_000
const OP_LIST_TIMEOUT_MS = 35_000
/** Exact tracker key (Jira/Linear), e.g. LWI-337. `LWI-337-ttl` does not match. */
const TRACKER_KEY_RE = /^[A-Z][A-Z0-9]+-\d+$/
/** Exact OpenProject blocker id, e.g. OP334. */
const OPENPROJECT_ID_RE = /^OP(\d+)$/

export interface TicketUpdateResult {
  updated: string[]
  errors: string[]
}

type IndexRow = unknown[]
type TrackerIndex = Record<string, IndexRow>

function indexLockPath(paths: SupervisorPaths): string {
  return path.join(paths.briefingsDir, 'openproject.lock')
}

function readTrackerIndex(paths: SupervisorPaths): TrackerIndex {
  if (!fs.existsSync(paths.openprojectIndexPath)) return {}
  const raw: unknown = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('openproject.json is not a JSON object')
  }
  return raw as TrackerIndex
}

function writeJsonAtomic(filePath: string, value: unknown, indent: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  tmpCounter += 1
  const tmp = `${filePath}.tmp.${process.pid}.${tmpCounter}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, indent), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

async function runOpScript(paths: SupervisorPaths, args: string[], timeoutMs = OP_SCRIPT_TIMEOUT_MS): Promise<string> {
  try {
    const { stdout } = await execFileAsync(paths.opScriptPath, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
    return stdout
  } catch (err: unknown) {
    const stderr = String((err as { stderr?: unknown })?.stderr || '').trim()
    throw new Error(`op ${args.slice(0, 2).join(' ')}: ${stderr.split('\n')[0] || errorMessage(err)}`)
  }
}

async function resolveOpenProjectStatusHref(paths: SupervisorPaths, name: string): Promise<string> {
  const data = JSON.parse(await runOpScript(paths, ['get', '/statuses']))
  const elements: any[] = data?._embedded?.elements || []
  const match = elements.find((e) => String(e?.name || '').toLowerCase() === name.toLowerCase())
  const href = match?._links?.self?.href
  if (!href) throw new Error(`OpenProject status "${name}" not found`)
  return String(href)
}

async function updateTrackerTicket(
  key: string,
  row: IndexRow,
  detail: string,
  close: boolean,
  cli: CliRunner
): Promise<string> {
  const provider = String(row[6] || '')
  const scopeSite = String(row[7] || '')
  if (provider !== 'jira' && provider !== 'linear') return ''
  const scopeFlag = provider === 'jira' ? '--site' : '--workspace'
  await cli([provider, 'comment', 'add', key, '--body', `Mentat decision: ${detail}`])
  if (!close) return `${key}->commented`
  const statusArgs = [provider, 'status', 'set', key, '--to', TRACKER_CLOSED_STATUS]
  if (scopeSite) statusArgs.push(scopeFlag, scopeSite)
  try {
    await cli(statusArgs)
  } catch (err: unknown) {
    throw new Error(`commented, but status change failed: ${errorMessage(err)}`)
  }
  return `${key}->${TRACKER_CLOSED_STATUS}`
}

async function updateOpenProjectWorkPackage(
  num: string,
  detail: string,
  closedHref: string | null,
  paths: SupervisorPaths
): Promise<{ label: string; commentError?: string }> {
  if (closedHref) {
    const wp = JSON.parse(await runOpScript(paths, ['get', `/work_packages/${num}`]))
    const body = JSON.stringify({ lockVersion: wp.lockVersion, _links: { status: { href: closedHref } } })
    await runOpScript(paths, ['patch', `/work_packages/${num}`, body])
  }
  const commentBody = JSON.stringify({ comment: { raw: `Mentat decision: ${detail}` } })
  try {
    await runOpScript(paths, ['post', `/work_packages/${num}/activities`, commentBody])
  } catch (err: unknown) {
    if (!closedHref) throw err
    return { label: `OP${num}->${OPENPROJECT_CLOSED_STATUS}`, commentError: `closed, but comment failed: ${errorMessage(err)}` }
  }
  return { label: `OP${num}->${closedHref ? OPENPROJECT_CLOSED_STATUS : 'commented'}` }
}

/** Re-read the index under its lock and apply only the status changes, so a concurrent refresh is not clobbered. */
async function persistIndexStatuses(paths: SupervisorPaths, changes: Record<string, string>): Promise<void> {
  if (Object.keys(changes).length === 0) return
  await withFlock(indexLockPath(paths), () => {
    if (!fs.existsSync(paths.openprojectIndexPath)) return
    const index = readTrackerIndex(paths)
    const stamp = new Date().toISOString()
    const next: TrackerIndex = { ...index }
    for (const [key, status] of Object.entries(changes)) {
      const row = index[key]
      if (!Array.isArray(row)) continue
      const copy = [...row]
      copy[2] = status
      copy[4] = stamp
      next[key] = copy
    }
    writeJsonAtomic(paths.openprojectIndexPath, next, 2)
  })
}

/**
 * Apply the owner's answer to indexed Jira/Linear/OpenProject tickets.
 * Only an explicit action changes anything: `close` comments and closes, `proceed` only comments.
 * A missing, `custom`, `hold` or unknown action makes no tracker call at all.
 * IDs must match exactly (no prefixes, no numbers taken from the free-text detail).
 * A ticket is updated only for `project`: its index scope names the project, or the project's own
 * ledger logged a `block` for that exact id (a Jira/Linear scope is the tracker's project key, which
 * often differs from the repo slug).
 */
export async function updateOpenProjectTicketsOnAnswer(
  ids: string[],
  detail: string,
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner,
  action?: string,
  project?: string
): Promise<TicketUpdateResult> {
  const close = action === 'close'
  if (!close && action !== 'proceed') return { updated: [], errors: [] }
  if (!project) return { updated: [], errors: ['project not provided; ticket update skipped'] }
  const updated: string[] = []
  const errors: string[] = []
  const statusChanges: Record<string, string> = {}

  let index: TrackerIndex
  try {
    index = readTrackerIndex(paths)
  } catch (err: unknown) {
    return { updated, errors: [`Tracker index unreadable: ${errorMessage(err)}`] }
  }

  const uniqueIds = [...new Set(ids.map((id) => id.trim()))]
  let blockedHere = new Set<string>()
  try {
    blockedHere = seenIds(readLedger(paths).filter((e) => e.project === project), 'block')
  } catch (err: unknown) {
    errors.push(`Ledger unreadable; only index scopes are used: ${errorMessage(err)}`)
  }
  const rowBelongs = (key: string, answeredId: string, provider: (p: string) => boolean): string | null => {
    const row = index[key]
    if (!Array.isArray(row)) return null
    if (!opScopeMatchesProject(String(row[0] ?? ''), project) && !blockedHere.has(answeredId)) {
      errors.push(`${key}: belongs to scope '${row[0]}', not project ${project}; not updated`)
      return null
    }
    if (!provider(rowProvider(row))) {
      errors.push(`${key}: tracker provider '${rowProvider(row)}' does not match the ticket kind; not updated`)
      return null
    }
    return key
  }

  for (const key of uniqueIds.filter((id) => TRACKER_KEY_RE.test(id))) {
    if (!rowBelongs(key, key, (p) => p === 'jira' || p === 'linear')) continue
    const row = index[key]
    try {
      const label = await updateTrackerTicket(key, row, detail, close, cli)
      if (!label) continue
      updated.push(label)
      if (close) statusChanges[key] = TRACKER_CLOSED_STATUS
    } catch (err: unknown) {
      errors.push(`${key}: ${errorMessage(err)}`)
    }
  }

  const opNums = uniqueIds
    .map((id) => id.match(OPENPROJECT_ID_RE)?.[1])
    .filter((n): n is string => Boolean(n) && Array.isArray(index[n as string]))
    .filter((n) => rowBelongs(n, `OP${n}`, (p) => p === 'openproject') !== null)
  if (opNums.length > 0) {
    if (!fs.existsSync(paths.opScriptPath)) {
      errors.push(`OpenProject script missing (${paths.opScriptPath}); not updated: ${opNums.map((n) => `OP${n}`).join(', ')}`)
    } else {
      let closedHref: string | null = null
      let resolveError = ''
      if (close) {
        try {
          closedHref = await resolveOpenProjectStatusHref(paths, OPENPROJECT_CLOSED_STATUS)
        } catch (err: unknown) {
          resolveError = errorMessage(err)
        }
      }
      for (const num of opNums) {
        if (resolveError) {
          errors.push(`OP${num}: ${resolveError}`)
          continue
        }
        try {
          const result = await updateOpenProjectWorkPackage(num, detail, closedHref, paths)
          updated.push(result.label)
          if (result.commentError) errors.push(`OP${num}: ${result.commentError}`)
          if (closedHref) statusChanges[num] = OPENPROJECT_CLOSED_STATUS
        } catch (err: unknown) {
          errors.push(`OP${num}: ${errorMessage(err)}`)
        }
      }
    }
  }

  try {
    await persistIndexStatuses(paths, statusChanges)
  } catch (err: unknown) {
    errors.push(`Tracker index not updated: ${errorMessage(err)}`)
  }
  return { updated, errors }
}

export interface BriefingActionParams {
  cmd: 'sent' | 'answer' | 'block' | 'reported'
  project: string
  ids: string[]
  detail: string
  action?: string
  /** Full, verbatim text of the decision being answered. Stored on the ledger line, never truncated. */
  scope?: string
  excludedProjects?: string
  supervisorTerminal?: string
}

export interface BriefingActionResult {
  event: LedgerEvent
  auditLaunched?: boolean
  message?: string
}

const SAFE_ACTION_RE = /^[A-Za-z0-9_-]{1,40}$/
const EVALUATOR_LAUNCH_TIMEOUT_MS = 25000

/** IDs an answer may name: active blockers (as getBriefingStatuses shows them) and unanswered decision drafts. */
function answerableIds(project: string, excludedProjects: string | undefined, paths: SupervisorPaths): Set<string> {
  const status = getBriefingStatuses(excludedProjects, paths).find((s) => s.project === project)
  const answerable = new Set<string>(status?.activeBlockers ?? [])
  const { drafts, error } = readDecisionDrafts(paths, project)
  if (error) return answerable
  const answered = seenIds(readLedger(paths).filter((e) => e.project === project), 'answer')
  for (const d of drafts) {
    const id = String(d.id)
    if (!answered.has(id)) answerable.add(id)
  }
  return answerable
}

function recordAnswer(
  params: BriefingActionParams,
  ids: string[],
  answered: Set<string>,
  paths: SupervisorPaths
): BriefingActionResult {
  const { project } = params
  const detail = params.detail.trim()
  const dupes = ids.filter((id) => answered.has(id))
  if (dupes.length > 0) {
    throw new Error(`Already answered: ${dupes.join(', ')}`)
  }
  const answerable = answerableIds(project, params.excludedProjects, paths)
  const unknown = ids.filter((id) => !answerable.has(id))
  if (unknown.length > 0) {
    throw new Error(`Not an active blocker or open decision for ${project}: ${unknown.join(', ')}`)
  }
  if (params.action !== undefined && params.action !== '' && !SAFE_ACTION_RE.test(params.action)) {
    throw new Error(`Invalid answer action: ${params.action}`)
  }
  const extras: LedgerExtras = { action: params.action || undefined, scope: params.scope?.trim() ? params.scope : undefined }
  const implicitHold = (!params.action || params.action === 'custom') && /\bkeep\b.*\bon hold\b/i.test(detail)
  if (params.action === 'hold' || implicitHold) {
    const event = appendLedger(paths, 'reported', project, ids, `Held: ${detail}`, extras)
    return { event, message: `Kept on hold for ${project}` }
  }
  const event = appendLedger(paths, 'answer', project, ids, detail, extras)
  return { event, message: `Recorded answer for ${project}` }
}

function recordSent(
  project: string,
  ids: string[],
  detail: string,
  es: LedgerEvent[],
  paths: SupervisorPaths
): BriefingActionResult {
  const sent = seenIds(es, 'sent')
  const answered = seenIds(es, 'answer')
  const cooldownUntil = es
    .filter((e) => e.kind === 'sent')
    .reduce((max, e) => Math.max(max, e.at + 3600_000), 0)
  if (cooldownUntil > Date.now()) {
    throw new Error('Rolling 1-hour cooldown is still active for this project')
  }
  if (!fs.existsSync(path.join(paths.plansDir, `${project}.md`))) {
    throw new Error(`Plan missing for ${project}`)
  }
  const { drafts, error } = readDecisionDrafts(paths, project)
  if (error) throw new Error(`Invalid decision drafts for ${project}: ${error}`)
  const pending = new Set(drafts.map((d) => String(d.id)).filter((id) => !sent.has(id) && !answered.has(id)))
  if (ids.length === 0 || new Set(ids).size !== ids.length || ids.some((id) => !pending.has(id))) {
    throw new Error('Unknown, already answered, duplicate, or repeated decision ID')
  }
  const event = appendLedger(paths, 'sent', project, ids, detail)
  return { event, message: `Recorded sent batch for ${project}` }
}

type LockedOutcome = BriefingActionResult & { launchEvaluator?: { key: string; receiptPath: string } }

function recordUnderLedgerLock(params: BriefingActionParams, ids: string[], paths: SupervisorPaths): LockedOutcome {
  const { cmd, project } = params
  const detail = params.detail.trim()
  const validProjects = readProjectList(paths, mergeExcludedProjects(params.excludedProjects))
  if (!validProjects.includes(project) || isProjectExcluded(project, params.excludedProjects)) {
    throw new Error(`Unknown or excluded project: ${project}`)
  }
  const es = readLedger(paths).filter((e) => e.project === project)

  if (cmd === 'sent') return recordSent(project, ids, detail, es, paths)

  if (cmd === 'block') {
    if (ids.length !== 1 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(ids[0])) {
      throw new Error('One safe incident ID is required for block')
    }
    const key = ids[0]
    if (seenIds(es, 'block').has(key)) {
      throw new Error(`Blocker ${key} is already logged (inspect launch receipt)`)
    }
    const event = appendLedger(paths, 'block', project, [key], detail)
    const receiptPath = path.join(paths.plansDir, `audit-${project}-${key}.launch`)
    if (fs.existsSync(receiptPath)) {
      return { event, auditLaunched: false, message: 'Blocker logged; evaluator receipt already exists' }
    }
    if (!paths.evaluatorWorktreePath || !fs.existsSync(paths.evaluatorWorktreePath)) {
      return { event, auditLaunched: false, message: 'Blocker logged; evaluator worktree missing' }
    }
    return { event, launchEvaluator: { key, receiptPath } }
  }

  if (ids.length === 0 || ids.some((id) => !/^[A-Za-z0-9_.-]+$/.test(id))) {
    throw new Error(`At least one valid ID is required for ${cmd}`)
  }
  if (cmd === 'answer') return recordAnswer(params, ids, seenIds(es, 'answer'), paths)
  const event = appendLedger(paths, cmd, project, ids, detail)
  return { event, message: `Recorded ${cmd} for ${project}` }
}

function buildEvaluatorPrompt(project: string, key: string, supervisorTerminal: string | undefined, paths: SupervisorPaths): string {
  const auditFile = `audits/${project}-${key}.md`
  const reportLine = supervisorTerminal
    ? `Mail ${supervisorTerminal} via Orca with results, missing sources and any verified decision blockers.`
    : `No supervisor terminal is configured, so do not mail anyone: put results, missing sources and any verified decision blockers in ${auditFile}.`
  return (
    `Independent read-only review of user blocker ${project} ${key}. ` +
    `Read the matching incident and prior briefing in ${paths.ledgerPath} ` +
    `plus project plan, decisions and verified evidence. Diagnose why it was not handled earlier, what was knowable, ` +
    `and recommend concrete prevention to next briefing. Write only ${auditFile} under ${paths.plansDir}. ` +
    `Read ${path.join(paths.plansDir, 'README.md')} first and follow it. Planning/audit only. No repo edits, publication, live operations, ` +
    `workflow triggers, direct questions to the user, other agents, or changes outside assigned reports. No spending, credentials, ` +
    `permissions or destructive actions. Read latest coverage and scoped backlog, ` +
    `verify current evidence. ${reportLine} Do not stop after acknowledgment.`
  )
}

function writeReceipt(receiptPath: string, value: unknown): string {
  try {
    writeJsonAtomic(receiptPath, value, 2)
    return ''
  } catch (err: unknown) {
    return ` (receipt not saved: ${errorMessage(err)})`
  }
}

/** Runs outside the ledger lock: the block is already recorded whatever happens here. */
async function launchBlockEvaluator(
  recorded: LockedOutcome,
  params: BriefingActionParams,
  paths: SupervisorPaths,
  cli: CliRunner
): Promise<BriefingActionResult> {
  const { key, receiptPath } = recorded.launchEvaluator!
  const prompt = buildEvaluatorPrompt(params.project, key, params.supervisorTerminal, paths)
  try {
    const args = await launchArgs(cli, readSelection(paths))
    const res = await cli(
      [
        'agent',
        'launch',
        '--environment',
        'local',
        '--worktree',
        `path:${paths.evaluatorWorktreePath}`,
        '--surface',
        'terminal',
        ...args,
        '--prompt',
        prompt
      ],
      { timeoutMs: EVALUATOR_LAUNCH_TIMEOUT_MS }
    )
    const receiptNote = writeReceipt(receiptPath, { ok: true, result: res })
    return { event: recorded.event, auditLaunched: true, message: `Blocker logged & independent evaluator launched${receiptNote}` }
  } catch (err: unknown) {
    const receiptNote = writeReceipt(receiptPath, { ok: false, error: errorMessage(err), at: new Date().toISOString() })
    return {
      event: recorded.event,
      auditLaunched: false,
      message: `Blocker logged; evaluator launch failed: ${errorMessage(err)}${receiptNote}`
    }
  }
}

export async function recordBriefingAction(
  params: BriefingActionParams,
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner
): Promise<BriefingActionResult> {
  const ids = params.ids.map((s) => s.trim()).filter(Boolean)
  if (!params.detail || !params.detail.trim()) {
    throw new Error('Detail / evidence is required')
  }
  if (!['sent', 'answer', 'block', 'reported'].includes(params.cmd)) {
    throw new Error(`Invalid briefing command: ${params.cmd}`)
  }
  const recorded = await withFlock(paths.ledgerLockPath, () => recordUnderLedgerLock(params, ids, paths))
  if (!recorded.launchEvaluator) {
    const { launchEvaluator: _unused, ...result } = recorded
    return result
  }
  return await launchBlockEvaluator(recorded, params, paths, cli)
}

export function getPlanCoverage(
  excludedProjectsRaw?: string,
  paths: SupervisorPaths = defaultPaths()
): PlanCoverageSummary {
  try {
    if (!fs.existsSync(paths.openprojectIndexPath)) {
      return {
        awaitingPlans: [],
        totalOpenProject: 0,
        mappedOpenProject: 0,
        unmappedByScope: {},
        crossProjectRefs: {},
        error: 'openproject.json not found'
      }
    }
    const index = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8')) as Record<string, [string, ...any[]]>
    const excluded = mergeExcludedProjects(excludedProjectsRaw)
    const projectsFile = path.join(paths.plansDir, 'projects')
    const projects = fs.existsSync(projectsFile)
      ? fs
          .readFileSync(projectsFile, 'utf8')
          .split(/\s+/)
          .filter((p) => /^[a-z0-9-]+$/.test(p) && !excluded.has(p))
      : []

    const awaitingPlans: string[] = []
    const found: Record<string, string[]> = {}

    for (const project of projects) {
      const planPath = path.join(paths.plansDir, `${project}.md`)
      if (!fs.existsSync(planPath)) {
        awaitingPlans.push(project)
        continue
      }
      const text = fs.readFileSync(planPath, 'utf8')
      const seen = new Set<string>()
      for (const m of text.matchAll(/(?:work_packages\/|(?:OP|OpenProject|WP)[ #:-]*)([0-9]+)\b/gi)) {
        const task = m[1]
        if (!seen.has(task) && task in index) {
          seen.add(task)
          if (!found[task]) found[task] = []
          found[task].push(project)
        }
      }
      for (const m of text.matchAll(/\b([A-Z][A-Z0-9]+-\d+)\b/g)) {
        const key = m[1]
        if (!seen.has(key) && key in index) {
          seen.add(key)
          if (!found[key]) found[key] = []
          found[key].push(project)
        }
      }
    }

    const unmappedByScope: Record<string, string[]> = {}
    for (const [taskId, meta] of Object.entries(index)) {
      const scope = String(meta[0] || 'unknown')
      if (!(scope in unmappedByScope)) unmappedByScope[scope] = []
      if (!found[taskId]) {
        unmappedByScope[scope].push(taskId)
      }
    }
    for (const scope of Object.keys(unmappedByScope)) {
      unmappedByScope[scope].sort((a, b) => Number(a) - Number(b))
    }

    const crossProjectRefs: Record<string, string[]> = {}
    for (const [k, v] of Object.entries(found)) {
      if (v.length > 1) crossProjectRefs[k] = v
    }

    return {
      awaitingPlans,
      totalOpenProject: Object.keys(index).length,
      mappedOpenProject: Object.keys(found).length,
      unmappedByScope,
      crossProjectRefs
    }
  } catch (err: any) {
    return {
      awaitingPlans: [],
      totalOpenProject: 0,
      mappedOpenProject: 0,
      unmappedByScope: {},
      crossProjectRefs: {},
      error: err?.message || 'Failed to compute plan coverage'
    }
  }
}

type TrackerSource = 'jira' | 'linear' | 'openproject'

/** Rows from one source, or `unavailable` when the source is not configured/connected. */
type SourceFetch = { rows: TrackerIndex } | { unavailable: true; reason: string }

async function fetchJiraRows(cli: CliRunner): Promise<SourceFetch> {
  let conn: any
  try {
    conn = await cli(['jira', 'connection'])
  } catch (err: unknown) {
    return { unavailable: true, reason: errorMessage(err) }
  }
  if (!conn?.connected) return { unavailable: true, reason: 'not connected' }
  const rows: TrackerIndex = {}
  const list = await cli(['jira', 'list', '--filter', 'assigned', '--limit', '100'])
  const issues = list?.issues || list?.items || (Array.isArray(list) ? list : [])
  for (const it of issues) {
    const key = String(it.key || '')
    if (!key || !it.summary) continue
    const scope = String(it.project?.key || it.project?.name || key.split('-')[0] || 'jira').toLowerCase()
    const status = String(it.status?.name || it.status || 'Open')
    const assignee = it.assignee?.displayName || it.assignee?.name || null
    rows[key] = [scope, it.summary, status, assignee, it.updated || it.updatedAt || null, it.url || null, 'jira']
  }
  return { rows }
}

async function fetchLinearRows(cli: CliRunner): Promise<SourceFetch> {
  let teamRes: unknown
  try {
    teamRes = await cli(['linear', 'team', 'list'])
  } catch (err: unknown) {
    return { unavailable: true, reason: errorMessage(err) }
  }
  if (!teamRes) return { unavailable: true, reason: 'not connected' }
  const rows: TrackerIndex = {}
  const list = await cli(['linear', 'list', '--filter', 'assigned', '--limit', '100'])
  const issues = list?.issues || list?.items || (Array.isArray(list) ? list : [])
  for (const it of issues) {
    const key = String(it.identifier || it.key || '')
    if (!key || !it.title) continue
    const scope = String(it.project?.name || it.team?.key || key.split('-')[0] || 'linear').toLowerCase()
    const status = String(it.state?.name || it.state || 'Open')
    const assignee = it.assignee?.name || it.assignee?.displayName || null
    rows[key] = [scope, it.title, status, assignee, it.updatedAt || null, it.url || null, 'linear']
  }
  return { rows }
}

async function fetchOpenProjectRows(paths: SupervisorPaths): Promise<SourceFetch> {
  if (!fs.existsSync(paths.opScriptPath)) return { unavailable: true, reason: 'op script missing' }
  const rows: TrackerIndex = {}
  const projects: Record<string, string> = {}
  for (let page = 1; page <= 100; page++) {
    const data = JSON.parse(await runOpScript(paths, ['get', '/projects', 'pageSize=100', `offset=${page}`], OP_LIST_TIMEOUT_MS))
    for (const item of data._embedded?.elements || []) {
      const name = String(item.identifier || '')
      if (item.active !== false && !/^void-/i.test(`${name} ${item.name}`)) {
        projects[item._links.self.href] = name
      }
    }
    if (page * data.pageSize >= data.total) break
  }
  const opBlockedIds: string[] = []
  for (const project of Object.values(projects)) {
    let finished = false
    for (let page = 1; page <= 100; page++) {
      const data = JSON.parse(
        await runOpScript(paths, ['get', `/projects/${project}/work_packages`, 'pageSize=100', `offset=${page}`], OP_LIST_TIMEOUT_MS)
      )
      for (const t of data._embedded?.elements || []) {
        if (!t.subject) continue
        const a = t._links || {}
        const source = projects[a.project?.href]
        const statusTitle = String(a.status?.title || '')
        if (source) {
          rows[String(t.id)] = [source, t.subject, statusTitle, a.assignee?.title ?? null, t.updatedAt, null, 'openproject', null]
          if (/hold|block/i.test(statusTitle)) {
            opBlockedIds.push(String(t.id))
          }
        }
      }
      if (page * data.pageSize >= data.total) {
        finished = true
        break
      }
    }
    if (!finished) {
      throw new Error(`Pagination exceeded 100 pages for project ${project}`)
    }
  }

  // Fetch latest triage comment for held/blocked OpenProject items (bounded concurrency & time budget)
  const triageDeadline = Date.now() + 15_000
  for (let i = 0; i < opBlockedIds.length && Date.now() < triageDeadline; i += 20) {
    const chunk = opBlockedIds.slice(i, i + 20)
    await Promise.all(
      chunk.map(async (id) => {
        try {
          const { stdout } = await execFileAsync(
            paths.opScriptPath,
            ['get', `/work_packages/${id}/activities`],
            { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }
          )
          const act = JSON.parse(stdout)
          const comments = (act._embedded?.elements || [])
            .map((e: any) => String(e?.comment?.raw || '').trim())
            .filter((c: string) => c.length > 0 && !c.startsWith('Mentat decision:'))
          if (comments.length > 0) {
            rows[id][7] = comments[comments.length - 1].slice(0, 900)
          }
        } catch {
          // non-fatal if activities unavailable
        }
      })
    )
  }
  return { rows }
}

const LEGACY_ROW_PROVIDER: TrackerSource = 'openproject'

// Rows written before the provider column existed came only from OpenProject
function rowProvider(row: unknown): string {
  return Array.isArray(row) ? String(row[6] || LEGACY_ROW_PROVIDER) : ''
}

function previousRowsFor(previous: TrackerIndex, source: TrackerSource): TrackerIndex {
  return Object.fromEntries(Object.entries(previous).filter(([, row]) => rowProvider(row) === source))
}

/**
 * Rebuild the tracker index. Each source succeeds or fails on its own: a failed source keeps its
 * previous rows and is reported in `errors`; successful sources replace theirs (an empty result
 * clears them). The index is always rewritten, atomically, under openproject.lock.
 */
export async function refreshOpenProjectIndex(
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner
): Promise<{ count: number; errors: string[] }> {
  const fetchers: Array<[TrackerSource, string, () => Promise<SourceFetch>]> = [
    ['jira', 'Jira', () => fetchJiraRows(cli)],
    ['linear', 'Linear', () => fetchLinearRows(cli)],
    ['openproject', 'OpenProject', () => fetchOpenProjectRows(paths)]
  ]
  const outcomes = await Promise.all(
    fetchers.map(async ([source, label, fetch]) => {
      try {
        return { source, label, result: await fetch() }
      } catch (err: unknown) {
        return { source, label, failure: errorMessage(err) }
      }
    })
  )
  return await withFlock(indexLockPath(paths), () => {
    const errors: string[] = []
    let previous: TrackerIndex = {}
    try {
      previous = readTrackerIndex(paths)
    } catch (err: unknown) {
      errors.push(`Previous index unreadable, not kept: ${errorMessage(err)}`)
    }
    let rows: TrackerIndex = {}
    for (const outcome of outcomes) {
      const kept = previousRowsFor(previous, outcome.source)
      if ('failure' in outcome) {
        errors.push(`${outcome.label}: ${outcome.failure} (kept ${Object.keys(kept).length} previous rows)`)
        rows = { ...rows, ...kept }
      } else if ('unavailable' in outcome.result) {
        // Not configured is normal; only report it when this source had rows before.
        if (Object.keys(kept).length > 0) {
          errors.push(`${outcome.label} unavailable: ${outcome.result.reason} (kept ${Object.keys(kept).length} previous rows)`)
        }
        rows = { ...rows, ...kept }
      } else {
        rows = { ...rows, ...outcome.result.rows }
      }
    }
    writeJsonAtomic(paths.openprojectIndexPath, rows, 1)
    return { count: Object.keys(rows).length, errors }
  })
}

export function getLatestReviewLog(paths: SupervisorPaths = defaultPaths()): string {
  try {
    if (!fs.existsSync(paths.reviewLogPath)) return 'No supervisor self-reviews recorded yet.'
    const text = fs.readFileSync(paths.reviewLogPath, 'utf8').trim()
    return text.slice(-2500)
  } catch {
    return 'Unable to read supervisor review log.'
  }
}

export function readClockState(
  settings: PluginSettings,
  runtime: {
    builtInClockRunning: boolean
    externalLockActive: boolean
    activeSupervisors: string[]
    terminalConnected: boolean
    terminalWritable: boolean
    supervisorAgentState: string
    lastWakeAt: number | null
    lastWakeMessage: string
    automationEnabled: boolean
    automationLastRunAt: number | null
  },
  paths: SupervisorPaths = defaultPaths()
): ClockStatus {
  const builtinText = DEFAULT_SUPERVISOR_PROMPT.trim()
  const builtinVersion = {
    name: BUILTIN_PROMPT_NAME,
    label: BUILTIN_PROMPT_LABEL,
    text: promptPreview(builtinText)
  }
  // What checks really use: the approved prompt, whatever current.txt points to now.
  const activePrompt = resolveActivePrompt(paths)
  const activePromptVersion = activePrompt.version
  const activePromptText = activePrompt.text
  const maxChars = promptMaxChars(settings.promptMaxChars)
  let promptProposals: ClockStatus['promptProposals'] = []
  const promptVersions: Array<{ name: string; label: string; text: string }> = []
  const stateErrors: string[] = []
  const countOrReport = (filePath: string): number => {
    try {
      return readCount(filePath)
    } catch (err: unknown) {
      stateErrors.push(errorMessage(err))
      return 0
    }
  }
  const completed = countOrReport(paths.completedPath)
  const requested = countOrReport(paths.requestedPath)
  const wakeRead = readWakeState(paths.wakeStatePath, safeCount(paths.reviewedPath))
  if (wakeRead.error) stateErrors.push(wakeRead.error)
  const selfReviewEvery = selfReviewInterval(settings.selfReviewEveryWakes ?? Number.NaN)
  let lastWakes: WakeLogEntry[] = []
  try {
    lastWakes = readWakeLogTail(paths.wakeLogPath, LAST_WAKES_SHOWN)
  } catch (err: unknown) {
    stateErrors.push(`Wake log unreadable: ${errorMessage(err)}`)
  }
  const paused = readPausedState(paths)
  if (paused.error) stateErrors.push(paused.error)
  try {
    promptProposals = listPromptProposals(paths, { maxChars, activeChars: activePromptText.length })
  } catch (err: unknown) {
    stateErrors.push(`Prompt proposals unreadable: ${errorMessage(err)}`)
  }
  try {
    if (fs.existsSync(paths.promptDir)) {
      const files = fs
        .readdirSync(paths.promptDir)
        .filter(isPromptVersionFile)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      for (const file of files) {
        const fullPath = path.join(paths.promptDir, file)
        let text = ''
        try {
          if (fs.statSync(fullPath).isFile()) {
            text = promptPreview(fs.readFileSync(fullPath, 'utf8').trim())
          } else {
            continue
          }
        } catch {
          continue
        }
        promptVersions.push({
          name: file,
          label: promptVersionLabel(file),
          text
        })
      }
    }
  } catch {
    // ignore
  }
  promptVersions.push(builtinVersion)
  let effectiveLastWakeAt = runtime.lastWakeAt
  let effectiveLastWakeMsg = runtime.lastWakeMessage
  if (effectiveLastWakeAt === null) {
    try {
      const compMtime = fs.existsSync(paths.completedPath) ? fs.statSync(paths.completedPath).mtimeMs : 0
      const reqMtime = fs.existsSync(paths.requestedPath) ? fs.statSync(paths.requestedPath).mtimeMs : 0
      const best = Math.max(compMtime, reqMtime)
      if (best > 0) {
        effectiveLastWakeAt = Math.round(best)
        if (effectiveLastWakeMsg === 'Ready') {
          effectiveLastWakeMsg =
            completed >= requested && completed > 0
              ? `Check ${completed} completed`
              : requested > 0
                ? `Check ${requested} requested`
                : 'Ready'
        }
      }
    } catch {
      // ignore stat errors
    }
  }

  return {
    completed,
    requested,
    wakes: wakeRead.state.wakes,
    selfReviewEveryWakes: selfReviewEvery,
    wakesUntilSelfReview: wakesUntilSelfReview(wakeRead.state, selfReviewEvery),
    compactPending: wakeRead.state.compactPending,
    selfReviewWaitsForCheck: selfReviewWaitsForCheck(wakeRead.state, completed),
    lastWakes,
    intervalSeconds: settings.intervalSeconds,
    builtInClockRunning: runtime.builtInClockRunning,
    externalLockActive: runtime.externalLockActive,
    activeSupervisors: runtime.activeSupervisors,
    supervisorTerminal: settings.supervisorTerminal,
    terminalConnected: runtime.terminalConnected,
    terminalWritable: runtime.terminalWritable,
    supervisorAgentState: runtime.supervisorAgentState,
    activePromptVersion,
    ...(activePrompt.fileName ? { activePromptFile: activePrompt.fileName } : {}),
    activePromptText,
    activePromptChars: activePromptText.length,
    promptMaxChars: maxChars,
    ...(activePrompt.warning ? { unapprovedPrompt: activePrompt.warning } : {}),
    promptProposals,
    promptVersions,
    lastWakeAt: effectiveLastWakeAt,
    lastWakeMessage: effectiveLastWakeMsg,
    automationEnabled: runtime.automationEnabled,
    automationLastRunAt: runtime.automationLastRunAt,
    ...(stateErrors.length > 0 ? { stateError: stateErrors.join('; ') } : {})
  }
}

export const PROMPT_PREVIEW_CHARS = 300
function promptPreview(text: string): string {
  return text.length <= PROMPT_PREVIEW_CHARS ? text : `${text.slice(0, PROMPT_PREVIEW_CHARS - 1)}…`
}

/** How many entries of the wake log the clock status carries. */
const LAST_WAKES_SHOWN = 20

/** A counter's value, or 0 when it is missing or unreadable. */
function safeCount(filePath: string): number {
  try {
    return readCount(filePath)
  } catch {
    return 0
  }
}

/** `terminal list` pages at 200 rows by default; ask for everything so the supervisor is never missed. */
export const TERMINAL_LIST_LIMIT = 2000
const WORKTREE_LIST_LIMIT = '2000'

interface TerminalListResult {
  terminals: any[]
  truncated: boolean
  totalCount: number | null
}

export async function listAllTerminals(cli: CliRunner): Promise<TerminalListResult> {
  const res = await cli(['terminal', 'list', '--environment', 'local', '--limit', String(TERMINAL_LIST_LIMIT)])
  return {
    terminals: Array.isArray(res?.terminals) ? res.terminals : [],
    truncated: res?.truncated === true,
    totalCount: typeof res?.totalCount === 'number' ? res.totalCount : null
  }
}

function paneKeyOf(terminal: { tabId?: unknown; leafId?: unknown } | undefined): string | undefined {
  if (!terminal || terminal.tabId === undefined || terminal.leafId === undefined) return undefined
  return `${terminal.tabId}:${terminal.leafId}`
}

export async function runSupervisorPrecheck(
  settings: PluginSettings,
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner,
  terminals?: any[]
): Promise<{ ok: boolean; active: string[]; reason?: string }> {
  if (fs.existsSync(path.join(paths.plansDir, 'projects')) && !fs.existsSync(paths.backlogReportPath)) {
    return { ok: false, active: [], reason: `Backlog report missing (${paths.backlogReportPath})` }
  }
  const terminalRows = settings.supervisorTerminal && !terminals ? (await listAllTerminals(cli)).terminals : terminals ?? []
  const supervisorPane = settings.supervisorTerminal
    ? paneKeyOf(terminalRows.find((t) => t.handle === settings.supervisorTerminal))
    : undefined
  const [agentRes, runsRes] = await Promise.all([
    cli(['agent', 'list', '--environment', 'local']),
    settings.automationId
      ? cli(['automations', 'runs', '--id', settings.automationId, '--environment', 'local']).catch(() => ({ runs: [] }))
      : Promise.resolve({ runs: [] })
  ])
  const agents: any[] = Array.isArray(agentRes?.agents) ? agentRes.agents : []
  const runs: any[] = Array.isArray(runsRes?.runs) ? runsRes.runs : []
  const runPanes = new Set(runs.map((r) => r.terminalPaneKey).filter(Boolean))
  const active = agents
    .filter(
      (a) =>
        (a.state === 'working' || a.state === 'running') &&
        (runPanes.has(a.paneKey) ||
          (supervisorPane !== undefined && a.paneKey === supervisorPane) ||
          SUPERVISOR_TITLE_RE.test(String(a.title || '')))
    )
    .map((a) => String(a.title || a.paneKey || 'supervisor'))
  if (active.length > 0) {
    return { ok: false, active, reason: `Supervisor already active: ${active.join(', ')}` }
  }
  return { ok: true, active: [] }
}

export function decisionsDir(paths: SupervisorPaths): string {
  return path.join(paths.plansDir, 'decisions')
}

/** Owner-written standing defaults, one `<project>.json` per project. */
export function defaultsDir(paths: SupervisorPaths): string {
  return path.join(paths.plansDir, 'defaults')
}

export function formatPromptTemplate(
  template: string,
  cycle: number,
  completedPath: string,
  decisionsPath = '<decisions directory>',
  defaultsPath = '<defaults directory>'
): string {
  // Match Python str.format({cycle}, {completed_path}) behavior including {{ -> {
  return template
    .replaceAll('{{', '\x00LBRACE\x00')
    .replaceAll('}}', '\x00RBRACE\x00')
    .replaceAll('{cycle}', String(cycle))
    .replaceAll('{completed_path}', completedPath)
    .replaceAll('{decisions_dir}', decisionsPath)
    .replaceAll('{defaults_dir}', defaultsPath)
    .replaceAll('\x00LBRACE\x00', '{')
    .replaceAll('\x00RBRACE\x00', '}')
}

export interface WakeResult {
  /** What the wake sent: the next check, a self-review, /compact, or nothing. */
  action: 'check' | 'self-review' | 'compact' | 'skipped'
  message: string
  launchedHandle?: string
  /** The wake's number, when it was a wake (`auto`). */
  wake?: number
  /** Handle of the connected supervisor terminal this wake identified (by setting or title fallback). */
  supervisorHandle?: string
  /** True when the owner must see the message: the wake could not proceed, or it found the supervisor stuck. */
  warning?: boolean
  /** The warning alone, when `message` also says what was sent (message ids would make every one look new). */
  warningText?: string
  /** True for a warning the wake rules already space out in time: each one notifies, even with the same text. */
  warningRepeats?: boolean
}

/** Owner items (active blockers and unsent decisions) whose brief is missing or incomplete. */
export function collectBriefGaps(
  paths: SupervisorPaths,
  excludedProjectsRaw?: string,
  blockedAgents: AgentRef[] = []
): BriefGap[] {
  let statuses: ProjectBriefingStatus[]
  try {
    statuses = getBriefingStatuses(excludedProjectsRaw, paths)
  } catch {
    return []
  }
  const gaps: BriefGap[] = []
  const everyDraft: DecisionDraft[] = []
  for (const st of statuses) {
    const { drafts } = readDecisionDrafts(paths, st.project)
    everyDraft.push(...drafts)
    const byId = new Map(drafts.map((d) => [String(d.id), d]))
    const ids = new Set([...st.activeBlockers, ...st.pendingDrafts.map((d) => String(d.id))])
    for (const id of ids) {
      const problems = briefProblems(byId.get(id))
      if (problems.length > 0) gaps.push({ project: st.project, id, problems })
    }
  }
  return [...gaps, ...agentBlockerGaps(blockedAgents, everyDraft)]
}

export interface AskNote {
  note: string
  /** Key of the ask batch this check carries, when one is due. */
  digestSlot?: string
  /** The questions Mentat hands out with this check; empty when none go out or no sessions were given. */
  handoff: HandoffPlan
}

/** The sessions a hand-out can use: connected agent sessions, and the supervisor, which never asks. */
export interface AskSessions {
  live: ReadonlySet<string>
  supervisorHandle?: string
}

/**
 * The per-check ask note: batch timing, earlier answers that name the same
 * PR or ticket as an item about to be asked, and each project's standing
 * defaults. Unreadable briefs or ledger give an empty lookup, never a failed wake.
 */
export function collectAskNote(
  paths: SupervisorPaths,
  settings: PluginSettings,
  nowMs: number,
  supervisorWorktree?: string,
  sessions?: AskSessions
): AskNote {
  const digestEnabled = settings.askDigestEnabled !== false
  const window = digestWindow(settings.askDigestStart, settings.askDigestEnd, settings.askDigestIntervalMinutes)
  const status = digestStatus(nowMs, window, readDigestSlot(paths.askDigestPath), settings.intervalSeconds)
  let statuses: ProjectBriefingStatus[] = []
  try {
    statuses = getBriefingStatuses(settings.excludedProjects, paths)
  } catch {
    // A broken briefing folder is reported by the brief-gap note; the lookup just has nothing to match.
    statuses = []
  }
  const ledger = readLedgerDetailed(paths).events
  const pending = statuses.flatMap((st) => st.pendingDrafts.map((draft) => ({ project: st.project, draft })))
  const defaults = statuses.map((st) => ({ project: st.project, ...readStandingDefaults(defaultsDir(paths), st.project) }))
  // Mentat hands the questions out itself when a batch is due, or at every check with the digest off.
  const handsOut = Boolean(sessions) && (!digestEnabled || status.due)
  const priorAnswers = findPriorAnswers(pending, ledger)
  let handoff = emptyHandoffPlan()
  if (handsOut && sessions) {
    const paused = readPausedState(paths)
    const prior = new Map(priorAnswers.map((p) => [`${p.project}/${p.id}`, oneLine(`${p.answeredProject}/${p.answeredId}`)]))
    handoff = planAskHandoff({
      statuses,
      briefPath: (project) => path.join(decisionsDir(paths), `${project}.json`),
      liveSessions: sessions.live,
      supervisorHandle: sessions.supervisorHandle,
      pausedProjects: new Set(paused.projects),
      pausedAgents: new Set(paused.agents),
      // The owner's "hold" is a "reported" event whose detail recordAnswer starts with "Held: "; a delivered audit is "reported" too.
      onHold: (project, id) =>
        ledger.some(
          (e) => e.kind === 'reported' && e.project === project && /^Held: /.test(String(e.detail ?? '')) && (e.ids || []).map(String).includes(id)
        ),
      priorAnswer: (project, id) => prior.get(`${project}/${id}`),
      // Batches already pace the hand-outs; without them the one-hour cooldown per project does.
      respectCooldown: !digestEnabled
    })
  }
  const askNote = formatAskNote({ supervisorWorktree, digestEnabled, window, status, priorAnswers, defaults, handoffByMentat: handsOut })
  const handed = handoffNote(handoff, Boolean(supervisorWorktree))
  return {
    note: handed ? `${askNote}\n\n${handed}` : askNote,
    digestSlot: digestEnabled && status.due ? status.slotKey : undefined,
    handoff
  }
}

export interface BriefingAskSections {
  priorAnswers: PriorAnswer[]
  standingDefaults: StandingDefaultsRead & { path: string }
}

/** The ask-policy sections of a project's `.mentat` briefing: earlier answers and standing defaults. */
export function briefingAskSections(paths: SupervisorPaths, project: string, pendingDrafts: DecisionDraft[]): BriefingAskSections {
  const ledger = readLedgerDetailed(paths).events
  return {
    priorAnswers: findPriorAnswers(pendingDrafts.map((draft) => ({ project, draft })), ledger),
    standingDefaults: { path: standingDefaultsPath(defaultsDir(paths), project), ...readStandingDefaults(defaultsDir(paths), project) }
  }
}

const SUPERVISOR_TITLE_RE = /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i

/** Local agents, other than the supervisor, whose state or own latest message says they are blocked. */
export function blockedAgentRefs(agents: any[], terminals: any[], supervisorHandle = ''): AgentRef[] {
  const handleByPane = new Map(terminals.map((t) => [`${t.tabId}:${t.leafId}`, String(t.handle || '')]))
  return agents
    .filter((a) => !SUPERVISOR_TITLE_RE.test(String(a.title || '')))
    .filter((a) => {
      const state = normalizeAgentState(a.state, a.lastAssistantMessage)
      return state === 'blocked' || ((state === 'done' || state === 'idle') && isExplicitAgentBlocker(a.lastAssistantMessage))
    })
    .map((a) => ({
      handle: handleByPane.get(String(a.paneKey)) || String(a.terminalHandle || ''),
      host: 'local',
      label: String(a.title || a.paneKey || 'agent'),
      state: 'blocked' as const,
      message: String(a.lastAssistantMessage || '')
    }))
    .filter((a) => a.handle && a.handle !== supervisorHandle)
}

/** How many of the newest question sessions are remembered whether or not Orca still lists them. */
const MAX_ASK_SESSIONS = 50
/** A launch that timed out may still have started a session, which would ask twice: wait longer than for other calls. */
const ASK_LAUNCH_TIMEOUT_MS = 60_000

/** Handles of the question sessions Mentat started. Unreadable is none. */
export function readAskSessions(paths: SupervisorPaths): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.askSessionsPath, 'utf8'))
    return Array.isArray(raw) ? raw.filter((h): h is string => typeof h === 'string' && h.length > 0) : []
  } catch {
    // No question session started yet.
    return []
  }
}

/**
 * Remember a question session. An older one is forgotten only when its terminal is gone: the session
 * driver tells a question session by this list. `listed`: every terminal Orca has, null when that is
 * not known, and then none is forgotten.
 */
export function noteAskSession(paths: SupervisorPaths, handle: string, listed: ReadonlySet<string> | null): void {
  const all = [...readAskSessions(paths).filter((h) => h !== handle), handle]
  const next = all.filter((h, i) => i >= all.length - MAX_ASK_SESSIONS || listed === null || listed.has(h))
  const tmp = `${paths.askSessionsPath}.${process.pid}.tmp`
  fs.mkdirSync(path.dirname(paths.askSessionsPath), { recursive: true })
  fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, 'utf8')
  fs.renameSync(tmp, paths.askSessionsPath)
}

/** Record handed-out questions as sent, skipping any the ledger settled meanwhile. Takes the ledger lock; no CLI call inside. */
async function recordHandedOut(paths: SupervisorPaths, questions: HandoffQuestion[], where: string): Promise<void> {
  await withFlock(paths.ledgerLockPath, () => {
    const ledger = readLedger(paths)
    for (const project of new Set(questions.map((q) => q.project))) {
      const es = ledger.filter((e) => e.project === project)
      const settled = new Set([...seenIds(es, 'sent'), ...seenIds(es, 'answer')])
      const ids = questions.filter((q) => q.project === project && !settled.has(q.id)).map((q) => q.id)
      if (ids.length > 0) appendLedger(paths, 'sent', project, ids, `Handed to ${where} by Mentat to ask the owner`)
    }
  })
}

interface HandoffRun {
  cli: CliRunner
  paths: SupervisorPaths
  supervisorHandle?: string
  supervisorWorktree?: string
  /** Every terminal Orca has; null when the list was cut. */
  listedTerminals: ReadonlySet<string> | null
  logError?: (source: string, message: string) => void
}

/**
 * Hand the planned questions out: one mail per task session, one new session in the supervisor's
 * worktree for the rest. A question is recorded as sent only after its hand-out succeeded, so a
 * failed one goes out again with the next batch. Never throws; returns a short summary for the wake message.
 */
async function runAskHandoff(plan: HandoffPlan, run: HandoffRun): Promise<string> {
  if (handoffCount(plan) === 0) return ''
  const { cli, paths, supervisorHandle, supervisorWorktree } = run
  let handed = 0
  let failed = 0
  const attempt = async (questions: HandoffQuestion[], where: string, send: () => Promise<void>): Promise<void> => {
    try {
      await send()
    } catch (err: unknown) {
      failed += questions.length
      run.logError?.('ask-handoff', `Could not hand ${questions.map((q) => `${q.project}/${q.id}`).join(', ')} to ${where}: ${errorMessage(err)}`)
      return
    }
    handed += questions.length
    try {
      await recordHandedOut(paths, questions, where)
    } catch (err: unknown) {
      run.logError?.('ask-handoff', `Handed ${questions.length} question(s) to ${where} but could not record them as sent: ${errorMessage(err)}`)
    }
  }
  for (const { handle, questions } of plan.bySession) {
    await attempt(questions, `session ${handle}`, async () => {
      if (!supervisorHandle) throw new Error('the supervisor session has no handle yet')
      const mail = taskSessionMail(questions)
      await cli(
        ['orchestration', 'send', '--environment', 'local', '--from', supervisorHandle, '--to', handle, '--type', 'question', '--subject', mail.subject, '--body-file', '-'],
        { stdin: mail.body }
      )
    })
  }
  if (plan.crossTask.length > 0) {
    await attempt(plan.crossTask, 'a new question session in the supervisor worktree', async () => {
      if (!supervisorWorktree) throw new Error('the supervisor worktree is not known')
      const args = await launchArgs(cli, readSelection(paths))
      const launched = await cli(
        [
          'agent',
          'launch',
          '--environment',
          'local',
          '--worktree',
          `path:${supervisorWorktree}`,
          '--surface',
          'terminal',
          ...args,
          '--prompt',
          crossTaskPrompt(plan.crossTask, supervisorHandle)
        ],
        { timeoutMs: ASK_LAUNCH_TIMEOUT_MS }
      )
      const handle = String(launched?.outcome?.handle || launched?.terminalHandle || '')
      if (handle) noteAskSession(paths, handle, run.listedTerminals)
    })
  }
  return `; handed out ${handed} owner question(s)${failed ? `, ${failed} failed and wait for the next batch` : ''}`
}

/** Record that an ask batch went out with a dispatched check. A failed write only means it is due again. */
function markDigestSent(paths: SupervisorPaths, slotKey: string | undefined): void {
  if (!slotKey) return
  try {
    writeDigestSlot(paths.askDigestPath, slotKey)
  } catch {
    // Not fatal: the next check carries the digest again, which errs towards asking, not towards silence.
  }
}

/** The supervisor home's main worktree in Orca, or why it is not there (never throws). */
async function findSupervisorHomeForLaunch(cli: CliRunner, paths: SupervisorPaths): Promise<{ worktree?: any; why: string }> {
  try {
    const res = await cli(['worktree', 'list', '--environment', 'local', '--limit', WORKTREE_LIST_LIMIT])
    const found = findSupervisorHomeWorktree(Array.isArray(res?.worktrees) ? res.worktrees : [], paths.supervisorHome)
    if (found) return { worktree: found, why: '' }
    return {
      why: `The supervisor home ${paths.supervisorHome} is not a worktree known to Orca${res?.truncated ? ' (the worktree list was truncated)' : ''}`
    }
  } catch (err: unknown) {
    return { why: `Could not look for the supervisor home among Orca's worktrees: ${errorMessage(err)}` }
  }
}

interface ProjectTarget {
  project: any
  name: string
  /** The project's "mentat" worktree, when it exists. */
  worktree?: any
}

async function listProjectWorktrees(cli: CliRunner): Promise<{ worktrees: any[] } | { skip: string }> {
  const res = await cli(['worktree', 'list', '--environment', 'local', '--limit', WORKTREE_LIST_LIMIT])
  if (res?.truncated) return { skip: 'Worktree list was truncated; not choosing a supervisor session from part of it.' }
  return { worktrees: Array.isArray(res?.worktrees) ? res.worktrees : [] }
}

/** The selected project and its "mentat" worktree, or why this wake cannot use it. */
async function resolveProjectTarget(cli: CliRunner, key: string): Promise<ProjectTarget | { skip: string }> {
  try {
    const [projRes, listed] = await Promise.all([cli(['project', 'list', '--environment', 'local']), listProjectWorktrees(cli)])
    if ('skip' in listed) return listed
    const project = findTargetProject<any>(Array.isArray(projRes?.projects) ? projRes.projects : [], key)
    if (!project) return { skip: `Selected supervisor project "${key}" is not a local git project in Orca; pick another in Mentat.` }
    const name = String(project.displayName || project.name || project.id)
    return { project, name, worktree: findMentatWorktree<any>(project, listed.worktrees) }
  } catch (err: unknown) {
    return { skip: `Could not look up the selected supervisor project "${key}": ${errorMessage(err)}` }
  }
}

/** Projects whose created "mentat" worktree Orca did not list afterwards: not created a second time. */
const unlistedMentatCreates = new Set<string>()

/** Creates the project's "mentat" worktree and returns its row from a fresh worktree list. */
async function createMentatWorktree(cli: CliRunner, project: any): Promise<{ worktree: any } | { skip: string }> {
  const name = String(project.displayName || project.name || project.id)
  if (unlistedMentatCreates.has(String(project.id))) {
    return {
      skip: `A ${MENTAT_WORKTREE_NAME} worktree was created for ${name} earlier, but Orca lists none by that name; not creating another. Name one of its worktrees ${MENTAT_WORKTREE_NAME}, or pick a session in Mentat.`
    }
  }
  try {
    await cli([
      'worktree',
      'create',
      '--environment',
      'local',
      '--name',
      MENTAT_WORKTREE_NAME,
      '--project',
      String(project.id),
      '--host',
      'local',
      '--no-parent'
    ])
    const listed = await listProjectWorktrees(cli)
    if ('skip' in listed) return listed
    const worktree = findMentatWorktree<any>(project, listed.worktrees)
    if (worktree) return { worktree }
    unlistedMentatCreates.add(String(project.id))
    return { skip: `Created a ${MENTAT_WORKTREE_NAME} worktree for ${name}, but Orca does not list it; not launching the supervisor.` }
  } catch (err: unknown) {
    return { skip: `Could not create the ${MENTAT_WORKTREE_NAME} worktree for ${name}: ${errorMessage(err)}` }
  }
}

export interface WakeOptions {
  paths?: SupervisorPaths
  cli?: CliRunner
  nowMs?: number
  skipLockCheck?: boolean
  /** Receives errors the owner must see that do not stop the wake (an unapproved current.txt). */
  logError?: (source: string, message: string) => void
  /**
   * Called once when the supervisor's self-review is over, with the completed check count it covered:
   * at the `/compact` that follows it, or when a relaunched supervisor makes that `/compact` unnecessary.
   * A failure is logged and never fails the wake.
   */
  onSelfReviewFinished?: (check: number) => void | Promise<void>
  /** The session driver's list for the supervisor, added at the end of every check; '' adds nothing. */
  driverNote?: () => string
}

/** What a wake reports while it runs, so its state and its log line can be written at the end. */
interface WakeRecorder {
  /** The supervisor as the wake found it. */
  presence(presence: SupervisorPresence): void
  /** A decision that was carried out. */
  decision(decision: WakeDecision, completed: number): void
}

interface WakeStateRecorder extends WakeRecorder {
  /** Counts a check that is about to be sent again and saves that; false when it could not be saved. */
  countResend(decision: WakeDecision, completed: number): boolean
}

/** A counter for the wake log: null when it cannot be read, never a made-up 0. */
function countOrNull(filePath: string): number | null {
  try {
    return readCount(filePath)
  } catch {
    return null
  }
}

/** Add one wake to the wake log. A failure is reported and never fails the wake. */
function logWake(
  paths: SupervisorPaths,
  entry: Omit<WakeLogEntry, 'completed' | 'requested'>,
  logError: WakeOptions['logError']
): void {
  try {
    appendWakeLog(paths.wakeLogPath, { ...entry, code: currentLiveCommit().text, completed: countOrNull(paths.completedPath), requested: countOrNull(paths.requestedPath) })
  } catch (err: unknown) {
    logError?.('wake', `Could not write ${WAKE_LOG_FILE}: ${errorMessage(err)}`)
  }
}

/** Log a wake that was skipped before `executeWake` ran: another clock holds the lock, or a wake is still running. */
export function logSkippedWake(paths: SupervisorPaths, mode: WakeMode, message: string, logError?: WakeOptions['logError']): void {
  logWake(paths, { at: new Date().toISOString(), mode, action: 'skipped', message, supervisor: 'unknown' }, logError)
}

/**
 * One Mentat wake (`auto`), or an action the owner forced from the panel.
 * `decideWake` (src/wake.ts) decides what to send; this gathers its facts,
 * sends it and saves the wake state. A wake is counted even when it sends
 * nothing, and the state only records an action once it was sent. The one
 * exception is a re-send, counted and saved before it goes out, so that
 * nothing that fails later can lift the limit on re-sends. Every
 * call, a failed one too, leaves one line in the wake log.
 */
export async function executeWake(
  settings: PluginSettings,
  mode: WakeMode = 'auto',
  opts: WakeOptions = {}
): Promise<WakeResult> {
  const paths = opts.paths ?? defaultPaths()
  const at = new Date(opts.nowMs ?? Date.now()).toISOString()
  let supervisor: WakeLogEntry['supervisor'] = 'unknown'
  let sent: Pick<WakeLogEntry, 'cycle' | 'resend'> = {}
  const observer: WakeRecorder = {
    presence: (presence) => {
      supervisor = presence
    },
    decision: (decision) => {
      if (decision.action === 'check') sent = { cycle: decision.cycle, ...(decision.resend ? { resend: true } : {}) }
    }
  }
  try {
    const res = await runWake(settings, mode, { ...opts, paths }, observer)
    logWake(paths, { at, mode, action: res.action, message: res.message, ...(res.warning ? { warning: true } : {}), ...sent, supervisor }, opts.logError)
    return res
  } catch (err: unknown) {
    logWake(paths, { at, mode, action: 'error', message: errorMessage(err), ...sent, supervisor }, opts.logError)
    throw err
  }
}

/** The wake itself: counts it, carries it out and saves the wake state. */
async function runWake(
  settings: PluginSettings,
  mode: WakeMode,
  opts: WakeOptions & { paths: SupervisorPaths },
  observer: WakeRecorder
): Promise<WakeResult> {
  const paths = opts.paths
  if (!opts.skipLockCheck && (await probeClockLock(paths))) {
    return { action: 'skipped', message: 'External clock holds clock.lock; skipping.' }
  }
  const read = readWakeState(paths.wakeStatePath, safeCount(paths.reviewedPath))
  if (read.error) opts.logError?.('wake', read.error)
  const counted = mode === 'auto' ? countWake(read.state) : read.state
  let next = counted
  const nowMs = opts.nowMs ?? Date.now()
  let recorded = false
  let saved = read.state
  const save = (): boolean => {
    if (next === saved) return true
    try {
      writeWakeState(paths.wakeStatePath, next)
      saved = next
      return true
    } catch (err: unknown) {
      opts.logError?.('wake', `Could not save ${WAKE_STATE_FILE}: ${errorMessage(err)}`)
      return false
    }
  }
  const recorder: WakeStateRecorder = {
    presence: observer.presence,
    countResend: (decision, completed) => {
      // Not sent yet, so a /compact that a relaunch would settle is still owed.
      next = { ...afterWake(counted, decision, completed, opts.nowMs ?? Date.now()), compactPending: counted.compactPending }
      if (save()) return true
      next = counted
      return false
    },
    // Recorded once the send succeeded, so the /compact grace starts when the self-review went out.
    decision: (decision, completed) => {
      observer.decision(decision, completed)
      // A forced action that sent nothing leaves the wake state alone.
      if (mode !== 'auto' && decision.action === 'skipped') return
      recorded = true
      next = afterWake(counted, decision, completed, opts.nowMs ?? Date.now())
      // Saved at once: the hand-out of questions that follows a check can take long or be cut off.
      if (decision.action !== 'skipped') save()
    }
  }
  try {
    const res = await performWake(settings, mode, counted, recorder, { ...opts, nowMs })
    // A wake that stopped for another reason than a busy supervisor ends the run of busy skips.
    if (mode === 'auto' && !recorded) next = endBusyRun(counted)
    // The wake state says a review was owed a /compact and this wake settled that: the review is over.
    if (opts.onSelfReviewFinished && read.state.compactPending && !next.compactPending) {
      try {
        await opts.onSelfReviewFinished(read.state.lastReviewCheck)
      } catch (err: unknown) {
        opts.logError?.('supervisor-home', `Self-review commit failed: ${errorMessage(err)}`)
      }
    }
    return mode === 'auto' ? { ...res, wake: counted.wakes } : res
  } finally {
    save()
  }
}

/** Handles of connected, writable local terminals with an agent running: the sessions that can be mailed a question. */
function liveAgentSessions(terminals: any[], agents: any[]): Set<string> {
  const panes = new Set(agents.map((a) => String(a.paneKey || '')).filter(Boolean))
  return new Set(
    terminals
      .filter((t) => t.connected && t.writable && t.handle && panes.has(`${t.tabId}:${t.leafId}`))
      .map((t) => String(t.handle))
  )
}

/** The driver's list; a check goes out without it when it cannot be made. */
function readDriverNote(opts: WakeOptions): string {
  try {
    return opts.driverNote?.() ?? ''
  } catch (err: unknown) {
    opts.logError?.('driver', `The driver's note is missing from the check: ${errorMessage(err)}`)
    return ''
  }
}

/** The pane (`tabId:leafId`) of a terminal just launched, or '' when the list does not show it yet. */
async function launchedPane(cli: CliRunner, handle: string): Promise<string> {
  if (!handle) return ''
  try {
    const row = (await listAllTerminals(cli)).terminals.find((t) => t.handle === handle)
    return row?.tabId && row?.leafId ? `${row.tabId}:${row.leafId}` : ''
  } catch {
    return ''
  }
}

async function performWake(
  settings: PluginSettings,
  mode: WakeMode,
  wake: WakeState,
  recorder: WakeStateRecorder,
  opts: WakeOptions & { paths: SupervisorPaths }
): Promise<WakeResult> {
  const paths = opts.paths
  const cli = opts.cli ?? defaultCliRunner
  const nowMs = opts.nowMs ?? Date.now()
  const decide = (presence: SupervisorPresence, supervisorState?: string): { decision: WakeDecision; completed: number } => {
    recorder.presence(presence)
    const completed = readCount(paths.completedPath)
    const requested = readCount(paths.requestedPath)
    const selfReviewEveryWakes = settings.selfReviewEveryWakes ?? Number.NaN
    const facts = { mode, supervisor: presence, supervisorState, completed, requested, state: wake, selfReviewEveryWakes, ...wakeLimits(settings), nowMs }
    return { decision: decideWake(facts), completed }
  }
  /** Records a skip the rules decided and turns it into the wake's result; `reason` names the sessions that caused it. */
  const skip = (decision: Extract<WakeDecision, { action: 'skipped' }>, completed: number, reason?: string): WakeResult => {
    recorder.decision(decision, completed)
    if (!decision.warning) return { action: 'skipped', message: reason ?? decision.message }
    const message = reason ? `${decision.message} ${reason}.` : decision.message
    return { action: 'skipped', message, warning: true, ...(decision.reason === 'busy' ? { warningRepeats: true } : {}) }
  }
  /** The result of a check that was sent, led by the warning when it was sent again. */
  const checkResult = (decision: Extract<WakeDecision, { action: 'check' }>, message: string): WakeResult =>
    decision.warning
      ? { action: 'check', message: `${decision.warning} ${message}`, warning: true, warningText: decision.warning }
      : { action: 'check', message }

  /** Called right before a check goes out: a re-send that cannot be counted is refused, or it would have no limit. */
  const refuseUncounted = (decision: Extract<WakeDecision, { action: 'check' }>, completed: number): WakeResult | undefined => {
    if (!decision.resend || recorder.countResend(decision, completed)) return undefined
    return {
      action: 'skipped',
      warning: true,
      message: `Check ${decision.cycle} is still open, but it was not sent again: the wake state cannot be written (${paths.wakeStatePath}).`
    }
  }

  const termList = await listAllTerminals(cli)
  const terminals = termList.terminals
  const listedTerminals = termList.truncated ? null : new Set(terminals.map((t) => String(t.handle)))
  const precheck = await runSupervisorPrecheck(settings, paths, cli, terminals)
  if (!precheck.ok) {
    if (precheck.active.length > 0) {
      // A working supervisor stops the wake here, so its busy time is counted here too.
      const { decision, completed } = decide('busy', 'working')
      if (decision.action === 'skipped') return skip(decision, completed, precheck.reason)
    }
    return { action: 'skipped', message: precheck.reason || 'Precheck blocked dispatch.' }
  }

  let blockedAgents: AgentRef[] = []
  let digestCarried: string | undefined
  let handoffPlan: HandoffPlan = emptyHandoffPlan()
  /** `supervisorWorktree`: the folder the supervisor session runs in, where the session for cross-task questions is started. */
  const buildCheckBody = (check: Extract<WakeDecision, { action: 'check' }>, supervisorWorktree?: string, sessions?: AskSessions): string => {
    const cycle = check.cycle
    // Only the prompt the owner approved: an out-of-band change to current.txt is reported, not used.
    const activePrompt = resolveActivePrompt(paths)
    if (activePrompt.warning) opts.logError?.('prompt-approval', activePrompt.warning.message)
    const template = activePrompt.text
    let body =
      formatPromptTemplate(template, cycle, paths.completedPath, decisionsDir(paths), defaultsDir(paths)) +
      '\n\n' +
      launchNote()
    if (!template.includes(BRIEF_RULES_MARKER)) {
      // Custom prompt versions written before the brief rules still get them.
      body = `${body}\n\n${briefInstructions(decisionsDir(paths))}`
    }
    if (!template.includes(CHECK_COMPLETE_MARKER)) {
      // A prompt written before the check_complete tool still says to write the file, which the profile denies.
      body = `${body}\n\n${completionInstructions(cycle, paths.completedPath)}`
    }
    if (!template.includes(ASK_POLICY_MARKER) && settings.askPolicyForCustomPrompts !== false) {
      body = `${body}\n\n${askPolicyInstructions(defaultsDir(paths))}`
    }
    const ask = collectAskNote(paths, settings, nowMs, supervisorWorktree, sessions)
    digestCarried = ask.digestSlot
    handoffPlan = ask.handoff
    body = `${body}\n\n${ask.note}`
    const gapNote = formatBriefGapNote(collectBriefGaps(paths, settings.excludedProjects, blockedAgents))
    if (gapNote) body = `${body}\n\n${gapNote}`
    const pausedState = readPausedState(paths)
    if (pausedState.error) {
      throw new Error(pausedState.error)
    }
    const excludedList = Array.from(mergeExcludedProjects(settings.excludedProjects))
    if (pausedState.projects.length > 0 || pausedState.agents.length > 0 || excludedList.length > 0) {
      const notes: string[] = []
      if (excludedList.length > 0) {
        notes.push(`Excluded projects (out of scope, do not supervise): ${excludedList.join(', ')}.`)
      }
      if (pausedState.projects.length > 0) {
        notes.push(`Paused projects (do not dispatch or disturb): ${pausedState.projects.join(', ')}.`)
      }
      if (pausedState.agents.length > 0) {
        notes.push(`Paused agents (skip supervision): ${pausedState.agents.map(terminalPauseName).join(', ')}.`)
      }
      body = `${body}\n\n${notes.join(' ')}`
    }
    const driver = readDriverNote(opts)
    if (driver) body = `${body}\n\n${driver}`
    return check.resend ? `${resendNote(wake, cycle, nowMs)}\n\n${body}` : body
  }

  const agentRes = await cli(['agent', 'list', '--environment', 'local'])
  const agents: any[] = agentRes?.agents || []
  // The session the owner picked: a named one, the one in a project's "mentat" worktree, or (default) the stored one.
  const target = parseSupervisorTarget(settings.supervisorTarget)
  let projectTarget: ProjectTarget | undefined
  // A picked session is followed across a restart that gave it another handle (see supervisor-handle.ts).
  const followed = target.kind === 'session' ? followSession(target.handle, identityFileStore(supervisorIdentityFile(paths.stateDir)), agents, terminals, new Set(readAskSessions(paths)), Boolean(agentRes) && !(agentRes?.truncated || termList.truncated)) : undefined
  let supervisor = target.kind === 'session' ? followed?.handle ?? '' : settings.supervisorTerminal
  let term = supervisor ? terminals.find((t) => t.handle === supervisor) : undefined
  if (target.kind === 'project') {
    const resolved = await resolveProjectTarget(cli, target.project)
    if ('skip' in resolved) return { action: 'skipped', warning: true, message: resolved.skip }
    projectTarget = resolved
    // A question session Mentat started shares this worktree; it is never taken for the supervisor.
    const askSessions = new Set(readAskSessions(paths))
    const candidates = terminals.filter((t) => !askSessions.has(String(t.handle)))
    term = resolved.worktree ? pickWorktreeSession(resolved.worktree, candidates, agents, settings.supervisorTerminal) : undefined
    supervisor = String(term?.handle || '')
    if (!term && agentRes?.truncated) {
      return { action: 'skipped', warning: true, message: 'Agent list was truncated; not choosing or launching a supervisor session from part of it.' }
    }
  }
  // A question session waiting on the owner is not a blocked agent that needs a brief.
  const questionSessions = new Set(readAskSessions(paths))
  blockedAgents = blockedAgentRefs(agents, terminals, supervisor).filter((a) => !questionSessions.has(a.handle))
  if (!term && target.kind === 'home') {
    const fallbackAgent = agents.find((a) =>
      /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i.test(String(a.title || ''))
    )
    if (fallbackAgent?.paneKey) {
      term = terminals.find((t) => `${t.tabId}:${t.leafId}` === fallbackAgent.paneKey)
    }
  }
  if (!term && termList.truncated) {
    return {
      action: 'skipped',
      warning: true,
      message:
        `Terminal list was truncated (${terminals.length} of ${termList.totalCount ?? 'unknown'} rows) and the supervisor ` +
        'terminal was not in it; not launching another supervisor.'
    }
  }
  if (!term || !term.connected || !term.writable) {
    const { decision, completed } = decide('offline')
    if (decision.action === 'skipped') return skip(decision, completed)
    // An offline supervisor gets nothing but a check.
    if (decision.action !== 'check') throw new Error(`Cannot send ${decision.action}: no supervisor is connected`)
    if (termList.truncated) {
      return { action: 'skipped', warning: true, message: 'Terminal list was truncated; skipping auto-launch.' }
    }
    if (target.kind === 'session') {
      // A named session is never replaced by another one: the owner picks again.
      return {
        action: 'skipped',
        warning: true,
        message: `The selected supervisor session ${target.handle} is not connected${followed?.why ? ` (${followed.why})` : ''}; pick another session or a project in Mentat.`
      }
    }
    let targetWorktree = `path:${paths.home}`
    let targetLabel = '~'
    if (projectTarget) {
      const ensured = projectTarget.worktree
        ? { worktree: projectTarget.worktree }
        : await createMentatWorktree(cli, projectTarget.project)
      if ('skip' in ensured) return { action: 'skipped', warning: true, message: ensured.skip }
      targetWorktree = `path:${ensured.worktree.path}`
      targetLabel = `the ${MENTAT_WORKTREE_NAME} worktree of ${projectTarget.name}`
    } else {
      // No project selected: the supervisor home repository's main worktree, found by real path.
      const home = await findSupervisorHomeForLaunch(cli, paths)
      if (home.worktree) {
        targetWorktree = `path:${home.worktree.path}`
        targetLabel = 'the supervisor home'
      } else {
        opts.logError?.('supervisor-home', `${home.why}; launching the supervisor in the home folder instead`)
      }
    }

    const cycle = decision.cycle
    const launchWorktree = targetWorktree.slice('path:'.length)
    const body = buildCheckBody(decision, launchWorktree, { live: liveAgentSessions(terminals, agents) })
    const args = await launchArgs(cli, readSelection(paths))
    const refused = refuseUncounted(decision, completed)
    if (refused) return refused
    const launched = await cli([
      'agent',
      'launch',
      '--environment',
      'local',
      '--worktree',
      targetWorktree,
      '--surface',
      'terminal',
      ...args,
      '--prompt',
      body
    ])
    const launchedHandle = String(launched?.outcome?.handle || launched?.terminalHandle || '')
    recorder.decision(decision, completed)
    // The launch names its terminal only once it has started; before the counter, as on the other path.
    if (!launchedHandle) opts.logError?.('supervisor', `orca agent launch named no terminal for check ${cycle}, so the supervisor cannot record it; it will be sent again`)
    writeCheckRecipient(paths.stateDir, cycle, { handle: launchedHandle, pane: '' })
    writeCount(paths.requestedPath, cycle)
    // The pane comes after the counter, so that lookup never delays the record; it is added while the check is still this one.
    const launchPane = await launchedPane(cli, launchedHandle)
    if (launchPane && readCount(paths.requestedPath) === cycle) writeCheckRecipient(paths.stateDir, cycle, { handle: launchedHandle, pane: launchPane })
    markDigestSent(paths, digestCarried)
    const handedOut = await runAskHandoff(handoffPlan, {
      cli,
      paths,
      supervisorHandle: launchedHandle || undefined,
      supervisorWorktree: launchWorktree,
      listedTerminals,
      logError: opts.logError
    })
    return {
      ...checkResult(decision, `Launched supervisor (${args[1] || 'default'}) in ${targetLabel} and dispatched check ${cycle}${handedOut}`),
      launchedHandle: launchedHandle || undefined
    }
  }
  const activeHandle = String(term.handle)
  const found = (result: WakeResult): WakeResult => ({ ...result, supervisorHandle: activeHandle })
  const pane = `${term.tabId}:${term.leafId}`
  const agent = agents.find((a) => a.paneKey === pane)
  if (!agent && target.kind === 'session') {
    // Nothing would ever be sent to it, so say so instead of reporting it busy at every wake.
    return found({
      action: 'skipped',
      warning: true,
      message: `The selected supervisor session ${target.handle} has no agent running in it; pick another session or a project in Mentat.`
    })
  }
  const idle = Boolean(agent) && (agent.state === 'done' || agent.state === 'idle')
  const { decision, completed } = decide(idle ? 'idle' : 'busy', agent?.state || 'unknown')
  if (decision.action === 'skipped') return found(skip(decision, completed))

  if (decision.action === 'self-review') {
    const fromCheck = Math.min(wake.lastReviewCheck + 1, completed)
    const checksRange =
      completed > wake.lastReviewCheck ? `checks ${fromCheck} to ${completed}` : `the supervisor's recent work (no check has completed since the last self-review)`
    const hasCustomPrompt =
      fs.existsSync(paths.promptFile) ||
      (fs.existsSync(paths.promptDir) &&
        fs.readdirSync(paths.promptDir).some(isPromptVersionFile))
    const useVersionedReview = hasCustomPrompt && fs.existsSync(paths.reviewLogPath)
    let body: string
    if (useVersionedReview) {
      const activePrompt = resolveActivePrompt(paths)
      const activeChars = activePrompt.text.length
      // The approved file's real name, with its extension, so the supervisor can read it.
      const approvedFile = readApprovedRecord(paths).record?.fileName || ''
      const activeName =
        activePrompt.version === BUILTIN_PROMPT_LABEL
          ? 'the built-in default'
          : promptVersionLabel(approvedFile) === activePrompt.version
            ? approvedFile
            : activePrompt.version
      const maxChars = promptMaxChars(settings.promptMaxChars)
      const proposalPath = prepareProposalTarget(paths, completed)
      const sizeRule =
        activeChars > maxChars
          ? `The active prompt is over the size budget of ${maxChars} characters, so a proposal is refused unless it is smaller than the active prompt: remove or replace text rather than append. `
          : `A proposal over the size budget of ${maxChars} characters is refused: remove or replace text rather than append. `
      const backlogNote = fs.existsSync(paths.backlogReportPath) ? `, ${paths.backlogReportPath},` : ''
      body =
        `Scheduled supervisor self-review after completed check ${completed}. ` +
        `Review ${checksRange}, everything since the last self-review, using ${paths.ledgerPath}${backlogNote} and current agent states. Identify: ` +
        `(1) improper handling or missed parallel work (idle agents when independent unblocked tasks existed, duplicate work, or skipped verification), ` +
        `(2) avoidable delays due to blockers, and ` +
        `(3) LLM/token efficiency improvements (redundant tool calls, context bloat, or model-tiering opportunities), and ` +
        `(4) questions put to the owner that the ask policy should have avoided: re-asks of an answered item, choices an existing rule or standing default already settled, and routine choices with only one sensible option. ` +
        `For a kind of choice the owner keeps answering the same way, propose a standing default in a brief for the owner to add; never write one yourself, and never propose one that grants reserved authority. ` +
        `Append a concise dated summary to ${paths.reviewLogPath}. ` +
        `If a clear prompt improvement is warranted, write the complete proposed prompt to ${proposalPath} ` +
        `(the active prompt is ${activeName}, ${activeChars} characters; preserve the {cycle} and {completed_path} placeholders) ` +
        `and note in ${paths.reviewLogPath} what you changed and why. ` +
        `This is a proposal only: the owner approves or rejects it in Mentat, and Mentat does not use a prompt the owner has not approved. ` +
        `Do not write any supervisor-prompt-v<N>.md or supervisor-prompt-v<N>.txt file in ${paths.promptDir} and do not create, edit or repoint ${paths.promptFile}. ` +
        sizeRule +
        `Do not modify ${paths.completedPath} during this self-review.`
    } else {
      body = DEFAULT_SELF_REVIEW_INSTRUCTIONS.replaceAll('{completed}', String(completed))
        .replaceAll('{checks}', checksRange)
        .replaceAll('{completed_path}', paths.completedPath)
    }

    const res = await cli(
      [
        'orchestration',
        'send',
        '--environment',
        'local',
        '--from',
        activeHandle,
        '--to',
        activeHandle,
        '--type',
        'dispatch',
        '--subject',
        `Supervisor self-review (after check ${completed})`,
        '--body-file',
        '-'
      ],
      { stdin: body }
    )
    recorder.decision(decision, completed)
    const every = selfReviewInterval(settings.selfReviewEveryWakes ?? Number.NaN)
    const why = mode === 'auto' ? `wake ${wake.wakes}, every ${every} wakes` : 'requested from the panel'
    return found({ action: 'self-review', message: `Requested self-review (${why}; ${res?.messageId || 'sent'})` })
  }

  if (decision.action === 'compact') {
    await cli(['terminal', 'send', '--environment', 'local', '--terminal', activeHandle, '--text', '/compact', '--enter'])
    recorder.decision(decision, completed)
    return found({ action: 'compact', message: `Sent /compact after the self-review (completed check ${completed})` })
  }

  const cycle = decision.cycle
  const supervisorWorktree = typeof term.worktreePath === 'string' && term.worktreePath ? term.worktreePath : undefined
  const body = buildCheckBody(decision, supervisorWorktree, { live: liveAgentSessions(terminals, agents), supervisorHandle: activeHandle })

  const refused = refuseUncounted(decision, completed)
  if (refused) return found(refused)
  // Before the check can reach the supervisor, so a check it finishes at once can be recorded.
  // A failed send puts the earlier record back, so the check that is really open can still be recorded.
  const savedRecipient = saveCheckRecipient(paths.stateDir)
  writeCheckRecipient(paths.stateDir, cycle, { handle: activeHandle, pane })
  let res: any
  try {
    res = await cli(
      [
        'orchestration',
        'send',
        '--environment',
        'local',
        '--from',
        activeHandle,
        '--to',
        activeHandle,
        '--type',
        'dispatch',
        '--subject',
        `Scheduled backlog check ${cycle}`,
        '--body-file',
        '-'
      ],
      { stdin: body }
    )
  } catch (err: unknown) {
    restoreCheckRecipient(paths.stateDir, savedRecipient)
    throw err
  }
  recorder.decision(decision, completed)
  writeCount(paths.requestedPath, cycle)
  markDigestSent(paths, digestCarried)
  const handedOut = await runAskHandoff(handoffPlan, { cli, paths, supervisorHandle: activeHandle, supervisorWorktree, listedTerminals, logError: opts.logError })
  return found(checkResult(decision, `Dispatched backlog check ${cycle} (${res?.messageId || 'sent'})${handedOut}`))
}

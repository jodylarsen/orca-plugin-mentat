/**
 * The small pieces of Mentat's supervisor state that the session driver and other leaf modules need: the
 * paths, the Orca CLI runner type and its error, the stored pauses, the project exclusion, and the
 * ledger and decision-draft readers. A leaf: it imports no other part of the plugin beyond small pure
 * helpers, so that importing it does not pull in `supervisor-state.ts` (about 2500 lines, wake execution
 * and ticket indexes). `supervisor-state.ts` re-exports all of it.
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { slugProject } from './project-name'
import { supervisorHomeDir } from './supervisor-home'
import { WAKE_LOG_FILE } from './wake-log'
import { WAKE_STATE_FILE } from './wake'
import type { DecisionDraft, LedgerEvent } from './protocol'

let tmpCounter = 0

export const DEFAULT_EXCLUDED = new Set<string>([])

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

/** `terminal list` pages at 200 rows by default; ask for everything so the supervisor is never missed. */
export const TERMINAL_LIST_LIMIT = 2000

import { launchArgs, launchNote, readSelection } from './launch'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_SELF_REVIEW_INSTRUCTIONS, DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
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
import type {
  ClockStatus,
  DecisionDraft,
  LedgerEvent,
  PlanCoverageSummary,
  PluginSettings,
  ProjectBriefingStatus
} from './protocol'

const execFileAsync = promisify(execFile)

export const DEFAULT_EXCLUDED = new Set<string>([])
export const REVIEW_GRACE_SECONDS = 30

let tmpCounter = 0

export interface SupervisorPaths {
  home: string
  stateDir: string
  briefingsDir: string
  ledgerPath: string
  ledgerLockPath: string
  clockLockPath: string
  openprojectIndexPath: string
  completedPath: string
  requestedPath: string
  reviewedPath: string
  compactedPath: string
  pausedPath: string
  plansDir: string
  promptDir: string
  promptFile: string
  reviewLogPath: string
  backlogReportPath: string
  opScriptPath: string
  evaluatorWorktreePath: string
}

export function defaultPaths(homeDir = os.homedir()): SupervisorPaths {
  const stateDir = path.join(homeDir, '.local/state/orca-supervisor')
  const briefingsDir = path.join(stateDir, 'briefings')
  const promptDir = path.join(homeDir, 'prompts/orca-supervisor')
  return {
    home: homeDir,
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
    pausedPath: path.join(stateDir, 'paused.json'),
    plansDir: path.join(homeDir, 'reports/orca-plans'),
    promptDir,
    promptFile: path.join(promptDir, 'current.txt'),
    reviewLogPath: path.join(homeDir, 'reports/orca-supervisor-reviews.md'),
    backlogReportPath: path.join(homeDir, 'reports/orca-backlog.md'),
    opScriptPath: path.join(homeDir, '.claude/skills/openproject/scripts/op'),
    evaluatorWorktreePath: process.env.MENTAT_EVALUATOR_WORKTREE || ''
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
            reject(new Error(String(msg)))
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

export function readPausedState(paths: SupervisorPaths = defaultPaths()): {
  projects: string[]
  agents: string[]
  error?: string
} {
  try {
    if (!fs.existsSync(paths.pausedPath)) return { projects: [], agents: [] }
    const raw = JSON.parse(fs.readFileSync(paths.pausedPath, 'utf8'))
    return {
      projects: Array.isArray(raw?.projects) ? raw.projects.map(String) : [],
      agents: Array.isArray(raw?.agents) ? raw.agents.map(String) : []
    }
  } catch (err: any) {
    return { projects: [], agents: [], error: `Corrupt paused.json: ${err?.message || err}` }
  }
}

export function togglePausedItem(
  kind: 'project' | 'agent',
  id: string,
  paths: SupervisorPaths = defaultPaths()
): { projects: string[]; agents: string[]; paused: boolean } {
  const cur = readPausedState(paths)
  const key = kind === 'project' ? 'projects' : 'agents'
  const set = new Set(cur[key])
  let paused = false
  if (set.has(id)) {
    set.delete(id)
  } else {
    set.add(id)
    paused = true
  }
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

export function readLedger(paths: SupervisorPaths = defaultPaths()): LedgerEvent[] {
  if (!fs.existsSync(paths.ledgerPath)) return []
  const raw = fs.readFileSync(paths.ledgerPath, 'utf8')
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const events: LedgerEvent[] = []
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed = JSON.parse(lines[i]) as LedgerEvent
      if (!parsed || typeof parsed !== 'object' || typeof parsed.kind !== 'string') {
        throw new Error('Malformed ledger event object')
      }
      events.push({
        ...parsed,
        at: typeof parsed.at === 'number' && parsed.at < 1e12 ? parsed.at * 1000 : Number(parsed.at || 0)
      })
    } catch (err: any) {
      throw new Error(`Corrupt ledger.jsonl at line ${i + 1}: ${err?.message || err}`)
    }
  }
  return events
}

function appendLedger(paths: SupervisorPaths, kind: LedgerEvent['kind'], project: string, ids: string[], detail: string): LedgerEvent {
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  const stampSec = Date.now() / 1000
  const recordObj = { kind, project, ids, detail, at: stampSec }
  const fd = fs.openSync(paths.ledgerPath, 'a')
  try {
    fs.writeSync(fd, escapeNonAsciiJson(recordObj) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  return { kind, project, ids, detail, at: stampSec * 1000 }
}

/** Acquire OS-level flock on a lockfile while running an async function. */
export async function withFlock<T>(lockPath: string, fn: () => Promise<T> | T, timeoutMs = 10000): Promise<T> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const child = spawn('flock', ['-x', lockPath, 'sh', '-c', 'echo LOCKED; cat'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Timed out waiting for lock ${path.basename(lockPath)}`))
    }, timeoutMs)
    let buf = ''
    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString()
      if (buf.includes('LOCKED')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      if (!buf.includes('LOCKED')) {
        clearTimeout(timer)
        reject(new Error(`flock exited with code ${code}`))
      }
    })
  })
  try {
    return await fn()
  } finally {
    try {
      child.stdin?.end()
    } catch {
      // ignore
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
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
  fs.mkdirSync(path.dirname(paths.clockLockPath), { recursive: true })
  const child = spawn('flock', ['-n', '-x', paths.clockLockPath, 'sh', '-c', 'echo LOCKED; cat'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Timed out acquiring clock.lock'))
    }, 3000)
    let buf = ''
    child.stdout?.on('data', (chunk) => {
      buf += chunk.toString()
      if (buf.includes('LOCKED')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      if (!buf.includes('LOCKED')) {
        clearTimeout(timer)
        reject(new Error(`clock.lock is already held by another supervisor clock (exit ${code})`))
      }
    })
  })
  return child
}

export function releaseClockLock(holder: ChildProcess | null): void {
  if (!holder) return
  try {
    holder.stdin?.end()
  } catch {
    // ignore
  }
  try {
    holder.kill('SIGTERM')
  } catch {
    // ignore
  }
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

export function opScopeMatchesProject(scope: string, project: string): boolean {
  const s = scope.trim().toLowerCase()
  if (!s) return false
  if (s === project) return true
  return s.replace(/[^a-z0-9-]+/g, '-') === project
}

export function getBriefingStatuses(
  excludedProjectsRaw?: string,
  paths: SupervisorPaths = defaultPaths()
): ProjectBriefingStatus[] {
  const excluded = mergeExcludedProjects(excludedProjectsRaw)
  const projectsFile = path.join(paths.plansDir, 'projects')
  const events = readLedger(paths)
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
    const { drafts, error } = readDecisionDrafts(paths, project)
    const sent = seenIds(es, 'sent')
    const answered = seenIds(es, 'answer')
    const blocked = seenIds(es, 'block')
    const reported = seenIds(es, 'reported')

    const pendingDrafts = error ? [] : drafts.filter((d) => !sent.has(String(d.id)) && !answered.has(String(d.id)))

    const unreportedAudits: string[] = []
    for (const file of auditFiles) {
      const stem = file.slice(0, -3)
      if (!stem.startsWith(`${project}-`)) continue
      if (allProjects.some((q) => q.length > project.length && stem.startsWith(`${q}-`))) continue
      const auditId = stem.slice(project.length + 1)
      if (!reported.has(auditId)) unreportedAudits.push(auditId)
    }
    unreportedAudits.sort()

    for (const [opId, row] of Object.entries(opIndex)) {
      if (!Array.isArray(row)) continue
      const scope = String(row[0] || '')
      const status = String(row[2] || '')
      if (/hold|block/i.test(status) && opScopeMatchesProject(scope, project)) {
        blocked.add(/^\d+$/.test(opId) ? `OP${opId}` : opId)
      }
    }

    const activeBlockers = Array.from(blocked)
      .filter((id) => !answered.has(id))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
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

export function buildBriefingDigest(statuses: ProjectBriefingStatus[]): string {
  const lines: string[] = []
  for (const s of statuses) {
    if (s.error) {
      lines.push(`${s.project}: ERROR ${s.error}`)
      continue
    }
    if (s.pendingDrafts.length === 0 && s.activeBlockers.length === 0 && s.unreportedAudits.length === 0) {
      continue
    }
    const when = s.eligible ? 'eligible' : new Date(s.cooldownUntil).toISOString().slice(0, 19)
    const draftIds = s.pendingDrafts.map((d) => d.id)
    lines.push(
      `## ${s.project} (${when}) | drafts=${JSON.stringify(draftIds)} | blocked=${JSON.stringify(s.activeBlockers)} | audits=${JSON.stringify(s.unreportedAudits)}`
    )
    for (const d of s.pendingDrafts) {
      lines.push(`  - [${d.id}] ${d.question} -> Rec: ${d.recommendation}`)
    }
  }
  return lines.join('\n') || 'No pending decision drafts, active blockers, or unreported audits.'
}

export async function updateOpenProjectTicketsOnAnswer(
  ids: string[],
  detail: string,
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner,
  action?: string
): Promise<string[]> {
  if (action === 'hold' || /\bkeep\b.*\bon hold\b/i.test(detail)) return []
  const wantClose = action === 'close'
  const updated: string[] = []
  const errors: string[] = []

  let opIndex: Record<string, any[]> = {}
  try {
    if (fs.existsSync(paths.openprojectIndexPath)) {
      opIndex = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
    }
  } catch {
    // ignore corrupt index
  }

  // 1. Update Jira / Linear issues via Orca native CLI
  const trackerKeys = ids.filter((id) => /^[A-Z][A-Z0-9]+-\d+$/i.test(id))
  for (const key of trackerKeys) {
    const row = opIndex[key]
    const provider = Array.isArray(row) ? String(row[6] || '') : ''
    const scopeSite = Array.isArray(row) ? String(row[7] || '') : ''
    if (provider === 'jira') {
      try {
        await cli(['jira', 'comment', 'add', key, '--body', `Mentat decision: ${detail}`])
        let closedOk = false
        if (wantClose) {
          const statusArgs = ['jira', 'status', 'set', key, '--to', 'Done']
          if (scopeSite) statusArgs.push('--site', scopeSite)
          const statusRes = await cli(statusArgs)
          closedOk = statusRes?.ok !== false
        }
        if (Array.isArray(opIndex[key]) && closedOk) {
          opIndex[key][2] = 'Done'
          opIndex[key][4] = new Date().toISOString()
        }
        updated.push(`${key}->${closedOk ? 'Done' : 'commented'}`)
      } catch (err: any) {
        errors.push(`${key}: ${err?.message || err}`)
      }
    } else if (provider === 'linear') {
      try {
        await cli(['linear', 'comment', 'add', key, '--body', `Mentat decision: ${detail}`])
        let closedOk = false
        if (wantClose) {
          const statusArgs = ['linear', 'status', 'set', key, '--to', 'Done']
          if (scopeSite) statusArgs.push('--workspace', scopeSite)
          const statusRes = await cli(statusArgs)
          closedOk = statusRes?.ok !== false
        }
        if (Array.isArray(opIndex[key]) && closedOk) {
          opIndex[key][2] = 'Done'
          opIndex[key][4] = new Date().toISOString()
        }
        updated.push(`${key}->${closedOk ? 'Done' : 'commented'}`)
      } catch (err: any) {
        errors.push(`${key}: ${err?.message || err}`)
      }
    }
  }

  // 2. Update OpenProject work packages if configured and indexed
  const opNums = ids
    .map((id) => id.match(/^OP(\d+)$/i)?.[1])
    .filter((n): n is string => Boolean(n))
  if (opNums.length > 0 && fs.existsSync(paths.opScriptPath)) {
    for (const num of opNums) {
      if (!Array.isArray(opIndex[num])) continue
      try {
        if (wantClose) {
          const wpRaw = await new Promise<string>((resolve, reject) => {
            execFile(paths.opScriptPath, ['get', `/work_packages/${num}`], { timeout: 10_000 }, (err, stdout, stderr) => {
              if (err) reject(new Error(stderr || err.message))
              else resolve(stdout)
            })
          })
          const wp = JSON.parse(wpRaw)
          const body = JSON.stringify({
            lockVersion: wp.lockVersion,
            _links: { status: { href: '/api/v3/statuses/12' } }
          })
          await new Promise<void>((resolve, reject) => {
            execFile(paths.opScriptPath, ['patch', `/work_packages/${num}`, body], { timeout: 10_000 }, (err, _stdout, stderr) => {
              if (err) reject(new Error(stderr || err.message))
              else resolve()
            })
          })
          opIndex[num][2] = 'Closed'
          opIndex[num][4] = new Date().toISOString()
        }
        const commentBody = JSON.stringify({ comment: { raw: `Mentat decision: ${detail}` } })
        await new Promise<void>((resolve, reject) => {
          execFile(
            paths.opScriptPath,
            ['post', `/work_packages/${num}/activities`, commentBody],
            { timeout: 10_000 },
            (err, _stdout, stderr) => {
              if (err) reject(new Error(stderr || err.message))
              else resolve()
            }
          )
        })
        updated.push(`OP${num}->${wantClose ? 'Closed' : 'commented'}`)
      } catch (err: any) {
        errors.push(`OP${num}: ${err?.message || err}`)
      }
    }
  }

  if (updated.length > 0 && fs.existsSync(paths.openprojectIndexPath)) {
    await withFlock(paths.ledgerLockPath, async () => {
      try {
        let freshIndex: Record<string, any[]> = {}
        try {
          freshIndex = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
        } catch {
          freshIndex = opIndex
        }
        for (const key of Object.keys(opIndex)) {
          if (Array.isArray(opIndex[key]) && Array.isArray(freshIndex[key])) {
            freshIndex[key][2] = opIndex[key][2]
            freshIndex[key][4] = opIndex[key][4]
          }
        }
        tmpCounter += 1
        const tmp = `${paths.openprojectIndexPath}.${process.pid}.${tmpCounter}`
        fs.writeFileSync(tmp, JSON.stringify(freshIndex, null, 2), 'utf8')
        fs.renameSync(tmp, paths.openprojectIndexPath)
      } catch {
        // ignore index write failure
      }
    })
  }
  if (errors.length > 0 && updated.length === 0) {
    throw new Error(`Tracker update failed: ${errors.join('; ')}`)
  }
  return updated
}

export async function recordBriefingAction(
  params: {
    cmd: 'sent' | 'answer' | 'block' | 'reported'
    project: string
    ids: string[]
    detail: string
    action?: string
    excludedProjects?: string
    supervisorTerminal?: string
  },
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner
): Promise<{ event: LedgerEvent; auditLaunched?: boolean; message?: string }> {
  const { cmd, project, detail } = params
  const ids = params.ids.map((s) => s.trim()).filter(Boolean)
  if (!detail || !detail.trim()) {
    throw new Error('Detail / evidence is required')
  }
  if (!['sent', 'answer', 'block', 'reported'].includes(cmd)) {
    throw new Error(`Invalid briefing command: ${cmd}`)
  }

  let pendingEvaluator: { event: LedgerEvent; receiptPath: string; prompt: string } | null = null

  const lockResult = await withFlock(paths.ledgerLockPath, async () => {
    const excluded = mergeExcludedProjects(params.excludedProjects)
    const validProjects = readProjectList(paths, excluded)
    if (!validProjects.includes(project)) {
      throw new Error(`Unknown or excluded project: ${project}`)
    }
    const events = readLedger(paths)
    const es = events.filter((e) => e.project === project)
    const sent = seenIds(es, 'sent')
    const answered = seenIds(es, 'answer')
    const blocked = seenIds(es, 'block')

    if (cmd === 'sent') {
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
      const event = appendLedger(paths, 'sent', project, ids, detail.trim())
      return { event, message: `Recorded sent batch for ${project}` }
    }

    if (cmd === 'block') {
      if (ids.length !== 1 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(ids[0])) {
        throw new Error('One safe incident ID is required for block')
      }
      const key = ids[0]
      if (blocked.has(key)) {
        throw new Error(`Blocker ${key} is already logged (inspect launch receipt)`)
      }
      const event = appendLedger(paths, 'block', project, [key], detail.trim())
      const receiptPath = path.join(paths.plansDir, `audit-${project}-${key}.launch`)
      if (fs.existsSync(receiptPath)) {
        return { event, auditLaunched: false, message: `Blocker logged; evaluator receipt already exists` }
      }
      if (!paths.evaluatorWorktreePath || !fs.existsSync(paths.evaluatorWorktreePath)) {
        return { event, auditLaunched: false, message: `Blocker logged; evaluator worktree missing` }
      }

      const supHandle = params.supervisorTerminal || 'the supervisor terminal'
      const prompt =
        `Independent read-only review of user blocker ${project} ${key}. ` +
        `Read the matching incident and prior briefing in ${paths.ledgerPath} ` +
        `plus project plan, decisions and verified evidence. Diagnose why it was not handled earlier, what was knowable, ` +
        `and recommend concrete prevention to next briefing. Write only audits/${project}-${key}.md under ${paths.plansDir}. ` +
        `Read ${path.join(paths.plansDir, 'README.md')} first and follow it. Planning/audit only. No repo edits, publication, live operations, ` +
        `workflow triggers, direct questions to the user, other agents, or changes outside assigned reports. No spending, credentials, ` +
        `permissions or destructive actions. Read latest coverage and scoped backlog, ` +
        `verify current evidence. Mail ${supHandle} via Orca with results, missing sources and any verified decision blockers. Do not stop after acknowledgment.`

      pendingEvaluator = { event, receiptPath, prompt }
      return { event, auditLaunched: false, message: 'Blocker logged' }
    }

    if (ids.length === 0 || ids.some((id) => !/^[A-Za-z0-9_.-]+$/.test(id))) {
      throw new Error(`At least one valid ID is required for ${cmd}`)
    }
    if (cmd === 'answer') {
      const dupes = ids.filter((id) => answered.has(id))
      if (dupes.length > 0) {
        throw new Error(`Already answered: ${dupes.join(', ')}`)
      }
      if (params.action === 'hold' || /\bkeep\b.*\bon hold\b/i.test(detail)) {
        const event = appendLedger(paths, 'reported', project, ids, `Held: ${detail.trim()}`)
        return { event, message: `Kept on hold for ${project}` }
      }
    }
    const event = appendLedger(paths, cmd, project, ids, detail.trim())
    return { event, message: `Recorded ${cmd} for ${project}` }
  })

  if (!pendingEvaluator) return lockResult
  const { event, receiptPath, prompt } = pendingEvaluator
  try {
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
        ...(await launchArgs(cli, readSelection(paths))),
        '--prompt',
        prompt
      ],
      { timeoutMs: 25000 }
    )
    fs.mkdirSync(paths.plansDir, { recursive: true })
    fs.writeFileSync(receiptPath, JSON.stringify({ ok: true, result: res }, null, 2), 'utf8')
    return { event, auditLaunched: true, message: 'Blocker logged & independent evaluator launched' }
  } catch (err: any) {
    fs.mkdirSync(paths.plansDir, { recursive: true })
    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ ok: false, error: err?.message || String(err), at: new Date().toISOString() }, null, 2),
      'utf8'
    )
    return {
      event,
      auditLaunched: false,
      message: `Blocker logged; evaluator launch failed (receipt saved): ${err?.message || err}`
    }
  }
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

export async function refreshOpenProjectIndex(
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner
): Promise<{ count: number }> {
  const rows: Record<string, unknown[]> = {}

  // 1. Native Orca Jira connector (if connected)
  try {
    const conn = await cli(['jira', 'connection'])
    if (conn?.connected) {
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
    }
  } catch {
    // Jira not configured or unavailable
  }

  // 2. Native Orca Linear connector (if connected)
  try {
    const teamRes = await cli(['linear', 'team', 'list'])
    if (teamRes) {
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
    }
  } catch {
    // Linear not configured or unavailable
  }

  // 3. OpenProject (optional, if local script is installed)
  if (fs.existsSync(paths.opScriptPath)) {
    const projects: Record<string, string> = {}
    for (let page = 1; page <= 100; page++) {
      const { stdout } = await execFileAsync(paths.opScriptPath, ['get', '/projects', 'pageSize=100', `offset=${page}`], {
        timeout: 35000,
        maxBuffer: 32 * 1024 * 1024
      })
      const data = JSON.parse(stdout)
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
        const { stdout } = await execFileAsync(
          paths.opScriptPath,
          ['get', `/projects/${project}/work_packages`, 'pageSize=100', `offset=${page}`],
          { timeout: 35000, maxBuffer: 32 * 1024 * 1024 }
        )
        const data = JSON.parse(stdout)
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
  }

  if (Object.keys(rows).length === 0) {
    return { count: 0 }
  }

  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  tmpCounter += 1
  const tmp = `${paths.openprojectIndexPath}.${process.pid}.${tmpCounter}`
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 1), 'utf8')
  fs.renameSync(tmp, paths.openprojectIndexPath)
  return { count: Object.keys(rows).length }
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
    lastTickAt: number | null
    lastTickMessage: string
    automationEnabled: boolean
    automationLastRunAt: number | null
  },
  paths: SupervisorPaths = defaultPaths()
): ClockStatus {
  const builtinVersion = {
    name: '__builtin__',
    label: 'supervisor-prompt-default (built-in)',
    text: DEFAULT_SUPERVISOR_PROMPT.trim().slice(0, 16384)
  }
  let activePromptVersion = builtinVersion.label
  let activePromptText = builtinVersion.text
  const promptVersions: Array<{ name: string; label: string; text: string }> = []
  let completed = 0
  let requested = 0
  let reviewed = 0
  let compacted = 0
  try {
    completed = readCount(paths.completedPath)
    requested = readCount(paths.requestedPath)
    reviewed = readCount(paths.reviewedPath)
    compacted = readCount(paths.compactedPath)
  } catch {
    // surfaced separately if needed
  }
  try {
    if (fs.existsSync(paths.promptFile)) {
      activePromptVersion = path.basename(fs.realpathSync(paths.promptFile)).replace(/\.txt$/i, '')
      activePromptText = fs.readFileSync(paths.promptFile, 'utf8').trim().slice(0, 16384)
    }
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(paths.promptDir)) {
      const files = fs
        .readdirSync(paths.promptDir)
        .filter((file) => file.endsWith('.txt') && file !== 'current.txt' && !file.includes('.tmp'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      for (const file of files) {
        const fullPath = path.join(paths.promptDir, file)
        let text = ''
        try {
          if (fs.statSync(fullPath).isFile()) {
            text = fs.readFileSync(fullPath, 'utf8').trim().slice(0, 16384)
          } else {
            continue
          }
        } catch {
          continue
        }
        promptVersions.push({
          name: file,
          label: file.replace(/\.txt$/i, ''),
          text
        })
      }
    }
  } catch {
    // ignore
  }
  promptVersions.push(builtinVersion)
  let effectiveLastTickAt = runtime.lastTickAt
  let effectiveLastTickMsg = runtime.lastTickMessage
  if (effectiveLastTickAt === null) {
    try {
      const compMtime = fs.existsSync(paths.completedPath) ? fs.statSync(paths.completedPath).mtimeMs : 0
      const reqMtime = fs.existsSync(paths.requestedPath) ? fs.statSync(paths.requestedPath).mtimeMs : 0
      const best = Math.max(compMtime, reqMtime)
      if (best > 0) {
        effectiveLastTickAt = Math.round(best)
        if (effectiveLastTickMsg === 'Ready') {
          effectiveLastTickMsg =
            completed >= requested && completed > 0
              ? `Cycle ${completed} completed`
              : requested > 0
                ? `Cycle ${requested} requested`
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
    reviewed,
    compacted,
    intervalSeconds: settings.intervalSeconds,
    builtInClockRunning: runtime.builtInClockRunning,
    externalLockActive: runtime.externalLockActive,
    activeSupervisors: runtime.activeSupervisors,
    supervisorTerminal: settings.supervisorTerminal,
    terminalConnected: runtime.terminalConnected,
    terminalWritable: runtime.terminalWritable,
    supervisorAgentState: runtime.supervisorAgentState,
    activePromptVersion,
    activePromptText,
    promptVersions,
    lastTickAt: effectiveLastTickAt,
    lastTickMessage: effectiveLastTickMsg,
    automationEnabled: runtime.automationEnabled,
    automationLastRunAt: runtime.automationLastRunAt
  }
}

export function switchPromptVersion(versionName: string, paths: SupervisorPaths = defaultPaths()): string {
  const raw = String(versionName || '').trim()
  if (raw === '__builtin__' || raw === 'supervisor-prompt-default (built-in)') {
    try {
      const stat = fs.lstatSync(paths.promptFile)
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(paths.promptFile)
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err
    }
    return 'supervisor-prompt-default (built-in)'
  }
  if (!raw || raw.includes('..') || !/^[A-Za-z0-9_.-]+$/.test(raw)) {
    throw new Error(`Invalid prompt version name: ${versionName}`)
  }
  const fileName = /\.txt$/i.test(raw) ? raw : `${raw}.txt`
  if (fileName.toLowerCase() === 'current.txt') {
    throw new Error('Cannot point current.txt to itself')
  }
  const targetPath = path.join(paths.promptDir, fileName)
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    throw new Error(`Prompt version not found: ${fileName}`)
  }
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpLink = path.join(paths.promptDir, `.current.txt.tmp.${process.pid}.${tmpCounter}`)
  try {
    fs.symlinkSync(fileName, tmpLink)
    fs.renameSync(tmpLink, paths.promptFile)
  } catch (err) {
    try {
      if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink)
    } catch {
      // ignore cleanup error
    }
    throw err
  }
  return fileName.replace(/\.txt$/i, '')
}

export function createCustomPromptVersion(text: string, paths: SupervisorPaths = defaultPaths()): string {
  const raw = String(text || '')
  if (raw.trim().length === 0) {
    throw new Error('Prompt text cannot be empty')
  }
  if (!raw.includes('{cycle}') || !raw.includes('{completed_path}')) {
    throw new Error('Prompt text must include {cycle} and {completed_path} placeholders')
  }
  fs.mkdirSync(paths.promptDir, { recursive: true })
  let maxN = 0
  for (const file of fs.readdirSync(paths.promptDir)) {
    const match = file.match(/^(?:supervisor-prompt-)?v(\d+)\.txt$/i)
    if (match) {
      const n = Number(match[1])
      if (Number.isFinite(n) && n > maxN) {
        maxN = n
      }
    }
  }
  const nextN = maxN + 1
  const fileName = `supervisor-prompt-v${nextN}.txt`
  const targetPath = path.join(paths.promptDir, fileName)
  tmpCounter += 1
  const tmpFile = path.join(paths.promptDir, `.${fileName}.tmp.${process.pid}.${tmpCounter}`)
  fs.writeFileSync(tmpFile, `${raw.trimEnd()}\n`, 'utf8')
  fs.renameSync(tmpFile, targetPath)
  return switchPromptVersion(fileName, paths)
}

export function isSelfReviewDue(paths: SupervisorPaths = defaultPaths()): boolean {
  const completed = readCount(paths.completedPath)
  return completed > 0 && completed % 6 === 0 && readCount(paths.reviewedPath) < completed
}

export function isCompactionDue(
  paths: SupervisorPaths = defaultPaths(),
  lastReviewSentAtMs = 0,
  nowMs = Date.now()
): boolean {
  const completed = readCount(paths.completedPath)
  return (
    completed > 0 &&
    completed % 6 === 0 &&
    readCount(paths.reviewedPath) >= completed &&
    readCount(paths.compactedPath) < completed &&
    nowMs - lastReviewSentAtMs >= REVIEW_GRACE_SECONDS * 1000
  )
}

export async function runSupervisorPrecheck(
  settings: PluginSettings,
  paths: SupervisorPaths = defaultPaths(),
  cli: CliRunner = defaultCliRunner
): Promise<{ ok: boolean; active: string[]; reason?: string }> {
  if (fs.existsSync(path.join(paths.plansDir, 'projects')) && !fs.existsSync(paths.backlogReportPath)) {
    return { ok: false, active: [], reason: `Backlog report missing (${paths.backlogReportPath})` }
  }
  const [agentRes, termRes, runsRes] = await Promise.all([
    cli(['agent', 'list', '--environment', 'local']),
    settings.supervisorTerminal
      ? cli(['terminal', 'list', '--environment', 'local', '--limit', '2000']).catch(() => ({ terminals: [] }))
      : Promise.resolve({ terminals: [] }),
    settings.automationId
      ? cli(['automations', 'runs', '--id', settings.automationId, '--environment', 'local']).catch(() => ({ runs: [] }))
      : Promise.resolve({ runs: [] })
  ])
  const agents: any[] = agentRes?.agents || []
  const supTermRow = settings.supervisorTerminal
    ? (termRes?.terminals || []).find((t: any) => t.handle === settings.supervisorTerminal)
    : undefined
  const supPaneKey = supTermRow ? `${supTermRow.tabId}:${supTermRow.leafId}` : undefined
  const runs: any[] = runsRes?.runs || []
  const runPanes = new Set(runs.map((r) => r.terminalPaneKey).filter(Boolean))
  const active = agents
    .filter(
      (a) =>
        (a.state === 'working' || a.state === 'running') &&
        (runPanes.has(a.paneKey) ||
          (supPaneKey && a.paneKey === supPaneKey) ||
          (settings.supervisorTerminal && a.terminalHandle === settings.supervisorTerminal) ||
          /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i.test(String(a.title || '')))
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

export function formatPromptTemplate(
  template: string,
  cycle: number,
  completedPath: string,
  decisionsPath = '<decisions directory>'
): string {
  // Match Python str.format({cycle}, {completed_path}) behavior including {{ -> {
  return template
    .replaceAll('{{', '\x00LBRACE\x00')
    .replaceAll('}}', '\x00RBRACE\x00')
    .replaceAll('{cycle}', String(cycle))
    .replaceAll('{completed_path}', completedPath)
    .replaceAll('{decisions_dir}', decisionsPath)
    .replaceAll('\x00LBRACE\x00', '{')
    .replaceAll('\x00RBRACE\x00', '}')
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

export async function executeSupervisorTick(
  settings: PluginSettings,
  mode: 'auto' | 'tick' | 'self-review' | 'compact' = 'auto',
  opts: {
    paths?: SupervisorPaths
    cli?: CliRunner
    lastReviewSentAtMs?: number
    nowMs?: number
    skipLockCheck?: boolean
  } = {}
): Promise<{ action: string; message: string; reviewSentAtMs?: number; launchedHandle?: string }> {
  const paths = opts.paths ?? defaultPaths()
  const cli = opts.cli ?? defaultCliRunner
  const nowMs = opts.nowMs ?? Date.now()
  const lastReviewSentAtMs = opts.lastReviewSentAtMs ?? 0
  const supervisor = settings.supervisorTerminal

  if (!opts.skipLockCheck && (await probeClockLock(paths))) {
    return { action: 'skipped', message: 'External clock holds clock.lock; skipping.' }
  }

  const precheck = await runSupervisorPrecheck(settings, paths, cli)
  if (!precheck.ok) {
    return { action: 'skipped', message: precheck.reason || 'Precheck blocked dispatch.' }
  }

  let blockedAgents: AgentRef[] = []
  const buildTickBody = (cycle: number): string => {
    const template = fs.existsSync(paths.promptFile)
      ? fs.readFileSync(paths.promptFile, 'utf8').trim()
      : DEFAULT_SUPERVISOR_PROMPT.trim()
    let body = formatPromptTemplate(template, cycle, paths.completedPath, decisionsDir(paths)) + '\n\n' + launchNote(paths)
    if (!template.includes(BRIEF_RULES_MARKER)) {
      // Custom prompt versions written before the brief rules still get them.
      body = `${body}\n\n${briefInstructions(decisionsDir(paths))}`
    }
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
        notes.push(`Paused agents (skip supervision): ${pausedState.agents.join(', ')}.`)
      }
      body = `${body}\n\n${notes.join(' ')}`
    }
    return body
  }

  const termRes = await cli(['terminal', 'list', '--environment', 'local', '--limit', '2000'])
  const terminals: any[] = termRes?.terminals || []
  const agentRes = await cli(['agent', 'list', '--environment', 'local'])
  const agents: any[] = agentRes?.agents || []
  blockedAgents = blockedAgentRefs(agents, terminals, supervisor)
  let term = supervisor ? terminals.find((t) => t.handle === supervisor) : undefined
  if (!term) {
    const fallbackAgent = agents.find((a) =>
      /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i.test(String(a.title || ''))
    )
    if (fallbackAgent?.paneKey) {
      term = terminals.find((t) => `${t.tabId}:${t.leafId}` === fallbackAgent.paneKey)
    }
  }
  const discoveredHandle = !supervisor && term?.handle ? String(term.handle) : undefined
  if (!term || !term.connected || !term.writable) {
    if (mode === 'self-review' || mode === 'compact') {
      return { action: 'skipped', message: `Supervisor terminal is offline; skipping ${mode}.` }
    }
    if (termRes?.truncated) {
      return { action: 'skipped', message: 'Terminal list was truncated; skipping auto-launch.' }
    }
    const completed = readCount(paths.completedPath)
    const requested = readCount(paths.requestedPath)
    if (requested > completed && mode === 'auto') {
      return { action: 'skipped', message: `Check ${requested} is already requested (completed=${completed}).` }
    }
    let targetWorktree = `path:${paths.home}`
    let targetLabel = '~'
    const wanted = String(settings.supervisorProject || '').trim().toLowerCase()
    if (wanted) {
      const [projRes, wtRes] = await Promise.all([
        cli(['project', 'list', '--environment', 'local']),
        cli(['worktree', 'list', '--environment', 'local', '--limit', '2000'])
      ])
      if (wtRes?.truncated) {
        return { action: 'skipped', message: 'Worktree list was truncated; skipping auto-launch.' }
      }
      const projs = (projRes?.projects || []).filter((p: any) => p.kind !== 'folder')
      const wts: any[] = wtRes?.worktrees || []
      const chosenProj = projs.find((p: any) => {
        const name = String(p.displayName || p.name || '').toLowerCase()
        return name === wanted || name.replace(/[^a-z0-9-]+/g, '-') === wanted
      })
      const repoIds = new Set((chosenProj?.sourceRepoIds || []).map(String))
      const matchWt = chosenProj
        ? wts.find((w) => w.isMainWorktree && (w.projectId === chosenProj.id || repoIds.has(String(w.repoId)))) ||
          wts.find((w) => w.projectId === chosenProj.id || repoIds.has(String(w.repoId)))
        : undefined
      if (!chosenProj || !matchWt?.path) {
        return {
          action: 'skipped',
          message: `Selected supervisor project "${settings.supervisorProject}" has no local worktree; skipping launch.`
        }
      }
      targetWorktree = `path:${matchWt.path}`
      targetLabel = String(chosenProj.displayName || chosenProj.name || matchWt.path)
    }

    const cycle = completed + 1
    const body = buildTickBody(cycle)
    const args = await launchArgs(cli, readSelection(paths))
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
    writeCount(paths.requestedPath, cycle)
    return {
      action: 'tick',
      launchedHandle: launchedHandle || undefined,
      message: `Launched supervisor (${args[1] || 'default'}) in ${targetLabel} and dispatched check ${cycle}`
    }
  }
  const activeHandle = String(term.handle)
  const pane = `${term.tabId}:${term.leafId}`
  const agent = agents.find((a) => a.paneKey === pane)
  if (!agent || (agent.state !== 'done' && agent.state !== 'idle')) {
    return {
      action: 'skipped',
      message: `Supervisor is currently ${agent?.state || 'unknown'}. No prompt queued.`
    }
  }

  const completed = readCount(paths.completedPath)
  const requested = readCount(paths.requestedPath)

  if (mode === 'self-review' || (mode === 'auto' && isSelfReviewDue(paths))) {
    const hasCustomPrompt =
      fs.existsSync(paths.promptFile) ||
      (fs.existsSync(paths.promptDir) &&
        fs.readdirSync(paths.promptDir).some((f) => f.endsWith('.txt') && f !== 'current.txt' && !f.includes('.tmp')))
    const useVersionedReview = hasCustomPrompt && fs.existsSync(paths.reviewLogPath)
    let body: string
    if (useVersionedReview) {
      const active = fs.existsSync(paths.promptFile)
        ? path.basename(fs.realpathSync(paths.promptFile))
        : 'supervisor-prompt-v1.txt'
      const backlogNote = fs.existsSync(paths.backlogReportPath) ? `, ${paths.backlogReportPath},` : ''
      body =
        `Scheduled supervisor self-review after completed check ${completed}. ` +
        `Review the last 6 cycles using ${paths.ledgerPath}${backlogNote} and current agent states. Identify: ` +
        `(1) improper handling or missed parallel work (idle agents when independent unblocked tasks existed, duplicate work, or skipped verification), ` +
        `(2) avoidable delays due to blockers, and ` +
        `(3) LLM/token efficiency improvements (redundant tool calls, context bloat, or model-tiering opportunities). ` +
        `Append a concise dated summary to ${paths.reviewLogPath}. ` +
        `If a clear prompt improvement is warranted, write a new versioned file named supervisor-prompt-v<N>.txt in ${paths.promptDir} ` +
        `(current active file is ${active}; preserve {cycle} and {completed_path} placeholders), ` +
        `atomically repoint ${paths.promptFile} to the new version, and note the change in ${paths.reviewLogPath}. ` +
        `Do not modify ${paths.completedPath} during this self-review.`
    } else {
      body = DEFAULT_SELF_REVIEW_INSTRUCTIONS.replaceAll('{completed}', String(completed)).replaceAll(
        '{completed_path}',
        paths.completedPath
      )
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
        `Supervisor self-review (cycle ${completed})`,
        '--body-file',
        '-'
      ],
      { stdin: body }
    )
    writeCount(paths.reviewedPath, completed)
    return {
      action: 'self-review',
      message: `Requested 6-cycle self-review (${res?.messageId || 'sent'})`,
      reviewSentAtMs: nowMs
    }
  }

  if (mode === 'compact' || (mode === 'auto' && isCompactionDue(paths, lastReviewSentAtMs, nowMs))) {
    if (nowMs - lastReviewSentAtMs < REVIEW_GRACE_SECONDS * 1000) {
      return { action: 'skipped', message: `Waiting ${REVIEW_GRACE_SECONDS}s self-review grace period before /compact.` }
    }
    await cli(['terminal', 'send', '--environment', 'local', '--terminal', activeHandle, '--text', '/compact', '--enter'])
    writeCount(paths.compactedPath, completed)
    return { action: 'compact', message: `Sent /compact after completed check ${completed}` }
  }

  if (
    mode === 'auto' &&
    completed > 0 &&
    completed % 6 === 0 &&
    readCount(paths.reviewedPath) >= completed &&
    readCount(paths.compactedPath) < completed
  ) {
    return { action: 'skipped', message: `Waiting ${REVIEW_GRACE_SECONDS}s self-review grace period before /compact.` }
  }

  if (requested > completed && mode === 'auto') {
    return { action: 'skipped', message: `Check ${requested} is already requested (completed=${completed}).` }
  }

  const cycle = completed + 1
  const body = buildTickBody(cycle)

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
      `Scheduled backlog check ${cycle}`,
      '--body-file',
      '-'
    ],
    { stdin: body }
  )
  writeCount(paths.requestedPath, cycle)
  return {
    action: 'tick',
    message: `Dispatched backlog check ${cycle} (${res?.messageId || 'sent'})`,
    ...(discoveredHandle ? { launchedHandle: discoveredHandle } : {})
  }
}

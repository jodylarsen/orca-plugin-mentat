/**
 * `mentat.retireWorktrees`: the command-line request that plans, and with `apply` carries out, the
 * retirement of finished worker worktrees (src/worktree-retire-run.ts). Only the command line may ask
 * (`callerProblem`, as for `mentat.setSetting`): a panel or an agent session cannot make Mentat remove a
 * worktree. That check tells the command line from a panel, not a person from an agent: an agent with a shell
 * can call it too. So an apply must name the fingerprint of a dry run's plan (`planHash`), and acts only on
 * exactly that plan. One run at a time; the handler never throws.
 *
 *   orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"/abs/own/worktree"}'
 *   ... --data '{"callerPath":"...","apply":true,"planHash":"<from the dry run>","finished":["repo/name"]}'
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FactDeps } from './driver-pass-facts'
import { nodeGitRunner, type GitRunner } from './driver-git'
import { errorText } from './driver-scrub'
import { RETIRE_BUSY } from './driver-retire-due'
import { callerProblem } from './setting-change'
import { readPausedState, type CliRunner, type SupervisorPaths } from './supervisor-state'
import { DEFAULT_QUIET_MS, parseWorktrees } from './worktree-retire'
import type { WorktreeRow } from './worktree-retire'
import type { CachedPrLookup } from './driver-forge'
import { readGitView } from './worktree-retire-git'
import { checkRequest, retireDirectly, retirementProblem, runRetirement, type RetireDeps, type RetireOutcome, type RetireRequest } from './worktree-retire-run'
import { moveToQueue } from './worktree-review-move'
import { REVIEW_RECORD_DIR, checkRecordInput, ensureMarker, readReviewRecords, removeReviewRecord, writeReviewRecord } from './worktree-review-record'

export const RETIRE_HOLDS_FILE = 'retire-holds.json'

/** `ok` is false when anything failed; the complete per-worktree results are in `applied` either way. */
export type RetireAnswer = ({ ok: boolean } & RetireOutcome) | { ok: false; error: string }

export interface RetireServiceDeps {
  cli: CliRunner
  supervisorHandle?: RetireDeps['supervisorHandle']
  sessionHolds?: RetireDeps['sessionHolds']
  paths: SupervisorPaths
  /** The user's home folder; the backlog is `<home>/reports/orca-backlog.md`. */
  home?: string
  git?: GitRunner
  gitView?: RetireDeps['gitView']
  /** The forge's pull request of a branch: how a squash or rebase merge, or one into another integration branch, is known. */
  prLookup?: CachedPrLookup
  /** The base the approved project rules name for a repository; undefined for none, null when the rules cannot be read. */
  requiredBase?: (repo: string) => string | null | undefined
  realPath?: RetireDeps['realPath']
  now?: () => Date
  /** Hours a review worktree must be unchanged (the `retireReviewQuietHours` setting, read at each run). */
  quietHours?: () => number
  logError: (source: string, err: unknown) => void
}

/**
 * The stored holds: `<stateDir>/retire-holds.json` (`{"holds": ["repo/name", ...]}`) and the projects
 * paused in the panel. Throws when either cannot be read: a hold list that is not known is no list.
 */
export function readStoredHolds(paths: SupervisorPaths): string[] {
  const holds: string[] = []
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(paths.stateDir, RETIRE_HOLDS_FILE), 'utf8'))
    const list = typeof raw === 'object' && raw !== null ? (raw as { holds?: unknown }).holds : undefined
    if (!Array.isArray(list) || list.some((h) => typeof h !== 'string')) throw new Error(`${RETIRE_HOLDS_FILE} must be {"holds": ["repo/name", ...]}`)
    holds.push(...(list as string[]))
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`cannot read ${RETIRE_HOLDS_FILE}: ${err?.message ?? err}`)
  }
  const paused = readPausedState(paths)
  if (paused.error) throw new Error(paused.error)
  return [...holds, ...paused.projects]
}

/** Appends one line to the backlog, starting a new line when the file does not end with one. */
export function appendBacklogLine(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let prefix = ''
  try {
    const size = fs.statSync(file).size
    if (size > 0) {
      const fd = fs.openSync(file, 'r')
      const last = Buffer.alloc(1)
      fs.readSync(fd, last, 0, 1, size - 1)
      fs.closeSync(fd)
      prefix = last.toString() === '\n' ? '' : '\n'
    }
  } catch {
    // no file yet
  }
  fs.appendFileSync(file, `${prefix}${line}\n`)
}

/** The folder a review worktree's untracked and ignored files go to before it is removed. */
export const reviewQueueDir = (home: string): string => path.join(home, 'reports', 'orca-review-queue')

export interface ScheduledRun {
  /** False when another run was in progress, or the plan could not be made. */
  ran: boolean
  retired: number
  failures: number
  message: string
}

export type RetireHandler = ((input: unknown, context: unknown) => Promise<RetireAnswer>) & {
  /** The driver's read-only check of one session, never a batch apply. */
  retirementProblem: NonNullable<FactDeps['retirementProblem']>
  /** The driver's own retirement of one finished session's worktree; why not, or null when it was removed. Shares the one-run-at-a-time rule. */
  retireNow: NonNullable<FactDeps['retireNow']>
  /** One run of the schedule: plans review worktrees only and applies exactly that plan. No caller and no owner's list. */
  /** `stillEnabled` is asked again before the apply, so a setting turned off while the plan was made stops the run. */
  runScheduled: (stillEnabled?: () => boolean) => Promise<ScheduledRun>
}

export function createRetireService(deps: RetireServiceDeps): RetireHandler {
  let running = false
  const home = deps.home ?? os.homedir()
  const recordDir = path.join(deps.paths.stateDir, REVIEW_RECORD_DIR)
  // The driver has its own durable exitAskedTip. A CLI handoff also needs to survive a restart
  // and a lost receipt, including when the session had no driver record at the time.
  const requests = path.join(deps.paths.stateDir, 'cleanup-requests')
  const requestFile = (row: WorktreeRow, tip: string): string => {
    const key = JSON.stringify([row.id, row.instanceId, row.branch, tip])
    return path.join(requests, createHash('sha256').update(key).digest('hex'))
  }
  let lastRecordTrouble = ''
  let lastUnjudged = ''
  let lastApplyTrouble = ''
  const run: RetireDeps = {
    cli: deps.cli,
    supervisorHandle: deps.supervisorHandle,
    sessionHolds: deps.sessionHolds,
    cleanupRequested: (row, tip) => fs.statSync(requestFile(row, tip), { throwIfNoEntry: false }) !== undefined,
    claimCleanup: (row, tip) => {
      fs.mkdirSync(requests, { recursive: true, mode: 0o700 })
      // Exclusive creation is the entire write. Never repeat a request that may have reached Orca.
      const file = requestFile(row, tip)
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
      return () => fs.unlinkSync(file)
    },
    git: deps.git ?? nodeGitRunner,
    gitView: deps.gitView ?? ((git, worktreePath, repo) => readGitView(git, worktreePath, undefined, undefined, deps.prLookup, repo === undefined ? undefined : deps.requiredBase?.(repo))),
    realPath: deps.realPath ?? ((p) => fs.realpathSync.native(p)),
    readHolds: () => readStoredHolds(deps.paths),
    appendBacklog: (line) => appendBacklogLine(path.join(home, 'reports', 'orca-backlog.md'), line),
    now: deps.now ?? (() => new Date()),
    readReviewRecords: () => {
      const { records, problems } = readReviewRecords(recordDir)
      // A record that cannot be read leaves its worktree a keep; say so, once for each distinct trouble.
      const trouble = problems.join('; ')
      if (trouble !== lastRecordTrouble) {
        lastRecordTrouble = trouble
        if (trouble !== '') deps.logError('retireWorktrees', new Error(`review records: ${trouble}`))
      }
      return records
    },
    get quietMs() {
      const hours = deps.quietHours?.()
      return typeof hours === 'number' && Number.isFinite(hours) && hours >= 1 ? hours * 3600 * 1000 : DEFAULT_QUIET_MS
    },
    queueRoot: reviewQueueDir(home),
    moveOut: (move) => moveToQueue({ ...move, queueRoot: reviewQueueDir(home) }),
    removeRecord: (p) => removeReviewRecord(recordDir, p)
  }
  const handler = async (input: unknown, context: unknown): Promise<RetireAnswer> => {
    const refusal = callerProblem(context)
    if (refusal !== null) return { ok: false, error: refusal }
    if (running) return { ok: false, error: 'another retirement run is in progress; try again when it has finished' }
    running = true
    try {
      const outcome = await runRetirement(run, checkRequest(input))
      for (const a of outcome.applied) if (!a.ok || a.warning) deps.logError('retireWorktrees', new Error(`${a.worktree}: ${a.error ?? a.warning}`))
      return { ok: outcome.failures === 0, ...outcome }
    } catch (err: unknown) {
      deps.logError('retireWorktrees', err)
      return { ok: false, error: errorText(err) }
    } finally {
      running = false
    }
  }
  const scheduled: Omit<RetireRequest, 'apply' | 'planHash'> = { callerPath: '', finished: [], holds: [], allowProtected: [], reviewOnly: true }
  const runScheduled = async (stillEnabled: () => boolean = () => true): Promise<ScheduledRun> => {
    if (running) return { ran: false, retired: 0, failures: 0, message: 'another retirement run is in progress' }
    running = true
    try {
      const seen = await runRetirement(run, { ...scheduled, apply: false, planHash: '' })
      // A recorded worktree that could not be judged is not "not due": it is told, once for each distinct trouble.
      const recorded = readReviewRecords(recordDir).records
      const unjudged = seen.plan.verdicts
        .filter((v) => recorded.has(path.resolve(v.path)) && v.reasons.some((r) => UNJUDGED_CODES.includes(r.code)))
        .map((v) => `${v.repo}/${v.name}: ${v.reasons.filter((r) => UNJUDGED_CODES.includes(r.code)).map((r) => r.text).join('; ')}`)
      const trouble = unjudged.join(' | ')
      if (trouble !== lastUnjudged) {
        lastUnjudged = trouble
        if (trouble !== '') deps.logError('retireWorktrees', new Error(`recorded review worktrees that could not be judged: ${trouble}`))
      }
      if (!seen.plan.verdicts.some((v) => v.verdict === 'retire')) lastApplyTrouble = ''
      if (!seen.plan.verdicts.some((v) => v.verdict === 'retire')) return { ran: true, retired: 0, failures: 0, message: unjudged.length ? `no review worktree is due; ${unjudged.length} could not be judged (see errors.jsonl)` : 'no review worktree is due' }
      if (!stillEnabled()) return { ran: false, retired: 0, failures: 0, message: 'the schedule was turned off while the plan was made; nothing was changed' }
      // Only its own dry run's plan: anything that changed since makes the hash differ and the apply is refused.
      const outcome = await runRetirement(run, { ...scheduled, apply: true, planHash: seen.planHash })
      // The same failure of the same worktree is told once, not at every hourly run.
      const failed = outcome.applied.filter((a) => !a.ok || a.warning).map((a) => `${a.worktree}: ${a.error ?? a.warning}`)
      const failedNow = failed.join(' | ')
      if (failedNow !== lastApplyTrouble) {
        lastApplyTrouble = failedNow
        for (const line of failed) deps.logError('retireWorktrees', new Error(line))
      }
      const retired = outcome.applied.filter((a) => a.removed === true && !a.worktree.startsWith('orphan ')).length
      return { ran: true, retired, failures: outcome.failures, message: outcome.report }
    } catch (err: unknown) {
      deps.logError('retireWorktrees', err)
      return { ran: false, retired: 0, failures: 0, message: errorText(err) }
    } finally {
      running = false
    }
  }
  const checkSession: RetireHandler['retirementProblem'] = async (who, branch, tip) => {
    if (running) return 'another retirement run is in progress'
    const problem = await retirementProblem(run, who, branch, tip)
    return running ? 'another retirement run is in progress' : problem
  }
  const retireNow: RetireHandler['retireNow'] = async (who, branch, tip, stillAllowed) => {
    if (running) return RETIRE_BUSY
    running = true
    try {
      return await retireDirectly(run, who, branch, tip, stillAllowed)
    } catch (err: unknown) {
      deps.logError('retireWorktrees', err)
      return errorText(err)
    } finally {
      running = false
    }
  }
  return Object.assign(handler, { runScheduled, retirementProblem: checkSession, retireNow })
}

export type RecordAnswer = { ok: true; file: string } | { ok: false; error: string }

/**
 * `mentat.recordReviewWorktree`: what a launcher calls right after it made a worktree for a review. The
 * record is the only thing that makes a detached worktree a review worktree for `mentat.retireWorktrees`.
 * It is written only for a worktree Orca lists, that is detached (no branch of work to lose), whose HEAD
 * is the commit named; the command line only. A record is a claim, not a permission: every check of the
 * retirement still applies when it is judged.
 */
const UNJUDGED_CODES: readonly string[] = ['git-unread', 'origin-unknown', 'tree-unknown', 'unmovable', 'unpreserved-unknown', 'quiet-unknown', 'not-review']

export function createRecordService(deps: Pick<RetireServiceDeps, 'cli' | 'paths' | 'git' | 'realPath' | 'now' | 'logError'>): (input: unknown, context: unknown) => Promise<RecordAnswer> {
  const recordDir = path.join(deps.paths.stateDir, REVIEW_RECORD_DIR)
  const git = deps.git ?? nodeGitRunner
  const canon = deps.realPath ?? ((p: string) => fs.realpathSync.native(p))
  return async (input, context) => {
    const refusal = callerProblem(context)
    if (refusal !== null) return { ok: false, error: refusal }
    try {
      const req = checkRecordInput(input)
      const real = canon(req.worktreePath)
      // A listed row whose folder is gone must not stop the request for another one.
      const sameFolder = (p: string): boolean => {
        try {
          return canon(p) === real
        } catch {
          return false
        }
      }
      const listed = parseWorktrees(await deps.cli(['worktree', 'ps', '--limit', '2000'])).find((w) => sameFolder(w.path))
      if (listed === undefined) return { ok: false, error: 'Orca lists no worktree at that path' }
      if (listed.kind !== 'git' || listed.isMain || listed.branch !== '') return { ok: false, error: 'only a detached worktree that is not a main checkout can be a review worktree' }
      // Detached means git says so, whatever Orca listed: `symbolic-ref -q HEAD` exits 1 with no output for a detached HEAD.
      const attached = await git(real, ['symbolic-ref', '-q', 'HEAD'], { timeoutMs: 30_000 })
      if (!(attached.code === 1 && attached.stdout.trim() === '')) return { ok: false, error: 'git says HEAD of that worktree is on a branch, or could not be read: only a detached worktree can be a review worktree' }
      const head = await git(real, ['rev-parse', '--verify', 'HEAD'], { timeoutMs: 30_000 })
      if (head.code !== 0 || head.stdout.trim() !== req.head) return { ok: false, error: 'HEAD of that worktree is not the commit named in head' }
      const gitDir = await git(real, ['rev-parse', '--absolute-git-dir'], { timeoutMs: 30_000 })
      if (gitDir.code !== 0 || gitDir.stdout.trim() === '') return { ok: false, error: 'the git folder of that worktree could not be read' }
      const file = writeReviewRecord(recordDir, { ...req, worktreePath: real, gitDir: gitDir.stdout.trim(), marker: ensureMarker(gitDir.stdout.trim()) }, (deps.now ?? (() => new Date()))().getTime())
      return { ok: true, file }
    } catch (err: unknown) {
      deps.logError('recordReviewWorktree', err)
      return { ok: false, error: errorText(err) }
    }
  }
}

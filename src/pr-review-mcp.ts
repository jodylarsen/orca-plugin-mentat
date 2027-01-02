/**
 * The `mentat` MCP server: the review tool as two tools an agent calls from inside its session.
 * `review_work` starts a review of committed work (or of an open pull request) as a detached
 * process and returns at once; `review_result` says whether it is done and what it found.
 *
 * MCP over stdio, written by hand: JSON-RPC 2.0, one JSON message per line. This file is the
 * logic, with every outside effect behind `McpIo` (the clock, the process start, the liveness
 * test); pr-review-mcp-cli.ts is the entry that reads standard input.
 *
 * A run lives in `<stateDir>/pr-review/mcp-runs/<run_id>/` (owner only): `run.json` (what was
 * started), `context.txt`, `output.log` (everything the review printed), `result.json` (written
 * by the review tool, `--result-file`, with the reviewers' answers of this run in it) and
 * `result.json.alive` (rewritten by it while it runs), `result.json.done` (written by it when it ends, right before
 * the result) and `result.json.head` (the commit, written by it right before the reviewers start). `review_result` works from that folder
 * alone, so a run outlives the server that started it, and what it returns is this run's own:
 * the folder the tool keeps its verdict in is shared by every run on the same head.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports otherwise.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { renameWithRetry, repoPath, workBaseProblem } from './pr-review.ts'
import { runGit, toplevel } from './pr-review-git.ts'
import { HEARTBEAT_MS, isReviewMode, lastHeartbeat, readResultFile, secretReason, type ResultAnswer, type ResultVerdict, type ReviewMode, type ReviewScopeKind } from './pr-review-result.ts'
import { originUrl, ownerRepoOf, repositoryIdOf } from './pr-review-work-git.ts'
import { TaskRefused } from './task-store.ts'
import type { ToolDefinition, ToolGroup } from './tool-group.ts'

export const MCP_SERVER_NAME = 'mentat'
export const MCP_SERVER_VERSION = '1.0.0'
/** Protocol revisions that open with an `initialize` handshake, newest first. */
export const HANDSHAKE_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
/** Protocol revisions without a handshake: every request names its version in `_meta`, and `server/discover` lists them. */
export const STATELESS_VERSIONS: readonly string[] = ['2026-07-28']
export const SUPPORTED_VERSIONS: readonly string[] = [...STATELESS_VERSIONS, ...HANDSHAKE_VERSIONS]
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
/** Results that revision calls cacheable: each must carry `ttlMs` and `cacheScope`, or a strict client refuses the server. */
const CACHEABLE_METHODS = ['server/discover', 'tools/list']
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'
const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'

export const MCP_RUNS_FOLDER = 'mcp-runs'
export const RUN_ID_RE = /^[0-9a-f]{32}$/
export const MAX_CONTEXT_CHARS = 4000
export const MAX_WAIT_SECONDS = 50
/** Reviews one server may have running at once. */
export const MAX_ACTIVE_RUNS = 4
export const RUN_KEEP_MS = 7 * 24 * 60 * 60 * 1000
/** Characters of one reviewer's answer returned by `review_result`. */
export const MAX_ANSWER_CHARS = 20_000
/** A run whose process exists but has not said it is alive for this long is taken for gone: the process id belongs to another program by now. */
export const STALE_MS = 10 * 60 * 1000
const POLL_MS = 1000
const MAX_PATH_CHARS = 4096
const MAX_PR_NUMBER = 1_000_000_000
const LOG_TAIL_CHARS = 1500
/** Bytes of one line of input. A longer one is dropped and answered with an error; the server reads on. */
export const MAX_LINE_BYTES = 1024 * 1024

const RUN_FILE = 'run.json'
const CONTEXT_FILE = 'context.txt'
const LOG_FILE = 'output.log'
export const RESULT_FILE = 'result.json'

export interface InspectedRepo {
  top: string
  origin: string | null
  /** The repository of `origin` with its forge (`repositoryIdOf`), or null when the URL has no such shape. */
  repository?: string | null
}

export interface McpIo {
  /** The state folder of Mentat: the folder that holds `pr-review.json`. */
  stateDir: string
  /** The settings file handed on to the review tool as `--config`. */
  configPath: string
  now: () => number
  sleep: (ms: number) => Promise<void>
  /** 128 random bits in lowercase hex. */
  newRunId: () => string
  /** Start the review tool with these arguments, detached, its output appended to `logFile`. Returns its process id; throws when it cannot start. */
  startReview: (args: string[], logFile: string, mayPublish: boolean) => number
  mayPublish?: (root: string) => Promise<boolean>
  isProcessAlive: (pid: number) => boolean
  /**
   * The top folder of the work tree `dir` lies in, and `OWNER/REPO` of its `origin` (null when the
   * URL has no such shape). Null when `dir` is in no work tree or git cannot say. Reads with the
   * hardened git only: the folder is written by the agent that calls.
   */
  inspectRepo: (dir: string) => Promise<InspectedRepo | null>
  /** A diagnostic line. Never standard output: that carries protocol messages only. */
  log: (line: string) => void
  /** The tools offered beside the review tools (docs/tasks.md, docs/tickets-and-prs.md); none outside an Orca session. */
  groups?: readonly ToolGroup[]
  /** Told the name the calling agent tool gave itself at `initialize`. */
  onClient?: (name: string) => void
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

export type { ToolDefinition }

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: 'review_work',
    title: 'Start a review of committed work',
    // Writes a run folder and starts the reviewers, which reach their models; PR reviews also publish phase 1 Medium issues and link them.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'Start an independent adversarial review of committed work by several reviewer models. Commit first. PR reviews can create issues for phase 1 Medium findings and link them in a PR comment. ' +
      'Returns at once with { run_id, status: "started" }; call review_result with the run_id until it is done (a review takes minutes). ' +
      'A second review of a work tree is refused while one is running, whichever of its folders is named. A run is kept for 7 days.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_dir: { type: 'string', description: 'The absolute path of the worktree whose committed work is reviewed.' },
        base: { type: 'string', description: 'The ref the work is measured against: a branch, tag or commit id. Left out: the default branch of the repository on origin. Set it when the work is stacked on another branch.' },
        pr: {
          type: 'object',
          description: 'Review an open pull request on the forge instead. That review waits for CI first, and reviews the head the forge has, which is the head of repo_dir only after a push. repo must be the repository that origin of repo_dir names.',
          properties: { repo: { type: 'string', description: 'OWNER/REPO' }, number: { type: 'integer', minimum: 1 } },
          required: ['repo', 'number'],
          additionalProperties: false
        },
        context: { type: 'string', maxLength: MAX_CONTEXT_CHARS, description: 'What the change is for and what was tested, as facts: the ticket, the completion criteria, the commands run and what they printed. The reviewers read it as data.' },
        for_pr: { type: 'integer', minimum: 1, description: "Only for a review of committed work (no pr): the number of the open pull request of this branch. When the forge confirms that the pull request is open, that its head is the commit reviewed, that CI on it passed or it has none, and that the review started at the merge base of the pull request's base and that head, the verdict is also recorded for the pull request, so the supervisor and the driver find it and the rounds are counted together. Otherwise the review stands as a local one and the output says why. A pull request that has already had all its whole rounds, or all its delta reviews, stops the review before it starts, as it would a review of the pull request." },
        delta_after_cap: { type: 'boolean', description: 'True only when the owner has allowed one more review of this work, after a result said that the delta reviews of the review process are used up. It lets one head through. Never set it by yourself.' }
      },
      required: ['repo_dir'],
      additionalProperties: false
    }
  },
  {
    name: 'review_result',
    title: 'Result of a review',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'The state of a review started with review_work: { status: "running" }, or { status: "done", verdict, round, next, head, base, base_ref, from_head, scope, answers, detail }. ' +
      'verdict is clean, findings, error, ci-failed or cannot-run; only clean means reviewed, and only for the commit in head, measured from the commit in base: compare head with git rev-parse HEAD before calling anything reviewed. ' +
      'For a pull request, head is the head the forge had. scope is whole or delta; from_head is the earlier reviewed head of a delta review, else null. ' +
      'next is the step the owner\'s review process asks for: follow it. answers holds each reviewer\'s text. detail gives the reason for error, ci-failed and cannot-run, and names an answer that was withheld.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', pattern: '^[0-9a-f]{32}$', description: 'The run_id review_work returned.' },
        wait_seconds: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SECONDS, default: 0, description: 'Wait up to this many seconds for the review to finish before answering.' }
      },
      required: ['run_id'],
      additionalProperties: false
    }
  }
]

const REVIEW_INSTRUCTIONS =
  'Reviews of committed work by several reviewer models. Call review_work with the absolute path of the worktree, then review_result with the run_id until status is "done". ' +
  'Follow the "next" line of the result: it is the review process the owner set.'

/** A call that is refused: the reason is what the agent reads. */
export class Refused extends Error {}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

function onlyKeys(args: Record<string, unknown>, allowed: readonly string[], tool: string): void {
  const extra = Object.keys(args).find((k) => !allowed.includes(k))
  if (extra !== undefined) throw new Refused(`${tool} has no argument ${JSON.stringify(extra.slice(0, 60))}; it takes ${allowed.join(', ')}`)
}

export interface ReviewWorkRequest {
  repoDir: string
  base?: string
  pr?: { repo: string; number: number }
  context?: string
  /** The owner allowed one more delta review past the cap of the review process. */
  deltaAfterCap?: boolean
  /** The open pull request a review of committed work is also recorded for, when the forge confirms it. */
  forPr?: number
}

/** Check the arguments of `review_work`. Throws `Refused` with the reason. Touches the file system only to see that `repo_dir` is a folder. */
export function checkReviewWork(args: Record<string, unknown>): ReviewWorkRequest {
  onlyKeys(args, ['repo_dir', 'base', 'pr', 'context', 'delta_after_cap', 'for_pr'], 'review_work')
  const dir = args.repo_dir
  if (typeof dir !== 'string' || !dir) throw new Refused('repo_dir is required: the absolute path of the worktree')
  if (dir.length > MAX_PATH_CHARS || dir.includes('\0')) throw new Refused('repo_dir is not a usable path')
  if (!path.isAbsolute(dir)) throw new Refused('repo_dir must be an absolute path')
  let isDir = false
  try {
    isDir = fs.statSync(dir).isDirectory()
  } catch {
    // reported below
  }
  if (!isDir) throw new Refused(`repo_dir ${JSON.stringify(dir)} is not a folder on this machine`)
  const out: ReviewWorkRequest = { repoDir: dir }

  if (args.pr !== undefined) {
    const pr = args.pr
    if (!isRecord(pr)) throw new Refused('pr must be an object { "repo": "OWNER/REPO", "number": N }')
    onlyKeys(pr, ['repo', 'number'], 'pr of review_work')
    try {
      if (typeof pr.repo !== 'string' || pr.repo.startsWith('-')) throw new Error('not a repository name')
      repoPath(pr.repo)
    } catch {
      throw new Refused('pr.repo must look like OWNER/REPO')
    }
    if (!Number.isInteger(pr.number) || (pr.number as number) <= 0 || (pr.number as number) > MAX_PR_NUMBER) throw new Refused('pr.number must be a positive whole number')
    out.pr = { repo: pr.repo as string, number: pr.number as number }
  }
  if (args.base !== undefined) {
    if (out.pr) throw new Refused('base does not apply with pr: a pull request has its own base')
    if (typeof args.base !== 'string') throw new Refused('base must be text: a branch, tag or commit id')
    const problem = workBaseProblem(args.base)
    if (problem) throw new Refused(`base: ${problem}`)
    out.base = args.base
  }
  if (args.context !== undefined) {
    if (typeof args.context !== 'string') throw new Refused('context must be text')
    if (args.context.length > MAX_CONTEXT_CHARS) throw new Refused(`context is ${args.context.length} characters; at most ${MAX_CONTEXT_CHARS} are taken`)
    if (args.context.trim()) out.context = args.context
  }
  if (args.for_pr !== undefined) {
    if (out.pr) throw new Refused('for_pr does not apply with pr: that review is already of the pull request')
    if (!Number.isInteger(args.for_pr) || (args.for_pr as number) <= 0 || (args.for_pr as number) > MAX_PR_NUMBER) throw new Refused('for_pr must be a positive whole number')
    out.forPr = args.for_pr as number
  }
  if (args.delta_after_cap !== undefined) {
    if (typeof args.delta_after_cap !== 'boolean') throw new Refused('delta_after_cap must be true or false')
    if (args.delta_after_cap) out.deltaAfterCap = true
  }
  return out
}

export function checkReviewResult(args: Record<string, unknown>): { runId: string; waitSeconds: number } {
  onlyKeys(args, ['run_id', 'wait_seconds'], 'review_result')
  if (typeof args.run_id !== 'string' || !RUN_ID_RE.test(args.run_id)) throw new Refused('run_id must be the 32 hexadecimal characters review_work returned')
  const wait = args.wait_seconds ?? 0
  if (typeof wait !== 'number' || !Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT_SECONDS) throw new Refused(`wait_seconds must be a whole number from 0 to ${MAX_WAIT_SECONDS}`)
  return { runId: args.run_id, waitSeconds: wait }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export interface RunRecord {
  runId: string
  /** The top folder of the work tree under review, links resolved: what "the same work tree" is told by, whichever folder of it was named. */
  repoDir: string
  pid: number
  startedAt: number
  /** What it was started to review. Missing in the runs of older versions: then it is not known whose `repository` is. */
  mode?: ReviewMode
  /**
   * The repository `origin` named when a review of committed work was started (`InspectedRepo.repository`). Missing when it
   * named none that can be told, in the runs of older versions, and for a pull request: that one is read from the forge of
   * the settings, which can be another than origin's, and the run writes into its result which it was.
   */
  repository?: string
}

export const runsRoot = (stateDir: string): string => path.join(stateDir, 'pr-review', MCP_RUNS_FOLDER)

function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700)
}

function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  renameWithRetry(tmp, file)
}

export function readRun(runDir: string): RunRecord | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(runDir, RUN_FILE), 'utf8'))
    if (!isRecord(raw) || typeof raw.runId !== 'string' || typeof raw.repoDir !== 'string' || !Number.isInteger(raw.pid) || (raw.pid as number) <= 0 || typeof raw.startedAt !== 'number') return null
    return { runId: raw.runId, repoDir: raw.repoDir, pid: raw.pid as number, startedAt: raw.startedAt, ...(isReviewMode(raw.mode) ? { mode: raw.mode } : {}), ...(typeof raw.repository === 'string' ? { repository: raw.repository } : {}) }
  } catch {
    return null
  }
}

const realPath = (p: string): string => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

type Liveness = 'running' | 'gone' | 'silent'

/**
 * Whether the process of a run that has left no result still works on it. Its process id says so
 * only while the process is the review: when the id is gone, so is the run; when it exists, the
 * run must also have said it is alive (`result.json.alive`, or have started) within `STALE_MS`,
 * because an id is given to another program once its process has ended. `silent` is that case.
 */
function liveness(io: McpIo, runDir: string, run: RunRecord): Liveness {
  if (!io.isProcessAlive(run.pid)) return 'gone'
  const said = lastHeartbeat(path.join(runDir, RESULT_FILE)) ?? run.startedAt
  return io.now() - said <= STALE_MS ? 'running' : 'silent'
}

/** Remove the folders of runs started more than `RUN_KEEP_MS` ago. Only folders named like a run id are touched. */
export function removeOldRuns(io: McpIo): string[] {
  const root = runsRoot(io.stateDir)
  const removed: string[] = []
  let entries: string[] = []
  try {
    entries = fs.readdirSync(root)
  } catch {
    return removed
  }
  for (const entry of entries) {
    if (!RUN_ID_RE.test(entry)) continue
    const dir = path.join(root, entry)
    try {
      const started = readRun(dir)?.startedAt ?? fs.lstatSync(dir).mtimeMs
      if (io.now() - started <= RUN_KEEP_MS) continue
      fs.rmSync(dir, { recursive: true, force: true })
      removed.push(entry)
    } catch (err) {
      io.log(`could not remove the old run ${entry}: ${(err as Error).message}`)
    }
  }
  return removed
}

/** The run that is reviewing `repoDir` now, if any: started by any server, told from its folder. */
function runningFor(io: McpIo, repoDir: string): string | null {
  const root = runsRoot(io.stateDir)
  let entries: string[] = []
  try {
    entries = fs.readdirSync(root)
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!RUN_ID_RE.test(entry)) continue
    const dir = path.join(root, entry)
    const run = readRun(dir)
    if (!run || run.repoDir !== repoDir || fs.existsSync(path.join(dir, RESULT_FILE))) continue
    if (liveness(io, dir, run) === 'running') return entry
  }
  return null
}

/** Start the review of one checked request. `started` holds the run ids this server has started. */
async function startRun(io: McpIo, started: Set<string>, request: ReviewWorkRequest): Promise<{ run_id: string; status: 'started' }> {
  removeOldRuns(io)
  let seen: Awaited<ReturnType<McpIo['inspectRepo']>> = null
  try {
    seen = await io.inspectRepo(request.repoDir)
  } catch (err) {
    io.log(`could not read the work tree of ${request.repoDir}: ${(err as Error)?.message || err}`)
  }
  // Without the top folder two folders of one work tree cannot be told to be the same: start nothing.
  if (!seen) throw new Refused(`repo_dir ${JSON.stringify(request.repoDir)} is not inside a git work tree, or git could not say which one, so there is nothing to review there`)
  if (request.pr) {
    // The pull request reviewed must be of the repository the agent works in: its own folder says which that is.
    if (!seen.origin) throw new Refused('pr needs a repo_dir whose origin names the repository as OWNER/REPO, and this one has no such origin. Review the committed work without pr.')
    if (seen.origin.toLowerCase() !== request.pr.repo.toLowerCase()) throw new Refused(`pr.repo must be the repository of repo_dir, which is ${seen.origin} by its origin. A pull request of another repository is not reviewed from here.`)
  }
  // From here to the written run record nothing is awaited, so two calls on one server cannot both pass the check.
  const repoDir = realPath(seen.top)
  const mayPublish = !!request.pr && !!io.mayPublish && await io.mayPublish(repoDir)
  const busy = runningFor(io, repoDir)
  if (busy) throw new Refused(`a review of this work tree is already running (run_id ${busy}). Call review_result with that run_id; start no second one.`)
  const root = runsRoot(io.stateDir)
  for (const id of [...started]) {
    const dir = path.join(root, id)
    const run = readRun(dir)
    if (!run || fs.existsSync(path.join(dir, RESULT_FILE)) || liveness(io, dir, run) !== 'running') started.delete(id)
  }
  if (started.size >= MAX_ACTIVE_RUNS) throw new Refused(`${started.size} reviews started from this session are still running, which is the most at once. Wait for one to finish (review_result), then start this one.`)

  const runId = io.newRunId()
  if (!RUN_ID_RE.test(runId)) throw new Error('the run id is not 32 hexadecimal characters')
  privateDir(root)
  const runDir = path.join(root, runId)
  fs.mkdirSync(runDir, { mode: 0o700 }) // fails if it exists: an id is never used twice
  const resultFile = path.join(runDir, RESULT_FILE)
  const args = request.pr ? [request.pr.repo, String(request.pr.number), '--auto-delta', '--repo-dir', request.repoDir] : ['--work', '--repo-dir', request.repoDir, ...(request.base ? ['--base', request.base] : [])]
  if (request.deltaAfterCap) args.push('--delta-after-cap')
  if (request.forPr !== undefined) args.push('--for-pr', String(request.forPr))
  if (request.context) {
    const contextFile = path.join(runDir, CONTEXT_FILE)
    fs.writeFileSync(contextFile, request.context, { mode: 0o600 })
    args.push('--context', contextFile)
  }
  args.push('--config', io.configPath, '--result-file', resultFile)
  let pid: number
  try {
    pid = io.startReview(args, path.join(runDir, LOG_FILE), mayPublish)
  } catch (err) {
    fs.rmSync(runDir, { recursive: true, force: true })
    throw new Refused(`the review could not be started: ${(err as Error).message}`)
  }
  const run: RunRecord = { runId, repoDir, pid, startedAt: io.now(), mode: request.pr ? 'pr' : 'work', ...(seen.repository && !request.pr ? { repository: seen.repository } : {}) }
  writePrivate(path.join(runDir, RUN_FILE), JSON.stringify(run, null, 2) + '\n')
  started.add(runId)
  return { run_id: runId, status: 'started' }
}

export interface ReviewAnswer {
  reviewer: string
  verdict: string
  text: string
}

export type ReviewResultAnswer =
  | { status: 'running' }
  | {
      status: 'done'
      verdict: ResultVerdict
      round: number | null
      next: string | null
      /** The commit that was reviewed; null when nothing was. For a pull request, the head the forge had. */
      head: string | null
      /** The commit the review is measured from: the merge base in work mode, the base commit of a pull request. */
      base: string | null
      base_ref: string | null
      /** The earlier reviewed head of a delta review; null for a whole review. */
      from_head: string | null
      scope: ReviewScopeKind | null
      answers: ReviewAnswer[]
      detail: string | null
    }

/**
 * One reviewer's answer of this run as the agent gets it: cut to `MAX_ANSWER_CHARS` with a line
 * that says so, and withheld when it holds what looks like a secret. The review tool withheld it
 * already when it matched (it also knows the forge token); the rules are applied again here, to
 * what is about to leave. The note, if any, goes into `detail`.
 */
function answerForAgent(answer: ResultAnswer, resultFile: string): { answer: ReviewAnswer; note: string | null } {
  const reason = answer.withheld ?? secretReason(answer.text)
  if (reason) {
    const note = `The answer of ${answer.reviewer} is withheld: ${reason}. Its verdict (${answer.verdict}) stands as it was classified; the owner can read the answer in the run folder.`
    return { answer: { reviewer: answer.reviewer, verdict: answer.verdict, text: '(withheld: see detail)' }, note }
  }
  const { text } = answer
  const cut = text.length <= MAX_ANSWER_CHARS ? text : `${text.slice(0, MAX_ANSWER_CHARS)}\n[cut here by review_result: ${text.length - MAX_ANSWER_CHARS} more characters are not shown. The whole answer is in ${resultFile}]`
  return { answer: { reviewer: answer.reviewer, verdict: answer.verdict, text: cut }, note: null }
}

function logTail(runDir: string): string {
  try {
    const text = fs.readFileSync(path.join(runDir, LOG_FILE), 'utf8').trim()
    if (!text) return ''
    // The output holds what the reviewers answered: the same rules as for an answer, on the whole of it, before any of it leaves.
    const reason = secretReason(text)
    return reason ? ` The end of its output is withheld: ${reason}.` : ` The end of its output: ${text.slice(-LOG_TAIL_CHARS)}`
  } catch {
    return ''
  }
}

const cannotRun = (detail: string): ReviewResultAnswer => ({ status: 'done', verdict: 'cannot-run', round: null, next: null, head: null, base: null, base_ref: null, from_head: null, scope: null, answers: [], detail })

/** The state of one run, read from its folder. Null while the review still works on it. */
function finished(io: McpIo, runDir: string, wentSilent: boolean): ReviewResultAnswer | null {
  const resultFile = path.join(runDir, RESULT_FILE)
  const result = readResultFile(resultFile)
  if (result.ok) {
    const r = result.result
    // The answers are those the run itself left in its result, never those of the folder it shares with later runs on the same head.
    const shown = r.answers.map((a) => answerForAgent(a, resultFile))
    const detail = [r.detail, ...shown.map((a) => a.note)].filter((t): t is string => !!t).join(' ') || null
    return { status: 'done', verdict: r.verdict, round: r.round, next: r.next, head: r.head, base: r.base, base_ref: r.baseRef, from_head: r.fromHead, scope: r.scope, answers: shown.map((a) => a.answer), detail }
  }
  if (!result.missing) return cannotRun(`the review ended, but its result cannot be used: ${result.error}.`)
  const run = readRun(runDir)
  if (!run) return cannotRun('the review process ended without a result: its run folder holds no record of a started process.')
  const state = liveness(io, runDir, run)
  if (state === 'running' || (state === 'silent' && !wentSilent)) return null
  // The process may have written its result and ended between the two looks.
  const again = readResultFile(path.join(runDir, RESULT_FILE))
  if (again.ok || !again.missing) return finished(io, runDir, wentSilent)
  return cannotRun(`the review process ended without a result (it was stopped or it broke), so nothing was reviewed. Start the review again.${logTail(runDir)}`)
}

async function reviewResult(io: McpIo, runId: string, waitSeconds: number): Promise<ReviewResultAnswer> {
  const runDir = path.join(runsRoot(io.stateDir), runId)
  if (!fs.existsSync(runDir)) throw new Refused(`no review with run_id ${runId} is on record here. Runs are kept for 7 days; start a new one with review_work.`)
  const deadline = io.now() + waitSeconds * 1000
  let silentChecks = 0
  for (;;) {
    const answer = finished(io, runDir, silentChecks > 0)
    if (answer) return answer
    const run = readRun(runDir)
    if (run && liveness(io, runDir, run) === 'silent') {
      // A machine that slept leaves the run silent for a moment after it wakes: give it time for one more sign of life, once.
      silentChecks++
      await io.sleep(2 * HEARTBEAT_MS)
      continue
    }
    const left = deadline - io.now()
    if (left <= 0) return { status: 'running' }
    await io.sleep(Math.min(POLL_MS, left))
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC
// ---------------------------------------------------------------------------

export const RPC = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603, unsupportedVersion: -32022 } as const

type RpcId = string | number | null

class RpcError extends Error {
  code: number
  data?: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.code = code
    if (data !== undefined) this.data = data
  }
}

const errorLine = (id: RpcId, code: number, message: string, data?: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })

const toolText = (value: unknown, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) })

export interface McpServer {
  /** Handle one line of input. The line to write back, or null for a notification and for a response. */
  handleLine: (line: string) => Promise<string | null>
  /** The line to write back for a line of input that was dropped because it was longer than `MAX_LINE_BYTES`. */
  tooLongLine: () => string
}

/**
 * Cuts a stream of bytes into lines without ever holding more than `maxBytes` of one: a line
 * that grows past the limit is dropped up to its end, `onTooLong` is called once for it, and the
 * lines after it are read as usual. Returns what to call with each chunk, and at the end of input.
 */
export function createLineReader(maxBytes: number, onLine: (line: string) => void, onTooLong: () => void): { push: (chunk: Uint8Array) => void; end: () => void } {
  let parts: Uint8Array[] = []
  let held = 0
  let dropping = false
  const emit = () => {
    const line = Buffer.concat(parts, held).toString('utf8').replace(/\r$/, '')
    parts = []
    held = 0
    onLine(line)
  }
  const push = (chunk: Uint8Array) => {
    let from = 0
    while (from < chunk.length) {
      const nl = chunk.indexOf(0x0a, from)
      const end = nl < 0 ? chunk.length : nl
      if (!dropping) {
        if (held + (end - from) > maxBytes) {
          dropping = true
          parts = []
          held = 0
          onTooLong()
        } else if (end > from) {
          parts.push(chunk.subarray(from, end))
          held += end - from
        }
      }
      if (nl < 0) return
      if (dropping) dropping = false
      else emit()
      from = nl + 1
    }
  }
  return {
    push,
    end: () => {
      if (!dropping && held > 0) emit()
    }
  }
}

export function createMcpServer(io: McpIo): McpServer {
  const started = new Set<string>()
  try {
    removeOldRuns(io)
  } catch (err) {
    io.log(`could not clear old runs: ${(err as Error).message}`)
  }

  const groups = io.groups ?? []
  const instructions = (): string => [REVIEW_INSTRUCTIONS, ...groups.flatMap((g) => g.instructions ?? [])].join(' ')

  async function callTool(params: Record<string, unknown>): Promise<unknown> {
    const { name } = params
    if (typeof name !== 'string') throw new RpcError(RPC.invalidParams, 'tools/call needs the name of a tool')
    const group = groups.find((g) => g.definitions.some((t) => t.name === name))
    if (!group && !TOOLS.some((t) => t.name === name)) throw new RpcError(RPC.invalidParams, `Unknown tool: ${name.slice(0, 80)}`)
    const args = params.arguments ?? {}
    if (!isRecord(args)) throw new RpcError(RPC.invalidParams, 'the arguments of a tool call must be an object')
    try {
      if (group) return toolText(await group.call(name, args))
      if (name === 'review_work') return toolText(await startRun(io, started, checkReviewWork(args)))
      const { runId, waitSeconds } = checkReviewResult(args)
      return toolText(await reviewResult(io, runId, waitSeconds))
    } catch (err) {
      if (err instanceof Refused || err instanceof TaskRefused) return toolText(err.message, true)
      throw err
    }
  }

  /** The client names itself at `initialize` (stateful protocol) or in the `_meta` of every request (stateless). */
  function noteClient(params: Record<string, unknown>): void {
    const meta = isRecord(params._meta) ? params._meta[META_CLIENT_INFO] : undefined
    const info = isRecord(params.clientInfo) ? params.clientInfo : isRecord(meta) ? meta : null
    if (info && typeof info.name === 'string' && info.name) io.onClient?.(info.name)
  }

  async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    noteClient(params)
    switch (method) {
      case 'initialize': {
        const asked = params.protocolVersion
        const protocolVersion = typeof asked === 'string' && HANDSHAKE_VERSIONS.includes(asked) ? asked : HANDSHAKE_VERSIONS[0]
        return { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, instructions: instructions() }
      }
      case 'server/discover':
        return { supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, _meta: { [META_SERVER_INFO]: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION } }, instructions: instructions() }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: [...TOOLS, ...groups.flatMap((g) => g.definitions)] }
      case 'tools/call':
        return callTool(params)
      default:
        throw new RpcError(RPC.methodNotFound, `Method not found: ${method.slice(0, 80)}`)
    }
  }

  async function handleLine(line: string): Promise<string | null> {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return errorLine(null, RPC.parse, 'Parse error: the line is not JSON')
    }
    if (!isRecord(message) || message.jsonrpc !== '2.0') return errorLine(null, RPC.invalidRequest, 'Invalid request: expected one JSON-RPC 2.0 message object per line')
    if (!('method' in message)) return null // a response: this server sends no request, so there is nothing to match it to
    const hasId = 'id' in message
    const id = message.id
    if (hasId && typeof id !== 'string' && typeof id !== 'number') return errorLine(null, RPC.invalidRequest, 'Invalid request: id must be a string or a number')
    const { method } = message
    if (typeof method !== 'string') return hasId ? errorLine(id as RpcId, RPC.invalidRequest, 'Invalid request: method must be a string') : null
    if (!hasId) return null // a notification (notifications/initialized, notifications/cancelled, ...): never answered
    const params = message.params ?? {}
    try {
      if (!isRecord(params)) throw new RpcError(RPC.invalidParams, 'params must be an object')
      // A request of a revision without a handshake names its version; one of a handshake revision names none.
      const meta = isRecord(params._meta) ? params._meta[META_VERSION] : undefined
      if (meta !== undefined && (typeof meta !== 'string' || !SUPPORTED_VERSIONS.includes(meta))) {
        throw new RpcError(RPC.unsupportedVersion, 'Unsupported protocol version', { supported: SUPPORTED_VERSIONS, requested: meta })
      }
      const result = await dispatch(method, params)
      const stateless = typeof meta === 'string' && STATELESS_VERSIONS.includes(meta)
      if (!stateless && method !== 'server/discover') return JSON.stringify({ jsonrpc: '2.0', id, result })
      // The revision without a handshake requires a cache hint on these two results. Nothing is to be
      // cached: the answer is cheap, and a newer Mentat may list other versions and tools.
      const cache = CACHEABLE_METHODS.includes(method) ? { ttlMs: 0, cacheScope: 'private' } : {}
      return JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...cache, ...(result as object) } })
    } catch (err) {
      if (err instanceof RpcError) return errorLine(id as RpcId, err.code, err.message, err.data)
      io.log(`${method} failed: ${(err as Error)?.stack || err}`)
      return errorLine(id as RpcId, RPC.internal, 'Internal error; see the standard error output of the mentat MCP server')
    }
  }

  return { handleLine, tooLongLine: () => errorLine(null, RPC.invalidRequest, `Invalid request: a message line may be at most ${MAX_LINE_BYTES} bytes; a longer one was dropped`) }
}

// ---------------------------------------------------------------------------
// The real process side
// ---------------------------------------------------------------------------

/** `McpIo.inspectRepo` on the real repository: the hardened git of pr-review-git.ts, and the configuration file read as text. `apiUrl` is that of `repositoryIdOf`. */
export async function inspectRepo(dir: string, apiUrl: () => string = () => ''): Promise<InspectedRepo | null> {
  let top: string
  try {
    top = await toplevel(dir)
  } catch {
    return null
  }
  const url = (await originUrl(runGit, top)) ?? ''
  return { top, origin: ownerRepoOf(url), repository: repositoryIdOf(url, apiUrl) }
}

/** 128 random bits in lowercase hex. */
export const randomRunId = (): string => randomBytes(16).toString('hex')

/** Whether a process with this id exists. One of another user exists too. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

/**
 * Start the review tool as a process of its own that outlives this one: detached, no shell, an
 * argument list, standard input closed and its output appended to the log file. It runs from the
 * temp folder, never from the folder under review.
 */
export function startDetachedReview(cliPath: string, args: readonly string[], logFile: string, mayPublish = false): number {
  const log = fs.openSync(logFile, 'a', 0o600)
  try {
    const child = spawn(process.execPath, ['--use-system-ca', cliPath, ...args], { env: { ...process.env, MENTAT_REVIEW_PUBLISH: mayPublish ? 'yes' : 'no' }, cwd: os.tmpdir(), detached: true, stdio: ['ignore', log, log], windowsHide: true })
    child.on('error', () => {}) // a start that fails has no pid and is reported below; a later error is the child's own
    child.unref()
    if (!child.pid) throw new Error('the review process did not start')
    return child.pid
  } finally {
    fs.closeSync(log)
  }
}

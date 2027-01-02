/**
 * One self-serve PR review run: CI wait, diff fetch, secret scan, reviewers,
 * verdict. All I/O comes in through `RunDeps` so tests can drive it.
 *
 * Exit codes: 0 clean, 1 findings, 2 CI failed or timed out, 3 a reviewer
 * errored (empty, failed or unparseable answer) and none found anything,
 * 4 the review could not run (usage, settings, PR state, diff rejected).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  acquireSlot,
  branchNameProblem,
  clearVerdictFile,
  ciBlocksReview,
  configProblems,
  createForgeClient,
  expandHome,
  failingCiReport,
  fetchCiStatus,
  overallErrorKind,
  overallVerdict,
  parseReviewerOutput,
  providerVerdicts,
  repoPath,
  reviewerInvocation,
  reviewRound,
  runProcess,
  workBaseProblem,
  scanErrorKind,
  scanForSecrets,
  sha256Hex,
  VERDICT_FILE,
  VERDICT_SCHEMA,
  waitForCi,
  writeVerdictFile,
  type CiOutcome,
  type FetchFn,
  type PrReviewConfig,
  type ProcessOutcome,
  type ReviewerInvocation,
  type ReviewerResult,
  type ReviewerSpec,
  type ReviewVerdict,
  type TddRedRecord,
  type VerdictFile
} from './pr-review.ts'
import {
  DEFAULT_DELTA_FULL_TEXT_EXCLUDE,
  DeltaError,
  buildDelta,
  buildDeltaPrompt,
  deltaFieldsOf,
  drawFence,
  emptyDeltaFields,
  parseExcludeList,
  resolveDeltaFrom,
  type DeltaBuild,
  type GitRunner,
  type DeltaVerdictFields
} from './pr-review-delta.ts'
import { duplicateArtifact, MAX_ARTIFACTS, parseArtifactSpec, runBranchReview, type ArtifactSpec } from './pr-review-branch.ts'
import { applyTddFlag, buildTddDiff, collectTddChecked, finishTddFlags, newTddFlags, renderTdd, type TddArgs, type TddChecked, type TddFlags } from './pr-review-tdd.ts'
import { fastFindings, fastFolder, refusedWrite, fastPrKey, phaseTwo, publishMediums, screenChange, writeFollowUpText } from './pr-review-fast.ts'
import { buildPrompt } from './pr-review-prompt.ts'
import { causeNote, failureRecord } from './pr-review-stderr.ts'
import { newOrder, type QueueNote } from './pr-review-queue.ts'
import { exhaustedUntil, namesResetTime, parseUsage, resetFromText, waitSentence, type WaitNote } from './pr-review-wait.ts'

export { buildPrompt, buildWorkPrompt } from './pr-review-prompt.ts'

import { NOT_RECORDED_STEP, capWouldRefuse, notRecorded, pendingMaxAgeMs, prCapKey, takePlace, type FoundReview, type PlaceRequest, type ReviewPlace } from './pr-review-delta-cap.ts'
import { holdVerdict } from './pr-review-held-verdict.ts'
import { chooseReviewScope, lastReviewedHead, nextStep, reviewedRuns, reviewerShortfall, wholeRound, wholeRoundRefusal, withStance } from './pr-review-process.ts'
import { runGit } from './pr-review-git.ts'
import { runWorkReview } from './pr-review-work.ts'
import { answersOf, type ResultAnswer, type ReviewedRange } from './pr-review-result.ts'
import { forgeRepositoryId, isAncestor, originRepository } from './pr-review-work-git.ts'

export const EXIT = { clean: 0, findings: 1, ci: 2, reviewerError: 3, cannotRun: 4 } as const

export interface RunArgs {
  repo: string
  number: number
  contextFile?: string
  ciOnly: boolean
  outDir?: string
  /** Branch (design review) mode: no PR; `number` is 0. Set together with `artifacts`. */
  branch?: string
  artifacts?: ArtifactSpec[]
  since?: string
  /** The repository that holds the PR head and the red commit (`--tdd-red`) or both heads of a delta (`--delta-from`). */
  repoDir?: string
  /** `--tdd-red`: add the TDD evidence (docs/pr-lifecycle-engine.md §3.2.6) to the prompt. */
  tdd?: TddArgs
  /** Delta mode: review only the changes since this earlier head. Needs `repoDir`. */
  deltaFrom?: string
  /** Delta mode: the full-text exclude list (`prLifecycleDeltaFullTextExclude` form). Unset means the default list, empty means none. */
  fullTextExclude?: string
  /** Review the whole pull request although the process's whole-PR rounds are used up. */
  wholeAfterCap?: boolean
  /** `--delta-after-cap`: the owner allowed one more review past the cap on delta reviews of the review process. It lets this head through and no other. */
  deltaAfterCap?: boolean
  /** `--auto-delta`: past the round cap the tool reviews, by itself, only the changes since the head reviewed last. Needs `repoDir`. */
  autoDelta?: boolean
  /** Work mode (`--work`): review the committed work in `repoDir`, with no pull request and no forge. `repo` is empty and `number` 0. */
  work?: boolean
  /** Work mode: the ref the work is measured against. */
  base?: string
  /** `--result-file`: where the shell entry writes the run's result as JSON (pr-review-result.ts). */
  resultFile?: string
}

export interface RunDeps {
  config: PrReviewConfig
  fast?: boolean
  readToken: () => string
  fetch: FetchFn
  /** Only the CLI or a server that checked the session can enable outward writes. */
  followUpApi?: (url: string, token: string) => { call: (method: 'GET' | 'POST', path: string, timeout?: number, body?: unknown) => Promise<{ json: unknown; problem: string; status: number | null; sent: boolean }> }
  now: () => number
  sleep: (ms: number) => Promise<void>
  print: (line: string) => void
  /** Directory for per-run answer folders and the slot lock files. */
  stateDir: string
  acquireSlot?: (dir: string, slots: number) => Promise<() => void>
  /** Branch mode only: draws the per-run fence token candidate (default 128 random bits). Tests inject it. */
  fence?: () => string
  runReviewer?: (inv: ReviewerInvocation, cwd: string, timeoutMs: number) => Promise<ProcessOutcome>
  /** Delta mode: replaces how git is spawned (tests). */
  git?: GitRunner
  /** Told the commit under review right before the reviewers start (work and pull request mode). When it throws, nothing is reviewed. */
  onReview?: (head: string) => void
  /** The usage table of a reviewer's provider (`agy usage`), or a throw when it cannot be read. Default: run the reviewer's command with `usage`, for google only. */
  reviewerUsage?: (spec: ReviewerSpec) => Promise<string>
  /** Told when the run starts or stops waiting for one reviewer that is out of quota (null when it stops). */
  onWaiting?: (note: WaitNote | null) => void
  /** The run's place in the line for a review slot (`newOrder`), the same for every ask of one run. Set by `runPrReview`. */
  queueOrder?: string
  /** Told at every poll while the run waits for a slot (place in line, time waited), and with null once it has one. */
  onQueued?: (note: QueueNote | null) => void
  /** What the run has spent waiting for reviewers that are out of quota, over both phases. Set by `runPrReview`. */
  quotaWait?: { spentMs: number; rounds: number }
  /** The longest the run waits for one reviewer, in ms. Default `QUOTA_WAIT_MAX_MS`. */
  quotaWaitMaxMs?: number
}

/** The most a run waits, in all, for a reviewer that is out of quota. A reset further off ends the run as an error that says when the reviewer is back. */
export const QUOTA_WAIT_MAX_MS = 60 * 60_000
/** Rounds of waiting for one reviewer: a reviewer that fails again after its reset is not waited for for ever. */
export const QUOTA_WAIT_ROUNDS = 3
const USAGE_TIMEOUT_MS = 20_000
const QUOTA_WORDS = /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests|usage limit/i
const GROUP_OF: Partial<Record<string, RegExp>> = { google: /gemini/i }

export interface RunResult {
  exitCode: number
  verdict?: ReviewVerdict | 'ci-failed' | 'ci-only'
  /** The run folder, when the run wrote one (answers and `verdict.json`). */
  outDir?: string
  results?: ReviewerResult[]
  /** What the review process says to do next, when the run reached the reviewers under a process. */
  next?: string
  /** The `round` of the run's verdict.json, when a reviewer ran. */
  round?: number
  /** Why the run ended as it did, for a run that gave no review: could not run, CI failed, or a reviewer errored. Never holds the token. */
  detail?: string
  /** What the reviewers were shown, when the run reached them. */
  reviewed?: ReviewedRange
  /** The reviewers' answers for the result file: each withheld when it holds what looks like a secret, or the token. */
  answers?: ResultAnswer[]
}

const CONTEXT_MAX_CHARS = 4000

class CannotRun extends Error {}
/** A review refused for a cap of the review process. It reviewed nothing, so the verdict a folder holds is left as it is. */
class CapRefusal extends CannotRun {}

export function parseRunArgs(argv: readonly string[]): RunArgs & { configPath?: string } {
  const positional: string[] = []
  const out: RunArgs & { configPath?: string } = { repo: '', number: 0, ciOnly: false }
  let artifactSpecs: string[] | undefined
  const tddFlags = newTddFlags()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new CannotRun(`${a} needs a value`)
      return v
    }
    if (a === '--ci-only') out.ciOnly = true
    else if (a === '--whole-after-cap') out.wholeAfterCap = true
    else if (a === '--delta-after-cap') out.deltaAfterCap = true
    else if (a === '--auto-delta') out.autoDelta = true
    else if (a === '--work') out.work = true
    else if (a === '--base') {
      // Taken as it is, even when it looks like an option: `workBaseProblem` says what is wrong with it.
      const v = argv[++i]
      if (v === undefined) throw new CannotRun('--base needs a value')
      if (out.base !== undefined) throw new CannotRun('--base is given twice; give it once')
      out.base = v
    }
    else if (a === '--result-file') out.resultFile = value()
    else if (a === '--context') out.contextFile = value()
    else if (a === '--config') out.configPath = value()
    else if (a === '--out') out.outDir = value()
    else if (a === '--delta-from') out.deltaFrom = value()
    else if (a === '--full-text-exclude') out.fullTextExclude = value()
    else if (a === '--branch') {
      if (out.branch !== undefined) throw new CannotRun('--branch is given twice; give it once')
      out.branch = value()
    }
    else if (a === '--since') {
      if (out.since !== undefined) throw new CannotRun('--since is given twice; give it once')
      out.since = value()
    }
    else if (a === '--artifacts') {
      if (artifactSpecs !== undefined) throw new CannotRun('--artifacts is given twice; list every artifact after one --artifacts')
      artifactSpecs = []
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) artifactSpecs.push(argv[++i])
      if (!artifactSpecs.length) throw new CannotRun('--artifacts needs at least one PATH or PATH#HEADING')
    }
    else if (a === '--repo-dir') {
      if (out.repoDir !== undefined) throw new CannotRun('--repo-dir is given twice; give it once')
      out.repoDir = value()
    }
    else if (a.startsWith('--tdd-') && applyTddFlag(tddFlags, a, value)) continue
    else if (a.startsWith('--')) throw new CannotRun(`unknown option ${a}`)
    else positional.push(a)
  }
  if (out.resultFile !== undefined && out.ciOnly) throw new CannotRun('--result-file does not apply to --ci-only, which reviews nothing')
  if (out.work) return parseWorkArgs(out, positional, artifactSpecs, tddFlags)
  if (out.base !== undefined) throw new CannotRun('--base needs --work')
  if (out.branch !== undefined) {
    if (out.autoDelta) throw new CannotRun('--auto-delta is for a PR review and does not apply to --branch')
    if (out.deltaAfterCap) throw new CannotRun('--delta-after-cap is for a delta review and does not apply to --branch')
    return parseBranchArgs(out, positional, artifactSpecs, tddFlags)
  }
  if (artifactSpecs || out.since !== undefined) throw new CannotRun('--artifacts and --since need --branch')
  if (positional.length !== 2) throw new CannotRun('expected OWNER/REPO and a PR number')
  repoPath(positional[0])
  const n = Number(positional[1])
  if (!Number.isInteger(n) || n <= 0) throw new CannotRun(`PR number must be a positive integer, got ${positional[1]}`)
  // --repo-dir serves delta mode and the TDD check; alone it serves neither.
  if (out.repoDir !== undefined && out.deltaFrom === undefined && tddFlags.red === undefined && !out.autoDelta) throw new CannotRun('--repo-dir needs --delta-from, --auto-delta or --tdd-red')
  // Past the cap on delta reviews a whole review is refused as well, so it is taken with every review of a pull request.
  if (out.deltaAfterCap && out.ciOnly) throw new CannotRun('--delta-after-cap does not apply to --ci-only, which reviews nothing')
  if (out.autoDelta) {
    if (!out.repoDir) throw new CannotRun('--auto-delta needs --repo-dir, a repository folder that holds the reviewed heads')
    if (out.deltaFrom !== undefined || out.wholeAfterCap || out.ciOnly || tddFlags.red !== undefined) throw new CannotRun('--auto-delta cannot be combined with --delta-from, --whole-after-cap, --ci-only or --tdd-red: it picks the kind of review itself')
  }
  const tdd = finishTddFlags(tddFlags, (out.deltaFrom !== undefined || out.autoDelta) && tddFlags.red === undefined ? undefined : out.repoDir)
  if (tdd) out.tdd = tdd
  out.repo = positional[0]
  out.number = n
  checkDeltaArgs(out)
  return out
}

function checkDeltaArgs(a: RunArgs): void {
  if (a.deltaFrom === undefined) {
    if (a.fullTextExclude !== undefined) throw new CannotRun('--full-text-exclude only applies with --delta-from')
    return
  }
  if (a.tdd) throw new CannotRun('--delta-from cannot be combined with --tdd-red: run them as separate reviews')
  if (!/^[0-9a-f]{7,64}$/.test(a.deltaFrom)) throw new CannotRun(`--delta-from must be a commit SHA in lowercase hex, got ${a.deltaFrom}`)
  if (!a.repoDir) throw new CannotRun('--delta-from needs --repo-dir, a repository folder that holds both commits')
  if (a.fullTextExclude !== undefined) {
    const { errors } = parseExcludeList(a.fullTextExclude)
    if (errors.length) throw new CannotRun(`--full-text-exclude: ${errors.join('; ')}`)
  }
}

/** Finish parsing `--work --repo-dir DIR [--base REF]`: no repository name and no PR number, and none of the options of the other modes. */
function parseWorkArgs<T extends RunArgs>(out: T, positional: string[], artifactSpecs: string[] | undefined, tddFlags: TddFlags): T {
  if (positional.length) throw new CannotRun('--work reviews the work in --repo-dir: give no OWNER/REPO and no PR number')
  const others: [boolean, string][] = [
    [out.branch !== undefined || artifactSpecs !== undefined || out.since !== undefined, '--branch, --artifacts and --since'],
    [out.deltaFrom !== undefined || out.fullTextExclude !== undefined || !!out.wholeAfterCap || !!out.autoDelta, '--delta-from, --full-text-exclude, --whole-after-cap and --auto-delta'],
    [tddFlags.red !== undefined || tddFlags.given.length > 0, '--tdd-* options'],
    [out.ciOnly, '--ci-only']
  ]
  const clash = others.find(([given]) => given)
  if (clash) throw new CannotRun(`${clash[1]} do not apply to --work: it has no pull request, and picks between a whole and a delta review itself`)
  if (!out.repoDir) throw new CannotRun('--work needs --repo-dir, the folder of the worktree whose committed work is reviewed')
  if (out.base !== undefined) {
    const problem = workBaseProblem(out.base)
    if (problem) throw new CannotRun(`--base ${JSON.stringify(out.base.slice(0, 80))}: ${problem}`)
  }
  return out
}

/** Finish parsing `OWNER/REPO --branch B --artifacts PATH[#HEADING]... [--repo-dir DIR] [--since SHA]`. */
function parseBranchArgs<T extends RunArgs>(out: T, positional: string[], artifactSpecs: string[] | undefined, tddFlags: TddFlags): T {
  if (tddFlags.red !== undefined || tddFlags.given.length) throw new CannotRun('--tdd-* options are for a PR review and do not apply to --branch')
  if (out.deltaFrom !== undefined || out.fullTextExclude !== undefined) throw new CannotRun('--delta-from and --full-text-exclude are for a PR review and do not apply to --branch')
  if (positional.length > 1) throw new CannotRun('--branch reviews a branch, not a PR: give OWNER/REPO and no PR number')
  if (positional.length !== 1) throw new CannotRun('expected OWNER/REPO')
  repoPath(positional[0])
  if (out.ciOnly) throw new CannotRun('--ci-only does not apply to --branch')
  if (!out.branch || out.branch.startsWith('-')) throw new CannotRun('--branch needs a branch name that does not start with -')
  const branchProblem = branchNameProblem(out.branch)
  if (branchProblem) throw new CannotRun(`--branch ${JSON.stringify(out.branch)}: ${branchProblem}`)
  if (!artifactSpecs) throw new CannotRun('--branch needs --artifacts PATH[#HEADING]...')
  if (artifactSpecs.length > MAX_ARTIFACTS) throw new CannotRun(`at most ${MAX_ARTIFACTS} artifacts per review`)
  if (out.since !== undefined && !/^[0-9a-f]{7,64}$/.test(out.since)) throw new CannotRun(`--since must be a commit SHA of 7 to 64 hex digits, got ${JSON.stringify(out.since)}`)
  try {
    out.artifacts = artifactSpecs.map(parseArtifactSpec)
  } catch (err: any) {
    throw new CannotRun(err?.message || String(err))
  }
  const dup = duplicateArtifact(out.artifacts)
  if (dup) throw new CannotRun(`artifact ${dup} is listed twice`)
  out.repo = positional[0]
  return out
}

async function defaultRunReviewer(inv: ReviewerInvocation, cwd: string, timeoutMs: number): Promise<ProcessOutcome> {
  for (const f of inv.files) fs.writeFileSync(path.join(cwd, f.name), f.content, { mode: 0o600 })
  return runProcess(inv.command, inv.args, { cwd, stdin: inv.stdin, timeoutMs })
}

async function attemptReview(spec: ReviewerSpec, prompt: string, deps: RunDeps, workRoot: string): Promise<{ result: ReviewerResult; retryable: boolean }> {
  const cwd = fs.mkdtempSync(path.join(workRoot, `${spec.name}-`))
  const timeoutMs = deps.config.reviewerTimeoutMinutes * 60_000
  const inv = reviewerInvocation(spec, prompt, deps.config.reviewerTimeoutMinutes)
  try {
    const outcome = await (deps.runReviewer ?? defaultRunReviewer)(inv, cwd, timeoutMs)
    // A timeout or a reviewer that cannot start would fail the same way again.
    const parsed = parseReviewerOutput(spec.name, outcome)
    const result = parsed.verdict === 'error' ? { ...parsed, failure: { exitCode: outcome.code, stderr: outcome.stderr, ...(namesResetTime(outcome.stderr) ? { at: deps.now() } : {}) } } : parsed
    return { result, retryable: !outcome.timedOut && !outcome.spawnError }
  } catch (err: any) {
    return { result: { name: spec.name, verdict: 'error', text: '', detail: `${spec.name} failed: ${err?.message || err}` }, retryable: false }
  }
}

/**
 * Run one reviewer. An answer that is empty, unparseable or otherwise not a
 * review is incomplete: it is retried once, and if it is still not a review it
 * is reported as an error, never as clean or findings.
 */
async function runOneReviewer(spec: ReviewerSpec, prompt: string, deps: RunDeps, workRoot: string, secrets: readonly string[]): Promise<ReviewerResult> {
  const first = await attemptReview(spec, prompt, deps, workRoot)
  if (deps.fast && first.result.verdict !== 'error') {
    try {
      fastFindings([first.result], secrets)
    } catch {
      deps.print(spec.name + ' did not return a valid phase 1 reply. Retrying once.')
      return (await attemptReview(spec, prompt, deps, workRoot)).result
    }
  }
  if (first.result.verdict !== 'error' || !first.retryable) return first.result
  deps.print(`${withoutSecrets(first.result.detail ?? '', secrets)}; retrying once`)
  return (await attemptReview(spec, prompt, deps, workRoot)).result
}

/** Is `file` the forge token file (the same path after resolving links, or the same file)? Reads no content. */
function isTokenFile(file: string, tokenFile: string): boolean {
  try {
    const token = expandHome(tokenFile)
    if (fs.realpathSync(file) === fs.realpathSync(token)) return true
    const a = fs.statSync(file)
    const b = fs.statSync(token)
    return a.ino !== 0 && a.ino === b.ino && a.dev === b.dev
  } catch {
    return false // the token file is not there, or the context is unreadable (reported when it is read)
  }
}

function readContext(file: string | undefined, forbidden?: string): string {
  if (!file) return ''
  if (forbidden && isTokenFile(file, forbidden)) throw new CannotRun(`--context ${file} is the forge token file; give a file of context text`)
  try {
    return fs.readFileSync(file, 'utf8').slice(0, CONTEXT_MAX_CHARS)
  } catch (err: any) {
    throw new CannotRun(`cannot read --context ${file} (${err?.code || err})`)
  }
}

/** Write each answer and each failure record into `outDir` (and print the answers when `show`), with the secrets out. Returns the results with the cause in each error's detail. */
function settle(results: ReviewerResult[], outDir: string, secrets: readonly string[], print: (line: string) => void, show: boolean): ReviewerResult[] {
  results.forEach((r) => saveFailure(r, outDir, secrets, print))
  const caused = results.map((r) => withCause(r, secrets))
  for (const r of caused) {
    const file = path.join(outDir, `${r.name}.md`)
    const text = withoutSecrets(r.text, secrets)
    const detail = withoutSecrets(r.detail ?? '', secrets)
    fs.writeFileSync(file, r.verdict === 'error' ? `(review error: ${detail})\n${text}` : text, { mode: 0o600 })
    if (!show) continue
    const label = r.verdict === 'clean' ? 'NO FINDINGS' : r.verdict === 'findings' ? 'FINDINGS' : `ERROR: ${detail}`
    print(`\n===== ${r.name}: ${label} (${file})\n${text}`)
  }
  return caused
}

/**
 * Run every configured reviewer on `prompt` under a review slot, then write each answer into
 * `outDir` and print it. Shared by every mode. What is written and printed has `secrets` (the
 * forge token, where the mode knows one) taken out: a reviewer can repeat it from its own
 * surroundings, and a caller may keep the output. The results returned are as the reviewers
 * gave them, so each answer is classified on its own text.
 */
async function runReviewers(prompt: string, deps: RunDeps, runsDir: string, outDir: string, secrets: readonly string[] = []): Promise<ReviewerResult[]> {
  const { config, print } = deps
  const shortfall = reviewerShortfall(config)
  if (shortfall) throw new CannotRun(`${shortfall}; see the Review tab in Mentat`)
  const stanced = withStance(prompt, config)
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
  // An earlier run's stderr files are not this run's, whoever fails now.
  for (const spec of config.reviewers) {
    try {
      fs.rmSync(path.join(outDir, `${spec.name}.stderr.txt`), { force: true })
    } catch (err: any) {
      print(`warning: could not remove an old ${spec.name}.stderr.txt: ${describeError(err)}`)
    }
  }
  const release = await takeSlot(deps, runsDir)
  let results: ReviewerResult[]
  let workRoot: string | null = null
  try {
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-review-'))
    const root = workRoot
    results = await Promise.all(config.reviewers.map((spec) => runOneReviewer(spec, stanced, deps, root, secrets)))
  } finally {
    release()
    if (workRoot) fs.rmSync(workRoot, { recursive: true, force: true })
  }

  // The answers that are in are on disk before any wait for a reviewer, so a run that is stopped during it loses none.
  results = await waitForReviewers(results, stanced, deps, runsDir, secrets, (settled) => { settle(settled, outDir, secrets, print, false) })
  results = settle(results, outDir, secrets, print, true)
  return results
}

/** A review slot, in the run's place in line. Tests replace `acquireSlot`. */
function takeSlot(deps: RunDeps, runsDir: string): Promise<() => void> {
  if (deps.acquireSlot) return deps.acquireSlot(runsDir, deps.config.slots)
  return acquireSlot(runsDir, deps.config.slots, deps.sleep, () => deps.print('waiting for a free review slot'), 20_000, { order: deps.queueOrder, now: deps.now, onQueued: deps.onQueued })
}

async function defaultUsage(spec: ReviewerSpec): Promise<string> {
  const out = await runProcess(expandHome(spec.command), ['usage'], { cwd: os.tmpdir(), stdin: '', timeoutMs: USAGE_TIMEOUT_MS })
  if (out.code !== 0) throw new Error(`usage exited ${out.code}`)
  return out.stdout
}

/** A failure that more quota would not mend. */
const PERMANENT_WORDS = /unauthori[sz]ed|forbidden|permission denied|not logged in|log ?in required|invalid (?:api )?(?:key|token|credentials)|authentication|auth failed/i

/** When the reviewer is back, or null when it failed for another reason. The provider's own table decides first (a reset already past is no answer); a quota refusal that names its own time is the fallback. */
async function backAt(spec: ReviewerSpec, r: ReviewerResult, deps: RunDeps): Promise<{ at: number; reason: string } | null> {
  const group = GROUP_OF[spec.name]
  const words = r.failure?.stderr ?? ''
  if (PERMANENT_WORDS.test(words.slice(-4096))) return null
  // Tests that replace how reviewers run never start the real usage command.
  const usage = deps.reviewerUsage ?? (deps.runReviewer ? undefined : defaultUsage)
  if (group && usage && r.failure) {
    try {
      const until = exhaustedUntil(parseUsage(await usage(spec)), group)
      if (until !== null && until > deps.now()) return { at: until, reason: 'its usage limit is used up' }
    } catch {
      // the table cannot be read: the reviewer's own words are next
    }
  }
  if (r.errorKind !== 'quota' && !QUOTA_WORDS.test(words.slice(-4096))) return null
  // A relative time is counted from when the refusal came, not from when the other reviewers finished.
  const said = namesResetTime(words) ? resetFromText(words, r.failure?.at ?? deps.now()) : null
  return said === null ? null : { at: said, reason: 'it refused for quota' }
}

const withWaitSentence = (r: ReviewerResult, at: number, reason: string): ReviewerResult => ({ ...r, detail: `${r.detail ?? ''}; ${waitSentence(r.name, new Date(at).toISOString())} (${reason})` })

/** Call a note hook; a note is help for the caller, so a failure of it is said and never ends the run. */
function advise(deps: RunDeps, f: () => void): void {
  try {
    f()
  } catch (err) {
    deps.print(`warning: could not update a status note: ${describeError(err)}`)
  }
}

/**
 * A reviewer that failed because its quota is used up is waited for: the slot is given back, the
 * run says so in a note `review_result` reads, and that reviewer alone is run again once it is back,
 * for at most `quotaWaitMaxMs` of waiting in all (counted over both phases of the run). The other answers are kept
 * as they are, on disk before the wait. A reset further off, a reviewer that stays out, or another reviewer that failed for a reason
 * that will not clear, ends the run as the error it was; the first two name the time each reviewer is expected back in its detail.
 */
async function waitForReviewers(first: ReviewerResult[], prompt: string, deps: RunDeps, runsDir: string, secrets: readonly string[], persist: (results: ReviewerResult[]) => void): Promise<ReviewerResult[]> {
  let results = [...first]
  const limit = deps.quotaWaitMaxMs ?? QUOTA_WAIT_MAX_MS
  const budget = deps.quotaWait ?? { spentMs: 0, rounds: 0 }
  for (;;) {
    const looked = await Promise.all(results.map(async (r, i) => {
      const spec = deps.config.reviewers.find((x) => x.name === r.name)
      const back = r.verdict === 'error' && spec ? await backAt(spec, r, deps) : null
      return { i, spec, r, back }
    }))
    const due = looked.filter((w): w is typeof w & { spec: ReviewerSpec; back: { at: number; reason: string } } => w.back !== null && w.spec !== undefined)
    if (!due.length) return results
    // A reviewer that failed for a reason that will not clear makes the wait pointless: the error is said now, while it can be fixed.
    if (looked.some((w) => w.r.verdict === 'error' && w.back === null)) return results
    const annotated = () => due.reduce((all, w) => all.map((r, i) => (i === w.i ? withWaitSentence(r, w.back.at, w.back.reason) : r)), results)
    const started = deps.now()
    const until = Math.max(...due.map((w) => w.back.at))
    const waitMs = Math.max(0, until - started) + 1000
    if (budget.spentMs + waitMs > limit || budget.rounds >= QUOTA_WAIT_ROUNDS) return annotated()
    budget.rounds++
    persist(results)
    const note = { reviewer: due.map((w) => w.spec.name).join(', '), expectedBack: new Date(until).toISOString(), since: new Date(started).toISOString(), reason: due[0].back.reason }
    advise(deps, () => deps.onWaiting?.(note))
    deps.print(`${waitSentence(note.reviewer, note.expectedBack)}; the other answers are kept`)
    try {
      await deps.sleep(waitMs)
    } finally {
      budget.spentMs += Math.max(0, deps.now() - started)
      // Right after the sleep: what the caller sees next is the line for a slot or the reviewer at work, never a past time.
      advise(deps, () => deps.onWaiting?.(null))
    }
    const release = await takeSlot(deps, runsDir)
    let workRoot: string | null = null
    try {
      workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-review-'))
      const root = workRoot
      const again = await Promise.all(due.map((w) => runOneReviewer(w.spec, prompt, deps, root, secrets)))
      results = results.map((r, i) => { const k = due.findIndex((w) => w.i === i); return k === -1 ? r : again[k] })
    } finally {
      release()
      if (workRoot) fs.rmSync(workRoot, { recursive: true, force: true })
    }
  }
}

/** An error result whose detail also names the exit code and the error line of stderr (redacted). The raw `failure` never goes on: only the redacted file and detail do. */
function withCause(r: ReviewerResult, secrets: readonly string[]): ReviewerResult {
  const { failure, ...rest } = r
  // A reviewer that never started, timed out, or exited 0 without saying anything has a detail that says so already.
  if (r.verdict !== 'error' || !failure || failure.exitCode === 0 || (failure.exitCode === null && !failure.stderr.trim())) return rest
  return { ...rest, detail: `${r.detail ?? `${r.name} failed`} (${causeNote(failure, secrets)})` }
}

/** Keep `<reviewer>.stderr.txt` in the run folder so the cause of a failure is on record. A write failure is reported, never fatal. */
function saveFailure(r: ReviewerResult, outDir: string, secrets: readonly string[], print: (line: string) => void): void {
  const file = path.join(outDir, `${r.name}.stderr.txt`)
  try {
    // An earlier run's file (another mode, or a link) is never written through or kept beside a later success.
    fs.rmSync(file, { force: true })
    if (r.verdict === 'error' && r.failure) fs.writeFileSync(file, failureRecord(r.failure, secrets), { mode: 0o600, flag: 'wx' })
  } catch (err: any) {
    print(`warning: could not save ${r.name}'s stderr: ${describeError(err)}`)
  }
}

/** Everything in a verdict.json that does not depend on how the run ended. */
type VerdictIdentity = Pick<VerdictFile, 'repo' | 'number' | 'head' | 'base' | 'startedAt' | 'ci'>

/**
 * Write verdict.json into the run folder. A failure to write it is reported but never
 * changes the exit code: the review itself happened and its answers are printed.
 */
function saveVerdict(
  deps: RunDeps,
  outDir: string,
  id: VerdictIdentity,
  rest: Pick<VerdictFile, 'diffHash' | 'round' | 'verdict' | 'errorKind' | 'providers' | 'tddRed'>,
  delta?: DeltaVerdictFields
): void {
  try {
    const finishedAt = new Date(deps.now()).toISOString()
    writeVerdictFile(outDir, delta ? { schema: VERDICT_SCHEMA, kind: 'delta', ...id, ...delta, ...rest, finishedAt } : { schema: VERDICT_SCHEMA, kind: 'whole', ...id, ...rest, finishedAt })
  } catch (err: any) {
    deps.print(`warning: could not write ${VERDICT_FILE}: ${describeError(err)}`)
  }
}

/** Remove the previous run's verdict.json so this run's failure cannot be mistaken for that result. */
function clearOldVerdict(deps: RunDeps, outDir: string): void {
  const err = clearVerdictFile(outDir)
  if (err) deps.print(`warning: could not remove the previous ${VERDICT_FILE}: ${describeError(err)}`)
}

/**
 * Delta mode: build the review input from the repository folder. A failure that is the
 * delta's own (a commit the folder lacks, a fromHead that is not an ancestor of the head, a
 * coverage check that fails) is written to verdict.json as a delta error and stops the run.
 */
async function buildDeltaOrStop(args: RunArgs, deps: RunDeps, fromHead: string, head: string, outDir: string, id: VerdictIdentity): Promise<DeltaBuild> {
  let built: DeltaBuild
  try {
    built = await buildDelta({ repoDir: args.repoDir ?? '', fromHead, head, fullTextExclude: args.fullTextExclude, maxInputBytes: deps.config.maxDiffKb * 1024, git: deps.git })
  } catch (err) {
    // Anything that is not the delta's own error is still a git error verdict, so the run never ends with none.
    const failure = err instanceof DeltaError ? err : new DeltaError('git', `could not build the delta: ${describeError(err)}`)
    saveVerdict(deps, outDir, id, { diffHash: null, round: null, verdict: 'error', errorKind: failure.kind, providers: [] }, emptyDeltaFields(fromHead))
    throw new CannotRun(failure.message)
  }
  if (!built.coverage.ok) {
    saveVerdict(deps, outDir, id, { diffHash: built.diffHash, round: null, verdict: 'error', errorKind: 'coverage', providers: [] }, deltaFieldsOf(built))
    throw new CannotRun(`the delta input does not cover every change, so it is not sent to reviewers: ${built.coverage.problems.slice(0, 5).join('; ')}`)
  }
  return built
}

/** The delta fields with any file name that looks like a secret replaced, so the refusal does not write the secret into verdict.json. */
function withheldSecretNames(fields: DeltaVerdictFields, token: string): DeltaVerdictFields {
  const hide = (p: string) => (scanForSecrets(p, Number.MAX_SAFE_INTEGER, [token]).some((r) => /-shaped string|forge token/.test(r)) ? '[name withheld: it looks like a secret]' : p)
  return {
    ...fields,
    files: fields.files.map((f) => ({ ...f, path: hide(f.path), oldPath: f.oldPath === null ? null : hide(f.oldPath) })),
    fullTextFiles: fields.fullTextFiles.map(hide)
  }
}

/** What a run holds while it goes on: its place in the record of reviews, given up when it ends without a review. */
interface RunHolds {
  place?: ReviewPlace
}

/**
 * A pull-request review. The verdict an explicit --out folder holds is moved aside at once, so that a run that
 * fails or is killed leaves none to be taken for its own. Only a run refused for a cap puts it back: that run
 * reviewed nothing, and the result that was there still stands.
 * A --ci-only run reviews nothing and writes no verdict, so it leaves an earlier review's verdict alone.
 */
async function runChecked(args: RunArgs, deps: RunDeps): Promise<RunResult> {
  const held = args.outDir && !args.ciOnly ? holdVerdict(args.outDir) : null
  if (held?.problem) deps.print(`warning: could not remove the previous ${VERDICT_FILE}: ${describeError(held.problem)}`)
  const holds: RunHolds = {}
  let refused = false
  try {
    return await runCheckedFrom(args, deps, holds)
  } catch (err) {
    refused = err instanceof CapRefusal
    throw err
  } finally {
    holds.place?.release()
    const problem = refused ? held?.restore() : held?.drop()
    if (problem) deps.print(`warning: could not ${refused ? 'put back' : 'remove'} the previous ${VERDICT_FILE}: ${describeError(problem)}`)
  }
}

async function runCheckedFrom(args: RunArgs, deps: RunDeps, holds: RunHolds): Promise<RunResult> {
  const { config, print } = deps
  const startedAt = new Date(deps.now()).toISOString()
  const problems = configProblems(config)
  if (problems.length) throw new CannotRun(`PR review is not configured in Mentat settings: ${problems.join('; ')}`)
  const shortfall = args.ciOnly ? null : reviewerShortfall(config)
  if (shortfall) throw new CannotRun(`${shortfall}; see the Review tab in Mentat`)
  const context = readContext(args.contextFile)
  const token = deps.readToken()
  const forge = createForgeClient(config.forgeApiUrl, token, deps.fetch)
  const pullPath = `${repoPath(args.repo)}/pulls/${args.number}`
  const pull = await forge.json(pullPath)
  if (pull?.state !== 'open') throw new CannotRun(`PR ${args.repo}#${args.number} is ${pull?.state ?? 'unknown'}`)
  const base = String(pull?.base?.sha ?? '')
  const head = String(pull?.head?.sha ?? '')
  if (!/^[0-9a-f]{7,64}$/.test(base) || !/^[0-9a-f]{7,64}$/.test(head)) throw new CannotRun('forge returned no base/head SHA')
  print(`${args.repo}#${args.number} head ${head} base ${pull?.base?.ref ?? base}`)
  const runsDir = path.join(deps.stateDir, 'pr-review')
  // The full commit id, however --delta-from was typed, so the folder and the verdict's fromHead agree.
  let deltaFrom = args.deltaFrom
  if (deltaFrom) {
    const resolved = await resolveDeltaFrom(args.repoDir ?? '', deltaFrom, deps.git)
    if (!resolved.resolved) print(`--delta-from ${deltaFrom} could not be resolved in ${args.repoDir}; using it as typed`)
    deltaFrom = resolved.sha
  }
  // Before this head's earlier verdict is cleared: a refused run reviews nothing and must leave that result standing.
  let wholeRefusal: string | null = null
  if (config.process && !deltaFrom && !args.ciOnly && !args.wholeAfterCap) {
    const round = wholeRound(runsDir, args.repo, args.number, head)
    const last = lastReviewedHead(runsDir, args.repo, args.number, head)
    if (args.autoDelta) {
      // The tool picks: past the cap, the changes since the head reviewed last, when the folder holds both commits and one leads to the other.
      const scope = await chooseReviewScope(config.process, round, last, (earlier) => isAncestor(deps.git ?? runGit, args.repoDir ?? '', earlier, head))
      if (scope.kind === 'delta') {
        deltaFrom = scope.fromHead
        print(`delta review: only the changes since ${deltaFrom}, the head reviewed last (whole-PR rounds stop at round ${config.process.wholeRoundCap}).`)
      } else if (scope.note) {
        print(`note: ${scope.note} (or ${args.repoDir} does not hold both commits).`)
      }
    } else {
      wholeRefusal = wholeRoundRefusal(config.process, round, last)
    }
  }
  // The cap on delta reviews. Every review is put on record under the pull request, and this run takes its place there before the CI wait and
  // the reviewers: once the cap is reached no further head is reviewed, whole or delta, and a record that cannot be written stops the run here.
  if (config.process && !args.ciOnly) {
    const key = prCapKey(args.repo, args.number)
    const found: FoundReview[] = reviewedRuns(runsDir, args.repo, args.number).flatMap((r) =>
      r.verdict === 'clean' || r.verdict === 'findings' ? [{ head: r.head, kind: r.fromHead === null ? ('whole' as const) : ('delta' as const), verdict: r.verdict, finishedAt: r.finishedAt }] : []
    )
    const request: PlaceRequest = {
      head,
      kind: deltaFrom ? 'delta' : 'whole',
      limits: { cap: config.process.deltaReviewCap, wholeCap: config.process.wholeRoundCap },
      allowed: !!args.deltaAfterCap,
      flow: args.autoDelta ? 'pr-auto' : 'pr',
      now: deps.now(),
      maxAgeMs: pendingMaxAgeMs(config)
    }
    // A whole review past the round cap is refused without a place; when the cap on delta reviews would refuse it as well, the run is told that.
    if (wholeRefusal) throw new CapRefusal(capWouldRefuse(runsDir, key, found, request) ?? wholeRefusal)
    const taken = takePlace(runsDir, key, found, request)
    if (taken.refusal !== null) throw new CapRefusal(taken.refusal)
    holds.place = taken.place
  }
  const deltaSuffix = deltaFrom ? `-delta-${deltaFrom.slice(0, 12)}` : ''
  const outDir = args.outDir ?? path.join(runsDir, `${args.repo.replace('/', '__')}-${args.number}-${head.slice(0, 12)}${deltaSuffix}`)
  if (!args.outDir && !args.ciOnly) clearOldVerdict(deps, outDir)
  const identity = (ciOutcome: CiOutcome | null): VerdictIdentity => ({ repo: args.repo, number: args.number, head, base, startedAt, ci: ciOutcome })
  const capBytes = config.maxDiffKb * 1024

  // `--tdd-red`: the cheap checks (names file, commits, where R lies) come before the CI wait, which can take long.
  let tddChecked: TddChecked | undefined
  if (args.tdd && !args.ciOnly) {
    const checked = await collectTddChecked(args.tdd, args.repoDir ?? '', head, base, capBytes)
    if (!checked.ok) {
      saveVerdict(deps, outDir, identity(null), { diffHash: null, round: null, verdict: 'error', errorKind: checked.errorKind, providers: [] })
      throw new CannotRun(checked.message)
    }
    tddChecked = checked.prepared
  }

  const ci = await waitForCi(() => fetchCiStatus(forge, args.repo, head), {
    waitMs: config.ciWaitMinutes * 60_000,
    graceMs: config.noCiGraceMinutes * 60_000,
    pollMs: config.ciPollSeconds * 1000,
    now: deps.now,
    sleep: deps.sleep
  })
  print(`CI: ${ci}`)
  if (ciBlocksReview(ci)) {
    // Job logs are text from the forge: the token is taken out before the report is printed (a caller may keep the output) or stored.
    const report = withoutSecret(await failingCiReport(forge, args.repo, head), token)
    print(report)
    saveVerdict(deps, outDir, identity(ci), { diffHash: null, round: null, verdict: 'error', errorKind: 'ci', providers: [] }, deltaFrom ? emptyDeltaFields(deltaFrom) : undefined)
    return { exitCode: EXIT.ci, verdict: 'ci-failed', outDir, detail: `CI on head ${head} ended as "${ci}", so nothing was reviewed. ${report.slice(0, CI_DETAIL_CHARS)}` }
  }
  if (args.ciOnly) return { exitCode: EXIT.clean, verdict: 'ci-only' }

  const headNow = async () => String((await forge.json(pullPath))?.head?.sha ?? '')
  if ((await headNow()) !== head) throw new CannotRun('the PR head moved during the CI wait; rerun')
  const delta = deltaFrom ? await buildDeltaOrStop(args, deps, deltaFrom, head, outDir, identity(ci)) : undefined
  const diff = delta ? delta.input : await forge.text(`${pullPath}.diff`)
  if ((await headNow()) !== head) throw new CannotRun('the PR head moved while fetching the diff; rerun')

  const ciNote = ci === 'success' ? '' : ` CI on this head is "${ci}"; say so if tests look missing.`
  const title = String(pull?.title ?? '')
  const authorContext = context || String(pull?.body ?? '').slice(0, CONTEXT_MAX_CHARS)
  const diffHash = delta ? delta.diffHash : sha256Hex(diff)
  const deltaFields = delta ? deltaFieldsOf(delta) : undefined
  // The test diff and then the whole section each have the diff's cap, so a huge one is refused, never cut.
  let tddSection = ''
  let tddFence = ''
  let tddRed: TddRedRecord | undefined
  if (tddChecked) {
    const built = await buildTddDiff(tddChecked)
    const evidence = built.ok ? renderTdd(built.built, { avoid: [title, authorContext, ciNote, diff] }) : built
    if (!evidence.ok) {
      saveVerdict(deps, outDir, identity(ci), { diffHash, round: null, verdict: 'error', errorKind: evidence.errorKind, providers: [] })
      throw new CannotRun(evidence.message)
    }
    tddSection = evidence.section
    tddFence = evidence.fence
    tddRed = evidence.record
  }
  const deltaFence = delta ? drawFence([delta.input, authorContext, title, args.repo]) : ''
  const prompt = delta
    ? buildDeltaPrompt({ repo: args.repo, number: args.number, title, base, head, fromHead: delta.fromHead, ciNote, context: authorContext, input: delta.renderInput(deltaFence), fence: deltaFence })
    : buildPrompt({ repo: args.repo, number: args.number, title, base, head, ciNote, context: authorContext, diff, ...(tddSection ? { tddSection, tddFence } : {}) })
  const rejected = scanForSecrets(diff, capBytes, [token])
  const sectionRejected = tddSection ? scanForSecrets(tddSection, capBytes, [token]) : []
  const promptRejected = scanForSecrets(prompt, capBytes + 2 * CONTEXT_MAX_CHARS + 2000 + Buffer.byteLength(tddSection, 'utf8'), [token])
  // A NUL was sent as the six characters \u0000, which ends in a word character and so hides a token right after it from
  // the rules that need a word boundary: the input as git printed it is scanned too, with no size cap (the cap is counted above).
  const rawRejected = delta && delta.rawInput !== delta.input ? scanForSecrets(delta.rawInput, Number.MAX_SAFE_INTEGER, [token]) : []
  // The names in the input are escaped, and an escape in front of a token hides it from the word-boundary rules: scan them as git printed them.
  const pathsRejected = delta ? scanForSecrets(delta.rawPaths.join('\n'), Number.MAX_SAFE_INTEGER, [token]) : []
  const reasons = [...new Set([...rejected, ...rawRejected, ...pathsRejected, ...sectionRejected, ...promptRejected])]
  if (reasons.length) {
    saveVerdict(deps, outDir, identity(ci), { diffHash, round: null, verdict: 'error', errorKind: scanErrorKind(reasons), providers: [] }, deltaFields && withheldSecretNames(deltaFields, token))
    throw new CannotRun(`not sending this PR to reviewers: ${reasons.join('; ')}. Ask the supervisor.`)
  }

  let followUpNote: string | undefined
  deps.onReview?.(head)
  if (config.process && !reviewedRuns(runsDir, args.repo, args.number).length && (!delta || config.process.fastRounds)) {
    if (delta) throw new CannotRun('Phase 1 requires the whole PR before any delta review')
    const repository = forgeRepositoryId(config.forgeApiUrl, args.repo)
    const stop = await screenChange({
      config, runsDir, key: fastPrKey(repository, args.number), head, secrets: [token], print,
      outDir: args.outDir,
      review: (fast, dir, recheck) => {
        if (tddFence && recheck.includes(tddFence)) throw new CannotRun('A prior report overlaps the TDD fence. Retry the review.')
        const fastPrompt = buildPrompt({ repo: args.repo, number: args.number, title, base, head, ciNote, context: authorContext + recheck, diff, tddSection, tddFence, fast: true })
        return runReviewers(fastPrompt, { ...deps, config: fast, fast: true }, runsDir, dir, [token])
      },
      publish: async (dir) => {
        if (config.prOpen.problems.length) throw new CannotRun('Check the forge publication settings before filing Medium findings')
        if ((await headNow()) !== head) throw new CannotRun('PR head changed during phase 1. Rerun before filing issues.')
        if (args.repoDir && await originRepository(deps.git ?? runGit, args.repoDir, () => config.forgeApiUrl) !== repository) {
          throw new CannotRun('The local origin does not match the PR forge and repository. No follow-ups were sent.')
        }
        if (!deps.followUpApi) {
          // No write access here: the owner's rules ask for one grouped follow-up issue linked from the PR, so hand the text over and go on.
          const file = await writeFollowUpText(dir, args.number, [token], {})
          if (file) {
            followUpNote = `File the grouped follow-up issue from ${file} and link it from the PR (or call pr_open, which files it).`
            print('Phase 1 Medium follow-up issue text: ' + file)
          }
          return
        }
        const api = deps.followUpApi(config.forgeApiUrl, token)
        const account = await api.call('GET', 'user')
        const login = (account.json as { login?: unknown } | null)?.login
        if (account.problem || typeof login !== 'string' || !login || (config.prOpen.forgeUser && login !== config.prOpen.forgeUser)) throw new CannotRun('Unexpected forge account for phase 1 follow-ups')
        const issuesPath = repoPath(args.repo) + '/issues'
        const ids = await publishMediums(dir, args.number, [token], {
          create: async (title, body) => {
            const posted = await api.call('POST', issuesPath, undefined, { title, body })
            if (posted.problem) return refusedWrite(posted.status, !posted.sent) ? 'refused' : 'unknown'
            return (posted.json as { number?: number } | null)?.number ?? 'unknown'
          },
          link: async body => {
            const posted = await api.call('POST', issuesPath + '/' + args.number + '/comments', undefined, { body })
            return posted.problem ? (refusedWrite(posted.status, !posted.sent) ? 'refused' : 'unknown') : 'linked'
          }
        })
        print('Phase 1 Medium issues: ' + ids.join(', '))
      }
    })
    if (stop) return { ...stop, exitCode: exitCodeOf(stop.verdict), answers: answersOf(stop.results, [token]),
      reviewed: { head, base, baseRef: typeof pull.base.ref === 'string' ? withoutSecret(pull.base.ref, token).slice(0, 255) : null, fromHead: null, scope: 'whole', mode: 'pr', repository } }
    if ((await headNow()) !== head) throw new CannotRun('PR head changed during phase 1. Rerun the review.')
  }
  const results = await runReviewers(prompt, { ...deps, config: phaseTwo(config) }, runsDir, outDir, [token])
  const verdict = overallVerdict(results)
  // The review goes on record before a verdict is stored: one that cannot be counted must not be there to merge on.
  let deltaRound: number | undefined
  if (holds.place && verdict !== 'error') {
    try {
      deltaRound = holds.place.settle(verdict, deps.now())
    } catch (err) {
      return unrecorded(deps, outDir, results, describeError(err), [token])
    }
  }
  const round = reviewRound(runsDir, args.repo, args.number, head)
  saveVerdict(deps, outDir, identity(ci), {
    diffHash,
    round,
    verdict,
    errorKind: overallErrorKind(results),
    providers: providerVerdicts(results, [token]),
    ...(tddRed ? { tddRed } : {})
  }, deltaFields)
  print(`\nVERDICT ${verdict.toUpperCase()} ${args.repo}#${args.number} ${head}`)
  if (config.process && !followUpNote && !deps.followUpApi) {
    // A later round skips phase 1, so the text an earlier run left for this PR is named again until it is filed.
    const left = path.join(fastFolder(runsDir, fastPrKey(forgeRepositoryId(config.forgeApiUrl, args.repo), args.number)), 'follow-up-issue.md')
    if (fs.existsSync(left)) followUpNote = `If not yet filed, file the grouped follow-up issue from ${left} and link it from the PR.`
  }
  const stepNext = config.process
    ? nextStep(config.process, { kind: delta ? 'delta' : 'whole', verdict, round: wholeRound(runsDir, args.repo, args.number, head), deltaRound, head, ...(args.autoDelta ? { flow: 'pr-auto' as const } : {}) })
    : undefined
  const next = [stepNext, followUpNote].filter(Boolean).join(' ') || undefined
  if (next) print(`NEXT: ${next}`)
  const baseRef = typeof pull?.base?.ref === 'string' && pull.base.ref ? withoutSecret(pull.base.ref, token).slice(0, 255) : null
  const reviewed: ReviewedRange = { head, base, baseRef, fromHead: delta ? delta.fromHead : null, scope: delta ? 'delta' : 'whole', mode: 'pr', repository: forgeRepositoryId(config.forgeApiUrl, args.repo) }
  return { exitCode: exitCodeOf(verdict), verdict, outDir, results, round, ...(next ? { next } : {}), ...errorDetail(results, [token]), reviewed, answers: answersOf(results, [token]) }
}

const CI_DETAIL_CHARS = 3000

/**
 * The end of a run whose reviewers answered and whose review could not be put on record for the cap on delta
 * reviews: an error, never a verdict. No verdict file is written, so nothing can be merged on, and the place
 * the run took stays counted until it is too old.
 */
function unrecorded(deps: Pick<RunDeps, 'print'>, outDir: string, results: ReviewerResult[], reason: string, redact: readonly string[]): RunResult {
  const detail = notRecorded(reason)
  deps.print(`cannot count this review: ${detail}`)
  deps.print(`NEXT: ${NOT_RECORDED_STEP}`)
  return { exitCode: EXIT.reviewerError, verdict: 'error', outDir, results, next: NOT_RECORDED_STEP, detail, answers: answersOf(results, redact) }
}

/** `text` with every occurrence of a secret of 8 or more characters replaced. */
function withoutSecret(text: string, secret: string): string {
  return secret.length >= 8 ? text.split(secret).join('[redacted]') : text
}

const withoutSecrets = (text: string, secrets: readonly string[]): string => secrets.reduce(withoutSecret, text)

const exitCodeOf = (verdict: ReviewVerdict): number => (verdict === 'clean' ? EXIT.clean : verdict === 'findings' ? EXIT.findings : EXIT.reviewerError)

/** The `detail` of a run in which a reviewer gave no review: who failed and how, as verdict.json records it (redacted, cut). */
function errorDetail(results: readonly ReviewerResult[], redact: readonly string[] = []): { detail?: string } {
  if (overallVerdict(results) !== 'error') return {}
  const failed = providerVerdicts(results, redact).filter((p) => p.verdict === 'error')
  return { detail: failed.length ? failed.map((p) => `${p.name}: ${p.detail ?? p.errorKind}`).join('; ') : 'no reviewer ran' }
}

/**
 * The forge token as a secret to scan for and to redact, in a mode that calls no forge. With no
 * token file configured there is none. One that is configured and cannot be read, or whose
 * setting is no usable path, stops the run:
 * going on would send work to reviewers without the check the owner's settings ask for.
 */
function knownSecretsOf(deps: RunDeps): string[] {
  // Set, but to something that is no path: a token is meant to be configured, and it cannot be checked for.
  if (deps.config.tokenFileInvalid) throw new CannotRun('prReviewTokenFile is set but is not a usable path (it must be an absolute or ~/ path), so the work cannot be checked for the forge token before it is sent to reviewers: correct the setting, or clear it')
  if (!deps.config.tokenFile) return []
  try {
    const token = deps.readToken()
    return token ? [token] : []
  } catch (err) {
    throw new CannotRun(`the forge token is configured (prReviewTokenFile) and cannot be read, so the work cannot be checked for it before it is sent to reviewers: ${describeError(err)}`)
  }
}

/** Work mode: no PR, no forge call, no CI wait. The token is read only to keep it out of what is sent and stored. See pr-review-work.ts. */
async function runWork(args: RunArgs, deps: RunDeps): Promise<RunResult> {
  const secrets = knownSecretsOf(deps)
  const r = await runWorkReview(
    { repoDir: args.repoDir ?? '', base: args.base, deltaAfterCap: args.deltaAfterCap, readContext: () => readContext(args.contextFile, deps.config.tokenFile), outDir: args.outDir },
    { config: deps.config, now: deps.now, print: deps.print, stateDir: deps.stateDir, git: deps.git, knownSecrets: secrets, onReview: deps.onReview, review: (prompt, runsDir, outDir, config, fast) => runReviewers(prompt, { ...deps, config, fast }, runsDir, outDir, secrets) }
  )
  const reviewed: ReviewedRange = { head: r.head, base: r.base, baseRef: r.baseRef, fromHead: r.fromHead, scope: r.fromHead ? 'delta' : 'whole', mode: 'work' }
  return { exitCode: exitCodeOf(r.verdict), verdict: r.verdict, outDir: r.outDir, results: r.results, round: r.round, ...(r.next ? { next: r.next } : {}), ...(r.detail ? { detail: r.detail } : errorDetail(r.results, secrets)), reviewed, answers: answersOf(r.results, secrets) }
}

/** Branch (design review) mode: no PR, no forge call, no token. See pr-review-branch.ts. */
async function runBranch(args: RunArgs, deps: RunDeps): Promise<RunResult> {
  const r = await runBranchReview(
    { repo: args.repo, branch: args.branch!, artifacts: args.artifacts ?? [], repoDir: args.repoDir, since: args.since, readContext: () => readContext(args.contextFile, deps.config.tokenFile), outDir: args.outDir },
    { config: deps.config, now: deps.now, print: deps.print, stateDir: deps.stateDir, fence: deps.fence, review: (prompt, runsDir, outDir) => runReviewers(prompt, deps, runsDir, outDir) }
  )
  return { exitCode: exitCodeOf(r.verdict), verdict: r.verdict, outDir: r.outDir, results: r.results, ...errorDetail(r.results), answers: answersOf(r.results) }
}

/** An error message plus its cause's code and message, so "fetch failed" says why (DNS, TLS, refused). */
export function describeError(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } } | null
  const base = e?.message || String(err)
  const cause = e?.cause
  if (!cause || typeof cause !== 'object') return base
  const parts = [cause.code, cause.message].filter((x): x is string => typeof x === 'string' && x.length > 0)
  return parts.length ? `${base} (${parts.join(': ')})` : base
}

/** Run one review. Never throws: every failure becomes a printed reason and exit code 4. */
export async function runPrReview(args: RunArgs, given: RunDeps): Promise<RunResult> {
  // The run's place in the line for a review slot is taken here, once, and kept for every ask of this run (phase 1, then phase 2).
  const deps: RunDeps = { ...given, queueOrder: given.queueOrder ?? newOrder(Date.now()), quotaWait: given.quotaWait ?? { spentMs: 0, rounds: 0 } }
  try {
    return args.work ? await runWork(args, deps) : args.branch !== undefined ? await runBranch(args, deps) : await runChecked(args, deps)
  } catch (err: any) {
    const detail = describeError(err)
    deps.print(`cannot review: ${detail}`)
    return { exitCode: EXIT.cannotRun, detail }
  }
}

export const USAGE = `Usage: mentat-pr-review OWNER/REPO PR_NUMBER [--context FILE] [--ci-only] [--whole-after-cap] [--out DIR] [--result-file FILE] [--config FILE]
       mentat-pr-review OWNER/REPO PR_NUMBER --delta-from SHA --repo-dir DIR [--full-text-exclude GLOBS] [--delta-after-cap] [...]
       mentat-pr-review OWNER/REPO PR_NUMBER --auto-delta --repo-dir DIR [--delta-after-cap] [...]
         [--repo-dir DIR --tdd-red SHA [--tdd-failing-tests-file FILE] [--tdd-opt-out "ID: REASON"]... [--tdd-test-paths GLOB,GLOB]]
       mentat-pr-review --work --repo-dir DIR [--base REF] [--delta-after-cap] [--context FILE] [--result-file FILE] [--out DIR] [--config FILE]

Waits for CI on the PR's live head (prints failing job log tails and exits 2 on
failure), then runs each reviewer configured in Mentat's settings read-only on
the base...head diff. Exit 0 when every reviewer answers "No findings.",
1 on findings, 3 when a reviewer errored or answered empty (after one retry), 4 when the review
could not run.

With --delta-from, only the changes since that earlier reviewed head are reviewed: every
changed line of "git diff SHA HEAD" plus the full text of each changed source file that
is not on --full-text-exclude (comma-separated globs; default
"${DEFAULT_DELTA_FULL_TEXT_EXCLUDE}"; an empty value excludes nothing). --repo-dir is a repository
folder that already holds both commits. SHA must be an ancestor of the PR head, else the
run stops with exit 4 and an error verdict of kind not-ancestor. The run folder is
"...-<head12>-delta-<sha12>".

The review process the owner set in Mentat's Review tab applies to every run: its stances go in
front of the reviewers' prompt, a reviewer it switches off takes no part, and a run with fewer
reviewers than it asks for stops with exit 4. A whole-PR review past its round cap stops with exit 4
and names the --delta-from to use; --whole-after-cap reviews the whole pull request all the same.
After the verdict the tool prints a line starting "NEXT: " that says what the process asks for now.
With --auto-delta the tool picks instead of stopping: past the round cap it reviews only the changes
since the head reviewed last, when --repo-dir holds both commits and one leads to the other, and the
whole pull request otherwise, with a line that says why.

The process also caps the delta reviews of one pull request, and of one line of work in work mode
(a branch at one merge base). Every review is put on record for that; a delta review counts, and so
does any review of a head after the first whole rounds, so a history rewritten after every review
reaches the cap too. When the cap is reached and a review has findings, the "NEXT: " line says to
put the decision to the owner and not to fix and review again. A review of a further head, whole or
delta, stops with exit 4 in every flow and says that the head is not reviewed. --delta-after-cap
lets one head through: pass it only when the owner allowed one more review. A head whose review was given can
be reviewed again without it. A run takes its place in the record before the reviewers are asked: when
the record cannot be read or written the run stops with exit 4, and when the review cannot be put
on record after the reviewers answered the run ends with exit 3 and stores no verdict.

Work mode (--work) reviews committed work before a pull request exists, on any repository, with no
forge call and no CI wait. A configured forge token is read only to keep it out of what reviewers are
sent and of what is stored; a token file that is configured and cannot be read stops the run. --repo-dir is a folder of the worktree; the head is its HEAD
commit. The base is --base REF (a branch, tag or commit id), else the default branch of origin
(origin/HEAD, else origin/main, else origin/master; with none of them the run stops with exit 4 and
asks for --base). What is reviewed is the diff from the merge base of base and head to head; an empty
one stops with exit 4. Uncommitted changes are not reviewed, and one line says so when there are
any. The review process applies by itself: whole rounds are counted for the repository and branch,
and an earlier review counts only when its head is this head or an ancestor of it and it was
measured from this very merge base (a delta review only when the review it started from counts too).
After the base moved and was merged or rebased in, the next review is therefore a whole one and the
count starts again. Past the round cap the tool reviews only the changes since the head reviewed last that
counts (the delta input described above), and the whole diff when there is none. No git call runs a filter, hook, text conversion, external diff or file system monitor of
the repository. The run folder is "work/<repository>--<branch>-<id>-<head12>[-delta-<sha12>]" under
the same pr-review folder, and its verdict.json has kind "work" (repo, branch, head, base, baseRef,
fromHead, diffHash, round). The repository is named OWNER/REPO from the URL of origin, else
local/<folder name>.

--result-file FILE (not with --ci-only) writes, at the end of every run, also one that stopped
early, one JSON object: { exitCode, verdict, outDir, round, next, detail, head, base, baseRef,
fromHead, scope, mode, answers }. verdict is clean, findings, error, ci-failed or cannot-run; detail gives
the reason for the last three. head is the commit reviewed, base the commit it was measured from,
scope whole or delta, fromHead the earlier head of a delta review, mode work or pr; answers are this run's reviewer
answers, one withheld when it holds the forge token or what looks like a secret. A file an earlier run
left at FILE is removed before the run starts (exit 4 when it cannot be). While the run goes on,
FILE.alive is rewritten every few seconds and stays; FILE.head names the commit once the reviewers start;
FILE.done holds the time the run ended, written right before FILE.

Besides the answer files, the run folder gets a verdict.json with the PR, head, diff hash,
overall and per-provider verdicts and error kinds, so other tools need not read the prose.

Branch mode reviews design documents before any PR exists, and writes nothing to the forge:

  mentat-pr-review OWNER/REPO --branch BRANCH --artifacts PATH[#HEADING] [PATH[#HEADING] ...]
                   [--repo-dir DIR] [--since SHA] [--context FILE] [--out DIR] [--config FILE]

BRANCH is resolved once to its tip in the git repository at --repo-dir (default: the current
directory), and every PATH (relative to the repository root, no .. and no symlinks) is read at
that tip, in full, or for PATH#HEADING only that heading's section. With --since SHA (the tip of
the last design review) the diff of those files since SHA is added. The reviewers judge plan,
requirements and architecture, not code. verdict.json gets kind "branch", the branch, the tip,
the artifacts and designHash (the SHA-256 of the exact review input). Give OWNER/REPO first:
--artifacts takes every argument up to the next option, and --branch, --artifacts and --since may
each be given once. A PATH#HEADING section is refused, with a request to name the whole file, when
the line that would end it is not clearly a top-level heading (a code fence or raw HTML that hides
one, an indented heading, a list item or quote continuation). The branch name is passed to the
reviewers as data in a fenced metadata block, and may hold no space, control or invisible character.
--repo-dir must be a repository that the author of the reviewed documents cannot write to (an engine-owned clone, see #38); the tool does not verify object hashes.

--tdd-red SHA adds the test-first evidence to the prompt: the diff SHA..head of the test paths, the red
run's failing test names and the acceptance criteria that opted out of a test, for the reviewers to judge
(was a test weakened, did the red run fail because of the new test, is each reason acceptable). SHA is the
red commit; it must be an ancestor of the PR head, in the repository --repo-dir names (the PR head must be
fetched there). --tdd-failing-tests-file names a text file with one failing test name per line.
--tdd-opt-out "AC-4: reason" is repeatable. --tdd-test-paths takes comma-separated globs (default
**/test/**,**/tests/**,**/__tests__/**,**/tests.*,*.test.*,*.spec.*,*_test.*,*_tests.*,test_*.py; a glob
without / matches the file name in any folder). verdict.json then also holds tddRed, and a run whose
evidence cannot be built ends with error kind tdd-evidence.`

export { CannotRun }

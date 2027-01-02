/**
 * Work mode, part 2: one review of committed work on a local branch, with no pull request, no
 * forge call, no token and no CI wait (`mentat-pr-review --work --repo-dir DIR [--base REF]`).
 *
 * What is reviewed is `merge-base(base, HEAD)..HEAD`. Under a review process the tool picks the
 * kind of review by itself: the whole diff up to the round cap, and past it only the changes since
 * the head reviewed last (the delta input of pr-review-delta.ts). Both inputs are built by
 * `buildDelta`, so the hardened git options, the binary placeholders and the coverage check are
 * the delta mode's own. Uncommitted changes are not reviewed.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports otherwise.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  clearVerdictFile,
  overallErrorKind,
  overallVerdict,
  providerVerdicts,
  scanErrorKind,
  scanForSecrets,
  VERDICT_FILE,
  VERDICT_SCHEMA,
  writeVerdictFile,
  type PrReviewConfig,
  type ProviderVerdict,
  type ReviewerResult,
  type ReviewVerdict,
  type VerdictErrorKind,
  type WorkVerdictFile
} from './pr-review.ts'
import { DeltaError, buildDelta, buildDeltaPrompt, deltaFieldsOf, drawFence, type DeltaBuild, type DeltaVerdictFields } from './pr-review-delta.ts'
import { NOT_RECORDED_STEP, notRecorded, pendingMaxAgeMs, takePlace, workCapKey, type FoundReview, type ReviewPlace } from './pr-review-delta-cap.ts'
import { holdVerdict } from './pr-review-held-verdict.ts'
import { runGit, toplevel } from './pr-review-git.ts'
import { fastWorkKey, phaseTwo, screenChange } from './pr-review-fast.ts'
import { buildWorkPrompt } from './pr-review-prompt.ts'
import {
  WORK_RUNS_FOLDER,
  chooseReviewScope,
  nextStep,
  reviewerShortfall,
  workHistory,
  workRunDirName,
  reviewedRuns,
  lastReviewedHead,
  workRuns
} from './pr-review-process.ts'
import { WorkError, continuesReview, isAncestor, mergeBaseOf, readTreeState, readWorkHead, originRepository, repositoryKey, resolveWorkBase, type GitRunner } from './pr-review-work-git.ts'

export { WorkError }
/** A review refused for the cap on delta reviews. It reviewed nothing, so the verdict a folder holds is left as it is. */
class WorkCapRefusal extends WorkError {}

export interface WorkRunArgs {
  repoDir: string
  /** The ref the work is measured against. Unset: the default branch of `origin`. */
  base?: string
  /** `--delta-after-cap`: the owner allowed one more review past the cap on delta reviews of the review process. */
  deltaAfterCap?: boolean
  /** `--for-pr N`: the review is also recorded for pull request N, so its whole rounds are counted with the pull request's. */
  forPr?: number
  readContext: () => string
  outDir?: string
}

export interface WorkRunDeps {
  config: PrReviewConfig
  now: () => number
  print: (line: string) => void
  stateDir: string
  /** Replaces how git is spawned (tests). */
  git?: GitRunner
  /** Draws the fence of a delta review's input (tests). */
  fence?: (texts: readonly string[]) => string
  /**
   * Secrets of this machine that must never reach a reviewer or a file: the forge token, when one
   * is configured. Read for the scan and for redaction only.
   */
  knownSecrets?: readonly string[]
  /** Told the commit under review right before the reviewers start. */
  onReview?: (head: string) => void
  /** Runs the reviewers on the prompt and writes their answers into `outDir`. */
  review: (prompt: string, runsDir: string, outDir: string, config: PrReviewConfig, fast?: boolean) => Promise<ReviewerResult[]>
}

export interface WorkRunResult {
  verdict: ReviewVerdict
  outDir: string
  results: ReviewerResult[]
  round: number
  next?: string
  /** Why a run whose reviewers answered ends as an error all the same. */
  detail?: string
  /** What the reviewers were shown: the head, the merge base it is measured from, the ref that base came from, and the earlier head of a delta review. */
  head: string
  base: string
  baseRef: string
  fromHead: string | null
  /** The work tree's top folder, the verdict file written for this review and, for a delta review, its delta fields: what a copy for a pull request needs. */
  root?: string
  saved?: WorkVerdictFile
  deltaFields?: DeltaVerdictFields
}

/** Room in the prompt above the diff cap for what is not the diff: the opening, the branch line and the author context. */
const PROMPT_OVERHEAD_BYTES = 2 * 4000 + 3000
/** Sends every changed file as its diff only: a whole review has no full-text part. */
const NO_FULL_TEXT: readonly string[] = ['*']

const messageOf = (err: unknown): string => (err as { message?: string } | null)?.message || String(err)

const TREE_NOTES: Record<'dirty' | 'maybe-dirty' | 'unknown', string> = {
  dirty: 'note: the work tree has uncommitted changes or untracked files. They are not reviewed: only committed work is.',
  'maybe-dirty': 'note: the work tree may have uncommitted changes or untracked files (a git filter is configured, and the tool runs none). They are not reviewed: only committed work is.',
  unknown: 'note: the work tree could not be checked for uncommitted changes. Only committed work is reviewed.'
}

/** Run one work review. Throws an `Error` whose message says why the review could not run. */
export async function runWorkReview(args: WorkRunArgs, deps: WorkRunDeps): Promise<WorkRunResult> {
  // The verdict an explicit --out folder holds is moved aside at once, so that a run that fails or is killed leaves none to be taken
  // for its own. Only a run refused for the cap puts it back: that run reviewed nothing, and the result that was there still stands.
  const held = args.outDir ? holdVerdict(args.outDir) : null
  if (held?.problem) deps.print(`warning: could not remove the previous ${VERDICT_FILE}: ${messageOf(held.problem)}`)
  const holds: { place?: ReviewPlace } = {}
  let refused = false
  try {
    return await runWorkFrom(args, deps, holds)
  } catch (err) {
    refused = err instanceof WorkCapRefusal
    throw err
  } finally {
    holds.place?.release()
    const problem = refused ? held?.restore() : held?.drop()
    if (problem) deps.print(`warning: could not ${refused ? 'put back' : 'remove'} the previous ${VERDICT_FILE}: ${messageOf(problem)}`)
  }
}

async function runWorkFrom(args: WorkRunArgs, deps: WorkRunDeps, holds: { place?: ReviewPlace }): Promise<WorkRunResult> {
  const { config, print } = deps
  const run = deps.git ?? runGit
  const startedAt = new Date(deps.now()).toISOString()
  const secrets = deps.knownSecrets ?? []
  const warn = (what: string, err: unknown) => print(`warning: ${what}: ${messageOf(err)}`)
  const clearOld = (dir: string) => {
    const err = clearVerdictFile(dir)
    if (err) warn(`could not remove the previous ${VERDICT_FILE}`, err)
  }
  const shortfall = reviewerShortfall(config)
  if (shortfall) throw new WorkError(`${shortfall}: set a reviewer command in Mentat's settings (prReviewCodexCommand, prReviewClaudeCommand or prReviewGoogleCommand) and see the Review tab`)
  const context = args.readContext()

  let isDir = false
  try {
    isDir = fs.statSync(args.repoDir).isDirectory()
  } catch {
    // reported below
  }
  if (!isDir) throw new WorkError(`--repo-dir ${args.repoDir} is not a folder`)
  const root = await toplevel(args.repoDir)
  const { head, branch } = await readWorkHead(run, root)
  const baseRef = await resolveWorkBase(run, root, args.base)
  const base = await mergeBaseOf(run, root, baseRef, head)
  const repo = await repositoryKey(run, root)
  print(`${repo} branch ${branch} head ${head} base ${baseRef.ref} (merge base ${base})`)
  const tree = await readTreeState(run, root)
  if (tree !== 'clean') print(TREE_NOTES[tree])
  if (base === head) throw new WorkError(`HEAD has no commit that ${baseRef.ref} lacks, so there is nothing to review: commit the work first, or name another base with --base REF`)

  const runsDir = path.join(deps.stateDir, 'pr-review')
  // Which earlier runs count is told by the commits, never by the branch name alone (pr-review-process.ts, `workHistory`).
  const runs = workRuns(runsDir, repo, branch)
  const history = await workHistory(runs, head, base, (earlier, later) => isAncestor(run, root, earlier, later))
  if (history.ignored) print(`note: ${history.ignored} earlier review${history.ignored === 1 ? '' : 's'} under this branch name ${history.ignored === 1 ? 'does' : 'do'} not count here: the reviewed head does not lead to this one (another line of work, or the history was rewritten), or the review was measured from another merge base (the base has moved, or another base was named).`)
  const scope = await chooseReviewScope(config.process, history.wholeRound, history.lastHead, async () => true)
  const fromHead = scope.kind === 'delta' ? scope.fromHead : null
  // A review given for a pull request counts with the pull request's own rounds: the whole rounds it already had, reviewed here or by the pull request flow, are spent.
  if (args.forPr !== undefined && scope.kind === 'whole' && config.process) {
    // The whole reviews of both histories, each head once: those of the pull request flow and copies, and those this work had here.
    const wholeHeads = new Set([
      ...reviewedRuns(runsDir, repo, args.forPr).filter((r) => r.fromHead === null && r.head !== head).map((r) => r.head),
      ...runs.filter((r) => r.base === base && r.fromHead === null && r.head !== head && (r.verdict === 'clean' || r.verdict === 'findings')).map((r) => r.head)
    ])
    const round = wholeHeads.size + 1
    if (round > config.process.wholeRoundCap) {
      // The head to start from is the one reviewed last that this head leads to: one reviewed here first, else the pull request's own.
      const last = history.lastHead ?? lastReviewedHead(runsDir, repo, args.forPr, head)
      throw new WorkError(
        `pull request #${args.forPr} has had ${round - 1} whole-PR reviews and whole rounds stop at ${config.process.wholeRoundCap}, so this would be round ${round}. ` +
          `Review only the changes since the last reviewed head${last ? ` (${last})` : ''}: push the branch and use review_work with pr, or review that delta here.`
      )
    }
  }
  if (args.forPr !== undefined && scope.kind === 'delta' && config.process && !args.deltaAfterCap) {
    // The delta reviews of both histories, each head once: those of the pull request flow and copies, and those this work had here.
    const counted = new Set([
      ...reviewedRuns(runsDir, repo, args.forPr).filter((r) => r.fromHead !== null && r.head !== head).map((r) => r.head),
      ...runs.filter((r) => r.base === base && r.fromHead !== null && r.head !== head && (r.verdict === 'clean' || r.verdict === 'findings')).map((r) => r.head)
    ])
    if (counted.size >= config.process.deltaReviewCap) {
      throw new WorkError(`pull request #${args.forPr} has had ${counted.size} delta reviews and the cap is ${config.process.deltaReviewCap}: the decision is the owner's. Do not review another head until the owner has decided; if the owner allows one more, repeat with delta_after_cap.`)
    }
  }
  if (scope.kind === 'whole' && scope.note) print(`note: ${scope.note}.`)
  if (fromHead) print(`delta review: only the changes since ${fromHead}, the head reviewed last (whole rounds stop at round ${config.process?.wholeRoundCap}).`)
  // The cap on delta reviews, before the earlier verdict of this head is cleared and before anything is built. Every review is put on record for
  // the branch at this merge base, and this run takes its place there: once the cap is reached no further head is reviewed, whole or delta, and a
  // record that cannot be written stops the run here. The heads are counted whether or not they lead to this head: after an amend, a squash or a
  // rebase onto the same base the tool picks a whole review, and that must not start the count again.
  if (config.process) {
    const found: FoundReview[] = runs.flatMap((r) =>
      r.base === base && (r.verdict === 'clean' || r.verdict === 'findings') ? [{ head: r.head, kind: r.fromHead === null ? ('whole' as const) : ('delta' as const), verdict: r.verdict, finishedAt: r.finishedAt }] : []
    )
    const taken = takePlace(runsDir, workCapKey(repo, branch, base), found, {
      head,
      kind: fromHead ? 'delta' : 'whole',
      limits: { cap: config.process.deltaReviewCap, wholeCap: config.process.wholeRoundCap },
      allowed: !!args.deltaAfterCap,
      flow: 'work',
      now: deps.now(),
      maxAgeMs: pendingMaxAgeMs(config)
    })
    if (taken.refusal !== null) throw new WorkCapRefusal(taken.refusal)
    holds.place = taken.place
  }
  const outDir = args.outDir ?? path.join(runsDir, WORK_RUNS_FOLDER, workRunDirName(repo, branch, head, fromHead))
  if (!args.outDir) clearOld(outDir)

  const identity = { schema: VERDICT_SCHEMA as typeof VERDICT_SCHEMA, kind: 'work' as const, repo, branch, head, base, baseRef: baseRef.ref, fromHead, startedAt }
  let lastSaved: WorkVerdictFile | undefined
  const save = (rest: { diffHash: string | null; round: number | null; verdict: ReviewVerdict; errorKind: VerdictErrorKind | null; providers: ProviderVerdict[] }) => {
    try {
      const verdict: WorkVerdictFile = { ...identity, ...rest, finishedAt: new Date(deps.now()).toISOString() }
      writeVerdictFile(outDir, verdict)
      lastSaved = verdict
    } catch (err) {
      warn(`could not write ${VERDICT_FILE}`, err)
    }
  }
  const stop = (errorKind: VerdictErrorKind, diffHash: string | null, message: string): never => {
    save({ diffHash, round: null, verdict: 'error', errorKind, providers: [] })
    throw new WorkError(message)
  }

  const capBytes = config.maxDiffKb * 1024
  let built: DeltaBuild
  try {
    built = await buildDelta({ repoDir: root, fromHead: fromHead ?? base, head, maxInputBytes: capBytes, git: run, ...(fromHead ? {} : { fullTextExclude: NO_FULL_TEXT }) })
  } catch (err) {
    const kind = err instanceof DeltaError && err.kind === 'too-large' ? 'too-large' : 'git'
    return stop(kind, null, `could not build the ${fromHead ? 'delta' : 'diff'} to review: ${messageOf(err)}`)
  }
  if (!built.coverage.ok) return stop('coverage', built.diffHash, `the review input does not cover every change, so it is not sent to reviewers: ${built.coverage.problems.slice(0, 5).join('; ')}`)

  // A whole review sends the diff alone; a delta review the diff and the full text of the changed source files.
  const input = fromHead ? built.input : built.diff
  let prompt: string
  const fence = (deps.fence ?? drawFence)([input, context, branch, repo])
  if (fromHead) {
    prompt = buildDeltaPrompt({ repo, number: 0, title: '', base, head, fromHead, ciNote: '', context, input: built.renderInput(fence), fence, work: { branch } })
  } else {
    prompt = buildWorkPrompt({ repo, branch, base, baseRef: baseRef.ref, head, context, diff: built.diff, fence })
  }
  // As the pull-request flow scans: the input under the size cap, the whole prompt, and what git printed before a NUL or a name was escaped.
  const reasons = [
    ...new Set([
      ...scanForSecrets(input, capBytes, secrets),
      ...scanForSecrets(prompt, capBytes + PROMPT_OVERHEAD_BYTES, secrets),
      ...(built.rawInput.trim() ? scanForSecrets(built.rawInput, Number.MAX_SAFE_INTEGER, secrets) : []),
      ...(built.rawPaths.length ? scanForSecrets(built.rawPaths.join('\n'), Number.MAX_SAFE_INTEGER, secrets) : [])
    ])
  ]
  if (reasons.length) return stop(scanErrorKind(reasons), built.diffHash, `not sending this work to reviewers: ${reasons.join('; ')}.`)

  deps.onReview?.(head)
  if (config.process?.fastRounds && !fromHead && history.lastHead === null && !runs.some(r => r.head === head && r.base === base && r.reviewed)) {
    const repository = await originRepository(run, root, () => config.forgeApiUrl) ?? root
    const stop = await screenChange({
      config, runsDir, key: fastWorkKey(repository, branch), head, base, secrets, print,
      ancestor: (earlier, later) => isAncestor(run, root, earlier, later),
      outDir: args.outDir, continues: earlier => continuesReview(run, root, earlier, head),
      review: (fast, dir, recheck) => deps.review(buildWorkPrompt({
        repo, branch, base, baseRef: baseRef.ref, head, context: context + recheck, diff: built.diff,
        fence: recheck ? drawFence([input, context + recheck, branch, repo]) : fence, fast: true
      }), runsDir, dir, fast, true)
    })
    if (stop) return { ...stop, head, base, baseRef: baseRef.ref, fromHead }
  }
  const results = await deps.review(prompt, runsDir, outDir, phaseTwo(config))
  const verdict = overallVerdict(results)
  const round = history.round
  // The review goes on record before a verdict is stored: one that cannot be counted must not be there to merge on.
  let deltaRound: number | undefined
  if (holds.place && verdict !== 'error') {
    try {
      deltaRound = holds.place.settle(verdict, deps.now())
    } catch (err) {
      const detail = notRecorded(messageOf(err))
      print(`cannot count this review: ${detail}`)
      print(`NEXT: ${NOT_RECORDED_STEP}`)
      return { verdict: 'error', outDir, results, round, next: NOT_RECORDED_STEP, detail, head, base, baseRef: baseRef.ref, fromHead }
    }
  }
  save({ diffHash: built.diffHash, round, verdict, errorKind: overallErrorKind(results), providers: providerVerdicts(results, secrets) })
  print(`\nVERDICT ${verdict.toUpperCase()} ${repo} branch ${branch} ${head}`)
  const next = config.process ? nextStep(config.process, { kind: fromHead ? 'delta' : 'whole', verdict, round: history.wholeRound, deltaRound, head, flow: 'work', base: { ref: baseRef.ref, sha: base } }) : undefined
  if (next) print(`NEXT: ${next}`)
  return { verdict, outDir, results, round, ...(next ? { next } : {}), head, base, baseRef: baseRef.ref, fromHead, root, ...(lastSaved ? { saved: lastSaved } : {}), ...(fromHead ? { deltaFields: deltaFieldsOf(built) } : {}) }
}

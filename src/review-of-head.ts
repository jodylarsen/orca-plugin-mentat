/**
 * What the reviews on record say about one commit, read from the run folders that `review_work` leaves
 * (pr-review-mcp.ts) and from nowhere else: an agent's word about a review is never asked for.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ReviewFact } from './pr-body.ts'
import { RESULT_FILE, RUN_ID_RE, readRun, runsRoot } from './pr-review-mcp.ts'
import { deltaCounts, readReviewProcessFile, reviewedRuns, workRuns, type ReviewedRun } from './pr-review-process.ts'
import { readResultFile, type RunResultFile } from './pr-review-result.ts'
import { VERDICT_FILE, readVerdictFile } from './pr-review.ts'

const owed = (reason: string): ReviewFact => ({ state: 'owed', reason })

function runIds(root: string): string[] {
  try {
    return fs.readdirSync(root).filter((name) => RUN_ID_RE.test(name))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

/** What the commits of the work tree say about a review. Each must say no when it cannot tell. */
export interface CommitFacts {
  /** Whether a review measured from this commit covers all the pull request would merge. */
  covers: (base: string) => Promise<boolean>
  /** Whether the first commit is the second or an ancestor of it. */
  isAncestor: (earlier: string, later: string) => Promise<boolean>
}

interface FinishedReview {
  runId: string
  startedAt: number
  result: RunResultFile
}

function finishedReviews(stateDir: string, head: string): FinishedReview[] {
  const root = runsRoot(stateDir)
  return runIds(root).flatMap((runId) => {
    const dir = path.join(root, runId)
    const run = readRun(dir)
    const read = readResultFile(path.join(dir, RESULT_FILE))
    return run && read.ok && read.result.head === head ? [{ runId, startedAt: run.startedAt, result: read.result }] : []
  })
}

/**
 * Whether a clean delta review rests on enough whole reviews, by the rule of the owner's review process
 * (`deltaCounts`), told from the verdict files the review tool keeps. For work without a pull request
 * only runs from the same merge base on commits that lead to this one count, as in `workHistory`.
 */
async function deltaStands(stateDir: string, { outDir, head, fromHead }: RunResultFile, isAncestor: CommitFacts['isAncestor']): Promise<boolean> {
  const read = outDir === null ? null : readVerdictFile(path.join(outDir, VERDICT_FILE))
  if (!read?.ok || head === null) return false
  const { verdict } = read
  if ((verdict.kind !== 'delta' && verdict.kind !== 'work') || fromHead === null || verdict.fromHead !== fromHead || verdict.head !== head || verdict.verdict !== 'clean') return false
  const runsDir = path.join(stateDir, 'pr-review')
  let earlier: readonly ReviewedRun[]
  if (verdict.kind === 'delta') earlier = reviewedRuns(runsDir, verdict.repo, verdict.number)
  else {
    const same = workRuns(runsDir, verdict.repo, verdict.branch).filter((r) => r.reviewed && r.base === verdict.base)
    const leads = await Promise.all(same.map((r) => r.head === head || isAncestor(r.head, head)))
    earlier = same.filter((_, i) => leads[i])
  }
  return deltaCounts({ head, fromHead, finishedAt: Date.parse(verdict.finishedAt) }, earlier, readReviewProcessFile(stateDir).process.wholeRoundCap)
}

/**
 * The newest finished review of exactly `head` decides; an earlier clean one does not outlive a later
 * run that found something or failed. As the session driver judges it, findings on a commit are
 * outweighed only by a later whole review of it, and a clean delta review counts only when it rests on
 * enough whole ones.
 */
export async function reviewOfHead(stateDir: string, head: string, commits: CommitFacts): Promise<ReviewFact> {
  const all = finishedReviews(stateDir, head)
  const hasFindings = all.some((r) => r.result.verdict === 'findings')
  const counting = all.filter((r) => !(hasFindings && r.result.verdict === 'clean' && r.result.scope !== 'whole'))
  const newest = counting.reduce<FinishedReview | null>((best, r) => (!best || r.startedAt > best.startedAt ? r : best), null)
  if (!newest) return owed('no finished review of this commit is on record')
  const { runId, result } = newest
  if (result.verdict !== 'clean' || result.base === null || result.scope === null) {
    return owed(`the newest review of this commit (run ${runId}) ended with ${result.verdict}${counting.length < all.length ? '; a clean review of only the later changes does not outweigh findings on the same commit' : ''}`)
  }
  if (!(await commits.covers(result.base))) return owed(`the newest review of this commit (run ${runId}) is clean, but was measured from another base (${result.base.slice(0, 12)}), so it does not cover everything this pull request would merge`)
  if (result.scope === 'delta' && !(await deltaStands(stateDir, result, commits.isAncestor))) return owed(`the newest review of this commit (run ${runId}) is clean, but it covers only the changes since ${result.fromHead?.slice(0, 12)}, and the whole reviews it needs before it are not on record`)
  return { state: 'clean', runId, head, base: result.base, round: result.round, scope: result.scope }
}

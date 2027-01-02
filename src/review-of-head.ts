/**
 * What the reviews on record say about one commit, read from the run folders that `review_work` leaves
 * (pr-review-mcp.ts) and from nowhere else: an agent's word about a review is never asked for.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ReviewFact } from './pr-body.ts'
import { RESULT_FILE, RUN_ID_RE, STALE_MS, readRun, runsRoot, type RunRecord } from './pr-review-mcp.ts'
import { deltaCounts, readReviewProcessFile, reviewedRuns, workRuns, type ReviewedRun } from './pr-review-process.ts'
import { lastHeartbeat, readEnd, readResultFile, readReviewedHead, type RunResultFile } from './pr-review-result.ts'
import { VERDICT_FILE, readVerdictFile } from './pr-review.ts'

const owed = (reason: string): ReviewFact => ({ state: 'owed', reason })

function runIds(root: string): string[] {
  try {
    return fs.readdirSync(root).filter((name) => RUN_ID_RE.test(name)).sort()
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
  /** Null when the result does not say, as those of older versions. */
  finishedAt: number | null
  /** `madeFor`. */
  repository: string | null | undefined
  result: RunResultFile
}

/** A review whose outcome is not known: it may have found something. */
interface UnknownReview {
  runId: string
  /** Whether it is certain that it is a review of this commit; false when its folder does not say of which. */
  isOfHead: boolean
  /** Why its outcome is not known. Without a result it `ended` by its own mark, or may be `running`, or nothing says when it ended (`no-end`). */
  why: 'unreadable' | 'ended' | 'running' | 'no-end'
  /** The latest it can have ended; Infinity unless that is proven. */
  endedAt: number
}

const modifiedAt = (file: string): number => {
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return Infinity
  }
}

/** What a run left beside its result: when it ended by its own mark, and when it last said it was alive. */
interface RunSigns {
  end: number | null
  lastAlive: number | null
}

/**
 * The run in this folder when it reached the reviewers and has no result that can be read, unless it
 * reviewed another commit. A run without a result that names no commit never had a reviewer start.
 * One without a result is dated only by the mark it left at its end, never by its start or its last sign of
 * life: those can fail to be written while the reviewers go on.
 */
function unknownReview(runId: string, file: string, isMissing: boolean, signs: RunSigns, head: string, now: number): UnknownReview | null {
  const reviewed = readReviewedHead(file)
  if (reviewed.ok ? reviewed.head !== head : isMissing && reviewed.missing) return null
  const isOfHead = reviewed.ok
  if (!isMissing) return { runId, isOfHead, why: 'unreadable', endedAt: modifiedAt(file) }
  if (signs.end !== null) return { runId, isOfHead, why: 'ended', endedAt: signs.end }
  const isRunning = signs.lastAlive !== null && now - signs.lastAlive <= STALE_MS
  return { runId, isOfHead, why: isRunning ? 'running' : 'no-end', endedAt: Infinity }
}

/** The result of a run and its signs. A result that is missing is looked for again after the signs were read: the run can end between the two. */
function readOutcome(file: string): { read: ReturnType<typeof readResultFile>; signs: RunSigns } {
  const first = readResultFile(file)
  const signs = { end: readEnd(file), lastAlive: lastHeartbeat(file) }
  return { read: !first.ok && first.missing ? readResultFile(file) : first, signs }
}

/**
 * The repository a review was made for: the one a pull request was read from, or the one origin named when
 * committed work was reviewed (null when that has no name). Undefined, which equals no repository, when it is
 * not certain: the run record and the result must both say which of the two was reviewed, and say the same.
 * Origin's name in the record of a pull request's run is not the forge that pull request was read from.
 */
function madeFor(result: RunResultFile, run: RunRecord | null): string | null | undefined {
  if (!run || run.mode !== result.mode) return undefined
  if (result.mode === 'pr') return result.repository
  return result.mode === 'work' ? (run.repository ?? null) : undefined
}

function reviewsOnRecord(stateDir: string, head: string, now: number): { finished: FinishedReview[]; unknown: UnknownReview[] } {
  const root = runsRoot(stateDir)
  const finished: FinishedReview[] = []
  const unknown: UnknownReview[] = []
  for (const runId of runIds(root)) {
    const file = path.join(root, runId, RESULT_FILE)
    const { read, signs } = readOutcome(file)
    if (read.ok) {
      // A run that broke after its reviewers started leaves a result without a commit.
      const reviewed = read.result.head === null ? readReviewedHead(file) : null
      if ((reviewed?.ok ? reviewed.head : read.result.head) === head) finished.push({ runId, finishedAt: read.result.finishedAt ?? null, repository: madeFor(read.result, readRun(path.join(root, runId))), result: read.result })
      continue
    }
    const review = unknownReview(runId, file, read.missing, signs, head, now)
    if (review) unknown.push(review)
  }
  return { finished, unknown }
}

function unknownText({ runId, isOfHead, why }: UnknownReview): string {
  if (!isOfHead) return `the result of review run ${runId} cannot be read, and its folder does not say which commit it reviewed, so it may be a review of this one. The owner looks at that folder below pr-review/mcp-runs in the state folder and removes it`
  if (why === 'no-end') return `a review of this commit (run ${runId}) has left no result, and nothing says when it ended, so what it found is not known and no other review can be told to be later. The owner looks at that folder below pr-review/mcp-runs in the state folder and removes it`
  const state = { unreadable: 'a result that cannot be read', ended: 'left no result: it ended, and its result was not written or was removed', running: 'left no result: it is still running, or it was stopped' }[why]
  return `a review of this commit (run ${runId}) has ${state}, so what it found is not known. Only a clean review that finishes after it counts`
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

/** The review that finished last; one that does not say when counts as `unknownAt`. */
const lastOf = (reviews: readonly FinishedReview[], unknownAt: number): FinishedReview | null =>
  reviews.reduce<FinishedReview | null>((best, r) => (!best || (r.finishedAt ?? unknownAt) > (best.finishedAt ?? unknownAt) ? r : best), null)

/**
 * The verdict on exactly `head`. Reviews of one commit can overlap, so the time each finished decides and
 * not the time it started: a review that ended with anything but clean blocks, unless a clean one finished
 * strictly later than every one of those. A time that is not known counts against the clean verdict. As the
 * session driver judges it, findings on a commit are outweighed only by a later whole review of it, and a
 * clean delta review counts only when it rests on enough whole ones. A review whose outcome is not known
 * is never left out: a clean one counts only when it finished after it, and none does while such a review
 * cannot be told to be about another commit.
 *
 * `repository` is what `origin` names now (`repositoryIdOf`). A clean review counts only when it was made for
 * the same one: a fork can have the same commits. Every other outcome counts whatever it was made for.
 */
export async function reviewOfHead(stateDir: string, repository: string | null, head: string, commits: CommitFacts, now: number): Promise<ReviewFact> {
  const { finished: all, unknown } = reviewsOnRecord(stateDir, head, now)
  const hasFindings = all.some((r) => r.result.verdict === 'findings')
  const blocking = lastOf(all.filter((r) => r.result.verdict !== 'clean'), Infinity)
  const everyClean = all.filter((r) => r.result.verdict === 'clean')
  const clean = everyClean.filter((r) => r.repository === repository)
  const newest = lastOf(clean.filter((r) => !hasFindings || r.result.scope === 'whole'), -Infinity)
  if (blocking && (!newest || (newest.finishedAt ?? -Infinity) <= (blocking.finishedAt ?? Infinity))) {
    const isOnlyDelta = hasFindings && clean.some((r) => r.result.scope !== 'whole')
    // A review that ended because a reviewer is out of quota says which one and when it is back: that is what the caller waits for.
    const waiting = blocking.result.verdict === 'error' ? [...(blocking.result.detail ?? '').matchAll(/waiting for reviewer ([^,;()]{1,40}), expected back (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/g)] : []
    if (waiting.length) return owed(`${waiting.map((w) => w[0]).join('; ')} (run ${blocking.runId} has ended; the other reviewers' answers do not make a clean review, so start a new review once ${waiting.length > 1 ? 'they are' : 'it is'} back)`)
    return owed(`the newest review of this commit (run ${blocking.runId}) ended with ${blocking.result.verdict}${isOnlyDelta ? '; a clean review of only the later changes does not outweigh findings on the same commit' : ''}`)
  }
  const inDoubt = unknown.find((r) => !r.isOfHead || (newest?.finishedAt ?? -Infinity) <= r.endedAt)
  if (inDoubt) return owed(unknownText(inDoubt))
  const foreign = lastOf(everyClean, -Infinity)
  if (!newest && foreign && !foreign.repository) return owed(`the clean review of this commit (run ${foreign.runId}) does not say which repository it was made for, so it counts for none. Review the commit again`)
  if (!newest && foreign) return owed(`the clean review of this commit (run ${foreign.runId}) was made for ${foreign.repository}, and origin is ${repository ?? 'no repository that can be told'} now`)
  if (!newest) return owed('no finished review of this commit is on record')
  const { runId, result } = newest
  if (result.base === null || result.scope === null) return owed(`the newest review of this commit (run ${runId}) does not say what it covered`)
  if (!(await commits.covers(result.base))) return owed(`the newest review of this commit (run ${runId}) is clean, but was measured from another base (${result.base.slice(0, 12)}), so it does not cover everything this pull request would merge`)
  if (result.scope === 'delta' && !(await deltaStands(stateDir, result, commits.isAncestor))) return owed(`the newest review of this commit (run ${runId}) is clean, but it covers only the changes since ${result.fromHead?.slice(0, 12)}, and the whole reviews it needs before it are not on record`)
  return { state: 'clean', runId, head, base: result.base, round: result.round, scope: result.scope }
}

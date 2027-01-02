/**
 * Copies the verdict of a local work review into the folder of a pull request, where the session driver
 * and the supervisor read verdicts (`<runs dir>/<owner>__<repo>-<number>-<head12>[-delta-<from12>]`), so that
 * a merge can cite it and the round is counted with the pull request's own.
 *
 * Nothing here widens what a review proves. The copy is made only when the forge itself says that the pull
 * request is open, that its head is the commit reviewed, and that the review was measured from the merge
 * base of the pull request's base and that head; anything else is refused with the reason, never repaired.
 * A review that ended in an error is not copied.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports only.
 */
import type { DeltaVerdictFields } from './pr-review-delta.ts'
import { VERDICT_SCHEMA, ciBlocksReview, type CiOutcome, type VerdictFile, type WorkVerdictFile } from './pr-review.ts'

/** What the forge said of the pull request, as far as the copy needs it. */
export interface PullFacts {
  state: string
  headSha: string
  baseSha: string
}

export interface MirrorRequest {
  work: WorkVerdictFile
  number: number
  pull: PullFacts
  /** Whether the merge base of the pull request's base and the reviewed head is the base the review started from. */
  baseCovered: boolean
  /** The combined CI state of the head, read once: `pending` while it has not settled. Only a head whose CI passed or that has none is recorded. */
  ci: CiOutcome | 'pending'
  /** The delta fields of a delta review, else absent. */
  delta?: DeltaVerdictFields
  /** For a delta review: whether the pull request already has a verdict for `fromHead`, so that the chain of reviews has no gap. */
  fromHeadRecorded?: boolean
}

export type MirrorPlan = { ok: true; dirName: string; verdict: VerdictFile } | { ok: false; reason: string }

/** The folder name the pull request's own runs use. */
export function mirrorDirName(repo: string, number: number, head: string, fromHead: string | null): string {
  return `${repo.replace('/', '__')}-${number}-${head.slice(0, 12)}${fromHead ? `-delta-${fromHead.slice(0, 12)}` : ''}`
}

/** Why `repo` cannot be a repository the forge knows, else null. */
export function repoProblem(repo: string): string | null {
  return repo.startsWith('local/') || !/^[^/\s]+\/[^/\s]+$/.test(repo) ? `the repository ${JSON.stringify(repo.slice(0, 80))} is not an OWNER/REPO that origin names` : null
}

/** Decide whether a work verdict may stand for a pull request, and build the verdict file when it may. */
export function planMirror(req: MirrorRequest): MirrorPlan {
  const { work, number, pull, delta } = req
  if (!Number.isSafeInteger(number) || number < 1) return { ok: false, reason: 'the pull request number is not a positive whole number' }
  const badRepo = repoProblem(work.repo)
  if (badRepo) return { ok: false, reason: badRepo }
  if (work.verdict === 'error') return { ok: false, reason: 'the review ended in an error, which is no review to cite' }
  if (pull.state !== 'open') return { ok: false, reason: `the pull request is ${pull.state || 'unknown'}, not open` }
  if (pull.headSha !== work.head) return { ok: false, reason: `the pull request head is ${pull.headSha.slice(0, 12) || 'unknown'} and the review was of ${work.head.slice(0, 12)}: push the reviewed commit first` }
  if (!req.baseCovered) return { ok: false, reason: `the review started at ${work.base.slice(0, 12)}, which is not the merge base of the pull request's base ${pull.baseSha.slice(0, 12) || 'unknown'} and the head: review with --base set to the pull request's base branch` }
  if (req.ci === 'pending') return { ok: false, reason: 'CI on the head has not finished: repeat the review once it has, so that a verdict is not recorded for a head whose checks are still running' }
  if (ciBlocksReview(req.ci)) return { ok: false, reason: `CI on the head ended as "${req.ci}": fix it and review the new head` }
  if ((work.fromHead === null) !== (delta === undefined)) return { ok: false, reason: 'the delta fields do not match the kind of review' }
  if (delta && !req.fromHeadRecorded) return { ok: false, reason: `no review of ${delta.fromHead.slice(0, 12)}, where this delta review starts, is recorded for the pull request, so the chain of reviews has a gap: record a whole review first, or review the whole pull request` }
  const common = {
    schema: VERDICT_SCHEMA,
    repo: work.repo,
    number,
    head: work.head,
    base: pull.baseSha,
    diffHash: work.diffHash,
    round: work.round,
    ci: req.ci,
    verdict: work.verdict,
    errorKind: work.errorKind,
    providers: work.providers,
    startedAt: work.startedAt,
    finishedAt: work.finishedAt
  }
  const verdict: VerdictFile = delta ? { kind: 'delta', ...common, ...delta } : { kind: 'whole', ...common }
  return { ok: true, dirName: mirrorDirName(work.repo, number, work.head, work.fromHead), verdict }
}

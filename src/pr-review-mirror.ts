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
import { VERDICT_SCHEMA, type VerdictFile, type WorkVerdictFile } from './pr-review.ts'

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
  /** The delta fields of a delta review, else absent. */
  delta?: DeltaVerdictFields
}

export type MirrorPlan = { ok: true; dirName: string; verdict: VerdictFile } | { ok: false; reason: string }

/** The folder name the pull request's own runs use. */
export function mirrorDirName(repo: string, number: number, head: string, fromHead: string | null): string {
  return `${repo.replace('/', '__')}-${number}-${head.slice(0, 12)}${fromHead ? `-delta-${fromHead.slice(0, 12)}` : ''}`
}

/** Decide whether a work verdict may stand for a pull request, and build the verdict file when it may. */
export function planMirror(req: MirrorRequest): MirrorPlan {
  const { work, number, pull, delta } = req
  if (!Number.isSafeInteger(number) || number < 1) return { ok: false, reason: 'the pull request number is not a positive whole number' }
  if (work.repo.startsWith('local/') || !/^[^/\s]+\/[^/\s]+$/.test(work.repo)) return { ok: false, reason: `the repository ${JSON.stringify(work.repo.slice(0, 80))} is not an OWNER/REPO that origin names` }
  if (work.verdict === 'error') return { ok: false, reason: 'the review ended in an error, which is no review to cite' }
  if (pull.state !== 'open') return { ok: false, reason: `the pull request is ${pull.state || 'unknown'}, not open` }
  if (pull.headSha !== work.head) return { ok: false, reason: `the pull request head is ${pull.headSha.slice(0, 12) || 'unknown'} and the review was of ${work.head.slice(0, 12)}: push the reviewed commit first` }
  if (!req.baseCovered) return { ok: false, reason: `the review started at ${work.base.slice(0, 12)}, which is not the merge base of the pull request's base ${pull.baseSha.slice(0, 12) || 'unknown'} and the head: review with --base set to the pull request's base branch` }
  if ((work.fromHead === null) !== (delta === undefined)) return { ok: false, reason: 'the delta fields do not match the kind of review' }
  const common = {
    schema: VERDICT_SCHEMA,
    repo: work.repo,
    number,
    head: work.head,
    base: pull.baseSha,
    diffHash: work.diffHash,
    round: work.round,
    ci: null,
    verdict: work.verdict,
    errorKind: work.errorKind,
    providers: work.providers,
    startedAt: work.startedAt,
    finishedAt: work.finishedAt
  }
  const verdict: VerdictFile = delta ? { kind: 'delta', ...common, ...delta } : { kind: 'whole', ...common }
  return { ok: true, dirName: mirrorDirName(work.repo, number, work.head, work.fromHead), verdict }
}

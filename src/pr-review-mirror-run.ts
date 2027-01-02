/**
 * The step that copies a finished work review into the folder of its pull request (`--for-pr N`).
 * The forge is read only (one GET of the pull request); the merge base is asked of git in the work tree
 * of the review. Every failure is printed and leaves the review as it was: the copy is an addition, never
 * a condition of the review. See `pr-review-mirror.ts` for what must hold before a copy is made.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports only.
 */
import path from 'node:path'
import { writeVerdictFile } from './pr-review.ts'
import { planMirror, type PullFacts } from './pr-review-mirror.ts'
import type { WorkRunResult } from './pr-review-work.ts'

export interface MirrorDeps {
  /** Reads the pull request from the forge. Throws when the forge does not answer. */
  readPull: (repo: string, number: number) => Promise<PullFacts>
  /** Whether the merge base of `baseSha` and `head` in the work tree is `mergeBase`. False when it cannot be told. */
  mergeBaseIs: (root: string, baseSha: string, head: string, mergeBase: string) => Promise<boolean>
  /** `<state dir>/pr-review`. */
  runsDir: string
  print: (line: string) => void
}

const messageOf = (err: unknown): string => (err as { message?: string } | null)?.message || String(err)

/** Copy the verdict of `result` for pull request `number`. Returns the folder written, or null with the reason printed. */
export async function mirrorWorkReview(result: WorkRunResult, number: number, deps: MirrorDeps): Promise<string | null> {
  const { saved, root, deltaFields } = result
  const refuse = (reason: string): null => {
    deps.print(`note: this review was not recorded for pull request #${number}: ${reason}`)
    return null
  }
  if (!saved || !root) return refuse('the run wrote no verdict')
  if (result.verdict === 'error') return refuse('the review ended in an error')
  let pull: PullFacts
  try {
    pull = await deps.readPull(saved.repo, number)
  } catch (err) {
    return refuse(`the forge could not be read: ${messageOf(err)}`)
  }
  let baseCovered = false
  try {
    baseCovered = await deps.mergeBaseIs(root, pull.baseSha, saved.head, saved.base)
  } catch {
    baseCovered = false
  }
  const plan = planMirror({ work: saved, number, pull, baseCovered, ...(deltaFields ? { delta: deltaFields } : {}) })
  if (!plan.ok) return refuse(plan.reason)
  const dir = path.join(deps.runsDir, plan.dirName)
  try {
    writeVerdictFile(dir, plan.verdict)
  } catch (err) {
    return refuse(`the verdict could not be written: ${messageOf(err)}`)
  }
  deps.print(`Verdict recorded for ${saved.repo}#${number}: ${dir}`)
  return dir
}

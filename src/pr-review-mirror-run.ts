/**
 * The step that copies a finished work review into the folder of its pull request (`--for-pr N`).
 * The forge is read only (one GET of the pull request); the merge base is asked of the work tree of the
 * review. Every failure is printed and leaves the review as it was: the copy is an addition, never
 * a condition of the review. See `pr-review-mirror.ts` for what must hold before a copy is made.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports only.
 */
import fs from 'node:fs'
import path from 'node:path'
import { VERDICT_FILE, readVerdictFile, writeVerdictFile } from './pr-review.ts'
import { planMirror, repoProblem, type PullFacts } from './pr-review-mirror.ts'
import type { WorkRunResult } from './pr-review-work.ts'

export interface MirrorDeps {
  /** Reads the pull request from the forge. Throws when the forge does not answer. */
  readPull: (repo: string, number: number) => Promise<PullFacts>
  /** Whether the merge base of `baseSha` and `head` in the work tree is `mergeBase`. Throws when it cannot be computed (the commit is missing here). */
  mergeBaseIs: (root: string, baseSha: string, head: string, mergeBase: string) => Promise<boolean>
  /** `<state dir>/pr-review`. */
  runsDir: string
  print: (line: string) => void
}

export type MirrorOutcome = { recorded: true; dir: string } | { recorded: false; reason: string }

const messageOf = (err: unknown): string => (err as { message?: string } | null)?.message || String(err)

/** Whether a finished review of `head` is on record for the pull request: a verdict file in one of its folders. */
function hasRecordedReview(runsDir: string, repo: string, number: number, head: string): boolean {
  const prefix = `${repo.replace('/', '__')}-${number}-`.toLowerCase()
  let folders: string[] = []
  try {
    folders = fs.readdirSync(runsDir)
  } catch {
    return false
  }
  return folders.some((f) => {
    if (!f.toLowerCase().startsWith(prefix)) return false
    const read = readVerdictFile(path.join(runsDir, f, VERDICT_FILE))
    return read.ok && (read.verdict.kind === 'whole' || read.verdict.kind === 'delta') && read.verdict.head === head && read.verdict.verdict !== 'error'
  })
}

/**
 * Copy the verdict of `result` for pull request `number`. The outcome is printed too.
 * A verdict that is already there is never replaced: the folder is made exclusively, so the first writer wins.
 */
export async function mirrorWorkReview(result: WorkRunResult, number: number, deps: MirrorDeps): Promise<MirrorOutcome> {
  const { saved, root, deltaFields } = result
  const refuse = (reason: string): MirrorOutcome => {
    deps.print(`note: this review was not recorded for pull request #${number}: ${reason}`)
    return { recorded: false, reason }
  }
  if (!saved || !root) return refuse('the run wrote no verdict')
  if (result.verdict === 'error') return refuse('the review ended in an error')
  const badRepo = repoProblem(saved.repo)
  if (badRepo) return refuse(badRepo)
  let pull: PullFacts
  try {
    pull = await deps.readPull(saved.repo, number)
  } catch (err) {
    return refuse(`the forge could not be read: ${messageOf(err)}`)
  }
  let baseCovered: boolean
  try {
    baseCovered = await deps.mergeBaseIs(root, pull.baseSha, saved.head, saved.base)
  } catch (err) {
    return refuse(`the merge base with the pull request's base ${pull.baseSha.slice(0, 12)} could not be computed here (${messageOf(err).slice(0, 200)}): fetch origin and review again`)
  }
  const fromHeadRecorded = deltaFields ? hasRecordedReview(deps.runsDir, saved.repo, number, deltaFields.fromHead) : undefined
  const plan = planMirror({ work: saved, number, pull, baseCovered, ...(deltaFields ? { delta: deltaFields, fromHeadRecorded } : {}) })
  if (!plan.ok) return refuse(plan.reason)
  const dir = path.join(deps.runsDir, plan.dirName)
  try {
    fs.mkdirSync(deps.runsDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (err) {
    return refuse((err as { code?: string }).code === 'EEXIST' ? `a review of this commit is already recorded for the pull request in ${dir}, and it is not replaced` : `the folder could not be made: ${messageOf(err)}`)
  }
  try {
    writeVerdictFile(dir, plan.verdict)
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true })
    return refuse(`the verdict could not be written: ${messageOf(err)}`)
  }
  deps.print(`Verdict recorded for ${saved.repo}#${number}: ${dir}`)
  return { recorded: true, dir }
}

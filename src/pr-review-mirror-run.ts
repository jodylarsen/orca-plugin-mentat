/**
 * The step that copies a finished work review into the folder of its pull request (`--for-pr N`).
 * The forge is read only (one GET of the pull request); the merge base is asked of the work tree of the
 * review. Every failure is printed and leaves the review as it was: the copy is an addition, never
 * a condition of the review. See `pr-review-mirror.ts` for what must hold before a copy is made.
 *
 * Readers of these folders (the driver, the round count) count the folders and the verdict files in them and
 * ignore the `round` field, so a copy keeps the round its local run had.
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

/** Whether a finished review of `head` is on record for this pull request: a verdict file of this repository and number. */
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
    if (!read.ok || (read.verdict.kind !== 'whole' && read.verdict.kind !== 'delta')) return false
    const v = read.verdict
    // The folder name is a hint only (`a__b/c` and `a/b__c` share one): the verdict says whose it is.
    return v.repo.toLowerCase() === repo.toLowerCase() && v.number === number && v.head === head && v.verdict !== 'error'
  })
}

/** The name of a folder that holds `name` in any letter case, else null. Readers compare these names without case. */
function takenFolder(runsDir: string, name: string): string | null {
  try {
    return fs.readdirSync(runsDir).find((f) => f.toLowerCase() === name.toLowerCase()) ?? null
  } catch {
    return null
  }
}

/** Remove a folder this module made. Returns the reason when that failed; never throws. */
function dropQuietly(dir: string): string | null {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    return null
  } catch (err) {
    return messageOf(err)
  }
}

/**
 * Copy the verdict of `result` for pull request `number`. The outcome is printed too.
 * A folder that is there is never replaced. The verdict is written whole into a folder of its own and moved
 * into place, so a killed run leaves no empty folder that holds the name.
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
  // A pull request that is closed or at another head is refused for that reason, whatever the merge base is.
  const settled = pull.state === 'open' && pull.headSha === saved.head
  let baseCovered = false
  try {
    if (settled) baseCovered = await deps.mergeBaseIs(root, pull.baseSha, saved.head, saved.base)
  } catch (err) {
    return refuse(`the merge base with the pull request's base ${pull.baseSha.slice(0, 12)} could not be computed here (${messageOf(err).slice(0, 200)}): fetch origin and review again`)
  }
  const fromHeadRecorded = deltaFields ? hasRecordedReview(deps.runsDir, saved.repo, number, deltaFields.fromHead) : undefined
  const plan = planMirror({ work: saved, number, pull, baseCovered, ...(deltaFields ? { delta: deltaFields, fromHeadRecorded } : {}) })
  if (!plan.ok) return refuse(plan.reason)
  const dir = path.join(deps.runsDir, plan.dirName)
  const taken = takenFolder(deps.runsDir, plan.dirName)
  if (taken) return refuse(`a folder for this commit is already there for the pull request (${path.join(deps.runsDir, taken)}), and it is not replaced`)
  const staging = path.join(deps.runsDir, `.mirror-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`)
  try {
    fs.mkdirSync(deps.runsDir, { recursive: true, mode: 0o700 })
    writeVerdictFile(staging, plan.verdict)
    fs.renameSync(staging, dir)
  } catch (err) {
    const code = (err as { code?: string }).code
    const left = dropQuietly(staging)
    const why = code === 'EEXIST' || code === 'ENOTEMPTY' ? `a review of this commit is already recorded for the pull request in ${dir}, and it is not replaced` : `the verdict could not be recorded: ${messageOf(err)}`
    return refuse(left ? `${why}; the temporary folder ${staging} stays (${left})` : why)
  }
  deps.print(`Verdict recorded for ${saved.repo}#${number}: ${dir}`)
  return { recorded: true, dir }
}

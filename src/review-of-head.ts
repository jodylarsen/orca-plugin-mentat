/**
 * What the reviews on record say about one commit, read from the run folders that `review_work` leaves
 * (pr-review-mcp.ts) and from nowhere else: an agent's word about a review is never asked for.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ReviewFact } from './pr-body.ts'
import { RESULT_FILE, RUN_ID_RE, readRun, runsRoot } from './pr-review-mcp.ts'
import { readResultFile, type RunResultFile } from './pr-review-result.ts'

const owed = (reason: string): ReviewFact => ({ state: 'owed', reason })

function runIds(root: string): string[] {
  try {
    return fs.readdirSync(root).filter((name) => RUN_ID_RE.test(name))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

/**
 * The newest finished review of exactly `head` decides; an earlier clean one does not outlive a later
 * run that found something or failed. `covers` says whether a review measured from that commit covers
 * all the pull request would merge.
 */
export async function reviewOfHead(stateDir: string, head: string, covers: (base: string) => Promise<boolean>): Promise<ReviewFact> {
  const root = runsRoot(stateDir)
  let newest: { runId: string; startedAt: number; result: RunResultFile } | null = null
  for (const runId of runIds(root)) {
    const dir = path.join(root, runId)
    const run = readRun(dir)
    const read = readResultFile(path.join(dir, RESULT_FILE))
    if (!run || !read.ok || read.result.head !== head) continue
    if (!newest || run.startedAt > newest.startedAt) newest = { runId, startedAt: run.startedAt, result: read.result }
  }
  if (!newest) return owed('no finished review of this commit is on record')
  const { runId, result } = newest
  if (result.verdict !== 'clean' || result.base === null || result.scope === null) return owed(`the newest review of this commit (run ${runId}) ended with ${result.verdict}`)
  if (!(await covers(result.base))) return owed(`the newest review of this commit (run ${runId}) is clean, but was measured from another base (${result.base.slice(0, 12)}), so it does not cover everything this pull request would merge`)
  return { state: 'clean', runId, head, base: result.base, round: result.round, scope: result.scope }
}

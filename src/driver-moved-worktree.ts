/**
 * What is still known of a branch whose session is gone and whose worktree somebody took to another
 * branch (docs/session-driver.md section 4, rule 3b). Its tip is the last one the driver saw, and of the
 * tree, the files and the remote branch counts what the last pass on the branch found met. Everything
 * else is not known. Pure.
 */
import type { CriterionKind, DriverRecord, GitFact, WorkItem } from './driver-types'

const MOVED = 'the worktree is on another branch now'

const wasMet = ({ criteria }: DriverRecord, kind: CriterionKind): boolean => criteria.some((c) => c.kind === kind && c.status === 'met')

/** Git facts about the work's own branch. `now`: what git says of the branch the worktree is on. */
export function lastSeenGit(record: DriverRecord, work: WorkItem, tip: string, now: GitFact): GitFact {
  const { base, baseRef, mainCheckout, remoteRepo, remoteHost, lastCommitAt } = now
  const isPushed = wasMet(record, 'pushed')
  return {
    tip,
    branch: work.branch,
    dirty: 0,
    untracked: 0,
    ...(wasMet(record, 'committed') ? {} : { treeUnknown: MOVED }),
    ...(isPushed ? { upstream: `origin/${work.branch}`, ahead: 0 } : { upstream: null, ahead: null, remoteUnread: MOVED }),
    base,
    ...(baseRef !== undefined ? { baseRef } : {}),
    aheadOfBase: null,
    mergedIntoBase: null,
    mainCheckout,
    remoteRepo,
    remoteHost,
    lastCommitAt
  }
}

/** The files of `file-exists` criteria: those that were there. The ones in the worktree now belong to the other branch. */
export function lastSeenFiles({ work, criteria }: DriverRecord): Record<string, boolean> {
  const met = new Set(criteria.filter((c) => c.status === 'met').map((c) => c.id))
  return Object.fromEntries((work?.criteria ?? []).flatMap((c) => (c.kind === 'file-exists' && c.path && met.has(c.id) ? [[c.path, true]] : [])))
}

/** The merge base the diff guards last ran against at this tip, so that their receipts still count. */
export const lastMergeBase = ({ receipts }: DriverRecord, tip: string): string | null =>
  receipts.filter((r) => r.tip === tip && r.mergeBase).sort((a, b) => a.at - b.at).at(-1)?.mergeBase ?? null

/**
 * The merges of a work item (docs/session-driver.md, sections 3 and 4): the one the forge last reported,
 * which a pass that cannot read it does not undo, and those that went ahead before the checks were met:
 * what is remembered of each, and the owner's acknowledgement. The marks are kept with the work item,
 * one for each pull request, so they outlive a pass that cannot read the facts, a later merge, another
 * branch, a takeover and the session itself. Pure.
 */
import type { CriterionKind, CriterionResult, DriverRecord, OpenMerge, SessionFacts, UncheckedMerge, WorkItem } from './driver-types'
import { MAX_UNCHECKED_MERGES } from './driver-limits'
import { objectsIn } from './session-driver-guards'
import { forgeSilence, mergeCoverage, mergedWithout } from './work-item'

const isSameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))

/** Every merge of this work without its checks, oldest first, acknowledged or not. The previous version stored one, in a field of its own. */
const marksOf = ({ uncheckedMerge, uncheckedMerges }: WorkItem): UncheckedMerge[] => [...(uncheckedMerge ? [uncheckedMerge] : []), ...objectsIn(uncheckedMerges)]

/** The checks of a mark the owner has not acknowledged as missing yet. */
const openKinds = ({ kinds, acknowledged }: UncheckedMerge): CriterionKind[] => kinds.filter((kind) => !acknowledged?.kinds.includes(kind))

/** The merge this pass sees, and the checks it lacks. */
export interface SeenMerge {
  pr: number
  tip: string
  kinds: CriterionKind[]
}

function seenMerge(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): SeenMerge | null {
  const merge = mergeCoverage(facts, work)
  return merge?.state === 'covered' && facts.git ? { pr: merge.pr.number, tip: facts.git.tip, kinds: mergedWithout(work, facts, results) } : null
}

/**
 * The mark with what this pass knows of it, or null when nothing is missing any more. A check only goes
 * when it is seen met for this very pull request, or when the owner took it out of the criteria. CI and
 * the review are judged on the head that was merged; gates on the local tip, so at another tip they say
 * nothing about the merge.
 */
function updated(mark: UncheckedMerge, work: WorkItem, seen: SeenMerge | null, results: readonly CriterionResult[]): UncheckedMerge | null {
  const own = seen?.pr === mark.pr ? seen : null
  const isJudged = (kind: CriterionKind): boolean => own !== null && (kind !== 'gates-pass' || own.tip === mark.tip)
  const isWanted = (kind: CriterionKind): boolean => results.some((r) => r.kind === kind)
  const stands = (kind: CriterionKind): boolean => (isWanted(kind) ? !isJudged(kind) || own?.kinds.includes(kind) === true : work.source !== 'owner')
  const kinds = [...mark.kinds.filter(stands), ...(own?.kinds ?? []).filter((kind) => isJudged(kind) && !mark.kinds.includes(kind))]
  if (kinds.length === 0) return null
  return isSameList(kinds, mark.kinds) ? mark : { ...mark, kinds }
}

/** Room for one more: over the limit the oldest acknowledged mark goes. One the owner has not seen never does, so without such a mark the new one waits. */
function withMark(marks: readonly UncheckedMerge[], mark: UncheckedMerge): UncheckedMerge[] {
  if (marks.length < MAX_UNCHECKED_MERGES) return [...marks, mark]
  const settled = marks.findIndex((m) => openKinds(m).length === 0)
  return settled < 0 ? [...marks] : [...marks.filter((_, i) => i !== settled), mark]
}

/** The work item with what is known of its merges now; the same object when nothing changed. */
export function withMergeMarks(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[], now: number): WorkItem {
  const { uncheckedMerge: legacy, uncheckedMerges: _before, ...rest } = work
  const before = marksOf(work)
  const seen = seenMerge(work, facts, results)
  const kept = before.flatMap((mark) => updated(mark, work, seen, results) ?? [])
  const isNew = seen !== null && seen.kinds.length > 0 && !before.some((mark) => mark.pr === seen.pr)
  const marks = isNew ? withMark(kept, { ...seen, at: now }) : kept
  const changed = marks.length !== before.length || marks.some((mark, i) => mark !== before[i])
  if (!changed && !legacy) return work
  // An acknowledgement of what was shown before must not cover what is new.
  return { ...rest, ...(changed && before.length > 0 ? { rev: (work.rev ?? 0) + 1 } : {}), ...(marks.length > 0 ? { uncheckedMerges: marks } : {}) }
}

/** The work item with the merge the forge reports for it now. One read earlier stays while the pull request is not read, for the same tip and base. */
export function withMergeRead(work: WorkItem, facts: SessionFacts): WorkItem {
  const { mergeRead: known, ...rest } = work
  const { git, pr } = facts
  if (!git) return work
  const merge = mergeCoverage(facts, work)
  const isSame = known?.tip === git.tip && known.base === work.base
  if (merge?.state === 'covered') return isSame && known.pr === merge.pr.number ? work : { ...rest, mergeRead: { pr: merge.pr.number, tip: git.tip, base: work.base } }
  return !known || (isSame && pr === null) ? work : rest
}

/** Kinds that say the same with and without the merge: they are read from the worktree or set by the owner. */
const WITHOUT_MERGE: ReadonlySet<CriterionKind> = new Set<CriterionKind>(['committed', 'file-exists', 'owner-accepted'])
const PR_KINDS: ReadonlySet<CriterionKind> = new Set<CriterionKind>(['pr-open', 'ci-green', 'review-clean', 'pr-merged'])

/**
 * Which fact about a merge read earlier was not read in this pass, in words; null when nothing about it
 * is missing. `work` is the item as the last pass left it. A check that was already missing at the
 * merge, and is marked so, is no loss.
 */
export function unreadMerge(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): string | null {
  const { mergeRead: known } = work
  const { git, pr, prSource, review, reviewSource } = facts
  if (!known || !git || known.tip !== git.tip || known.base !== work.base) return null
  const before = `PR #${known.pr} was merged when it was last read.`
  if (pr === null) {
    const open = results.filter((r) => r.status !== 'met')
    const rests = open.some((r) => !WITHOUT_MERGE.has(r.kind)) || results.some((r) => PR_KINDS.has(r.kind))
    return rests ? `The pull request was not read: ${prSource === 'unconfigured' ? 'no forge is set up for this repository' : forgeSilence(facts)}. ${before}` : null
  }
  if (pr === 'none' || pr.number !== known.pr || mergeCoverage(facts, work)?.state !== 'covered') return null
  const marked = marksOf(work).find((mark) => mark.pr === pr.number)?.kinds ?? []
  const isLost = (kind: CriterionKind): boolean => results.some((r) => r.kind === kind) && !marked.includes(kind)
  if (pr.ci === 'unknown' && isLost('ci-green')) return `The CI state of PR #${pr.number} was not read. ${before}`
  if (review === null && reviewSource === 'error' && isLost('review-clean')) return `The review verdict of PR #${pr.number} was not read. ${before}`
  return null
}

/** The merge of this pass when it lacks a check and the work item has no room for its mark. */
export function unlistedMerge(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): SeenMerge | null {
  const seen = seenMerge(work, facts, results)
  return seen && seen.kinds.length > 0 && !marksOf(work).some((mark) => mark.pr === seen.pr) ? seen : null
}

/** The checks the merge at hand lacks. Without the facts, those of the newest merge known; none when later commits have checks of their own. */
export function shownUnverified(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): CriterionKind[] {
  const marks = marksOf(work)
  if (!facts.git || !facts.pr) return [...(marks.at(-1)?.kinds ?? [])]
  const seen = seenMerge(work, facts, results)
  if (!seen) return []
  return [...(marks.find((mark) => mark.pr === seen.pr) ?? unlistedMerge(work, facts, results) ?? { kinds: [] }).kinds]
}

/** The merges of this work that wait for the owner, oldest first. */
export function openMergesOf(work: WorkItem): OpenMerge[] {
  return marksOf(work).flatMap((mark) => {
    const unverified = openKinds(mark)
    return unverified.length > 0 ? [{ workKey: work.key, workRev: work.rev ?? 0, branch: work.branch, pr: mark.pr, tip: mark.tip, unverified }] : []
  })
}

const worksOf = ({ work, pastWork }: DriverRecord): WorkItem[] => [...(work ? [work] : []), ...objectsIn(pastWork).map((p) => p.work)].filter(Boolean)

/** The merges of this session, on this branch and on earlier ones, that wait for the owner. None for a session that is not driven at all. */
export const openMerges = (record: DriverRecord): OpenMerge[] => (record.rule === 'role' ? [] : worksOf(record).flatMap(openMergesOf))

/** Current or earlier work of the session, by its key. */
export const workByKey = (record: DriverRecord, key: string | undefined): WorkItem | undefined => worksOf(record).find((w) => w.key === key)

/** The one open merge of this work that was shown; undefined when none, or when the commit alone does not tell which. */
export function shownMerge(work: WorkItem, { tip, pr }: { tip?: string; pr?: number }): OpenMerge | undefined {
  const found = openMergesOf(work).filter((m) => m.tip === tip && (pr === undefined || m.pr === pr))
  return found.length === 1 ? found[0] : undefined
}

/** The owner knows that this pull request was merged without its checks. */
export function withMergeAcknowledged(record: DriverRecord, { workKey, pr }: Pick<OpenMerge, 'workKey' | 'pr'>, now: number): DriverRecord {
  const done = (work: WorkItem): WorkItem => {
    if (work.key !== workKey) return work
    const { uncheckedMerge: _legacy, ...rest } = work
    const uncheckedMerges = marksOf(work).map((mark) => (mark.pr === pr ? { ...mark, acknowledged: { kinds: [...mark.kinds], at: now } } : mark))
    return { ...rest, rev: (work.rev ?? 0) + 1, uncheckedMerges }
  }
  return {
    ...record,
    work: record.work && done(record.work),
    ...(record.pastWork ? { pastWork: objectsIn(record.pastWork).map((p) => ({ ...p, work: done(p.work) })) } : {})
  }
}

/**
 * Work that was merged before its checks were met (docs/session-driver.md, sections 3 and 4): what is
 * remembered of such a merge, and the owner's acknowledgement. It is kept with the work item, so it
 * outlives a pass that cannot read the facts, another branch, a takeover and the session itself. Pure.
 */
import type { CriterionKind, CriterionResult, DriverRecord, OpenMerge, SessionFacts, UncheckedMerge, WorkItem } from './driver-types'
import { objectsIn } from './session-driver-guards'
import { mergeCoverage, mergedWithout } from './work-item'

const isSameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))

/** The checks the merge still lacks. One found missing earlier only goes when it is seen to be met, or the owner took it out of the criteria. */
function missingChecks(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): CriterionKind[] {
  const found = mergedWithout(work, facts, results)
  const covered = mergeCoverage(facts, work)?.state === 'covered'
  const wanted = (kind: CriterionKind): boolean => results.some((r) => r.kind === kind)
  const stands = (kind: CriterionKind): boolean => (wanted(kind) ? !covered : work.source !== 'owner')
  const before = (work.uncheckedMerge?.kinds ?? []).filter((kind) => !found.includes(kind) && stands(kind))
  return [...before, ...found]
}

/** The work item with what is known of its merge now; the same object when nothing changed. */
export function withMergeMark(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[], now: number): WorkItem {
  const { uncheckedMerge: before, ...rest } = work
  const kinds = missingChecks(work, facts, results)
  if (kinds.length === 0) return before ? rest : work
  const merge = mergeCoverage(facts, work)
  const seen = merge?.state === 'covered' && facts.git ? { pr: merge.pr.number, tip: facts.git.tip } : before
  if (!seen) return work
  const same = before?.pr === seen.pr ? before : undefined
  if (same && same.tip === seen.tip && isSameList(same.kinds, kinds)) return work
  const mark: UncheckedMerge = { pr: seen.pr, tip: seen.tip, kinds, at: same?.at ?? now, ...(same?.acknowledged ? { acknowledged: same.acknowledged } : {}) }
  // An acknowledgement of what was shown before must not cover what is new.
  return { ...rest, ...(before ? { rev: (work.rev ?? 0) + 1 } : {}), uncheckedMerge: mark }
}

/** The checks the owner has not acknowledged as missing yet. */
export function openChecks(work: WorkItem | null | undefined): CriterionKind[] {
  const mark = work?.uncheckedMerge
  return mark ? mark.kinds.filter((kind) => !mark.acknowledged?.kinds.includes(kind)) : []
}

const worksOf = ({ work, pastWork }: DriverRecord): WorkItem[] => [...(work ? [work] : []), ...objectsIn(pastWork).map((p) => p.work)].filter(Boolean)

/** The merges of this session, on this branch and on earlier ones, that wait for the owner. None for a session that is not driven at all. */
export function openMerges(record: DriverRecord): OpenMerge[] {
  if (record.rule === 'role') return []
  return worksOf(record).flatMap((work) => {
    const { uncheckedMerge: mark } = work
    const unverified = openChecks(work)
    return mark && unverified.length > 0 ? [{ workKey: work.key, workRev: work.rev ?? 0, branch: work.branch, pr: mark.pr, tip: mark.tip, unverified }] : []
  })
}

/** Current or earlier work of the session, by its key. */
export const workByKey = (record: DriverRecord, key: string | undefined): WorkItem | undefined => worksOf(record).find((w) => w.key === key)

/** The owner knows that this work was merged without its checks. */
export function withMergeAcknowledged(record: DriverRecord, key: string, now: number): DriverRecord {
  const done = (work: WorkItem): WorkItem =>
    work.key === key && work.uncheckedMerge
      ? { ...work, rev: (work.rev ?? 0) + 1, uncheckedMerge: { ...work.uncheckedMerge, acknowledged: { kinds: [...work.uncheckedMerge.kinds], at: now } } }
      : work
  return {
    ...record,
    work: record.work && done(record.work),
    ...(record.pastWork ? { pastWork: objectsIn(record.pastWork).map((p) => ({ ...p, work: done(p.work) })) } : {})
  }
}

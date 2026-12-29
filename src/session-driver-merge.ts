/**
 * The merges of a work item (docs/session-driver.md, sections 3 and 4): the merged pull request the forge
 * last reported, which stands in when a pass cannot read it, and the merges that went ahead before the
 * checks were met, with the owner's acknowledgement. The marks are kept with the work item,
 * one for each pull request, so they outlive a pass that cannot read the facts, a later merge, another
 * branch, a takeover and the session itself. Pure.
 */
import type { MergeRead } from './driver-forge-types'
import type { CriterionKind, CriterionResult, DriverRecord, GitFact, OpenMerge, PrFact, SessionFacts, UncheckedMerge, WorkItem } from './driver-types'
import { MAX_UNCHECKED_MERGES } from './driver-limits'
import { objectsIn } from './session-driver-guards'
import { checkUnread, mergeCoverage, mergedWithout } from './work-item'

/** A merge that is read again unchanged gets a new time only after this long, so that not every pass writes the record. */
const MERGE_READ_STEP_MS = 10 * 60_000

const isSameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))

/** Every merge of this work without its checks, oldest first, acknowledged or not. The previous version stored one, in a field of its own. */
const marksOf = ({ uncheckedMerge, uncheckedMerges }: WorkItem): UncheckedMerge[] => [...(uncheckedMerge ? [uncheckedMerge] : []), ...objectsIn(uncheckedMerges)]

/** The checks of a mark the owner has not acknowledged as missing yet. */
const openKinds = ({ kinds, acknowledged }: UncheckedMerge): CriterionKind[] => kinds.filter((kind) => !acknowledged?.kinds.includes(kind))

/** The remembered merge, when it is about this tip and base. */
export function mergeReadAt({ mergeRead, base }: WorkItem, git: GitFact | null): MergeRead | null {
  return mergeRead && git && mergeRead.tip === git.tip && mergeRead.base === base ? mergeRead : null
}

const isSamePull = (a: PrFact, b: PrFact): boolean => a.number === b.number && a.head === b.head && a.base === b.base

/** The work item with its merged pull request as this pass read it. What is read replaces what was remembered; another tip or base ends it. */
export function withMergeRead(work: WorkItem, { git, pr }: SessionFacts, now: number): WorkItem {
  const { mergeRead: before, ...rest } = work
  if (!git) return work
  const known = mergeReadAt(work, git)
  if (pr === null && known) return work
  if (pr === null || pr === 'none' || !pr.merged) return before ? rest : work
  if (known && isSamePull(known.pr, pr)) {
    const isUnchanged = now - known.at < MERGE_READ_STEP_MS && JSON.stringify(known.pr) === JSON.stringify(pr)
    if (pr.ciSource === 'error' || isUnchanged) return work
  }
  return { ...rest, mergeRead: { pr, tip: git.tip, base: work.base, repo: git.remoteRepo, at: now } }
}

/**
 * The facts with the remembered merge where this pass could not read it, or its CI state. The rules see
 * only these facts. A merge that lacks commits of the branch does not stand in: a newer pull request may
 * have them by now.
 */
export function withKnownMerge(facts: SessionFacts, work: WorkItem): SessionFacts {
  const { pr, prFailure: _failure, ...rest } = facts
  const known = mergeReadAt(work, facts.git)
  if (!known || pr === 'none') return facts
  if (pr === null) {
    const seen: SessionFacts = { ...rest, pr: { ...known.pr, asOf: { part: 'pr', at: known.at } }, prSource: 'ok' }
    return mergeCoverage(seen, work)?.state === 'not-covered' ? facts : seen
  }
  if (pr.ciSource !== 'error' || known.pr.ciSource === 'error' || !isSamePull(known.pr, pr)) return facts
  const { ciSource: _unread, requiredUnread: _refusal, ...read } = pr
  const { ci, ciFailing, requiredUnread } = known.pr
  return { ...facts, pr: { ...read, ci, ciFailing, ...(requiredUnread ? { requiredUnread } : {}), asOf: { part: 'ci', at: known.at } } }
}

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

/** What a pass knows of the merges. */
interface Seen {
  work: WorkItem
  /** The merge it sees itself. */
  seen: SeenMerge | null
  facts: SessionFacts
  results: readonly CriterionResult[]
  now: number
}

/**
 * The mark with what this pass knows of it, or null when nothing is missing any more. A check only goes
 * when it is seen met for this very pull request, or when the owner took it out of the criteria. CI and
 * the review are judged on the head that was merged; gates on the local tip, so at another tip they say
 * nothing about the merge. A check that was not read stays as it is. The acknowledgement of a check goes
 * with it: missing once more it is open again, and `at` says since when.
 */
function updated(mark: UncheckedMerge, { work, seen, facts, results, now }: Seen): UncheckedMerge | null {
  const own = seen?.pr === mark.pr ? seen : null
  const isJudged = (kind: CriterionKind): boolean => own !== null && !checkUnread(kind, facts) && (kind !== 'gates-pass' || own.tip === mark.tip)
  const isWanted = (kind: CriterionKind): boolean => results.some((r) => r.kind === kind)
  const stands = (kind: CriterionKind): boolean => (isWanted(kind) ? !isJudged(kind) || own?.kinds.includes(kind) === true : work.source !== 'owner')
  const kinds = [...mark.kinds.filter(stands), ...(own?.kinds ?? []).filter((kind) => isJudged(kind) && !mark.kinds.includes(kind))]
  if (kinds.length === 0) return null
  if (isSameList(kinds, mark.kinds)) return mark
  const { acknowledged } = mark
  const next: UncheckedMerge = { ...mark, kinds, ...(acknowledged ? { acknowledged: { ...acknowledged, kinds: acknowledged.kinds.filter((kind) => kinds.includes(kind)) } } : {}) }
  return openKinds(mark).length === 0 && openKinds(next).length > 0 ? { ...next, at: now } : next
}

/** Room for one more: over the limit the oldest acknowledged mark goes. One the owner has not seen never does, so without such a mark the new one waits. */
function withMark(marks: readonly UncheckedMerge[], mark: UncheckedMerge): UncheckedMerge[] {
  if (marks.length < MAX_UNCHECKED_MERGES) return [...marks, mark]
  const settled = marks.findIndex((m) => openKinds(m).length === 0)
  return settled < 0 ? [...marks] : [...marks.filter((_, i) => i !== settled), mark]
}

/** The marks changed: what the owner does on a view of the work as it was before does not apply, the first mark included. */
function marksChanged(work: WorkItem): Pick<WorkItem, 'rev' | 'marksRev'> {
  const rev = (work.rev ?? 0) + 1
  return { rev, marksRev: rev }
}

/** The work item with what is known of its merges now; the same object when nothing changed. */
export function withMergeMarks(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[], now: number): WorkItem {
  const { uncheckedMerge: legacy, uncheckedMerges: _before, ...rest } = work
  const before = marksOf(work)
  const seen = seenMerge(work, facts, results)
  const kept = before.flatMap((mark) => updated(mark, { work, seen, facts, results, now }) ?? [])
  const isNew = seen !== null && seen.kinds.length > 0 && !before.some((mark) => mark.pr === seen.pr)
  const marks = isNew ? withMark(kept, { ...seen, at: now }) : kept
  const changed = marks.length !== before.length || marks.some((mark, i) => mark !== before[i])
  if (!changed && !legacy) return work
  return { ...rest, ...(changed ? marksChanged(work) : {}), ...(marks.length > 0 ? { uncheckedMerges: marks } : {}) }
}

/** The merge of this pass when it lacks a check and the work item has no room for its mark. */
export function unlistedMerge(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): SeenMerge | null {
  const seen = seenMerge(work, facts, results)
  return seen && seen.kinds.length > 0 && !marksOf(work).some((mark) => mark.pr === seen.pr) ? seen : null
}

/** What is told once of a merge without its checks. */
export interface MergeNews {
  key: string
  detail: string
}

const NOT_LISTED = `it is not on the list, because ${MAX_UNCHECKED_MERGES} merges of this branch wait there: acknowledge one of them`

/**
 * The merges of this work to tell of: one entry for each time a merge begins to wait for the owner,
 * however many checks it lacks. `raised`: the keys told already; the previous version's named no time.
 */
export function mergeNews(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[], raised: readonly string[]): MergeNews[] {
  const keyOf = (pr: number, tip: string): string => `merged-unverified:${pr}:${tip}`
  const listed = marksOf(work).flatMap((mark): MergeNews[] => {
    const { pr, tip, at, acknowledged } = mark
    const open = openKinds(mark)
    if (open.length === 0 || (!acknowledged && raised.includes(keyOf(pr, tip)))) return []
    return [{ key: `${keyOf(pr, tip)}:${at}`, detail: `PR #${pr} was merged without ${open.join(', ')}${acknowledged ? ', which is not what you acknowledged' : ''}` }]
  })
  const unlisted = unlistedMerge(work, facts, results)
  return unlisted ? [...listed, { key: keyOf(unlisted.pr, unlisted.tip), detail: `PR #${unlisted.pr} was merged without ${unlisted.kinds.join(', ')}; ${NOT_LISTED}` }] : listed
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

/** The merges of `record` that wait for the owner and were made in a worktree for which `isHere` holds. */
export const openMergesIn = (record: DriverRecord, isHere: (worktreePath: string) => boolean): OpenMerge[] => {
  const keys = new Set(worksOf(record).filter((w) => isHere(w.worktreePath)).map((w) => w.key))
  return openMerges(record).filter((m) => keys.has(m.workKey))
}

/** A merge that waits for the owner, as the sessions of its worktree see it. `session`: the label of the one that made it, on whose row it is acknowledged; absent for a session's own. */
export interface WorktreeMerge extends OpenMerge {
  session?: string
}

/** A session's own open merges and those of others. One that just moved with its work counts once. */
export const withMergesOfOthers = (own: readonly OpenMerge[], others: readonly WorktreeMerge[] = []): WorktreeMerge[] => [
  ...own,
  ...others.filter((o) => !own.some((m) => m.workKey === o.workKey && m.pr === o.pr))
]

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
    return { ...rest, ...marksChanged(work), uncheckedMerges }
  }
  return {
    ...record,
    work: record.work && done(record.work),
    ...(record.pastWork ? { pastWork: objectsIn(record.pastWork).map((p) => ({ ...p, work: done(p.work) })) } : {})
  }
}

/**
 * Which piece of work a session carries (docs/session-driver.md, section 3): adoption, the terms of
 * default work that follow the project rules, and the history that comes back when a session returns
 * to a branch or that moves to the session taking the work over. Pure.
 */
import { INTEGRATION_BRANCHES, isIntegrationBranch } from './integration-branch'
import type { SiblingListing } from './driver-listed-twice'
import type { Criterion, DriverRecord, GitFact, PastWork, ProjectPolicy, SessionFact, WorkItem } from './driver-types'
import { MAX_PAST_WORK } from './driver-limits'
import { objectsIn } from './session-driver-guards'
import { openMergesOf } from './session-driver-merge'
import { withReceipts } from './session-driver-records'
import { carriedBy, type DecideInput } from './session-driver-rules'
import { adoptWork, baseBranch, baseNotFound, criteriaProblems, defaultWorkCriteria, effectiveDefaultCriteria, newWorkItem, oneLine, quoteName, workKey } from './work-item'

/** The fix rounds of one work item. */
export type Rounds = Pick<PastWork, 'failedGateTips' | 'failedCiHeads' | 'failedReviewHeads' | 'roundsPr' | 'roundCap'>

export interface ResolvedWork {
  /** The work item to decide on. */
  work: WorkItem | null
  /** The work item the record keeps. It outlives a pass that cannot tell the branch (a rebase, a failed read). */
  kept: WorkItem | null
  none: string
  /** Other work than before, or none any more: rounds and escalations start again. */
  changed: boolean
  /** The terms of the work changed: what was given up on may be raised again. */
  newCriteria?: boolean
  /** The rounds of work the session came back to. */
  rounds?: Rounds
  /** What the record remembers of other branches. */
  pastWork: PastWork[]
}

type Resolution = Omit<ResolvedWork, 'pastWork'>

const termsOf = (criteria: readonly Criterion[]): string => JSON.stringify(criteria.map((c) => [c.kind, c.path]))

/** Work whose terms changed: an owner action that was shown the old ones no longer applies. */
function refreshed(changed: WorkItem): Resolution {
  const work: WorkItem = { ...changed, rev: (changed.rev ?? 0) + 1 }
  return { work, kept: work, none: '', changed: false, newCriteria: true }
}

/** Says that default work keeps its base, because git does not have the one the project's rules name now; undefined when it follows them. */
export function baseKept(work: WorkItem | null, policy: ProjectPolicy | null, git: GitFact | null): string | undefined {
  if (!work?.base || work.source !== 'default' || !git || baseBranch(policy, git) === work.base) return undefined
  const missing = baseNotFound(policy, git)
  return missing && `${missing}; the base of this work stays ${quoteName(work.base)}`
}

/**
 * The integration branch the merged pull request of exactly this tip went into, as read now or
 * remembered. Null when there is none, or the project rules name the base: theirs stays.
 */
function mergedInto(work: WorkItem | null, git: GitFact, { policy, facts }: DecideInput): string | null {
  // A repository whose default branch is none of these has a scheme of its own, and an unknown one may have.
  if (policy?.base || !git.base || !INTEGRATION_BRANCHES.includes(git.base)) return null
  const remembered = work?.mergeRead?.tip === git.tip && work.mergeRead.repo === git.remoteRepo ? work.mergeRead.pr : null
  const pr = facts.pr === null ? remembered : facts.pr
  if (!pr || pr === 'none' || !pr.merged || pr.head !== git.tip) return null
  return isIntegrationBranch(pr.base, git.base) && pr.base !== git.branch ? pr.base : null
}

/**
 * `work` on the integration branch its branch was merged into, and back on its own base once that
 * merge no longer covers the tip. Only default work starts to follow one.
 */
function followMerge(work: WorkItem, own: string, git: GitFact, input: DecideInput): WorkItem {
  const { followedFrom, ...rest } = work
  const target = work.source === 'default' || followedFrom !== undefined ? mergedInto(work, git, input) : null
  return target && target !== own ? { ...rest, base: target, followedFrom: own } : { ...rest, base: own }
}

/** The base and the criteria of default work follow the project rules and the settings at every pass; the owner's own stay as set. A base git does not have replaces none that is known. */
function refreshDefaults(current: WorkItem, git: GitFact, input: DecideInput): Resolution {
  const { policy, settings, facts } = input
  const same: Resolution = { work: current, kept: current, none: '', changed: false }
  const isFollowed = !current.base || (current.source === 'default' && baseKept(current, policy, git) === undefined)
  const own = (isFollowed ? baseBranch(policy, git) : '') || (current.followedFrom ?? current.base)
  const followed = followMerge(current, own, git, input)
  const { base } = followed
  const isSameBase = base === current.base && followed.followedFrom === current.followedFrom
  if (current.source !== 'default') return isSameBase ? same : refreshed(followed)
  const found = defaultWorkCriteria(policy, effectiveDefaultCriteria(policy, settings))
  // The record keeps the work: a session that is there is not driven until there are criteria again, and one that is gone has lost work under the terms it had.
  if ('none' in found) return facts.session.present ? { ...same, work: null, none: found.none } : same
  return isSameBase && termsOf(found.criteria) === termsOf(current.criteria) ? same : refreshed({ ...followed, criteria: found.criteria })
}

/** A stored work item without criteria that are not objects. */
function readable(work: WorkItem | null | undefined): WorkItem | null {
  if (!work) return null
  const criteria = objectsIn(work.criteria)
  return criteria.length === work.criteria?.length ? work : { ...work, criteria }
}

/** What a remembered work item is worth: 2 when the owner still has to see a merge of it, 1 when the owner had a say in it, 0 when adoption would give the same again. */
const worthOf = ({ work }: PastWork): number => (openMergesOf(work).length > 0 ? 2 : work.source === 'owner' || work.acceptedAt !== undefined ? 1 : 0)

/** Whether the record has work, on this branch or an earlier one, that the next session in the worktree could not be given anew: the owner's criteria or acceptance, or a fix-round cap that was reached. */
export function hasOwnersSay(record: DriverRecord): boolean {
  const { work } = record
  return [...(work ? [{ ...record, work, leftAt: 0 }] : []), ...pastWorkOf(record)].some((p) => p.work.source === 'owner' || p.work.acceptedAt !== undefined || p.roundCap !== undefined)
}

/** One entry per work item, newest last. Over the limit the oldest of those worth least goes. */
function remember(list: readonly PastWork[], entry: PastWork): PastWork[] {
  const all = [...list.filter((p) => p.work.key !== entry.work.key), entry]
  if (all.length <= MAX_PAST_WORK) return all
  const least = Math.min(...all.map(worthOf))
  const goes = all.findIndex((p) => worthOf(p) === least)
  return all.filter((_, i) => i !== goes).slice(-MAX_PAST_WORK)
}

function roundsOf({ failedGateTips, failedCiHeads, failedReviewHeads, roundsPr, roundCap }: Rounds): Rounds {
  return { failedGateTips: [...failedGateTips], failedCiHeads: [...failedCiHeads], ...(failedReviewHeads ? { failedReviewHeads: [...failedReviewHeads] } : {}), ...(roundsPr !== undefined ? { roundsPr } : {}), ...(roundCap ? { roundCap } : {}) }
}

const pastWorkOf = (record: DriverRecord | null): PastWork[] => objectsIn(record?.pastWork).filter((p) => readable(p.work) !== null)

/** The owner's criteria on work the session had before, or on new work. */
function ownerWork(criteria: readonly Criterion[], git: GitFact, input: DecideInput, before: WorkItem | undefined): Resolution {
  const { identity, policy, now } = input
  const problems = criteriaProblems(criteria)
  if (problems.length > 0) return { work: null, kept: null, none: `the criteria the owner set cannot be used (${oneLine(problems.join('; '))})`, changed: true }
  // Work that followed a merge goes back here too, once that merge no longer covers the tip.
  const held = before?.followedFrom === undefined ? before : followMerge(before, before.followedFrom, git, input)
  if (held?.source === 'owner' && before && termsOf(held.criteria) === termsOf(criteria)) {
    const same = held.base === before.base && held.followedFrom === before.followedFrom
    const work = same ? before : { ...held, rev: (before.rev ?? 0) + 1 }
    return { work, kept: work, none: '', changed: true }
  }
  const fresh = newWorkItem({ identity, git, policy, criteria, source: 'owner', now })
  const work: WorkItem = held ? { ...held, criteria: fresh.criteria, source: 'owner', rev: (held.rev ?? 0) + 1 } : fresh
  return { work, kept: work, none: '', changed: true }
}

/** The work on a branch the record is not about: what the session did there before, the owner's criteria, or adoption. */
function workOnBranch(input: DecideInput, git: GitFact, past: PastWork | undefined): Resolution {
  const { identity, facts, policy, settings, now, ownerCriteria } = input
  const rounds = past ? { rounds: roundsOf(past) } : {}
  if (ownerCriteria && ownerCriteria.length > 0) return { ...ownerWork(ownerCriteria, git, input, past?.work), ...rounds }
  const before = readable(past?.work)
  if (before) return { ...refreshDefaults(before, git, input), changed: true, ...rounds }
  const adopted = adoptWork({ identity, git, pr: facts.pr, policy, defaultCriteria: effectiveDefaultCriteria(policy, settings), now })
  if ('none' in adopted) return { work: null, kept: null, none: adopted.none, changed: true }
  const work = followMerge(adopted.work, adopted.work.base, git, input)
  return { work, kept: work, none: '', changed: true }
}

function resolve(input: DecideInput, current: WorkItem | null, past: readonly PastWork[]): Resolution {
  const { identity, facts, record } = input
  const { git, role, holds } = facts
  const session: SessionFact & SiblingListing = facts.session
  const keep = (none: string, work: WorkItem | null = null): Resolution => ({ work, kept: current, none, changed: false })
  if (role.unknown || role.supervisor || role.question || role.briefing || holds.projectExcluded) return keep('the driver leaves this session alone')
  if (carriedBy(input) !== undefined) return { work: null, kept: null, none: 'another session carries the work', changed: current !== null }
  if (!git) return keep('git was not read', current)
  if (!git.branch) return keep('HEAD is not on a branch')
  const key = workKey(identity.host, identity.worktreePath, git.branch)
  if (current?.key === key) return refreshDefaults(current, git, input)
  // What somebody does in its worktree later is not the work of a session that is gone.
  if (record && !current && !facts.session.present) return keep('the session is gone and carried no work')
  if (session.doubleHeld) return keep('a session that is held carries it')
  const found = workOnBranch(input, git, past.find((p) => p.work.key === key))
  // A session that had no work and has none now went through no change.
  return found.kept || current ? found : { ...found, changed: false }
}

/** The work of this pass, and what the record remembers of the branches the session left. */
export function resolveWork(input: DecideInput): ResolvedWork {
  const { record, now } = input
  const current = readable(record?.work)
  const past = pastWorkOf(record)
  const found = resolve(input, current, past)
  const left = record && current && found.kept?.key !== current.key ? remember(past, { work: current, ...roundsOf(record), leftAt: now }) : past
  return { ...found, pastWork: left.filter((p) => p.work.key !== found.kept?.key) }
}

/**
 * Hand the work with this key from one session's record to the session that takes it over: the
 * criteria with their source, the owner's acceptance, the fix rounds, the exit marker and the gate
 * receipts. Nudges stay behind: they count for the session they went to. Null: `from` does not know
 * the work, or `to` already has it under criteria of the owner and `from` does not.
 */
export function transferWork(from: DriverRecord, to: DriverRecord, key: string, now: number): { from: DriverRecord; to: DriverRecord } | null {
  const mine = from.work?.key === key
  const past = pastWorkOf(from).find((p) => p.work.key === key)
  const moved: PastWork | undefined = mine && from.work ? { work: from.work, ...roundsOf(from), leftAt: now } : past
  if (!moved) return null
  if (to.work?.key === key && to.work.source === 'owner' && moved.work.source !== 'owner') return null
  const { pastWork: fromPast, ...fromRest } = from
  const { roundCap: _cap, failedReviewHeads: _heads, roundsPr: _pr, unverified: _unverified, step: _step, unread: _unread, escalationOpen: _open, ...cleared } = fromRest
  const kept = objectsIn(fromPast).filter((p) => p.work?.key !== key)
  const stays: DriverRecord = mine ? { ...cleared, work: null, failedGateTips: [], failedCiHeads: [], receipts: [] } : fromRest
  return { from: { ...stays, ...(kept.length > 0 ? { pastWork: kept } : {}) }, to: takeOver(to, moved, from, now) }
}

function takeOver(to: DriverRecord, moved: PastWork, from: DriverRecord, now: number): DriverRecord {
  const { roundCap: _cap, failedReviewHeads: _heads, roundsPr: _pr, unverified: _unverified, step: _step, pastWork: _past, unread: _unread, escalationOpen: _open, ...rest } = to
  const past = pastWorkOf(to)
  const other = to.work && to.work.key !== moved.work.key ? remember(past, { work: to.work, ...roundsOf(to), leftAt: now }) : past
  const kept = other.filter((p) => p.work.key !== moved.work.key)
  const next: DriverRecord = { ...rest, work: moved.work, ...roundsOf(moved), escalated: [], ...(kept.length > 0 ? { pastWork: kept } : {}) }
  return withReceipts(next, objectsIn(from.receipts))
}


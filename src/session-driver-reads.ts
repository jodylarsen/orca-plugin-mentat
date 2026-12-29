/**
 * Losing a fact can make a decision unknown; it can never make it another decision
 * (docs/session-driver.md section 4). The work item remembers the last decision made without a loss.
 * A pass in which a request for a part of what that decision read fails keeps to it or decides
 * nothing, and moves no clock. An answer, whatever it says, is no loss. Pure.
 */
import { createHash } from 'node:crypto'
import type { ForgePart, LastRead, LostPart } from './driver-forge-types'
import type { CriterionKind, RuleId, SessionFacts, WorkItem, WorkState } from './driver-types'
import { newsAbout, type Verdict } from './session-driver-rules'
import { forgeSilence, mergeCoverage, shortSha, tipInBase } from './work-item'
import { workStateLabel } from './work-states'

/**
 * Which criteria rest on which part of the forge's facts. `merged-to-base` rests on the pull request too when
 * one merged the work, which also settles its other criteria, or when git does not show the merge of a session
 * that is gone (`restsOnMerge`). No other criterion rests on the forge, so work without these is never held.
 * Whether a pull request can be merged comes with the pull request, so it is no part of its own.
 */
const PARTS_OF: Partial<Record<CriterionKind, readonly ForgePart[]>> = {
  'pr-open': ['pr'],
  'pr-merged': ['pr'],
  'ci-green': ['pr', 'ci'],
  'review-clean': ['pr', 'review']
}

const LEFT_ALONE: ReadonlySet<RuleId> = new Set<RuleId>(['role', 'no-work', 'paused'])
const SESSION_ASKS: ReadonlySet<RuleId> = new Set<RuleId>(['permission-wait', 'owner-question', 'agent-blocked'])

function restsOnMerge({ criteria, base }: WorkItem, { git, session }: SessionFacts, mergedPr: number | undefined): boolean {
  if (!git || !criteria.some((c) => c.kind === 'merged-to-base')) return false
  return mergedPr !== undefined || (tipInBase(git, base).merged !== true && (!session.present || !session.reachable))
}

/** The parts the criteria rest on now. `mergedPr`: the pull request that merged the work, as far as is known. */
function partsFor(work: WorkItem, facts: SessionFacts, mergedPr: number | undefined): Set<ForgePart> {
  return new Set([...work.criteria.flatMap((c) => PARTS_OF[c.kind] ?? []), ...(restsOnMerge(work, facts, mergedPr) ? (['pr'] as const) : [])])
}

/**
 * What became of one part in this pass. `failed`: a request for it failed. `none`: it was not read for
 * another reason (nothing is set up, nothing was asked), or it says nothing about this tip: the checks of
 * an open pull request at another head, or of a closed one.
 */
function readOf(part: ForgePart, { git, pr, prFailure, review, reviewSource }: SessionFacts): 'read' | 'failed' | 'none' {
  if (part === 'pr') return pr !== null ? 'read' : prFailure !== undefined ? 'failed' : 'none'
  if (pr === null || pr === 'none' || (!pr.merged && (pr.closed || pr.head !== git?.tip))) return 'none'
  if (part === 'ci') return pr.ciSource === 'error' ? 'failed' : 'read'
  if (review !== null) return 'read'
  return reviewSource === 'error' ? 'failed' : 'none'
}

/** The remembered decision when it is about this work at this tip. After a change of the criteria only a merge still counts. */
function lastReadOf({ lastRead, base, rev = 0 }: WorkItem, { git }: SessionFacts): LastRead | null {
  if (!lastRead || !git || lastRead.tip !== git.tip || lastRead.base !== base) return null
  return lastRead.rev === rev || lastRead.mergedPr !== undefined ? lastRead : null
}

/** What this pass could not read although the remembered decision rests on it. */
export interface Lost {
  last: LastRead
  part: ForgePart
}

/** Null: no request failed for a part the remembered decision rests on, or there is no such decision. */
export function lostSince(work: WorkItem, facts: SessionFacts): Lost | null {
  const last = lastReadOf(work, facts)
  if (!last) return null
  const parts = partsFor(work, facts, last.mergedPr)
  const part = last.read.find((p) => parts.has(p) && readOf(p, facts) === 'failed')
  return part ? { last, part } : null
}

/** What makes two verdicts the same decision: the rule, the step after it, what is escalated, what that rests on, and the checks a merge lacks. */
function aboutOf({ rule, then, newsKey, reads }: Verdict, unverified: readonly CriterionKind[]): string {
  return createHash('sha256').update(JSON.stringify([rule, then, newsKey, reads, unverified])).digest('hex').slice(0, 16)
}

/** A verdict and what goes with it. `isFinished`: nothing is left to do for any criterion. */
export interface Ruled {
  verdict: Verdict
  unverified: readonly CriterionKind[]
  isFinished: boolean
}

/** The work item with this decision remembered. The caller has made sure that nothing was lost. */
export function withLastRead(work: WorkItem, facts: SessionFacts, { verdict, unverified, isFinished }: Ruled): WorkItem {
  if (!facts.git) return work
  const merge = mergeCoverage(facts, work)
  const mergedPr = merge?.state === 'covered' ? merge.pr.number : undefined
  const lastRead: LastRead = {
    tip: facts.git.tip,
    base: work.base,
    rev: work.rev ?? 0,
    rule: verdict.rule,
    state: verdict.state,
    about: aboutOf(verdict, unverified),
    read: [...partsFor(work, facts, mergedPr)].filter((part) => readOf(part, facts) === 'read'),
    ...(isFinished ? { finished: true as const } : {}),
    ...(mergedPr !== undefined ? { mergedPr } : {})
  }
  return { ...work, lastRead }
}

/** Whether a rule about the session itself, which reads nothing from the forge, would hold with the remembered facts too. */
function holdsAnyway(rule: RuleId, { finished, mergedPr }: LastRead, work: WorkItem, { session }: SessionFacts): boolean {
  if (LEFT_ALONE.has(rule)) return true
  // Of finished work only a merge with an open session asks anything more.
  if (SESSION_ASKS.has(rule)) return !finished || (session.present && work.criteria.some((c) => c.kind === 'pr-merged' || c.kind === 'merged-to-base'))
  if (rule === 'working') return !finished
  return rule === 'session-lost' && !finished && mergedPr === undefined
}

/**
 * Whether the verdict stands without the lost part: its step comes before anything that is read from it.
 * Of merged work no step does, because the merge is what says that nothing is due.
 */
export const standsWithout = ({ last, part }: Lost, { reads }: Verdict): boolean =>
  last.mergedPr === undefined && (reads === 'nothing' || (reads === 'pr' && part !== 'pr'))

function lostText({ last, part }: Lost, facts: SessionFacts): string {
  const { pr } = facts
  const pull = pr && pr !== 'none' ? `PR #${pr.number}` : 'the pull request'
  const texts: Record<ForgePart, string> = {
    pr: `The pull request was not read: ${forgeSilence(facts)}.`,
    ci: `The CI state of ${pull} was not read.`,
    review: `The review verdict of ${pull} was not read.`
  }
  const what = last.mergedPr !== undefined ? `PR #${last.mergedPr} was merged` : `The state at ${shortSha(last.tip)} was ${workStateLabel(last.state).toLowerCase()}`
  return `${texts[part]} ${what} when it was last read.`
}

/** Why this verdict must not stand in for the remembered decision, in words, or null when it may. */
export function lostReason(lost: Lost, work: WorkItem, facts: SessionFacts, { verdict, unverified }: Ruled): string | null {
  if (aboutOf(verdict, unverified) === lost.last.about || holdsAnyway(verdict.rule, lost.last, work, facts)) return null
  return lostText(lost, facts)
}

/** What of this pass decides the count of a lost part. */
interface LossPass {
  work: WorkItem | null
  lost?: Lost
  facts: SessionFacts
  /** The state before the first of these passes, when this one decided nothing. */
  from?: WorkState
  now: number
}

/**
 * The lost part as the record keeps it: from the first pass that lost it until it is read again. A pass
 * that did not come to look (git not read, no branch) is neither.
 */
export function trackLost(before: LostPart | undefined, { work, lost, facts, from, now }: LossPass): LostPart | undefined {
  if (!work || !facts.git) return before && { part: before.part, tip: before.tip, since: before.since }
  if (!lost) return undefined
  const { part, last: { tip } } = lost
  const since = before?.part === part && before.tip === tip ? before.since : now
  return { part, tip, since, ...(from ? { from } : {}) }
}

/** What the list says once of work that a lost part holds: one key for the work, its tip and the part. */
export const lostKey = (work: WorkItem | null, { git }: SessionFacts, { part }: Lost): string => newsAbout('not-read', work, git, part)

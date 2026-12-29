/**
 * Losing a fact can make a decision unknown; it can never make it another decision
 * (docs/session-driver.md section 4). The work item remembers the decision made on the fullest read of
 * the forge at its tip. A pass that lacks a part of that read keeps to that decision or decides
 * nothing. Pure.
 */
import { createHash } from 'node:crypto'
import type { ForgePart, LastRead } from './driver-forge-types'
import type { CriterionKind, CriterionResult, PrFact, RuleId, SessionFacts, WorkItem } from './driver-types'
import type { Verdict } from './session-driver-rules'
import { forgeSilence, mergeCoverage, shortSha } from './work-item'
import { workStateLabel } from './work-states'

const PR_KINDS: ReadonlySet<CriterionKind> = new Set<CriterionKind>(['pr-open', 'ci-green', 'review-clean', 'pr-merged'])
/** Kinds whose step is the same whatever the forge says: they are read from the worktree or set by the owner. */
const WITHOUT_FORGE: ReadonlySet<CriterionKind> = new Set<CriterionKind>(['committed', 'file-exists', 'owner-accepted'])

const LEFT_ALONE: readonly RuleId[] = ['role', 'no-work', 'paused']
const SESSION_ASKS: readonly RuleId[] = [...LEFT_ALONE, 'permission-wait', 'owner-question', 'agent-blocked']
const SESSION_RULES: readonly RuleId[] = [...SESSION_ASKS, 'working', 'session-lost']

/** Rules that are about the session and read nothing from the forge, so they hold in any pass. Finished work comes before some of them. */
function sessionRulesAfter(rule: RuleId): readonly RuleId[] {
  if (rule === 'done') return LEFT_ALONE
  return rule === 'exit-routine' || rule === 'merged-unverified' ? SESSION_ASKS : SESSION_RULES
}

/**
 * The parts of the pull request this work rests on, and whether this pass read each. What the forge says
 * about an open pull request at another head says nothing about this tip, and of a closed one nothing more
 * is needed, so those parts are left out: neither read nor missing.
 */
function partsOf(work: WorkItem, { git, pr, review }: SessionFacts): Map<ForgePart, boolean> {
  const wants = (kind: CriterionKind): boolean => work.criteria.some((c) => c.kind === kind)
  const parts = new Map<ForgePart, boolean>([['pr', pr !== null]])
  if (pr === 'none' || (pr && !pr.merged && (pr.closed || pr.head !== git?.tip))) return parts
  const known = (isKnown: (pull: PrFact) => boolean): boolean => pr !== null && isKnown(pr)
  if (wants('ci-green')) parts.set('ci', known((p) => p.ci !== 'unknown'))
  if (wants('review-clean')) parts.set('review', known(() => review !== null))
  // Of a merged pull request nobody asks whether it can be merged.
  if (!pr?.merged && work.criteria.some((c) => PR_KINDS.has(c.kind))) parts.set('mergeable', known((p) => p.mergeable !== 'unknown'))
  return parts
}

/** The remembered decision when it is about this work at this tip. After a change of the criteria only a merge still counts. */
function lastReadOf({ lastRead, base, rev = 0 }: WorkItem, { git }: SessionFacts): LastRead | null {
  if (!lastRead || !git || lastRead.tip !== git.tip || lastRead.base !== base) return null
  return lastRead.rev === rev || lastRead.mergedPr !== undefined ? lastRead : null
}

/** What this pass did not read although the remembered decision rests on it. */
export interface Lost {
  last: LastRead
  part: ForgePart
}

/** Null: this pass read at least as much as the remembered decision, or there is none. */
export function lostSince(work: WorkItem, facts: SessionFacts): Lost | null {
  const last = lastReadOf(work, facts)
  if (!last) return null
  const parts = partsOf(work, facts)
  const part = last.read.find((p) => parts.get(p) === false)
  return part ? { last, part } : null
}

/** What makes two verdicts the same decision: the rule, the step after it, what is escalated and the checks a merge lacks. */
function aboutOf({ rule, then, newsKey }: Verdict, unverified: readonly CriterionKind[]): string {
  return createHash('sha256').update(JSON.stringify([rule, then, newsKey, unverified])).digest('hex').slice(0, 16)
}

/** The work item with this decision remembered. The caller has made sure that nothing was lost. */
export function withLastRead(work: WorkItem, facts: SessionFacts, verdict: Verdict, unverified: readonly CriterionKind[]): WorkItem {
  if (!facts.git) return work
  const merge = mergeCoverage(facts, work)
  const lastRead: LastRead = {
    tip: facts.git.tip,
    base: work.base,
    rev: work.rev ?? 0,
    rule: verdict.rule,
    state: verdict.state,
    about: aboutOf(verdict, unverified),
    read: [...partsOf(work, facts)].flatMap(([part, isRead]) => (isRead ? [part] : [])),
    ...(merge?.state === 'covered' ? { mergedPr: merge.pr.number } : {})
  }
  return { ...work, lastRead }
}

/** Nothing this work still needs is in the pull request, so what was not read changes nothing. */
function needsNoForge(verdict: Verdict, criteria: readonly CriterionResult[]): boolean {
  // Whether a question is about the due step can depend on the pull request it names.
  if (verdict.rule === 'asked-owner' || criteria.some((c) => PR_KINDS.has(c.kind))) return false
  return criteria.every((c) => c.status === 'met' || WITHOUT_FORGE.has(c.kind))
}

function lostText({ last, part }: Lost, facts: SessionFacts): string {
  const { pr, prSource } = facts
  const pull = pr && pr !== 'none' ? `PR #${pr.number}` : 'the pull request'
  const texts: Record<ForgePart, string> = {
    pr: `The pull request was not read: ${prSource === 'unconfigured' ? 'no forge is set up for this repository' : forgeSilence(facts)}.`,
    ci: `The CI state of ${pull} was not read.`,
    review: `The review verdict of ${pull} was not read.`,
    mergeable: `Whether ${pull} can be merged was not read.`
  }
  const what = last.mergedPr !== undefined ? `PR #${last.mergedPr} was merged` : `The state at ${shortSha(last.tip)} was ${workStateLabel(last.state).toLowerCase()}`
  return `${pr === null ? texts.pr : texts[part]} ${what} when it was last read.`
}

/** Why this verdict must not stand in for the remembered decision, in words, or null when it may. */
export function lostReason(lost: Lost, facts: SessionFacts, verdict: Verdict, { criteria, unverified }: { criteria: readonly CriterionResult[]; unverified: readonly CriterionKind[] }): string | null {
  if (aboutOf(verdict, unverified) === lost.last.about) return null
  if (sessionRulesAfter(lost.last.rule).includes(verdict.rule) || needsNoForge(verdict, criteria)) return null
  return lostText(lost, facts)
}

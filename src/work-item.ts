/**
 * Work items and their completion criteria (docs/session-driver.md, section 3): which conditions a
 * piece of work must meet, when a session's branch becomes a work item, and what the facts say about
 * each criterion. Pure: facts come in, results go out. An agent's word never meets a criterion.
 */
import type {
  Criterion,
  CriterionKind,
  CriterionResult,
  CriterionStatus,
  DriverSettings,
  GateFailure,
  GatesFact,
  GitFact,
  NoWorkCode,
  PrFact,
  ProjectPolicy,
  ReviewFact,
  SessionFacts,
  SessionIdentity,
  WorkItem
} from './driver-types'
import type { ForgeFailure } from './driver-forge-types'
import { MAX_FILES, MAX_FILE_PATH } from './driver-limits'

// Keyed by kind so the compiler rejects a missing or an invented one.
const KIND_SET: Record<CriterionKind, true> = {
  committed: true,
  pushed: true,
  'gates-pass': true,
  'pr-open': true,
  'ci-green': true,
  'review-clean': true,
  'pr-merged': true,
  'merged-to-base': true,
  'file-exists': true,
  'owner-accepted': true
}
export const CRITERION_KINDS: readonly CriterionKind[] = Object.keys(KIND_SET) as CriterionKind[]

const SHORT_SHA = 12
const MAX_ONE_LINE = 200
const MAX_NAME = 60
/** How many names (checks, gates) one piece of evidence lists. */
const MAX_NAMES = 5

/** Text from a fact as one safe line: no line breaks, control or invisible formatting characters, capped. */
export function oneLine(text: string, max = MAX_ONE_LINE): string {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return line.length > max ? `${line.slice(0, max - 3)}...` : line
}

/**
 * A name from the forge, git or a gate as a JSON string of printable ASCII, so it cannot look like a
 * sentence of Mentat's own: every other character, a no-break space included, is written `\uXXXX`.
 * `max` caps the escaped text; a longer name ends in "..." inside the quotes.
 */
export function quoteName(name: string, max = MAX_NAME): string {
  const units = [...name.slice(0, max + 1)].map((c) =>
    JSON.stringify(c)
      .slice(1, -1)
      .replace(/[^\x20-\x7e]/g, (u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, '0')}`)
  )
  const full = units.join('')
  if (name.length <= max && full.length <= max) return `"${full}"`
  let kept = ''
  for (const unit of units) {
    if (kept.length + unit.length > max - 3) break
    kept += unit
  }
  return `"${kept}..."`
}

/** Names for evidence and reasons, each as `quoteName`: capped in number and length. */
export function quotedNames(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES).map((n) => quoteName(n))
  return names.length > MAX_NAMES ? `${shown.join(', ')} and ${names.length - MAX_NAMES} more` : shown.join(', ')
}

/** The start of a commit SHA. The forge reports heads, so anything that is not a SHA is quoted as a name. */
export function shortSha(sha: string): string {
  return /^[0-9a-f]+$/i.test(sha) ? sha.slice(0, SHORT_SHA) : quoteName(sha, SHORT_SHA)
}

/** Names from facts, for a sentence: capped in number and length. */
export function nameList(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES).map((n) => oneLine(n, 60))
  return names.length > MAX_NAMES ? `${shown.join(', ')} and ${names.length - MAX_NAMES} more` : shown.join(', ')
}

function isKind(text: string): text is CriterionKind {
  return (CRITERION_KINDS as readonly string[]).includes(text)
}

/** Comma-separated kinds, as in the `driverDefaultCriteria` setting. Unknown kinds become problems. */
export function parseCriteriaList(text: string): { kinds: CriterionKind[]; problems: string[] } {
  const names = [...new Set(text.split(',').map((s) => s.trim()).filter(Boolean))]
  return {
    kinds: names.filter(isKind),
    problems: names.filter((n) => !isKind(n)).map((n) => `unknown criterion "${oneLine(n, 60)}" (use ${CRITERION_KINDS.join(', ')})`)
  }
}

/**
 * Criteria with the IDs C1, C2, ... in order. Each path makes one `file-exists` criterion, at the
 * place of that kind in the list, or at the end when the list does not name it. A `file-exists`
 * without a path is left out: `criteriaFor` says so as a problem.
 */
export function buildCriteria(kinds: readonly CriterionKind[], filePaths: readonly string[] = []): Criterion[] {
  const files = [...new Set(filePaths)].map((path): Omit<Criterion, 'id'> => ({ kind: 'file-exists', path }))
  const listed = kinds.flatMap((kind): Array<Omit<Criterion, 'id'>> => (kind === 'file-exists' ? files : [{ kind }]))
  const all = kinds.includes('file-exists') ? listed : [...listed, ...files]
  return all.map((c, i) => ({ id: `C${i + 1}`, ...c }))
}

const PULL_REQUEST_NEEDS: readonly CriterionKind[] = ['committed', 'pushed']
/**
 * What each criterion needs beside it in the same list. A pull request speaks of the commit that was
 * pushed, so without these a changed file or a commit nobody pushed would be work that is finished.
 * `merged-to-base` needs no push: a repository without a remote can meet it. `gates-pass` looks at the
 * tree itself, and the others stand alone.
 */
const NEEDS: Partial<Record<CriterionKind, readonly CriterionKind[]>> = {
  'pr-open': PULL_REQUEST_NEEDS,
  'ci-green': PULL_REQUEST_NEEDS,
  'review-clean': PULL_REQUEST_NEEDS,
  'pr-merged': PULL_REQUEST_NEEDS,
  'merged-to-base': ['committed']
}

const isMissing = (kinds: readonly CriterionKind[], needed: CriterionKind): boolean =>
  !kinds.includes(needed) && kinds.some((k) => NEEDS[k]?.includes(needed))

/** The criteria a list leaves out although others in it need them, each as a problem that names it. Empty: the list can work. */
export function prerequisiteProblems(kinds: readonly CriterionKind[]): string[] {
  return PULL_REQUEST_NEEDS.filter((needed) => isMissing(kinds, needed)).map((needed) => {
    const by = [...new Set(kinds)].filter((k) => NEEDS[k]?.includes(needed))
    return `"${needed}" is missing: ${by.join(', ')} ${by.length === 1 ? 'needs' : 'need'} it`
  })
}

/** The list with what others in it need: `committed` first, `pushed` after it. */
export function withPrerequisites(kinds: readonly CriterionKind[]): readonly CriterionKind[] {
  const all = isMissing(kinds, 'committed') ? (['committed', ...kinds] as const) : kinds
  if (!isMissing(kinds, 'pushed')) return all
  const at = all.indexOf('committed') + 1
  return [...all.slice(0, at), 'pushed', ...all.slice(at)]
}

/** Criteria from kinds and paths, for the project's rules and for the owner, with everything that is wrong with them. */
export function criteriaFor(kinds: readonly CriterionKind[], filePaths: readonly string[] = []): { criteria: Criterion[]; problems: string[] } {
  const criteria = buildCriteria(kinds, filePaths)
  if (kinds.includes('file-exists') && filePaths.length === 0) return { criteria, problems: ['file-exists needs a path'] }
  return { criteria, problems: [...criteriaProblems(criteria), ...prerequisiteProblems(kinds)] }
}

/** What is wrong with the path of a file inside the worktree, or null. */
export function filePathProblem(path: string): string | null {
  if (path.length > MAX_FILE_PATH) return `the path is longer than ${MAX_FILE_PATH} characters`
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path)) return 'the path has characters nobody can see'
  const parts = path.split('/')
  const safe = path.trim() !== '' && !path.includes('\\') && !/^[A-Za-z]:/.test(path) && !parts.some((p) => p === '' || p === '.' || p === '..')
  return safe ? null : 'the path must be relative to the worktree, with forward slashes and no "." or ".."'
}

/** What is wrong with each criterion of a list, in words for the owner; `prerequisiteProblems` says what the list lacks. */
export function criteriaProblems(criteria: readonly Criterion[]): string[] {
  if (criteria.length === 0) return ['no completion criteria']
  const seen = new Set<string>()
  const problems: string[] = []
  for (const c of criteria) {
    const id = oneLine(String(c.id), 40)
    if (seen.has(c.id)) problems.push(`${id}: the ID is used twice`)
    seen.add(c.id)
    if (!isKind(c.kind)) problems.push(`${id}: unknown kind "${oneLine(String(c.kind), 60)}"`)
    else if (c.kind === 'file-exists') {
      const wrong = c.path ? filePathProblem(c.path) : 'file-exists needs a path'
      if (wrong) problems.push(`${id}: ${wrong}`)
    } else if (c.path !== undefined) problems.push(`${id}: only file-exists takes a path`)
  }
  const files = criteria.filter((c) => c.kind === 'file-exists').length
  return files > MAX_FILES ? [...problems, `${files} files (limit ${MAX_FILES})`] : problems
}

/**
 * The criteria of work nobody set any for: those of the project's rules, else the defaults. `none`: why
 * there are none to use. Rules approved before `prerequisiteProblems` was checked may lack a criterion
 * that others need; the work is judged as if it was there.
 */
export function defaultWorkCriteria(policy: ProjectPolicy | null, defaults: readonly CriterionKind[]): { criteria: Criterion[] } | { none: string } {
  const kinds = withPrerequisites(policy?.criteria ?? defaults)
  if (kinds.length === 0) return { none: 'no completion criteria are set for this work' }
  // Without a criterion that asks for them, the files of the rules are for nobody.
  const { criteria, problems } = criteriaFor(kinds, kinds.includes('file-exists') ? policy?.files : [])
  return problems.length > 0 ? { none: `the completion criteria cannot be used (${oneLine(problems.join('; '))})` } : { criteria }
}

/**
 * The criteria for work in a project whose rules name none: the setting, with `gates-pass` after
 * `committed` when the approved rules have a required gate and the driver may run it. An empty
 * setting stays empty: such work is not driven.
 */
export function effectiveDefaultCriteria(
  policy: ProjectPolicy | null,
  settings: Pick<DriverSettings, 'defaultCriteria' | 'runGates'>
): CriterionKind[] {
  const kinds = [...settings.defaultCriteria]
  const canRun = settings.runGates && (policy?.gates.some((g) => g.required) ?? false)
  if (!canRun || kinds.length === 0 || kinds.includes('gates-pass')) return kinds
  const at = kinds.indexOf('committed') + 1
  return [...kinds.slice(0, at), 'gates-pass', ...kinds.slice(at)]
}

export function workKey(host: string, worktreePath: string, branch: string): string {
  return `${host}:${worktreePath}#${branch}`
}

/** The base branch for work: the project's rules, then the repository's; empty when neither names one. */
export function baseBranch(policy: ProjectPolicy | null, git: GitFact): string {
  const { base, baseRef } = git
  // Found on origin under this very name, which may itself begin with `origin/`.
  if (base && baseRef === `origin/${base}` && [undefined, '', base, baseRef].includes(policy?.base)) return base
  return (policy?.base || git.base || '').replace(/^origin\//, '')
}

/** Says that git has no branch for the named base, for a reason that would else not lead there; undefined when it has one, or none is named. */
export function baseNotFound(policy: ProjectPolicy | null, git: GitFact | null): string | undefined {
  const base = git?.baseRef === null ? baseBranch(policy, git) : ''
  return base ? `the base branch ${quoteName(base)} was not found, neither on origin nor as a local branch` : undefined
}

/** A new work item for the session's current branch. The caller has checked the criteria. */
export function newWorkItem(input: {
  identity: SessionIdentity
  git: GitFact
  policy: ProjectPolicy | null
  criteria: readonly Criterion[]
  source: WorkItem['source']
  now: number
}): WorkItem {
  const { identity, git } = input
  return {
    key: workKey(identity.host, identity.worktreePath, git.branch),
    host: identity.host,
    worktreePath: identity.worktreePath,
    branch: git.branch,
    base: baseBranch(input.policy, git),
    project: identity.project,
    criteria: input.criteria.map((c) => ({ ...c })),
    source: input.source,
    createdAt: input.now
  }
}

/** The pull request that merged exactly this tip into the base, if the facts show one. */
function mergedAtTip(pr: SessionFacts['pr'] | undefined, git: GitFact, base: string): boolean {
  return Boolean(pr) && pr !== 'none' && pr?.merged === true && pr.head === git.tip && pr.base === base
}

/**
 * Adoption: a session's branch becomes a work item when it is not the base branch and has a commit
 * the base lacks or a dirty tree. A clean branch with nothing left is adopted as finished work when
 * `pr` shows that its tip was merged, so that its session is asked to close out. Otherwise `none` says why not, and `unfinished` whether the facts
 * show uncommitted or unmerged work. A distance or a tree that is not known is not counted as unfinished.
 */
export function adoptWork(input: {
  identity: SessionIdentity
  git: GitFact
  pr?: SessionFacts['pr']
  policy: ProjectPolicy | null
  defaultCriteria: readonly CriterionKind[]
  now: number
}): { work: WorkItem } | { none: string; code: NoWorkCode; unfinished: boolean } {
  const { git, policy } = input
  const base = baseBranch(policy, git)
  const dirty = git.treeUnknown === undefined && (git.dirty > 0 || git.untracked > 0)
  const distance = comparedWith(git, base) ? git.aheadOfBase : null
  const ahead = (distance ?? 0) > 0
  const none = (code: NoWorkCode, reason: string): { none: string; code: NoWorkCode; unfinished: boolean } => ({ none: reason, code, unfinished: dirty || ahead })
  if (!git.branch) return none('no-branch', 'HEAD is not on a branch')
  if (!base) return none('no-base', 'the base branch could not be resolved')
  // A session on the branch the repository integrates on has no work of its own to take to a pull request.
  if (git.branch === base) return none(git.mainCheckout ? 'main-checkout' : 'base-branch', `the worktree is on the base branch ${quoteName(base)}`)
  if (git.integrationBranch !== undefined && git.branch === git.integrationBranch) return none('base-branch', `the worktree is on the integration branch ${quoteName(git.integrationBranch)}`)
  if (!dirty && !ahead && !mergedAtTip(input.pr, git, base)) {
    if (git.treeUnknown !== undefined) return none('tree-unknown', `it is not known whether the worktree has changes: ${git.treeUnknown}`)
    return distance === null ? none('distance-unknown', baseNotFound(policy, git) ?? 'the distance to the base branch is not known') : none('no-change', 'the branch has no change of its own')
  }
  const found = defaultWorkCriteria(policy, input.defaultCriteria)
  if ('none' in found) return none('no-criteria', found.none)
  return { work: newWorkItem({ identity: input.identity, git, policy, criteria: found.criteria, source: 'default', now: input.now }) }
}

// ---------------------------------------------------------------------------
// What the facts say about each criterion
// ---------------------------------------------------------------------------

type Finding = [status: CriterionStatus, evidence: string]

const NO_GIT: Finding = ['unknown', 'git was not read']

/**
 * Whether the collector's base comparisons are about this base branch. They are about the ref it
 * names and no other: a base that did not resolve, or another branch, was not compared.
 */
function comparedWith(git: GitFact, base: string): boolean {
  const ref = git.baseRef === undefined ? git.base : git.baseRef
  if (!base || !ref) return false
  const name = ref.replace(/^refs\/(remotes|heads)\//, '')
  return name === base || name === `origin/${base}`
}

/** Whether the tip is in the work's base. `known` false: that base was not compared at all. */
export function tipInBase(git: GitFact, base: string): { known: boolean; merged: boolean | null } {
  const known = comparedWith(git, base)
  return { known, merged: known ? git.mergedIntoBase : null }
}

/**
 * The pull request goes into another branch than the work's base (a stack parent, an integration branch). The
 * branch a repository integrates on (`integrationBranch`: the work was cut from it, and it has the base in its
 * history) is no other base.
 */
export function targetsOtherBase(pr: PrFact, work: WorkItem, git?: Pick<GitFact, 'integrationBranch'> | null): boolean {
  return work.base !== '' && pr.base !== work.base && git?.integrationBranch !== pr.base
}

/**
 * A pull request closed without a merge whose work is on the base anyway: the tip is in it, or its changes are
 * (`contentInBase`), because the work went in through another pull request. Read by content, never by a pull request's number.
 */
export function landedElsewhere({ pr, git }: SessionFacts, work: WorkItem): PrFact | null {
  // The pull request is the one at the tip: a branch that was reset to the base says nothing about what a closed pull request proposed.
  if (!pr || pr === 'none' || pr.merged || !pr.closed || !git || pr.head !== git.tip || targetsOtherBase(pr, work, git)) return null
  // A pull request into the integration branch is judged against that branch, any other against the base.
  if (pr.base !== work.base) return git.contentInIntegration === true ? pr : null
  const { known, merged } = tipInBase(git, work.base)
  return merged === true || (known && git.contentInBase === true) ? pr : null
}

/**
 * Whether a merged pull request into the work's base carried everything on the branch. `covered`: the
 * tip is its head (a squash or rebase merge included), or is in the base. `not-covered`: the branch
 * has commits it did not carry. `unknown`: the base was not compared, so nobody may be asked for a new
 * pull request. Null: there is no such merge, or git was not read.
 */
export function mergeCoverage({ pr, git }: SessionFacts, work: WorkItem): { pr: PrFact; state: 'covered' | 'not-covered' | 'unknown' } | null {
  if (!pr || pr === 'none' || !pr.merged || !git || targetsOtherBase(pr, work, git)) return null
  // A merge into the integration branch is judged against it: the base says nothing of what went there.
  if (pr.base !== work.base) return { pr, state: pr.head === git.tip || git.contentInIntegration === true ? 'covered' : 'unknown' }
  const { merged } = tipInBase(git, work.base)
  if (pr.head === git.tip || merged === true) return { pr, state: 'covered' }
  return { pr, state: merged === false ? 'not-covered' : 'unknown' }
}

/** What a merged pull request says about the steps up to the merge. It says nothing about the checks. */
function closedByMerge(facts: SessionFacts, work: WorkItem): Finding | null {
  const merge = mergeCoverage(facts, work)
  return merge?.state === 'covered' ? ['met', mergedText(merge.pr)] : null
}

/** The finding of every pull-request criterion when the merge lacks commits of the branch, or may. */
function leftBehind(facts: SessionFacts, work: WorkItem): Finding | null {
  const merge = mergeCoverage(facts, work)
  if (!merge || merge.state === 'covered') return null
  const at = `PR #${merge.pr.number} was merged at ${shortSha(merge.pr.head)}`
  const tip = shortSha(facts.git?.tip ?? '')
  if (merge.state === 'unknown') return ['unknown', `${at}; not known whether that has the tip ${tip}`]
  return ['unmet', `${at}; the tip ${tip} has commits it did not carry`]
}

/** The checks a merge can go ahead without. */
const CHECK_KINDS: readonly CriterionKind[] = ['gates-pass', 'ci-green', 'review-clean']

/** A merge ends the wait for a check; it does not make the check pass. */
function despiteMerge(kind: CriterionKind, own: Finding, facts: SessionFacts, work: WorkItem): Finding {
  const merge = mergeCoverage(facts, work)
  if (merge?.state !== 'covered' || own[0] === 'met' || checkUnread(kind, facts)) return own
  return [own[0], `PR #${merge.pr.number} was merged without it: ${own[1]}`]
}

/** The checks the work asks for that no evidence of their own had met when its pull request was merged. One that was not read is not among them. */
export function mergedWithout(work: WorkItem, facts: SessionFacts, results: readonly CriterionResult[]): CriterionKind[] {
  if (mergeCoverage(facts, work)?.state !== 'covered') return []
  return CHECK_KINDS.filter((kind) => results.some((r) => r.kind === kind && r.status !== 'met') && !checkUnread(kind, facts))
}

/** A gate that did not start (or was killed) says nothing about the code, so the worker cannot fix it. */
export function couldNotRun(failure: GateFailure): boolean {
  return failure.exit === null && !failure.timedOut
}

/** A branch of `origin` and the commits on the tip it lacks. `ahead` null: there is none, or with a name that it no longer exists. */
export interface RemoteBranch {
  name: string | null
  ahead: number | null
}

/** The branch of `origin` under another name that this one tracks; null when that is the base of the work, which a branch made from it tracks before anything is pushed. */
function trackedElsewhere({ tracked }: GitFact, { base }: WorkItem): RemoteBranch | null {
  return tracked && base && tracked.name !== `origin/${base}` ? tracked : null
}

/**
 * The branch of `origin` that counts for "pushed", the one reading of `upstream`, `ahead` and
 * `tracked`: the branch of the same name. One of another name that the branch tracks takes its place
 * only when `origin` has none of the work's own name and that one has the tip already. A pull request
 * of the own branch does not have the commits that only a parent of the stack has. When the tracked one
 * lacks commits it is never named: it can be a release branch, and nobody may be sent to push there.
 */
export function remoteBranch(git: GitFact, work: WorkItem): RemoteBranch {
  const own: RemoteBranch = { name: git.upstream, ahead: git.ahead }
  const other = trackedElsewhere(git, work)
  return own.ahead === null && other?.ahead === 0 ? other : own
}

/** The remote branch that is known to have been there and is gone, or null. */
function goneBranch(git: GitFact, work: WorkItem): string | null {
  const other = trackedElsewhere(git, work)
  return git.upstream ?? (other?.ahead === null ? other.name : null)
}

/** A remote the driver does not read, which the branch is set to go to. */
export interface UnreadRemote {
  reason: string
  /** What the owner can do about it. */
  next: string
  /** What it is told of as: the setting and the remote, without the tip. */
  about: { kind: 'other-remote' | 'push-remote'; remote: string }
}

const PUSH_REMOTE_SETTING = {
  branch: 'its push remote (branch.<name>.pushRemote)',
  default: 'the default push remote (remote.pushDefault)'
} as const

/** Why nobody can say whether the branch is pushed, or may be asked to push it: it goes to a remote the driver does not read. Null: it does not. */
export function unreadRemote({ branch, otherRemote, pushRemote }: GitFact): UnreadRemote | null {
  if (otherRemote !== undefined) {
    return {
      reason: `the branch ${quoteName(branch)} tracks the remote ${quoteName(otherRemote)}, and the driver reads only origin`,
      next: 'make the branch track origin or drop the criterion',
      about: { kind: 'other-remote', remote: otherRemote }
    }
  }
  if (!pushRemote) return null
  return {
    reason: `the branch ${quoteName(branch)} is set to push to ${quoteName(pushRemote.name)}, ${PUSH_REMOTE_SETTING[pushRemote.from]}, and the driver reads only origin`,
    // Right for both settings: the one of the branch comes before the default.
    next: 'set the push remote of the branch to origin or drop the criterion',
    about: { kind: 'push-remote', remote: pushRemote.name }
  }
}

/** The work's base on `origin` has the tip, so there is nothing left to push, whatever became of the branch. */
function landedOnOrigin(git: GitFact, work: WorkItem): boolean {
  // A local base has a `baseRef` without `origin/`, or a `base` that is named like it.
  return git.baseRef === `origin/${git.base}` && tipInBase(git, work.base).merged === true
}

/**
 * The remote branch is gone and may have been deleted at a merge, so nobody may be asked to push it
 * again: the forge was not read, or it reports a merge that may or may not have carried the tip.
 */
export function maybeDeletedAtMerge(facts: SessionFacts, work: WorkItem): boolean {
  const { git, pr, prSource } = facts
  if (!git) return false
  if (remoteBranch(git, work).ahead !== null) return false
  if (mergeCoverage(facts, work)?.state === 'unknown') return true
  return goneBranch(git, work) !== null && pr === null && prSource !== 'unconfigured'
}

/** What a pass got from the forge and the review tool. */
type ForgeAnswers = Pick<SessionFacts, 'pr' | 'prSource' | 'review' | 'reviewSource'>

/** A check the forge or the review tool was asked for and gave no answer about. Nobody can say then that it is missing. */
export function checkUnread(kind: CriterionKind, { pr, review, reviewSource }: ForgeAnswers): boolean {
  if (kind === 'ci-green') return pr !== null && pr !== 'none' && (pr.ciSource === 'error' || pr.requiredUnread === 'undecided')
  return kind === 'review-clean' && review === null && reviewSource === 'error'
}

/** Nothing the work may need of the forge is missing from this pass. What nobody can read, because no forge is set up, is not missing. */
export function isForgeRead({ criteria }: WorkItem, facts: ForgeAnswers): boolean {
  const { pr, prSource } = facts
  if (pr === null) return prSource === 'unconfigured'
  return pr === 'none' || (!checkUnread('ci-green', facts) && !(checkUnread('review-clean', facts) && criteria.some((c) => c.kind === 'review-clean')))
}

/** That a pull request is merged, and since when nobody could confirm it. */
const mergedText = ({ number, asOf }: PrFact): string => (asOf?.part === 'pr' ? `PR #${number} was merged when the forge last answered, ${timeText(asOf.at)}` : `PR #${number} is merged`)
const timeText = (at: number): string => new Date(at).toISOString()

const FORGE_SILENT: Record<ForgeFailure, string> = {
  unreachable: 'the forge did not answer',
  refused: 'the forge did not answer: it refused the request',
  limited: 'the forge did not answer: it limits the number of requests',
  notUnderstood: 'the forge did not answer in a form the driver can read'
}

/** The pull request is not known although a forge is set up and the repository is the right one. */
export const pullUnread = ({ pr, prSource }: SessionFacts): boolean => pr === null && prSource === 'error'

/** Why there is no pull request fact although a forge is set up. */
export const forgeSilence = ({ prFailure }: SessionFacts): string => (prFailure ? FORGE_SILENT[prFailure] : 'the forge was not read')

function committed({ git }: SessionFacts): Finding {
  if (!git) return NO_GIT
  if (git.treeUnknown !== undefined) return ['unknown', git.treeUnknown]
  if (git.dirty === 0 && git.untracked === 0) return ['met', `the tree is clean at ${shortSha(git.tip)}`]
  return ['unmet', `${git.dirty} modified and ${git.untracked} untracked files`]
}

function pushed(facts: SessionFacts, work: WorkItem): Finding {
  const { git } = facts
  if (!git) return NO_GIT
  const closed = closedByMerge(facts, work)
  if (closed) return closed
  if (git.remoteUnread !== undefined) return ['unknown', git.remoteUnread]
  const { name, ahead } = remoteBranch(git, work)
  const remote = quoteName(name ?? '')
  if (ahead === 0) return ['met', `tip ${shortSha(git.tip)} is on ${remote}`]
  if (landedOnOrigin(git, work)) return ['met', `tip ${shortSha(git.tip)} is in ${quoteName(`origin/${work.base}`)}`]
  const unread = unreadRemote(git)
  if (unread !== null) return ['unknown', unread.reason]
  if (ahead !== null) return ['unmet', `${ahead} commits are not on ${remote}`]
  if (!maybeDeletedAtMerge(facts, work)) return ['unmet', name === null ? `origin has no branch ${quoteName(git.branch)}` : `${remote} no longer exists`]
  const gone = goneBranch(git, work)
  if (gone === null) return ['unknown', 'the remote branch may have been deleted at the merge']
  return ['unknown', `${quoteName(gone)} is gone and ${facts.pr === null ? forgeSilence(facts) : 'may have been deleted at the merge'}`]
}

function gateFinding(gates: GatesFact, runGates: boolean): Finding {
  const broken = gates.failing.filter(couldNotRun).map((f) => f.id)
  const failed = gates.failing.filter((f) => !couldNotRun(f)).map((f) => f.id)
  const notRun = broken.length > 0 ? `could not be run: ${quotedNames(broken)}` : ''
  if (failed.length > 0) return ['unmet', `failed: ${quotedNames(failed)}${notRun ? `; ${notRun}` : ''}`]
  if (notRun) return ['unknown', notRun]
  if (gates.running) return ['unmet', 'a gate run is in progress']
  if (gates.due.length > 0) {
    return runGates ? ['unmet', `not run on this tip: ${quotedNames(gates.due)}`] : ['unknown', 'gate runs are turned off']
  }
  return ['met', `every required gate passed on ${shortSha(gates.tip)}`]
}

function gatesPass(facts: SessionFacts, work: WorkItem, runGates: boolean): Finding {
  const { git, gates } = facts
  if (!git) return NO_GIT
  if (!gates) return ['unknown', 'the gate plan was not read']
  if (!gates.configured) return ['unknown', 'the project has no gates']
  if (!gates.approved) return ['unknown', 'the gate definitions are not approved']
  if (gates.tip !== git.tip) return ['unknown', `the gate plan is for ${shortSha(gates.tip)}, not the tip`]
  const found = gateFinding(gates, runGates)
  const merged = mergeCoverage(facts, work)?.state === 'covered'
  // What is not committed was in no gate run. Once the work is merged only the merged commit counts.
  if (found[0] === 'met' && !merged && git.treeUnknown !== undefined) return ['unknown', git.treeUnknown]
  return found[0] === 'met' && !merged && git.dirty + git.untracked > 0 ? ['unmet', 'the worktree has changes no gate has seen'] : found
}

/** A branch with no pull request whose work is already in the branch the repository integrates on: there is nothing to open a pull request for. */
export function isInIntegration({ pr, git }: SessionFacts): boolean {
  return pr === 'none' && git?.contentInIntegration === true && git.atIntegrationTip !== true
}

/** The finding every pull-request criterion shares when no pull request into the base can meet it. */
function noPr(facts: SessionFacts, work: WorkItem): Finding | null {
  const { pr } = facts
  if (pr === 'none') return ['unmet', 'the branch has no pull request']
  if (!pr) return ['unknown', facts.prSource === 'unconfigured' ? 'no forge is set up for this repository' : forgeSilence(facts)]
  if (targetsOtherBase(pr, work, facts.git)) return ['unmet', `PR #${pr.number} targets ${quoteName(pr.base)}, not ${quoteName(work.base)}`]
  return pr.merged && !facts.git ? NO_GIT : leftBehind(facts, work)
}

function prOpen(pr: PrFact): Finding {
  if (pr.merged) return ['met', mergedText(pr)]
  return pr.closed ? ['unmet', `PR #${pr.number} was closed without a merge`] : ['met', `PR #${pr.number} is open`]
}

/** A forge that does not say which checks are required cannot tell of one that has not reported. */
function requiredNote({ requiredUnread }: PrFact): string {
  if (requiredUnread === 403) return ' (the required checks could not be read with this token)'
  return requiredUnread === 404 ? ' (no required checks could be read: the base has no protection, or the token may not read it)' : ''
}

/** What a pull request waits for when GitHub blocks it and does not say why; null when that is not so. */
export function blockedMerge({ ci, requiredUnread }: PrFact, where: string): string | null {
  if (ci !== 'pending' || requiredUnread !== 'blocked') return null
  return `GitHub blocks the merge of ${where}, and with this token it cannot be told whether a required check or an approval is missing`
}

/** Why the CI state is not known although the checks that reported are fine; null when that is not so. */
export function undecidedMerge({ ci, requiredUnread }: PrFact, where: string): string | null {
  if (ci !== 'unknown' || requiredUnread !== 'undecided') return null
  return `GitHub has not worked out yet whether it blocks the merge of ${where}, and with this token it cannot be told whether a required check is missing`
}

function ciGreen(pr: PrFact, git: GitFact | null): Finding {
  if (!git) return NO_GIT
  const head = `${shortSha(pr.head)}${pr.asOf ? ` when it was last read, ${timeText(pr.asOf.at)}` : ''}`
  // After the merge the head that was merged is the one that counts.
  if (!pr.merged && pr.head !== git.tip) return ['unmet', `PR head ${head} is not the local tip ${shortSha(git.tip)}`]
  switch (pr.ci) {
    case 'success':
      return ['met', `CI succeeded on ${head}${requiredNote(pr)}`]
    case 'pending':
      return ['unmet', blockedMerge(pr, head) ?? `CI is running on ${head}`]
    case 'failure':
      return ['unmet', `CI failed on ${head}${pr.ciFailing.length > 0 ? `: ${quotedNames(pr.ciFailing)}` : ''}`]
    case 'none':
      return ['unknown', `${head} has no CI${requiredNote(pr)}`]
    default:
      return ['unknown', undecidedMerge(pr, head) ?? `the CI state of ${shortSha(pr.head)} was not read`]
  }
}

/** The verdict is about the whole pull request, not only about the changes since an earlier review. */
export const isWholeReview = ({ scope, basis }: ReviewFact): boolean => scope !== 'delta' && (basis === undefined || basis === 'whole')

/** A clean verdict on a delta counts only when the delta chains back to enough whole-PR rounds. A delta run that does not say so does not. */
export function restsOnWholeReview({ scope, basis }: ReviewFact): boolean {
  return basis === undefined ? scope !== 'delta' : basis !== 'delta-unanchored'
}

/**
 * Findings that the owner's merge rules no longer count as a fault: from the last whole round on, or in
 * a delta review that rests on those rounds, none of the severities that block at that stage stands in
 * the changed lines. What is left is filed as follow-up issues, not fixed. Findings whose severity was
 * not read (`standing` absent) are never such findings.
 */
export function findingsStand(review: ReviewFact): boolean {
  const { standing } = review
  return review.verdict === 'findings' && standing !== undefined && standing.stage !== 'before-cap' && !standing.blocks && restsOnWholeReview(review)
}

function reviewClean(pr: PrFact, { review, reviewSource }: SessionFacts): Finding {
  const head = shortSha(pr.head)
  if (!review) return ['unknown', reviewSource === 'unconfigured' ? 'the review tool is not set up' : 'the review verdict was not read']
  // Before the merge a missing verdict is a step to take; after it nobody can say what a review would have found.
  const missing: CriterionStatus = pr.merged ? 'unknown' : 'unmet'
  if (review === 'none' || review.head !== pr.head) return [missing, `no review verdict for ${head}`]
  if (review.verdict === 'error') return [missing, `the last review of ${head} did not finish`]
  if (findingsStand(review)) return ['met', `the review of ${head} has no finding that blocks at this stage (${review.standing?.stage === 'delta' ? `delta review ${review.standing.deltaNumber ?? '?'}` : `whole round ${review.round}`}); the rest is for follow-up issues, which the driver cannot check`]
  if (review.verdict === 'findings') return ['unmet', `the review of ${head} has findings (round ${review.round})`]
  if (!restsOnWholeReview(review)) return ['unmet', `the clean review of ${head} covers only a delta that no whole-PR review leads up to`]
  return ['met', `the review of ${head} is clean`]
}

function prMerged(pr: PrFact): Finding {
  return pr.merged ? ['met', mergedText(pr)] : ['unmet', `PR #${pr.number} is not merged`]
}

function mergedToBase(facts: SessionFacts, work: WorkItem): Finding {
  const { git } = facts
  if (!git) return NO_GIT
  const base = work.base ? quoteName(work.base) : 'the base branch'
  const { known, merged } = tipInBase(git, work.base)
  if (merged) return ['met', `the tip is in ${base}`]
  const merge = mergeCoverage(facts, work)
  // After a squash or rebase merge the base never contains the tip itself.
  if (merge?.state === 'covered') return ['met', merge.pr.asOf?.part === 'pr' ? mergedText(merge.pr) : `PR #${merge.pr.number} merged the tip into ${merge.pr.base ? quoteName(merge.pr.base) : base}`]
  if (known && git.contentInBase === true) return ['met', `the changes of the branch are in ${base}`]
  if (!known) return ['unknown', `${base} was not compared with the tip`]
  if (merged === null) return ['unknown', `not known whether the tip is in ${base}`]
  if (pullUnread(facts)) return ['unknown', `the tip is not in ${base}, and a pull request may have merged it: ${forgeSilence(facts)}`]
  return ['unmet', `the tip is not in ${base}`]
}

function fileExists({ files }: SessionFacts, path: string | undefined): Finding {
  if (!path) return ['unknown', 'the criterion names no file']
  const name = quoteName(path, 120)
  if (!Object.hasOwn(files, path)) return ['unknown', `${name} was not looked at`]
  return files[path] ? ['met', `${name} exists`] : ['unmet', `${name} is missing or empty`]
}

/** The owner accepted one commit. Nobody has looked at a later one. */
function ownerAccepted({ git }: SessionFacts, { acceptedAt, acceptedTip }: WorkItem): Finding {
  if (acceptedAt === undefined) return ['unmet', 'the owner has not accepted the work']
  if (!git) return NO_GIT
  if (acceptedTip === undefined) return ['unmet', 'the acceptance by the owner names no commit']
  if (acceptedTip !== git.tip) return ['unmet', `the owner accepted ${shortSha(acceptedTip)}, not the tip ${shortSha(git.tip)}`]
  return ['met', `the owner accepted ${shortSha(git.tip)}`]
}

/** The criteria about a pull request, once there is one that can meet them. */
function pullRequestFinding(kind: CriterionKind, work: WorkItem, facts: SessionFacts): Finding {
  // Work already on the branch the repository integrates on needs no pull request; what no pull request was read for stays unmet.
  if (facts.pr === 'none' && isInIntegration(facts) && (kind === 'pr-open' || kind === 'pr-merged')) return ['met', `the work is already in ${quoteName(facts.git?.integrationBranch ?? '')}, the branch this repository integrates on`]
  const missing = noPr(facts, work)
  const { pr, git } = facts
  if (missing || !pr || pr === 'none') return missing ?? NO_GIT
  const landed = landedElsewhere(facts, work)
  if (landed && (kind === 'pr-open' || kind === 'pr-merged')) return ['met', `PR #${landed.number} was closed without a merge, and the work is in ${quoteName(pr.base)}: it went in through another pull request`]
  if (kind === 'pr-open') return prOpen(pr)
  if (kind === 'pr-merged') return prMerged(pr)
  return despiteMerge(kind, kind === 'ci-green' ? ciGreen(pr, git) : reviewClean(pr, facts), facts, work)
}

function evaluateOne(criterion: Criterion, work: WorkItem, facts: SessionFacts, runGates: boolean): Finding {
  switch (criterion.kind) {
    case 'committed':
      return committed(facts)
    case 'pushed':
      return pushed(facts, work)
    case 'gates-pass':
      return despiteMerge('gates-pass', gatesPass(facts, work, runGates), facts, work)
    case 'pr-open':
    case 'ci-green':
    case 'review-clean':
    case 'pr-merged':
      return pullRequestFinding(criterion.kind, work, facts)
    case 'merged-to-base':
      return mergedToBase(facts, work)
    case 'file-exists':
      return fileExists(facts, criterion.path)
    case 'owner-accepted':
      return ownerAccepted(facts, work)
    default:
      return ['unknown', 'unknown criterion']
  }
}

/**
 * One result per criterion, in order. A fact that was not read, or whose source is not set up, gives
 * `unknown`, never `met`. With `runGates` false a missing gate receipt is `unknown`: none will come.
 */
export function evaluateCriteria(work: WorkItem, facts: SessionFacts, runGates = true): CriterionResult[] {
  return work.criteria.map((c) => {
    const [status, evidence] = evaluateOne(c, work, facts, runGates)
    return { id: c.id, kind: c.kind, status, evidence }
  })
}

/** Every criterion is met. An empty list is not finished work. */
export function allMet(results: readonly CriterionResult[]): boolean {
  return results.length > 0 && results.every((r) => r.status === 'met')
}

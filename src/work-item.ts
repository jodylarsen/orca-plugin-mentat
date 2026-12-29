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
  PrFact,
  ProjectPolicy,
  SessionFacts,
  SessionIdentity,
  WorkItem
} from './driver-types'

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
 * place of that kind in the list, or at the end when the list does not name it.
 */
export function buildCriteria(kinds: readonly CriterionKind[], filePaths: readonly string[] = []): Criterion[] {
  const files = filePaths.map((path): Omit<Criterion, 'id'> => ({ kind: 'file-exists', path }))
  const listed = kinds.flatMap((kind): Array<Omit<Criterion, 'id'>> => (kind === 'file-exists' && files.length > 0 ? files : [{ kind }]))
  const all = kinds.includes('file-exists') ? listed : [...listed, ...files]
  return all.map((c, i) => ({ id: `C${i + 1}`, ...c }))
}

/** A path inside the worktree: relative, forward slashes, no `..`, no drive letter. */
function isSafeRelativePath(path: string): boolean {
  if (!path.trim() || /[\\\0]/.test(path)) return false
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  return !path.split('/').includes('..')
}

/** What is wrong with a criteria list, in words for the owner. Empty: it can be used. */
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
      if (!c.path) problems.push(`${id}: file-exists needs a path`)
      else if (!isSafeRelativePath(c.path)) problems.push(`${id}: the path must be relative to the worktree, with forward slashes and no ".."`)
    } else if (c.path !== undefined) problems.push(`${id}: only file-exists takes a path`)
  }
  return problems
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
function baseBranch(policy: ProjectPolicy | null, git: GitFact): string {
  return (policy?.base || git.base || '').replace(/^origin\//, '')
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

/**
 * Adoption: a session's branch becomes a work item when it is not the base branch and has a commit
 * the base lacks or a dirty tree. Otherwise `none` says why not, and `unfinished` whether the facts
 * show uncommitted or unmerged work. A distance that is not known is not counted as unfinished.
 */
export function adoptWork(input: {
  identity: SessionIdentity
  git: GitFact
  policy: ProjectPolicy | null
  defaultCriteria: readonly CriterionKind[]
  now: number
}): { work: WorkItem } | { none: string; unfinished: boolean } {
  const { git, policy } = input
  const dirty = git.dirty > 0 || git.untracked > 0
  const ahead = (git.aheadOfBase ?? 0) > 0
  const none = (reason: string): { none: string; unfinished: boolean } => ({ none: reason, unfinished: dirty || ahead })
  const base = baseBranch(policy, git)
  if (!git.branch) return none('HEAD is not on a branch')
  if (!base) return none('the base branch could not be resolved')
  if (git.branch === base) return none(`the worktree is on the base branch ${quoteName(base)}`)
  if (!dirty && !ahead) {
    return none(git.aheadOfBase === null ? 'the distance to the base branch is not known' : 'the branch has no change of its own')
  }
  const criteria = buildCriteria(policy?.criteria ?? input.defaultCriteria)
  if (criteria.length === 0) return none('no completion criteria are set for this work')
  return { work: newWorkItem({ identity: input.identity, git, policy, criteria, source: 'default', now: input.now }) }
}

// ---------------------------------------------------------------------------
// What the facts say about each criterion
// ---------------------------------------------------------------------------

type Finding = [status: CriterionStatus, evidence: string]

const NO_GIT: Finding = ['unknown', 'git was not read']

/**
 * Whether a merged pull request carried everything on the branch. `closed`: the tip is its head, or is
 * in the base branch, so nothing before the merge is left to do. `left-behind`: the branch has commits
 * it did not carry. Null: there is no merged pull request, or git was not read.
 */
export function mergeCoverage({ pr, git }: SessionFacts): { pr: PrFact; state: 'closed' | 'left-behind' } | null {
  if (!pr || pr === 'none' || !pr.merged || !git) return null
  return { pr, state: pr.head === git.tip || git.mergedIntoBase === true ? 'closed' : 'left-behind' }
}

/** What a merged pull request says about the criteria before the merge. */
function closedByMerge(facts: SessionFacts): Finding | null {
  const merge = mergeCoverage(facts)
  return merge?.state === 'closed' ? ['met', `PR #${merge.pr.number} is merged`] : null
}

/** The finding of every pull-request criterion when the merged pull request lacks commits of the branch. */
function leftBehind(facts: SessionFacts): Finding | null {
  const merge = mergeCoverage(facts)
  if (merge?.state !== 'left-behind') return null
  const tip = shortSha(facts.git?.tip ?? '')
  return ['unmet', `PR #${merge.pr.number} was merged at ${shortSha(merge.pr.head)}; the tip ${tip} has commits it did not carry`]
}

/** A gate that did not start (or was killed) says nothing about the code, so the worker cannot fix it. */
export function couldNotRun(failure: GateFailure): boolean {
  return failure.exit === null && !failure.timedOut
}

/**
 * The branch had a remote branch that is gone, and the forge was not read: it may have been deleted at
 * a merge, so nobody may be asked to push it again.
 */
export function maybeDeletedAtMerge({ git, pr, prSource }: SessionFacts): boolean {
  return Boolean(git?.upstream) && git?.ahead === null && pr === null && prSource !== 'unconfigured'
}

function committed({ git }: SessionFacts): Finding {
  if (!git) return NO_GIT
  if (git.dirty === 0 && git.untracked === 0) return ['met', `the tree is clean at ${shortSha(git.tip)}`]
  return ['unmet', `${git.dirty} modified and ${git.untracked} untracked files`]
}

function pushed(facts: SessionFacts): Finding {
  const { git } = facts
  if (!git) return NO_GIT
  const closed = closedByMerge(facts)
  if (closed) return closed
  if (!git.upstream) return ['unmet', 'the branch has no remote branch']
  const upstream = quoteName(git.upstream)
  // Git gives no distance when the remote branch no longer exists.
  if (git.ahead === null) {
    return maybeDeletedAtMerge(facts) ? ['unknown', `${upstream} is gone and the forge was not read`] : ['unmet', `${upstream} no longer exists`]
  }
  if (git.ahead > 0) return ['unmet', `${git.ahead} commits are not on ${upstream}`]
  return ['met', `tip ${shortSha(git.tip)} is on ${upstream}`]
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

function gatesPass(facts: SessionFacts, runGates: boolean): Finding {
  const { git, gates } = facts
  if (!git) return NO_GIT
  const closed = closedByMerge(facts)
  if (closed) return closed
  if (!gates) return ['unknown', 'the gate plan was not read']
  if (!gates.configured) return ['unknown', 'the project has no gates']
  if (!gates.approved) return ['unknown', 'the gate definitions are not approved']
  if (gates.tip !== git.tip) return ['unknown', `the gate plan is for ${shortSha(gates.tip)}, not the tip`]
  const found = gateFinding(gates, runGates)
  // What is not committed was in no gate run.
  return found[0] === 'met' && git.dirty + git.untracked > 0 ? ['unmet', 'the worktree has changes no gate has seen'] : found
}

/** The finding every pull-request criterion shares when there is no pull request to look at. */
function noPr(facts: SessionFacts): Finding {
  if (facts.pr === 'none') return ['unmet', 'the branch has no pull request']
  return ['unknown', facts.prSource === 'unconfigured' ? 'no forge is set up for this repository' : 'the forge was not read']
}

function prOpen(facts: SessionFacts): Finding {
  const { pr } = facts
  if (!pr || pr === 'none') return noPr(facts)
  if (pr.merged) return closedByMerge(facts) ?? leftBehind(facts) ?? NO_GIT
  return pr.closed ? ['unmet', `PR #${pr.number} was closed without a merge`] : ['met', `PR #${pr.number} is open`]
}

function ciGreen(facts: SessionFacts): Finding {
  const { pr, git } = facts
  if (!pr || pr === 'none') return noPr(facts)
  if (pr.merged) return closedByMerge(facts) ?? leftBehind(facts) ?? NO_GIT
  if (!git) return NO_GIT
  const head = shortSha(pr.head)
  if (pr.head !== git.tip) return ['unmet', `PR head ${head} is not the local tip ${shortSha(git.tip)}`]
  switch (pr.ci) {
    case 'success':
      return ['met', `CI succeeded on ${head}`]
    case 'pending':
      return ['unmet', `CI is running on ${head}`]
    case 'failure':
      return ['unmet', `CI failed on ${head}${pr.ciFailing.length > 0 ? `: ${quotedNames(pr.ciFailing)}` : ''}`]
    case 'none':
      return ['unknown', `${head} has no CI`]
    default:
      return ['unknown', `the CI state of ${head} was not read`]
  }
}

function reviewClean(facts: SessionFacts): Finding {
  const { pr, review } = facts
  if (!pr || pr === 'none') return noPr(facts)
  const behind = leftBehind(facts)
  if (behind) return behind
  const head = shortSha(pr.head)
  if (!review) return ['unknown', facts.reviewSource === 'unconfigured' ? 'the review tool is not set up' : 'the review verdict was not read']
  if (review === 'none' || review.head !== pr.head || review.verdict === 'error') {
    // A merge does not prove a clean review, and none can be asked for any more.
    if (pr.merged) return ['unknown', `PR #${pr.number} was merged and has no readable verdict for ${head}`]
    return ['unmet', review !== 'none' && review.head === pr.head ? `the last review of ${head} did not finish` : `no review verdict for ${head}`]
  }
  return review.verdict === 'clean' ? ['met', `the review of ${head} is clean`] : ['unmet', `the review of ${head} has findings (round ${review.round})`]
}

function prMerged(facts: SessionFacts): Finding {
  const { pr } = facts
  if (!pr || pr === 'none') return noPr(facts)
  if (pr.merged) return closedByMerge(facts) ?? leftBehind(facts) ?? NO_GIT
  return ['unmet', `PR #${pr.number} is not merged`]
}

function mergedToBase({ git }: SessionFacts, work: WorkItem): Finding {
  if (!git) return NO_GIT
  const base = work.base ? quoteName(work.base) : 'the base branch'
  if (git.mergedIntoBase === null) return ['unknown', `not known whether the tip is in ${base}`]
  return git.mergedIntoBase ? ['met', `the tip is in ${base}`] : ['unmet', `the tip is not in ${base}`]
}

function fileExists({ files }: SessionFacts, path: string | undefined): Finding {
  if (!path) return ['unknown', 'the criterion names no file']
  const name = quoteName(path, 120)
  if (!Object.hasOwn(files, path)) return ['unknown', `${name} was not looked at`]
  return files[path] ? ['met', `${name} exists`] : ['unmet', `${name} is missing or empty`]
}

function evaluateOne(criterion: Criterion, work: WorkItem, facts: SessionFacts, runGates: boolean): Finding {
  switch (criterion.kind) {
    case 'committed':
      return committed(facts)
    case 'pushed':
      return pushed(facts)
    case 'gates-pass':
      return gatesPass(facts, runGates)
    case 'pr-open':
      return prOpen(facts)
    case 'ci-green':
      return ciGreen(facts)
    case 'review-clean':
      return reviewClean(facts)
    case 'pr-merged':
      return prMerged(facts)
    case 'merged-to-base':
      return mergedToBase(facts, work)
    case 'file-exists':
      return fileExists(facts, criterion.path)
    case 'owner-accepted':
      return work.acceptedAt !== undefined ? ['met', 'the owner accepted the work'] : ['unmet', 'the owner has not accepted the work']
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

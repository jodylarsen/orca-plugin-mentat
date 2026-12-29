import { ForgeHttpError, repoPath, type FetchFn, type ForgeClient } from './pr-review'

/**
 * Fact collection for the PR lifecycle engine (docs/pr-lifecycle-engine.md §3.1, §9).
 * This file holds the forge-neutral `PrFacts` type and the GitHub reader. It only
 * reads: no merge, approve, undraft or branch delete. The token never leaves
 * `githubClient` and never appears in an error message.
 */

export const GITHUB_API_URL = 'https://api.github.com/'

export type CiRollup = 'success' | 'pending' | 'failure' | 'missing' | 'none' | 'unknown'
export type CiContextState = 'success' | 'pending' | 'failure' | 'neutral' | 'skipped'
export type MergeableFact = 'yes' | 'no' | 'unknown'

export interface CiContext {
  name: string
  state: CiContextState
  source: 'check-run' | 'status'
  /** The raw conclusion or state the forge reported, for failure reports. */
  detail: string | null
}

export interface CiFacts {
  state: CiRollup
  required: string[] | null
  requiredStatus: number
  contexts: CiContext[]
  missing: string[]
  failing: string[]
  pending: string[]
  /** The error of a request that would have given the state (only with `keepPull`). */
  unread?: unknown
}

export type ApprovalState = 'approved' | 'changes_requested' | 'dismissed'

export interface ApprovalItem {
  user: string
  state: ApprovalState
  commitId: string | null
  onHead: boolean
  submittedAt: string | null
}

export interface ApprovalFacts {
  known: boolean
  required: number | null
  items: ApprovalItem[]
  validOnHead: string[]
  changesRequested: string[]
}

export interface PrFacts {
  forge: 'github' | 'forgejo'
  repo: string
  number: number
  head: string
  headRef: string
  headRepo: string | null
  fromFork: boolean
  base: string
  baseSha: string
  title: string
  draft: boolean
  merged: boolean
  closed: boolean
  mergeCommit: string | null
  mergeable: MergeableFact
  mergeableState: string | null
  ci: CiFacts
  approvals: ApprovalFacts
}

export interface CollectOptions {
  wipPrefixes?: readonly string[]
  /**
   * Keep the pull request when a request about its CI or its reviews fails: the CI state is then `unknown`
   * with `unread`, or the approvals are not known. Without it, such a failure throws.
   */
  keepPull?: true
}

const GITHUB_API_VERSION = '2022-11-28'
const PER_PAGE = 100
const MAX_PAGES = 20
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const REDACTED = '[redacted]'
const RATE_LIMIT_TEXT = /rate limit/i

/** A 403 that GitHub sent because of a rate limit, not a permission: retry later, do not read it as "unknown". */
export class GithubRateLimitError extends ForgeHttpError {
  readonly rateLimited = true
  constructor(apiPath: string) {
    super(403, apiPath)
    this.message = `GitHub API rate limit hit (HTTP 403) for ${apiPath}`
  }
}

type HeaderReader = { get?(name: string): string | null }

/** Whether a failed response is a rate limit: quota header at 0, a retry-after header, or a body that says so. */
async function isRateLimited(res: Awaited<ReturnType<FetchFn>>): Promise<boolean> {
  const headers = (res as { headers?: HeaderReader }).headers
  if (headers?.get?.('x-ratelimit-remaining')?.trim() === '0') return true
  if (headers?.get?.('retry-after')) return true
  try {
    return RATE_LIMIT_TEXT.test(await res.text())
  } catch {
    return false
  }
}

function redact(text: string, token: string): string {
  return token ? text.split(token).join(REDACTED) : text
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * A read-only client for the GitHub REST API (or a GitHub Enterprise one). It
 * sends `Authorization: Bearer`, refuses redirects (so the token is never
 * forwarded) and refuses plain http except to loopback. HTTP failures throw the
 * review tool's `ForgeHttpError`; transport failures throw an error that names
 * the path and has the token removed from the text.
 */
export function githubClient(apiUrl: string, token: string, fetchFn: FetchFn, timeoutMs = 45_000): ForgeClient {
  if (!token) throw new Error('a GitHub token is required')
  let base: URL
  try {
    base = new URL(apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`)
  } catch {
    throw new Error('the GitHub API URL is not a valid URL')
  }
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && LOOPBACK_HOSTS.has(base.hostname))) {
    throw new Error('the GitHub API URL must use https (plain http is allowed only for loopback)')
  }
  const call = async (apiPath: string, accept: string) => {
    let res: Awaited<ReturnType<FetchFn>>
    try {
      res = await fetchFn(new URL(apiPath, base).toString(), {
        headers: { Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': GITHUB_API_VERSION },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error'
      })
    } catch (err) {
      throw new Error(`GitHub API request failed for ${apiPath}: ${redact(messageOf(err), token)}`)
    }
    if (!res.ok) {
      if (res.status === 403 && (await isRateLimited(res))) throw new GithubRateLimitError(apiPath)
      throw new ForgeHttpError(res.status, apiPath)
    }
    return res
  }
  const read = async <T>(apiPath: string, accept: string, take: (res: Awaited<ReturnType<FetchFn>>) => Promise<T>): Promise<T> => {
    const res = await call(apiPath, accept)
    try {
      return await take(res)
    } catch (err) {
      throw new Error(`GitHub API response unreadable for ${apiPath}: ${redact(messageOf(err), token)}`)
    }
  }
  return {
    json: (p) => read(p, 'application/vnd.github+json', (r) => r.json()),
    text: (p) => read(p, 'text/plain', (r) => r.text())
  }
}

// ---------------------------------------------------------------------------
// Reading helpers
// ---------------------------------------------------------------------------

/** Every page of a list endpoint. `key` names the array inside an envelope such as `check_runs`. */
async function listAll(client: ForgeClient, apiPath: string, key: string | null): Promise<any[]> {
  const sep = apiPath.includes('?') ? '&' : '?'
  const out: any[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await client.json(`${apiPath}${sep}per_page=${PER_PAGE}&page=${page}`)
    const items = key ? body?.[key] : body
    if (!Array.isArray(items)) throw new Error(`unexpected response shape for ${apiPath}`)
    out.push(...items)
    if (items.length < PER_PAGE) return out
    if (key && Number.isInteger(body?.total_count) && out.length >= body.total_count) return out
  }
  throw new Error(`${apiPath} has more than ${MAX_PAGES * PER_PAGE} entries`)
}

/** 403 and 404 mean "cannot tell" for the reads that tolerate it; everything else still throws. */
async function tolerant<T>(read: () => Promise<T>): Promise<{ status: number; value: T | null }> {
  try {
    return { status: 200, value: await read() }
  } catch (err) {
    if (err instanceof ForgeHttpError && !(err instanceof GithubRateLimitError) && (err.status === 403 || err.status === 404)) return { status: err.status, value: null }
    throw err
  }
}

function asObject(value: unknown, what: string): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`unexpected response for the ${what}`)
  return value as Record<string, any>
}

function branchPath(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/')
}

// ---------------------------------------------------------------------------
// CI
// ---------------------------------------------------------------------------

const FAILING_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'stale', 'startup_failure'])

/** A check run's state. Anything not recognised as success is not success. */
function checkRunState(run: any): CiContextState {
  if (run?.status !== 'completed') return 'pending'
  const conclusion = run?.conclusion
  if (conclusion === 'success') return 'success'
  if (conclusion === 'neutral' || conclusion === 'skipped') return conclusion
  if (conclusion === null || conclusion === undefined) return 'pending'
  return 'failure'
}

function statusState(status: any): CiContextState {
  const state = status?.state
  if (state === 'success') return 'success'
  if (state === 'pending') return 'pending'
  return 'failure'
}

/** Keep one check run per name: the highest id, which is the latest run. */
function latestByName(runs: any[]): any[] {
  const byName = new Map<string, any>()
  for (const run of runs) {
    if (typeof run?.name !== 'string') continue
    const seen = byName.get(run.name)
    if (!seen || !(Number.isFinite(seen.id) && Number.isFinite(run.id)) || run.id >= seen.id) byName.set(run.name, run)
  }
  return [...byName.values()]
}

const SEVERITY: Record<CiContextState, number> = { success: 1, neutral: 2, skipped: 2, pending: 3, failure: 4 }

interface RequiredContexts {
  status: number
  contexts: string[] | null
  approvals: number | null
}

function parseProtection(status: number, body: any): RequiredContexts {
  if (status !== 200) return { status, contexts: null, approvals: null }
  const protection = asObject(body, 'branch protection')
  const checks = protection.required_status_checks
  const names = new Set<string>()
  for (const name of Array.isArray(checks?.contexts) ? checks.contexts : []) if (typeof name === 'string') names.add(name)
  for (const check of Array.isArray(checks?.checks) ? checks.checks : []) if (typeof check?.context === 'string') names.add(check.context)
  const count = protection.required_pull_request_reviews?.required_approving_review_count
  return { status, contexts: [...names], approvals: Number.isInteger(count) ? count : 0 }
}

function rollUpCi(contexts: CiContext[], required: RequiredContexts): CiFacts {
  const worst = new Map<string, CiContextState>()
  for (const c of contexts) {
    const seen = worst.get(c.name)
    if (!seen || SEVERITY[c.state] > SEVERITY[seen]) worst.set(c.name, c.state)
  }
  const requiredNames = required.contexts ?? []
  const missing = requiredNames.filter((name) => !worst.has(name))
  const failing: string[] = []
  const pending: string[] = []
  for (const [name, state] of worst) {
    // Neutral and skipped pass only for a context nobody requires (doc §9.2).
    const unsuccessfulRequired = (state === 'neutral' || state === 'skipped') && requiredNames.includes(name)
    if (state === 'failure' || unsuccessfulRequired) failing.push(name)
    else if (state === 'pending') pending.push(name)
  }
  let state: CiRollup
  if (failing.length) state = 'failure'
  else if (pending.length) state = 'pending'
  else if (required.contexts === null) state = 'unknown'
  else if (missing.length) state = 'missing'
  else if (![...worst.values()].some((s) => s === 'success')) state = 'none' // nothing reported, or only skipped/neutral: no real CI
  else state = 'success'
  return { state, required: required.contexts, requiredStatus: required.status, contexts, missing, failing, pending }
}

async function readCi(client: ForgeClient, base: string, sha: string, required: RequiredContexts): Promise<CiFacts> {
  const [runs, statuses] = await Promise.all([
    listAll(client, `${base}/commits/${sha}/check-runs?filter=latest`, 'check_runs'),
    listAll(client, `${base}/commits/${sha}/status`, 'statuses')
  ])
  const contexts: CiContext[] = []
  for (const run of latestByName(runs)) contexts.push({ name: run.name, state: checkRunState(run), source: 'check-run', detail: run.conclusion ?? run.status ?? null })
  for (const s of statuses) {
    if (typeof s?.context === 'string') contexts.push({ name: s.context, state: statusState(s), source: 'status', detail: s.state ?? null })
  }
  return rollUpCi(contexts, required)
}

async function readRequired(client: ForgeClient, protectionPath: string): Promise<{ required: RequiredContexts; problem?: unknown }> {
  try {
    const { status, value } = await tolerant(() => client.json(protectionPath))
    return { required: parseProtection(status, value) }
  } catch (problem: unknown) {
    return { required: { status: 0, contexts: null, approvals: null }, problem }
  }
}

/**
 * The checks of the head and what the base branch requires. A failed request leaves its error in
 * `ci.unread`. The checks are read also when the list of required ones could not be: one that failed decides alone.
 */
async function readChecks(client: ForgeClient, base: string, sha: string, protectionPath: string): Promise<{ ci: CiFacts; approvals: number | null }> {
  const { required, problem } = await readRequired(client, protectionPath)
  try {
    const ci = await readCi(client, base, sha, required)
    return { ci: problem === undefined ? ci : { ...ci, unread: problem }, approvals: required.approvals }
  } catch (unread: unknown) {
    return { ci: { state: 'unknown', required: null, requiredStatus: 0, contexts: [], missing: [], failing: [], pending: [], unread }, approvals: null }
  }
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

const REVIEW_STATES: Record<string, ApprovalState> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', DISMISSED: 'dismissed' }

/**
 * Each reviewer's latest decision. Comments and unsubmitted reviews are not
 * decisions and do not replace one; a dismissal does.
 */
function parseReviews(reviews: any[] | null, head: string, required: number | null): ApprovalFacts {
  if (reviews === null) return { known: false, required, items: [], validOnHead: [], changesRequested: [] }
  const decisions = reviews
    .filter((r) => typeof r?.user?.login === 'string' && REVIEW_STATES[r?.state])
    .sort((a, b) => String(a.submitted_at ?? '').localeCompare(String(b.submitted_at ?? '')) || (Number(a.id) || 0) - (Number(b.id) || 0))
  const latest = new Map<string, any>()
  for (const r of decisions) latest.set(r.user.login, r)
  const items: ApprovalItem[] = [...latest.values()].map((r) => ({
    user: r.user.login,
    state: REVIEW_STATES[r.state],
    commitId: typeof r.commit_id === 'string' ? r.commit_id : null,
    onHead: r.commit_id === head,
    submittedAt: typeof r.submitted_at === 'string' ? r.submitted_at : null
  }))
  return {
    known: true,
    required,
    items,
    validOnHead: items.filter((i) => i.state === 'approved' && i.onHead).map((i) => i.user),
    changesRequested: items.filter((i) => i.state === 'changes_requested').map((i) => i.user)
  }
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

const MERGEABLE_STATES = new Set(['clean', 'unstable', 'has_hooks'])
const UNMERGEABLE_STATES = new Set(['blocked', 'behind', 'dirty', 'draft'])

/** `yes` only for a state GitHub says can merge; null, missing or unrecognised means wait a pass. */
function mergeableFact(mergeable: unknown, state: string | null): MergeableFact {
  if (mergeable === false) return 'no'
  if (mergeable !== true || state === null) return 'unknown'
  if (MERGEABLE_STATES.has(state)) return 'yes'
  if (UNMERGEABLE_STATES.has(state)) return 'no'
  return 'unknown'
}

function hasWipPrefix(title: string, prefixes: readonly string[]): boolean {
  const t = title.trimStart().toLowerCase()
  return prefixes.some((p) => p.length > 0 && t.startsWith(p.toLowerCase()))
}

/**
 * Read the facts of one GitHub pull request, all keyed on the head SHA read
 * from the pull request itself. A 403 or 404 on branch protection or reviews
 * means "unknown" (CI then cannot be `success`); any other failure throws so
 * the pass retries rather than guessing.
 */
export async function collectGithubPrFacts(client: ForgeClient, repo: string, number: number, opts: CollectOptions = {}): Promise<PrFacts> {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`pull request number must be a positive integer, got ${String(number)}`)
  const base = repoPath(repo)
  const pull = asObject(await client.json(`${base}/pulls/${number}`), 'pull request')
  const head = pull.head?.sha
  if (typeof head !== 'string' || !SHA_RE.test(head)) throw new Error(`pull request ${repo}#${number} has no usable head sha`)
  const baseRef = pull.base?.ref
  const baseSha = pull.base?.sha
  if (typeof baseRef !== 'string' || !baseRef || typeof baseSha !== 'string' || !SHA_RE.test(baseSha)) {
    throw new Error(`pull request ${repo}#${number} has no usable base`)
  }

  const readReviews = tolerant(() => listAll(client, `${base}/pulls/${number}/reviews`, null))
  const [{ ci, approvals }, reviews] = await Promise.all([
    readChecks(client, base, head, `${base}/branches/${branchPath(baseRef)}/protection`),
    opts.keepPull ? readReviews.catch(() => ({ value: null })) : readReviews
  ])
  if (ci.unread !== undefined && !opts.keepPull) throw ci.unread

  const title = typeof pull.title === 'string' ? pull.title : ''
  const merged = pull.merged === true || typeof pull.merged_at === 'string'
  const headRepo = typeof pull.head?.repo?.full_name === 'string' ? pull.head.repo.full_name : null
  const mergeableState = typeof pull.mergeable_state === 'string' ? pull.mergeable_state : null
  return {
    forge: 'github',
    repo,
    number,
    head,
    headRef: typeof pull.head?.ref === 'string' ? pull.head.ref : '',
    headRepo,
    fromFork: headRepo === null || headRepo.toLowerCase() !== repo.toLowerCase(),
    base: baseRef,
    baseSha,
    title,
    draft: pull.draft === true || hasWipPrefix(title, opts.wipPrefixes ?? []),
    merged,
    closed: pull.state === 'closed',
    mergeCommit: merged && typeof pull.merge_commit_sha === 'string' ? pull.merge_commit_sha : null,
    mergeable: mergeableFact(pull.mergeable, mergeableState),
    mergeableState,
    ci,
    approvals: parseReviews(reviews.value, head, approvals)
  }
}

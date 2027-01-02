/**
 * Pull request, CI and review facts of the session driver (docs/session-driver.md §2). It only
 * reads: GET requests to the forge, and the review tool's verdict files.
 *
 * Every failure ends as `source: 'error'` with its class and no text, or as `ciSource: 'error'` on the pull request when only its CI state failed, so neither a token nor a forge's
 * answer can leave through an error message. How many requests ended how is counted (`driver-forge-reads.ts`). "None" is said only when the forge was asked and answered.
 *
 * Forgejo and Gitea, checked against the Forgejo OpenAPI document (https://codeberg.org/swagger.v1.json)
 * and `services/convert/pull.go` of both projects:
 * - `GET /repos/{owner}/{repo}/pulls` takes `state`, `sort`, `page`, `limit`, and on current Forgejo
 *   `head`, a branch name. Servers without `head` ignore it, so every entry is matched here as well.
 * - `head.label` is always the branch. `head.ref` becomes `refs/pull/<n>/head` once the branch is
 *   deleted. `head.repo_id` differs from `base.repo_id` for a fork.
 * - An entry the server could not load is `null` in the list.
 * - `mergeable` is false for a conflict, for a draft, and for the moment a conflict check runs, so
 *   one false alone is not a conflict (see `createPrFactCache`).
 * - Whether a pull request can be merged comes with the pull request itself: `unknown` is always an answer.
 * - `GET /repos/{owner}/{repo}/commits/{ref}/status` gives `statuses[]` with `context` and `status`:
 *   pending, success, error, failure, warning or skipped.
 *
 * GitHub: https://docs.github.com/en/rest/pulls/pulls (`head` is `user:ref-name`).
 */
import fs from 'node:fs'
import path from 'node:path'
import { createForgeMeter, meteredReads, type ForgeMeter, type ForgeReader, type LookupReads } from './driver-forge-reads'
import type { FactSource, ForgeFailure } from './driver-forge-types'
import { MAX_FAILING_NAMES } from './driver-limits'
import { cleanText } from './driver-scrub'
import type { CiState, PrFact, ReviewFact } from './driver-types'
import { standingOf, wasAnswered, type StandingRules } from './driver-review-standing'
import { deltaCounts, defaultReviewProcess, type ReviewedRun } from './pr-review-process'
import { GITHUB_API_URL, collectGithubPrFacts, githubClient, type CiFacts, type CiRollup, type PrFacts } from './pr-lifecycle-forge'
import {
  VERDICT_FILE,
  createForgeClient,
  readVerdictFile,
  repoPath,
  type FetchFn,
  type ForgeClient,
  type VerdictFile
} from './pr-review'

export interface ForgeSources {
  fetchFn: FetchFn
  /** GitHub: returns a token or null. The caller decides where it comes from; it is never logged. */
  githubToken?: () => string | null
  /** A Forgejo or Gitea forge: API base URL (as in the `prReviewForgeApiUrl` setting) and a token reader. */
  gitea?: { apiUrl: string; token: () => string | null }
  now: () => number
  /** Counts how the requests ended, for what the owner is told about the forge. */
  meter?: ForgeMeter
}

export interface PrLookup {
  pr: PrFact | 'none' | null
  source: FactSource
  /** `error` because a request failed: how. Absent when the answers did not settle it. */
  failure?: ForgeFailure
}

const GITHUB_HOST = 'github.com'
const REQUEST_TIMEOUT_MS = 20_000
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])
const GITHUB_PER_PAGE = 100
const GITEA_PER_PAGE = 50
const GITEA_OPEN_PAGES = 5
const GITEA_CLOSED_PAGES = 2
const MAX_NAME_CHARS = 100
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const WEB_URL_RE = /^https?:\/\/\S+$/
const DEFAULT_CACHE_TTL_MS = 60_000
/** Two looks this far apart must both say "not mergeable" before a Forgejo or Gitea conflict is believed. */
const CONFLICT_CONFIRM_MS = 60_000

const UNCONFIGURED: PrLookup = { pr: null, source: 'unconfigured' }
const FAILED: PrLookup = { pr: null, source: 'error' }
const NONE: PrLookup = { pr: 'none', source: 'ok' }

type Json = Readonly<Record<string, unknown>>

function rec(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {}
}

function text(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function failingNames(names: readonly string[]): string[] {
  return names.slice(0, MAX_FAILING_NAMES).map((n) => cleanText(n).replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, MAX_NAME_CHARS))
}

function webUrl(v: unknown): string {
  return WEB_URL_RE.test(text(v)) ? text(v) : ''
}

/** The most recently updated of the pull requests. Both forges send ISO times in UTC or with an offset. */
function latest(pulls: readonly Json[]): Json | undefined {
  const time = (p: Json): number => Date.parse(text(p.updated_at)) || 0
  return pulls.reduce<Json | undefined>((best, p) => (!best || time(p) > time(best) ? p : best), undefined)
}

/** The commit the merge left on the base, as a field; none for a pull request that was not merged. */
function mergeCommitOf(pull: Json, merged: boolean): { mergeCommit?: string } {
  const sha = text(pull.merge_commit_sha)
  return merged && SHA_RE.test(sha) ? { mergeCommit: sha } : {}
}

function hasHead(pull: Json, tip: string | undefined): boolean {
  return tip !== undefined && rec(pull.head).sha === tip
}

/** Among closed pull requests of one branch name: the one that carried the tip, else the latest. */
function bestClosed(pulls: readonly Json[], tip: string | undefined): Json | undefined {
  return latest(pulls.filter((p) => hasHead(p, tip))) ?? latest(pulls)
}

/**
 * What closed pull requests say about the branch: the best one, or null for none. `error` when the
 * search was not `complete` and did not find the one with the tip: it may be among the unseen.
 */
function closedAnswer(pulls: readonly Json[], tip: string | undefined, complete: boolean): Json | null | 'error' {
  const best = bestClosed(pulls, tip)
  if (best && (tip === undefined || hasHead(best, tip))) return best
  return complete ? best ?? null : 'error'
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

const CI_OF_ROLLUP: Readonly<Record<CiRollup, CiState>> = {
  success: 'success',
  pending: 'pending',
  failure: 'failure',
  missing: 'pending',
  none: 'none',
  unknown: 'unknown'
}

/**
 * Without a list of required checks (the branch has none, or the token may not read them), every
 * check on the head counts. That asks for more than the required ones would. Failed and pending
 * checks already decide the rollup. Of the rest one must have succeeded: skipped and neutral checks
 * checked nothing.
 */
function githubCi(ci: CiFacts): CiState {
  const undecided = ci.state === 'unknown' || ci.state === 'none'
  if (!undecided || (ci.required ?? []).length > 0) return CI_OF_ROLLUP[ci.state]
  return ci.contexts.some((c) => c.state === 'success') ? 'success' : 'none'
}

/** GitHub states in which a pull request cannot merge for a reason other than a conflict. */
const HELD_STATES: ReadonlySet<string> = new Set(['blocked', 'behind', 'draft'])

function githubMergeable(facts: PrFacts): PrFact['mergeable'] {
  return facts.mergeable === 'no' && HELD_STATES.has(facts.mergeableState ?? '') ? 'unknown' : facts.mergeable
}

async function findOnGithub(client: ForgeReader, repo: string, branch: string, tip?: string): Promise<PrLookup> {
  const [owner] = repo.split('/')
  const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all', sort: 'updated', direction: 'desc', per_page: String(GITHUB_PER_PAGE) })
  const body: unknown = await client.json(`${repoPath(repo)}/pulls?${query}`)
  if (!Array.isArray(body)) throw new Error('the pull request list is not a list')
  // The filter goes by owner, so another repository of the same owner can be in the answer.
  const matches = body.map(rec).filter((p) => {
    const head = rec(p.head)
    return head.ref === branch && text(rec(head.repo).full_name).toLowerCase() === repo.toLowerCase()
  })
  const open = latest(matches.filter((p) => p.state === 'open'))
  const pull = open ?? closedAnswer(matches, tip, body.length < GITHUB_PER_PAGE)
  if (pull === 'error') return FAILED
  if (!pull) return NONE
  const facts = await collectGithubPrFacts(client, repo, Number(pull.number), { keepPull: true })
  const { unread, requiredStatus, contexts } = facts.ci
  const refusal = requiredStatus === 403 || requiredStatus === 404 ? requiredStatus : undefined
  // With every request answered, an answer about CI was of no use.
  if (unread !== undefined && client.allAnswered()) client.misread()
  const checked = unread !== undefined && contexts.length === 0 ? 'unknown' : githubCi(facts.ci)
  // After a failed request nobody knows what is missing, but a check that failed or runs decides all the same.
  // A refused list of required checks is a standing answer: waiting for it would keep the work unknown for ever.
  const isUnread = unread !== undefined && checked !== 'failure' && checked !== 'pending'
  // A required check that never reported shows only in that GitHub blocks the merge. A missing approval looks the same.
  const isBlocked = refusal !== undefined && !facts.closed && facts.mergeableState === 'blocked' && !isUnread && (checked === 'success' || checked === 'none')
  // GitHub works its state out after a push or a new base commit; until then nobody knows whether it blocks.
  const isUndecided = refusal !== undefined && !facts.closed && !isUnread && checked === 'success' && (facts.mergeableState ?? 'unknown') === 'unknown'
  const requiredUnread = isBlocked ? 'blocked' : isUndecided ? 'undecided' : refusal
  const pr: PrFact = {
    number: facts.number,
    url: webUrl(pull.html_url),
    head: facts.head,
    base: facts.base,
    draft: facts.draft,
    merged: facts.merged,
    ...mergeCommitOf(pull, facts.merged),
    closed: facts.closed,
    mergeable: githubMergeable(facts),
    ci: isUnread || isUndecided ? 'unknown' : isBlocked ? 'pending' : checked,
    ...(isUnread ? { ciSource: 'error' as const } : {}),
    ...(requiredUnread ? { requiredUnread } : {}),
    ciFailing: failingNames(facts.ci.failing)
  }
  return { pr, source: 'ok' }
}

// ---------------------------------------------------------------------------
// Forgejo and Gitea
// ---------------------------------------------------------------------------

function isBranchOfRepo(pull: Json, branch: string): boolean {
  const head = rec(pull.head)
  const sameRepo = typeof head.repo_id === 'number' && head.repo_id === rec(pull.base).repo_id
  return sameRepo && (head.label === branch || head.ref === branch)
}

interface GiteaSearch {
  state: 'open' | 'closed'
  maxPages: number
  /** Keep looking for the pull request with this head when others match first. */
  tip?: string
}

interface GiteaMatches {
  pulls: Json[]
  /** False when an entry of the list could not be read. */
  readable: boolean
  /** The page limit ended the search. */
  cutOff: boolean
}

/**
 * The branch's pull requests in one state, latest first. A server may cap a page below the size
 * asked for, so only an empty page, or one shorter than the page before it, is taken as the end.
 */
async function searchGitea(client: ForgeClient, repo: string, branch: string, { state, maxPages, tip }: GiteaSearch): Promise<GiteaMatches> {
  const pulls: Json[] = []
  let readable = true
  let previousLength = 0
  for (let page = 1; page <= maxPages; page++) {
    const query = new URLSearchParams({ state, sort: 'recentupdate', head: branch, limit: String(GITEA_PER_PAGE), page: String(page) })
    const body: unknown = await client.json(`${repoPath(repo)}/pulls?${query}`)
    if (!Array.isArray(body)) throw new Error('the pull request list is not a list')
    pulls.push(...body.map(rec).filter((p) => isBranchOfRepo(p, branch)))
    readable = readable && body.every((p) => p !== null)
    const found = tip === undefined ? pulls.length > 0 : pulls.some((p) => hasHead(p, tip))
    if (found || body.length === 0 || body.length < previousLength) return { pulls, readable, cutOff: false }
    previousLength = body.length
  }
  return { pulls, readable, cutOff: true }
}

interface GiteaCi {
  ci: CiState
  failing: string[]
  source?: FactSource
}

/** A failed request for the CI state takes nothing from the pull request that was read before it. */
const CI_UNREAD: GiteaCi = { ci: 'unknown', failing: [], source: 'error' }

const FAILED_STATUSES: ReadonlySet<string> = new Set(['failure', 'error'])
const PASSED_STATUSES: ReadonlySet<string> = new Set(['success', 'skipped'])

/**
 * CI of one commit. `fetchCiStatus` gives only the combined state, which has no names and puts
 * `warning` before `pending`, so the separate statuses are read here. A warning, a state this code
 * does not know, or a list shorter than the forge's count is not success: it is unknown. So is an
 * answer without a list, unless it counts zero statuses: an empty list is written as null there.
 */
async function giteaCi(client: ForgeReader, repo: string, sha: string): Promise<GiteaCi> {
  const body = rec(await client.json(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/status`))
  const isEmpty = body.statuses === null && body.total_count === 0
  if (!Array.isArray(body.statuses) && !isEmpty) {
    client.misread()
    return CI_UNREAD
  }
  const statuses = (Array.isArray(body.statuses) ? body.statuses : []).map(rec)
  const states = statuses.map((s) => text(s.status))
  const failing = statuses.filter((s) => FAILED_STATUSES.has(text(s.status))).map((s) => text(s.context))
  const incomplete = typeof body.total_count === 'number' && body.total_count > statuses.length
  if (failing.length > 0) return { ci: 'failure', failing }
  if (states.includes('pending')) return { ci: 'pending', failing }
  if (incomplete || states.some((s) => !PASSED_STATUSES.has(s))) return { ci: 'unknown', failing }
  return { ci: states.includes('success') ? 'success' : 'none', failing }
}

/** The open pull request, else the best closed one; null when there is none, `error` when that cannot be said. */
async function pickOnGitea(client: ForgeClient, repo: string, branch: string, tip: string | undefined): Promise<Json | null | 'error'> {
  const open = await searchGitea(client, repo, branch, { state: 'open', maxPages: GITEA_OPEN_PAGES })
  const openPull = latest(open.pulls)
  if (openPull) return openPull
  if (!open.readable || open.cutOff) return 'error'
  // A server that ignores `head` lists every closed one, and only two pages are read: then nothing is known.
  const closed = await searchGitea(client, repo, branch, { state: 'closed', maxPages: GITEA_CLOSED_PAGES, tip })
  return closedAnswer(closed.pulls, tip, closed.readable && !closed.cutOff)
}

async function findOnGitea(client: ForgeReader, repo: string, branch: string, tip?: string): Promise<PrLookup> {
  const pull = await pickOnGitea(client, repo, branch, tip)
  if (pull === 'error') return FAILED
  if (!pull) return NONE
  const head = text(rec(pull.head).sha)
  const base = text(rec(pull.base).ref)
  if (!SHA_RE.test(head) || !base || !Number.isSafeInteger(pull.number)) throw new Error('the pull request has no usable head, base or number')
  const { ci, failing, source: ciSource } = await giteaCi(client, repo, head).catch(() => CI_UNREAD)
  // A draft is always reported as not mergeable, which says nothing about a conflict.
  const maybeConflict = pull.mergeable === false && pull.draft !== true && pull.state !== 'closed'
  const pr: PrFact = {
    number: Number(pull.number),
    url: webUrl(pull.html_url),
    head,
    base,
    draft: pull.draft === true,
    merged: pull.merged === true,
    ...mergeCommitOf(pull, pull.merged === true),
    closed: pull.state === 'closed',
    mergeable: pull.mergeable === true ? 'yes' : 'unknown',
    ...(maybeConflict ? { conflictSuspected: true } : {}),
    ci,
    ...(ciSource ? { ciSource } : {}),
    ciFailing: failingNames(failing)
  }
  return { pr, source: 'ok' }
}

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

/** The API base with a final slash; null when it is not a URL, or is plain http to another machine. */
function giteaBase(apiUrl: string): URL | null {
  try {
    const url = new URL(apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`)
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) ? url : null
  } catch {
    // Not a URL: the forge is not set up.
    return null
  }
}

type Search = (client: ForgeReader, repo: string, branch: string, tip?: string) => Promise<PrLookup>

/** The forge at a host: how to ask it, with a client on the `fetch` it is given. */
interface Forge {
  token: string
  clientOn: (fetchFn: FetchFn) => ForgeClient
  search: Search
}

/** The forge at `remoteHost`, or null when that host has no forge or no token. */
function forgeAt(sources: ForgeSources, remoteHost: string): Forge | null {
  const host = remoteHost.toLowerCase()
  if (host === GITHUB_HOST) {
    const token = sources.githubToken?.()
    return token ? { token, clientOn: (fetchFn) => githubClient(GITHUB_API_URL, token, fetchFn, REQUEST_TIMEOUT_MS), search: findOnGithub } : null
  }
  const base = sources.gitea ? giteaBase(sources.gitea.apiUrl) : null
  if (!base || base.hostname !== host) return null
  const token = sources.gitea?.token()
  return token ? { token, clientOn: (fetchFn) => createForgeClient(base.toString(), token, fetchFn, REQUEST_TIMEOUT_MS), search: findOnGitea } : null
}

const plainRepo = (repo: string): string => repo.toLowerCase().replace(/\.git$/, '')

/** The host name of a pin. Its port counts for nothing: the ssh and the web address of one repository have different ones. */
export const pinnedHost = (host: string): string => host.toLowerCase().replace(/:\d+$/, '')

/**
 * Whether a worktree's `origin` is the repository the project's rules name, whatever the ports. True when they name
 * none. Ask before any lookup: a worker can point `origin` at a fork whose checks it controls.
 */
export function remoteMatchesPin(pin: { repo?: string; host?: string } | null | undefined, remoteHost: string, remoteRepo: string): boolean {
  if (!pin?.repo) return true
  return plainRepo(pin.repo) === plainRepo(remoteRepo) && (!pin.host || pinnedHost(pin.host) === remoteHost.toLowerCase())
}

type LookupArgs = [remoteHost: string, repo: string, branch: string, tip?: string]

const failedWith = (failure: ForgeFailure | undefined): PrLookup => (failure ? { ...FAILED, failure } : FAILED)

async function runSearch({ client, end }: LookupReads, search: Search, args: [repo: string, branch: string, tip?: string]): Promise<PrLookup> {
  try {
    const found = await search(client, ...args)
    const failure = end()
    return found.source === 'error' ? failedWith(failure) : found
  } catch {
    // The text stays here: it could quote the forge or a token. With every request answered, an answer was of no use.
    if (client.allAnswered()) client.misread()
    return failedWith(end())
  }
}

async function lookOnce(sources: ForgeSources, ...[remoteHost, ...args]: LookupArgs): Promise<PrLookup> {
  const meter = sources.meter ?? createForgeMeter()
  let forge: Forge | null
  try {
    forge = forgeAt(sources, remoteHost)
  } catch {
    // Asking again does not help, so this is not a failed read. The error names the token file; the owner knows which one it is.
    meter.note(remoteHost, { outcome: 'notSetUp', reason: 'the token file cannot be read' })
    return UNCONFIGURED
  }
  if (!forge) {
    meter.note(remoteHost, { outcome: 'notSetUp' })
    return UNCONFIGURED
  }
  return runSearch(meteredReads(meter, remoteHost, forge.token, sources.fetchFn, forge.clientOn), forge.search, args)
}

/**
 * The pull request for `branch` of `repo`, by branch name, so also after the remote branch is gone:
 * the open one; else the closed or merged one whose head is `tip`; else the most recently updated.
 * A pull request from a fork's branch of the same name is not a match. One look cannot confirm a
 * Forgejo or Gitea conflict: it gives `conflictSuspected`, and only the cached lookup can say `no`.
 */
export async function findPrFact(sources: ForgeSources, remoteHost: string, repo: string, branch: string, tip?: string): Promise<PrLookup> {
  return lookOnce(sources, remoteHost, repo, branch, tip)
}

/** Answers, and suspected conflicts, kept at most. The oldest make room. */
export const MAX_KEPT_ANSWERS = 500
/** A pull request nobody looked at for this long is gone, or its worktree is. */
const CONFLICT_KEEP_MS = 24 * 60 * 60_000

/** Drops the entries that were set first until `limit` are left. */
function dropOldest(map: Map<string, unknown>, limit: number): void {
  for (const key of [...map.keys()].slice(0, Math.max(0, map.size - limit))) map.delete(key)
}

export interface ConflictMemory {
  /** Whether a "not mergeable" answer has stood long enough, at one head, to be a conflict. */
  (pullKey: string, head: string, maybeConflict: boolean, now: number): boolean
  size: () => number
}

export function createConflictMemory(limit: number = MAX_KEPT_ANSWERS): ConflictMemory {
  const suspected = new Map<string, { head: string; since: number; lookedAt: number }>()
  const look = (pullKey: string, head: string, maybeConflict: boolean, now: number): boolean => {
    for (const [key, entry] of suspected) if (now - entry.lookedAt > CONFLICT_KEEP_MS) suspected.delete(key)
    const seen = suspected.get(pullKey)
    // Set anew each time, so the entry looked at longest ago comes first.
    suspected.delete(pullKey)
    if (!maybeConflict) return false
    const since = seen?.head === head ? seen.since : now
    suspected.set(pullKey, { head, since, lookedAt: now })
    dropOldest(suspected, limit)
    return now - since >= CONFLICT_CONFIRM_MS
  }
  return Object.assign(look, { size: () => suspected.size })
}

export interface PrLookupOptions {
  /** Ask the forge now, whatever is kept or being read, and keep the new answer instead. For the look right before an action. */
  fresh?: boolean
}

export type CachedPrLookup = (remoteHost: string, repo: string, branch: string, tip?: string, options?: PrLookupOptions) => Promise<PrLookup>

const lacksCi = ({ pr }: PrLookup): boolean => pr !== null && pr !== 'none' && (pr.ciSource === 'error' || pr.requiredUnread === 'undecided')

/**
 * `findPrFact` with a memory, kept in the returned function. Answers are kept for `ttlMs`, errors
 * and pull requests whose CI state was not read never, and reads in progress are shared, except with a `fresh` one. It also confirms Forgejo and
 * Gitea conflicts: `mergeable` is `no` once two looks at the same head, a minute or more apart,
 * found it not mergeable.
 */
export function createPrFactCache(sources: ForgeSources, ttlMs: number = DEFAULT_CACHE_TTL_MS): CachedPrLookup {
  const kept = new Map<string, { at: number; value: PrLookup }>()
  /** The newest read of each key. An older one that ends later is not kept. */
  const running = new Map<string, Promise<PrLookup>>()
  const isConflict = createConflictMemory()

  const confirmed = (lookup: PrLookup, [host, repo]: LookupArgs): PrLookup => {
    if (!lookup.pr || lookup.pr === 'none') return lookup
    const { conflictSuspected = false, ...pr } = lookup.pr
    const conflict = isConflict(JSON.stringify([host, repo, pr.number]), pr.head, conflictSuspected, sources.now())
    return conflict ? { ...lookup, pr: { ...pr, mergeable: 'no' } } : lookup
  }
  const start = (key: string, args: LookupArgs): Promise<PrLookup> => {
    const answer = lookOnce(sources, ...args).then((lookup) => {
      const value = confirmed(lookup, args)
      if (running.get(key) !== answer) return value
      running.delete(key)
      if (value.source === 'ok' && !lacksCi(value)) kept.set(key, { at: sources.now(), value })
      dropOldest(kept, MAX_KEPT_ANSWERS)
      return value
    })
    running.set(key, answer)
    return answer
  }
  return async (remoteHost, repo, branch, tip, { fresh = false } = {}) => {
    const now = sources.now()
    for (const [key, entry] of kept) if (now - entry.at >= ttlMs) kept.delete(key)
    const args: LookupArgs = [remoteHost, repo, branch, tip]
    const key = JSON.stringify(args)
    if (fresh) kept.delete(key)
    else {
      const known = kept.get(key)?.value ?? running.get(key)
      if (known) return known
    }
    return start(key, args)
  }
}

// ---------------------------------------------------------------------------
// Review verdicts
// ---------------------------------------------------------------------------

export interface ReviewLookup {
  review: ReviewFact | 'none' | null
  source: FactSource
}

interface FoundVerdict {
  runDir: string
  verdict: VerdictFile
}

/** A verdict may be dated this far ahead, for a clock that is a little off. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000

const finishedMs = (run: FoundVerdict): number => Date.parse(run.verdict.finishedAt)

/** The run that speaks for a head: the last one, leaving out each clean run that findings outweigh. */
function decidingRun(runs: readonly FoundVerdict[]): FoundVerdict | undefined {
  const findingsAt = Math.max(...runs.filter((r) => r.verdict.verdict === 'findings').map(finishedMs))
  const counts = (r: FoundVerdict): boolean =>
    r.verdict.verdict !== 'clean' || findingsAt === -Infinity || (r.verdict.kind === 'whole' && finishedMs(r) > findingsAt)
  return runs.filter(counts).reduce<FoundVerdict | undefined>((a, b) => (!a || finishedMs(b) > finishedMs(a) ? b : a), undefined)
}

/**
 * Whole-PR rounds a pull request needs before a delta review may stand for a whole one, when the caller
 * names no other number. The caller passes the round cap of the owner's review process, which is also
 * where the review tool stops reviewing whole pull requests, so that the two never disagree.
 */
export const DEFAULT_MIN_WHOLE_ROUNDS = 3

/** Only whole and delta runs get here: `reviewFactFor` takes no other kind, and `VerdictFile` has no other. */
const asReviewedRun = ({ verdict }: FoundVerdict): ReviewedRun => ({ head: verdict.head, fromHead: verdict.kind === 'delta' ? verdict.fromHead : null, finishedAt: Date.parse(verdict.finishedAt) })

/** What a verdict rests on (`ReviewFact.basis`). A run that ended in an error reviewed nothing and counts for no other. */
function basisOf(run: FoundVerdict, all: readonly FoundVerdict[], minWhole: number): NonNullable<ReviewFact['basis']> {
  if (run.verdict.kind === 'whole') return 'whole'
  const reviewed = all.filter((r) => r.verdict.verdict !== 'error').map(asReviewedRun)
  return deltaCounts(asReviewedRun(run), reviewed, minWhole) ? 'delta-chain' : 'delta-unanchored'
}

const BASIS_ORDER: ReadonlyArray<ReviewFact['basis']> = ['whole', 'delta-chain']

/** Among the clean runs of a head without findings after them, the one that rests on most; else `last`. */
function strongestRun(last: FoundVerdict, onHead: readonly FoundVerdict[], all: readonly FoundVerdict[], minWhole: number): FoundVerdict {
  if (last.verdict.verdict !== 'clean' || last.verdict.kind === 'whole') return last
  // A clean delta run decides only when the head has no findings at all, so any clean run on it may.
  const clean = onHead.filter((r) => r.verdict.verdict === 'clean')
  return BASIS_ORDER.map((basis) => clean.find((r) => basisOf(r, all, minWhole) === basis)).find((r) => r !== undefined) ?? last
}

/** Characters of the head SHA in a run folder's name (`runReview` in pr-review-run.ts). */
const RUN_HEAD_CHARS = 12

/** Folder names in `runsDir`. A folder that does not exist yet means the tool has never run. */
function runFolders(runsDir: string): string[] | null {
  try {
    return fs.readdirSync(runsDir)
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? [] : null
  }
}

/** The stage of a verdict counts only whole rounds that every reviewer answered: a round that timed out is no step towards the cap. */
function answeredWholeRounds(verdict: VerdictFile, all: readonly VerdictFile[]): number {
  const end = Date.parse(verdict.finishedAt)
  const answered = all.filter((v) => v.kind === 'whole' && wasAnswered(v) && Date.parse(v.finishedAt) <= end)
  return new Set([...answered.map((v) => v.head), ...(verdict.kind === 'whole' && wasAnswered(verdict) ? [verdict.head] : [])]).size
}

/**
 * The whole-PR round a verdict belongs to: the distinct heads with a whole-PR run that reached the
 * reviewers and finished no later than it. A whole-PR run counts itself, even when it stopped
 * early. A delta run with no whole-PR run before it is in round 0.
 */
function wholeRound(verdict: VerdictFile, all: readonly VerdictFile[]): number {
  const end = Date.parse(verdict.finishedAt)
  const earlier = all.filter((v) => v.kind === 'whole' && v.providers.length > 0 && Date.parse(v.finishedAt) <= end)
  return new Set([...earlier.map((v) => v.head), ...(verdict.kind === 'whole' ? [verdict.head] : [])]).size
}

/**
 * The place of a delta run among the delta reviews that came after the last whole round: the distinct heads
 * with a delta run that every reviewer answered and finished after the `wholeCap`-th whole-PR head
 * and no later than it. Delta reviews before that round are not the cap's.
 */
function deltaNumber(run: FoundVerdict, all: readonly FoundVerdict[], wholeCap: number): number {
  const answered = (r: FoundVerdict): boolean => wasAnswered(r.verdict)
  const wholeEnds = new Map<string, number>()
  for (const r of all.filter((x) => x.verdict.kind === 'whole' && answered(x))) wholeEnds.set(r.verdict.head, Math.min(finishedMs(r), wholeEnds.get(r.verdict.head) ?? Infinity))
  const last = [...wholeEnds.values()].sort((a, b) => a - b)[wholeCap - 1] ?? -Infinity
  const end = finishedMs(run)
  const counted = all.filter((r) => r.verdict.kind === 'delta' && answered(r) && finishedMs(r) > last && finishedMs(r) <= end)
  return new Set([...counted.map((r) => r.verdict.head), run.verdict.head]).size
}

/**
 * The review tool's verdict for a pull request's exact head. `runsDir` is `<state dir>/pr-review`,
 * where a run writes `<owner>__<repo>-<number>-<first 12 of head>[-delta-<from>]/verdict.json`.
 * The head recorded in the file counts, not the folder's name. Of several runs on one head the one
 * that finished last counts, but findings are replaced only by a later clean run over the whole pull
 * request. A run without a verdict file has not finished; one dated in the future is an error.
 * The round is counted here, as the tool's own number includes delta runs. A run on a head replaces
 * the earlier run of the same kind and start in its folder, so a chain is judged by what is left.
 */
export function reviewFactFor(runsDir: string | null, repo: string, number: number, head: string, now: number = Date.now(), minWhole: number = DEFAULT_MIN_WHOLE_ROUNDS, rules: StandingRules = defaultReviewProcess()): ReviewLookup {
  if (runsDir === null) return { review: null, source: 'unconfigured' }
  const folders = runFolders(runsDir)
  if (!folders) return { review: null, source: 'error' }
  const prefix = `${repo.replace('/', '__')}-${number}-`.toLowerCase()
  const all: FoundVerdict[] = []
  for (const folder of folders.filter((f) => f.toLowerCase().startsWith(prefix))) {
    const runDir = path.join(runsDir, folder)
    const file = path.join(runDir, VERDICT_FILE)
    if (!fs.existsSync(file)) continue
    const read = readVerdictFile(file)
    if (!read.ok) {
      if (folder.slice(prefix.length).startsWith(head.slice(0, RUN_HEAD_CHARS))) return { review: null, source: 'error' }
      continue
    }
    const v = read.verdict
    if ((v.kind === 'whole' || v.kind === 'delta') && v.repo.toLowerCase() === repo.toLowerCase() && v.number === number) all.push({ runDir, verdict: v })
  }
  const onHead = all.filter((f) => f.verdict.head === head)
  if (onHead.some((f) => finishedMs(f) > now + MAX_CLOCK_SKEW_MS)) return { review: null, source: 'error' }
  const last = decidingRun(onHead)
  if (!last) return { review: 'none', source: 'ok' }
  const run = strongestRun(last, onHead, all, minWhole)
  const wholeRounds = wholeRound(run.verdict, all.map((f) => f.verdict))
  const standing = run.verdict.verdict === 'findings' ? standingOf(run.runDir, run.verdict, answeredWholeRounds(run.verdict, all.map((f) => f.verdict)), deltaNumber(run, all, rules.wholeRoundCap), rules) : undefined
  const review: ReviewFact = {
    head,
    verdict: run.verdict.verdict,
    round: wholeRounds,
    scope: run.verdict.kind,
    ...(run.verdict.kind === 'delta' ? { fromHead: run.verdict.fromHead } : {}),
    basis: basisOf(run, all, minWhole),
    runDir: run.runDir,
    ...(standing ? { standing } : {})
  }
  return { review, source: 'ok' }
}

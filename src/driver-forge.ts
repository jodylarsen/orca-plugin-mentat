/**
 * Pull request, CI and review facts of the session driver (docs/session-driver.md §2). It only
 * reads: GET requests to the forge, and the review tool's verdict files.
 *
 * Every failure ends as `source: 'error'` with no text, so neither a token nor a forge's answer can
 * leave through an error message. "None" is said only when the forge was asked and answered.
 *
 * Forgejo and Gitea, checked against the Forgejo OpenAPI document (https://codeberg.org/swagger.v1.json)
 * and `services/convert/pull.go` of both projects:
 * - `GET /repos/{owner}/{repo}/pulls` takes `state`, `sort`, `page`, `limit`, and on current Forgejo
 *   `head`, a branch name. Servers without `head` ignore it, so every entry is matched here as well.
 * - `head.label` is always the branch. `head.ref` becomes `refs/pull/<n>/head` once the branch is
 *   deleted. `head.repo_id` differs from `base.repo_id` for a fork.
 * - An entry the server could not load is `null` in the list.
 * - `mergeable` is false for a conflict, for a draft, and for the moment a conflict check runs.
 * - `GET /repos/{owner}/{repo}/commits/{ref}/status` gives `statuses[]` with `context` and `status`:
 *   pending, success, error, failure, warning or skipped.
 *
 * GitHub: https://docs.github.com/en/rest/pulls/pulls (`head` is `user:ref-name`).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { CiState, FactSource, PrFact, ReviewFact } from './driver-types'
import { GITHUB_API_URL, collectGithubPrFacts, githubClient, type CiRollup, type PrFacts } from './pr-lifecycle-forge'
import {
  VERDICT_FILE,
  createForgeClient,
  readVerdictFile,
  repoPath,
  reviewRound,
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
}

export interface PrLookup {
  pr: PrFact | 'none' | null
  source: FactSource
}

const GITHUB_HOST = 'github.com'
const REQUEST_TIMEOUT_MS = 20_000
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])
const GITHUB_PER_PAGE = 100
const GITEA_PER_PAGE = 50
const GITEA_OPEN_PAGES = 5
const GITEA_CLOSED_PAGES = 2
const MAX_FAILING_NAMES = 10
const MAX_NAME_CHARS = 100
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const WEB_URL_RE = /^https?:\/\/\S+$/
const DEFAULT_CACHE_TTL_MS = 60_000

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
  return names.slice(0, MAX_FAILING_NAMES).map((n) => n.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, MAX_NAME_CHARS))
}

function webUrl(v: unknown): string {
  return WEB_URL_RE.test(text(v)) ? text(v) : ''
}

/** The most recently updated of the pull requests. Both forges send ISO times in UTC or with an offset. */
function latest(pulls: readonly Json[]): Json | undefined {
  const time = (p: Json): number => Date.parse(text(p.updated_at)) || 0
  return pulls.reduce<Json | undefined>((best, p) => (!best || time(p) > time(best) ? p : best), undefined)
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

/** GitHub states in which a pull request cannot merge for a reason other than a conflict. */
const HELD_STATES: ReadonlySet<string> = new Set(['blocked', 'behind', 'draft'])

function githubMergeable(facts: PrFacts): PrFact['mergeable'] {
  return facts.mergeable === 'no' && HELD_STATES.has(facts.mergeableState ?? '') ? 'unknown' : facts.mergeable
}

async function findOnGithub(client: ForgeClient, repo: string, branch: string): Promise<PrLookup> {
  const [owner] = repo.split('/')
  const query = new URLSearchParams({ head: `${owner}:${branch}`, state: 'all', sort: 'updated', direction: 'desc', per_page: String(GITHUB_PER_PAGE) })
  const body: unknown = await client.json(`${repoPath(repo)}/pulls?${query}`)
  if (!Array.isArray(body)) return FAILED
  // The filter goes by owner, so another repository of the same owner can be in the answer.
  const matches = body.map(rec).filter((p) => {
    const head = rec(p.head)
    return head.ref === branch && text(rec(head.repo).full_name).toLowerCase() === repo.toLowerCase()
  })
  const pull = latest(matches.filter((p) => p.state === 'open')) ?? latest(matches)
  if (!pull) return NONE
  const facts = await collectGithubPrFacts(client, repo, Number(pull.number))
  const pr: PrFact = {
    number: facts.number,
    url: webUrl(pull.html_url),
    head: facts.head,
    base: facts.base,
    draft: facts.draft,
    merged: facts.merged,
    closed: facts.closed,
    mergeable: githubMergeable(facts),
    ci: CI_OF_ROLLUP[facts.ci.state],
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

/**
 * The branch's latest pull request in one state. `complete` is false when an entry could not be
 * read or the page limit ended the search. A server may cap a page below the size asked for, so
 * only an empty page, or one shorter than the page before it, is taken as the end.
 */
async function searchGitea(client: ForgeClient, repo: string, branch: string, state: 'open' | 'closed', maxPages: number): Promise<{ pull?: Json; complete: boolean }> {
  let readable = true
  let previousLength = 0
  for (let page = 1; page <= maxPages; page++) {
    const query = new URLSearchParams({ state, sort: 'recentupdate', head: branch, limit: String(GITEA_PER_PAGE), page: String(page) })
    const body: unknown = await client.json(`${repoPath(repo)}/pulls?${query}`)
    if (!Array.isArray(body)) throw new Error('the pull request list is not a list')
    const pull = latest(body.map(rec).filter((p) => isBranchOfRepo(p, branch)))
    if (pull) return { pull, complete: true }
    readable = readable && body.every((p) => p !== null)
    if (body.length === 0 || body.length < previousLength) return { complete: readable }
    previousLength = body.length
  }
  return { complete: false }
}

const FAILED_STATUSES: ReadonlySet<string> = new Set(['failure', 'error'])
const PASSED_STATUSES: ReadonlySet<string> = new Set(['success', 'skipped'])

/**
 * CI of one commit. `fetchCiStatus` gives only the combined state, which has no names and puts
 * `warning` before `pending`, so the separate statuses are read here. A warning, a state this code
 * does not know, or a list shorter than the forge's count is not success: it is unknown.
 */
async function giteaCi(client: ForgeClient, repo: string, sha: string): Promise<{ ci: CiState; failing: string[] }> {
  const body = rec(await client.json(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/status`))
  const statuses = (Array.isArray(body.statuses) ? body.statuses : []).map(rec)
  const states = statuses.map((s) => text(s.status))
  const failing = statuses.filter((s) => FAILED_STATUSES.has(text(s.status))).map((s) => text(s.context))
  const incomplete = typeof body.total_count === 'number' && body.total_count > statuses.length
  if (failing.length > 0) return { ci: 'failure', failing }
  if (states.includes('pending')) return { ci: 'pending', failing }
  if (incomplete || states.some((s) => !PASSED_STATUSES.has(s))) return { ci: 'unknown', failing }
  return { ci: states.includes('success') ? 'success' : 'none', failing }
}

/** A draft is always reported as not mergeable, so for a draft that says nothing about a conflict. */
function giteaMergeable(pull: Json): PrFact['mergeable'] {
  if (pull.mergeable === true) return 'yes'
  return pull.mergeable === false && pull.draft !== true ? 'no' : 'unknown'
}

async function findOnGitea(client: ForgeClient, repo: string, branch: string): Promise<PrLookup> {
  const open = await searchGitea(client, repo, branch, 'open', GITEA_OPEN_PAGES)
  if (!open.pull && !open.complete) return FAILED
  // Closed ones go back only so far: an older pull request of a reused branch name does not matter.
  const pull = open.pull ?? (await searchGitea(client, repo, branch, 'closed', GITEA_CLOSED_PAGES)).pull
  if (!pull) return NONE
  const head = text(rec(pull.head).sha)
  const base = text(rec(pull.base).ref)
  if (!SHA_RE.test(head) || !base || !Number.isSafeInteger(pull.number)) return FAILED
  const { ci, failing } = await giteaCi(client, repo, head)
  const pr: PrFact = {
    number: Number(pull.number),
    url: webUrl(pull.html_url),
    head,
    base,
    draft: pull.draft === true,
    merged: pull.merged === true,
    closed: pull.state === 'closed',
    mergeable: giteaMergeable(pull),
    ci,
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

/** The search for the forge at `remoteHost`, or null when that host has no forge or no token. */
function searchFor(sources: ForgeSources, remoteHost: string): ((repo: string, branch: string) => Promise<PrLookup>) | null {
  const host = remoteHost.toLowerCase()
  if (host === GITHUB_HOST) {
    const token = sources.githubToken?.()
    return token ? (repo, branch) => findOnGithub(githubClient(GITHUB_API_URL, token, sources.fetchFn, REQUEST_TIMEOUT_MS), repo, branch) : null
  }
  const base = sources.gitea ? giteaBase(sources.gitea.apiUrl) : null
  if (!base || base.hostname !== host) return null
  const token = sources.gitea?.token()
  return token ? (repo, branch) => findOnGitea(createForgeClient(base.toString(), token, sources.fetchFn, REQUEST_TIMEOUT_MS), repo, branch) : null
}

/**
 * The pull request for `branch` of `repo`: the open one, else the most recently updated. A pull
 * request from a fork's branch of the same name is not a match.
 */
export async function findPrFact(sources: ForgeSources, remoteHost: string, repo: string, branch: string): Promise<PrLookup> {
  try {
    const search = searchFor(sources, remoteHost)
    return search ? await search(repo, branch) : UNCONFIGURED
  } catch {
    // `error` is the report. The text stays here: it could quote the forge or a token.
    return FAILED
  }
}

/** `findPrFact` with a short memory. Reads in progress are shared; only answers are kept, never an error. */
export function createPrFactCache(sources: ForgeSources, ttlMs: number = DEFAULT_CACHE_TTL_MS): (remoteHost: string, repo: string, branch: string) => Promise<PrLookup> {
  const kept = new Map<string, { at: number; value: PrLookup }>()
  const running = new Map<string, Promise<PrLookup>>()
  const read = async (key: string, args: [string, string, string]): Promise<PrLookup> => {
    try {
      const value = await findPrFact(sources, ...args)
      if (value.source === 'ok') kept.set(key, { at: sources.now(), value })
      return value
    } finally {
      running.delete(key)
    }
  }
  return (...args) => {
    const now = sources.now()
    for (const [key, entry] of kept) if (now - entry.at >= ttlMs) kept.delete(key)
    const key = JSON.stringify(args)
    const hit = kept.get(key)
    if (hit) return Promise.resolve(hit.value)
    const promise = running.get(key) ?? read(key, args)
    if (!running.has(key) && !kept.has(key)) running.set(key, promise)
    return promise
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

/**
 * The review tool's verdict for a pull request's exact head. `runsDir` is `<state dir>/pr-review`,
 * where a run writes `<owner>__<repo>-<number>-<first 12 of head>[-delta-<from>]/verdict.json`.
 * The head recorded in the file counts, not the folder's name. Of several runs on one head, whole
 * or delta, the one that finished last counts. A run without a verdict file has not finished.
 */
export function reviewFactFor(runsDir: string | null, repo: string, number: number, head: string): ReviewLookup {
  if (runsDir === null) return { review: null, source: 'unconfigured' }
  const folders = runFolders(runsDir)
  if (!folders) return { review: null, source: 'error' }
  const prefix = `${repo.replace('/', '__')}-${number}-`.toLowerCase()
  const found: FoundVerdict[] = []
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
    if (v.kind !== 'branch' && v.repo.toLowerCase() === repo.toLowerCase() && v.number === number && v.head === head) found.push({ runDir, verdict: v })
  }
  const last = found.reduce<FoundVerdict | undefined>((a, b) => (!a || Date.parse(b.verdict.finishedAt) > Date.parse(a.verdict.finishedAt) ? b : a), undefined)
  if (!last) return { review: 'none', source: 'ok' }
  const { verdict, round, repo: ranAs } = last.verdict
  return { review: { head, verdict, round: round ?? reviewRound(runsDir, ranAs, number, head), runDir: last.runDir }, source: 'ok' }
}

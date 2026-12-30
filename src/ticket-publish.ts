/**
 * Publishes a checked breakdown as GitHub issues, blockers first (docs/tickets-and-prs.md). What was made is
 * kept in `.scratch/<slug>/published.json`, written before and after every issue, so that a second call goes
 * on where the first ended and makes no issue twice. An issue that may have been made is `unknown`: it is
 * looked for by its marker and never made again. Node runs this without Orca's loader.
 */
import { randomBytes } from 'node:crypto'
import { sha256Hex } from './pr-review.ts'
import { ghApi, ghFailure, ghJson, ghProblem, httpStatus, reachedNobody, withTextFile, type GhOutcome } from './github-cli.ts'
import { publicText, refuseSecrets } from './public-text.ts'
import { TaskRefused } from './task-store.ts'
import { RECORD_FILE, readRecord, recordProblem, writeRecord } from './ticket-folder.ts'
import type { Breakdown, Ticket } from './ticket-graph.ts'
import { issueBody, ticketMarker } from './ticket-text.ts'

/** GitHub's own limit for the body of an issue. */
const MAX_BODY_CHARS = 65_000
/** All a call may take, whatever it is waiting for: an agent tool gives up on a call after about a minute. */
export const PUBLISH_BUDGET_MS = 45_000
/** An issue is not started with less time than this: one cut off in the middle may or may not exist. */
const MIN_CREATE_MS = 15_000
const MIN_CALL_MS = 1_000
const LOOKUP_LIMIT = 100
const RECORD_SCHEMA = 1

/**
 * `native`: GitHub's own blocked-by edges are set. `section`: this repository has none, the body's section stands
 * alone. `pending`: not settled yet. `failed`: GitHub refused one or more for good, and `problems` says why.
 */
type Edges = 'native' | 'section' | 'pending' | 'failed'
const EDGES: readonly unknown[] = ['native', 'section', 'pending', 'failed'] satisfies Edges[]

/** Why the edge from one blocker is not set. */
interface EdgeProblem {
  blockedBy: string
  reason: string
}
type EdgeState = { edges: Edges; problems?: EdgeProblem[] }

type RecordTicket = { key: string; hash: string; blockedBy: readonly string[] } & ({ state: 'unknown' } | ({ state: 'created'; number: number; url: string } & EdgeState))
type CreatedTicket = Extract<RecordTicket, { state: 'created' }>

interface PublishRecord {
  schema: typeof RECORD_SCHEMA
  repo: string
  /** Part of every marker of this breakdown. */
  run: string
  tickets: RecordTicket[]
}

export interface GithubPublishIo {
  /** Runs `gh` for at most `timeoutMs`. */
  gh: (args: readonly string[], timeoutMs: number) => Promise<GhOutcome>
  /** Whether this call still holds the lock of the breakdown. */
  isMine: () => boolean
  now: () => number
  knownSecrets: () => readonly string[]
  newRun?: () => string
}

export interface PublishedIssue {
  key: string
  number: number
  url: string
  blocked_by: number[]
  native_edges: boolean
}

/** A native blocked-by edge that is not set: the ticket, the ticket that blocks it, and why. */
export interface MissingEdge {
  key: string
  blocked_by: string
  reason: string
}

export interface GithubPublishResult {
  /** `published_with_problems`: every issue is there, and GitHub refused edges for good. Calling again changes nothing. */
  status: 'published' | 'published_with_problems' | 'incomplete'
  repo: string
  issues: PublishedIssue[]
  /** What to do, unless all is published. */
  next?: string
  pending_edges?: MissingEdge[]
  failed_edges?: MissingEdge[]
}

/** The time of this call is used up. What it did is on record, and the next call goes on from there. */
class OutOfTime extends Error {}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isIssueNumber = (x: unknown): x is number => Number.isInteger(x) && (x as number) > 0

const isKeyList = (x: unknown): boolean => Array.isArray(x) && x.every((key) => typeof key === 'string')
const isEdgeProblem = (x: unknown): boolean => isRecord(x) && typeof x.blockedBy === 'string' && typeof x.reason === 'string'

function isRecordTicket(x: unknown): x is RecordTicket {
  if (!isRecord(x) || typeof x.key !== 'string' || typeof x.hash !== 'string' || !isKeyList(x.blockedBy)) return false
  if (x.state === 'unknown') return true
  const hasProblems = Array.isArray(x.problems) && x.problems.length > 0 && x.problems.every(isEdgeProblem)
  return x.state === 'created' && isIssueNumber(x.number) && typeof x.url === 'string' && EDGES.includes(x.edges) && (x.problems === undefined ? x.edges !== 'failed' : hasProblems)
}

function recordOf(raw: unknown, folder: string): PublishRecord {
  if (isRecord(raw) && raw.schema === RECORD_SCHEMA && typeof raw.repo === 'string' && typeof raw.run === 'string' && /^[0-9a-f]{16}$/.test(raw.run) && Array.isArray(raw.tickets) && raw.tickets.every(isRecordTicket)) {
    const numbers = raw.tickets.flatMap((t) => (t.state === 'created' ? [t.number] : []))
    if (new Set(raw.tickets.map((t) => t.key)).size === raw.tickets.length && new Set(numbers).size === numbers.length) return raw as unknown as PublishRecord
  }
  throw new TaskRefused(recordProblem(folder))
}

const cleaned = (breakdown: Breakdown): Breakdown => ({
  tickets: breakdown.tickets.map((t) => ({ ...t, title: publicText(t.title), whatToBuild: publicText(t.whatToBuild), acceptance: t.acceptance.map((c) => publicText(c)) })),
  ...(breakdown.parent === undefined ? {} : { parent: publicText(breakdown.parent) })
})

const hashOf = (ticket: Ticket, parent?: string): string => sha256Hex(JSON.stringify([ticket.title, ticket.whatToBuild, ticket.acceptance, ticket.blockedBy, parent ?? null]))

/** The issue a URL printed or listed by gh names, when it is one of `repo`. */
function issueOf(text: string, repo: string): { number: number; url: string } | null {
  for (const [url, owner, name, number] of text.matchAll(/https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)/g)) {
    if (`${owner}/${name}`.toLowerCase() === repo.toLowerCase()) return { number: Number(number), url }
  }
  return null
}

export async function publishToGithub(io: GithubPublishIo, folder: string, repo: string, given: Breakdown): Promise<GithubPublishResult> {
  const deadline = io.now() + PUBLISH_BUDGET_MS
  const { tickets, parent } = cleaned(given)
  const target = ['-R', `github.com/${repo}`]
  const stored = readRecord(folder)
  let record: PublishRecord = stored === undefined ? { schema: RECORD_SCHEMA, repo, run: (io.newRun ?? (() => randomBytes(8).toString('hex')))(), tickets: [] } : recordOf(stored, folder)
  const entryOf = (key: string): RecordTicket | undefined => record.tickets.find((t) => t.key === key)
  const createdOf = (key: string): CreatedTicket | undefined => {
    const entry = entryOf(key)
    return entry?.state === 'created' ? entry : undefined
  }
  const checkLock = (): void => {
    if (!io.isMine()) throw new TaskRefused('another call has taken over publishing these tickets, so this one stopped. Call again with the same arguments when that one has ended: nothing is published twice.')
  }
  /** The time left. Throws when it is less than `needed`. */
  const timeLeft = (needed: number): number => {
    const left = deadline - io.now()
    if (left < needed) throw new OutOfTime()
    return left
  }
  /** Every call to GitHub but the one that makes an issue. */
  const gh = (args: readonly string[]): Promise<GhOutcome> => {
    const left = timeLeft(MIN_CALL_MS)
    checkLock()
    return io.gh(args, left)
  }
  const save = (next: RecordTicket[]): void => {
    checkLock()
    record = { ...record, tickets: next }
    writeRecord(folder, record)
  }
  const put = (entry: RecordTicket): void => save([...record.tickets.filter((t) => t.key !== entry.key), entry])
  const bodyOf = (ticket: Ticket, blockers: readonly number[]): string => issueBody(ticket, blockers, ticketMarker(record.run, ticket.key), parent)

  let isLimited = false

  checkBeforeSending()
  try {
    await checkRepository()
    for (const ticket of tickets) if (entryOf(ticket.key)?.state === 'unknown') await settle(ticket)
    for (const ticket of tickets) if (!createdOf(ticket.key)) await create(ticket)
    await setEdges()
  } catch (err) {
    if (!(err instanceof OutOfTime)) throw err
  }
  return result()

  /** Everything that can be refused is refused before the first issue is made. */
  function checkBeforeSending(): void {
    if (record.repo.toLowerCase() !== repo.toLowerCase()) throw new TaskRefused(`${RECORD_FILE} of this slug is about ${record.repo}, and origin is ${repo} now. Use another slug.`)
    checkBlockersOnRecord()
    for (const ticket of tickets) {
      const entry = entryOf(ticket.key)
      if (entry && entry.hash !== hashOf(ticket, parent)) throw new TaskRefused(`ticket ${ticket.key} was published under this slug with another text. Published issues are not changed from here: send it as it was, or use another slug for a new breakdown.`)
      const body = bodyOf(ticket, ticket.blockedBy.map(() => 999_999_999))
      refuseSecrets(`${ticket.title}\n${body}`, `Ticket ${ticket.key}`, io.knownSecrets())
      if (body.length > MAX_BODY_CHARS) throw new TaskRefused(`ticket ${ticket.key} makes a text of ${body.length} characters, and GitHub takes ${MAX_BODY_CHARS}. Shorten or split it.`)
    }
  }

  /** A ticket is published after all that block it, so an entry whose blocker has none shows that the record lost it. */
  function checkBlockersOnRecord(): void {
    for (const { key, blockedBy } of record.tickets) {
      const given = tickets.find((t) => t.key === key)?.blockedBy ?? []
      const missing = [...blockedBy, ...given].find((blocker) => !createdOf(blocker))
      if (missing === undefined) continue
      throw new TaskRefused(
        `${folder}/${RECORD_FILE} does not fit together: ticket ${key} is on record, and ticket ${missing}, which blocks it and was published before it, is not. Nothing was published, because a second issue of ${missing} could be made. ` +
          `Restore the entry with key ${JSON.stringify(missing)} from the issue of ${repo} whose text holds ${ticketMarker(record.run, missing)}, or restore the file.`
      )
    }
  }

  async function checkRepository(): Promise<void> {
    const answer = await gh(ghApi(`repos/${repo}`))
    const facts = ghJson(answer)
    if (!isRecord(facts)) throw new TaskRefused(`${repo} could not be read on GitHub, so nothing was published: ${ghProblem(answer)}`)
    if (typeof facts.full_name !== 'string' || facts.full_name.toLowerCase() !== repo.toLowerCase()) throw new TaskRefused(`origin names ${repo}, and GitHub answers for another repository name. It was renamed or moved: correct origin first. Nothing was published.`)
    if (facts.has_issues !== true || facts.archived !== false) throw new TaskRefused(`${repo} takes no issues (they are switched off, or it is archived). Nothing was published: use target "files".`)
  }

  /** Looks for the issue of a ticket that may have been made. Finding none proves nothing, so it stays unknown. */
  async function settle(ticket: Ticket, failure?: string): Promise<void> {
    const marker = ticketMarker(record.run, ticket.key)
    const answer = await gh(['issue', 'list', ...target, '--state', 'all', '--limit', String(LOOKUP_LIMIT), '--json', 'number,url,body'])
    const listed = ghJson(answer)
    const found = Array.isArray(listed) ? listed.find((i) => isRecord(i) && typeof i.body === 'string' && i.body.includes(marker)) : undefined
    const issue = isRecord(found) ? issueOf(String(found.url), repo) : null
    if (issue) return put(createdEntry(ticket, issue))
    const why = Array.isArray(listed) ? `it is not among the newest ${LOOKUP_LIMIT} issues` : `the issues could not be listed: ${ghProblem(answer)}`
    throw new TaskRefused(
      `it is not known whether the issue of ticket ${ticket.key} (${JSON.stringify(ticket.title)}) was made${failure ? ` (the call to make it failed: ${failure})` : ''}, and ${why}. It is not made again. Call again in a minute to look once more. ` +
        `If ${repo} certainly has no such issue, remove the entry with key ${JSON.stringify(ticket.key)} from ${folder}/${RECORD_FILE} and call again.`
    )
  }

  function createdEntry(ticket: Ticket, issue: { number: number; url: string }): CreatedTicket {
    return { key: ticket.key, hash: hashOf(ticket, parent), blockedBy: ticket.blockedBy, state: 'created', ...issue, edges: ticket.blockedBy.length ? 'pending' : 'section' }
  }

  async function create(ticket: Ticket): Promise<void> {
    const blockers = ticket.blockedBy.map((key) => (createdOf(key) as CreatedTicket).number)
    const left = timeLeft(MIN_CREATE_MS)
    // Written first: when this process ends in the middle, the next call knows that an issue may exist.
    put({ key: ticket.key, hash: hashOf(ticket, parent), blockedBy: ticket.blockedBy, state: 'unknown' })
    const answer = await withTextFile(bodyOf(ticket, blockers), (file) => io.gh(['issue', 'create', ...target, `--title=${ticket.title.trim()}`, `--body-file=${file}`], left))
    if (reachedNobody(answer)) {
      save(record.tickets.filter((t) => t.key !== ticket.key))
      throw new TaskRefused(`the issue of ticket ${ticket.key} was not made: ${ghProblem(answer)}. The tickets before it are published; call again with the same arguments to go on.`)
    }
    const issue = issueOf(answer.stdout, repo)
    if (issue) return put(createdEntry(ticket, issue))
    await settle(ticket, answer.code === 0 ? 'gh named no issue' : ghProblem(answer))
  }

  /** Sets GitHub's own edges where the repository has them. The body names the blockers either way. One ticket that fails holds up no other; only GitHub's rate limit ends it. */
  async function setEdges(): Promise<void> {
    const ids = new Map<string, number>()
    for (const ticket of tickets) {
      const { problems: _, ...entry } = createdOf(ticket.key) as CreatedTicket
      if (entry.edges !== 'pending') continue
      put({ ...entry, ...(await edgesOf(entry, ticket.blockedBy.map((key) => createdOf(key) as CreatedTicket), ids)) })
      if (isLimited) return
    }
  }

  async function edgesOf(entry: CreatedTicket, blockers: readonly CreatedTicket[], ids: Map<string, number>): Promise<EdgeState> {
    const endpoint = `repos/${repo}/issues/${entry.number}/dependencies/blocked_by`
    const problems: EdgeProblem[] = []
    let mayWorkLater = false
    const fail = (edges: readonly CreatedTicket[], answer: GhOutcome): void => {
      const kind = ghFailure(answer)
      isLimited = kind === 'rate-limit'
      mayWorkLater ||= kind !== 'permanent'
      problems.push(...edges.map((b) => ({ blockedBy: b.key, reason: answer.code === 0 ? 'the answer has an unknown form' : ghProblem(answer) })))
    }
    const state = (): EdgeState => (problems.length === 0 ? { edges: 'native' } : { edges: mayWorkLater ? 'pending' : 'failed', problems })

    const answer = await gh(ghApi(`${endpoint}?per_page=100`))
    const listed = ghJson(answer)
    if (!Array.isArray(listed)) {
      // GitHub answers 404 or 410 to the list where the repository has no such feature.
      if ([404, 410].includes(httpStatus(answer) ?? 0)) return { edges: 'section' }
      fail(blockers, answer)
      return state()
    }
    const there = new Set(listed.map((i) => (isRecord(i) ? i.number : null)))
    const missing = blockers.filter((b) => !there.has(b.number))
    for (const [i, blocker] of missing.entries()) {
      const refused = await addEdge(endpoint, blocker, ids)
      if (refused) fail([blocker], refused)
      if (refused && isLimited) {
        fail(missing.slice(i + 1), refused)
        break
      }
    }
    return state()
  }

  /** Sets one edge. Returns the answer that failed, or null. */
  async function addEdge(endpoint: string, blocker: CreatedTicket, ids: Map<string, number>): Promise<GhOutcome | null> {
    if (!ids.has(blocker.key)) {
      const answer = await gh(ghApi(`repos/${repo}/issues/${blocker.number}`))
      const issue = ghJson(answer)
      if (!isRecord(issue) || !isIssueNumber(issue.id)) return answer
      ids.set(blocker.key, issue.id)
    }
    const made = await gh(ghApi(endpoint, '--method', 'POST', '-F', `issue_id=${ids.get(blocker.key)}`))
    return made.code === 0 ? null : made
  }

  function missingEdges(state: Edges): MissingEdge[] {
    return tickets.flatMap((t) => {
      const entry = createdOf(t.key)
      if (entry?.edges !== state) return []
      const problems = entry.problems ?? t.blockedBy.map((blockedBy) => ({ blockedBy, reason: 'not settled yet' }))
      return problems.map(({ blockedBy, reason }) => ({ key: t.key, blocked_by: blockedBy, reason }))
    })
  }

  function result(): GithubPublishResult {
    const issues = tickets.flatMap((t) => {
      const entry = createdOf(t.key)
      return entry ? [{ key: t.key, number: entry.number, url: entry.url, blocked_by: t.blockedBy.flatMap((key) => createdOf(key)?.number ?? []), native_edges: entry.edges === 'native' }] : []
    })
    const [pending, failed] = [missingEdges('pending'), missingEdges('failed')]
    const failures = failed.length ? { failed_edges: failed } : {}
    if (issues.length < tickets.length || pending.length > 0) {
      const next =
        issues.length < tickets.length
          ? 'More tickets are left. Call tickets_publish again with the same arguments: it goes on where this call ended.'
          : `Every issue is published and names its blockers, but not every native blocked-by edge is set; pending_edges says why. Call tickets_publish again with the same arguments ${isLimited ? 'in a few minutes: GitHub limits how fast calls may be made' : 'to finish'}.`
      return { status: 'incomplete', repo, issues, next, pending_edges: pending, ...failures }
    }
    if (failed.length === 0) return { status: 'published', repo, issues }
    const next = 'Every issue is published and names its blockers in its text. GitHub refused the native blocked-by edges in failed_edges. Do not call again for them, it changes nothing: go on, and report them with their reasons.'
    return { status: 'published_with_problems', repo, issues, next, ...failures }
  }
}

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
import { RECORD_SCHEMA, edgesIn, isIssueNumber, issueOf, keptReason, recordFrom, storedRecord, type CreatedTicket, type EdgeOutcome, type PublishRecord, type RecordTicket } from './ticket-record.ts'
import { issueBody, ticketMarker, ticketMarkerStart } from './ticket-text.ts'
import { readVerified, writeVerified, type Verified } from './ticket-verified.ts'

/** GitHub's own limit for the body of an issue. */
const MAX_BODY_CHARS = 65_000
/** All a call may take, whatever it is waiting for: an agent tool gives up on a call after about a minute. */
export const PUBLISH_BUDGET_MS = 45_000
/** An issue is not started with less time than this: one cut off in the middle may or may not exist. */
const MIN_CREATE_MS = 15_000
const MIN_CALL_MS = 1_000
const LOOKUP_LIMIT = 100

export interface GithubPublishIo {
  /** The state folder of Mentat, where what was verified is kept between calls. */
  stateDir: string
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

const cleaned = (breakdown: Breakdown): Breakdown => ({
  tickets: breakdown.tickets.map((t) => ({ ...t, title: publicText(t.title), whatToBuild: publicText(t.whatToBuild), acceptance: t.acceptance.map((c) => publicText(c)) })),
  ...(breakdown.parent === undefined ? {} : { parent: publicText(breakdown.parent) })
})

const hashOf = (ticket: Ticket, parent?: string): string => sha256Hex(JSON.stringify([ticket.title, ticket.whatToBuild, ticket.acceptance, ticket.blockedBy, parent ?? null]))

function recordOf(raw: unknown, folder: string): PublishRecord {
  const record = recordFrom(raw)
  if (!record) throw new TaskRefused(recordProblem(folder))
  return record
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
  const save = (next: readonly RecordTicket[]): void => {
    checkLock()
    const changed = { ...record, tickets: next }
    writeRecord(folder, storedRecord(changed))
    record = changed
  }
  const put = (entry: RecordTicket): void => save(entryOf(entry.key) ? record.tickets.map((t) => (t.key === entry.key ? entry : t)) : [...record.tickets, entry])
  const bodyOf = (ticket: Ticket, blockers: readonly number[]): string => issueBody(ticket, blockers, ticketMarker(record.run, ticket.key, hashOf(ticket, parent)), parent)

  let isLimited = false
  let verified = readVerified(io.stateDir, repo, record.run, io.now())
  /** Keeps what was just verified, so that no later call has to spend its time on reading it again. */
  const remember = (more: Partial<Verified>): void => {
    verified = { ...verified, ...more }
    try {
      writeVerified(io.stateDir, repo, record.run, verified)
    } catch (err) {
      throw new TaskRefused(`Mentat's state folder cannot be written (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}), so publishing stopped. What was published is on record: call again with the same arguments when that is put right.`)
    }
  }

  checkBeforeSending()
  try {
    const isAllMade = tickets.every((t) => createdOf(t.key))
    if (!isAllMade || verified.repositoryAt === null) await checkRepository()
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
      if (entry && JSON.stringify(entry.blockedBy) !== JSON.stringify(ticket.blockedBy)) throw new TaskRefused(`${folder}/${RECORD_FILE} does not fit together: its entry of ticket ${ticket.key} names other blockers than the text that was published. Nothing was published. Restore the file.`)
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
          `Restore the entry with key ${JSON.stringify(missing)} from the issue of ${repo} whose text holds ${JSON.stringify(ticketMarkerStart(record.run, missing))}, or restore the file.`
      )
    }
  }

  async function checkRepository(): Promise<void> {
    const answer = await gh(ghApi(`repos/${repo}`))
    const facts = ghJson(answer)
    if (!isRecord(facts)) throw new TaskRefused(`${repo} could not be read on GitHub, so nothing was published: ${ghProblem(answer)}`)
    if (typeof facts.full_name !== 'string' || facts.full_name.toLowerCase() !== repo.toLowerCase()) throw new TaskRefused(`origin names ${repo}, and GitHub answers for another repository name. It was renamed or moved: correct origin first. Nothing was published.`)
    if (facts.has_issues !== true || facts.archived !== false) throw new TaskRefused(`${repo} takes no issues (they are switched off, or it is archived). Nothing was published: use target "files".`)
    remember({ repositoryAt: io.now() })
  }

  /** Looks for the issue of a ticket that may have been made. Finding none proves nothing, so it stays unknown. */
  async function settle(ticket: Ticket, failure?: string): Promise<void> {
    const marker = ticketMarker(record.run, ticket.key, hashOf(ticket, parent))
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
    return { key: ticket.key, hash: hashOf(ticket, parent), blockedBy: ticket.blockedBy, state: 'created', ...issue, edges: ticket.blockedBy.length ? ticket.blockedBy.map((blockedBy) => ({ blockedBy, state: 'pending' as const })) : 'section' }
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

  /** Sets GitHub's own edges where the repository has them. The body names the blockers either way. One edge that fails holds up no other; only GitHub's rate limit ends it. */
  async function setEdges(): Promise<void> {
    for (const { key } of tickets) {
      await setEdgesOf(key)
      if (isLimited) return
    }
  }

  /** The blockers of a ticket whose edges are not settled. */
  function pendingOf(key: string): string[] {
    return edgesIn(createdOf(key) as CreatedTicket, 'pending').map((e) => e.blockedBy)
  }

  /** Records what became of the edges from these blockers, each by itself, before the next call to GitHub. */
  function mark(key: string, blockers: readonly string[], outcome: EdgeOutcome): void {
    const entry = createdOf(key) as CreatedTicket
    if (blockers.length === 0 || entry.edges === 'section') return
    put({ ...entry, edges: entry.edges.map((e) => (blockers.includes(e.blockedBy) ? { blockedBy: e.blockedBy, ...outcome } : e)) })
  }

  function markFailed(key: string, blockers: readonly string[], answer: GhOutcome): void {
    const kind = ghFailure(answer)
    isLimited = kind === 'rate-limit'
    const reason = keptReason(record, answer.code === 0 ? 'the answer has an unknown form' : ghProblem(answer))
    mark(key, blockers, { state: kind === 'permanent' ? 'failed' : 'pending', reason })
  }

  async function setEdgesOf(key: string): Promise<void> {
    if (pendingOf(key).length === 0) return
    const entry = createdOf(key) as CreatedTicket
    const own = await identify(entry)
    if (typeof own !== 'number') return markFailed(key, pendingOf(key), own)
    const endpoint = `repos/${repo}/issues/${entry.number}/dependencies/blocked_by`
    const answer = await gh(ghApi(`${endpoint}?per_page=100`))
    const listed = ghJson(answer)
    if (!Array.isArray(listed)) {
      // GitHub answers 404 or 410 to the list where the repository has no such feature; an edge that is settled shows that it has.
      const isUntouched = edgesIn(entry, 'pending').length === entry.edges.length
      if (isUntouched && [404, 410].includes(httpStatus(answer) ?? 0)) return put({ ...entry, edges: 'section' })
      return markFailed(key, pendingOf(key), answer)
    }
    const there = new Set(listed.map((i) => (isRecord(i) ? i.number : null)))
    mark(key, pendingOf(key).filter((blocker) => there.has(createdOf(blocker)?.number)), { state: 'done' })
    const missing = pendingOf(key)
    for (const [i, blocker] of missing.entries()) {
      const refused = await addEdge(endpoint, createdOf(blocker) as CreatedTicket)
      if (!refused) mark(key, [blocker], { state: 'done' })
      else markFailed(key, ghFailure(refused) === 'rate-limit' ? missing.slice(i) : [blocker], refused)
      if (isLimited) return
    }
  }

  /**
   * GitHub's id of the issue a ticket is recorded as, or the answer that gave none. The issue is read back
   * first, and one that does not carry the marker of this publishing, this ticket and this text is refused:
   * the record lies in the work tree, where anybody can write another number into it. One that was verified
   * under exactly this ticket, text and number within `VERIFIED_MS` is not read again.
   */
  async function identify(entry: CreatedTicket): Promise<number | GhOutcome> {
    const { key, hash, number } = entry
    const known = verified.issues.find((i) => i.key === key && i.hash === hash && i.number === number)
    if (known) return known.id
    const answer = await gh(ghApi(`repos/${repo}/issues/${entry.number}`))
    const issue = ghJson(answer)
    if (!isRecord(issue) || !isIssueNumber(issue.id)) return answer
    const marker = ticketMarker(record.run, entry.key, entry.hash)
    // GitHub answers for an issue that was moved to another repository from there.
    const isOurs = issueOf(String(issue.html_url), repo)?.number === entry.number && typeof issue.body === 'string' && issue.body.includes(marker)
    if (!isOurs) {
      throw new TaskRefused(
        `${folder}/${RECORD_FILE} does not fit together: ticket ${entry.key} is on record as issue #${entry.number}, and that is no issue of ${repo} whose text holds ${marker}. Issue #${entry.number} was not changed, and no more edges are set. ` +
          `Correct the number and the url of ticket ${entry.key} in the file, or restore the file; if that line was taken out of the issue's text, put it back.`
      )
    }
    remember({ issues: [...verified.issues.filter((i) => i.key !== key), { key, hash, number, id: issue.id, at: io.now() }] })
    return issue.id
  }

  /** Sets one edge. Returns the answer that failed, or null. */
  async function addEdge(endpoint: string, blocker: CreatedTicket): Promise<GhOutcome | null> {
    const id = await identify(blocker)
    if (typeof id !== 'number') return id
    const made = await gh(ghApi(endpoint, '--method', 'POST', '-F', `issue_id=${id}`))
    return made.code === 0 ? null : made
  }

  function missingEdges(state: 'pending' | 'failed'): MissingEdge[] {
    return tickets.flatMap(({ key }) => {
      const entry = createdOf(key)
      return entry ? edgesIn(entry, state).map((e) => ({ key, blocked_by: e.blockedBy, reason: ('reason' in e && e.reason) || 'not settled yet' })) : []
    })
  }

  function result(): GithubPublishResult {
    const issues = tickets.flatMap((t) => {
      const entry = createdOf(t.key)
      return entry ? [{ key: t.key, number: entry.number, url: entry.url, blocked_by: t.blockedBy.flatMap((key) => createdOf(key)?.number ?? []), native_edges: entry.edges !== 'section' && entry.edges.every((e) => e.state === 'done') }] : []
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

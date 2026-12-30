/**
 * The record of one publishing, `.scratch/<slug>/published.json`: which issue each ticket became and what
 * became of each of its blocked-by edges. Pure: how it is stored and what makes a stored one unusable. An
 * agent can write the file, so nothing in it is believed about an issue before that issue is read back
 * (`identify` in ticket-publish.ts). Node runs this without Orca's loader.
 */

import { webHostOf } from './pr-review-work-git.ts'

export const RECORD_SCHEMA = 2
/** Characters kept of why an edge is not set, and how many different reasons one record keeps: thousands of edges can fail. */
const MAX_REASON_CHARS = 160
const MAX_REASONS = 20
const OTHER_REASON = `another reason, which is not kept (the record holds ${MAX_REASONS} others)`

/** The tracker's own blocked-by edge from one blocker. `failed`: the tracker refused it for good, so it is not tried again. `pending`: not settled yet. */
export type EdgeOutcome = { state: 'done' } | { state: 'failed'; reason: string } | { state: 'pending'; reason?: string }
export type Edge = { blockedBy: string } & EdgeOutcome

export interface CreatedTicket {
  key: string
  hash: string
  blockedBy: readonly string[]
  state: 'created'
  number: number
  url: string
  /** One entry per blocker. `section`: there is no native edge to set (no blocker, or a repository without that feature), and the body's section stands alone. */
  edges: 'section' | readonly Edge[]
}
export type RecordTicket = { key: string; hash: string; blockedBy: readonly string[]; state: 'unknown' } | CreatedTicket

export interface PublishRecord {
  schema: typeof RECORD_SCHEMA
  /** The repository every number in here is about: `OWNER/REPO` on github.com, `HOST:PORT/OWNER/REPO` on another forge. */
  repo: string
  /** Part of every marker of this breakdown. */
  run: string
  tickets: readonly RecordTicket[]
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
export const isIssueNumber = (x: unknown): x is number => Number.isInteger(x) && (x as number) > 0

const ISSUE_URL_RE = /https?:\/\/([A-Za-z0-9.:[\]-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)/g

/** The issue a URL in `text` names, when it is one of `repo`, written as in `PublishRecord`. */
export function issueOf(text: string, repo: string): { number: number; url: string } | null {
  const wanted = (repo.split('/').length === 2 ? `github.com/${repo}` : repo).toLowerCase()
  for (const [url, host, owner, name, number] of text.matchAll(ISSUE_URL_RE)) {
    const isGithub = host.toLowerCase() === 'github.com'
    const forge = isGithub ? (url.startsWith('https:') ? host : null) : webHostOf(url)
    if (forge && `${forge}/${owner}/${name}`.toLowerCase() === wanted) return { number: Number(number), url }
  }
  return null
}

const edgesOf = (ticket: RecordTicket): readonly Edge[] => (ticket.state === 'created' && ticket.edges !== 'section' ? ticket.edges : [])
export const edgesIn = (ticket: CreatedTicket, state: Edge['state']): readonly Edge[] => edgesOf(ticket).filter((e) => e.state === state)

const reasonsOf = (tickets: readonly RecordTicket[]): Set<string> => new Set(tickets.flatMap(edgesOf).flatMap((e) => ('reason' in e && e.reason !== undefined ? [e.reason] : [])))

/** `text` as this record keeps it: cut, and one common text once the record has as many different ones as it may. */
export function keptReason({ tickets }: PublishRecord, text: string): string {
  const reason = text.slice(0, MAX_REASON_CHARS)
  const kept = reasonsOf(tickets)
  return kept.has(reason) || kept.size < MAX_REASONS ? reason : OTHER_REASON
}

/** The record as it is stored: each reason once, in a list that the edges name by its place. */
export function storedRecord(record: PublishRecord): unknown {
  const reasons = [...reasonsOf(record.tickets)]
  const place = new Map(reasons.map((reason, i) => [reason, i]))
  const storedEdge = (e: Edge): unknown => ('reason' in e && e.reason !== undefined ? { ...e, reason: place.get(e.reason) } : e)
  return { ...record, reasons, tickets: record.tickets.map((t) => (t.state === 'created' && t.edges !== 'section' ? { ...t, edges: t.edges.map(storedEdge) } : t)) }
}

const isTextList = (x: unknown): x is string[] => Array.isArray(x) && x.every((v) => typeof v === 'string')

function edgeFrom(raw: unknown, reasons: readonly string[]): Edge | null {
  if (!isRecord(raw) || typeof raw.blockedBy !== 'string') return null
  const { blockedBy, state } = raw
  if (raw.reason === undefined) return state === 'done' || state === 'pending' ? { blockedBy, state } : null
  const reason = reasons[raw.reason as number]
  return typeof reason === 'string' && (state === 'failed' || state === 'pending') ? { blockedBy, state, reason } : null
}

function edgesFrom(raw: unknown, blockedBy: readonly string[], reasons: readonly string[]): CreatedTicket['edges'] | null {
  if (raw === 'section') return raw
  if (!Array.isArray(raw) || raw.length === 0 || raw.length !== blockedBy.length) return null
  const edges = raw.map((e) => edgeFrom(e, reasons))
  return edges.every((e, i): e is Edge => e?.blockedBy === blockedBy[i]) ? edges : null
}

function ticketFrom(raw: unknown, repo: string, reasons: readonly string[]): RecordTicket | null {
  if (!isRecord(raw) || typeof raw.key !== 'string' || typeof raw.hash !== 'string' || !isTextList(raw.blockedBy)) return null
  const { key, hash, blockedBy, number, url } = raw
  if (raw.state === 'unknown') return { key, hash, blockedBy, state: 'unknown' }
  if (raw.state !== 'created' || !isIssueNumber(number) || typeof url !== 'string') return null
  const named = issueOf(url, repo)
  const edges = edgesFrom(raw.edges, blockedBy, reasons)
  return named?.url === url && named.number === number && edges ? { key, hash, blockedBy, state: 'created', number, url, edges } : null
}

const areUnique = (list: readonly unknown[]): boolean => new Set(list).size === list.length

/** The record in a parsed file, or null when it has another shape, a ticket or an issue twice, or an address that is not that of its number in its repository. */
export function recordFrom(raw: unknown): PublishRecord | null {
  if (!isRecord(raw) || raw.schema !== RECORD_SCHEMA || typeof raw.repo !== 'string' || typeof raw.run !== 'string' || !/^[0-9a-f]{16}$/.test(raw.run)) return null
  if (!Array.isArray(raw.tickets) || !isTextList(raw.reasons)) return null
  const { repo, run, reasons } = raw as { repo: string; run: string; reasons: string[] }
  const tickets = raw.tickets.map((t) => ticketFrom(t, repo, reasons))
  if (!tickets.every((t): t is RecordTicket => t !== null)) return null
  const numbers = tickets.flatMap((t) => (t.state === 'created' ? [t.number] : []))
  return areUnique(tickets.map((t) => t.key)) && areUnique(numbers) ? { schema: RECORD_SCHEMA, repo, run, tickets } : null
}

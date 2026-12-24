import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  computeBlockerState,
  lastEventIndexById,
  ledgerEvidence,
  type BlockerState,
  type ResolvedItem,
  type TicketIndex
} from './blocker-state'
import type { DecisionDraft, LedgerEvent } from './protocol'
import { ledgerWarning, readDecisionDrafts, readLedgerDetailed, withFlock, type SupervisorPaths } from './supervisor-state'

export { computeBlockerState, type BlockerState, type ResolvedItem } from './blocker-state'

const PROJECT_RE = /^[a-z0-9-]+$/
const COUNT_LINE_RE = /^There (?:is|are) \d+ blocked items? and \d+ pending decisions?|^There are currently no blocked items/
const TOP_LINE_RE = /^Top items on hold or blocked:/
const TOP_LINE_LIMIT = 3

interface BlockerEntry {
  id: string
  detail?: string
  businessTitle?: string
  summaryTitle?: string
  [key: string]: unknown
}

interface DecisionEntry {
  id: string
  [key: string]: unknown
}

/** The JSON of a project's `.mentat` briefing. Unknown fields are carried through. */
export interface MentatPayload {
  project: string
  projectSummary?: string[]
  blockers: BlockerEntry[]
  decisions?: DecisionEntry[]
  resolvedSinceLastBriefing?: ResolvedItem[]
  /** Earlier-answer hints (ask policy) for pending decisions. */
  priorAnswers?: Array<{ id: string; [key: string]: unknown }>
  reconciledAt?: number
  [key: string]: unknown
}

export interface ReconcileSources {
  events: LedgerEvent[]
  ticketIndex: TicketIndex
  ticketIndexUpdatedAt: number
  drafts: DecisionDraft[]
  now: number
  /** Terminal handles of agents that currently report a blocker; omit when agent state is unknown. */
  blockedAgentHandles?: Set<string>
}

export interface ReconcileResult {
  data: MentatPayload
  changed: boolean
  written: boolean
  path: string
}

export function blockerCountLine(blockers: number, decisions: number): string {
  if (blockers === 0 && decisions === 0) {
    return 'There are currently no blocked items or pending decisions requiring your sign-off.'
  }
  return (
    `There ${blockers === 1 ? 'is' : 'are'} ${blockers} blocked item${blockers === 1 ? '' : 's'} ` +
    `and ${decisions} pending decision${decisions === 1 ? '' : 's'} awaiting your review.`
  )
}

export function topBlockedLine(titles: string[]): string | null {
  const top = titles.slice(0, TOP_LINE_LIMIT).filter(Boolean)
  return top.length > 0 ? `Top items on hold or blocked: ${top.join('; ')}.` : null
}

/** Rebuild the count and "top items" lines so the summary matches the lists. */
export function recountSummary(lines: string[], blockers: BlockerEntry[], decisionCount: number): string[] {
  const rest = lines.filter((l) => !COUNT_LINE_RE.test(l) && !TOP_LINE_RE.test(l))
  const insertAt = Math.min(1, rest.length)
  const top = topBlockedLine(blockers.map((b) => String(b.title || b.summaryTitle || b.businessTitle || b.id)))
  const out = [...rest.slice(0, insertAt), blockerCountLine(blockers.length, decisionCount), ...rest.slice(insertAt)]
  return top ? [...out, top] : out
}

/** Plain blocker entry for an id that became active after the briefing was written. */
// A type alias (not an interface) so it is assignable to BlockerEntry's index signature.
export type DescribedBlocker = {
  id: string
  detail: string
  url?: string
  triageComment?: string
}

export function describeBlocker(id: string, events: LedgerEvent[], ticketIndex: TicketIndex): DescribedBlocker {
  const blockIdx = lastEventIndexById(events, 'block').get(id)
  if (blockIdx !== undefined && events[blockIdx].detail) return { id, detail: events[blockIdx].detail }
  const key = /^OP\d+$/i.test(id) ? id.slice(2) : id
  const row = ticketIndex[key]
  if (Array.isArray(row)) {
    const source = /^OP\d+$/i.test(id) ? `OpenProject #${key}` : `${String(row[6] || 'Tracker')} ${id}`
    return {
      id,
      url: typeof row[5] === 'string' ? row[5] : undefined,
      triageComment: typeof row[7] === 'string' ? row[7] : undefined,
      detail: `${String(row[1] || id)} (${source}, status: ${String(row[2] || 'On hold')})`
    }
  }
  return { id, detail: 'Blocked (no ledger detail)' }
}

function decisionEvidence(events: LedgerEvent[], id: string): ResolvedItem | undefined {
  const answerIdx = lastEventIndexById(events, 'answer').get(id) ?? -1
  const sentIdx = lastEventIndexById(events, 'sent').get(id) ?? -1
  const idx = Math.max(answerIdx, sentIdx)
  return idx >= 0 ? ledgerEvidence(events[idx], id, 'decision') : undefined
}

function droppedItem(id: string, itemKind: ResolvedItem['itemKind'], found: ResolvedItem | undefined, now: number): ResolvedItem {
  if (found) return { ...found, itemKind }
  const source = itemKind === 'blocker' ? 'the ledger or the ticket index' : 'the decision drafts'
  return { id, itemKind, resolvedBy: 'no-longer-reported', at: now, detail: `No longer listed in ${source}` }
}

function idList(items: Array<{ id: unknown }> | undefined): string[] {
  return (items || []).map((i) => String(i.id))
}

/**
 * Items listed in `prev` that are absent from the next lists, each with the evidence that
 * resolved it. `events` must already be filtered to `prev.project`.
 */
export function droppedSince(
  prev: Pick<MentatPayload, 'blockers' | 'decisions'>,
  next: { blockerIds: Set<string>; decisionIds: Set<string> },
  events: LedgerEvent[],
  state: BlockerState,
  now: number
): ResolvedItem[] {
  const prevBlockers = Array.isArray(prev.blockers) ? prev.blockers : []
  const prevDecisions = Array.isArray(prev.decisions) ? prev.decisions : []
  return [
    ...idList(prevBlockers)
      .filter((id) => !next.blockerIds.has(id))
      .map((id) => droppedItem(id, 'blocker', state.evidence[id], now)),
    ...idList(prevDecisions)
      .filter((id) => !next.decisionIds.has(id))
      .map((id) => droppedItem(id, 'decision', decisionEvidence(events, id), now))
  ]
}

/** Terminal handle of an agent-reported item, or undefined for ledger and tracker items. */
function agentHandleOf(entry: BlockerEntry): string | undefined {
  if (entry.kind !== 'agent') return undefined
  const agent = entry.agent as { handle?: unknown } | undefined
  return typeof agent?.handle === 'string' ? agent.handle : undefined
}

/** Pure reconciliation of a briefing against the current ledger, ticket index and drafts. */
export function reconcilePayload(prev: MentatPayload, sources: ReconcileSources): { payload: MentatPayload; changed: boolean } {
  const { project } = prev
  const events = sources.events.filter((e) => e.project === project)
  const state = computeBlockerState(events, sources.ticketIndex, project, sources.ticketIndexUpdatedAt)
  const activeSet = new Set(state.active)

  const prevBlockers = Array.isArray(prev.blockers) ? prev.blockers : []
  const prevBlockerIds = new Set(idList(prevBlockers))
  // Agent-reported items are not in the ledger: they stay while the agent still reports a blocker.
  const agentStillBlocked = (b: BlockerEntry): boolean => {
    const handle = agentHandleOf(b)
    if (handle === undefined) return false
    return !sources.blockedAgentHandles || sources.blockedAgentHandles.has(handle)
  }
  const keptAgentIds = new Set(prevBlockers.filter(agentStillBlocked).map((b) => String(b.id)))
  const blockers = [
    ...prevBlockers.filter((b) => activeSet.has(String(b.id)) || keptAgentIds.has(String(b.id))),
    ...state.active.filter((id) => !prevBlockerIds.has(id)).map((id) => describeBlocker(id, events, sources.ticketIndex))
  ]

  const settled = new Set([...lastEventIndexById(events, 'sent').keys(), ...lastEventIndexById(events, 'answer').keys()])
  const blockerIds = new Set(idList(blockers))
  // A brief shown as a blocker (an agent-reported item linked to its brief) is not a separate decision.
  const pendingDrafts = sources.drafts.filter((d) => !settled.has(String(d.id)) && !blockerIds.has(String(d.id)))
  const prevDecisions = Array.isArray(prev.decisions) ? prev.decisions : []
  // Keep the briefing's own entries (they carry the verified brief view); add new drafts as written.
  const prevDecisionById = new Map(prevDecisions.map((d) => [String(d.id), d]))
  const decisions = pendingDrafts.map(
    (d) => prevDecisionById.get(String(d.id)) ?? (d as unknown as DecisionEntry)
  )
  const decisionIds = new Set(idList(decisions))

  const agentItemIds = new Set(prevBlockers.filter((b) => agentHandleOf(b) !== undefined).map((b) => String(b.id)))
  const dropped = droppedSince(
    prev,
    { blockerIds: new Set([...activeSet, ...keptAgentIds]), decisionIds },
    events,
    state,
    sources.now
  ).map((r) =>
    agentItemIds.has(r.id) && r.resolvedBy === 'no-longer-reported'
      ? { ...r, detail: 'The agent no longer reports a blocker' }
      : r
  )
  const droppedIds = new Set(dropped.map((r) => r.id))
  const stillListed = new Set([...activeSet, ...keptAgentIds, ...decisionIds])
  const prevResolved = Array.isArray(prev.resolvedSinceLastBriefing) ? prev.resolvedSinceLastBriefing : []
  const resolvedSinceLastBriefing = [
    ...prevResolved.filter((r) => !stillListed.has(r.id) && !droppedIds.has(r.id)),
    ...dropped
  ]

  // Earlier-answer hints only for decisions the document still lists.
  const listedDecisionIds = new Set(idList(decisions))
  const prevPrior = Array.isArray(prev.priorAnswers) ? prev.priorAnswers : []
  const priorAnswers = prevPrior.filter((p) => p && listedDecisionIds.has(String(p.id)))

  const changed =
    priorAnswers.length !== prevPrior.length ||
    JSON.stringify(idList(blockers)) !== JSON.stringify(idList(prevBlockers)) ||
    JSON.stringify(idList(decisions)) !== JSON.stringify(idList(prevDecisions)) ||
    JSON.stringify(resolvedSinceLastBriefing) !== JSON.stringify(prevResolved)

  if (!changed) return { payload: { ...prev, reconciledAt: sources.now }, changed: false }
  return {
    changed: true,
    payload: {
      ...prev,
      blockers,
      decisions,
      resolvedSinceLastBriefing,
      ...(Array.isArray(prev.priorAnswers) ? { priorAnswers } : {}),
      projectSummary: recountSummary(Array.isArray(prev.projectSummary) ? prev.projectSummary : [], blockers, decisions.length),
      reconciledAt: sources.now
    }
  }
}

function readTicketIndex(paths: SupervisorPaths): { index: TicketIndex; updatedAt: number } {
  if (!fs.existsSync(paths.openprojectIndexPath)) return { index: {}, updatedAt: 0 }
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected an object')
    return { index: parsed as TicketIndex, updatedAt: fs.statSync(paths.openprojectIndexPath).mtimeMs }
  } catch (err: unknown) {
    throw new Error(`Ticket index unreadable: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function parsePayload(raw: string, project: string, source: string): MentatPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err: unknown) {
    throw new Error(`${source} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  const p = parsed as MentatPayload
  if (!p || typeof p !== 'object' || p.project !== project || !Array.isArray(p.blockers)) {
    throw new Error(`${source} is not a .mentat briefing for ${project}`)
  }
  return p
}

function writeAtomic(filePath: string, payload: MentatPayload): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Reconcile a project's `.mentat` briefing against the ledger under the ledger flock, and
 * rewrite it atomically when anything changed. When the canonical file does not exist, the
 * caller's `fallback` payload (the document the editor has open) is reconciled but not written.
 * Throws on any unreadable source so callers never present unreconciled data as current.
 */
export async function reconcileMentatFile(
  project: string,
  paths: SupervisorPaths,
  fallback?: unknown,
  opts: {
    now?: () => number
    /** Terminal handles of agents that currently report a blocker; omit when unknown. */
    blockedAgentHandles?: Set<string>
    /** The briefing's location; defaults to `<briefingsDir>/<project>.mentat`. */
    filePath?: string
  } = {}
): Promise<ReconcileResult> {
  if (!PROJECT_RE.test(project)) throw new Error(`Invalid project name: ${project}`)
  const { now = Date.now, blockedAgentHandles } = opts
  const filePath = opts.filePath ?? path.join(paths.briefingsDir, `${project}.mentat`)
  return withFlock(paths.ledgerLockPath, () => {
    // Reconciling drops items the ledger shows as resolved, so an unreadable ledger must stop it.
    const ledger = readLedgerDetailed(paths)
    const corrupt = ledgerWarning(ledger)
    if (corrupt) throw new Error(`Corrupt ledger: ${corrupt}`)
    const events = ledger.events
    const { index, updatedAt } = readTicketIndex(paths)
    const { drafts, error } = readDecisionDrafts(paths, project)
    if (error) throw new Error(`Decision drafts unreadable: ${error}`)

    const onDisk = fs.existsSync(filePath)
    let prev: MentatPayload
    if (onDisk) {
      prev = parsePayload(fs.readFileSync(filePath, 'utf8'), project, path.basename(filePath))
    } else if (fallback !== undefined && fallback !== null) {
      prev = parsePayload(JSON.stringify(fallback), project, 'Open document')
    } else {
      throw new Error(`No briefing file for ${project}`)
    }

    const { payload, changed } = reconcilePayload(prev, {
      events,
      ticketIndex: index,
      ticketIndexUpdatedAt: updatedAt,
      drafts,
      now: now(),
      blockedAgentHandles
    })
    const written = changed && onDisk
    if (written) writeAtomic(filePath, payload)
    return { data: payload, changed, written, path: filePath }
  })
}

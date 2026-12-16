import type { LedgerEvent } from './protocol'

/**
 * Why an id left the blocker/decision list. Only structured evidence counts:
 * a ledger event keyed by the exact id, or the cached tracker status of a
 * ticket-derived blocker. Free text, substrings and PR state never resolve.
 */
export type ResolvedBy = 'answer' | 'sent' | 'ticket-status' | 'no-longer-reported'

export interface ResolvedItem {
  id: string
  itemKind: 'blocker' | 'decision'
  resolvedBy: ResolvedBy
  at: number // epoch ms
  detail: string
}

export type TicketIndex = Record<string, unknown>

export interface BlockerState {
  /** Ids still blocked, numerically sorted. */
  active: string[]
  /** Resolution evidence for every known id that is not active. */
  evidence: Record<string, ResolvedItem>
}

const HOLD_STATUS_RE = /hold|block/i

export function opScopeMatchesProject(scope: string, project: string): boolean {
  const s = scope.trim().toLowerCase()
  if (!s) return false
  if (s === project) return true
  return s.replace(/[^a-z0-9-]+/g, '-') === project
}

export function ticketKeyToId(key: string): string {
  return /^\d+$/.test(key) ? `OP${key}` : key
}

/** Ledger position of the latest event of `kind` for each id (append order is chronological). */
export function lastEventIndexById(events: LedgerEvent[], kind: LedgerEvent['kind']): Map<string, number> {
  const out = new Map<string, number>()
  events.forEach((e, idx) => {
    if (e.kind !== kind) return
    for (const id of e.ids || []) out.set(String(id), idx)
  })
  return out
}

export function ledgerEvidence(event: LedgerEvent, id: string, itemKind: ResolvedItem['itemKind']): ResolvedItem {
  return {
    id,
    itemKind,
    resolvedBy: event.kind === 'sent' ? 'sent' : 'answer',
    at: event.at,
    detail: String(event.detail || '')
  }
}

function ticketStatusEvidence(id: string, row: unknown[], status: string, fallbackAt: number): ResolvedItem {
  const updated = Date.parse(String(row[4] || ''))
  const provider = String(row[6] || '')
  const label = /^OP\d+$/.test(id) ? `OpenProject #${id.slice(2)}` : `${provider || 'Tracker'} ${id}`
  return {
    id,
    itemKind: 'blocker',
    resolvedBy: 'ticket-status',
    at: Number.isFinite(updated) ? updated : fallbackAt,
    detail: `${label} status is now "${status || 'unknown'}"`
  }
}

/**
 * Compute the project's active blockers from the ledger and the cached ticket index.
 *
 * - An id with a `block` ledger event is governed by the ledger alone: it is resolved
 *   only by an `answer` for that exact id recorded after its latest `block`.
 * - A ticket-derived id (no `block` event) is active while its cached status matches
 *   hold/block and it has no `answer`; once the status moves on it is resolved.
 */
export function computeBlockerState(
  events: LedgerEvent[],
  ticketIndex: TicketIndex,
  project: string,
  indexUpdatedAt = 0
): BlockerState {
  const es = events.filter((e) => e.project === project)
  const lastBlock = lastEventIndexById(es, 'block')
  const lastAnswer = lastEventIndexById(es, 'answer')
  const active = new Set<string>()
  const evidence: Record<string, ResolvedItem> = {}

  for (const [id, blockIdx] of lastBlock) {
    const answerIdx = lastAnswer.get(id)
    if (answerIdx !== undefined && answerIdx > blockIdx) {
      evidence[id] = ledgerEvidence(es[answerIdx], id, 'blocker')
    } else {
      active.add(id)
    }
  }

  for (const [key, row] of Object.entries(ticketIndex)) {
    if (!Array.isArray(row) || !opScopeMatchesProject(String(row[0] || ''), project)) continue
    const id = ticketKeyToId(key)
    if (lastBlock.has(id)) continue
    const status = String(row[2] || '')
    const answerIdx = lastAnswer.get(id)
    if (!HOLD_STATUS_RE.test(status)) {
      evidence[id] = ticketStatusEvidence(id, row, status, indexUpdatedAt)
    } else if (answerIdx !== undefined) {
      evidence[id] = ledgerEvidence(es[answerIdx], id, 'blocker')
    } else {
      active.add(id)
    }
  }

  return {
    active: Array.from(active).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    evidence
  }
}

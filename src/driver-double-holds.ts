/**
 * Whether a session Orca lists twice is held, and with it its worktree (docs/session-driver.md section 3).
 * Its rows disagree, so a pause or an owner question may be stored under a name that only one of them has.
 */
import { agentWorktree, holdFact, terminalOf, type HoldSources } from './driver-facts'
import type { DoubleHold, DoubleListing } from './driver-listed-twice'
import { LOCAL_HOST, canonicalPath } from './driver-place'
import type { SessionIdentity } from './driver-types'

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined)

/** A session listed twice, with every worktree and under every name one of its rows has. */
export interface DoubleSession {
  places: readonly string[]
  names: readonly SessionIdentity[]
}

/** What holds a session listed twice in this worktree. A pause or question under any of its names counts, since which row is right is not known. */
export function doubleHold(doubles: readonly DoubleSession[], place: string, holds: HoldSources | null, remembered?: HoldSources): DoubleHold | undefined {
  const names = doubles.filter((d) => d.places.includes(place)).flatMap((d) => d.names)
  if (names.length === 0) return undefined
  const sources = holds ?? remembered
  const facts = sources ? names.map((name) => holdFact(name, sources)) : []
  if (facts.some((h) => h.agentPaused)) return 'paused'
  if (facts.some((h) => h.ownerQuestionOpen)) return 'owner-question'
  return holds ? undefined : 'not-known'
}

/** Every worktree one of the rows of a session listed twice names. */
export function placesOf(rows: ReadonlyArray<{ row: unknown; terminal: unknown }>): string[] {
  const worktrees = rows.flatMap(({ row, terminal }) => [agentWorktree(row, terminal), agentWorktree(row, undefined)]).filter((w): w is string => w !== undefined)
  return [...new Set(worktrees.map(canonicalPath))]
}

/** A session listed twice under each terminal and pane its rows name, and by its ID alone: a hold can be stored under any of them. */
export function doubleSessions(doubles: readonly DoubleListing[], terminals: readonly unknown[]): DoubleSession[] {
  return doubles.flatMap(({ agent, rows }) => {
    const sessionId = field(agent, 'orcaSessionId')
    if ((field(agent, 'hostId') ?? LOCAL_HOST) !== LOCAL_HOST || typeof sessionId !== 'string') return []
    const seen = rows.map((row) => ({ row, terminal: terminalOf(row, terminals) }))
    const base: SessionIdentity = { key: `${LOCAL_HOST}:${sessionId}`, host: LOCAL_HOST, sessionId, kind: 'terminal', project: '', worktreePath: '' }
    const names = seen.flatMap(({ row, terminal }) => {
      const paneKey = field(row, 'paneKey')
      const pane = typeof paneKey === 'string' ? { paneKey } : {}
      return [field(terminal, 'handle'), field(row, 'terminalHandle')].map((handle): SessionIdentity => ({ ...base, ...pane, ...(typeof handle === 'string' ? { handle } : {}) }))
    })
    return [{ places: placesOf(seen), names: [base, ...names] }]
  })
}

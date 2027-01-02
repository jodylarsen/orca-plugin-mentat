/**
 * Who started a session, from what Orca recorded. Orca records no provenance on a session: an
 * `agent launch` session looks like a hand-started one in `agent list`, `terminal list` and
 * `terminal show` (tested 2027-01-01). The one recorded fact is the `lineage.origin` of the
 * worktree, `cli`, `orchestration` or `manual`. A session counts as agent-launched only in a
 * worktree whose lineage says the CLI or orchestration made it. Everything else, a main checkout,
 * a manual worktree, a missing or unreadable record, is hand-started.
 */
import { canonicalPath } from './driver-place'

export type Provenance = 'agent' | 'hand'
/** Worktree path (canonical) to the `origin` Orca recorded. */
export type WorktreeOrigins = ReadonlyMap<string, string>

const AGENT_ORIGINS: ReadonlySet<string> = new Set(['cli', 'orchestration'])

/** The rows of `orca worktree list` as a map from path to origin. A row without a readable origin is recorded as 'unreadable', rows that disagree as 'conflict'; neither counts as agent-launched. */
export function readWorktreeOrigins(rows: readonly unknown[]): WorktreeOrigins {
  const origins = new Map<string, string>()
  if (!Array.isArray(rows)) return origins
  const mains = new Set<string>()
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const { path, lineage, isMainWorktree } = row as { path?: unknown; lineage?: unknown; isMainWorktree?: unknown }
    // A main checkout is nobody's launch, whatever its record says.
    if (isMainWorktree === true) {
      if (typeof path === 'string' && path) mains.add(canonicalPath(path))
      continue
    }
    const origin = lineage !== null && typeof lineage === 'object' ? (lineage as { origin?: unknown }).origin : undefined
    if (typeof path === 'string' && path) {
      const place = canonicalPath(path)
      const known = typeof origin === 'string' ? origin : 'unreadable'
      const before = origins.get(place)
      // Two rows that disagree, one of them with no readable origin included, are no recorded fact: the order of the list must not decide.
      origins.set(place, before !== undefined && before !== known ? 'conflict' : known)
    }
  }
  for (const main of mains) origins.delete(main)
  return origins
}

/** `null` origins: the list could not be read. */
export function provenanceOfWorktree(origins: WorktreeOrigins | null, worktreePath: string): Provenance {
  const origin = origins?.get(canonicalPath(worktreePath))
  return origin !== undefined && AGENT_ORIGINS.has(origin) ? 'agent' : 'hand'
}

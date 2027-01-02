/** Who started a session: a fact Orca recorded, never a guess (docs/session-driver.md, closing finished sessions). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { provenanceOfWorktree, readWorktreeOrigins } from './session-provenance'

// The shape `orca worktree list --json` returned on 2027-01-01 (Orca 1.4.324), cut to what matters.
const ROWS = [
  { id: 'r::/w/main', path: '/w/main', isMainWorktree: true, lineage: null },
  { id: 'r::/w/cli', path: '/w/cli', isMainWorktree: false, lineage: { origin: 'cli', capture: { source: 'env-workspace', confidence: 'inferred' }, createdByTerminalHandle: 'term_x' } },
  { id: 'r::/w/orch', path: '/w/orch', lineage: { origin: 'orchestration', taskId: 't1' } },
  { id: 'r::/w/mixed', path: '/w/mixed', isMainWorktree: true, lineage: { origin: 'cli' } },
  { id: 'r::/w/twice', path: '/w/twice', lineage: { origin: 'cli' } },
  { id: 'r::/w/twice', path: '/w/twice', isMainWorktree: true },
  { id: 'r::/w/order', path: '/w/order', lineage: { origin: 'manual' } },
  { id: 'r::/w/order', path: '/w/order', lineage: { origin: 'cli' } },
  { id: 'r::/w/order2', path: '/w/order2', lineage: { origin: 'cli' } },
  { id: 'r::/w/order2', path: '/w/order2', lineage: { origin: 'manual' } },
  { id: 'r::/w/blank', path: '/w/blank', lineage: { origin: 'cli' } },
  { id: 'r::/w/blank', path: '/w/blank', lineage: null },
  { id: 'r::/w/blank2', path: '/w/blank2', lineage: null },
  { id: 'r::/w/blank2', path: '/w/blank2', lineage: { origin: 'cli' } },
  { id: 'r::/w/manual', path: '/w/manual', lineage: { origin: 'manual' } },
  { id: 'r::/w/odd', path: '/w/odd', lineage: { origin: 'something-new' } }
]

describe('provenanceOfWorktree', () => {
  const origins = readWorktreeOrigins(ROWS)
  it('a worktree the CLI or orchestration made holds agent-launched sessions', () => {
    assert.equal(provenanceOfWorktree(origins, '/w/cli'), 'agent')
    assert.equal(provenanceOfWorktree(origins, '/w/orch'), 'agent')
  })
  it('a manual worktree, a main checkout, an unknown origin and an unlisted path are hand-started', () => {
    for (const place of ['/w/order2', '/w/blank', '/w/blank2', '/w/order', '/w/twice', '/w/mixed', '/w/manual', '/w/main', '/w/odd', '/w/unlisted']) assert.equal(provenanceOfWorktree(origins, place), 'hand', place)
  })
  it('an unreadable list is hand-started for every path', () => {
    assert.equal(provenanceOfWorktree(null, '/w/cli'), 'hand')
    assert.equal(readWorktreeOrigins('nonsense' as unknown as unknown[]).size, 0)
  })
})

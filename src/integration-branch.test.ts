/**
 * "Merged" is judged against the branch a pull request really went into (`develop` in a repository
 * whose default branch is `main`), and a squash or rebase merge counts by the merged head.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MERGED, POLICY, decide, facts, git, pr } from './session-driver-fixtures'

const OTHER = 'f'.repeat(40)
const intoDevelop = pr({ merged: true, closed: true, base: 'develop' })

describe('session driver: a merge into an integration branch', () => {
  it('runs the exit routine for a pull request merged into develop at the local tip', () => {
    const { decision, record } = decide({ facts: facts({ pr: intoDevelop }) })
    assert.equal(record.work?.base, 'develop')
    assert.equal(decision.rule, 'exit-routine')
  })

  it('keeps the base on the next pass, and when the forge cannot be read', () => {
    const first = decide({ facts: facts({ pr: intoDevelop }) })
    for (const over of [{ pr: intoDevelop }, { pr: null, prSource: 'error' as const }]) {
      const next = decide({ record: first.record, facts: facts(over) })
      assert.equal(next.record.work?.base, 'develop')
      assert.equal(next.record.work?.rev, first.record.work?.rev)
    }
  })

  it('does not run it when the branch has a commit the merged head did not carry', () => {
    const { decision, record } = decide({ facts: facts({ git: git({ tip: OTHER }), pr: intoDevelop }) })
    assert.equal(record.work?.base, 'main')
    assert.notEqual(decision.rule, 'exit-routine')
  })

  it('does not take a merge into a stack parent, and keeps a base the project rules name', () => {
    const parent = decide({ facts: facts({ pr: pr({ merged: true, closed: true, base: 'fix-parent' }) }) })
    assert.notEqual(parent.decision.rule, 'exit-routine')
    const named = decide({ facts: facts({ pr: intoDevelop }), policy: { ...POLICY, base: 'main' } })
    assert.equal(named.record.work?.base, 'main')
    assert.notEqual(named.decision.rule, 'exit-routine')
  })

  it('is unchanged for a merge into the default branch', () => {
    assert.equal(decide({ facts: MERGED }).record.work?.base, 'main')
    assert.equal(decide({ facts: MERGED }).decision.rule, 'exit-routine')
  })
})

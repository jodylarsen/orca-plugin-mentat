/**
 * "Merged" is judged against the branch a pull request really went into (`develop` in a repository
 * whose default branch is `main`), and a squash or rebase merge counts by the merged head.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MERGED, POLICY, decide, facts, git, pr, withKinds } from './session-driver-fixtures'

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

describe('session driver: following a merge is not for good', () => {
  const merged = decide({ facts: facts({ pr: intoDevelop }) })

  it('goes back to the default base when the branch gets a commit after the merge', () => {
    const next = decide({ record: merged.record, facts: facts({ git: git({ tip: OTHER }), pr: intoDevelop }) })
    assert.equal(next.record.work?.base, 'main')
  })

  it('leaves the base of work with criteria of the owner', () => {
    const own = decide({ ...withKinds(['pushed', 'pr-merged']), facts: facts() })
    const next = decide({ record: own.record, facts: facts({ pr: intoDevelop }) })
    assert.equal(next.record.work?.base, 'main')
  })

  it('goes back also when the owner changed the criteria after the merge', () => {
    const owned = decide({ ...withKinds(['pushed', 'pr-merged']), record: merged.record, facts: facts({ pr: intoDevelop }) })
    assert.equal(owned.record.work?.base, 'develop')
    const next = decide({ record: owned.record, facts: facts({ git: git({ tip: OTHER }), pr: intoDevelop }) })
    assert.equal(next.record.work?.base, 'main')
  })
})

describe('session driver: an unknown or changed default branch', () => {
  it('follows no merge while the default branch is not known', () => {
    const { record } = decide({ facts: facts({ git: git({ base: null, baseRef: null }), pr: intoDevelop }) })
    assert.notEqual(record.work?.base, 'develop')
    const known = decide({ facts: facts({ pr: intoDevelop }) })
    const lost = decide({ record: known.record, facts: facts({ git: git({ base: null, baseRef: null }), pr: intoDevelop }) })
    assert.equal(lost.record.work?.base, 'main')
  })

  it('remembers the base to go back to when the default branch changes', () => {
    const merged = decide({ facts: facts({ pr: intoDevelop }) })
    const renamed = decide({ record: merged.record, facts: facts({ git: git({ base: 'master', baseRef: 'origin/master' }), pr: intoDevelop }) })
    assert.deepEqual([renamed.record.work?.base, renamed.record.work?.followedFrom], ['develop', 'master'])
  })

  it('goes back in the same pass that sets criteria of the owner on a newer commit', () => {
    const merged = decide({ facts: facts({ pr: intoDevelop }) })
    const next = decide({ ...withKinds(['pushed', 'pr-merged']), record: merged.record, facts: facts({ git: git({ tip: OTHER }), pr: intoDevelop }) })
    assert.equal(next.record.work?.base, 'main')
  })
})

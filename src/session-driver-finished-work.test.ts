/**
 * Finished work is reported as done (Jody, 2027-01-01). The cases are from the driver journal: a pull request closed
 * without a merge whose commits are on the integration branch (agentic-dev #48, #50, #56, #62, merged through #100),
 * a session whose worktree was removed after its pull request merged ("git is not run: the folder ... cannot be
 * read"), and a pull request into `develop` in a repository that integrates there (#63, #108, #306).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MERGED, MIN, NOW, REVIEWED, decide, facts, git, pr, withKinds } from './session-driver-fixtures'

const run = (over: Parameters<typeof facts>[0], input = {}) => decide({ ...withKinds(REVIEWED), facts: facts(over), ...input })
const shape = (d: ReturnType<typeof decide>) => [d.decision.state, d.decision.rule]
/** What work that was merged through its own pull request gets. */
const FINISHED = shape(decide({ ...withKinds(REVIEWED), facts: MERGED }))

describe('a pull request closed without a merge whose work is on the base', () => {
  it('is done when the tip is in the base, wherever the merge came from', () => {
    const d = run({ pr: pr({ closed: true }), git: git({ mergedIntoBase: true, aheadOfBase: 0 }) })
    assert.deepEqual(shape(d), FINISHED)
    assert.equal(d.decision.actions.some((a) => a.kind === 'escalate'), false)
    assert.deepEqual(d.decision.alarms, [])
  })
  it('is done when the content is in the base although the tip is not (a squash or a cherry-pick)', () => {
    const d = run({ pr: pr({ closed: true }), git: git({ mergedIntoBase: false, contentInBase: true }) })
    assert.deepEqual(shape(d), FINISHED)
  })
  it('is never a merge without checks: it raises no merged-unverified', () => {
    const d = run({ pr: pr({ closed: true }), git: git({ mergedIntoBase: true, aheadOfBase: 0 }), review: 'none' })
    assert.deepEqual(d.decision.alarms, [])
  })
  it('is still blocked when the work is not on the base, or the base was not compared', () => {
    for (const over of [{ mergedIntoBase: false }, { mergedIntoBase: null }]) {
      const d = run({ pr: pr({ closed: true }), git: git(over) })
      assert.deepEqual(shape(d), ['blocked', 'pr-closed'], JSON.stringify(over))
    }
  })
  it('is still blocked when the closed pull request is not at the tip (the branch was reset to the base)', () => {
    const d = run({ pr: pr({ closed: true, head: 'f'.repeat(40) }), git: git({ mergedIntoBase: true, aheadOfBase: 0 }) })
    assert.notEqual(d.decision.state, 'done')
  })
  it('is not done, and no fix is asked for a closed pull request, while its CI failed', () => {
    const d = run({ pr: pr({ closed: true, ci: 'failure' }), git: git({ mergedIntoBase: false, contentInBase: true }) })
    assert.notEqual(d.decision.state, 'done')
    assert.ok(!d.decision.actions.some((a) => a.kind === 'nudge'))
  })
  it('is still blocked when the closed pull request went into another branch than the base', () => {
    const d = run({ pr: pr({ closed: true, base: 'parent' }), git: git({ mergedIntoBase: true, aheadOfBase: 0 }) })
    assert.notEqual(d.decision.state, 'done')
  })
})

describe('a session whose worktree was removed after its pull request merged', () => {
  const unreadable = 'git is not run: the folder /work/tree cannot be read'
  const after = { git: null, gitProblem: unreadable, pr: null, prSource: 'error' as const, folderGone: true as const }
  it('is done, not unknown, when the last pass found the work merged', () => {
    const before = decide({ ...withKinds(REVIEWED), facts: MERGED })
    const d = decide({ ...withKinds(REVIEWED), record: before.record, facts: facts(after), now: NOW + 10 * MIN })
    assert.deepEqual(shape(d), ['done', 'done'])
  })
  it('is quiet, not unknown, for work that was not finished when Orca no longer lists the worktree either', () => {
    const open = decide({ ...withKinds(REVIEWED), facts: facts({}) })
    const d = decide({ ...withKinds(REVIEWED), record: open.record, facts: facts({ ...after, worktreeUnlisted: true as const }), now: NOW + 10 * MIN })
    assert.deepEqual(shape(d), ['unmanaged', 'no-work'])
    assert.deepEqual(d.decision.alarms, [])
    assert.equal(d.decision.actions.length, 0)
  })
  it('stays unknown when the folder is there and git could not be read, and when the work was not finished', () => {
    const before = decide({ ...withKinds(REVIEWED), facts: MERGED })
    const { folderGone: _gone, ...there } = after
    assert.equal(decide({ ...withKinds(REVIEWED), record: before.record, facts: facts(there), now: NOW + 10 * MIN }).decision.rule, 'facts-unknown')
    const open = decide({ ...withKinds(REVIEWED), facts: facts({}) })
    assert.equal(decide({ ...withKinds(REVIEWED), record: open.record, facts: facts(after), now: NOW + 10 * MIN }).decision.rule, 'facts-unknown')
  })
})

describe('a pull request into the branch the repository integrates on', () => {
  it('is no base mismatch when the work was cut from develop, open or merged', () => {
    for (const over of [{}, { merged: true, closed: true }]) {
      const d = run({ pr: pr({ base: 'develop', ...over }), git: git({ integrationBranch: 'develop' }) })
      assert.notEqual(d.decision.rule, 'pr-base-mismatch', JSON.stringify(over))
      assert.deepEqual(d.decision.alarms.filter((a) => a.kind === 'pr-base-mismatch'), [])
    }
  })
  it('is still a mismatch for develop when the repository does not integrate there, and for any other base', () => {
    assert.equal(run({ pr: pr({ base: 'develop' }), git: git() }).decision.rule, 'pr-base-mismatch')
    assert.equal(run({ pr: pr({ base: 'parent' }), git: git({ integrationBranch: 'develop' }) }).decision.rule, 'pr-base-mismatch')
  })
})

describe('a branch with no pull request whose work is in the branch the repository integrates on', () => {
  it('is not asked to open a pull request into the base', () => {
    const d = run({ pr: 'none', git: git({ mergedIntoBase: false, contentInIntegration: true, integrationBranch: 'develop' }) })
    assert.notEqual(d.decision.rule, 'open-pr')
    assert.notEqual(d.decision.state, 'needs_pr')
  })
  it('is still asked when the branch has no pull request and was only cut at the tip of the integration branch', () => {
    const d = run({ pr: 'none', git: git({ mergedIntoBase: false, contentInIntegration: true, atIntegrationTip: true, integrationBranch: 'develop' }) })
    assert.equal(d.decision.rule, 'open-pr')
  })
  it('covers a merge into develop whose head moved on only when develop has the tip', () => {
    const moved = pr({ merged: true, closed: true, base: 'develop', head: 'f'.repeat(40) })
    const yes = run({ pr: moved, git: git({ mergedIntoBase: false, contentInIntegration: true, integrationBranch: 'develop' }) })
    const no = run({ pr: moved, git: git({ mergedIntoBase: false, integrationBranch: 'develop' }) })
    assert.equal(yes.decision.state, 'merged')
    assert.notEqual(no.decision.state, 'merged')
  })
  it('is still asked when the work is not there', () => {
    assert.equal(run({ pr: 'none', git: git({ mergedIntoBase: false, integrationBranch: 'develop' }) }).decision.rule, 'open-pr')
    assert.equal(run({ pr: 'none', git: git({ mergedIntoBase: false, contentInBase: true, integrationBranch: 'develop' }) }).decision.rule, 'open-pr')
  })
})

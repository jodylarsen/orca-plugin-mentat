/** The owner's merge rules (~/AGENTS.md) in the session driver: findings that no longer block are not a fault. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ReviewFact, ReviewStanding } from './driver-types'
import { MERGED, REVIEWED, decide, facts, review, withKinds } from './session-driver-fixtures'

const findings = (standing: ReviewStanding | undefined, over: Partial<ReviewFact> = {}): ReviewFact => review({ verdict: 'findings', round: 3, ...(standing ? { standing } : {}), ...over })
const delta = (blocks: boolean, deltaNumber: number): ReviewFact =>
  findings({ stage: 'delta', blocks, deltaNumber, deltaCap: 5 }, { scope: 'delta', basis: 'delta-chain' })
const run = (r: ReviewFact, over = {}) => decide({ ...withKinds(REVIEWED), facts: facts({ review: r }), ...over })
const shape = (d: ReturnType<typeof decide>) => [d.decision.state, d.decision.rule, d.decision.actions.map((a) => a.kind)]

describe('findings that no longer block', () => {
  it('leaves whole round 3 without Critical or High ready to merge, with no fix nudge and no round cap', () => {
    const d = run(findings({ stage: 'at-cap', blocks: false }))
    assert.equal(d.decision.state, 'merge_ready')
    assert.ok(!['fix-review', 'round-cap'].includes(d.decision.rule))
    assert.equal(d.decision.actions.some((a) => a.kind === 'escalate'), false)
  })
  it('leaves a delta review without a blocking finding ready to merge', () => {
    assert.equal(run(delta(false, 2)).decision.state, 'merge_ready')
  })
  it('does not take a delta that no whole rounds lead up to', () => {
    const r = findings({ stage: 'delta', blocks: false, deltaNumber: 1, deltaCap: 5 }, { scope: 'delta', basis: 'delta-unanchored' })
    assert.notEqual(run(r).decision.state, 'merge_ready')
  })
  it('still asks for a fix of a round before the cap, and of findings whose severity was not read', () => {
    assert.equal(run(findings({ stage: 'before-cap', blocks: true }, { round: 1 })).decision.rule, 'fix-review')
    assert.equal(run(findings(undefined, { round: 1 })).decision.rule, 'fix-review')
    assert.equal(run(findings(undefined)).decision.rule, 'round-cap')
  })
  it('asks for a fix, not a cap, after round 3 or a delta with a blocking finding while delta reviews are left', () => {
    assert.equal(run(findings({ stage: 'at-cap', blocks: true })).decision.rule, 'fix-review')
    assert.equal(run(delta(true, 4)).decision.rule, 'fix-review')
  })
  it('puts delta review 5 with a blocking finding to the owner, naming the question, and sends no fix nudge', () => {
    const d = run(delta(true, 5))
    assert.deepEqual([d.decision.state, d.decision.rule], ['needs_owner', 'delta-cap'])
    assert.match(d.decision.reason, /delta review 5 of 5/i)
    assert.match(d.decision.reason, /merge and file|fix it and review once more|hold/i)
    assert.equal(d.decision.actions.some((a) => a.kind === 'nudge'), false)
    assert.ok(d.decision.actions.some((a) => a.kind === 'escalate'))
  })
  it('raises no merged-unverified for a merge that followed these rules, and does for one that did not', () => {
    const merged = (r: ReviewFact) => run(r, { facts: { ...MERGED, review: r } })
    const kinds = (r: ReviewFact) => merged(r).decision.alarms.map((a) => a.kind)
    assert.deepEqual([merged(findings({ stage: 'at-cap', blocks: false })).decision.rule, kinds(findings({ stage: 'at-cap', blocks: false }))], ['exit-routine', []])
    assert.deepEqual(kinds(findings(undefined)), ['merged-unverified'])
    assert.deepEqual(kinds(delta(true, 5)), ['merged-unverified'])
  })
  it('counts no head whose findings stand as a failed round', () => {
    const d = run(findings({ stage: 'at-cap', blocks: false }))
    assert.equal(d.record.failedReviewHeads, undefined)
  })
})

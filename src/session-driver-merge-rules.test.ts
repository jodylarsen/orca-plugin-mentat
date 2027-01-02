/** The owner's merge rules (~/AGENTS.md) in the session driver: findings that no longer block are not a fault. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ReviewFact, ReviewStanding } from './driver-types'
import { MERGED, MIN, NOW, REVIEWED, decide, facts, gates, git, pr, review, withKinds } from './session-driver-fixtures'

const HOUR = 60 * MIN
const CAPS = { wholeCap: 3, deltaCap: 5 }
const findings = (standing: Omit<ReviewStanding, 'wholeCap' | 'deltaCap'> | undefined, over: Partial<ReviewFact> = {}): ReviewFact => review({ verdict: 'findings', round: 3, ...(standing ? { standing: { ...standing, ...CAPS } } : {}), ...over })
const delta = (blocks: boolean, deltaNumber: number): ReviewFact =>
  findings({ stage: 'delta', blocks, deltaNumber }, { scope: 'delta', basis: 'delta-chain' })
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
    const r = findings({ stage: 'delta', blocks: false, deltaNumber: 1 }, { scope: 'delta', basis: 'delta-unanchored' })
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
    const d = run({ ...delta(true, 5), standing: { stage: 'delta', blocks: true, deltaNumber: 5, wholeCap: 3, deltaCap: 5, finding: '[High] `a.ts:12` — lost' } })
    assert.deepEqual([d.decision.state, d.decision.rule], ['needs_owner', 'delta-cap'])
    assert.match(d.decision.reason, /delta review 5 of 5/i)
    assert.match(d.decision.reason, /merge and file|fix it and review once more|hold/i)
    assert.match(d.decision.reason, /a\.ts:12.* lost/)
    assert.match(d.decision.reason, /shipped program/)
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
  it('does not put an unanchored delta at the cap to the owner', () => {
    const r = findings({ stage: 'delta', blocks: true, deltaNumber: 5 }, { scope: 'delta', basis: 'delta-unanchored' })
    assert.notEqual(run(r).decision.rule, 'delta-cap')
  })
  it('bounds the whole rounds after the last one, so that fix after fix does not go on for ever', () => {
    const heads = Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(40))
    let record = null as ReturnType<typeof decide>['record'] | null
    const rules = heads.map((head, i) => {
      const r = findings({ stage: 'at-cap', blocks: true }, { head, round: 3 + i })
      const d = decide({ ...withKinds(REVIEWED), record, now: NOW + i * 4 * HOUR, facts: facts({ review: r, git: git({ tip: head }), pr: pr({ head }), gates: gates({ tip: head }) }) })
      record = d.record
      return d.decision.rule
    })
    assert.deepEqual(rules, ['fix-review', 'fix-review', 'fix-review', 'fix-review', 'fix-review', 'fix-review', 'fix-review', 'round-cap'])
  })
  it('does not put a fully answered round before the cap to the round cap because earlier heads timed out', () => {
    const heads = Array.from({ length: 4 }, (_, i) => String(i + 1).repeat(40))
    let record = null as ReturnType<typeof decide>['record'] | null
    const rules = heads.map((head, i) => {
      const r = findings({ stage: 'before-cap', blocks: true }, { head, round: i + 1 })
      const d = decide({ ...withKinds(REVIEWED), record, now: NOW + i * 4 * HOUR, facts: facts({ review: r, git: git({ tip: head }), pr: pr({ head }), gates: gates({ tip: head }) }) })
      record = d.record
      return d.decision.rule
    })
    assert.deepEqual(rules, ['fix-review', 'fix-review', 'fix-review', 'fix-review'])
  })
  it('asks for a whole review, not a fix, for findings of an unanchored delta that do not block', () => {
    const r = findings({ stage: 'delta', blocks: false, deltaNumber: 1 }, { scope: 'delta', basis: 'delta-unanchored' })
    const d = run(r)
    assert.deepEqual([d.decision.rule, d.decision.state], ['run-review', 'review_due'])
  })
  it('does not cap a before-cap verdict by the tool\'s own round count, which also counts rounds nobody answered', () => {
    const r = findings({ stage: 'before-cap', blocks: true }, { round: 3 })
    assert.equal(run(r).decision.rule, 'fix-review')
  })
  it('counts no head whose findings stand as a failed round', () => {
    const d = run(findings({ stage: 'at-cap', blocks: false }))
    assert.equal(d.record.failedReviewHeads, undefined)
  })
})

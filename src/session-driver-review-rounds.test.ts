/** The review cap of the session driver counts every head whose review has findings, delta reviews too (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { driverPaths, readRecord, recordProblem, writeRecord } from './driver-store'
import type { DriverRecord, ReviewFact, SessionFacts } from './driver-types'
import { applyOwnerAction, initialRecord, sessionView, transferWork, withOwnerReset } from './session-driver'
import { MIN, NOW, REVIEWED, decide, facts, gates, git, identity, pr, review, sha, withKinds } from './session-driver-fixtures'

const HOUR = 60 * MIN
const HEADS = ['1', '2', '3', '4', '5'].map(sha)
/** The work at one head, with a verdict for exactly that head. */
const at = (head: string, over: Partial<ReviewFact>, more: Partial<SessionFacts> = {}): SessionFacts =>
  facts({ git: git({ tip: head }), pr: pr({ head }), gates: gates({ tip: head }), review: review({ head, ...over }), ...more })
const whole: Partial<ReviewFact> = { verdict: 'findings', round: 1 }
const delta: Partial<ReviewFact> = { verdict: 'findings', round: 1, scope: 'delta', basis: 'delta-chain' }
const pass = (record: DriverRecord | null, f: SessionFacts, hours = 0) => decide({ ...withKinds(REVIEWED), record, facts: f, now: NOW + hours * HOUR })
/** One pass for each, four hours apart. */
const play = (list: readonly SessionFacts[], record: DriverRecord | null = null) =>
  list.reduce<ReturnType<typeof pass>>((last, f, i) => pass(last.record, f, i * 4), { record } as ReturnType<typeof pass>)
const capped = () => play([at(HEADS[0], whole), at(HEADS[1], delta), at(HEADS[2], delta)])

describe('the review cap', () => {
  it('is reached by one whole and two delta reviews with findings on three heads', () => {
    const two = play([at(HEADS[0], whole), at(HEADS[1], delta)])
    assert.deepEqual([two.decision.state, two.decision.rule], ['review_findings', 'fix-review'])
    const { decision, record } = capped()
    assert.deepEqual([decision.state, decision.rule, decision.actions.map((a) => a.kind)], ['blocked', 'round-cap', ['escalate']])
    assert.match(decision.reason, /3 heads .*limit 3.* PR #7/)
    assert.deepEqual(record.failedReviewHeads, HEADS.slice(0, 3))
    assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
  })

  it('counts the same head once, and no verdict for another head or of a merged pull request', () => {
    const same = play([at(HEADS[0], whole), at(HEADS[0], delta), at(HEADS[0], whole)])
    assert.deepEqual([same.decision.rule, same.record.failedReviewHeads], ['fix-review', [HEADS[0]]])
    assert.equal(play([at(HEADS[0], { ...whole, head: HEADS[1] })]).record.failedReviewHeads, undefined)
    assert.equal(play([at(HEADS[0], whole, { pr: pr({ head: HEADS[0], merged: true, closed: true }) })]).record.failedReviewHeads, undefined)
  })

  it('takes the round of the review tool when that is larger', () => {
    assert.equal(play([at(HEADS[0], { ...whole, round: 2 }), at(HEADS[1], { ...delta, round: 2 })]).decision.rule, 'fix-review')
    assert.equal(play([at(HEADS[0], { ...whole, round: 3 })]).decision.rule, 'round-cap')
  })

  it('starts again after a clean whole review at a new head, and not after a clean delta or at a head that is counted', () => {
    const before = [at(HEADS[0], whole), at(HEADS[1], delta)]
    const after = (f: SessionFacts) => play([...before, f, at(HEADS[3], delta)]).decision.rule
    assert.equal(after(at(HEADS[2], { round: 2 })), 'fix-review')
    assert.equal(after(at(HEADS[2], { scope: 'delta', basis: 'delta-chain' })), 'round-cap')
    assert.equal(after(at(HEADS[1], { round: 2 })), 'round-cap')
  })

  it('holds until a new head is clean, and the count then starts again', () => {
    const { record } = capped()
    const next = pass(record, at(HEADS[3], delta), 20)
    assert.deepEqual([next.decision.rule, next.decision.actions.map((a) => a.kind)], ['round-cap', ['escalate']], 'no message at the new head')
    const past = pass(next.record, at(HEADS[4], { scope: 'delta', basis: 'delta-chain' }), 24)
    assert.deepEqual([past.decision.state, past.record.roundCap, past.record.failedReviewHeads], ['merge_ready', undefined, undefined])
  })

  it('can be lifted by the owner where the driver counted the rounds, not the review tool', () => {
    const { record } = capped()
    assert.deepEqual(record.holds, ['cap'])
    const reset = applyOwnerAction(record, sessionView(record), { kind: 'reset', hold: 'cap' }, NOW + 9 * HOUR)
    assert.ok(reset.ok)
    assert.equal(reset.record.failedReviewHeads, undefined)
    assert.equal(pass(reset.record, at(HEADS[2], delta), 13).decision.rule, 'fix-review')
    assert.deepEqual(withOwnerReset(record, NOW, 'uncertain').failedReviewHeads, HEADS.slice(0, 3))
  })
})

describe('the fix rounds of the next pull request of the branch', () => {
  /** The same as `at`, in pull request 8. */
  const next = (head: string, over: Partial<ReviewFact>, ci: 'success' | 'failure' = 'success'): SessionFacts => at(head, over, { pr: pr({ number: 8, head, ci }) })
  const cleanDelta: Partial<ReviewFact> = { scope: 'delta', basis: 'delta-chain' }
  const merged = at(HEADS[2], cleanDelta, { pr: pr({ head: HEADS[2], merged: true, closed: true }) })
  const redAt = (head: string): SessionFacts => at(head, {}, { pr: pr({ head, ci: 'failure' }) })

  const closed = (head: string): SessionFacts => at(head, whole, { pr: pr({ head, closed: true }) })
  const silent = (head: string): SessionFacts => facts({ git: git({ tip: head }), pr: null, prSource: 'error', review: null })

  it('start again once the one before was merged', () => {
    const { decision, record } = play([at(HEADS[0], whole), at(HEADS[1], delta), at(HEADS[2], cleanDelta), merged, next(HEADS[3], whole)])
    assert.deepEqual([decision.state, decision.rule, decision.actions.map((a) => a.kind)], ['review_findings', 'fix-review', ['nudge']])
    assert.deepEqual(record.failedReviewHeads, [HEADS[3]])
    assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
    const ci = play([redAt(HEADS[0]), redAt(HEADS[1]), merged, next(HEADS[3], {}, 'failure')])
    assert.deepEqual([ci.decision.rule, ci.record.failedCiHeads], ['fix-ci', [HEADS[3]]])
  })

  it('start again past a cap when the owner merged the work all the same', () => {
    const { decision, record } = play([merged, next(HEADS[3], whole)], capped().record)
    assert.deepEqual([decision.rule, record.roundCap, record.failedReviewHeads], ['fix-review', undefined, [HEADS[3]]])
  })

  for (const [how, between] of [['closed without a merge', closed(HEADS[1])], ['not read', silent(HEADS[1])]] as const) {
    it(`go on when the one before was ${how}, and its cap stands`, () => {
      const review = play([at(HEADS[0], whole), at(HEADS[1], delta), between, next(HEADS[2], whole)])
      assert.deepEqual([review.decision.rule, review.record.failedReviewHeads, review.record.roundsPr], ['round-cap', HEADS.slice(0, 3), 8])
      assert.match(review.decision.reason, /The reviews of 3 heads had findings \(limit 3\), the last in PR #8\./)
      const ci = play([redAt(HEADS[0]), redAt(HEADS[1]), between, next(HEADS[2], {}, 'failure')])
      assert.deepEqual([ci.decision.rule, ci.record.failedCiHeads], ['round-cap', HEADS.slice(0, 3)])
      const { decision, record } = play([{ ...between, git: git({ tip: HEADS[2] }) }, next(HEADS[3], whole)], capped().record)
      assert.deepEqual([decision.rule, record.roundCap?.rule, decision.actions.filter((a) => a.kind === 'nudge')], ['round-cap', 'fix-review', []])
    })
  }

  it('go on when the merge was one into another branch, or of an earlier pull request', () => {
    const two = play([at(HEADS[0], whole), at(HEADS[1], delta)]).record
    for (const over of [{ base: 'parent' }, { number: 6 }]) {
      const other = at(HEADS[1], delta, { pr: pr({ head: HEADS[1], merged: true, closed: true, ...over }) })
      assert.equal(play([other, next(HEADS[2], whole)], two).decision.rule, 'round-cap')
    }
  })

  it('start again when the owner resets them', () => {
    const { record } = capped()
    const reset = applyOwnerAction(record, sessionView(record), { kind: 'reset', hold: 'cap' }, NOW + 9 * HOUR)
    assert.ok(reset.ok)
    assert.deepEqual(play([next(HEADS[3], whole)], reset.record).record.failedReviewHeads, [HEADS[3]])
  })

  it('go on on another branch and with another session', () => {
    const two = play([at(HEADS[0], whole), at(HEADS[1], delta), silent(HEADS[1])]).record
    const moved = transferWork(two, initialRecord({ ...identity, key: 'local:s2', sessionId: 's2' }, NOW), two.work!.key, NOW)!.to
    assert.equal(play([next(HEADS[3], whole)], moved).decision.rule, 'round-cap')
    const away = decide({ record: two, facts: facts({ git: git({ branch: 'fix-y' }), pr: 'none', review: 'none' }), now: NOW + 5 * HOUR }).record
    assert.equal(play([next(HEADS[3], whole)], away).decision.rule, 'round-cap')
  })
})

describe('the count of reviews with findings', () => {
  const two = play([at(HEADS[0], whole), at(HEADS[1], delta)]).record

  it('moves with the work to the session that takes it over', () => {
    const other = { ...initialRecord({ ...identity, key: 'local:s2', sessionId: 's2' }, NOW), failedReviewHeads: ['old'] }
    const moved = transferWork(two, other, two.work!.key, NOW)
    assert.deepEqual([moved?.to.failedReviewHeads, moved?.from.failedReviewHeads], [HEADS.slice(0, 2), undefined])
    const back = transferWork(moved!.to, moved!.from, two.work!.key, NOW)
    assert.deepEqual([back?.to.failedReviewHeads, back?.to.pastWork], [HEADS.slice(0, 2), undefined])
  })

  it('stays with its branch while the session is on another one', () => {
    const away = decide({ record: two, facts: facts({ git: git({ branch: 'fix-y' }), pr: 'none', review: 'none' }), now: NOW + 5 * HOUR }).record
    assert.deepEqual([away.failedReviewHeads, away.pastWork?.[0].failedReviewHeads], [undefined, HEADS.slice(0, 2)])
    assert.equal(recordProblem(away), null)
    assert.equal(decide({ record: away, facts: at(HEADS[2], delta), now: NOW + 9 * HOUR }).decision.rule, 'round-cap')
  })

  it('is dropped alone when the stored one cannot be used', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-rounds-'))
    try {
      const paths = driverPaths(dir)
      for (const bad of ['x', [1], Array.from({ length: 1_001 }, () => 'h'), ['x'.repeat(20_001)], null]) {
        const stored = { ...two, failedReviewHeads: bad, pastWork: [{ work: { ...two.work!, key: 'other' }, failedGateTips: [], failedCiHeads: [], failedReviewHeads: bad, leftAt: NOW }] } as unknown as DriverRecord
        fs.rmSync(paths.sessionsDir, { recursive: true, force: true })
        writeRecord(paths, stored, 0)
        const read = readRecord(paths, two.key, NOW)
        assert.equal(read.error, undefined)
        assert.deepEqual([read.record?.failedReviewHeads, read.record?.pastWork?.[0].failedReviewHeads, read.record?.pastWork?.length, read.record?.work?.key], [undefined, undefined, 1, two.work!.key])
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

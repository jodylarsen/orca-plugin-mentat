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
    assert.match(decision.reason, /3 heads of PR #7 .*limit 3/)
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

  for (const [how, between] of [['merged', [at(HEADS[2], cleanDelta), merged]], ['closed', []]] as const) {
    it(`do not count the reviews of the one that was ${how}`, () => {
      const { decision, record } = play([at(HEADS[0], whole), at(HEADS[1], delta), ...between, next(HEADS[3], whole)])
      assert.deepEqual([decision.state, decision.rule, decision.actions.map((a) => a.kind)], ['review_findings', 'fix-review', ['nudge']])
      assert.deepEqual(record.failedReviewHeads, [HEADS[3]])
      assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
    })
  }

  it('do not count the CI failures of the one before', () => {
    const { decision, record } = play([redAt(HEADS[0]), redAt(HEADS[1]), next(HEADS[3], {}, 'failure')])
    assert.deepEqual([decision.rule, record.failedCiHeads], ['fix-ci', [HEADS[3]]])
    assert.equal(play([redAt(HEADS[0]), redAt(HEADS[1]), redAt(HEADS[3])]).decision.rule, 'round-cap', 'control: within one pull request')
  })

  it('are not held by a cap of the one before, and reach their own', () => {
    const first = play([at(HEADS[0], whole), at(HEADS[1], delta), at(HEADS[2], delta), next(HEADS[3], whole)])
    assert.deepEqual([first.decision.rule, first.record.roundCap], ['fix-review', undefined])
    const { decision } = play([next(HEADS[4], delta), next(HEADS[0], delta)], first.record)
    assert.match(decision.reason, /3 heads of PR #8 /)
  })

  it('go on while the pull request is not read, on another branch and with another session', () => {
    const silent = facts({ git: git({ tip: HEADS[1] }), pr: null, prSource: 'error', review: null })
    const two = play([at(HEADS[0], whole), at(HEADS[1], delta), silent]).record
    assert.equal(play([at(HEADS[2], delta)], two).decision.rule, 'round-cap')
    const moved = transferWork(two, initialRecord({ ...identity, key: 'local:s2', sessionId: 's2' }, NOW), two.work!.key, NOW)!.to
    assert.equal(play([next(HEADS[3], whole)], moved).decision.rule, 'fix-review')
    const away = decide({ record: two, facts: facts({ git: git({ branch: 'fix-y' }), pr: 'none', review: 'none' }), now: NOW + 5 * HOUR }).record
    assert.equal(play([next(HEADS[3], whole)], away).decision.rule, 'fix-review')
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

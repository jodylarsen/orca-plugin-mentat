import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recordProblem } from './driver-store'
import type { DriverRecord, SessionFacts } from './driver-types'
import { applyOwnerAction, driverNote, needsDecision, sessionView, transferWork } from './session-driver'
import { MERGED, MIN, NOW, OTHER, REVIEWED, TIP, decide, failure, facts, gates, git, identity, pr, review, session, sha, withKinds } from './session-driver-fixtures'

const TIMING = { now: NOW, stallMinutes: 120 }
/** Merged while a required gate had failed and CI was red. */
const UNCHECKED: SessionFacts = { ...MERGED, pr: pr({ merged: true, closed: true, ci: 'failure' }), gates: gates({ failing: [failure] }) }
const GONE = session({ present: false, reachable: false })
/** The worktree is removed: git and the forge give nothing. */
const REMOVED: SessionFacts = { ...UNCHECKED, session: GONE, git: null, pr: null, prSource: 'error', review: null, reviewSource: 'error', gates: null, worktreeGone: true }

const merges = (record: DriverRecord) => sessionView(record).openMerges ?? []
const listed = (record: DriverRecord): boolean => needsDecision(sessionView(record), TIMING)
const acknowledge = (record: DriverRecord, over: Record<string, unknown> = {}) => {
  const [m] = merges(record)
  return applyOwnerAction(record, { workKey: m?.workKey, workRev: m?.workRev, tip: m?.tip, ...over }, { kind: 'acknowledge' }, NOW)
}
const acknowledged = (record: DriverRecord): DriverRecord => {
  const res = acknowledge(record)
  assert.ok(res.ok)
  return res.record
}

describe('work merged without its checks', () => {
  it('gets no exit routine prompt until the owner acknowledged the merge', () => {
    const first = decide({ facts: UNCHECKED })
    assert.deepEqual([first.decision.state, first.decision.rule, first.decision.actions], ['merged', 'merged-unverified', []])
    assert.match(first.decision.reason, /merged without gates-pass, ci-green/)
    assert.deepEqual(first.decision.alarms.map((a) => a.kind), ['merged-unverified'])
    assert.equal(recordProblem(JSON.parse(JSON.stringify(first.record))), null)
    const later = decide({ record: first.record, facts: UNCHECKED, now: NOW + 10 * MIN })
    assert.deepEqual([later.decision.actions, later.decision.alarms, listed(later.record)], [[], [], true])

    const after = decide({ record: acknowledged(later.record), facts: UNCHECKED, now: NOW + 11 * MIN })
    assert.deepEqual([after.decision.rule, after.decision.actions[0]?.kind, listed(after.record)], ['exit-routine', 'nudge', false])
    assert.deepEqual(sessionView(after.record).unverified, ['gates-pass', 'ci-green'], 'the row still says so')
  })

  it('names the pull request, the branch and the checks, for the panel and the supervisor', () => {
    const { record } = decide({ facts: UNCHECKED })
    const [m] = merges(record)
    assert.deepEqual(m, { workKey: record.work?.key, workRev: 0, branch: 'fix-x', pr: 7, tip: TIP, unverified: ['gates-pass', 'ci-green'] })
    assert.match(driverNote([sessionView(record)], TIMING), /> merged without: gates-pass, ci-green \(PR #7 of fix-x\)/)
  })

  it('needs no acknowledgement once the checks are seen to be met', () => {
    const { record } = decide({ facts: UNCHECKED })
    const next = decide({ record, facts: MERGED })
    assert.deepEqual([next.decision.rule, merges(next.record), next.record.work?.uncheckedMerge], ['exit-routine', [], undefined])
  })

  it('stays on the list when the session closes and when its worktree is removed', () => {
    const open = decide({ facts: UNCHECKED }).record
    const closed = decide({ record: open, facts: { ...UNCHECKED, session: GONE }, now: NOW + MIN })
    assert.deepEqual([closed.decision.state, listed(closed.record)], ['done', true])
    const removed = decide({ record: closed.record, facts: REMOVED, now: NOW + 2 * MIN })
    assert.deepEqual([removed.decision.state, removed.decision.alarms, listed(removed.record)], ['done', [], true])
    assert.deepEqual(sessionView(removed.record).unverified, ['gates-pass', 'ci-green'])
    assert.equal(listed(acknowledged(removed.record)), false)
  })

  it('does not take a worktree that is gone for finished work the driver had not seen finished', () => {
    const { record } = decide({ facts: facts({ git: git({ dirty: 1 }) }) })
    assert.equal(decide({ record, facts: REMOVED }).decision.state, 'unknown')
  })

  it('stays on the list when the session goes to another branch, and when its facts cannot be read', () => {
    const { record } = decide({ facts: UNCHECKED })
    const onBase = decide({ record, facts: facts({ git: git({ branch: 'main', aheadOfBase: 0 }), pr: 'none' }) })
    assert.deepEqual([onBase.decision.state, listed(onBase.record), merges(onBase.record).map((m) => m.branch)], ['unmanaged', true, ['fix-x']])
    const done = acknowledged(onBase.record)
    assert.deepEqual([listed(done), recordProblem(done)], [false, null])
    const back = decide({ record: done, facts: UNCHECKED })
    assert.equal(back.decision.rule, 'exit-routine', 'the acknowledgement came along')

    const unread = decide({ record, facts: { ...UNCHECKED, git: null, gates: null, pr: null, prSource: 'error' } })
    assert.deepEqual([unread.decision.state, listed(unread.record)], ['unknown', true])
  })

  it('goes with the work to the session that takes it over', () => {
    const { record } = decide({ facts: UNCHECKED })
    const second = { ...identity, key: 'local:s2', sessionId: 's2' }
    const moved = transferWork(record, { ...record, key: second.key, sessionId: 's2', work: null }, record.work!.key, NOW)
    assert.ok(moved)
    assert.deepEqual([listed(moved.from), listed(moved.to)], [false, true])
  })

  it('asks again for another check that turns out missing, and for another pull request', () => {
    const first = acknowledged(decide({ facts: UNCHECKED, ...withKinds(REVIEWED) }).record)
    const more = decide({ record: first, facts: { ...UNCHECKED, review: review({ verdict: 'findings' }) } })
    assert.deepEqual([more.decision.rule, merges(more.record)[0]?.unverified], ['merged-unverified', ['review-clean']])
    const second = decide({ record: first, facts: { ...UNCHECKED, git: git({ tip: sha('d') }), gates: gates({ tip: sha('d') }), review: review({ head: sha('d') }), pr: pr({ number: 9, head: sha('d'), merged: true, closed: true, ci: 'failure' }) } })
    assert.deepEqual(merges(second.record).map((m) => [m.pr, m.unverified]), [[9, ['ci-green']]])
  })

  it('goes on with later commits meanwhile, and only the exit routine waits', () => {
    const { record } = decide({ facts: UNCHECKED })
    const late = decide({ record, facts: facts({ git: git({ tip: OTHER, ahead: 1 }), gates: gates({ tip: OTHER }), pr: UNCHECKED.pr }) })
    assert.deepEqual([late.decision.rule, late.decision.actions[0]?.kind, listed(late.record), late.decision.unverified], ['push', 'nudge', true, undefined])
  })

  it('is not lifted by the settings that drop a default criterion', () => {
    const { record } = decide({ facts: UNCHECKED })
    const off = decide({ record, facts: UNCHECKED, policy: { base: '', gates: [], criteria: ['pr-merged'] } })
    assert.deepEqual(merges(off.record)[0]?.unverified, ['gates-pass', 'ci-green'])
  })
})

describe('the acknowledgement', () => {
  const { record } = decide({ facts: UNCHECKED })
  const refused: Array<[string, Record<string, unknown>, RegExp]> = [
    ['other work', { workKey: 'local:/work/repo#other' }, /other work/],
    ['another revision', { workRev: 5 }, /changed since/],
    ['another tip', { tip: OTHER }, /another commit/],
    ['no tip', { tip: undefined }, /another commit/]
  ]
  for (const [name, over, why] of refused) {
    it(`is refused for ${name}`, () => {
      const res = acknowledge(record, over)
      assert.ok(!res.ok)
      assert.match(res.reason, why)
    })
  }

  it('is refused when nothing is open', () => {
    const done = acknowledged(record)
    const res = applyOwnerAction(done, { workKey: done.work?.key, workRev: done.work?.rev, tip: TIP }, { kind: 'acknowledge' }, NOW)
    assert.ok(!res.ok && /acknowledged already/.test(res.reason))
    const clean = decide({ facts: MERGED }).record
    assert.equal(applyOwnerAction(clean, { workKey: clean.work?.key, workRev: 0, tip: TIP }, { kind: 'acknowledge' }, NOW).ok, false)
  })
})

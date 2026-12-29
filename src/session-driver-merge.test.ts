import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_UNCHECKED_MERGES } from './driver-limits'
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
  return applyOwnerAction(record, { workKey: m?.workKey, workRev: m?.workRev, tip: m?.tip, pr: m?.pr, ...over }, { kind: 'acknowledge' }, NOW)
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
    assert.deepEqual(m, { workKey: record.work?.key, workRev: 1, branch: 'fix-x', pr: 7, tip: TIP, unverified: ['gates-pass', 'ci-green'] })
    assert.match(driverNote([sessionView(record)], TIMING), /> merged without: gates-pass, ci-green \(PR #7 of "fix-x"\)/)
  })

  it('needs no acknowledgement once the checks are seen to be met', () => {
    const { record } = decide({ facts: UNCHECKED })
    const next = decide({ record, facts: MERGED })
    assert.deepEqual([next.decision.rule, merges(next.record), next.record.work?.uncheckedMerges], ['exit-routine', [], undefined])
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

/** A follow-up commit on the branch, delivered by pull request 9. */
const NEXT = sha('d')
const later = (over: Partial<SessionFacts> = {}, ci: 'success' | 'failure' = 'success'): SessionFacts => ({
  ...MERGED, git: git({ tip: NEXT }), gates: gates({ tip: NEXT }), review: review({ head: NEXT }), pr: pr({ number: 9, head: NEXT, merged: true, closed: true, ci }), ...over
})
const listOf = (record: DriverRecord) => merges(record).map((m) => [m.pr, m.tip, m.unverified])

describe('a second merge on the same branch', () => {
  const first = decide({ facts: UNCHECKED }).record
  const followUp = decide({ record: first, facts: facts({ git: git({ tip: NEXT, ahead: 1 }), gates: gates({ tip: NEXT }), pr: UNCHECKED.pr }), now: NOW + MIN }).record
  const SEVEN = [7, TIP, ['gates-pass', 'ci-green']]

  it('says nothing about the first when all its own checks are met', () => {
    const { decision, record } = decide({ record: followUp, facts: later(), now: NOW + 2 * MIN })
    assert.deepEqual(listOf(record), [SEVEN])
    assert.deepEqual([decision.rule, decision.actions, listed(record)], ['merged-unverified', [], true])
    assert.match(decision.reason, /PR #7 of "fix-x" was merged without gates-pass, ci-green/)
    assert.equal(decision.unverified, undefined, 'this merge has its checks')
    const after = decide({ record: acknowledged(record), facts: later(), now: NOW + 3 * MIN })
    assert.deepEqual([after.decision.rule, listed(after.record)], ['exit-routine', false])
  })

  it('has a mark of its own when it lacks other checks', () => {
    const { decision, record } = decide({ record: followUp, facts: later({}, 'failure'), now: NOW + 2 * MIN })
    assert.deepEqual(listOf(record), [SEVEN, [9, NEXT, ['ci-green']]])
    assert.deepEqual(decision.alarms.map((a) => a.detail), ['PR #9 was merged without ci-green'])
    assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
    const met = decide({ record, facts: later(), now: NOW + 3 * MIN })
    assert.deepEqual(listOf(met.record), [SEVEN], 'only its own checks were seen met')
  })

  it('is acknowledged by itself', () => {
    const { record } = decide({ record: followUp, facts: later({}, 'failure'), now: NOW + 2 * MIN })
    for (const [mine, other] of [[0, 1], [1, 0]]) {
      const all = merges(record)
      const res = applyOwnerAction(record, all[mine], { kind: 'acknowledge' }, NOW)
      assert.ok(res.ok)
      const next = decide({ record: res.record, facts: later({}, 'failure'), now: NOW + 3 * MIN })
      assert.deepEqual([merges(next.record).map((m) => m.pr), next.decision.rule], [[all[other].pr], 'merged-unverified'])
    }
  })

  it('is told apart by its pull request when both were at one commit', () => {
    const { record } = decide({ record: first, facts: { ...UNCHECKED, pr: pr({ number: 9, merged: true, closed: true, ci: 'failure' }) } })
    const [seven, nine] = merges(record)
    assert.deepEqual([seven.pr, nine.pr, seven.tip === nine.tip], [7, 9, true])
    const { pr: _pr, ...unnamed } = nine
    assert.equal(applyOwnerAction(record, unnamed, { kind: 'acknowledge' }, NOW).ok, false)
    const res = applyOwnerAction(record, nine, { kind: 'acknowledge' }, NOW)
    assert.ok(res.ok)
    assert.deepEqual(merges(res.record).map((m) => m.pr), [7])
  })

  it('leaves the marks alone when the tip moves on to the base after the merge', () => {
    const pulled = { ...MERGED, git: git({ tip: NEXT, mergedIntoBase: true, aheadOfBase: 0 }), gates: gates({ tip: NEXT }), pr: pr({ merged: true, closed: true }) }
    const { record } = decide({ record: first, facts: pulled, now: NOW + MIN })
    assert.deepEqual(listOf(record), [[7, TIP, ['gates-pass']]], 'CI of its head was seen green; the gates passed on another commit')
    const done = acknowledged(first)
    assert.deepEqual(listOf(decide({ record: done, facts: { ...pulled, gates: gates({ tip: NEXT, due: ['lint'] }) }, now: NOW + MIN }).record), [])
  })

  it('goes when the owner takes the criterion away', () => {
    const { record } = decide({ record: followUp, facts: later({}, 'failure'), now: NOW + 2 * MIN })
    const res = applyOwnerAction(record, { workKey: record.work!.key, workRev: record.work!.rev }, { kind: 'criteria', criteria: withKinds(['committed', 'pushed', 'gates-pass', 'pr-merged']).ownerCriteria! }, NOW)
    assert.ok(res.ok)
    assert.deepEqual(listOf(decide({ record: res.record, facts: later({}, 'failure'), now: NOW + 3 * MIN }).record), [[7, TIP, ['gates-pass']]])
  })

  it('reads the single mark the previous version stored', () => {
    const { uncheckedMerges, ...work } = first.work!
    const old = { ...first, work: { ...work, uncheckedMerge: uncheckedMerges![0] } }
    assert.deepEqual([recordProblem(old), listOf(old)], [null, [SEVEN]])
    assert.deepEqual(listOf(decide({ record: old, facts: later(), now: NOW + MIN }).record), [SEVEN])
    assert.deepEqual(listOf(acknowledged(old)), [])
  })
})

describe('a merge on a branch the session has left', () => {
  const first = decide({ facts: UNCHECKED }).record
  const onB = (over: Partial<SessionFacts>): SessionFacts => ({ ...facts({ gates: gates({ tip: NEXT }) }), ...over, git: git({ branch: 'fix-b', tip: NEXT, upstream: 'origin/fix-b' }) })
  const mergedB = onB({ pr: pr({ number: 9, head: NEXT, merged: true, closed: true }) })
  const working = decide({ record: first, facts: onB({ pr: pr({ number: 9, head: NEXT }) }), now: NOW + MIN })

  it('holds the exit routine when the next branch is merged with every check met', () => {
    assert.deepEqual([working.decision.rule, listOf(working.record).length], ['merge', 1], 'the work on the second branch goes on')
    const { decision, record } = decide({ record: working.record, facts: mergedB, now: NOW + 2 * MIN })
    assert.deepEqual([decision.state, decision.rule, decision.actions, listed(record)], ['merged', 'merged-unverified', [], true])
    assert.match(decision.reason, /PR #7 of "fix-x" was merged without gates-pass, ci-green/)
    assert.deepEqual([record.work?.branch, decision.unverified], ['fix-b', undefined])
    const after = decide({ record: acknowledged(record), facts: mergedB, now: NOW + 3 * MIN })
    assert.deepEqual([after.decision.rule, after.decision.actions[0]?.kind], ['exit-routine', 'nudge'])
  })

  it('is forgotten last when the session remembers too many branches', () => {
    let record = working.record
    for (let n = 0; n < 12; n += 1) {
      const owned = applyOwnerAction(record, { workKey: record.work!.key, workRev: record.work!.rev ?? 0 }, { kind: 'criteria', criteria: withKinds(['committed', 'pushed', 'pr-merged']).ownerCriteria! }, NOW)
      assert.ok(owned.ok)
      record = decide({ record: owned.record, facts: facts({ git: git({ branch: `more-${n}` }) }), now: NOW + (n + 2) * MIN }).record
    }
    assert.deepEqual(merges(record).map((m) => m.branch), ['fix-x'])
  })
})

describe('more merges than a work item keeps', () => {
  const merged = (n: number): SessionFacts => {
    const tip = n.toString(16).padStart(40, '0')
    return later({ git: git({ tip }), gates: gates({ tip }), pr: pr({ number: n, head: tip, merged: true, closed: true, ci: 'failure' }) })
  }
  let record: DriverRecord | null = null
  for (let n = 1; n <= MAX_UNCHECKED_MERGES; n += 1) record = decide({ record, facts: merged(n), now: NOW + n * MIN }).record
  const full = record!
  const extra = MAX_UNCHECKED_MERGES + 1

  it('keeps the oldest that wait for the owner, says which one is not on the list, and adds it when there is room', () => {
    const { decision, record: over } = decide({ record: full, facts: merged(extra), now: NOW + 60 * MIN })
    assert.deepEqual(merges(over).map((m) => m.pr), Array.from({ length: MAX_UNCHECKED_MERGES }, (_, i) => i + 1))
    assert.equal(recordProblem(JSON.parse(JSON.stringify(over))), null)
    assert.deepEqual(decision.alarms.map((a) => a.kind), ['merged-unverified'])
    assert.match(decision.alarms[0].detail, new RegExp(`PR #${extra} was merged without ci-green.*not on the list`))
    assert.deepEqual([decision.rule, decision.unverified], ['merged-unverified', ['ci-green']])
    assert.deepEqual(decide({ record: over, facts: merged(extra), now: NOW + 61 * MIN }).decision.alarms, [], 'told once')
    const room = decide({ record: acknowledged(over), facts: merged(extra), now: NOW + 62 * MIN })
    assert.deepEqual(merges(room.record).map((m) => m.pr), Array.from({ length: MAX_UNCHECKED_MERGES }, (_, i) => i + 2))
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

  // Shown: the gates and CI are missing, the review was clean.
  const reviewed = decide({ facts: UNCHECKED, ...withKinds(REVIEWED) }).record
  const [seen] = merges(reviewed)
  const nowMissing = (over: Partial<SessionFacts>) => {
    const next = decide({ record: reviewed, facts: { ...UNCHECKED, ...over }, now: NOW + MIN }).record
    return { missing: merges(next)[0]?.unverified, res: applyOwnerAction(next, seen, { kind: 'acknowledge' }, NOW + 2 * MIN) }
  }
  const DIRTY_REVIEW = { review: review({ verdict: 'findings' }) }

  it('is accepted when one of the checks that were shown is met by now', () => {
    const { missing, res } = nowMissing({ gates: gates() })
    assert.deepEqual(missing, ['ci-green'])
    assert.ok(res.ok)
    assert.deepEqual(merges(res.record), [])
  })

  it('is refused when one more check is missing, and names it', () => {
    const { missing, res } = nowMissing(DIRTY_REVIEW)
    assert.deepEqual(missing, ['gates-pass', 'ci-green', 'review-clean'])
    assert.ok(!res.ok)
    assert.match(res.reason, /PR #7 of this work lacks more than was shown: review-clean\./)
  })

  it('is refused when one check was met and another is missing instead', () => {
    const { missing, res } = nowMissing({ ...DIRTY_REVIEW, gates: gates() })
    assert.deepEqual(missing, ['ci-green', 'review-clean'])
    assert.ok(!res.ok && /lacks more than was shown: review-clean/.test(res.reason))
  })

  it('without the checks that were shown is refused for any change of the merge', () => {
    const next = decide({ record: reviewed, facts: { ...UNCHECKED, gates: gates() }, now: NOW + MIN }).record
    const { unverified: _shown, ...older } = seen
    const res = applyOwnerAction(next, older, { kind: 'acknowledge' }, NOW + 2 * MIN)
    assert.ok(!res.ok && /merge of this work.*changed since/.test(res.reason))
  })

  it('is refused when nothing is open', () => {
    const done = acknowledged(record)
    const res = applyOwnerAction(done, { workKey: done.work?.key, workRev: done.work?.rev, tip: TIP }, { kind: 'acknowledge' }, NOW)
    assert.ok(!res.ok && /acknowledged already/.test(res.reason))
    const clean = decide({ facts: MERGED }).record
    assert.equal(applyOwnerAction(clean, { workKey: clean.work?.key, workRev: 0, tip: TIP }, { kind: 'acknowledge' }, NOW).ok, false)
  })
})

describe('a merge that is open again after the owner acknowledged it', () => {
  const clean = decide({ facts: UNCHECKED, ...withKinds(['committed', 'pushed', 'gates-pass', 'pr-merged']) })
  /** What each pass tells of the merge, one after the other. */
  function passes(start: DriverRecord) {
    let record = start
    let now = NOW
    return {
      pass: (over: Partial<SessionFacts> = {}, settle = false): string[] => {
        now += MIN
        const res = decide({ record, facts: { ...UNCHECKED, ...over }, now })
        record = settle ? acknowledged(res.record) : res.record
        assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
        return res.decision.alarms.map((a) => a.detail)
      },
      criteria: (...kinds: Parameters<typeof withKinds>[0]): void => {
        const res = applyOwnerAction(record, { workKey: record.work!.key, workRev: record.work!.rev ?? 0 }, { kind: 'criteria', criteria: withKinds(kinds).ownerCriteria! }, now)
        assert.ok(res.ok)
        record = res.record
      }
    }
  }
  const BASE = ['committed', 'pushed', 'gates-pass', 'pr-merged'] as const

  it('is told of once for each time a check turns out missing', () => {
    assert.equal(clean.decision.alarms.length, 1)
    const s = passes(acknowledged(clean.record))
    assert.deepEqual(s.pass(), [], 'nothing changed')
    s.criteria(...BASE, 'ci-green')
    assert.match(s.pass().join('|'), /^PR #7 was merged without ci-green[^|]*not what you acknowledged/)
    assert.deepEqual(s.pass(), [], 'told already')
    s.criteria(...BASE)
    assert.deepEqual(s.pass(), [], 'one that goes away is no news')
    s.criteria(...BASE, 'ci-green')
    assert.equal(s.pass().length, 1, 'missing again')
  })

  it('is told of once when several checks are missing at once', () => {
    const s = passes(acknowledged(clean.record))
    s.criteria(...BASE, 'ci-green', 'review-clean')
    const told = s.pass({ review: review({ verdict: 'findings' }) })
    assert.equal(told.length, 1)
    assert.match(told[0], /ci-green, review-clean/)
  })

  it('is told of when a check that had been met failed again', () => {
    const kept = decide({ facts: UNCHECKED }).record
    const s = passes(acknowledged(kept))
    const green = { pr: MERGED.pr }
    assert.deepEqual(s.pass(green), [])
    assert.match(s.pass().join('|'), /^PR #7 was merged without ci-green/, 'beside a check that is still missing')
    const only = passes(acknowledged(decide({ facts: { ...UNCHECKED, gates: gates() } }).record))
    assert.deepEqual(only.pass({ ...green, gates: gates() }), [])
    assert.match(only.pass({ gates: gates() }).join('|'), /^PR #7 was merged without ci-green/, 'the only one')
  })

  it('that the previous version told of is not told of again', () => {
    const old = { ...clean.record, alarmsRaised: [`merged-unverified:7:${TIP}`] }
    assert.deepEqual(passes(old).pass(), [])
  })
})

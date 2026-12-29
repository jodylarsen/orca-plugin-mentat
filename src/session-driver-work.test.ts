import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recordProblem } from './driver-store'
import type { CriterionKind, DriverRecord, GateReceipt, SessionFacts } from './driver-types'
import { applyOwnerAction, initialRecord, needsDecision, recordNudge, sessionView, transferWork, withOwnerAccepted, withOwnerCriteria, withReceipts, type OwnerAction, type ShownWork } from './session-driver'
import { MERGED, MIN, NOW, OTHER, POLICY, REVIEWED, termsOf, TIP, decide, facts, failure, gates, git, identity, pr, review, settings, sha, withKinds } from './session-driver-fixtures'
import { buildCriteria } from './work-item'

const ASKS: CriterionKind[] = ['committed', 'owner-accepted']
const KEY = 'local:/work/repo#fix-x'
const onBranch = (branch: string, over: Partial<SessionFacts> = {}): SessionFacts => facts({ git: git({ branch }), pr: 'none', ...over })
const receipt: GateReceipt = { gateId: 'lint', kind: 'lint', tip: TIP, commandHash: 'h', exit: 0, timedOut: false, passed: true, durationMs: 1, logPath: '/work/log', logTail: '', at: 1 }

describe('acceptance by the owner', () => {
  it('holds for the accepted tip and is asked for again after a new commit', () => {
    const accepted = withOwnerAccepted(decide(withKinds(ASKS)).record, NOW)
    assert.deepEqual([accepted.work?.acceptedTip, accepted.work?.rev], [TIP, 1])
    const same = decide({ record: accepted })
    assert.equal(same.decision.state, 'done')
    const moved = decide({ record: same.record, facts: facts({ git: git({ tip: OTHER }) }) }).decision
    assert.deepEqual([moved.state, moved.rule], ['needs_owner', 'owner-accept'])
    assert.match(moved.criteria[1].evidence, /accepted a{12}, not the tip b{12}/)
  })
})

describe('applyOwnerAction', () => {
  const record = decide(withKinds(ASKS)).record
  const row = sessionView(record)
  const shown: ShownWork = { workKey: row.workKey, workRev: row.workRev, tip: row.tip }
  const refused = (r: DriverRecord, s: ShownWork, action: OwnerAction): string => {
    const result = applyOwnerAction(r, s, action, NOW)
    return result.ok ? '' : result.reason
  }

  it('accepts exactly the work that was shown, once', () => {
    const result = applyOwnerAction(record, shown, { kind: 'accept' }, NOW)
    assert.ok(result.ok)
    assert.deepEqual([result.record.work?.acceptedAt, result.record.work?.acceptedTip, result.record.work?.rev], [NOW, TIP, 1])
    assert.match(refused(result.record, shown, { kind: 'accept' }), /changed since/)
  })

  it('refuses an acceptance of another tip, another branch or work that asks for none', () => {
    assert.match(refused({ ...record, lastTip: OTHER }, shown, { kind: 'accept' }), /another commit/)
    assert.match(refused(record, { ...shown, tip: undefined }, { kind: 'accept' }), /another commit/)
    assert.match(refused({ ...record, lastTip: undefined }, { ...shown, tip: undefined }, { kind: 'accept' }), /another commit/)
    assert.match(refused(decide({ record, facts: onBranch('fix-y') }).record, shown, { kind: 'accept' }), /other work/)
    const plain = decide().record
    assert.match(refused(plain, shown, { kind: 'accept' }), /does not ask/)
    assert.match(refused(initialRecord(identity, NOW), shown, { kind: 'accept' }), /no work item/)
  })

  it('changes criteria and lifts limits only on the revision shown, whatever the tip', () => {
    const criteria: OwnerAction = { kind: 'criteria', criteria: buildCriteria(['committed'], ['a.md']) }
    const changed = applyOwnerAction({ ...record, lastTip: OTHER }, shown, criteria, NOW)
    assert.ok(changed.ok)
    assert.deepEqual([changed.record.work?.source, changed.record.work?.rev, changed.record.work?.criteria.length], ['owner', 1, 2])
    for (const action of [criteria, { kind: 'reset' } as const]) {
      assert.match(refused(changed.record, shown, action), /changed since/)
      assert.match(refused(record, { workKey: KEY }, action), /changed since/)
      assert.match(refused(record, {}, action), /other work/)
    }
    assert.match(refused(record, shown, { kind: 'criteria', criteria: [] }), /no completion criteria/)
    const reset = applyOwnerAction({ ...record, failedCiHeads: [TIP] }, shown, { kind: 'reset' }, NOW)
    assert.ok(reset.ok && reset.record.failedCiHeads.length === 0)
  })
})

describe('the holds the owner can lift', () => {
  const dirty = facts({ git: git({ dirty: 1 }) })
  const sent = (result: 'sent' | 'unknown' | 'failed', n: number) => {
    let { record, decision } = decide({ facts: dirty })
    for (let i = 0; i < n; i++) record = recordNudge(record, { at: NOW - (n - i) * 61 * MIN, rule: decision.rule, factsKey: decision.factsKey, progressKey: decision.progressKey, result })
    return decide({ record, facts: dirty }).record
  }
  const lift = (r: DriverRecord, hold: 'uncertain' | 'cap') => applyOwnerAction(r, sessionView(r), { kind: 'reset', hold }, NOW)

  it('are in the record and the row: an uncertain message and a cap, each by its name', () => {
    assert.deepEqual([sent('sent', 1).holds, sent('unknown', 1).holds, sent('sent', 2).holds, sent('failed', 3).holds], [undefined, ['uncertain'], ['cap'], ['cap']])
    assert.deepEqual([sessionView(sent('unknown', 1)).holds, 'holds' in sessionView(sent('sent', 1))], [['uncertain'], false])
  })

  it('do not name the daily limit, which a reset does not lift', () => {
    const { record } = decide({ facts: dirty })
    const day = Array.from({ length: 8 }, (_, i) => ({ at: NOW - (i + 2) * 60 * MIN, rule: 'push' as const, factsKey: `k${i}`, progressKey: `p${i}`, result: 'sent' as const }))
    const capped = decide({ record: { ...record, nudges: day }, facts: dirty })
    assert.equal(capped.decision.rule, 'nudge-cap')
    assert.equal(capped.record.holds, undefined)
  })

  it('name a review cap only where a reset changes something', () => {
    const findings = { ...withKinds([...REVIEWED]), facts: facts({ review: review({ verdict: 'findings', round: 3 }) }) }
    const at = decide(findings).record
    assert.deepEqual([at.state, at.holds], ['blocked', undefined], 'the review tool counts the rounds')
    const f = facts({ git: git({ tip: OTHER }), pr: pr({ head: OTHER }), review: 'none', gates: gates({ tip: OTHER }) })
    const next = decide({ record: at, facts: f }).record
    assert.deepEqual([next.rule, next.holds], ['round-cap', ['cap']])
    const reset = lift(next, 'cap')
    assert.ok(reset.ok)
    assert.equal(decide({ record: reset.record, facts: f }).decision.rule, 'run-review')
  })

  it('are lifted one at a time, the message that may have arrived first', () => {
    const once = { facts: dirty, settings: settings({ maxNudgesPerFacts: 1 }) }
    const { record, decision } = decide(once)
    const part = { rule: decision.rule, factsKey: decision.factsKey, progressKey: decision.progressKey }
    const both = recordNudge(recordNudge(record, { ...part, at: NOW - 200 * MIN, result: 'sent' }), { ...part, at: NOW - 100 * MIN, result: 'unknown' })
    const mixed = decide({ record: both, ...once }).record
    assert.deepEqual(mixed.holds, ['uncertain'])
    const first = lift(mixed, 'uncertain')
    assert.ok(first.ok)
    assert.deepEqual([first.record.holds, first.record.nudges.map((n) => n.clearedAt)], [undefined, [undefined, NOW]])
    const after = decide({ record: first.record, ...once }).record
    assert.deepEqual(after.holds, ['cap'], 'the limit is a question of its own')
    const second = lift(after, 'cap')
    assert.ok(second.ok)
    assert.equal(decide({ record: second.record, ...once }).decision.actions[0]?.kind, 'nudge')
  })

  it('leave the limits alone when only the uncertain message is cleared', () => {
    const record = { ...sent('unknown', 1), failedCiHeads: [OTHER] }
    const res = lift(record, 'uncertain')
    assert.ok(res.ok)
    assert.deepEqual(res.record.failedCiHeads, [OTHER])
  })

  it('are refused when they are not there', () => {
    for (const [r, hold] of [[sent('sent', 1), 'cap'], [sent('sent', 2), 'uncertain']] as const) {
      const res = lift(r, hold)
      assert.ok(!res.ok)
      assert.match(res.reason, /no longer held/)
    }
  })

  it('put a message whose delivery is not known on the list for a decision', () => {
    const at = { now: NOW, stallMinutes: 120 }
    assert.equal(needsDecision(sessionView(sent('unknown', 1)), at), true)
    assert.equal(needsDecision(sessionView(sent('sent', 1)), at), false)
  })
})

describe('work a session comes back to', () => {
  const accepted = withOwnerAccepted(withOwnerCriteria(decide().record, buildCriteria(ASKS), NOW), NOW)

  it('has the criteria, acceptance, rounds and exit marker of before', () => {
    const a: DriverRecord = { ...accepted, work: { ...accepted.work!, exitAskedTip: TIP }, failedGateTips: [OTHER], failedCiHeads: [OTHER] }
    const b = decide({ record: a, facts: onBranch('fix-y') }).record
    assert.deepEqual([b.work?.branch, b.work?.source, b.failedCiHeads, b.pastWork?.length], ['fix-y', 'default', [], 1])
    assert.equal(recordProblem(b), null)
    const back = decide({ record: b, now: NOW + MIN })
    assert.deepEqual([termsOf(back.record.work), back.record.failedGateTips, back.record.failedCiHeads], [termsOf(a.work), [OTHER], [OTHER]])
    assert.equal(back.decision.state, 'done')
    assert.deepEqual(back.record.pastWork?.map((p) => p.work.branch), ['fix-y'])
  })

  it('is still at its fix-round cap', () => {
    const roundCap = { rule: 'fix-ci', tip: TIP, reason: 'CI failed on 3 heads.', at: NOW } as const
    const a = { ...decide().record, roundCap }
    const away = decide({ record: a, facts: onBranch('fix-y') })
    assert.deepEqual([away.decision.state, away.record.roundCap], ['needs_pr', undefined])
    assert.equal(decide({ record: away.record, facts: facts({ pr: pr({ mergeable: 'no' }) }) }).decision.rule, 'round-cap')
  })

  it('comes back after the base branch, a shadowed pass and rules without criteria', () => {
    const passes = [
      { facts: facts({ git: git({ branch: 'main', aheadOfBase: 0 }), pr: 'none' }) },
      { shadowedBy: 'lead' }
    ]
    for (const pass of passes) {
      const away = decide({ record: accepted, ...pass })
      assert.equal(away.record.work, null)
      const twice = decide({ record: away.record, ...pass })
      assert.equal(twice.record.pastWork?.length, 1)
      assert.deepEqual(termsOf(decide({ record: twice.record }).record.work), termsOf(accepted.work))
    }
    const first = decide().record
    const off = decide({ record: first, policy: { ...POLICY, criteria: [] } }).record
    assert.deepEqual([off.state, off.work, off.pastWork], ['unmanaged', first.work, undefined])
    assert.deepEqual(decide({ record: off }).record.work, first.work)
  })

  it('remembers ten pieces of work and forgets those of the owner last', () => {
    const last = Array.from({ length: 14 }, (_, i) => `b${i}`).reduce((record, branch) => decide({ record, facts: onBranch(branch) }).record, accepted)
    const branches = last.pastWork?.map((p) => p.work.branch) ?? []
    assert.deepEqual([branches.length, branches[0], branches.at(-1)], [10, 'fix-x', 'b12'])
    assert.equal(recordProblem(last), null)
  })
})

describe('transferWork', () => {
  const roundCap = { rule: 'fix-ci', tip: TIP, reason: 'CI failed on 3 heads.', at: NOW } as const
  const owned = withOwnerAccepted(withOwnerCriteria(decide().record, buildCriteria(ASKS), NOW), NOW)
  const from = recordNudge(withReceipts({ ...owned, failedCiHeads: [OTHER], roundCap, work: { ...owned.work!, exitAskedTip: OTHER } }, [receipt]), { at: NOW, rule: 'push', factsKey: 'k', result: 'sent' })
  const second = { ...identity, key: 'local:s2', sessionId: 's2' }
  const to = initialRecord(second, NOW)

  it('moves the history of the work and leaves the nudges', () => {
    const moved = transferWork(from, to, KEY, NOW)
    assert.ok(moved)
    assert.deepEqual([moved.to.work, moved.to.failedCiHeads, moved.to.roundCap, moved.to.receipts, moved.to.nudges], [from.work, [OTHER], roundCap, [receipt], []])
    assert.deepEqual([moved.from.work, moved.from.failedCiHeads, moved.from.roundCap, moved.from.receipts, moved.from.nudges.length], [null, [], undefined, [], 1])
    assert.deepEqual([recordProblem(moved.from), recordProblem(moved.to), moved.to.key], [null, null, 'local:s2'])
    const next = decide({ record: moved.to, identity: second }).record
    assert.deepEqual([next.work?.source, next.work?.acceptedTip], ['owner', TIP])
  })

  it('finds the work also when the session had already left it', () => {
    const left = decide({ record: from, facts: onBranch('fix-y') }).record
    const moved = transferWork(left, to, KEY, NOW)
    assert.ok(moved)
    assert.deepEqual([moved.to.work, moved.from.work?.branch, moved.from.pastWork], [from.work, 'fix-y', undefined])
  })

  it('keeps other work of the session that takes over, and never replaces criteria of the owner by defaults', () => {
    const busy = decide({ identity: second, facts: onBranch('fix-z') }).record
    assert.deepEqual(transferWork(from, busy, KEY, NOW)?.to.pastWork?.map((p) => p.work.branch), ['fix-z'])
    assert.equal(transferWork(decide().record, { ...to, work: from.work }, KEY, NOW), null)
    assert.equal(transferWork(from, to, 'local:/work/repo#other', NOW), null)
  })
})

describe('merged work the driver sees for the first time', () => {
  it('is asked for the exit routine once', () => {
    const merged = { ...MERGED, git: git({ aheadOfBase: 0, mergedIntoBase: true, upstream: null, ahead: null }) }
    const first = decide({ facts: merged })
    assert.deepEqual([first.decision.state, first.decision.actions[0]?.kind], ['merged', 'nudge'])
    const asked = recordNudge(first.record, { at: NOW, rule: 'exit-routine', factsKey: first.decision.factsKey, result: 'sent' })
    assert.deepEqual(decide({ record: asked, facts: merged, now: NOW + 90 * MIN }).decision.actions, [])
    assert.equal(decide({ facts: { ...merged, pr: 'none' } }).decision.state, 'unmanaged')
    assert.equal(decide({ facts: { ...merged, pr: pr({ merged: true, head: sha('9') }) } }).decision.state, 'unmanaged')
  })

  it('keeps failed gates of merged work off the fix path', () => {
    const { decision } = decide({ facts: { ...MERGED, gates: gates({ failing: [failure] }) } })
    assert.deepEqual([decision.rule, decision.actions, decision.unverified], ['merged-unverified', [], ['gates-pass']])
  })
})

describe('a base the project rules name anew', () => {
  const RELEASE = { ...POLICY, base: 'release-2.0' }
  const missing = facts({ git: git({ base: 'release-2.0', baseRef: null, aheadOfBase: null, mergedIntoBase: null }) })

  it('takes the place of the known one only once git has it, and the reason says that it does not', () => {
    const { record, decision } = decide()
    assert.deepEqual([record.work?.base, decision.state], ['main', 'merge_ready'])
    const next = decide({ record, facts: missing, policy: RELEASE, now: NOW + MIN })
    assert.deepEqual([next.record.work?.base, next.record.work?.rev, next.decision.state], ['main', record.work?.rev, 'merge_ready'])
    assert.match(next.decision.reason, /the base branch "release-2.0" was not found, neither on origin nor as a local branch; .*"main"/)
    assert.match(next.record.reason, /was not found/)
    const there = decide({ record: next.record, facts: facts({ git: git({ base: 'release-2.0', baseRef: 'origin/release-2.0' }), pr: pr({ base: 'release-2.0' }) }), policy: RELEASE, now: NOW + 2 * MIN })
    assert.deepEqual([there.record.work?.base, there.decision.state], ['release-2.0', 'merge_ready'])
    assert.doesNotMatch(there.decision.reason, /not found/)
  })

  it('changes nothing about work whose base cannot be compared and is the configured one', () => {
    const { record } = decide({ policy: RELEASE, facts: facts({ git: git({ base: 'release-2.0' }), pr: pr({ base: 'release-2.0' }) }) })
    const next = decide({ record, facts: { ...missing, pr: pr({ base: 'release-2.0' }) }, policy: RELEASE })
    assert.deepEqual([next.record.work?.base, /was not found/.test(next.decision.reason)], ['release-2.0', false])
  })
})

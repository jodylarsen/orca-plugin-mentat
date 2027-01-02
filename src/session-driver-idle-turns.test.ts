/**
 * A session that reads its mail and stops, twice, changing nothing (docs/session-driver.md). The shape is from the
 * agentic-dev #63 session of 2027-01-01: three mails, each answered by a turn that wrote "I checked the mailbox only".
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverRecord, SessionFacts } from './driver-types'
import { MIN, NOW, decide, facts, session } from './session-driver-fixtures'

const turnAt = (at: number): SessionFacts => facts({ session: session({ status: 'idle', lastTurnEndedAt: at, statusSince: at }) })
const nudged = (record: DriverRecord, at: number): DriverRecord => ({ ...record, nudges: [...record.nudges, { at, rule: 'commit', factsKey: 'k', result: 'sent' }] })
const kinds = (d: ReturnType<typeof decide>): string[] => d.decision.alarms.map((a) => a.kind)

describe('turns that change nothing', () => {
  it('raises nothing after one, and the alarm after two', () => {
    let step = decide({ facts: turnAt(NOW), now: NOW })
    step = decide({ record: nudged(step.record, NOW + 1 * MIN), facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN })
    assert.equal(step.record.idleTurns?.turns, 1)
    assert.ok(!kinds(step).includes('idle-turns'))
    step = decide({ record: nudged(step.record, NOW + 10 * MIN), facts: turnAt(NOW + 15 * MIN), now: NOW + 16 * MIN })
    assert.equal(step.record.idleTurns?.turns, 2)
    assert.ok(kinds(step).includes('idle-turns'))
    assert.match(step.decision.alarms.find((a) => a.kind === 'idle-turns')?.detail ?? '', /reads mail but does not act/)
  })

  it('tells of it once for one stretch', () => {
    let step = decide({ facts: turnAt(NOW), now: NOW })
    for (const at of [5, 15]) step = decide({ record: nudged(step.record, NOW + (at - 4) * MIN), facts: turnAt(NOW + at * MIN), now: NOW + (at + 1) * MIN })
    const again = decide({ record: step.record, facts: turnAt(NOW + 15 * MIN), now: NOW + 20 * MIN })
    assert.ok(!kinds(again).includes('idle-turns'))
  })

  it('starts again when the commit moves', () => {
    let step = decide({ facts: turnAt(NOW), now: NOW })
    for (const at of [5, 15]) step = decide({ record: nudged(step.record, NOW + (at - 4) * MIN), facts: turnAt(NOW + at * MIN), now: NOW + (at + 1) * MIN })
    const moved = facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 25 * MIN }), git: { ...facts().git!, tip: 'c'.repeat(40) } })
    assert.equal(decide({ record: nudged(step.record, NOW + 21 * MIN), facts: moved, now: NOW + 26 * MIN }).record.idleTurns?.turns, 0)
  })
})

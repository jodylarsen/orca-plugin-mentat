/**
 * A session that reads its mail and stops, twice, changing nothing (docs/session-driver.md). The shape is from the
 * agentic-dev #63 session of 2027-01-01: three mails, each answered by a turn that wrote "I checked the mailbox only". The driver
 * knows only its own nudges, recorded as `nudges`, so the tests use those; mail from other sessions is a documented limit.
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

  const twoTurns = (): ReturnType<typeof decide> => {
    let step = decide({ facts: turnAt(NOW), now: NOW })
    for (const at of [5, 15]) step = decide({ record: nudged(step.record, NOW + (at - 4) * MIN), facts: turnAt(NOW + at * MIN), now: NOW + (at + 1) * MIN })
    return step
  }

  it('does not tell again after a third turn of the same stretch', () => {
    const step = twoTurns()
    const third = decide({ record: nudged(step.record, NOW + 21 * MIN), facts: turnAt(NOW + 25 * MIN), now: NOW + 26 * MIN })
    assert.equal(third.record.idleTurns?.turns, 3)
    assert.ok(!kinds(third).includes('idle-turns'))
  })

  it('counts a nudge sent after the turn for the next turn, not for the one that ended before it', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const sent = (at: number): DriverRecord['nudges'][number] => ({ at, rule: 'commit', factsKey: 'k', result: 'sent' })
    const record = { ...first.record, nudges: [sent(NOW + 2 * MIN), sent(NOW + 9 * MIN)] }
    assert.equal(decide({ record, facts: turnAt(NOW + 5 * MIN), now: NOW + 10 * MIN }).record.idleTurns?.turns, 1)
  })

  it('keeps the count while the forge was not read', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const one = decide({ record: nudged(first.record, NOW + MIN), facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN })
    const unread = facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 9 * MIN }), pr: null, prSource: 'error' })
    assert.equal(decide({ record: nudged(one.record, NOW + 7 * MIN), facts: unread, now: NOW + 10 * MIN }).record.idleTurns?.turns, 1)
  })

  it('takes uncommitted changes for progress', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const edited = facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 5 * MIN }), git: { ...facts().git!, dirty: 3 } })
    assert.equal(decide({ record: nudged(first.record, NOW + MIN), facts: edited, now: NOW + 6 * MIN }).record.idleTurns?.turns, 0)
  })

  it('compares nothing while a turn runs, so a commit of that turn is not counted as an idle one', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const record = nudged(first.record, NOW + 2 * MIN)
    const committed = { ...facts().git!, tip: 'c'.repeat(40) }
    const midTurn = decide({ record, facts: facts({ session: session({ status: 'working', lastTurnEndedAt: NOW }), git: committed }), now: NOW + 4 * MIN })
    assert.deepEqual(midTurn.record.idleTurns, first.record.idleTurns)
    const over = decide({ record: midTurn.record, facts: facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 6 * MIN }), git: committed }), now: NOW + 7 * MIN })
    assert.equal(over.record.idleTurns?.turns, 0)
  })

  it('tells again in a later stretch that has the same key', () => {
    let step = twoTurns()
    const moved = facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 25 * MIN }), git: { ...facts().git!, dirty: 2 } })
    step = decide({ record: nudged(step.record, NOW + 21 * MIN), facts: moved, now: NOW + 26 * MIN })
    assert.equal(step.record.idleTurns?.turns, 0)
    for (const at of [35, 45, 55]) step = decide({ record: nudged(step.record, NOW + (at - 4) * MIN), facts: turnAt(NOW + at * MIN), now: NOW + (at + 1) * MIN })
    assert.ok(kinds(step).includes('idle-turns'))
  })

  it('counts the first turn of a session whose first pass saw no turn yet', () => {
    const first = decide({ facts: facts({ session: session({ status: 'idle' }) }), now: NOW })
    assert.equal(first.record.idleTurns?.turns, 0)
    const after = decide({ record: nudged(first.record, NOW + 2 * MIN), facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN })
    assert.equal(after.record.idleTurns?.turns, 1)
  })

  it('compares nothing while the session waits at a prompt, as while it works', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const record = nudged(first.record, NOW + 2 * MIN)
    const committed = { ...facts().git!, tip: 'c'.repeat(40) }
    const paused = decide({ record, facts: facts({ session: session({ status: 'waiting', lastTurnEndedAt: NOW }), git: committed }), now: NOW + 4 * MIN })
    assert.deepEqual(paused.record.idleTurns, first.record.idleTurns)
  })

  it('counts no turn that was cut off', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const cut = { ...first.record, interruptedAt: NOW + 3 * MIN, interruptedTip: facts().git!.tip }
    const failed = facts({ session: session({ status: 'error', lastTurnEndedAt: NOW + 5 * MIN, lastTurnOutcome: 'failure' }) })
    const step = decide({ record: nudged(cut, NOW + 2 * MIN), facts: failed, now: NOW + 6 * MIN })
    assert.equal(step.record.idleTurns?.turns ?? 0, 0)
  })

  it('does not take the driver\'s own gate run for progress', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const withReceipt = { ...nudged(first.record, NOW + MIN), receipts: [{ gateId: 'lint', tip: facts().git!.tip, passed: true, exit: 0, timedOut: false, at: NOW + 2 * MIN, command: 'lint', logTail: '' }] as never }
    assert.equal(decide({ record: withReceipt, facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN }).record.idleTurns?.turns, 1)
  })

  it('passes over a turn that ended in error, so its message is not charged to the next turn', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const failed = facts({ session: session({ status: 'error', lastTurnEndedAt: NOW + 5 * MIN, lastTurnOutcome: 'failure' }) })
    const afterFailure = decide({ record: nudged(first.record, NOW + 2 * MIN), facts: failed, now: NOW + 6 * MIN })
    assert.equal(afterFailure.record.idleTurns?.turns, 0)
    const resumed = decide({ record: afterFailure.record, facts: turnAt(NOW + 10 * MIN), now: NOW + 11 * MIN })
    assert.equal(resumed.record.idleTurns?.turns, 0)
  })

  it('counts only a nudge recorded as sent: one that may not have arrived proves nothing', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const unknown = { ...first.record, nudges: [{ at: NOW + MIN, rule: 'commit' as const, factsKey: 'k', result: 'unknown' as const }] }
    assert.equal(decide({ record: unknown, facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN }).record.idleTurns?.turns, 0)
  })

  it('ignores a damaged nudge and never goes back over a turn end it has seen', () => {
    const first = decide({ facts: turnAt(NOW), now: NOW })
    const record = { ...first.record, nudges: [{ at: NOW + MIN }, null, { at: NOW + 2 * MIN, rule: 'commit', factsKey: 'k', result: 'sent' }, { at: NOW + 3 * MIN, result: 'sent' }] as never }
    assert.equal(decide({ record, facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN }).record.idleTurns?.turns, 1)
    const back = decide({ record: decide({ record, facts: turnAt(NOW + 5 * MIN), now: NOW + 6 * MIN }).record, facts: turnAt(NOW + MIN), now: NOW + 7 * MIN })
    assert.equal(back.record.idleTurns?.turns, 1)
  })

  it('starts again when the commit moves', () => {
    let step = decide({ facts: turnAt(NOW), now: NOW })
    for (const at of [5, 15]) step = decide({ record: nudged(step.record, NOW + (at - 4) * MIN), facts: turnAt(NOW + at * MIN), now: NOW + (at + 1) * MIN })
    const moved = facts({ session: session({ status: 'idle', lastTurnEndedAt: NOW + 25 * MIN }), git: { ...facts().git!, tip: 'c'.repeat(40) } })
    assert.equal(decide({ record: nudged(step.record, NOW + 21 * MIN), facts: moved, now: NOW + 26 * MIN }).record.idleTurns?.turns, 0)
  })
})

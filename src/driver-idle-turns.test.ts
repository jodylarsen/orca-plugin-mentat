import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { IDLE_TURNS_AT, idleTurnsDetail, progressKeyOf, trackIdleTurns, type IdleTurns } from './driver-idle-turns'

const MIN = 60_000
const start: IdleTurns = { key: 'k', turns: 0, countedEnd: 1000 }

describe('trackIdleTurns', () => {
  it('counts a turn that ended after a message and changed nothing', () => {
    const next = trackIdleTurns({ before: start, progressKey: 'k', lastTurnEndedAt: 1000 + 5 * MIN, lastMessageAt: 1000 + MIN })
    assert.deepEqual(next, { key: 'k', turns: 1, countedEnd: 1000 + 5 * MIN })
  })
  it('counts nothing when no message came before the turn', () => {
    const next = trackIdleTurns({ before: start, progressKey: 'k', lastTurnEndedAt: 1000 + 5 * MIN })
    assert.equal(next.turns, 0)
    assert.equal(next.countedEnd, 1000 + 5 * MIN)
  })
  it('counts a turn once', () => {
    const once = trackIdleTurns({ before: start, progressKey: 'k', lastTurnEndedAt: 2000, lastMessageAt: 1500 })
    assert.equal(trackIdleTurns({ before: once, progressKey: 'k', lastTurnEndedAt: 2000, lastMessageAt: 1500 }).turns, 1)
  })
  it('starts again when the work changed', () => {
    const two: IdleTurns = { key: 'k', turns: 2, countedEnd: 2000 }
    assert.deepEqual(trackIdleTurns({ before: two, progressKey: 'other', lastTurnEndedAt: 3000, lastMessageAt: 2500 }), { key: 'other', turns: 0, countedEnd: 3000 })
  })
  it('a message from before the last counted turn does not count again', () => {
    const one: IdleTurns = { key: 'k', turns: 1, countedEnd: 2000 }
    assert.equal(trackIdleTurns({ before: one, progressKey: 'k', lastTurnEndedAt: 3000, lastMessageAt: 1500 }).turns, 1)
  })
  it('starts with no record', () => {
    assert.deepEqual(trackIdleTurns({ progressKey: 'k', lastTurnEndedAt: 3000, lastMessageAt: 2500 }), { key: 'k', turns: 0, countedEnd: 3000 })
  })
  it('reaches the limit after two such turns', () => {
    const one = trackIdleTurns({ before: start, progressKey: 'k', lastTurnEndedAt: 2000, lastMessageAt: 1500 })
    const two = trackIdleTurns({ before: one, progressKey: 'k', lastTurnEndedAt: 4000, lastMessageAt: 3000 })
    assert.equal(two.turns, IDLE_TURNS_AT)
  })
})

describe('detail and key', () => {
  it('names the limit and the recommended step', () => {
    const text = idleTurnsDetail({ key: 'k', turns: IDLE_TURNS_AT, countedEnd: 1 })
    assert.ok(text.includes('reads mail but does not act'))
    assert.ok(text.includes('direct terminal prompt'))
    assert.ok(text.includes('replace the session'))
  })
  it('the progress key changes with tip, pull request, review and owner question', () => {
    const base = { tip: 'a', prHead: 'p', prMerged: false, reviewHead: 'r', ownerQuestionOpen: false }
    const keys = new Set([
      progressKeyOf(base),
      progressKeyOf({ ...base, tip: 'b' }),
      progressKeyOf({ ...base, prHead: 'q' }),
      progressKeyOf({ ...base, prMerged: true }),
      progressKeyOf({ ...base, reviewHead: 's' }),
      progressKeyOf({ ...base, ownerQuestionOpen: true })
    ])
    assert.equal(keys.size, 6)
  })
})

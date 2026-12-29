/** What the owner is told about the driver's folder (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CLOSED_SHOWN_MS, TOLD_AGAIN_MS, closedText, shownClosing, trackFolder } from './driver-folder-health'

const T = Date.UTC(2026, 0, 2, 3, 4)
const SAFE = { problem: null, unsafe: false }
const OPEN = { problem: 'it can be changed', unsafe: true }
const HOUR = 60 * 60_000

const at = (now: number) => ({ dir: '/d', now })

describe('trackFolder', () => {
  it('notifies once for each stretch in which others may write there', () => {
    const first = trackFolder({}, undefined, OPEN, at(T))
    assert.equal(first.notify.length, 1)
    const second = trackFolder(first.told, undefined, OPEN, at(T + 1))
    assert.deepEqual([second.notify, second.told], [[], { unsafe: true }])
    const safe = trackFolder(second.told, undefined, SAFE, at(T + 2))
    assert.deepEqual(safe, { told: {}, notify: [], journal: [] })
    assert.equal(trackFolder(safe.told, undefined, OPEN, at(T + 3)).notify.length, 1)
  })

  it('writes a line for every closing, but notifies at most once a day of a folder that keeps being opened', () => {
    const first = trackFolder({}, undefined, { ...SAFE, closedAt: T }, at(T))
    assert.deepEqual([first.journal, first.notify], [[closedText('/d', T)], [closedText('/d', T)]])
    assert.match(closedText('/d', T), /on 2026-01-02 at 03:04 UTC/)
    const soon = trackFolder(first.told, undefined, { ...SAFE, closedAt: T + HOUR }, at(T + HOUR))
    assert.deepEqual([soon.journal.length, soon.notify.length, soon.told], [1, 0, { closedAt: T + HOUR, toldAt: T }])
    const later = trackFolder(soon.told, undefined, { ...SAFE, closedAt: T + TOLD_AGAIN_MS }, at(T + TOLD_AGAIN_MS))
    assert.deepEqual([later.notify.length, later.told.toldAt], [1, T + TOLD_AGAIN_MS])
  })

  it('believes nothing the heartbeat says of what was told', () => {
    for (const stored of [{ unsafe: true }, { closedAt: T, toldAt: T }, { unsafe: true, closedAt: 9 * T, toldAt: 9 * T }]) {
      const { notify, health } = trackFolder({}, stored, { ...OPEN, closedAt: T }, at(T))
      assert.deepEqual([notify.length, health?.closedAt], [2, T])
    }
  })

  it('tells again after the clock was set back', () => {
    const { notify, health } = trackFolder({ closedAt: T + HOUR, toldAt: T + HOUR }, undefined, { ...SAFE, closedAt: T }, at(T))
    assert.deepEqual([notify.length, health?.closedAt], [1, T])
  })
})

describe('shownClosing', () => {
  it('keeps the line for a while, from memory or from the heartbeat', () => {
    for (const [told, stored] of [[{ closedAt: T }, undefined], [{}, { closedAt: T, text: 'planted' }], [{ closedAt: T }, { closedAt: T + 1 }]] as const) {
      assert.deepEqual(shownClosing(told, stored, at(T + CLOSED_SHOWN_MS - 1)), { closedAt: T, text: closedText('/d', T) })
      assert.equal(shownClosing(told, stored, at(T + CLOSED_SHOWN_MS)), undefined)
    }
  })

  it('takes nothing from the heartbeat that it cannot use, nor a time still to come', () => {
    for (const stored of [undefined, null, 'x', {}, { closedAt: 'now' }, { closedAt: 1e20 }, { closedAt: -1e20 }, { closedAt: T + 1 }]) assert.equal(shownClosing({}, stored, at(T)), undefined)
  })
})

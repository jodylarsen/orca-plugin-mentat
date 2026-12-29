/** What the owner is told about the driver's folder (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CLOSED_SHOWN_MS, TOLD_AGAIN_MS, closedText, storedFolder, trackFolder } from './driver-folder-health'

const T = Date.UTC(2026, 0, 2, 3, 4)
const SAFE = { problem: null, unsafe: false }
const OPEN = { problem: 'it can be changed', unsafe: true }
const HOUR = 60 * 60_000

describe('trackFolder', () => {
  it('notifies once for each stretch in which others may write there', () => {
    const first = trackFolder(undefined, OPEN, { dir: '/d', now: T })
    assert.equal(first.notify.length, 1)
    const second = trackFolder(first.health, OPEN, { dir: '/d', now: T + 1 })
    assert.deepEqual([second.notify, second.health], [[], { unsafe: true }])
    const safe = trackFolder(second.health, SAFE, { dir: '/d', now: T + 2 })
    assert.deepEqual(safe, { notify: [], journal: [] })
    assert.equal(trackFolder(undefined, OPEN, { dir: '/d', now: T + 3 }).notify.length, 1)
  })

  it('writes a line for every closing, but notifies at most once a day of a folder that keeps being opened', () => {
    const first = trackFolder(undefined, { ...SAFE, closedAt: T }, { dir: '/d', now: T })
    assert.deepEqual([first.journal, first.notify], [[closedText('/d', T)], [closedText('/d', T)]])
    assert.match(closedText('/d', T), /on 2026-01-02 at 03:04 UTC/)
    const soon = trackFolder(first.health, { ...SAFE, closedAt: T + HOUR }, { dir: '/d', now: T + HOUR })
    assert.deepEqual([soon.journal.length, soon.notify.length, soon.health?.closedAt, soon.health?.toldAt], [1, 0, T + HOUR, T])
    const later = trackFolder(soon.health, { ...SAFE, closedAt: T + TOLD_AGAIN_MS }, { dir: '/d', now: T + TOLD_AGAIN_MS })
    assert.deepEqual([later.notify.length, later.health?.toldAt], [1, T + TOLD_AGAIN_MS])
  })

  it('keeps the line for a while', () => {
    const { health } = trackFolder(undefined, { ...SAFE, closedAt: T }, { dir: '/d', now: T })
    assert.equal(trackFolder(health, SAFE, { dir: '/d', now: T + CLOSED_SHOWN_MS - 1 }).health?.closedAt, T)
    assert.equal(trackFolder(health, SAFE, { dir: '/d', now: T + CLOSED_SHOWN_MS }).health, undefined)
  })

  it('tells of a folder that was closed and is open again', () => {
    const both = trackFolder(undefined, { ...OPEN, closedAt: T }, { dir: '/d', now: T })
    assert.deepEqual([both.notify.length, both.health?.unsafe, both.health?.closedAt], [2, true, T])
  })
})

describe('storedFolder', () => {
  it('takes nothing it cannot use', () => {
    for (const value of [undefined, null, 'x', {}, { unsafe: 'yes' }, { closedAt: 'now', toldAt: 1 }, { closedAt: 1e20, toldAt: 1 }]) assert.equal(storedFolder(value), undefined)
    assert.deepEqual(storedFolder({ closedAt: T, toldAt: 'x', text: 'planted' }), { closedAt: T, toldAt: T })
  })
})

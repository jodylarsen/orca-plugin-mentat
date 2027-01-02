import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { acquireSlot } from './pr-review'
import { QUEUE_STALE_MS, joinQueue, leaveQueue, newOrder, waitingAhead } from './pr-review-queue'

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'queue-'))
/** A process id that is not alive: that of a child that has ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid as number

describe('order in the queue', () => {
  it('sorts by the time a run started, then by its own suffix', () => {
    assert.ok(newOrder(1000) < newOrder(2000))
    assert.ok(newOrder(999) < newOrder(1000))
    assert.notEqual(newOrder(1000), newOrder(1000))
  })

  it('counts the live runs ahead, and forgets a run that is gone or went silent', () => {
    const dir = tempDir()
    const first = newOrder(1000)
    const second = newOrder(2000)
    const third = newOrder(3000)
    joinQueue(dir, first, 10_000, process.pid)
    joinQueue(dir, second, 10_000, process.pid)
    joinQueue(dir, third, 10_000, process.pid)
    assert.equal(waitingAhead(dir, third, 10_000), 2)
    assert.equal(waitingAhead(dir, first, 10_000), 0)
    leaveQueue(dir, first)
    assert.equal(waitingAhead(dir, third, 10_000), 1)
    joinQueue(dir, first, 10_000, deadPid())
    assert.equal(waitingAhead(dir, third, 10_000), 1, 'a run that is gone is not ahead')
    assert.equal(fs.readdirSync(path.join(dir, 'queue')).length, 2, 'and its ticket is taken away')
    assert.equal(waitingAhead(dir, third, 10_000 + QUEUE_STALE_MS + 1), 0, 'a run that has not said it waits for long is not ahead')
  })
})

describe('taking a slot in order', () => {
  /** Two slots' worth of fake locks: `free` says how many are free. */
  function pool(free: number) {
    const state = { free }
    const tryLock = async () => (state.free > 0 ? (state.free--, () => { state.free++ }) : null)
    return { state, tryLock }
  }
  const clock = () => {
    const c = { now: 100_000 }
    return { c, sleep: async (ms: number) => { c.now += ms } }
  }

  it('gives a free slot to the run that started first, though a later run asks first', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(0)
    const order: string[] = []
    const early = newOrder(1000)
    const late = newOrder(2000)
    const take = (name: string, ord: string) => acquireSlot(dir, 1, sleep, undefined, 20_000, { order: ord, now: () => c.now, tryLock: p.tryLock }).then((release) => { order.push(name); return release })
    const lateRun = take('late', late)
    await Promise.resolve()
    const earlyRun = take('early', early)
    await sleep(0)
    p.state.free = 1
    const release = await Promise.race([earlyRun, lateRun.then(() => { throw new Error('late run went first') })])
    release()
    assert.deepEqual(order, ['early'])
    await lateRun
    assert.deepEqual(order, ['early', 'late'])
  })

  it('reports the place in line and how long the run has waited, and nothing once it has a slot', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(0)
    const ahead = newOrder(1000)
    joinQueue(dir, ahead, c.now, process.pid)
    const notes: unknown[] = []
    const mine = newOrder(2000)
    let polls = 0
    const run = acquireSlot(dir, 1, async (ms) => { await sleep(ms); if (++polls === 2) { leaveQueue(dir, ahead); p.state.free = 1 } }, undefined, 20_000, { order: mine, now: () => c.now, tryLock: p.tryLock, onQueued: (n) => notes.push(n) })
    await run
    assert.deepEqual(notes[0], { position: 2, waitedMs: 0 })
    assert.deepEqual(notes[1], { position: 2, waitedMs: 20_000 })
    assert.equal(notes.at(-1), null)
    assert.equal(fs.existsSync(path.join(dir, 'queue', `${mine}.ticket`)), false)
  })

  it('takes a slot at once when nobody is ahead, and ignores the queue when it has no order', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(1)
    await acquireSlot(dir, 1, sleep, undefined, 20_000, { order: newOrder(5), now: () => c.now, tryLock: p.tryLock })
    assert.equal(p.state.free, 0)
    const q = pool(1)
    joinQueue(dir, newOrder(1), c.now, process.pid)
    await acquireSlot(dir, 1, sleep, undefined, 20_000, { tryLock: q.tryLock })
    assert.equal(q.state.free, 0)
  })

  it('lets runs take free slots together when there are several, with no long wait', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(3)
    const slept: number[] = []
    const runs = [newOrder(1), newOrder(2), newOrder(3)].map((ord) => acquireSlot(dir, 3, async (ms) => { slept.push(ms); await sleep(ms) }, undefined, 20_000, { order: ord, now: () => c.now, tryLock: p.tryLock }))
    await Promise.all(runs)
    assert.equal(p.state.free, 0)
    assert.ok(slept.every((ms) => ms < 20_000), JSON.stringify(slept))
  })

  it('keeps the slot when tidying the line or the notes fails after it was taken', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(1)
    const release = await acquireSlot(dir, 1, sleep, undefined, 20_000, { order: newOrder(1), now: () => c.now, tryLock: p.tryLock, onQueued: () => { throw new Error('note cannot be removed') } })
    assert.equal(p.state.free, 0)
    release()
    assert.equal(p.state.free, 1)
  })

  it('leaves a waiter in the line when its ticket cannot be read, and when the line cannot be listed', () => {
    const dir = tempDir()
    const first = newOrder(1000)
    joinQueue(dir, first, 10_000, process.pid)
    const file = path.join(dir, 'queue', `${first}.ticket`)
    fs.rmSync(file)
    fs.mkdirSync(file)
    assert.equal(waitingAhead(dir, newOrder(2000), 10_000), 1, 'a read that fails is no reason to drop a waiter')
    assert.ok(fs.existsSync(file))
    const other = tempDir()
    fs.writeFileSync(path.join(other, 'queue'), 'not a folder')
    assert.equal(waitingAhead(other, newOrder(2000), 10_000), 1)
  })

  it('keeps going when the note of the line cannot be written while it waits', async () => {
    const dir = tempDir()
    const { c, sleep } = clock()
    const p = pool(0)
    let polls = 0
    const release = await acquireSlot(dir, 1, async (ms) => { await sleep(ms); if (++polls === 2) p.state.free = 1 }, undefined, 20_000, { order: newOrder(1), now: () => c.now, tryLock: p.tryLock, onQueued: () => { throw new Error('disk full') } })
    assert.equal(p.state.free, 0)
    release()
  })
})

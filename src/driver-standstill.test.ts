/** A driver in `act` mode that can do nothing for a reason of its own tells the owner once (docs/session-driver.md section 7). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { readHeartbeat } from './driver-store'
import { MINUTE, session, tree } from './fixtures/driver-fakes-world'
import { serviceFake, type ServiceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const UNREAD = 'the paused projects could not be read'

const start = (plugin = {}): ServiceFake => serviceFake(dirs, plugin, [session('s1'), tree({ dirty: 1 })])

async function passes(s: ServiceFake, count: number): Promise<void> {
  for (let i = 0; i < count; i++) await s.pass(2 * MINUTE)
}

describe('a driver that cannot act', () => {
  it('says so once, at the third pass in a row, with the reason', async () => {
    const s = start()
    s.world.holdError = UNREAD
    await passes(s, 2)
    assert.deepEqual(s.world.notes, [])
    await passes(s, 1)
    assert.equal(s.world.notes.length, 1)
    assert.match(s.world.notes[0], /^The driver sends and starts nothing: .*the paused projects could not be read.*3 passes in a row/)
    await passes(s, 3)
    assert.deepEqual([s.world.notes.length, s.world.sent.length], [1, 0])
  })

  it('a pass that can act ends the stretch', async () => {
    const s = start()
    s.world.holdError = UNREAD
    await passes(s, 2)
    s.world.holdError = ''
    await passes(s, 1)
    assert.equal(s.world.sent.length, 1)
    s.world.holdError = UNREAD
    await passes(s, 2)
    assert.deepEqual(s.world.notes, [])
    await passes(s, 2)
    assert.equal(s.world.notes.length, 1)
  })

  it('a reload neither starts the count again nor repeats what was told', async () => {
    const s = start()
    s.world.holdError = UNREAD
    await passes(s, 2)
    s.reload()
    await passes(s, 1)
    assert.equal(s.world.notes.length, 1)
    s.reload()
    await passes(s, 4)
    assert.equal(s.world.notes.length, 1)
  })

  it('another reason in the same stretch counts on and is not told again', async () => {
    const s = start()
    s.world.holdError = UNREAD
    await passes(s, 2)
    s.world.holdError = ''
    s.world.truncated = true
    await passes(s, 1)
    assert.equal(s.world.notes.length, 1)
    assert.doesNotMatch(s.world.notes[0], /paused projects/)
    s.world.truncated = false
    s.world.holdError = UNREAD
    await passes(s, 3)
    assert.equal(s.world.notes.length, 1)
  })

  it('counts a pass that broke off because it is not known which session is the supervisor', async () => {
    const s = start()
    s.deps.facts.roles = () => Promise.reject(new Error('the supervisor is not known'))
    s.reload()
    await passes(s, 4)
    assert.equal(s.world.notes.length, 1)
    assert.match(s.world.notes[0], /supervisor is not known/)
  })

  it('redacts the reason before it is cut', async () => {
    const s = start()
    const token = `ghp_${'a1B2'.repeat(9)}`
    s.world.holdError = `${'x '.repeat(130)}${token} ${'y'.repeat(500)}`
    await passes(s, 3)
    assert.equal(s.world.notes.length, 1)
    assert.doesNotMatch(s.world.notes[0], /ghp_/)
    assert.ok(s.world.notes[0].length < 450)
  })

  it('says it also when the heartbeat cannot be written', async () => {
    const s = start()
    const { heartbeatPath } = s.deps.paths
    // A folder in its place: nothing can be renamed onto it.
    fs.mkdirSync(`${heartbeatPath}/in-the-way`, { recursive: true })
    s.world.holdError = UNREAD
    await passes(s, 5)
    assert.equal(s.world.notes.length, 1)
  })

  it('says nothing where it only observes, and observing ends the stretch', async () => {
    for (const plugin of [{ driverMode: 'observe' as const }, { driverActProjects: '' }]) {
      const s = start(plugin)
      s.world.holdError = UNREAD
      await passes(s, 4)
      assert.deepEqual([s.world.notes, readHeartbeat(s.deps.paths)?.standstill], [[], undefined])
    }
    const s = start()
    s.world.holdError = UNREAD
    await passes(s, 2)
    s.set({ driverMode: 'observe' })
    await passes(s, 1)
    s.set({ driverMode: 'act' })
    await passes(s, 2)
    assert.deepEqual(s.world.notes, [])
  })
})

/** What the owner is told of a stall while a message is due (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { after, it } from 'node:test'
import { MINUTE, session, tree } from './fixtures/driver-fakes-world'
import { serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

it('a stall is notified once, also when a message is due at the same moment, and the message goes out', async () => {
  const fake = serviceFake(dirs, { driverMode: 'observe' }, [session('s1'), tree({ dirty: 1 })])
  await fake.pass()
  // The first message becomes due in the pass that finds the stall.
  fake.set({ driverMode: 'act' })
  await fake.pass(120 * MINUTE)
  assert.deepEqual([fake.world.sent.length, fake.world.notes.length], [1, 1])
  assert.match(fake.world.notes[0], /no change for 120 minutes/)
  for (let i = 0; i < 3; i++) await fake.pass(2 * MINUTE)
  assert.deepEqual([fake.world.sent.length, fake.world.notes.length, fake.listed()], [1, 1, ['s1']])
})

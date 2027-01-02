/** When a cut-off turn is over (docs/session-driver.md section 4.1): at any evidence of a newer turn that did not itself fail. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { MINUTE, session, tree } from './fixtures/driver-fakes-world'
import { serviceFake, type ServiceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const paneKey = 'tab-s1:leaf-s1'
const NEW_TIP = tree({ tip: 'e'.repeat(40), ahead: 1 })
const ended = (s: ServiceFake, outcome: string): void => s.service().onAgentStatusEvent({ paneKey, state: 'done', mainAgent: { state: 'done', outcome } })
const working = (s: ServiceFake): void => s.service().onAgentStatusEvent({ paneKey, state: 'working', mainAgent: { state: 'working' } })
const commits = (s: ServiceFake): void => void s.world.trees.set('/work/s1', NEW_TIP)
const state = (s: ServiceFake): string => s.record('s1').state

/** A session whose turn failed, seen by one pass. No message goes out yet: the idle time runs. */
async function cutOff(): Promise<ServiceFake> {
  const s = serviceFake(dirs, {}, [session('s1'), tree({ ahead: 1 })])
  s.world.sessions[0].updatedAt = s.world.now
  ended(s, 'failure')
  await s.pass(1)
  assert.equal(state(s), 'interrupted')
  s.world.now += MINUTE
  return s
}
const step = (s: ServiceFake): string => /Do this now: (.*)/.exec(s.world.sent.at(-1)?.body ?? '')?.[1] ?? ''

describe('an interruption is over', () => {
  const newerTurns: Array<[string, (s: ServiceFake) => void | Promise<void>]> = [
    ['with a reload, by a turn that committed', (s) => { s.reload(); commits(s) }],
    ['by a turn that was superseded', (s) => { working(s); ended(s, 'superseded') }],
    ['by a turn that committed and was superseded', (s) => { working(s); commits(s); ended(s, 'superseded') }],
    ['by a turn that ended well', (s) => { working(s); commits(s); ended(s, 'success') }],
    ['by a turn that ended without a known outcome', (s) => { working(s); ended(s, 'unconfirmed') }],
    ['by a turn a pass saw', async (s) => {
      s.world.sessions[0].state = 'working'
      working(s)
      await s.pass()
      s.world.sessions[0].state = 'done'
      commits(s)
    }],
    ['by a commit, when no event told of the turn', commits]
  ]
  for (const [name, turn] of newerTurns) {
    it(name, async () => {
      const s = await cutOff()
      await turn(s)
      s.world.now += MINUTE
      s.world.sessions[0].updatedAt = s.world.now - 1
      for (let i = 0; i < 2; i++) {
        await s.pass()
        assert.equal(state(s), 'needs_push', `pass ${i + 1}`)
      }
      await s.pass(20 * MINUTE)
      assert.match(step(s), /^push your commits/)
    })
  }
})

describe('an interruption stays', () => {
  const stays: Array<[string, (s: ServiceFake) => void | Promise<void>]> = [
    ['through a reload', (s) => s.reload()],
    ['when the next turn failed too', (s) => { working(s); ended(s, 'failure') }],
    ['when the next turn committed and failed', (s) => { working(s); commits(s); ended(s, 'failure') }],
    ['when the next turn committed and failed, and the plugin is loaded again', async (s) => {
      working(s)
      commits(s)
      ended(s, 'failure')
      await s.pass(1)
      s.reload()
    }],
    ['when git could not be read as it began, and has another commit than before it', async (s) => {
      s.world.trees.set('/work/s1', tree({ fails: true }))
      working(s)
      ended(s, 'failure')
      await s.pass(1)
      s.reload()
    }]
  ]
  for (const [name, then] of stays) {
    it(name, async () => {
      const s = await cutOff()
      await then(s)
      s.world.now += MINUTE
      if (s.world.trees.get('/work/s1')?.fails) commits(s)
      await s.pass()
      assert.equal(state(s), 'interrupted')
      await s.pass(20 * MINUTE)
      assert.match(step(s), /^your last turn was cut off/)
    })
  }
})

describe('an owner action before the pass that would see the failed turn', () => {
  for (const [name, plugin] of [['', {}], [' with the resume step switched off', { driverDisabledRules: 'interrupted' }]] as const) {
    it(`does not make the driver forget it${name}`, async () => {
      const s = serviceFake(dirs, plugin, [session('s1', { state: 'working' }), tree({ dirty: 1 })])
      await s.pass()
      assert.equal(state(s), 'working')
      s.world.now += MINUTE
      ended(s, 'failure')
      const { workKey, workRev } = s.row('s1')!
      assert.deepEqual(await s.service().setCriteria({ key: 'local:s1', workKey, workRev, criteria: ['committed'] }), { ok: true })
      s.world.sessions[0].state = 'done'
      s.world.sessions[0].updatedAt = s.world.now
      for (let i = 0; i < 2; i++) {
        await s.pass(20 * MINUTE)
        assert.equal(state(s), 'interrupted', `pass ${i + 1}`)
      }
      // Never the ordinary message, which says nothing of the turn that was cut off.
      assert.equal(s.world.sent.length, name ? 0 : 1)
      if (!name) assert.doesNotMatch(step(s), /^commit/)
    })
  }
})

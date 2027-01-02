/** A pause comes before everything the driver could not read, and keeps a session out of the supervisor's check (docs/session-driver.md sections 4 and 4.5). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { HOUR, MINUTE, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const UNREAD = tree({ fails: true })
const MERGED = pullRequest({ merged: true, closed: true, ci: 'failure' })

describe('a paused session', () => {
  for (const before of ['had work', 'was never seen'] as const) {
    it(`is paused while git cannot be read, and raises nothing however long that lasts: ${before}`, async () => {
      const s = serviceFake(dirs, {}, [session('s1'), before === 'had work' ? tree({ dirty: 1 }) : UNREAD])
      if (before === 'had work') await s.pass()
      const sent = s.world.sent.length
      s.world.paused.add('example')
      s.world.trees.set('/work/s1', UNREAD)
      for (const wait of [2 * MINUTE, 3 * HOUR, 2 * MINUTE]) await s.pass(wait)
      assert.deepEqual([s.record('s1').state, s.record('s1').rule, s.world.notes, s.listed(), s.world.sent.length], ['paused', 'paused', [], [], sent])
      assert.doesNotMatch(s.service().note(), /s1/)

      s.world.paused.clear()
      await s.pass(2 * MINUTE)
      assert.deepEqual([s.record('s1').state, s.world.notes.length], ['unknown', 0])
      await s.pass(3 * HOUR)
      assert.equal(s.world.notes.length, 1)
      assert.match(s.service().note(), /s1/)
    })
  }

  it('still tells the owner that the git settings of its repository changed', async () => {
    const s = serviceFake(dirs, {}, [session('s1'), tree({ filtered: true, dirty: 1 })])
    let asked = 0
    s.world.gitConfig = () => (++asked % 2 ? 'filter.lfs.clean\nx\0' : 'filter.other.clean\nx\0')
    s.world.paused.add('example')
    await s.pass()
    assert.equal(s.record('s1').state, 'paused')
    assert.equal(s.world.notes.length, 1)
    assert.match(s.world.notes[0], /git filters/)
    assert.doesNotMatch(s.service().note(), /s1/)
  })

  it('without a work item stays unmanaged', async () => {
    const s = serviceFake(dirs, {}, [session('s1'), tree({ branch: 'main', aheadOfBase: 0 })])
    s.world.paused.add('example')
    await s.pass()
    assert.deepEqual([s.record('s1').state, s.record('s1').rule], ['unmanaged', 'no-work'])
  })

  it('has its merge without a check told of and listed, and is not in the check', async () => {
    const s = serviceFake(dirs, {}, [session('s1'), tree()])
    s.world.pr = MERGED
    s.world.paused.add('example')
    await s.pass()
    assert.deepEqual([s.record('s1').state, s.world.notes.length, s.listed()], ['paused', 1, ['s1']])
    assert.match(s.world.notes[0], /PR #7 was merged without ci-green/)
    assert.doesNotMatch(s.service().note(), /s1/)
    // Back on the base branch it has no work item, and the merge still waits for the owner.
    s.world.trees.set('/work/s1', tree({ branch: 'main', aheadOfBase: 0 }))
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.listed()], ['unmanaged', ['s1']])
    assert.doesNotMatch(s.service().note(), /s1/)
    s.world.paused.clear()
    await s.pass(2 * MINUTE)
    assert.match(s.service().note(), /s1/)
    assert.equal(s.world.notes.length, 1)
  })
})

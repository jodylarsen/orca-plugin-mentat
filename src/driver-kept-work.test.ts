/** What the owner said about work waits for the next session in its worktree (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import type { DriverRecord } from './driver-types'
import { HOUR, MINUTE, pullRequest, session, tree, type FakeTree } from './fixtures/driver-fakes-world'
import { serviceFake, type ServiceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const DAY = 24 * HOUR
const WORKTREE = '/work/s1'
const MAIN = tree({ branch: 'main', aheadOfBase: 0, upstream: 'origin/main' })
const shaBy = (n: number): string => String(n).repeat(40)
const archived = (s: ServiceFake): number => (fs.existsSync(s.deps.paths.archiveDir) ? fs.readdirSync(s.deps.paths.archiveDir).length : 0)

async function withCriteria(s: ServiceFake, ...criteria: string[]): Promise<void> {
  const { workKey, workRev } = s.row('s1')!
  assert.deepEqual(await s.service().setCriteria({ key: 'local:s1', workKey, workRev, criteria }), { ok: true })
}

/** `s1` had its worktree like `t`, `shape` is what happened then, and it is gone since. */
async function leftBehind(t: FakeTree, shape: (s: ServiceFake) => Promise<void>): Promise<ServiceFake> {
  const s = serviceFake(dirs, {}, [session('s1'), t])
  await s.pass()
  await shape(s)
  await s.pass(2 * MINUTE)
  s.world.sessions = []
  return s
}

async function nextSession(s: ServiceFake, t: FakeTree): Promise<DriverRecord> {
  s.world.add([session('s2', { worktree: WORKTREE, updatedAt: s.world.now }), t])
  await s.pass(2 * MINUTE)
  return s.record('s2')
}

const kinds = ({ work }: DriverRecord): string[] | undefined => work?.criteria.map((c) => c.kind)

/** Three heads whose CI failed: the cap on such rounds. */
async function capped(s: ServiceFake): Promise<void> {
  for (const n of [1, 2, 3]) {
    s.world.trees.set(WORKTREE, tree({ tip: shaBy(n) }))
    s.world.pr = pullRequest({ head: shaBy(n), ci: 'failure' })
    await s.pass(2 * MINUTE)
  }
  assert.equal(s.record('s1').rule, 'round-cap')
}

describe('work the owner shaped, whose session has been gone for 25 hours', () => {
  for (const between of [false, true]) {
    const words = between ? 'with a pass in between' : 'without a pass in between'
    const wait = async (s: ServiceFake): Promise<void> => {
      if (between) await s.pass(24 * HOUR + 30 * MINUTE)
      s.world.now += between ? 30 * MINUTE : 25 * HOUR
    }

    for (const [name, t] of [['clean', tree()], ['dirty', tree({ dirty: 1 })]] as const) {
      it(`keeps the owner's criteria: ${name}, ${words}`, async () => {
        const s = await leftBehind(t, (x) => withCriteria(x, 'committed', 'owner-accepted'))
        await wait(s)
        const { work } = await nextSession(s, t)
        assert.deepEqual([work?.source, work?.criteria.map((c) => c.kind)], ['owner', ['committed', 'owner-accepted']])
      })
    }

    it(`keeps the owner's criteria of finished work: ${words}`, async () => {
      const s = await leftBehind(tree(), (x) => withCriteria(x, 'committed'))
      assert.equal(s.record('s1').state, 'done')
      await wait(s)
      assert.deepEqual(kinds(await nextSession(s, tree({ dirty: 1 }))), ['committed'])
    })

    it(`keeps an acceptance: ${words}`, async () => {
      const s = await leftBehind(tree(), async (x) => {
        await withCriteria(x, 'committed', 'owner-accepted')
        await x.pass(2 * MINUTE)
        const { workKey, workRev, tip } = x.row('s1')!
        assert.deepEqual(await x.service().accept({ key: 'local:s1', workKey, workRev, tip }), { ok: true })
      })
      await wait(s)
      const { work, state } = await nextSession(s, tree())
      assert.deepEqual([typeof work?.acceptedAt, work?.acceptedTip, state], ['number', tree().tip, 'done'])
    })

    it(`keeps a cap that was reached, and its counts: ${words}`, async () => {
      const s = await leftBehind(tree(), capped)
      await wait(s)
      const { failedCiHeads, roundCap, rule } = await nextSession(s, tree({ tip: shaBy(3) }))
      assert.deepEqual([failedCiHeads, roundCap?.rule, rule], [[1, 2, 3].map(shaBy), 'fix-ci', 'round-cap'])
    })

    it(`keeps them for a branch the session had left: ${words}`, async () => {
      const s = await leftBehind(tree(), async (x) => {
        await capped(x)
        x.world.trees.set(WORKTREE, MAIN)
      })
      assert.equal(s.record('s1').state, 'unmanaged')
      await wait(s)
      assert.equal((await nextSession(s, tree({ tip: shaBy(3) }))).roundCap?.rule, 'fix-ci')
    })
  }
})

describe('the record of such work', () => {
  const finished = () => leftBehind(tree(), (x) => withCriteria(x, 'committed'))

  it('is quiet after a day, and archived after 14', async () => {
    const s = await finished()
    s.world.gitCwds.length = 0
    await s.pass(2 * DAY)
    assert.deepEqual([archived(s), s.listed(), s.row('s1'), s.world.gitCwds.length], [0, [], undefined, 0])
    await s.pass(12 * DAY)
    assert.equal(archived(s), 1)
  })

  it('is quiet too while the worktree is on another branch, and still there for the session that comes back', async () => {
    const own = tree({ dirty: 1 })
    const s = await leftBehind(own, (x) => withCriteria(x, 'committed', 'owner-accepted'))
    s.world.trees.set(WORKTREE, MAIN)
    await s.pass(2 * DAY)
    assert.deepEqual([archived(s), s.listed()], [0, ['s1']])
    await s.pass(DAY)
    assert.deepEqual([archived(s), s.listed(), s.row('s1')], [0, [], undefined])
    assert.deepEqual(kinds(await nextSession(s, own)), ['committed', 'owner-accepted'])
  })

  it('is archived at once when the worktree goes', async () => {
    const s = await finished()
    await s.pass(2 * DAY)
    s.world.trees.clear()
    await s.pass(2 * MINUTE)
    assert.equal(archived(s), 1)
  })

  for (const [name, own, criteria] of [['finished', tree(), ['committed']], ['unfinished', tree({ dirty: 1 }), ['committed', 'owner-accepted']]] as const) {
    it(`is not taken over any more once its time is over, by the first pass after a long stop either: ${name}`, async () => {
      const s = await leftBehind(own, (x) => withCriteria(x, ...criteria))
      s.world.now += 15 * DAY
      const { work } = await nextSession(s, tree({ dirty: 1 }))
      assert.deepEqual([work?.source, archived(s)], ['default', 1])
      assert.notDeepEqual(work?.criteria.map((c) => c.kind), criteria)
    })
  }

  it('is taken over on its last day', async () => {
    const s = await finished()
    s.world.now += 14 * DAY - HOUR
    assert.deepEqual(kinds(await nextSession(s, tree({ dirty: 1 }))), ['committed'])
  })
})

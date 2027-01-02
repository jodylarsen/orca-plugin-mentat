/** How long work whose session is gone stays on the owner's list (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths } from './driver-store'
import type { PluginSettings } from './protocol'
import { isFolderGone } from './driver-wiring'
import { FakeWorld, HOUR, MINUTE, actSettings, policyWith, pullRequest, session, tree, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordFiles, recordOf } from './fixtures/driver-fakes-pass'
import { acknowledge, serviceFake, type ServiceFake } from './fixtures/driver-service-fake'

const DAY = 24 * HOUR
const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** A session with this worktree that was judged once and is gone since. */
async function lost(t: FakeTree, over: Partial<PluginSettings> = {}, prepare: (world: FakeWorld) => void = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-lost-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1'), t])
  prepare(world)
  const deps = passDeps(world, dir, { settings: actSettings(over) })
  await runDriverPass(deps)
  world.sessions = []
  const after = async (wait: number) => {
    world.now += wait
    const { view, errors } = await runDriverPass(deps)
    assert.deepEqual(errors, [])
    return view.escalations.map((s) => [s.key, s.state])
  }
  const archived = (): number => (fs.existsSync(driverPaths(dir).archiveDir) ? fs.readdirSync(driverPaths(dir).archiveDir).length : 0)
  return { dir, world, after, archived }
}
const LISTED = [['local:s1', 'session_lost']]

describe('lost work', () => {
  for (const driverMode of ['act', 'observe'] as const) {
    it(`stays on the list while its worktree has it, for 14 days at most, and is told of once: ${driverMode}`, async () => {
      const { world, after, archived } = await lost(tree({ dirty: 6 }), { driverMode })
      for (const wait of [2 * MINUTE, 2 * DAY, 11 * DAY]) assert.deepEqual(await after(wait), LISTED)
      assert.equal(world.notes.length, driverMode === 'act' ? 1 : 0)
      assert.deepEqual([await after(DAY), archived()], [[], 1])
    })
  }

  it('is archived a day after its session was seen once the worktree is gone', async () => {
    const { world, after, archived } = await lost(tree({ dirty: 6 }))
    assert.deepEqual(await after(2 * MINUTE), LISTED)
    world.trees.clear()
    await after(22 * HOUR)
    assert.equal(archived(), 0)
    assert.deepEqual([await after(3 * HOUR), archived()], [[], 1])
  })

  it('is archived when the worktree goes later', async () => {
    const { world, after, archived } = await lost(tree({ dirty: 6 }))
    assert.deepEqual(await after(5 * DAY), LISTED)
    world.trees.clear()
    assert.deepEqual([await after(2 * MINUTE), archived()], [[], 1])
  })

  it('stays while git cannot read a worktree that is there', async () => {
    const { world, after, archived, dir } = await lost(tree({ dirty: 6 }))
    await after(2 * MINUTE)
    world.trees.set('/work/s1', tree({ dirty: 6, fails: true }))
    await after(2 * DAY)
    assert.deepEqual([archived(), recordOf(dir, 's1').state], [0, 'unknown'])
  })

  it('leaves the list when another session takes it over, and its old record goes after the day', async () => {
    const { dir, world, after } = await lost(tree({ dirty: 6 }))
    assert.deepEqual(await after(2 * DAY), LISTED)
    world.add([session('s2', { worktree: '/work/s1', updatedAt: world.now }), tree({ dirty: 6 })])
    assert.deepEqual(await after(2 * MINUTE), [])
    await after(2 * MINUTE)
    assert.deepEqual([recordFiles(dir).size, recordOf(dir, 's2').work?.branch], [1, 'feat-x'])
  })

  it('is not finished work: that is archived after a day, also with its worktree there', async () => {
    const { after, archived } = await lost(tree(), {}, (world) => void (world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })))
    assert.deepEqual([await after(2 * MINUTE), archived()], [[], 0])
    await after(25 * HOUR)
    assert.equal(archived(), 1)
  })
})

describe('lost work whose worktree is on another branch now', () => {
  const switches: Array<[string, Partial<FakeTree>]> = [
    ['another branch with edits of its own', { branch: 'feat-b', tip: 'b'.repeat(40), dirty: 1 }],
    ['the base branch', { branch: 'main', tip: 'c'.repeat(40), aheadOfBase: 0 }],
    ['no branch', { branch: '', tip: 'd'.repeat(40) }]
  ]
  for (const [what, change] of switches) {
    it(`stays the work of the branch it was on, and the reason says so: ${what}`, async () => {
      const { world, after, dir } = await lost(tree({ dirty: 6 }))
      assert.deepEqual(await after(2 * MINUTE), LISTED)
      world.trees.set('/work/s1', tree(change))
      world.prAsked.length = 0
      assert.deepEqual(await after(2 * MINUTE), LISTED)
      const { work, reason, pastWork } = recordOf(dir, 's1')
      assert.deepEqual([work?.branch, pastWork, world.notes.length], ['feat-x', undefined, 1], 'and it is told of once')
      assert.deepEqual(world.prAsked.map((q) => q.split(' ')[2]), ['feat-x'], 'its own pull request is asked for, once')
      assert.match(reason, what === 'no branch' ? /the worktree is now on no branch/ : /the worktree is now on another branch/)
    })
  }

  it('goes on when the worktree comes back', async () => {
    const { world, after, dir } = await lost(tree({ dirty: 6 }))
    await after(2 * MINUTE)
    world.trees.set('/work/s1', tree({ branch: 'feat-b' }))
    await after(2 * MINUTE)
    world.trees.set('/work/s1', tree({ dirty: 6 }))
    assert.deepEqual(await after(2 * DAY), LISTED)
    assert.doesNotMatch(recordOf(dir, 's1').reason, /another branch/)
  })

  it('is archived a day after its worktree was first seen on another branch, not after its session was', async () => {
    const { world, after, archived } = await lost(tree({ dirty: 6 }))
    assert.deepEqual(await after(3 * DAY), LISTED)
    world.trees.set('/work/s1', tree({ branch: 'feat-b' }))
    assert.deepEqual([await after(2 * MINUTE), archived()], [LISTED, 0])
    world.trees.set('/work/s1', tree({ branch: 'feat-c' }))
    assert.deepEqual([await after(23 * HOUR), archived()], [LISTED, 0])
    assert.deepEqual([await after(HOUR), archived()], [[], 1])
  })

  it('has its 14 days again when the worktree is back within the day', async () => {
    const own = tree({ dirty: 6 })
    const { world, after, archived, dir } = await lost(own)
    await after(3 * DAY)
    const visit = async (wait: number) => {
      world.trees.set('/work/s1', tree({ branch: 'feat-b' }))
      assert.deepEqual([await after(wait), archived()], [LISTED, 0])
      assert.equal(recordOf(dir, 's1').leftBranchAt, world.now)
      world.trees.set('/work/s1', own)
      assert.deepEqual([await after(20 * HOUR), archived()], [LISTED, 0])
      assert.equal(recordOf(dir, 's1').leftBranchAt, undefined)
    }
    await visit(2 * MINUTE)
    await visit(6 * HOUR)
    // 13 days and 22 hours since the session was seen.
    assert.deepEqual([await after(9 * DAY), archived()], [LISTED, 0])
    assert.deepEqual([await after(2 * HOUR), archived()], [[], 1])
  })

  it('has the day go on through a pass that finds no branch or no git', async () => {
    const { world, after, archived } = await lost(tree({ dirty: 6 }))
    await after(3 * DAY)
    for (const t of [{ branch: 'feat-b' }, { branch: '' }, { fails: true }]) {
      world.trees.set('/work/s1', tree(t))
      await after(12 * HOUR)
      assert.equal(archived(), 0)
    }
    world.trees.set('/work/s1', tree({ branch: 'feat-b' }))
    assert.deepEqual([await after(2 * MINUTE), archived()], [[], 1])
  })

  it('is not archived for a moment without a branch, as in a rebase', async () => {
    const { world, after, archived } = await lost(tree({ dirty: 6 }))
    world.trees.set('/work/s1', tree({ branch: '' }))
    assert.deepEqual([await after(2 * DAY), archived()], [LISTED, 0])
  })

  it('is no lost work when it was finished', async () => {
    const { world, after, dir } = await lost(tree(), {}, (w) => void (w.pr = pullRequest({ merged: true, closed: true, ci: 'success' })))
    await after(2 * MINUTE)
    world.trees.set('/work/s1', tree({ branch: 'feat-b', dirty: 1 }))
    assert.deepEqual(await after(2 * MINUTE), [])
    assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's1').work?.branch], ['done', 'feat-x'])
  })

  it('is not listed while its project is paused', async () => {
    const { world, after, dir } = await lost(tree({ dirty: 6 }))
    world.paused.add('example')
    world.trees.set('/work/s1', tree({ branch: 'feat-b' }))
    assert.deepEqual([await after(2 * MINUTE), recordOf(dir, 's1').state], [[], 'paused'])
  })
})

describe('a pull request merged after the session went and its worktree moved', () => {
  const moved = tree({ branch: 'feat-b', tip: 'b'.repeat(40), dirty: 1 })
  const MERGED = pullRequest({ merged: true, closed: true, ci: 'success' })
  const REVIEWED = { driverDefaultCriteria: 'committed,pushed,pr-open,ci-green,review-clean,pr-merged' }
  /** The session had pushed `t` with an open pull request, and is gone; the worktree moved. */
  async function movedAway(t: FakeTree = tree(), plugin: Partial<PluginSettings> = REVIEWED) {
    const s = serviceFake(dirs, plugin, [session('s1'), t])
    s.world.pr = pullRequest({ ci: 'pending' })
    await s.pass()
    s.world.sessions = []
    s.world.trees.set('/work/s1', moved)
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.listed(), s.record('s1').state], [['s1'], 'session_lost'])
    return s
  }
  const archived = (s: ServiceFake): number => (fs.existsSync(s.deps.paths.archiveDir) ? fs.readdirSync(s.deps.paths.archiveDir).length : 0)

  it('ends the work, with a mark for the review it lacks that waits for the owner', async () => {
    const s = await movedAway()
    s.world.pr = MERGED
    s.world.prAsked.length = 0
    await s.pass(2 * MINUTE)
    const { state, work, reason } = s.record('s1')
    assert.deepEqual([state, work?.uncheckedMerges?.map((m) => [m.pr, m.kinds])], ['done', [[MERGED.number, ['review-clean']]]])
    assert.match(reason, /now on another branch \("feat-b"\)\. The work is merged, without review-clean\./)
    assert.equal(s.world.prAsked.length, 1)
    await s.pass(3 * DAY)
    assert.deepEqual([s.listed(), archived(s)], [['s1'], 0], 'the merge waits for the owner')
    assert.deepEqual(await acknowledge(s, 's1'), { ok: true })
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.listed(), archived(s)], [[], 1])
  })

  it('ends the work without a mark when nothing was missing', async () => {
    const s = await movedAway(tree(), {})
    s.world.pr = MERGED
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.record('s1').work?.uncheckedMerges, s.listed()], ['done', undefined, []])
  })

  it('is seen in the very pass in which the day is over', async () => {
    const s = await movedAway()
    s.world.pr = MERGED
    await s.pass(2 * DAY)
    assert.deepEqual([s.record('s1').state, s.listed(), archived(s)], ['done', ['s1'], 0])
  })

  it('is not known while the forge does not answer: nothing is archived as unfinished then', async () => {
    const s = await movedAway()
    s.world.pr = null
    await s.pass(2 * DAY)
    assert.deepEqual([s.record('s1').state, archived(s)], ['unknown', 0])
    assert.match(s.record('s1').reason, /not known whether its work on "feat-x" is finished\. The pull request is not known/)
    s.world.pr = MERGED
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.listed()], ['done', ['s1']])
  })

  it('is no news when the forge answers again and it is still open', async () => {
    const s = await movedAway()
    const { pr } = s.world
    const told = s.world.notes.length
    s.world.pr = null
    await s.pass(2 * MINUTE)
    s.world.pr = pr
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.world.notes.length], ['session_lost', told])
  })

  it('does not account for changes that were never committed', async () => {
    const s = await movedAway(tree({ dirty: 6 }))
    for (const answer of [null, MERGED]) {
      s.world.pr = answer
      await s.pass(2 * MINUTE)
      assert.equal(s.record('s1').state, 'session_lost')
    }
    assert.equal(s.record('s1').work?.uncheckedMerges?.length, 1, 'and the merge is marked all the same')
  })

  it('does not count for commits it lacks', async () => {
    const s = await movedAway()
    s.world.pr = { ...MERGED, head: 'e'.repeat(40) }
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.record('s1').work?.uncheckedMerges], ['session_lost', undefined])
  })

  it('is not asked for at a repository the rules do not name', async () => {
    const { world, after, dir } = await lost(tree(), {}, (w) => void (w.pr = pullRequest({ ci: 'pending' })))
    world.policy = policyWith({ example: { base: 'main', repo: 'owner/other', gates: [] } })
    world.trees.set('/work/s1', moved)
    world.pr = MERGED
    world.prAsked.length = 0
    await assert.rejects(after(2 * MINUTE), /the project's rules name/)
    assert.deepEqual([world.prAsked, recordOf(dir, 's1').state], [[], 'session_lost'])
  })
})

describe('lost work with another session in its worktree', () => {
  const own = tree({ dirty: 6 })
  const other = tree({ branch: 'feat-b', tip: 'b'.repeat(40), dirty: 1 })
  /** `s1` is gone with changes on feat-x, and `s2` works on in the worktree as `t` has it. */
  async function joined(t: FakeTree) {
    const s = serviceFake(dirs, {}, [session('s1'), own])
    await s.pass()
    s.world.sessions = []
    s.world.add([session('s2', { worktree: '/work/s1', updatedAt: s.world.now }), t])
    await s.pass(2 * MINUTE)
    return s
  }

  it('stays on the list while the other one works on another branch, and is told of once', async () => {
    const s = await joined(other)
    await s.pass(2 * MINUTE)
    const { work, reason, pastWork } = s.record('s1')
    assert.deepEqual([s.listed(), s.record('s1').state, work?.branch, pastWork], [['s1'], 'session_lost', 'feat-x', undefined])
    assert.match(reason, /the worktree is now on another branch \("feat-b"\)/)
    assert.equal(s.world.notes.length, 1)
    assert.equal(s.record('s2').work?.branch, 'feat-b')
  })

  it('is taken over when the other one goes to its branch', async () => {
    const s = await joined(other)
    s.world.trees.set('/work/s1', own)
    await s.pass(2 * MINUTE)
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.listed(), s.record('s2').work?.branch, s.record('s1').work], [[], 'feat-x', null])
  })

  it('is not given up while git cannot be read', async () => {
    const s = await joined({ ...own, fails: true })
    assert.deepEqual([s.record('s1').state, s.record('s1').work?.branch, s.record('s1').pastWork], ['unknown', 'feat-x', undefined])
    s.world.trees.set('/work/s1', other)
    await s.pass(2 * MINUTE)
    assert.deepEqual(s.listed(), ['s1'])
  })
})

describe('work that is not driven because the default criteria cannot be used', () => {
  const UNUSABLE = { driverDefaultCriteria: 'committed,no-such-check' }
  async function undriven(t: FakeTree) {
    const s = serviceFake(dirs, {}, [session('s1'), t])
    await s.pass()
    const { work } = s.record('s1')
    s.set(UNUSABLE)
    await s.pass(2 * MINUTE)
    return { s, work }
  }

  it('is lost work, told of once, when its session goes meanwhile', async () => {
    const { s, work } = await undriven(tree({ dirty: 6 }))
    assert.deepEqual([s.row('s1')?.state, s.record('s1').work], ['unmanaged', work])
    assert.match(s.row('s1')?.reason ?? '', /is not driven: /)
    const [sent, notes] = [s.world.sent.length, s.world.notes.length]
    s.world.sessions = []
    // The first pass after the session went comes late.
    for (const wait of [2 * DAY, 2 * MINUTE]) {
      await s.pass(wait)
      assert.deepEqual([s.listed(), s.record('s1').state, s.world.notes.length], [['s1'], 'session_lost', notes + 1])
    }
    assert.equal(s.world.sent.length, sent)
  })

  it('is not archived at once when its worktree goes with the session, unless it was finished', async () => {
    for (const [t, merged, state] of [[tree({ dirty: 6 }), false, 'unknown'], [tree(), true, 'unmanaged']] as const) {
      const s = serviceFake(dirs, {}, [session('s1'), t])
      if (merged) s.world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
      await s.pass()
      s.set(UNUSABLE)
      await s.pass(2 * MINUTE)
      s.world.sessions = []
      s.world.trees.clear()
      await s.pass(2 * MINUTE)
      assert.equal(s.record('s1').state, state)
    }
  })

  it('is driven again once the setting is corrected', async () => {
    const { s, work } = await undriven(tree({ dirty: 6 }))
    s.set({ driverDefaultCriteria: '' })
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.record('s1').state, s.record('s1').work, s.row('s1')?.state], ['needs_commit', work, 'needs_commit'])
  })
})

describe('isFolderGone', () => {
  const failing = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code })
  }
  it('is true only when the system says that there is no such folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-lost-'))
    dirs.push(dir)
    assert.deepEqual([isFolderGone(dir), isFolderGone(path.join(dir, 'x')), isFolderGone('')], [false, true, true])
    assert.deepEqual(['ENOENT', 'ENOTDIR', 'EACCES', 'EIO', 'ENAMETOOLONG'].map((code) => isFolderGone(dir, failing(code))), [true, true, false, false, false])
  })
})

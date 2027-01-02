/** Closing finished sessions inside a whole pass (items E and F): agent-launched closes, hand-started stays unless the owner allows it. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import { FakeWorld, actSettings, passDeps, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** A one-off session on the base branch of a main checkout: the rules give it no work item. */
const MAIN = tree({ branch: 'main', upstream: 'origin/main', ahead: 0, aheadOfBase: 0, merged: true })

function setup(list: Array<[FakeSession, FakeTree]>, origin: string | null, stashes = 0, coordinating: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-closepass-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  world.worktrees = list.map(([s]) => ({ path: s.worktree, lineage: origin === null ? null : { origin } }))
  const closed: string[] = []
  const base = passDeps(world, dir)
  const pass = (settings = actSettings()) =>
    runDriverPass({
      ...base,
      settings,
      settingsNow: () => settings,
      coordinators: async () => new Map<string, string>(coordinating.map((handle) => [`worker-of-${handle}`, handle])),
      cli: async (args, options) => {
        if (args[0] === 'terminal' && args[1] === 'close') {
          closed.push(args[args.indexOf('--terminal') + 1]!)
          return { close: {} }
        }
        return world.cli(args, options)
      },
      git: async (cwd, args, opts) => (args[0] === 'stash' ? { code: 0, stdout: 'stash@{0}: x\n'.repeat(stashes), stderr: '' } : world.git(cwd, args, opts))
    })
  return { dir, world, closed, pass }
}

describe('a pass closes finished sessions', () => {
  it('closes an agent-launched session that has no work item, and records it first', async () => {
    const t = setup([[session('a'), MAIN]], 'cli')
    await t.pass()
    assert.deepEqual(t.closed, ['term_a'])
    assert.equal(fs.readdirSync(path.join(driverPaths(t.dir).dir, 'closed-sessions')).length, 1)
  })
  it('keeps a hand-started session open with the setting off, closes it with the setting on', async () => {
    const t = setup([[session('a'), MAIN]], 'manual')
    await t.pass()
    assert.deepEqual(t.closed, [])
    await t.pass(actSettings({ driverCloseHandStarted: true }))
    assert.deepEqual(t.closed, ['term_a'])
  })
  it('keeps a session of unknown provenance open', async () => {
    const t = setup([[session('a'), MAIN]], null)
    await t.pass()
    assert.deepEqual(t.closed, [])
  })
  it('keeps a session with unsent text open', async () => {
    const t = setup([[session('a', { draft: 'half written' }), MAIN]], 'cli')
    await t.pass()
    assert.deepEqual(t.closed, [])
    assert.equal(readJournalTail(driverPaths(t.dir), 100).filter((e) => e.event === 'close').length, 0, 'a held session writes no close line')
  })
  it('keeps a working session open', async () => {
    const t = setup([[session('a', { state: 'working' }), MAIN]], 'cli')
    await t.pass()
    assert.deepEqual(t.closed, [])
  })
  it('keeps a session open while the repository has a saved stash entry', async () => {
    const t = setup([[session('a'), MAIN]], 'cli', 1)
    await t.pass()
    assert.deepEqual(t.closed, [])
  })
  it('keeps a coordinator open', async () => {
    const t = setup([[session('a'), MAIN]], 'cli', 0, ['term_a'])
    await t.pass()
    assert.deepEqual(t.closed, [])
  })
  it('does not try a session again right after a failed close', async () => {
    const t = setup([[session('a', { screen: 'stream' }), MAIN]], 'cli')
    const attempts = (): number => readJournalTail(driverPaths(t.dir), 100).filter((e) => e.event === 'close').length
    await t.pass()
    assert.equal(attempts(), 1, 'the first pass tried and journalled the failure')
    await t.pass()
    assert.equal(attempts(), 1, 'the second pass did not try again')
  })
  it('closes nothing when the owner switches to observe mode while the pass runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-closepass-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('a'), MAIN])
    world.worktrees = [{ path: '/work/a', lineage: { origin: 'cli' } }]
    const closed: string[] = []
    const settings = actSettings()
    const base = passDeps(world, dir)
    await runDriverPass({
      ...base,
      settings,
      // The owner switches to observe as soon as the pass has read the tree for the close.
      settingsNow: () => (world.gitCwds.length > 0 ? actSettings({ driverMode: 'observe' }) : settings),
      coordinators: async () => new Map<string, string>(),
      cli: async (args, options) => {
        if (args[0] === 'terminal' && args[1] === 'close') {
          closed.push('closed')
          return {}
        }
        return world.cli(args, options)
      },
      git: async (cwd, args, opts) => (args[0] === 'stash' ? { code: 0, stdout: '', stderr: '' } : world.git(cwd, args, opts))
    })
    assert.deepEqual(closed, [])
  })
  it('closes nothing in observe mode', async () => {
    const t = setup([[session('a'), MAIN]], 'cli')
    await t.pass(actSettings({ driverMode: 'observe' }))
    assert.deepEqual(t.closed, [])
  })
})

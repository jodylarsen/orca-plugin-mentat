/** A session that is still listed, whose worktree was retired after its pull request merged, is done (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { FakeWorld, HOUR, MINUTE, actSettings, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function start(merged: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-finished-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1'), tree()])
  world.pr = pullRequest({ merged, closed: merged, ci: 'success' })
  const deps = passDeps(world, dir, { settings: actSettings() })
  await runDriverPass(deps)
  return { dir, world, deps }
}

it('is done, not unknown, once the folder is gone although the session is still listed', async () => {
  const { dir, world, deps } = await start(true)
  const before = recordOf(dir, 's1')
  assert.notEqual(before.rule, 'facts-unknown')
  world.trees.clear()
  world.now += 10 * MINUTE
  await runDriverPass(deps)
  assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's1').rule], ['done', 'done'])
})

it('stays unknown when the work was not finished and Orca still lists the worktree whose folder cannot be read', async () => {
  const { dir, world, deps } = await start(false)
  world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
  world.trees.clear()
  world.now += 2 * HOUR
  await runDriverPass(deps)
  assert.equal(recordOf(dir, 's1').rule, 'facts-unknown')
})

it('is no news when the folder is gone and Orca no longer lists the worktree of a session it still lists, and stays unknown when the list was not read whole', async () => {
  const { dir, world, deps } = await start(false)
  world.trees.clear()
  world.now += 2 * HOUR
  await runDriverPass(deps)
  assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's1').rule], ['unmanaged', 'no-work'])
  const second = await start(false)
  second.world.worktrees = [{ hostId: 'remote' }]
  second.world.trees.clear()
  second.world.now += 2 * HOUR
  await runDriverPass(second.deps)
  assert.equal(recordOf(second.dir, 's1').rule, 'facts-unknown')
})

it('stays unknown when the list of worktrees cannot be read at all', async () => {
  const { dir, world, deps } = await start(false)
  const cli = deps.cli
  deps.cli = async (args, options) => {
    if (args[0] === 'worktree' && args[1] === 'list') throw new Error('orca is busy')
    return cli(args, options)
  }
  world.trees.clear()
  world.now += 2 * HOUR
  await runDriverPass(deps)
  assert.equal(recordOf(dir, 's1').rule, 'facts-unknown')
})

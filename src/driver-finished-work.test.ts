/** A session that is still listed, whose worktree was retired after its pull request merged, is done (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { FakeWorld, HOUR, MINUTE, actSettings, passDeps, pullRequest, recordOf, session, tree } from './fixtures/driver-fakes'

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

it('stays unknown when the work was not finished before the folder went', async () => {
  const { dir, world, deps } = await start(false)
  world.trees.clear()
  world.now += 2 * HOUR
  await runDriverPass(deps)
  assert.equal(recordOf(dir, 's1').rule, 'facts-unknown')
})

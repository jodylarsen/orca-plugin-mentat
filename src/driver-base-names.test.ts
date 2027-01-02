/** The base branch as the project rules spell it, from the rules file to the work item, with a real repository (docs/session-driver.md section 5.1). */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'
import { nodeGitRunner } from './driver-git'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import { FakeWorld, HOUR, T0, actSettings, policyWith, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { parsePolicy } from './quality-gates'

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-base-')))
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home })
delete process.env.GIT_CONFIG_GLOBAL
after(() => fs.rmSync(home, { recursive: true, force: true }))

/** A clean worktree on `fix-x`, one commit ahead of `main`, in which origin has these branches at `main`. */
function repository(...onOrigin: string[]): string {
  const dir = fs.mkdtempSync(path.join(home, 'repo-'))
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=example', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('commit', '-q', '--allow-empty', '-m', 'first')
  git('checkout', '-q', '-b', 'fix-x')
  git('commit', '-q', '--allow-empty', '-m', 'second')
  for (const name of onOrigin) git('update-ref', `refs/remotes/origin/${name}`, 'main')
  return dir
}

async function judge(base: string, ...onOrigin: string[]) {
  const worktree = repository(...onOrigin)
  const state = fs.mkdtempSync(path.join(home, 'state-'))
  const { config, problems } = parsePolicy(JSON.stringify({ schema: 1, projects: { 'my.app': { base } } }))
  assert.deepEqual(problems, [])
  const world = new FakeWorld()
  world.policy = policyWith(config.projects)
  world.repos = ['My.App']
  world.add([session('s1', { worktree, project: 'My.App', updatedAt: T0 - HOUR + 13 }), tree()])
  const { view } = await runDriverPass(passDeps(world, state, { settings: actSettings({ driverActProjects: 'my.app' }), git: nodeGitRunner }))
  const stop = readJournalTail(driverPaths(state), 50).find((e) => e.event === 'stop')
  return { record: recordOf(state, 's1'), world, view, stop }
}

describe('the base branch of the project rules', () => {
  for (const [base, onOrigin, named] of [['release', ['release'], 'release'], ['origin/release', ['release'], 'release'], ['origin/release', ['origin/release', 'release'], 'origin/release']] as const) {
    it(`is ${named} for "${base}" where origin has ${onOrigin.join(' and ')}`, async () => {
      const { record, world } = await judge(base, ...onOrigin)
      assert.deepEqual([record.state, record.work?.base], ['needs_push', named])
      assert.equal(world.sent.length, 1)
    })
  }

  it('is named in the reason for having no work item when it is not found', async () => {
    for (const base of ['release', 'origin/release']) {
      const { record, view, stop } = await judge(base, 'main')
      assert.deepEqual([record.state, record.work, stop?.stop?.noWork], ['unmanaged', null, 'distance-unknown'])
      for (const text of [record.reason, view.withoutWork?.[0].reason, stop?.detail]) assert.match(text ?? '', /the base branch "release" was not found/, base)
    }
  })
})

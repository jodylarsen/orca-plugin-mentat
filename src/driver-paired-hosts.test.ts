import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import { FakeWorld, T0, actSettings, passDeps, session, tree, type FakeSession } from './fixtures/driver-fakes'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** The paired host of 2027-01-01, as `orca environment list` gives it. */
const ADMIN = 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b'
const ASKS = 'Should I push the branch to origin now, or wait for you?'
const FOLDER = '/home/u/Developer/infra'

function setup(over: Parameters<typeof actSettings>[0] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hosts-'))
  dirs.push(dir)
  const world = new FakeWorld()
  const deps = passDeps(world, dir, { settings: actSettings({ driverActProjects: 'example,infra', ...over }) })
  const pass = () => runDriverPass(deps)
  const journal = () => readJournalTail(driverPaths(dir), 500).reverse()
  return { world, pass, journal }
}

/** A session of admin-01: the same folder name a local session may have, on another machine. */
const remote = (id: string, over: Partial<FakeSession> = {}): FakeSession => session(id, { worktree: FOLDER, project: 'infra', ...over })

describe('a pass over a paired host', () => {
  it('judges its sessions by the same rules, keyed by host, and reads no git for them', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS, updatedAt: T0 - 5 * 3_600_000 })] }]
    world.add([session('l1', { worktree: FOLDER, project: 'infra' }), tree()])
    const { view } = await pass()
    const stop = journal().find((e) => e.key === `${ADMIN}:r1` && e.event === 'stop')
    assert.match(stop?.detail ?? '', /last messages were read as: question/, 'the words are read by the same rules')
    assert.match(journal().find((e) => e.key === `${ADMIN}:r1` && e.event === 'state')?.detail ?? '', /paired host admin-01/, 'and the journal says why git says nothing')
    assert.deepEqual([...new Set(world.gitCwds)], [FOLDER], 'only the local worktree is read: the path of the host is not a path here')
    assert.equal(view.counts.unknown, 1, 'the session of the host is counted as unknown, not guessed')
    assert.ok(view.sessions.some((s) => s.key === 'local:l1'), 'the local session of the same folder name is judged on its own')
  })

  it('does not take the same folder on two machines for one worktree', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { state: 'working' })] }]
    world.add([session('l1', { worktree: FOLDER, project: 'infra' }), tree()])
    await pass()
    assert.ok(journal().some((e) => e.key === 'local:l1' && e.event === 'nudge' && e.rule === 'open-pr'), 'a working session on the host does not hold the local one back')
    assert.equal(world.sent.length, 1)
  })

  it('sends nothing to a session of a host, whatever the mode and the project say', async () => {
    const { world, pass } = setup({ driverActHosts: 'admin-01' })
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS, updatedAt: T0 - 5 * 3_600_000 })] }]
    await pass()
    assert.deepEqual(world.sent, [], 'its facts are unknown, so no rule is due')
  })

  it('leaves out a host whose lists cannot be read, and goes on with this machine', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')], failing: ['terminal list'] }]
    world.add([session('l1'), tree()])
    const result = await pass()
    assert.equal(result.error, undefined)
    assert.ok(journal().every((e) => !e.key.startsWith(ADMIN)))
    assert.ok(journal().some((e) => e.key === 'local:l1'))
  })

  it('leaves out a host the owner switched off, by name or by ID, and never asks it anything', async () => {
    for (const off of ['admin-01', ADMIN]) {
      const { world, pass, journal } = setup({ driverHostsOff: off })
      const asked: string[] = []
      world.onCli = (args) => void asked.push(args.join(' '))
      world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
      await pass()
      assert.ok(journal().every((e) => !e.key.startsWith(ADMIN)), off)
      assert.ok(asked.every((a) => !a.includes(`--environment ${ADMIN}`) && !a.includes('--environment admin-01')), off)
    }
  })

  it('goes on with this machine when the list of hosts cannot be read', async () => {
    const { world, pass, journal } = setup()
    world.onCli = (args) => {
      if (args[0] === 'environment') throw new Error('no answer')
    }
    world.add([session('l1'), tree()])
    const result = await pass()
    assert.equal(result.error, undefined)
    assert.ok(journal().some((e) => e.key === 'local:l1'))
  })
})

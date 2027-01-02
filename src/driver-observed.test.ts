/** What "observed" means (docs/session-driver.md section 4.5): judged, journalled and listed, and nothing leaves the driver. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail } from './driver-store'
import type { ProjectPolicy } from './driver-types'
import type { PluginSettings } from './protocol'
import { FakeWorld, HOUR, actSettings, policyWith, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'
import { isObserved, observedBecause } from './session-driver-guards'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** Two sessions alike, one in the project the driver acts in and one in a project it does not. */
function mixed(own: Partial<FakeSession>, git: Partial<FakeTree> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-observed-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1', own), tree(git)], [session('s2', { ...own, project: 'other', worktree: '/work/other' }), tree({ ...git, branch: 'feat-y' })])
  const deps = passDeps(world, dir)
  const pass = (plugin: Partial<PluginSettings> = {}) => {
    const settings = actSettings(plugin)
    return runDriverPass({ ...deps, settings, settingsNow: () => settings })
  }
  const journal = () => readJournalTail(driverPaths(dir), 500)
  return { world, pass, journal, notNotified: () => readHeartbeat(driverPaths(dir))?.notNotified }
}

describe('an observed session', () => {
  it('is one in observe mode, or one of a project the driver does not act in', () => {
    const names = (over: Partial<PluginSettings>, project: string) => observedBecause(actSettings(over), project).map((h) => h.guard)
    assert.deepEqual([names({}, 'example'), names({}, 'other')], [[], ['project']])
    assert.deepEqual([names({ driverMode: 'observe' }, 'example'), names({ driverMode: 'off' }, 'other')], [['mode'], ['mode', 'project']])
    assert.deepEqual([isObserved(actSettings(), 'example'), isObserved(actSettings(), 'other')], [false, true])
  })

  it('gets no message beside one that does, and is judged, journalled and listed', async () => {
    const { world, pass, journal } = mixed({}, { dirty: 1 })
    const { view } = await pass()
    assert.equal(world.sent.length, 1)
    assert.deepEqual(journal().filter((e) => e.event === 'nudge').map((e) => [e.key, e.result]).sort(), [['local:s1', 'done'], ['local:s2', 'would']])
    assert.deepEqual(view.sessions.map((s) => [s.key, s.state]).sort(), [['local:s1', 'needs_commit'], ['local:s2', 'needs_commit']])
  })

  it('gets no gate run beside one that does', async () => {
    const { world, pass, journal } = mixed({})
    const rules: ProjectPolicy = { base: 'main', gates: [{ id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }] }
    world.policy = policyWith({ example: rules, other: rules })
    await pass({ driverRunGates: true })
    assert.deepEqual(world.started.map((r) => r.key), ['local:s1'])
    world.job = null
    assert.ok(journal().every((e) => e.key !== 'local:s2' || e.event !== 'run-gates' || e.result === 'would'))
  })

  it('raises no notification beside one that does; the heartbeat counts it and the tab lists it', async () => {
    const { world, pass, notNotified } = mixed({ message: 'BLOCKED: no access' })
    const { view } = await pass()
    assert.deepEqual([world.notes.length, notNotified()], [1, 1])
    assert.match(world.notes[0], /s1/)
    assert.deepEqual(view.escalations.map((s) => s.key).sort(), ['local:s1', 'local:s2'])
  })

  it('raises no notification when it stalls either', async () => {
    const { world, pass } = mixed({}, { dirty: 1 })
    const only = { driverActProjects: 'third' }
    await pass(only)
    world.now += 3 * HOUR
    const { view } = await pass(only)
    assert.deepEqual([world.notes, view.escalations.length], [[], 2])
  })
})

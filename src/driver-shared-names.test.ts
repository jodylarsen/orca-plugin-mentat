/** Repositories that have one name for the driver: none of them is driven (docs/session-driver.md section 8). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { driverTabHtml } from '../panel/driver-tab.js'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import type { GateDef, ProjectPolicy } from './driver-types'
import { FakeWorld, HOUR, T0, actSettings, policyWith, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import type { PluginSettings } from './protocol'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const RULES: ProjectPolicy = { base: 'main', criteria: ['committed', 'gates-pass'], gates: [LINT] }
const PAIR = ['app.web', 'app-web']

/** For each name a session with uncommitted files, which gets a message, and one whose gate is due. */
function setup(names: string[], over: Partial<PluginSettings>, rules: Record<string, ProjectPolicy> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-shared-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.repos = names
  world.policy = policyWith(rules)
  for (const project of new Set(names)) {
    world.add([session(`${project}/edit`, { project, updatedAt: T0 - HOUR }), tree({ dirty: 1 })])
    world.add([session(`${project}/gate`, { project, updatedAt: T0 - HOUR }), tree()])
  }
  const settings = actSettings({ driverRunGates: true, ...over })
  const deps = passDeps(world, dir, { settings })
  const pass = (): Promise<DriverPassResult> => runDriverPass(deps)
  /** The sessions that got a message, and those whose gate was started. */
  const acts = (): [string[], string[]] => [world.sent.map((m) => m.identity.sessionId), world.started.map((g) => g.identity.sessionId)]
  return { dir, world, pass, acts, deps }
}

const GROUP_LINE = /these repositories have the same name for the driver: app-web, app\.web; none of them is driven until one is renamed or the others are excluded/

describe('two repositories with one name for the driver', () => {
  for (const named of PAIR) {
    it(`gives neither a message or a gate run when the setting and the rules name "${named}"`, async () => {
      const { dir, world, pass, acts } = setup(PAIR, { driverActProjects: named }, { [named]: RULES })
      const { view } = await pass()
      assert.deepEqual(acts(), [[], []])
      assert.equal(world.notes.length, 0)
      assert.equal(view.projectProblems?.length, 1)
      assert.match(view.projectProblems![0], GROUP_LINE)
      // Judged by the default criteria: the rules, with their gate, are nobody's.
      for (const project of PAIR) {
        assert.deepEqual([recordOf(dir, `${project}/edit`).state, recordOf(dir, `${project}/gate`).state], ['needs_commit', 'needs_pr'], project)
        assert.ok(!recordOf(dir, `${project}/gate`).work?.criteria.some((c) => c.kind === 'gates-pass'), project)
      }
      const row = view.sessions.find((s) => s.key === 'local:app.web/edit')
      assert.match(JSON.stringify(row), /same name for the driver/)
    })
  }

  // Letters the canonical name drops: the name the owner is told to write covers more than one repository.
  for (const [names, written] of [[['café', 'cafè'], 'caf-'], [['caf_', 'caf!', 'café'], 'caf-'], [['сайт-web', '网站-web'], '--web']] as const) {
    it(`gives none of ${names.join(', ')} anything under "${written}"`, async () => {
      const { world, pass, acts } = setup([...names], { driverActProjects: written }, { [written]: RULES })
      const { view } = await pass()
      assert.deepEqual([...acts(), world.notes], [[], [], []])
      assert.equal(view.projectProblems?.length, 1)
      for (const name of names) assert.ok(view.projectProblems![0].includes(name), name)
    })
  }

  it('notifies about none of them', async () => {
    const told = async (names: string[]): Promise<number> => {
      const { world, pass } = setup(names, { driverActProjects: 'app-web' })
      world.pr = pullRequest({ closed: true })
      await pass()
      return world.notes.length
    }
    assert.deepEqual([(await told(['app-web'])) > 0, await told(PAIR)], [true, 0])
  })

  it('gives neither anything when both have the very same name', async () => {
    const { pass, acts } = setup(['app-web', 'App-Web'], { driverActProjects: 'app-web' }, { 'app-web': RULES })
    await pass()
    assert.deepEqual(acts(), [[], []])
  })

  it('holds both under a pause of the name', async () => {
    const { dir, world, pass, acts } = setup(PAIR, { driverActProjects: 'app-web' })
    world.paused.add('app-web')
    await pass()
    assert.deepEqual(acts(), [[], []])
    for (const project of PAIR) assert.equal(recordOf(dir, `${project}/edit`).state, 'paused', project)
  })

  it('holds both under an exclusion of the name', async () => {
    const { dir, pass, acts } = setup(PAIR, { driverActProjects: 'app-web', excludedProjects: 'app-web' })
    await pass()
    assert.deepEqual(acts(), [[], []])
    for (const project of PAIR) assert.equal(recordOf(dir, `${project}/edit`).state, 'unmanaged', project)
  })

  it('drives the one that is left when the others are excluded', async () => {
    const { dir, pass, acts } = setup(PAIR, { driverActProjects: 'app-web', excludedProjects: 'app.web' }, { 'app-web': RULES })
    const { view } = await pass()
    assert.deepEqual(acts(), [['app-web/edit'], ['app-web/gate']])
    assert.equal(recordOf(dir, 'app.web/edit').state, 'unmanaged')
    assert.equal(view.projectProblems, undefined)
    const line = /Driven under a name that another repository has too: app\.web, which is excluded\./
    assert.deepEqual(view.sessions.map((s) => [s.project, line.test(s.nameNote ?? '')]), [['app-web', true], ['app-web', true]])
    assert.match(driverTabHtml(view, {}, { nowMs: T0 }), line)
  })

  it('still drives none of three when one is excluded', async () => {
    const { pass, acts } = setup([...PAIR, 'app_web'], { driverActProjects: 'app-web', excludedProjects: 'app.web' }, { 'app-web': RULES })
    await pass()
    assert.deepEqual(acts(), [[], []])
  })

  it('does not take the name of the excluded one for the one that is left', async () => {
    const { pass, acts } = setup(PAIR, { driverActProjects: 'app.web', excludedProjects: 'app.web' }, { 'app.web': RULES })
    const { view } = await pass()
    assert.deepEqual(acts(), [[], []])
    assert.match(view.projectProblems?.[0] ?? '', /driverActProjects: "app\.web" is the name of an excluded repository; write "app-web" for the one that is left/)
  })

  it('is noticed when the second appears right before the message', async () => {
    const { world, pass, acts } = setup(['app-web'], { driverActProjects: 'app-web' }, { 'app-web': RULES })
    let lists = 0
    world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) world.repos = PAIR
    }
    await pass()
    assert.deepEqual(acts(), [[], []])
  })

  it('does not act by rules that mean the excluded repository since the plan', async () => {
    const { world, pass, acts } = setup(['app-web'], { driverActProjects: 'app-web' }, { 'app.web': RULES })
    // Alone, so that no message before it reads the list again.
    world.sessions = world.sessions.filter((x) => x.id === 'app-web/gate')
    let lists = 0
    world.onCli = (args) => {
      if (args[0] !== 'agent' || args[1] !== 'list' || ++lists !== 2) return
      world.repos = PAIR
      world.settingsNow = actSettings({ driverRunGates: true, driverActProjects: 'app-web', excludedProjects: 'app.web' })
    }
    await pass()
    assert.deepEqual(acts(), [[], []])
  })

  it('leaves a single repository as it was, under any spelling', async () => {
    const { pass, acts } = setup(['app.web'], { driverActProjects: 'app-web' }, { app_web: RULES })
    const { view } = await pass()
    assert.deepEqual(acts(), [['app.web/edit'], ['app.web/gate']])
    assert.equal(view.projectProblems, undefined)
    assert.ok(view.sessions.every((s) => s.nameNote === undefined))
  })

  it('forgets the names it read before when the list cannot be read any more', async () => {
    const { dir, world, pass, acts } = setup(['app-web'], { driverActProjects: 'app-web' }, { 'app-web': RULES })
    world.paused.add('app-web')
    await pass()
    const before = recordOf(dir, 'app-web/gate').work
    assert.deepEqual([world.notes, before?.criteria.map((c) => c.kind)], [[], RULES.criteria])
    world.paused.clear()
    world.add([session('app.web/new', { project: 'app.web', updatedAt: T0 - HOUR }), tree()])
    world.repos = null
    world.pr = pullRequest({ closed: true })
    world.now += HOUR
    const { view } = await pass()
    assert.deepEqual([...acts(), world.notes], [[], [], []])
    const other = recordOf(dir, 'app.web/new')
    assert.deepEqual([other.state, other.work], ['unknown', null])
    assert.match(other.reason, /repositories could not be read/)
    assert.deepEqual(recordOf(dir, 'app-web/gate').work, before, 'an outage does not rewrite what the work is judged by')
    assert.match(view.error ?? '', /the repositories could not be read/)
  })

  it('drives nothing while Orca does not list its repositories', async () => {
    const { world, pass, acts } = setup(['app-web'], { driverActProjects: 'app-web' }, { 'app-web': RULES })
    world.repos = null
    const { view } = await pass()
    assert.deepEqual(acts(), [[], []])
    assert.match(view.error ?? '', /repo list/)
  })
})

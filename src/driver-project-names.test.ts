/** One project, whatever spelling the setting, the rules, the pauses and Orca use for it (docs/session-driver.md section 8). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { driverTabHtml } from '../panel/driver-tab.js'
import { holdFact, type HoldSources } from './driver-facts'
import { machineLookup } from './driver-gate-runner'
import { detailedGatesView } from './driver-gates-view'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import type { GateDef, GateReceipt, ProjectPolicy } from './driver-types'
import { FakeWorld, HOUR, T0, actSettings, passDeps, policyWith, recordOf, session, tree, type FakeTree } from './fixtures/driver-fakes'
import type { PluginSettings } from './protocol'
import { parsePolicy, projectPolicy } from './quality-gates'
import { isObserved } from './session-driver-guards'
import { isProjectExcluded } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const PINNED: ProjectPolicy = { base: 'main', repo: 'owner/repo', criteria: ['committed', 'pushed', 'gates-pass', 'pr-open', 'review-clean'], gates: [LINT] }
const SPELLINGS = ['my_service', 'my-service']

function setup(orcaName: string, where: FakeTree, over: Partial<PluginSettings>, rules: Record<string, ProjectPolicy> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-names-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.repos = [orcaName]
  world.policy = policyWith(rules)
  // Orca's clock and Mentat's are some milliseconds apart.
  world.add([session('s1', { project: orcaName, updatedAt: T0 - HOUR + 13 }), where])
  const settings = actSettings({ driverRunGates: true, ...over })
  const pass = (): Promise<DriverPassResult> => runDriverPass(passDeps(world, dir, { settings }))
  return { dir, world, pass }
}

describe('a project with an underscore in its name', () => {
  for (const orca of ['my_service', 'My_Service', 'my-service', 'my.service']) {
    for (const setting of SPELLINGS) {
      for (const rules of SPELLINGS) {
        const name = `Orca ${orca}, setting ${setting}, rules ${rules}`
        it(`gets its gates: ${name}`, async () => {
          const { dir, world, pass } = setup(orca, tree(), { driverActProjects: setting }, { [rules]: PINNED })
          const res = await pass()
          assert.deepEqual([world.started.map((g) => g.gates.map((x) => x.id)), world.sent.length], [[['lint']], 0])
          assert.deepEqual(recordOf(dir, 's1').work?.criteria.map((c) => c.kind), PINNED.criteria)
          assert.equal(res.view.projectProblems, undefined)
        })

        it(`is held to the repository its rules name: ${name}`, async () => {
          const { world, pass } = setup(orca, tree({ origin: 'https://forge.example/other/fork.git' }), { driverActProjects: setting }, { [rules]: { ...PINNED, gates: [], criteria: ['committed', 'pr-open'] } })
          const res = await pass()
          assert.deepEqual([world.prAsked, world.sent.length], [[], 0])
          assert.match(res.view.error ?? '', /the project's rules name "owner\/repo"/)
        })
      }
    }
  }
})

describe('the spellings of a project', () => {
  const holds = (paused: string[], excluded = ''): HoldSources => ({ pausedProjects: new Set(paused), pausedAgents: new Set(), excluded: (p) => isProjectExcluded(p, excluded), openQuestionHandles: new Set() })
  const cases: Array<[orca: string, accepted: string]> = [['Org/My_Service', 'org-my-service'], ['My Service', 'my-service'], ['my_service', 'my_service']]
  for (const [orca, accepted] of cases) {
    it(`takes "${accepted}" for "${orca}" in the setting, the rules file and the pause list`, () => {
      const project = orca.toLowerCase()
      const settings = actSettings({ driverActProjects: accepted })
      assert.deepEqual([settings.problems, isObserved(settings, project)], [[], false])
      const { config, problems } = parsePolicy(JSON.stringify({ schema: 1, projects: { [accepted]: { base: 'main' } } }))
      assert.deepEqual([problems, projectPolicy(config, project)?.base], [[], 'main'])
      const identity = { key: 'local:s1', host: 'local', sessionId: 's1', kind: 'terminal' as const, project, worktreePath: '/work/s1' }
      for (const text of [accepted, orca, project, accepted.replaceAll('_', '-')]) {
        assert.equal(holdFact(identity, holds([text])).projectPaused, true, text)
        assert.equal(holdFact(identity, holds([], text)).projectExcluded, true, text)
      }
      assert.equal(holdFact(identity, holds(['service'], 'service')).projectPaused, false)
    })
  }

  it('names the accepted spelling for one that cannot be used, and never splits it', () => {
    for (const [text, accepted] of [['Org/My_Service', 'org-my-service'], ['My Service', 'my-service']]) {
      const settings = actSettings({ driverActProjects: `alpha, ${text}` })
      assert.deepEqual([...settings.actProjects], ['alpha'])
      assert.equal(settings.problems.length, 1)
      assert.ok(settings.problems[0].includes(`"${text}"`) && settings.problems[0].includes(`"${accepted}"`), settings.problems[0])
      const { config, problems } = parsePolicy(JSON.stringify({ schema: 1, projects: { [text]: {} } }))
      assert.deepEqual([config.projects, problems.length], [{}, 1])
      assert.ok(problems[0].includes(`"${accepted}"`), problems[0])
    }
  })

  it('refuses a name without a letter or a digit, which would stand for others like it', () => {
    assert.deepEqual([[...actSettings({ driverActProjects: '-, _' }).actProjects], actSettings({ driverActProjects: '-' }).problems.length], [[], 1])
    assert.equal(parsePolicy('{"schema":1,"projects":{"_":{}}}').problems.length, 1)
  })

  it('refuses two entries of one list that name the same project, and names both', () => {
    const settings = actSettings({ driverActProjects: 'my_service, alpha, my-service, alpha' })
    assert.deepEqual([...settings.actProjects], ['alpha'])
    assert.equal(settings.problems.length, 1)
    assert.match(settings.problems[0], /"my_service" and "my-service"/)
    const { config, problems } = parsePolicy(JSON.stringify({ schema: 1, projects: { my_service: { base: 'main' }, 'my-service': {}, alpha: {} } }))
    assert.deepEqual([config.projects, problems.length], [{}, 1])
    assert.match(problems[0], /"my_service" and "my-service"/)
  })

  it('shows the newest run of a gate for a record with the other spelling', async () => {
    const { dir, world, pass } = setup('my_service', tree(), { driverActProjects: 'my_service' }, { 'my-service': PINNED })
    await pass()
    const receipt: GateReceipt = { gateId: 'lint', kind: 'lint', tip: 'a'.repeat(40), commandHash: 'x', at: T0, passed: true, exit: 0, timedOut: false, durationMs: 1, logPath: '', logTail: '' }
    const record = { ...recordOf(dir, 's1'), receipts: [receipt] }
    const state = { ...world.policy, fileConfig: world.policy.config }
    const view = detailedGatesView(state, [record], machineLookup({}, 'linux'))
    assert.equal(view.projects[0].gates[0].last?.at, T0)
  })
})

describe('a name that no project of Orca has', () => {
  it('is shown on the Driver tab with the names there are, and stops nothing', async () => {
    const { world, pass } = setup('My_Service', tree({ dirty: 1 }), { driverActProjects: 'my-service, my-servce' }, { 'other.app': { base: 'main', gates: [] } })
    world.repos = ['My_Service', 'Some Notes', 'app.web']
    const { view } = await pass()
    assert.equal(world.sent.length, 1)
    assert.equal(view.error, undefined, 'a late pass would no longer be told of')
    assert.deepEqual(view.projectProblems, [
      'driverActProjects: no project of this name in Orca: "my-servce"; the names there are app.web, my_service, some-notes',
      'project rules: no project of this name in Orca: "other.app"; the names there are app.web, my_service, some-notes'
    ])
    assert.match(driverTabHtml(view, {}, { nowMs: T0 }), /my-servce/)
  })

  it('is not claimed when the list could not be read', async () => {
    const { world, pass } = setup('my_service', tree({ dirty: 1 }), { driverActProjects: 'my_service, gone' })
    world.repos = null
    const { view } = await pass()
    assert.equal(world.sent.length, 1)
    assert.equal(view.projectProblems?.length, 1)
    assert.match(view.projectProblems![0], /could not be checked.*"gone"/)
  })

  it('says when one name stands for two projects of Orca', async () => {
    const { world, pass } = setup('app.web', tree(), { driverActProjects: 'app-web' })
    world.repos = ['app.web', 'app-web']
    const { view } = await pass()
    assert.equal(view.projectProblems?.length, 1)
    assert.match(view.projectProblems![0], /"app-web" stands for more than one project in Orca: app-web, app\.web/)
  })
})

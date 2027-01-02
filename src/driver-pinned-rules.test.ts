/** Rules that name a repository apply to worktrees of that repository only (docs/session-driver.md section 8). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { machineLookup } from './driver-gate-runner'
import { detailedGatesView } from './driver-gates-view'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import type { DriverRecord, GateDef, GateReceipt, ProjectPolicy } from './driver-types'
import { FakeWorld, HOUR, T0, actSettings, policyWith, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const PINNED: ProjectPolicy = { base: 'main', repo: 'owner/repo', criteria: ['committed', 'gates-pass'], gates: [LINT] }
const OURS = 'https://forge.example/owner/repo.git'
const OTHER = 'https://forge.example/other/repo.git'

/** One worktree with uncommitted files and one whose gate is due for each origin. */
function setup(project: string, origins: string[], rules: ProjectPolicy = PINNED) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pinned-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.repos = [project]
  world.policy = policyWith({ 'app.web': rules })
  for (const [i, origin] of origins.entries()) {
    world.add([session(`edit${i}`, { project, updatedAt: T0 - HOUR }), tree({ origin, dirty: 1 })], [session(`gate${i}`, { project, updatedAt: T0 - HOUR }), tree({ origin })])
  }
  const deps = passDeps(world, dir, { settings: actSettings({ driverRunGates: true, driverActProjects: 'app.web' }) })
  const pass = (): Promise<DriverPassResult> => runDriverPass(deps)
  const acts = (): [string[], string[]] => [world.sent.map((m) => m.identity.sessionId), world.started.map((g) => g.identity.sessionId)]
  return { dir, world, pass, acts }
}

describe('rules that name a repository', () => {
  for (const [name, origin] of [['another repository', OTHER], ['no repository', '']]) {
    it(`do nothing in a worktree whose origin is ${name}, and say so`, async () => {
      const { dir, world, pass, acts } = setup('app-web', [origin])
      const { view } = await pass()
      assert.deepEqual([...acts(), world.prAsked], [[], [], []])
      for (const id of ['edit0', 'gate0']) {
        const record = recordOf(dir, id)
        assert.deepEqual([record.state, record.work, record.receipts], ['unknown', null, []])
        assert.match(record.reason, /rules are for another repository.*rules name "owner\/repo"/)
      }
      assert.match(view.error ?? '', /rules name "owner\/repo"/)
    })
  }

  it('apply in the repository they name, whatever the spelling of its name', async () => {
    for (const project of ['app.web', 'app-web']) {
      const { pass, acts } = setup(project, [OURS])
      await pass()
      assert.deepEqual(acts(), [['edit0'], ['gate0']], project)
    }
  })

  it('tell two worktrees of one project apart', async () => {
    const { pass, acts } = setup('app.web', [OTHER, OURS])
    await pass()
    assert.deepEqual(acts(), [['edit1'], ['gate1']])
  })

  it('stop a gate when the origin changes right before it', async () => {
    const { world, pass, acts } = setup('app.web', [OURS])
    let lists = 0
    world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) for (const t of world.trees.values()) t.origin = OTHER
    }
    await pass()
    assert.deepEqual(acts(), [[], []])
  })

  it('apply everywhere under their name when they name no repository', async () => {
    const { repo: _repo, ...rules } = PINNED
    const { pass, acts } = setup('app-web', [OTHER], rules)
    await pass()
    assert.deepEqual(acts(), [['edit0'], ['gate0']])
  })
})

describe('the newest run of a gate', () => {
  it('is shown under the project it ran for', async () => {
    const { dir, world, pass } = setup('app.web', [OURS])
    await pass()
    const receipt = (at: number): GateReceipt => ({ gateId: 'lint', kind: 'lint', tip: 'a'.repeat(40), commandHash: 'x', at, passed: true, exit: 0, timedOut: false, durationMs: 1, logPath: '', logTail: '' })
    const ran = (project: string, at: number): DriverRecord => {
      const record = recordOf(dir, 'gate0')
      return { ...record, project, ...(record.work ? { work: { ...record.work, project } } : {}), receipts: [receipt(at)] }
    }
    const state = { ...world.policy, fileConfig: world.policy.config }
    const shown = (repoNames: string[], records: DriverRecord[]): number | undefined => detailedGatesView(state, records, machineLookup({}, 'linux'), { repoNames }).projects[0].gates[0].last?.at
    assert.equal(shown(['app.web', 'app-web'], [ran('app.web', 1), ran('app-web', 2)]), 1)
    assert.equal(shown(['app-web'], [ran('app-web', 2)]), 2, 'a single repository under any spelling')
  })
})

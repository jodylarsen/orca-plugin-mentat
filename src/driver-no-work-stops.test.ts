/** Stops of sessions without a work item are counted, and nothing is sent to them (docs/session-driver.md sections 3 and 7). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { MAX_NO_WORK_STOPS } from './driver-limits'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { withStop } from './driver-stops'
import { driverPaths, readJournalTail, recordProblem } from './driver-store'
import type { JournalEntry } from './driver-types'
import { FakeWorld, HOUR, MINUTE, T0, actSettings, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const ON_BASE = tree({ branch: 'main', aheadOfBase: 0 })
const act = actSettings({ driverRunGates: true })
const observing = actSettings({ driverMode: 'observe', driverRunGates: true })

function setup(...list: Array<[FakeSession, FakeTree]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-no-work-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const deps = passDeps(world, dir)
  const pass = (settings = observing, over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => runDriverPass({ ...deps, settings, settingsNow: () => settings, ...over })
  const stops = (): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === 'stop')
  const codes = () => stops().map((e) => [e.key, e.stop?.noWork])
  return { dir, world, pass, stops, codes }
}

/** A session Orca places in a folder that is no repository. */
const folderAgent = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  orcaSessionId: id, kind: 'chat', agent: 'claude', state: 'done', mainAgentState: 'done', worktreeId: 'folder:notes', hostId: 'local', paneKey: `pane-${id}`, title: 'Notes', lastAssistantMessage: 'Private words. Which one do you prefer?', updatedAt: T0 - MINUTE, ...over
})

describe('a stop of a session without a work item', () => {
  for (const [mode, settings] of [['act', act], ['observe', observing]] as const) {
    it(`has one line in ${mode} mode, with the reason and how the message was read, and gets nothing`, async () => {
      const { dir, world, pass, stops } = setup([session('s1', { message: 'Private words. Which name do you prefer?', updatedAt: T0 - MINUTE }), ON_BASE])
      for (let i = 0; i < 4; i++) {
        const res = await pass(settings)
        assert.deepEqual([res.sent, res.started, res.view.withoutWork?.length], [0, 0, 1])
        world.now += 2 * MINUTE
      }
      const [line, ...more] = stops()
      assert.deepEqual(more, [])
      assert.deepEqual([line.key, line.rule, line.to, line.mode], ['local:s1', 'no-work', 'unmanaged', mode])
      assert.deepEqual(line.stop, { since: T0 - MINUTE, guards: [], idleLeftSeconds: 0, message: 'question', noWork: 'base-branch' })
      assert.equal(line.detail, 'no work item: its worktree is on the base branch; its last messages were read as: question')
      assert.doesNotMatch(JSON.stringify(line), /Private/)
      assert.deepEqual([world.sent, world.started], [[], []])
      assert.equal(recordProblem(JSON.parse(JSON.stringify(recordOf(dir, 's1')))), null)
    })
  }

  it('says which reason it is', async () => {
    const { world, pass, codes } = setup(
      [session('s1'), ON_BASE],
      [session('s2'), tree({ aheadOfBase: 0 })],
      [session('s3'), tree({ branch: '' })],
      [session('s4'), tree({ fails: true })],
      [session('s5'), tree()],
      [session('s6', { worktree: '/work/s5', updatedAt: T0 - 2 * HOUR }), tree()],
      [session('s7', { worktree: '/work/s1', updatedAt: T0 - 2 * HOUR }), ON_BASE]
    )
    world.pr = pullRequest({ ci: 'pending' })
    await pass()
    assert.deepEqual(codes().sort(), [
      ['local:s1', 'base-branch'], ['local:s2', 'no-change'], ['local:s3', 'no-branch'], ['local:s4', 'git-unread'], ['local:s5', undefined], ['local:s6', 'other-session'],
      // The worktree has no work, so the other session in it carries none.
      ['local:s7', 'base-branch']
    ])
  })

  it('is counted for a session in no repository, which git is not asked about', async () => {
    const { dir, world, pass, stops } = setup()
    world.extraAgents = [folderAgent('f1'), folderAgent('f2', { lastAssistantMessage: null }), folderAgent('f3', { lastAssistantMessage: 'All done.' })]
    const asked: string[] = []
    const { view, errors } = await pass(observing, { git: async (cwd) => (asked.push(cwd), { code: 1, stdout: '', stderr: '' }) })
    assert.deepEqual(stops().map((e) => [e.key, e.stop?.noWork, e.stop?.message]), [['local:f1', 'no-repository', 'question'], ['local:f2', 'no-repository', 'not-read'], ['local:f3', 'no-repository', 'none']])
    assert.deepEqual([asked, errors, view.counts.unmanaged, view.escalations], [[], [], 3, []])
    assert.deepEqual([recordOf(dir, 'f1').state, recordOf(dir, 'f1').rule], ['unmanaged', 'no-work'])
    world.now += 3 * HOUR
    assert.deepEqual((await pass(act)).view.escalations, [], 'it is never listed as stuck')
  })

  it('says so when only a git filter could tell whether there is work', async () => {
    const { world, pass, stops } = setup([session('s1'), tree({ aheadOfBase: 0, dirty: 1, filtered: true })])
    world.gitConfig = () => 'filter.lfs.clean\ngit-lfs clean\0'
    const { view } = await pass()
    assert.deepEqual([stops().map((e) => e.stop?.noWork), view.withoutWork?.map((s) => s.code), view.withoutCriteria], [['tree-unknown'], ['tree-unknown'], 0])
  })

  it('leaves the record of a session alone whose worktree Orca does not name for a moment', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ dirty: 1 })])
    await pass()
    const before = recordOf(dir, 's1')
    world.sessions = []
    world.extraAgents = [folderAgent('s1', { worktreeId: null })]
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual(recordOf(dir, 's1'), before)
  })

  it('is not written for a session with a role, or in an excluded or paused project, or while the pauses are not known', async () => {
    const { world, pass, stops } = setup([session('sup'), ON_BASE], [session('s2', { project: 'held' }), ON_BASE], [session('s3', { project: 'out' }), ON_BASE])
    world.paused = new Set(['held'])
    world.extraAgents = [folderAgent('f1', { kind: 'terminal', terminalHandle: 'term_sup' })]
    // An excluded project is told by the sources of the holds, and by the setting.
    const holds = () => ({ sources: { pausedProjects: world.paused, pausedAgents: new Set<string>(), excluded: (p: string) => p === 'out', openQuestionHandles: new Set<string>() } })
    const { view } = await pass(observing, { holds })
    assert.deepEqual([stops(), view.withoutWork, view.withoutWorkTotal], [[], [], 0])
    const other = setup([session('s1'), ON_BASE])
    other.world.holdError = 'not readable'
    await other.pass()
    assert.deepEqual(other.stops(), [])
  })
})

describe('the list of sessions without a work item', () => {
  it('counts the stops of the last day, most first, and drops a session that got work', async () => {
    const { world, pass, stops } = setup([session('s1', { updatedAt: T0 - MINUTE }), ON_BASE], [session('s2', { updatedAt: T0 - MINUTE }), ON_BASE])
    await pass()
    for (let i = 0; i < 2; i++) {
      world.now += 10 * MINUTE
      world.sessions[1].updatedAt = world.now
      await pass()
    }
    const { view } = await pass()
    assert.deepEqual(view.withoutWork?.map((s) => [s.key, s.code, s.reason, s.stops, s.lastAt]), [
      ['local:s2', 'base-branch', 'its worktree is on the base branch', 3, T0 + 20 * MINUTE],
      ['local:s1', 'base-branch', 'its worktree is on the base branch', 1, T0 - MINUTE]
    ])
    assert.deepEqual([view.withoutWorkTotal, view.withoutCriteria, stops().length], [2, 0, 4])
    world.trees.set('/work/s2', tree({ dirty: 1 }))
    assert.deepEqual((await pass()).view.withoutWork?.map((s) => s.key), ['local:s1'])
    world.now += 24 * HOUR
    assert.deepEqual((await pass()).view.withoutWork, [])
  })

  it('keeps withoutCriteria for work that looks unfinished', async () => {
    const { pass } = setup([session('s1'), ON_BASE], [session('s2'), tree({ branch: 'main', dirty: 1 })])
    const { view } = await pass()
    assert.deepEqual([view.withoutCriteria, view.withoutWorkTotal], [1, 2])
  })

  it('keeps no more stops than the limit, and none older than a day', () => {
    const many = Array.from({ length: 500 }, (_, i) => T0 - i).reverse()
    assert.equal(withStop(many, T0, T0).length, MAX_NO_WORK_STOPS)
    assert.deepEqual(withStop([T0 - 24 * HOUR, T0 - HOUR], T0, T0), [T0 - HOUR, T0])
    assert.deepEqual(withStop(undefined, T0 - 25 * HOUR, T0), [])
  })
})

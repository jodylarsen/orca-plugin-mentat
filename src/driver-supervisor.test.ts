/** The supervisor is worked out from the lists of the pass itself (docs/session-driver.md section 2). */
import { NO_SENDER } from './driver-delivery'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readHeartbeat } from './driver-store'
import type { GateDef } from './driver-types'
import { createSupervisorWatch, type DriverWiringDeps } from './driver-wiring'
import { FakeWorld, MINUTE, actSettings, pluginSettings, policyWith, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordFiles } from './fixtures/driver-fakes-pass'
import type { PluginSettings } from './protocol'
import { defaultPaths, noteAskSession, readAskSessions, type SupervisorPaths } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const DIRTY = tree({ dirty: 1 })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const GATES = policyWith({ example: { base: 'main', gates: [LINT] } })
const PROJECT = { id: 'p1', displayName: 'Example', kind: 'git', sourceRepoIds: ['r1'] }
const MENTAT = { id: 'r1::/work/mentat', repoId: 'r1', projectId: 'p1', path: '/work/mentat', isMainWorktree: false }

/** Act mode with gate runs on, the roles read as in the worker. `handle`: what the last wake or snapshot found. */
function setup(plugin: Partial<PluginSettings>, handle: string | null, ...list: Array<[FakeSession, FakeTree]>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-supervisor-'))
  dirs.push(home)
  const paths: SupervisorPaths = { ...defaultPaths(home), stateDir: home, askSessionsPath: path.join(home, 'ask-sessions.json') }
  const world = new FakeWorld()
  world.add(...list)
  world.projects = [PROJECT]
  world.worktrees = [MENTAT]
  const state = { plugin: pluginSettings(plugin), handle }
  const wiring = { settings: () => state.plugin, paths: () => paths, cli: world.cli, supervisorHandle: () => state.handle, readStored: async () => undefined } as unknown as DriverWiringDeps
  const watch = createSupervisorWatch(wiring)
  const settings = actSettings({ driverRunGates: true })
  const pass = async (over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => {
    const res = await runDriverPass(passDeps(world, home, { settings, roles: watch.roles, senderProblem: () => (watch.sender() ? null : `${NO_SENDER}${watch.why() ? ` (${watch.why()})` : ''}`), ...over }))
    world.now += 2 * MINUTE
    return res
  }
  const states = (res: DriverPassResult) => res.view.sessions.map((s) => s.key)
  return { home, paths, world, state, watch, pass, states }
}

const there = (id: string, over: Partial<FakeSession> = {}): FakeSession => session(id, { worktree: '/work/mentat', ...over })
const TARGET = { supervisorTarget: 'project:p1' }

describe('the supervisor of a picked project', () => {
  for (const [what, handle] of [['nothing was resolved', ''], ['the handle of the target before is still resolved', 'term_home'], ['no snapshot was made', null]] as const) {
    it(`gets no message before the first wake: ${what}`, async () => {
      const { world, watch, pass, states } = setup(TARGET, handle, [there('sup'), DIRTY], [session('s1'), DIRTY])
      const res = await pass()
      assert.deepEqual([res.errors, states(res)], [[], ['local:s1']])
      assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s1'])
      assert.equal(watch.sender(), 'term_sup')
    })
  }

  it('gets no gate run', async () => {
    const { world, pass } = setup(TARGET, '', [there('sup'), tree()])
    world.policy = GATES
    await pass()
    assert.deepEqual([world.sent, world.started], [[], []])
    const control = setup({}, 'term_home', [there('sup'), tree()])
    control.world.policy = GATES
    await control.pass()
    assert.equal(control.world.started.length, 1, 'the same session is driven when it is not the supervisor')
  })

  it('is alone protected, not a session with a handle of an earlier target', async () => {
    const { world, pass } = setup({ ...TARGET, supervisorTerminal: 'term_old' }, 'term_old', [there('sup'), DIRTY], [session('s1', { handle: 'term_old' }), DIRTY])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s1'])
  })

  it('shares its worktree with sessions that are not driven either', async () => {
    const { world, watch, pass, states } = setup(TARGET, 'term_sup', [there('other'), DIRTY], [there('sup'), DIRTY])
    const res = await pass()
    assert.deepEqual([world.sent, states(res), watch.sender()], [[], [], 'term_sup'])
  })

  it('is told from the question sessions beside it', async () => {
    const { paths, watch, pass } = setup(TARGET, '', [there('ask'), DIRTY], [there('sup'), DIRTY])
    fs.writeFileSync(paths.askSessionsPath, '["term_ask"]')
    assert.deepEqual((await pass()).errors, [])
    assert.equal(watch.sender(), 'term_sup')
  })

  const untold: Array<[string, (s: ReturnType<typeof setup>) => void, RegExp]> = [
    ['the project has no such worktree', ({ world }) => void (world.worktrees = []), /no worktree called "mentat"/],
    ['several sessions could be it', ({ world }) => world.add([there('sup2'), DIRTY]), /several sessions/],
    ['the project is not listed', ({ world }) => void (world.projects = []), /"p1" is no git project/],
    ['a list cannot be read', ({ world }) => void (world.onCli = (args) => { if (args[0] === 'worktree' && args[1] === 'list') throw new Error('no answer') }), /worktree list: no answer/]
  ]
  for (const [what, change, why] of untold) {
    it(`is not known when ${what}: the pass does nothing and says why`, async () => {
      const s = setup(TARGET, '', [there('sup'), DIRTY], [session('s1'), DIRTY])
      change(s)
      const res = await s.pass()
      assert.deepEqual([s.world.sent, s.world.started, recordFiles(s.home).size], [[], [], 0])
      assert.match(res.error ?? '', why)
      assert.match(readHeartbeat(driverPaths(s.home))?.errors.join() ?? '', /the supervisor session/)
    })
  }

  it('is missing, and not unknown, when nobody is in its worktree', async () => {
    const { watch, pass, states } = setup(TARGET, 'term_home', [session('s1'), DIRTY])
    const res = await pass({ senderProblem: () => null })
    assert.deepEqual([res.error, states(res), watch.sender()], [undefined, ['local:s1'], ''])
  })
})

describe('the first of 51 question sessions, started while the driver was off', () => {
  const HANDLES = Array.from({ length: 51 }, (_, i) => (i === 0 ? 'term_ask' : `term_ask_${i}`))
  /** Each hand-out sees the first session in Orca's list; `cut`: only part of the list came. */
  const startAll = (paths: SupervisorPaths, cut = false): void => HANDLES.forEach((handle) => noteAskSession(paths, handle, cut ? null : new Set(['term_ask', 'term_sup'])))

  it('is not driven while it is in the worktree of the supervisor, whatever the list holds', async () => {
    const { paths, world, pass, states } = setup(TARGET, 'term_sup', [there('ask'), DIRTY], [there('sup'), DIRTY])
    fs.writeFileSync(paths.askSessionsPath, JSON.stringify(HANDLES.slice(1)))
    world.policy = GATES
    const res = await pass()
    assert.deepEqual([res.error, world.sent, world.started, states(res)], [undefined, [], [], []])
  })

  for (const cut of [false, true]) {
    it(`is not driven after the owner picks another supervisor either${cut ? ', also when the lists were cut' : ''}`, async () => {
      const { paths, world, pass } = setup({ supervisorTarget: 'session:term_sup' }, 'term_sup', [there('ask'), DIRTY], [session('sup'), DIRTY], [session('s1'), DIRTY])
      startAll(paths, cut)
      world.policy = GATES
      await pass()
      assert.deepEqual([world.sent.map((n) => n.identity.sessionId), world.started.map((g) => g.worktreePath)], [['s1'], []])
    })
  }

  it('leaves the list once its terminal is gone', () => {
    const { paths } = setup(TARGET, 'term_sup')
    startAll(paths)
    noteAskSession(paths, 'term_new', new Set(['term_ask_30']))
    const kept = readAskSessions(paths)
    assert.deepEqual([kept.length, kept.includes('term_ask'), kept.at(-1)], [50, false, 'term_new'])
  })
})

describe('the other targets', () => {
  it('a picked session is the supervisor and the sender while Orca lists it', async () => {
    const { world, watch, pass, state } = setup({ supervisorTarget: 'session:term_sup' }, null, [session('sup'), DIRTY], [session('s1'), DIRTY])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s1'])
    assert.equal(watch.sender(), 'term_sup')
    state.plugin = pluginSettings(TARGET)
    assert.equal(watch.sender(), '', 'a new target has no sender before a pass has looked for it')
    state.plugin = pluginSettings({ supervisorTarget: 'session:term_gone' })
    await pass()
    assert.equal(watch.sender(), '')
  })

  it('the supervisor home protects every session in it, and is not known before the first snapshot', async () => {
    const { paths, world, watch, pass, state } = setup({}, 'term_sup', [session('s1'), DIRTY])
    world.add([session('sup', { worktree: paths.supervisorHome }), DIRTY], [session('beside', { worktree: paths.supervisorHome }), DIRTY])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s1'])
    assert.equal(watch.sender(), 'term_sup')
    state.handle = null
    assert.match((await pass()).error ?? '', /the supervisor session/)
  })
})

describe('a restart that gives the picked session another handle', () => {
  const PICK = { supervisorTarget: 'session:term_sup' }
  const NEW = (id: string): [FakeSession, FakeTree] => [session(id), DIRTY]

  it('with one match is followed and the session is not driven', async () => {
    const { world, watch, pass } = setup(PICK, null, [session('sup', { title: 'Supervisor' }), DIRTY])
    await pass()
    assert.equal(watch.sender(), 'term_sup')
    world.sessions.find((x) => x.id === 'sup')!.handle = 'term_after_restart'
    world.add(NEW('s1'))
    const res = await pass()
    assert.deepEqual([watch.sender(), world.sent.map((n) => n.identity.sessionId), res.view.noSender], ['term_after_restart', ['s1'], undefined])
  })

  it('another session with the same worktree and title is never adopted', async () => {
    const { world, watch, pass } = setup(PICK, null, [there('sup', { title: 'Supervisor' }), DIRTY])
    await pass()
    world.sessions.splice(world.sessions.findIndex((s) => s.id === 'sup'), 1, there('other', { title: 'Supervisor', handle: 'term_new' }))
    await pass()
    assert.equal(watch.sender(), '')
  })

  it('with two lookalikes and no mark of the session does not guess: no sender, a fault that says why', async () => {
    const { world, watch, pass } = setup(PICK, null, [there('sup', { title: 'Supervisor' }), DIRTY])
    await pass()
    world.sessions.splice(world.sessions.findIndex((s) => s.id === 'sup'), 1)
    const bare = (handle: string, leafId: string) => ({ handle, tabId: 'x', leafId, title: 'Supervisor', worktreePath: '/work/mentat', connected: true, writable: true })
    world.extraTerminals.push(bare('term_a', 'a'), bare('term_b', 'b'))
    world.add(NEW('s1'))
    const res = await pass()
    assert.equal(watch.sender(), '')
    assert.match(res.view.noSender ?? '', /no supervisor session to protect from driver input \(the picked session term_sup is not listed any more/)
  })

  it('with none alarms once and clears when the session is back', async () => {
    const { world, watch, pass } = setup(PICK, null, [session('sup', { title: 'Supervisor' }), DIRTY])
    await pass()
    const [gone] = world.sessions.splice(world.sessions.findIndex((s) => s.id === 'sup'), 1)
    world.add(NEW('s1'))
    for (let i = 0; i < 6; i++) await pass()
    assert.deepEqual([watch.sender(), world.notes.length, world.logged.length], ['', 1, 1])
    world.sessions.push({ ...gone, handle: 'term_back' })
    const res = await pass()
    assert.deepEqual([watch.sender(), res.view.noSender], ['term_back', undefined])
  })

  it('with a damaged record still protects the picked session from being driven', async () => {
    const { paths, world, pass } = setup(PICK, null, [session('sup'), DIRTY], [session('s1'), DIRTY])
    fs.mkdirSync(path.join(paths.stateDir, 'driver'), { recursive: true })
    fs.writeFileSync(path.join(paths.stateDir, 'driver', 'supervisor-identity.json'), '{')
    const res = await pass()
    assert.deepEqual(res.view.sessions.map((s) => s.key), ['local:s1'])
    assert.match(res.view.noSender ?? '', /cannot be read/)
    assert.deepEqual(world.sent, [])
  })
})

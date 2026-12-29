/** What a pause made with the panel's button holds in the driver, and what the mind map shows of it (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { readHeldSessions } from './driver-held-sessions'
import { runDriverPass } from './driver-runner'
import { readHolds, type DriverWiringDeps } from './driver-wiring'
import { actSettings, FakeWorld, MINUTE, passDeps, pluginSettings, policyWith, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'
import type { MindMapNode, SupervisorSnapshot } from './protocol'
import type { GateDef } from './driver-types'
import { defaultPaths, readPausedState, type SupervisorPaths } from './supervisor-state'
import activate, { deactivate } from './worker'

const dirs: string[] = []
afterEach(() => {
  deactivate()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const DIRTY = tree({ dirty: 1 })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const PANE = 'tab-p:leaf-p'
const chat = (id: string, pane: string): FakeSession => session(id, { kind: 'chat', pane })

/** The worker behind the panel and the driver's passes, over one fake Orca and one state folder. */
async function setup(...list: Array<[FakeSession, FakeTree]>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-held-panel-'))
  dirs.push(home)
  const stateDir = path.join(home, 'state')
  const paths: SupervisorPaths = { ...defaultPaths(home), stateDir, pausedPath: path.join(stateDir, 'paused.json'), plansDir: path.join(home, 'plans') }
  for (const dir of [stateDir, paths.plansDir]) fs.mkdirSync(dir, { recursive: true })
  const world = new FakeWorld()
  world.add(...list)
  world.projects = [{ id: 'p1', displayName: 'Example', kind: 'git', sourceRepoIds: ['/repos/example'] }]
  const known = new Set(['agent list', 'terminal list', 'project list', 'worktree list'])
  const cli = async (args: string[]): Promise<unknown> => (known.has(args.slice(0, 2).join(' ')) ? world.cli(args) : {})
  const w = await mountWorker(
    { default: (orca) => activate(orca, { paths, cli: cli as never, probeLock: async () => false, disableTimers: true }), deactivate },
    { host: mockHost({ settings: { supervisorTerminal: '', clockEnabled: false } }) }
  )
  const wiring = { settings: () => pluginSettings(), paths: () => paths } as DriverWiringDeps
  const pass = async (): Promise<void> => {
    await runDriverPass(passDeps(world, stateDir, { settings: actSettings({ driverRunGates: true, driverDriveChats: true }), holds: (lists) => readHolds(wiring, lists) }))
    world.now += 2 * MINUTE
  }
  const nodes = async (): Promise<MindMapNode[]> => Object.values(((await w.request('supervisor.refresh')) as SupervisorSnapshot).nodes).filter((n) => n.kind === 'agent')
  const paused = async (): Promise<Array<[string | undefined, boolean]>> => (await nodes()).map((n): [string | undefined, boolean] => [n.sessionId, n.paused === true]).sort()
  /** The button of a session's node, which says Pause or Resume by what the map showed last. */
  const click = async (sessionId: string): Promise<void> => {
    const node = (await nodes()).find((n) => n.sessionId === sessionId)
    assert.ok(node)
    await w.request('supervisor.togglePause', { kind: 'agent', id: node.pauseKey ?? node.terminalHandle ?? node.id, paused: node.paused !== true })
  }
  return { paths, world, w, pass, paused, click }
}

describe('a pause made in the panel', () => {
  it('holds both sessions of one terminal, under any handle they get', async () => {
    const pane = PANE
    const { world, pass, paused, click } = await setup(
      [session('s1', { handle: 'term_1', pane }), DIRTY],
      [session('s2', { handle: 'term_1', pane }), DIRTY],
      [session('g2', { handle: 'term_1', pane }), tree()]
    )
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    await click('s1')
    await pass()
    assert.deepEqual([world.sent, world.started], [[], []])
    assert.deepEqual(await paused(), [['g2', true], ['s1', true], ['s2', true]])
    world.sessions.forEach((s, i) => Object.assign(s, { handle: `term_${i + 5}`, pane: undefined }))
    await pass()
    assert.deepEqual([world.sent, world.started], [[], []])
    await click('s2')
    await pass()
    assert.deepEqual([world.sent.map((n) => n.identity.sessionId).sort(), world.started.length], [['s1', 's2'], 1])
  })

  it('holds a chat that moved to another pane and the chat that took its place, until one Resume', async () => {
    const { paths, world, pass, paused, click } = await setup([chat('c1', PANE), DIRTY])
    await click('c1')
    Object.assign(world.sessions[0], { pane: 'tab-q:leaf-q' })
    world.add([chat('c2', PANE), DIRTY])
    await pass()
    assert.equal(world.sent.length, 0)
    assert.deepEqual(await paused(), [['c1', true], ['c2', true]])
    await click('c2')
    assert.deepEqual([readPausedState(paths).agents, await paused()], [[], [['c1', false], ['c2', false]]])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId).sort(), ['c1', 'c2'])
  })

  it('holds and shows a session the map alone saw under the paused handle', async () => {
    const { world, pass, paused, click } = await setup([session('s1', { handle: 'term_1', pane: PANE }), DIRTY])
    await click('s1')
    // No pass runs in between, as while the driver is off.
    world.sessions[0].id = 's9'
    assert.deepEqual(await paused(), [['s9', true]])
    world.sessions[0].handle = 'term_2'
    assert.deepEqual(await paused(), [['s9', true]])
    await pass()
    assert.equal(world.sent.length, 0)
    await click('s9')
    await pass()
    assert.equal(world.sent.length, 1)
  })

  it('holds and shows a session the map saw under the later handle of a paused one', async () => {
    const { world, pass, paused, click } = await setup([session('s1', { handle: 'term_1', pane: PANE }), DIRTY], [session('n1', { handle: 'term_n' }), tree()])
    await click('s1')
    world.sessions[0].handle = 'term_2'
    await paused()
    world.sessions[0].id = 's9'
    assert.deepEqual(await paused(), [['n1', false], ['s9', true]])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['n1'])
    await click('s9')
    assert.deepEqual(await paused(), [['n1', false], ['s9', false]])
  })

  it('binds the sessions of open questions as well, while no pass runs', async () => {
    const { paths, world, pass, paused } = await setup([session('s1', { handle: 'term_1', pane: PANE }), DIRTY])
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'example.json'), JSON.stringify([{ id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_1' }]))
    assert.deepEqual(await paused(), [['s1', false]], 'a question is no pause')
    world.sessions[0].id = 's9'
    await paused()
    world.sessions[0].handle = 'term_2'
    await pass()
    assert.equal(world.sent.length, 0)
  })

  it('resumes the pause made for the session before one it shares', async () => {
    const { paths, world, paused, click } = await setup([session('a', { handle: 'term_1' }), DIRTY], [session('x', { handle: 'term_9' }), DIRTY])
    await click('a')
    await click('x')
    // x comes under the pause of a, which stands first in the file.
    world.sessions[0].handle = 'term_5'
    world.sessions[1].handle = 'term_1'
    assert.deepEqual(await paused(), [['a', true], ['x', true]])
    await click('x')
    assert.deepEqual(readPausedState(paths).agents, ['term_1'])
  })

  it('holds the session whose node was clicked, whatever handle it has by then', async () => {
    const { world, w, pass, paused } = await setup([session('s1', { handle: 'term_1', pane: PANE }), DIRTY], [session('n1', { handle: 'term_n' }), DIRTY])
    await paused()
    world.sessions[0].handle = 'term_2'
    // The worker has seen the new handle, the page has not.
    await paused()
    const res = (await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1', sessionId: 's1', paused: true })) as { paused: boolean; notListed?: boolean }
    assert.deepEqual([res.paused, res.notListed], [true, undefined])
    assert.deepEqual(await paused(), [['n1', false], ['s1', true]])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['n1'])
  })

  it('holds the clicked session also when its old handle is paused already for another', async () => {
    const { world, w, paused } = await setup([session('s1', { handle: 'term_1', pane: PANE }), DIRTY])
    await paused()
    await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1', paused: true })
    world.sessions[0].handle = 'term_2'
    world.add([session('s2', { handle: 'term_3' }), DIRTY])
    await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1', sessionId: 's2', paused: true })
    assert.deepEqual(await paused(), [['s1', true], ['s2', true]])
  })

  it('says when Orca no longer lists the clicked session', async () => {
    const { paths, world, w, paused } = await setup([session('s1', { handle: 'term_1' }), DIRTY])
    await paused()
    world.sessions.length = 0
    const res = (await w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1', sessionId: 's1', paused: true })) as { notListed?: boolean }
    assert.deepEqual([res.notListed, readPausedState(paths).agents], [true, ['term_1']])
  })

  it('is refused while the stored pauses cannot be read, and changes nothing', async () => {
    for (const text of ['{broken', '[]', '{"agents":"term_9"}']) {
      const { paths, w } = await setup([session('s1', { handle: 'term_1' }), DIRTY])
      fs.writeFileSync(paths.pausedPath, text)
      for (const input of [{ kind: 'agent', id: 'term_1', paused: true }, { kind: 'agent', id: 'term_1', paused: false }, { kind: 'project', id: 'example', paused: true }]) {
        await assert.rejects(w.request('supervisor.togglePause', input), /pauses.*could not be read/i)
      }
      assert.equal(fs.readFileSync(paths.pausedPath, 'utf8'), text)
      const snap = (await w.request('supervisor.refresh')) as SupervisorSnapshot
      assert.match(snap.paused.error ?? '', /paused\.json/)
      await w.deactivate()
    }
  })

  it('of a project is remembered at once, and so is its end', async () => {
    const { paths, w } = await setup([session('s1', { handle: 'term_1' }), DIRTY])
    const remembered = () => readHeldSessions(paths.stateDir).has('project:example')
    for (const paused of [true, false]) {
      await w.request('supervisor.togglePause', { kind: 'project', id: 'example', paused })
      assert.equal(remembered(), paused)
    }
  })

  it('never does the opposite of what the button said when the map was old', async () => {
    const { paths, w } = await setup([session('s1', { handle: 'term_1' }), DIRTY])
    const press = (paused: boolean) => w.request('supervisor.togglePause', { kind: 'agent', id: 'term_1', paused })
    for (const [wanted, stored] of [[true, ['term_1']], [true, ['term_1']], [false, []], [false, []]] as const) {
      const res = (await press(wanted)) as { paused: boolean }
      assert.deepEqual([res.paused, readPausedState(paths).agents], [wanted, stored])
    }
  })

  it('pauses the pane, not a number in the list, when two chats show the same pane', async () => {
    const { world, pass, click } = await setup([chat('c1', PANE), DIRTY], [chat('c2', PANE), DIRTY])
    await click('c2')
    await pass()
    assert.deepEqual(world.sent, [])
  })
})

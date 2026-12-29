/** A hold is for everybody under the handle it was stored under, and for the session it was made for under any handle (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { JournalEntry } from './driver-types'
import { readHolds, type DriverWiringDeps } from './driver-wiring'
import type { GateDef } from './driver-types'
import { actSettings, FakeWorld, MINUTE, passDeps, pluginSettings, policyWith, recordOf, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'
import { defaultPaths, togglePausedItem, type SupervisorPaths } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const DIRTY = tree({ dirty: 1 })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }

/** Passes with the owner's real files; every pass has a memory of its own, as after a restart of the worker. */
function setup(...list: Array<[FakeSession, FakeTree]>) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-held-'))
  dirs.push(home)
  const paths: SupervisorPaths = { ...defaultPaths(home), stateDir: home, pausedPath: path.join(home, 'paused.json'), ledgerPath: path.join(home, 'ledger.jsonl'), plansDir: path.join(home, 'plans') }
  const world = new FakeWorld()
  world.add(...list)
  const owner = { excludedProjects: '' }
  const wiring = { settings: () => pluginSettings(owner), paths: () => paths } as DriverWiringDeps
  const pass = async (): Promise<DriverPassResult> => {
    const res = await runDriverPass(passDeps(world, home, { settings: actSettings({ driverRunGates: true }), holds: (lists) => readHolds(wiring, lists) }))
    world.now += 2 * MINUTE
    return res
  }
  const pause = (key: string, kind: 'agent' | 'project' = 'agent') => togglePausedItem(kind, key, paths)
  const stops = (): JournalEntry[] => readJournalTail(driverPaths(home), 500).filter((e) => e.event === 'stop')
  return { home, paths, world, owner, wiring, pass, pause, stops }
}

describe('a paused session', () => {
  it('stays paused under another terminal handle until the owner lifts the pause', async () => {
    const { home, world, pass, pause, stops } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    pause('term_1')
    assert.equal((await pass()).sent, 0)
    world.sessions[0].handle = 'term_2'
    for (let i = 0; i < 3; i++) assert.equal((await pass()).sent, 0)
    assert.deepEqual([recordOf(home, 's1').state, recordOf(home, 's1').rule], ['paused', 'paused'])
    assert.deepEqual(stops().map((e) => [e.key, e.stop?.heldByRule]), [['local:s1', 'paused']])
    assert.match(stops()[0].detail ?? '', /kept back by the rule paused/)
    pause('term_1')
    assert.equal((await pass()).sent, 1)
    assert.equal(world.sent[0].identity.handle, 'term_2')
  })

  it('shares its pause with another session that gets its handle, until the owner lifts it', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    pause('term_1')
    await pass()
    world.sessions[0].handle = 'term_2'
    world.add([session('s2', { handle: 'term_1' }), DIRTY])
    for (let i = 0; i < 2; i++) assert.equal((await pass()).sent, 0)
    pause('term_1')
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId).sort(), ['s1', 's2'])
  })

  it('stays paused when its terminal gets a new session ID', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('g1', { handle: 'term_g' }), tree()])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    for (const handle of ['term_1', 'term_g']) pause(handle)
    await pass()
    // As /clear does in a terminal: the same pane and handle, another ID.
    Object.assign(world.sessions[0], { id: 's9', pane: 'tab-s1:leaf-s1' })
    Object.assign(world.sessions[1], { id: 'g9', pane: 'tab-g1:leaf-g1' })
    for (let i = 0; i < 2; i++) await pass()
    assert.deepEqual([world.sent, world.started], [[], []])
    pause('term_1')
    pause('term_g')
    await pass()
    assert.deepEqual([world.sent.map((n) => n.identity.sessionId), world.started.length], [['s9'], 1])
  })

  it('stays paused when it was away for some passes', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    pause('term_1')
    await pass()
    const [s1] = world.sessions.splice(0)
    await pass()
    world.sessions.push({ ...s1, handle: 'term_2' })
    assert.equal((await pass()).sent, 0)
  })

  it('that is a chat stays paused in another pane', async () => {
    const { wiring, pause } = setup()
    const row = (paneKey: string) => ({ agents: [{ orcaSessionId: 'c1', kind: 'chat', paneKey }], terminals: [] })
    pause('agent:local:tab:leaf')
    readHolds(wiring, row('tab:leaf'))
    const res = readHolds(wiring, row('other:pane'))
    assert.ok('sources' in res && res.sources.heldSessions?.paused.has('c1'))
  })

  it('is held by its handle while Orca gives no session ID, and both sessions of one terminal are', async () => {
    const { wiring, pause } = setup()
    const lists = (...ids: Array<string | undefined>) => ({ agents: ids.map((orcaSessionId) => ({ orcaSessionId, terminalHandle: 'term_1' })), terminals: [] })
    const read = (l: ReturnType<typeof lists>) => {
      const res = readHolds(wiring, l)
      assert.ok('sources' in res)
      return [[...res.sources.pausedAgents], [...(res.sources.heldSessions?.paused ?? [])]]
    }
    pause('term_1')
    assert.deepEqual(read(lists(undefined)), [['term_1'], []])
    assert.deepEqual(read(lists('s1', 's2')), [['term_1'], ['s1', 's2']])
    assert.deepEqual(read(lists('s3')), [['term_1'], ['s1', 's2']])
    pause('term_1')
    read(lists('s1'))
    pause('term_1')
    assert.deepEqual(read(lists('s1', undefined)), [['term_1'], ['s1']], 'one that never gets an ID keeps nobody from being bound')
  })

  it('in a paused project does not depend on a handle', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    pause('example', 'project')
    await pass()
    world.sessions[0].handle = 'term_2'
    assert.equal((await pass()).sent, 0)
    pause('example', 'project')
    assert.equal((await pass()).sent, 1)
  })

  it('counts as held when the memory of holds is damaged', async () => {
    const { home, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    pause('term_1')
    await pass()
    pause('term_1')
    fs.writeFileSync(path.join(driverPaths(home).dir, 'held-sessions.json'), '{"schema":1,"holds":{"pause:term_1":{"sessions":"s1"}}}')
    const res = await pass()
    assert.equal(res.sent, 0)
    assert.match(res.errors.join(), /what holds sessions back could not be read/)
  })
})

describe('a session with an open owner question', () => {
  const DRAFT = { id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p' }
  const decisions = ({ paths }: ReturnType<typeof setup>, ...terminals: string[]): void => {
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'example.json'), JSON.stringify(terminals.map((terminal, i) => ({ ...DRAFT, id: `EX-${i + 1}`, terminal }))))
  }
  const answer = ({ paths }: ReturnType<typeof setup>, id: string): void =>
    fs.appendFileSync(paths.ledgerPath, `${JSON.stringify({ kind: 'answer', project: 'example', ids: [id], detail: 'd', at: 1 })}\n`)

  it('is held under another handle until the question is answered', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY])
    decisions(s, 'term_1')
    assert.equal((await s.pass()).sent, 0)
    s.world.sessions[0].handle = 'term_2'
    assert.equal((await s.pass()).sent, 0)
    assert.equal(recordOf(s.home, 's1').rule, 'owner-question')
    answer(s, 'EX-1')
    assert.equal((await s.pass()).sent, 1)
  })

  it('shares the hold with the next session that gets its handle, until the answer', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY])
    decisions(s, 'term_1')
    await s.pass()
    s.world.sessions[0].handle = 'term_2'
    s.world.add([session('s2', { handle: 'term_1' }), DIRTY])
    assert.equal((await s.pass()).sent, 0)
    answer(s, 'EX-1')
    await s.pass()
    assert.deepEqual(s.world.sent.map((n) => n.identity.sessionId).sort(), ['s1', 's2'])
  })

  it('is held when its terminal gets a new session ID', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY])
    decisions(s, 'term_1')
    await s.pass()
    Object.assign(s.world.sessions[0], { id: 's9', pane: 'tab-s1:leaf-s1' })
    assert.equal((await s.pass()).sent, 0)
    answer(s, 'EX-1')
    assert.equal((await s.pass()).sent, 1)
  })

  it('is held under another handle also after its project was excluded for a while', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY])
    decisions(s, 'term_1')
    await s.pass()
    s.owner.excludedProjects = 'example'
    s.world.sessions[0].handle = 'term_2'
    assert.equal((await s.pass()).sent, 0)
    s.owner.excludedProjects = ''
    assert.equal((await s.pass()).sent, 0)
    answer(s, 'EX-1')
    assert.equal((await s.pass()).sent, 1)
    assert.equal(fs.readFileSync(path.join(driverPaths(s.home).dir, 'held-sessions.json'), 'utf8').includes('question:'), false)
  })
})

/** A hold is for everybody under the handle it was stored under, and for the session it was made for under any handle (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { MAX_SESSIONS_PER_HOLD, noteAgentPause, pauseHoldKey, pausesOf, readHeldSessions } from './driver-held-sessions'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { JournalEntry } from './driver-types'
import { readHolds, type DriverWiringDeps } from './driver-wiring'
import type { GateDef } from './driver-types'
import { actSettings, agentRow, FakeWorld, MINUTE, pluginSettings, policyWith, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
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

describe('a hold on a session that Orca lists twice', () => {
  const TWO = { title: 'Another title', terminalHandle: 'term_b', paneKey: 'tab-b:leaf-b' }
  for (const [where, name] of [['the terminal', 'term_b'], ['the pane', 'agent:local:tab-b:leaf-b'], ['the terminal of the first row', 'term_1']]) {
    it(`stays with it when it is listed once again, stored under ${where} that only one row names`, async () => {
      const { home, world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY])
      world.extraAgents = [{ ...agentRow(world.sessions[0]), ...TWO }]
      pause(name)
      await pass()
      world.extraAgents = []
      world.sessions[0].handle = 'term_c'
      assert.equal((await pass()).sent, 0)
      assert.equal(recordOf(home, 's1').state, 'paused')
      pause(name)
      assert.equal((await pass()).sent, 1)
    })
  }

  it('stays with it for an open owner question too', async () => {
    const { home, paths, world, pass } = setup([session('s1', { handle: 'term_1' }), DIRTY])
    world.extraAgents = [{ ...agentRow(world.sessions[0]), ...TWO }]
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
    const draft = { id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_b' }
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'example.json'), JSON.stringify([draft]))
    await pass()
    world.extraAgents = []
    assert.equal((await pass()).sent, 0)
    assert.equal(recordOf(home, 's1').rule, 'owner-question')
  })
})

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

  it('keeps a paired pause click scoped when the clicked row is no longer shown', () => {
    const { home } = setup()
    noteAgentPause(home, 'builder:term_9', true, [], { sessionId: 's1', wasPaused: false })
    assert.deepEqual(readHeldSessions(home).get(pauseHoldKey('builder:term_9'))?.sessions, ['builder:s1'])
  })

  it('scopes a paired pause button to its own host while still offering to lift a legacy pause', () => {
    const node = { id: 'agent:builder:pane', sessionId: 's1', host: 'builder', terminalHandle: 'term_1' }
    assert.equal(pausesOf(node, new Set(), new Map()).button, 'builder:term_1')
    const renamed = { ...node, host: 'renamed', holdHost: 'builder' }
    assert.equal(pausesOf(renamed, new Set(), new Map()).button, 'builder:term_1')
    assert.deepEqual(pausesOf(renamed, new Set(['builder:term_1']), new Map()).keys, ['builder:term_1'])
    assert.deepEqual(pausesOf(node, new Set(['term_1']), new Map()).keys, ['term_1'])
    assert.deepEqual(pausesOf({ ...node, host: 'local' }, new Set(['builder:term_1']), new Map()).keys, [])
  })

  it('rebinds a paired pane pause under its former display key and a raw session after reconnect', () => {
    const { home, wiring, pause } = setup()
    const pane = 'agent:station:pane1'
    const row = { key: 'builder:s1', sessionId: 's1', host: 'builder', hostLabel: 'station', paneKey: 'pane1', handle: 'term_new' }
    const read = () => readHolds(wiring, { agents: [], terminals: [], paired: [row] })
    pause(pane)
    const byName = read()
    assert.ok('sources' in byName && byName.sources.heldSessions?.paused.has(row.key))
    pause(pane)
    pause('term_old')
    noteAgentPause(home, 'term_old', true, [], { sessionId: 's1', wasPaused: false })
    const reconnect = read()
    assert.ok('sources' in reconnect && reconnect.sources.heldSessions?.paused.has(row.key))
    assert.ok(reconnect.sources.pausedAgents.has('builder:term_new'))
    assert.deepEqual(pausesOf({ id: 'agent:station:pane1', host: 'station', holdHost: 'builder', sessionId: 's1' },
      new Set(['term_old']), readHeldSessions(home)).keys, ['term_old'])
  })

  it('binds a paired session to its pause while busy and after a handle change, only on its host', () => {
    const { wiring, pause } = setup()
    const row = (handle: string) => ({
      agents: [], terminals: [], paired: [{ key: 'builder:s1', sessionId: 's1', host: 'builder', paneKey: 'pane1', handle }]
    })
    pause('term_1')
    const local = readHolds(wiring, row('term_1'))
    assert.ok('sources' in local && !local.sources.heldSessions?.paused.has('builder:s1'))
    pause('agent:builder:pane1')
    readHolds(wiring, row('term_1'))
    readHolds(wiring, { agents: [], terminals: [] })
    const after = readHolds(wiring, row('term_2'))
    assert.ok('sources' in after && after.sources.pausedAgents.has('builder:term_2'))
    assert.ok(!after.sources.pausedAgents.has('term_2'))
    assert.ok(after.sources.heldSessions?.paused.has('builder:s1'))
    assert.ok(!after.sources.heldSessions?.paused.has('s1'))
  })

  it('that is a chat stays paused in another pane', async () => {
    const { wiring, pause } = setup()
    const row = (paneKey: string) => ({ agents: [{ orcaSessionId: 'c1', kind: 'chat', paneKey }], terminals: [] })
    pause('agent:local:tab:leaf')
    readHolds(wiring, row('tab:leaf'))
    const res = readHolds(wiring, row('other:pane'))
    assert.ok('sources' in res && res.sources.heldSessions?.paused.has('c1'))
  })

  it('stays paused when its terminal gets a new session ID and then another handle', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('g1', { handle: 'term_g' }), tree()])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    for (const handle of ['term_1', 'term_g']) pause(handle)
    await pass()
    Object.assign(world.sessions[0], { id: 's9', pane: 'tab-s1:leaf-s1' })
    Object.assign(world.sessions[1], { id: 'g9', pane: 'tab-g1:leaf-g1' })
    await pass()
    world.sessions.forEach((s, i) => Object.assign(s, { handle: `term_new${i}` }))
    for (let i = 0; i < 2; i++) await pass()
    assert.deepEqual([world.sent, world.started], [[], []])
    for (const handle of ['term_1', 'term_g']) pause(handle)
    await pass()
    assert.deepEqual([world.sent.map((n) => n.identity.sessionId), world.started.length], [['s9'], 1])
  })

  it('stays paused when its terminal gets another handle and then a new session ID', async () => {
    const { home, world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('g1', { handle: 'term_g' }), tree()], [session('n1', { handle: 'term_n' }), DIRTY])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    for (const handle of ['term_1', 'term_g']) pause(handle)
    await pass()
    const [s1, g1] = world.sessions
    Object.assign(s1, { handle: 'term_2', pane: 'tab-s1:leaf-s1' })
    Object.assign(g1, { handle: 'term_h', pane: 'tab-g1:leaf-g1' })
    await pass()
    Object.assign(s1, { id: 's9' })
    Object.assign(g1, { id: 'g9' })
    await pass()
    // And once more round: the new session gets another handle and is cleared too.
    Object.assign(s1, { handle: 'term_3' })
    await pass()
    Object.assign(s1, { id: 's10' })
    await pass()
    assert.deepEqual([[...new Set(world.sent.map((n) => n.identity.sessionId))], world.started], [['n1'], []], 'only the neighbour is driven')
    assert.equal(recordOf(home, 's10').state, 'paused')
    for (const handle of ['term_1', 'term_g']) pause(handle)
    world.sent.length = 0
    await pass()
    assert.deepEqual([world.sent.map((n) => n.identity.sessionId).filter((id) => id !== 'n1'), world.started.length], [['s10'], 1])
  })

  it('is one of the newest of many that pass through its terminal, and one Resume frees them all', async () => {
    const { home, world, pass, pause } = setup()
    pause('term_1')
    const passing = Array.from({ length: 40 }, (_, i) => session(`s${i}`, { handle: 'term_1' }))
    for (const s of passing) {
      world.sessions = [s]
      world.trees.set(s.worktree, DIRTY)
      await pass()
    }
    const stored = JSON.parse(fs.readFileSync(path.join(driverPaths(home).dir, 'held-sessions.json'), 'utf8'))
    const newest = ['s0', ...passing.slice(1 - MAX_SESSIONS_PER_HOLD).map((s) => s.id)]
    assert.deepEqual(stored.holds['pause:term_1'].sessions, newest, 'the session it was made for stays in the list')

    // The newest are held under handles of their own, and so is whoever is in the terminal now, one of the dropped included.
    world.sessions = passing.filter((s) => newest.includes(s.id)).map((s) => ({ ...s, handle: `term_${s.id}` }))
    assert.equal((await pass()).sent, 0)
    world.sessions = [passing[1]]
    assert.equal((await pass()).sent, 0)
    pause('term_1')
    world.sessions = [passing[1], { ...passing[39], handle: 'term_s39' }]
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId).sort(), ['s1', 's39'])
  })

  it('binds nobody through a handle that is not held itself', async () => {
    const { world, pass, pause } = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('s2', { handle: 'term_2' }), DIRTY])
    pause('term_1')
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s2'])
    // The held session gets another handle, and a third session has that one after it.
    world.sessions[0].handle = 'term_3'
    await pass()
    world.sessions[0].handle = 'term_4'
    world.add([session('s3', { handle: 'term_3' }), DIRTY])
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s2', 's3'])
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
    assert.deepEqual(read(lists('s3')), [['term_1'], ['s1', 's2', 's3']])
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

  it('is held when its terminal gets a new session ID and then another handle', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('g1', { handle: 'term_g' }), tree()])
    s.world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    decisions(s, 'term_1', 'term_g')
    await s.pass()
    Object.assign(s.world.sessions[0], { id: 's9', pane: 'tab-s1:leaf-s1' })
    Object.assign(s.world.sessions[1], { id: 'g9', pane: 'tab-g1:leaf-g1' })
    await s.pass()
    s.world.sessions.forEach((x, i) => Object.assign(x, { handle: `term_new${i}` }))
    for (let i = 0; i < 2; i++) await s.pass()
    assert.deepEqual([s.world.sent, s.world.started], [[], []])
    answer(s, 'EX-1')
    answer(s, 'EX-2')
    await s.pass()
    assert.deepEqual([s.world.sent.map((n) => n.identity.sessionId), s.world.started.length], [['s9'], 1])
  })

  it('is held when its terminal gets another handle and then a new session ID', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY], [session('g1', { handle: 'term_g' }), tree()])
    s.world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    decisions(s, 'term_1', 'term_g')
    await s.pass()
    s.world.sessions.forEach((x, i) => Object.assign(x, { pane: `tab-${x.id}:leaf-${x.id}`, handle: `term_new${i}` }))
    await s.pass()
    s.world.sessions.forEach((x, i) => Object.assign(x, { id: `c${i}` }))
    for (let i = 0; i < 2; i++) await s.pass()
    assert.deepEqual([s.world.sent, s.world.started], [[], []])
    answer(s, 'EX-1')
    answer(s, 'EX-2')
    await s.pass()
    assert.deepEqual([s.world.sent.map((n) => n.identity.sessionId), s.world.started.length], [['c0'], 1])
  })

  it('is held under another handle also after its project was excluded for a while', async () => {
    const s = setup([session('s1', { handle: 'term_1' }), DIRTY])
    decisions(s, 'term_1')
    await s.pass()
    s.owner.excludedProjects = 'example'
    s.world.sessions[0].handle = 'term_2'
    assert.equal((await s.pass()).sent, 0)
    Object.assign(s.world.sessions[0], { id: 's9', pane: 'tab-s1:leaf-s1' })
    assert.equal((await s.pass()).sent, 0)
    s.owner.excludedProjects = ''
    assert.equal((await s.pass()).sent, 0)
    answer(s, 'EX-1')
    assert.equal((await s.pass()).sent, 1)
    assert.equal(fs.readFileSync(path.join(driverPaths(s.home).dir, 'held-sessions.json'), 'utf8').includes('question:'), false)
  })
})

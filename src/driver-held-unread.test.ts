/** Who counts as held in a pass that cannot read the pauses and questions (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { heldSessionsFile, noteAgentPause, noteProjectPause } from './driver-held-sessions'
import { driverPaths, readJournalTail } from './driver-store'
import { runDriverPass } from './driver-runner'
import { readHolds, type DriverWiringDeps } from './driver-wiring'
import { FakeWorld, MINUTE, pluginSettings, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { driverNote } from './session-driver'
import { defaultPaths, togglePausedItem, type SupervisorPaths } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

/** One session, `s1`, whose pull request was closed: the owner is told of it and the check lists it, unless it is held. */
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-held-unread-'))
  dirs.push(home)
  const paths: SupervisorPaths = { ...defaultPaths(home), stateDir: home, pausedPath: path.join(home, 'paused.json'), ledgerPath: path.join(home, 'ledger.jsonl'), plansDir: path.join(home, 'plans') }
  const world = new FakeWorld()
  const work = tree()
  world.add([session('s1', { handle: 'term_1' }), work])
  world.pr = pullRequest({ closed: true })
  const wiring = { settings: () => pluginSettings(), paths: () => paths } as DriverWiringDeps
  /** What one pass made of `s1`: its state, the notifications of the pass, and whether the check has it. */
  const pass = async (id = 's1'): Promise<[string, number, boolean]> => {
    const told = world.notes.length
    const res = await runDriverPass(passDeps(world, home, { holds: (lists) => readHolds(wiring, lists) }))
    const note = driverNote(res.rows ?? [], { now: world.now, stallMinutes: 120 })
    world.now += 2 * MINUTE
    return [recordOf(home, id).state, world.notes.length - told, note !== '']
  }
  const pause = (kind: 'agent' | 'project') => togglePausedItem(kind, kind === 'agent' ? 'term_1' : 'example', paths)
  const damage = (...files: string[]) => files.forEach((f) => fs.writeFileSync(f, '{'))
  return { home, paths, world, work, pass, pause, damage, memory: heldSessionsFile(home) }
}

/** The files of owner questions: one open question of `term_1`. */
function ask(paths: SupervisorPaths): { corrupt: () => void; repair: () => void } {
  const file = path.join(paths.plansDir, 'decisions', 'example.json')
  const text = JSON.stringify([{ id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_1' }])
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
  const repair = () => fs.writeFileSync(file, text)
  repair()
  return { corrupt: () => fs.writeFileSync(file, '{'), repair }
}

const CASES = [
  ['git was not read', (w: ReturnType<typeof tree>) => void (w.fails = true), 'unknown'],
  ['the session was on the base branch', (w: ReturnType<typeof tree>) => void Object.assign(w, { branch: 'main', aheadOfBase: 0 }), 'unmanaged']
] as const

describe('a pass that cannot read the holds', () => {
  for (const [before, change] of CASES) {
    for (const kind of ['agent', 'project'] as const) {
      it(`leaves a session with a paused ${kind} alone when ${before} in the pass before`, async () => {
        const { paths, work, pass, pause, damage } = setup()
        const asItWas = { ...work }
        pause(kind)
        change(work)
        const [state] = await pass()
        assert.notEqual(state, 'blocked')
        Object.assign(work, { fails: undefined, ...asItWas })
        damage(paths.pausedPath)
        for (let i = 0; i < 2; i++) assert.deepEqual(await pass(), ['paused', 0, false])
      })
    }

    it(`tells of a session that nothing holds, also when ${before} in the pass before`, async () => {
      const { paths, work, pass, damage } = setup()
      const asItWas = { ...work }
      change(work)
      await pass()
      Object.assign(work, { fails: undefined, ...asItWas })
      damage(paths.pausedPath)
      assert.deepEqual(await pass(), ['blocked', 1, true])
    })
  }

  it('counts whoever is under a held handle now as held', async () => {
    const { paths, world, pass, pause, damage } = setup()
    pause('agent')
    await pass()
    Object.assign(world.sessions[0], { id: 's9' })
    damage(paths.pausedPath)
    assert.deepEqual(await pass('s9'), ['paused', 0, false])
  })

  it('goes by an open question it remembers', async () => {
    const { home, paths, work, pass, damage } = setup()
    fs.mkdirSync(path.join(paths.plansDir, 'decisions'), { recursive: true })
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example\n')
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'example.json'), JSON.stringify([{ id: 'EX-1', tasks: 'T1', evidence: 'e', question: 'Go on?', options: ['yes', 'no'], recommendation: 'yes', impact: 'i', parallel: 'p', terminal: 'term_1' }]))
    work.fails = true
    await pass()
    work.fails = undefined
    damage(paths.pausedPath)
    await pass()
    assert.equal(recordOf(home, 's1').rule, 'owner-question')
  })
})

describe('passes that cannot read one of the sources', () => {
  for (const source of ['questions', 'pauses'] as const) {
    it(`still bind whoever they see under a held name: the ${source}`, async () => {
      const { home, paths, world, pass, pause, damage } = setup()
      const questions = ask(paths)
      if (source === 'pauses') {
        fs.rmSync(path.join(paths.plansDir, 'decisions', 'example.json'))
        pause('agent')
      }
      await pass()
      const stored = fs.existsSync(paths.pausedPath) ? fs.readFileSync(paths.pausedPath, 'utf8') : ''
      if (source === 'pauses') damage(paths.pausedPath)
      else questions.corrupt()
      const [s1] = world.sessions
      Object.assign(s1, { id: 'b', pane: 'tab-s1:leaf-s1' })
      await pass('b')
      Object.assign(s1, { handle: 'term_2' })
      if (source === 'pauses') fs.writeFileSync(paths.pausedPath, stored)
      else questions.repair()
      await pass('b')
      assert.equal(recordOf(home, 'b').rule, source === 'pauses' ? 'paused' : 'owner-question')
    })
  }

  it('go by the pauses as they read them when only the questions are damaged', async () => {
    for (const kind of ['agent', 'project'] as const) {
      const { paths, pass, pause } = setup()
      const questions = ask(paths)
      questions.corrupt()
      fs.rmSync(heldSessionsFile(path.dirname(paths.pausedPath)), { force: true })
      pause(kind)
      for (let i = 0; i < 2; i++) assert.deepEqual(await pass(), ['paused', 0, false], kind)
    }
  })

  it('no longer count a pause that was lifted while the questions are damaged', async () => {
    const { paths, pass, pause } = setup()
    pause('project')
    await pass()
    ask(paths).corrupt()
    pause('project')
    assert.equal((await pass())[0], 'blocked')
  })
})

describe('the questions of one project that cannot be read', () => {
  it('leave those of the others as they were read', async () => {
    const { home, paths, pass } = setup()
    ask(paths)
    fs.writeFileSync(path.join(paths.plansDir, 'projects'), 'example other\n')
    fs.writeFileSync(path.join(paths.plansDir, 'decisions', 'other.json'), '{')
    assert.deepEqual((await pass()).slice(1), [0, false])
    assert.equal(recordOf(home, 's1').rule, 'owner-question')
  })
})

describe('a memory of holds that a click or the mind map began', () => {
  it('is not taken for the whole', async () => {
    const s = setup()
    s.pause('project')
    // Only the panel wrote: a pause of another session, before any pass.
    noteAgentPause(s.home, 'term_x', true, [{ id: 'agent:local:p', terminalHandle: 'term_x', sessionId: 'x' }])
    s.damage(s.paths.pausedPath)
    assert.deepEqual((await s.pass()).slice(1), [0, false])
  })

  it('knows a project from the click that paused it', async () => {
    const s = setup()
    await s.pass()
    s.world.notes.length = 0
    s.pause('project')
    noteProjectPause(s.home, 'example', true)
    s.damage(s.paths.pausedPath)
    assert.equal((await s.pass())[0], 'paused')
  })
})

describe('a memory that a pass wrote', () => {
  it('knows a pause of a session Orca did not list then', async () => {
    const s = setup()
    s.pause('agent')
    const [asleep] = s.world.sessions.splice(0)
    await s.pass().catch(() => undefined)
    s.world.sessions.push(asleep)
    s.damage(s.paths.pausedPath)
    assert.deepEqual(await s.pass(), ['paused', 0, false])
  })
})

describe('a pass that can read neither the holds nor the memory of them', () => {
  for (const [what, prepare] of [
    ['both are damaged', (s: ReturnType<typeof setup>) => s.damage(s.paths.pausedPath, s.memory)],
    ['only the memory is damaged', (s: ReturnType<typeof setup>) => s.damage(s.memory)],
    ['nothing was ever stored in it', (s: ReturnType<typeof setup>) => { fs.rmSync(s.memory); s.damage(s.paths.pausedPath) }]
  ] as const) {
    it(`raises nothing about any session, and tells it once the holds can be read: ${what}`, async () => {
      const s = setup()
      s.work.fails = true
      s.pause('agent')
      await s.pass()
      s.work.fails = undefined
      prepare(s)
      for (let i = 0; i < 2; i++) assert.deepEqual((await s.pass()).slice(1), [0, false])
      assert.equal(s.world.sent.length, 0)
      for (const file of [s.paths.pausedPath, s.memory]) fs.rmSync(file, { force: true })
      assert.deepEqual(await s.pass(), ['blocked', 1, true])
      assert.deepEqual(await s.pass(), ['blocked', 0, true])
    })
  }

  it('tells once of finished work that has a step again, and journals no change of its state meanwhile', async () => {
    const s = setup()
    s.world.pr = pullRequest({ merged: true, closed: true })
    await s.pass()
    const before = s.world.notes.length
    s.damage(s.paths.pausedPath, s.memory)
    s.work.dirty = 1
    for (let i = 0; i < 2; i++) await s.pass()
    assert.equal(s.world.notes.length, before)
    for (const file of [s.paths.pausedPath, s.memory]) fs.rmSync(file, { force: true })
    for (let i = 0; i < 2; i++) await s.pass()
    const reopened = readJournalTail(driverPaths(s.home), 100).filter((e) => e.detail?.startsWith('reopened'))
    const changes = readJournalTail(driverPaths(s.home), 100).filter((e) => e.event === 'state' && e.from === 'merged')
    assert.deepEqual([reopened.length, changes.length, s.world.notes.length - before], [1, 1, 1])
  })

  it('still tells the owner that the git settings of a repository changed', async () => {
    const s = setup()
    await s.pass()
    s.damage(s.paths.pausedPath, s.memory)
    let reads = 0
    s.world.gitConfig = () => (reads++ % 2 === 0 ? '' : 'filter.x.clean\nrun\0')
    const [, told] = await s.pass()
    assert.equal(told, 1)
    assert.match(s.world.notes.at(-1) ?? '', /filter/)
  })
})

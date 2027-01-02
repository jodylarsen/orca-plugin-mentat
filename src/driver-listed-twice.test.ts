/** A session Orca lists twice with different facts, and what that means for its worktree (docs/session-driver.md sections 2 and 3). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { GateDef, JournalEntry } from './driver-types'
import { FakeWorld, HOUR, MINUTE, T0, actSettings, agentRow, policyWith, session, tree, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const SHARED = '/work/shared'
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const SETTINGS = actSettings({ driverRunGates: true })
/** Some milliseconds after the row it doubles, as two reports of one session are. */
const LATER = T0 - HOUR + 37

type Row = Record<string, unknown>

/** `s1` and `s2` in one worktree, both at rest; `second` is what the second row of `s1` says otherwise, `first` what the first does. */
function setup(where: FakeTree, second: Row, first: { state?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-twice-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
  world.add([session('s1', { worktree: SHARED, ...first }), where], [session('s2', { worktree: SHARED, updatedAt: T0 - 2 * HOUR }), where])
  world.extraAgents = [{ ...agentRow(world.sessions[0]), ...second }]
  const deps = passDeps(world, dir, { settings: SETTINGS })
  const pass = (over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => runDriverPass({ ...deps, ...over })
  const journal = (event: JournalEntry['event']): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === event)
  return { dir, world, pass, journal }
}

const DONE = { state: 'done', mainAgentState: 'done' }
const WORKING = { state: 'working', mainAgentState: 'working' }
const ELSEWHERE = { terminalHandle: 'term_b', paneKey: 'tab-b:leaf-b' }
const TITLE_AND_TIME = { title: 'Another title', updatedAt: LATER }

const busy: Array<[string, Row, { state?: string }]> = [
  ['working, and done under another handle and pane', { ...DONE, ...ELSEWHERE }, { state: 'working' }],
  ['done, and working under another handle and pane', { ...WORKING, ...ELSEWHERE }, {}],
  ['working, and done under another handle in the same pane', { ...DONE, terminalHandle: 'term_b' }, { state: 'working' }],
  ['done, and waiting for input', { state: 'waiting', mainAgentState: 'waiting' }, {}],
  ['done, and in a state nobody knows', { state: 'odd', mainAgentState: 'odd' }, {}],
  ['done, and done under a handle whose prompt nobody looked at', { ...ELSEWHERE }, {}],
  ['done here, and working in another worktree', { ...WORKING, ...ELSEWHERE, worktreeId: '/repos/example::/work/other' }, {}]
]

describe('a session listed twice in a shared worktree', () => {
  for (const [name, second, first] of busy) {
    it(`holds the worktree when it is listed as ${name}: no message`, async () => {
      const { dir, world, pass, journal } = setup(tree({ dirty: 2 }), second, first)
      const res = await pass()
      assert.deepEqual([world.sent.length, res.sent], [0, 0])
      assert.deepEqual([recordOf(dir, 's2').state, recordOf(dir, 's2').work?.branch], ['needs_commit', 'feat-x'], 'the other session carries the work')
      assert.match(journal('nudge')[0]?.detail ?? '', /Orca lists .*twice/)
    })

    it(`holds the worktree when it is listed as ${name}: no gate run`, async () => {
      const { dir, world, pass } = setup(tree(), second, first)
      await pass()
      assert.deepEqual([world.started.length, recordOf(dir, 's2').state], [0, 'gates_due'])
    })
  }

  it('lets the other session go on when both rows are at rest and differ in title and time only', async () => {
    const { dir, world, pass } = setup(tree({ dirty: 2 }), TITLE_AND_TIME)
    await pass()
    assert.deepEqual(world.sent.map((n) => n.identity.sessionId), ['s2'])
    assert.deepEqual([recordOf(dir, 's1').rule, recordOf(dir, 's1').work], ['role', null])
    const clean = setup(tree(), TITLE_AND_TIME)
    await clean.pass()
    assert.deepEqual(clean.world.started.map((g) => g.identity.sessionId), ['s2'])
  })

  it('gives its work to the other session', async () => {
    const { dir, world, pass } = setup(tree({ dirty: 2 }), TITLE_AND_TIME)
    const [double] = world.extraAgents
    world.extraAgents = []
    world.sessions[0].updatedAt = T0 - MINUTE
    await pass()
    assert.ok(recordOf(dir, 's1').work, 'it carried the work while it was listed once')
    world.extraAgents = [double]
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([recordOf(dir, 's1').work, recordOf(dir, 's2').work?.branch], [null, 'feat-x'])
  })

  const HOLDS: Array<[string, (world: FakeWorld) => void, state: string, rule: string]> = [
    ['is paused under its terminal', (w) => w.pausedAgents.add('term_s1'), 'paused', 'paused'],
    ['is paused under its pane', (w) => w.pausedAgents.add(`agent:local:${String(agentRow(w.sessions[0]).paneKey)}`), 'paused', 'paused'],
    ['is paused under the pane only one row has', (w) => w.pausedAgents.add('agent:local:tab-b:leaf-b'), 'paused', 'paused'],
    ['is paused, known by its session ID', (w) => w.heldSessions.paused.add('s1'), 'paused', 'paused'],
    ['has an open owner question', (w) => w.questions.add('term_s1'), 'needs_owner', 'owner-question'],
    ['has an open owner question, known by its session ID', (w) => w.heldSessions.asked.add('s1'), 'needs_owner', 'owner-question']
  ]
  for (const [name, hold, state, rule] of HOLDS) {
    for (const [what, where] of [['message', tree({ dirty: 2 })], ['gate run', tree()]] as const) {
      it(`keeps its work, and the other session gets no ${what}, when it ${name}`, async () => {
        const { dir, world, pass } = setup(where, { ...TITLE_AND_TIME, paneKey: 'tab-b:leaf-b' })
        const [double] = world.extraAgents
        world.extraAgents = []
        world.sessions[0].updatedAt = T0 - MINUTE
        await pass()
        const work = recordOf(dir, 's1').work
        assert.ok(work, 'it carried the work while it was listed once')
        world.extraAgents = [double]
        world.now += HOUR
        hold(world)
        await pass()
        assert.deepEqual([world.sent.length, world.started.length], [0, 0])
        assert.equal(recordOf(dir, 's1').work?.key, work.key)
        const other = recordOf(dir, 's2')
        assert.deepEqual([other.state, other.rule, other.work], [state, rule, null])
      })
    }
  }

  it('hands its work over once it is held no longer', async () => {
    const { dir, world, pass } = setup(tree({ dirty: 2 }), TITLE_AND_TIME)
    world.pausedAgents.add('term_s1')
    await pass()
    assert.deepEqual([world.sent.length, recordOf(dir, 's2').work], [0, null])
    world.pausedAgents.clear()
    world.now += MINUTE
    await pass()
    assert.deepEqual([world.sent.map((n) => n.identity.sessionId), recordOf(dir, 's2').work?.branch], [['s2'], 'feat-x'])
  })

  it('keeps its work while it is not known whether it is held', async () => {
    const { dir, world, pass } = setup(tree({ dirty: 2 }), TITLE_AND_TIME)
    world.holdError = 'the file is damaged'
    await pass()
    assert.deepEqual([world.sent.length, recordOf(dir, 's2').state, recordOf(dir, 's2').work], [0, 'unknown', null])
  })

  it('holds the other session also when that one has the work already', async () => {
    const { dir, world, pass } = setup(tree({ dirty: 2 }), TITLE_AND_TIME)
    world.holdError = 'nothing is sent in this pass'
    world.extraAgents.length = 0
    world.sessions[1].updatedAt = T0 - MINUTE
    await pass()
    assert.ok(recordOf(dir, 's2').work)
    world.holdError = ''
    world.extraAgents.push({ ...agentRow(world.sessions[0]), ...TITLE_AND_TIME })
    world.pausedAgents.add('term_s1')
    world.now += HOUR
    await pass()
    assert.deepEqual([world.sent.length, recordOf(dir, 's2').state], [0, 'paused'])
  })

  it('raises the alarm of a stall when the work is held for it, and says why', async () => {
    const { dir, world, pass, journal } = setup(tree({ dirty: 2 }), { ...DONE, ...ELSEWHERE }, { state: 'working' })
    for (let minutes = 0; minutes <= 200; minutes += 20) {
      world.now = T0 + minutes * MINUTE
      await pass()
    }
    const alarms = journal('alarm').filter((e) => e.key === 'local:s2')
    assert.equal(alarms.length, 1)
    assert.match(alarms[0].detail ?? '', /^stall: no change for \d+ minutes: .*Orca lists .*twice/)
    assert.equal(world.notes.filter((n) => /Orca lists .*twice/.test(n)).length, 1)
    assert.deepEqual([world.sent.length, recordOf(dir, 's2').state], [0, 'needs_commit'])
  })

  it('is told of on the Driver tab, by number and without its title', async () => {
    const { world, pass } = setup(tree({ dirty: 2 }), { title: 'Private words' })
    const res = await pass()
    assert.match(res.view.error ?? '', /Orca lists 1 session twice/)
    assert.doesNotMatch(res.view.error ?? '', /Private|Session s1/)
    assert.equal(res.blocked, null, 'the other sessions are driven')
    world.extraAgents = []
    world.now += 2 * MINUTE
    assert.equal((await pass()).view.error, undefined)
  })
})

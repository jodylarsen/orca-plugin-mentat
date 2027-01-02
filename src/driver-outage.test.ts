/** Whole passes over one forge outage: what the journal, the records and the owner get of it. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import type { DriverPassDeps } from './driver-pass-run'
import { driverPaths, readJournalTail, writeRecord } from './driver-store'
import type { GateDef, PrFact } from './driver-types'
import { FakeWorld, MINUTE, T0, TIP, actSettings, policyWith, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { gateCommandHash } from './quality-gates'
import { withReceipts } from './session-driver'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const OTHER_TIP = 'd'.repeat(40)

function setup(list: Array<[FakeSession, FakeTree]>, over: Partial<DriverPassDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-outage-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const deps = passDeps(world, dir, over)
  const pass = async (minutes = 2) => {
    world.now += minutes * MINUTE
    return runDriverPass(deps)
  }
  /** Every alarm and escalation in the journal so far, oldest first. */
  const told = (): string[] =>
    readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === 'alarm' || e.event === 'escalate').map((e) => `${e.key} ${e.event} ${e.detail}`)
  const lists = (...ids: string[]) => ids.map((id) => recordOf(dir, id)).map((r) => [r.escalated, r.alarmsRaised])
  return { dir, world, deps, pass, told, lists }
}

describe('a pass in which the forge refuses every request', () => {
  it('raises nothing that was raised before, nor does the pass after it', async () => {
    const { dir, world, pass, told, lists } = setup([
      [session('lost', { connected: false }), tree({ ahead: 2 })],
      [session('blocked', { message: 'BLOCKED: no access' }), tree()],
      [session('busy', { state: 'working' }), tree()],
      [session('no-ci'), tree()]
    ])
    const ids = ['lost', 'blocked', 'busy', 'no-ci']
    world.pr = pullRequest({ ci: 'none' })
    await pass()
    await pass(100)
    assert.deepEqual(ids.map((id) => recordOf(dir, id).rule), ['session-lost', 'agent-blocked', 'working', 'unverifiable'])
    const before = { told: told(), lists: lists(...ids), notes: world.notes.length }
    assert.equal(before.told.filter((line) => line.includes(' escalate ')).length, 3)
    assert.equal(before.told.filter((line) => line.includes(' alarm stuck')).length, 1)

    world.pr = null
    await pass()
    assert.equal(recordOf(dir, 'no-ci').state, 'unknown')
    assert.deepEqual({ told: told(), lists: lists(...ids), notes: world.notes.length }, before)
    world.pr = pullRequest({ ci: 'none' })
    await pass()
    assert.deepEqual({ told: told(), lists: lists(...ids), notes: world.notes.length }, before)

    world.trees.set('/work/lost', tree({ ahead: 3, tip: OTHER_TIP }))
    await pass()
    await pass()
    assert.deepEqual(told().slice(before.told.length).map((line) => line.split(' ').slice(0, 2)), [['local:lost', 'escalate']])
  })
})

const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const PARTS: Array<[string, PrFact | null]> = [
  ['every request', null],
  ['the requests for CI', pullRequest({ merged: true, closed: true, ci: 'unknown', ciSource: 'error' })]
]

describe('merged work in a pass in which the forge refuses', () => {
  for (const [what, refused] of PARTS) {
    it(`${what}: it stays merged, with no gate run and no news`, async () => {
      const settings = actSettings({ driverRunGates: true, driverActProjects: 'example,bare,plain' })
      const { dir, world, deps, pass, told, lists } = setup(
        [
          [session('due'), tree()],
          [session('failed'), tree()],
          [session('no-gates', { project: 'bare' }), tree()],
          // Its turn has just ended, so the exit routine is due and has to wait for the first pass of the outage.
          [session('clean', { project: 'plain', updatedAt: T0 + MINUTE }), tree()]
        ],
        { settings }
      )
      const ids = ['due', 'failed', 'no-gates', 'clean']
      const states = () => ids.map((id) => recordOf(dir, id)).map((r) => [r.state, r.rule])
      const works = () => ids.map((id) => recordOf(dir, id).work)
      world.policy = policyWith({ example: { base: 'main', gates: [LINT] }, bare: { base: 'main', gates: [], criteria: ['committed', 'gates-pass', 'ci-green', 'pr-merged'] } })
      const merged = pullRequest({ merged: true, closed: true, ci: 'success' })
      world.pr = merged
      await pass()
      const failed = recordOf(dir, 'failed')
      const receipt = { gateId: 'lint', kind: 'lint', tip: TIP, commandHash: gateCommandHash(LINT), exit: 1, timedOut: false, passed: false, durationMs: 1, logPath: '', logTail: 'boom', at: T0 } as const
      writeRecord(deps.paths, withReceipts(failed, [receipt]), failed.rev)
      await pass()
      const settled = [['merged', 'merged-unverified'], ['merged', 'merged-unverified'], ['merged', 'merged-unverified'], ['merged', 'exit-routine']]
      assert.deepEqual(states(), settled)
      assert.match(recordOf(dir, 'failed').criteria.find((c) => c.kind === 'gates-pass')?.evidence ?? '', /failed: "lint"/)
      const seen = () => ({ told: told(), lists: lists(...ids), works: works(), notes: world.notes.length, sent: world.sent.length, started: world.started.length })
      const before = seen()
      assert.deepEqual([before.sent, before.started], [0, 0])

      world.pr = refused
      for (const minutes of [30, 2]) {
        await pass(minutes)
        assert.deepEqual(states(), settled)
        assert.deepEqual({ ...seen(), sent: 0, works: before.works }, before)
      }
      assert.deepEqual(world.sent.map((n) => [n.identity.sessionId, /exit routine/.test(n.body)]), [['clean', true]])
      world.pr = merged
      await pass()
      assert.deepEqual(states(), settled)
      assert.deepEqual([told(), lists(...ids), world.started.length], [before.told, before.lists, 0])
      await pass()
      assert.equal(world.sent.length, 1)
    })
  }
})

describe('work that code had stopped, in a pass in which the forge refuses every request', () => {
  it('gets no message and no gate run, and nothing is raised again', async () => {
    const { dir, world, pass, told, lists } = setup(
      [
        [session('ahead'), tree({ ahead: 2 })],
        [session('cut'), tree()],
        [session('idle'), tree()]
      ],
      { settings: actSettings({ driverRunGates: true }) }
    )
    const ids = ['ahead', 'cut', 'idle']
    const rules = () => ids.map((id) => recordOf(dir, id).rule)
    world.pr = pullRequest({ base: 'parent', merged: true, closed: true, ci: 'success' })
    // An error is a turn that was cut off.
    world.sessions[1].state = 'error'
    await pass()
    await pass()
    assert.deepEqual(rules(), ids.map(() => 'pr-base-mismatch'))
    const seen = () => [told(), lists(...ids), ids.map((id) => recordOf(dir, id).work?.uncheckedMerges), world.notes.length, world.sent.length, world.started.length]
    const before = seen()
    const answer = world.pr
    world.pr = null
    for (const minutes of [2, 30]) {
      await pass(minutes)
      assert.deepEqual(rules(), ids.map(() => 'pr-base-mismatch'))
      assert.deepEqual(seen(), before)
    }
    world.pr = answer
    await pass()
    assert.deepEqual(rules(), ids.map(() => 'pr-base-mismatch'))
    assert.deepEqual([seen(), world.sent.length, world.started.length], [before, 0, 0])
  })
})

describe('a session that points its worktree at another repository', () => {
  const pinned = { base: 'main', gates: [], repo: 'owner/repo', host: 'forge.example' }
  const own = 'https://forge.example/owner/repo.git'
  const cases: Array<[string, string, Partial<DriverPassDeps>, [string, string]]> = [
    ['no forge there', 'https://other.example/owner/repo.git', { prLookup: async (host) => (host === 'forge.example' ? { pr: pullRequest({ closed: true }), source: 'ok' } : { pr: null, source: 'unconfigured' }) }, ['blocked', 'unverifiable']],
    ['not the pinned one', 'https://forge.example/fork/repo.git', {}, ['unknown', 'facts-unknown']]
  ]
  for (const [name, origin, over, expected] of cases) {
    it(name, async () => {
      const { dir, world, pass } = setup([[session('s1'), tree({ origin: own })]], over)
      world.pr = pullRequest({ closed: true })
      if (name === 'not the pinned one') world.policy = policyWith({ example: pinned })
      await pass()
      assert.equal(recordOf(dir, 's1').rule, 'pr-closed')
      world.trees.set('/work/s1', tree({ origin }))
      await pass()
      const { state, rule, reason } = recordOf(dir, 's1')
      assert.deepEqual([state, rule], expected, reason)
    })
  }
})

describe("the owner's list during an outage", () => {
  it('does not get work that has waited for a merge for less than a day', async () => {
    const { world, pass } = setup([[session('one'), tree()]], { settings: actSettings({ driverNudgeMerge: false }) })
    world.pr = pullRequest({ ci: 'success' })
    await pass()
    assert.deepEqual((await pass(3 * 60)).view.escalations, [])
    world.pr = null
    const { view } = await pass()
    assert.deepEqual([view.escalations, view.sessions[0].state, view.sessions[0].unread], [[], 'unknown', 'pr'])
  })

  it('keeps the sessions it had, as not confirmed', async () => {
    for (const [answer, minutes, state] of [[pullRequest({ closed: true }), 2, 'blocked'], [pullRequest({ ci: 'success' }), 25 * 60, 'merge_ready']] as const) {
      const { world, pass, told } = setup([[session('one'), tree()], [session('busy', { state: 'working' }), tree()]], { settings: actSettings({ driverNudgeMerge: false }) })
      world.pr = answer
      await pass()
      const before = (await pass(minutes)).view
      assert.deepEqual(before.escalations.map((s) => [s.key, s.state]), [['local:one', state]])
      const news = told()

      world.pr = null
      const { view } = await pass()
      assert.deepEqual(view.escalations.map((s) => [s.key, s.state, s.unread]), [['local:one', 'unknown', 'pr']])
      assert.equal(view.escalationTotal, 1)
      assert.deepEqual(told(), news)
      world.pr = answer
      assert.deepEqual((await pass()).view.escalations.map((s) => [s.key, s.state, s.unread]), [['local:one', state, undefined]])
    }
  })

  it('does not keep a session whose blocker is gone', async () => {
    const { world, pass } = setup([[session('one', { message: 'BLOCKED: no access' }), tree()], [session('two'), tree()]])
    world.pr = pullRequest({ closed: true })
    assert.deepEqual((await pass()).view.escalations.map((s) => s.key).sort(), ['local:one', 'local:two'])
    world.sessions[0].message = 'It works now.'
    world.pr = pullRequest({ ci: 'pending' })
    await pass()
    world.pr = null
    assert.deepEqual((await pass()).view.escalations, [], 'read as resolved before the outage')

    world.sessions[0].message = 'BLOCKED: no access'
    assert.deepEqual((await pass()).view.escalations.map((s) => s.key), ['local:one'])
    world.sessions[0].message = 'It works now.'
    assert.deepEqual((await pass()).view.escalations, [], 'came and went during the outage')

    world.pr = pullRequest({ ci: 'pending' })
    world.sessions[0].message = 'BLOCKED: no network'
    assert.deepEqual((await pass()).view.escalations.map((s) => s.key), ['local:one'])
    world.pr = null
    world.sessions[0].message = 'It works now.'
    assert.deepEqual((await pass()).view.escalations, [], 'resolved during the outage')
  })
})

describe('the review of a merge that is remembered', () => {
  it('is looked up by that merge while the forge does not answer', async () => {
    const asked: unknown[][] = []
    const { dir, world, pass } = setup([[session('one'), tree()]], {
      reviewLookup: (repo, number, head) => {
        asked.push([repo, number, head])
        return { review: { head, verdict: 'clean', round: 1, runDir: '/work/reviews/1' }, source: 'ok' }
      }
    })
    world.policy = policyWith({ example: { base: 'main', gates: [], criteria: ['committed', 'ci-green', 'review-clean', 'pr-merged'] } })
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass()
    assert.equal(recordOf(dir, 'one').rule, 'exit-routine')
    const [first] = asked
    world.pr = null
    await pass()
    assert.equal(recordOf(dir, 'one').rule, 'exit-routine', recordOf(dir, 'one').reason)
    assert.deepEqual(asked.at(-1), first)
    assert.ok(asked.length > 1)
  })
})

/** One journal line for every stop of a session with work left (docs/session-driver.md section 7). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { appendJournal, driverPaths, readJournalTail } from './driver-store'
import { stopNote } from './driver-stops'
import type { JournalEntry, SessionFact } from './driver-types'
import { FakeWorld, agentRow, HOUR, MINUTE, T0, actSettings, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { NOW, decide, facts, git, session as sessionFact, settings } from './session-driver-fixtures'
import { progressKey } from './session-driver-guards'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const DIRTY = tree({ dirty: 2 })
const observing = actSettings({ driverMode: 'observe' })

function setup(...list: Array<[FakeSession, FakeTree]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-stop-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const deps = passDeps(world, dir)
  const pass = (settings = actSettings(), over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => runDriverPass({ ...deps, settings, settingsNow: () => settings, ...over })
  const stops = (): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === 'stop')
  return { dir, world, deps, pass, stops }
}

/** The session ran a turn and stopped again just now. */
const newTurn = (world: FakeWorld, over: Partial<FakeSession> = {}): void => void Object.assign(world.sessions[0], { updatedAt: world.now, state: 'done', ...over })

describe('the idle time that is left', () => {
  it('counts from the end of the last turn when that is later than the status', () => {
    const left = (over: Partial<SessionFact>): number => {
      const f = facts({ git: git({ dirty: 1 }), session: sessionFact({ statusSince: NOW - HOUR, ...over }) })
      return stopNote(decide({ facts: f }).decision, f, { status: 'done', at: NOW }, settings(), NOW).idleLeftSeconds
    }
    assert.deepEqual([left({}), left({ lastTurnEndedAt: NOW - 4 * MINUTE })], [0, 6 * 60])
  })
})

describe('the line about a stop', () => {
  for (const [name, settings] of [['act', actSettings()], ['observe', observing]] as const) {
    it(`is written once per stop in ${name} mode, with the step, its key, the guards and the wait`, async () => {
      const { dir, world, pass, stops } = setup([session('s1', { updatedAt: T0 - 3 * MINUTE, message: 'Private words of the agent.' }), DIRTY])
      for (let i = 0; i < 10; i++) {
        await pass(settings)
        world.now += 2 * MINUTE
      }
      const [entry, ...more] = stops()
      assert.deepEqual(more, [])
      const facts = { git: { tip: 'a'.repeat(40), dirty: 2, untracked: 0 }, pr: 'none' } as never
      assert.deepEqual(entry.stop, {
        since: T0 - 3 * MINUTE,
        step: 'commit',
        progressKey: progressKey('commit', facts, recordOf(dir, 's1').work!.key),
        guards: ['idle-time'],
        idleLeftSeconds: 7 * 60,
        message: 'none'
      })
      assert.deepEqual([entry.key, entry.rule, entry.to, entry.mode, entry.at], ['local:s1', 'commit', 'needs_commit', name, T0])
      assert.equal(entry.detail, 'due: commit; kept back by idle-time; 7 minutes of idle time to go')
      assert.doesNotMatch(JSON.stringify(entry), /Private/)
    })
  }

  for (const [name, own] of [['with work', DIRTY], ['without a work item', tree({ branch: 'main', aheadOfBase: 0 })]] as const) {
    it(`is written once for the first stop of a session ${name}, when its turn ended a little after the status changed`, async () => {
      const { dir, world, deps, pass, stops } = setup([session('s1', { updatedAt: T0 - MINUTE }), own])
      const [{ paneKey }] = [agentRow(world.sessions[0])]
      deps.memory.turnOutcomes.set(String(paneKey), { outcome: 'success', at: T0 - MINUTE + 25 })
      for (let i = 0; i < 3; i++) {
        await pass(observing)
        world.now += MINUTE
      }
      assert.deepEqual(stops().map((e) => e.stop?.since), [T0 - MINUTE + 25])
      assert.equal(recordOf(dir, 's1').noWorkStops?.length ?? 1, 1)
    })
  }

  it('is written again for the next stop, also when the turn ran between two passes', async () => {
    const { world, pass, stops } = setup([session('s1'), DIRTY])
    await pass(observing)
    assert.deepEqual(stops().map((e) => e.stop?.guards), [[]])
    world.now += 5 * MINUTE
    newTurn(world)
    await pass(observing)
    world.now += 2 * MINUTE
    newTurn(world, { state: 'working' })
    await pass(observing)
    assert.equal(stops().length, 2)
    world.now += 2 * MINUTE
    newTurn(world)
    await pass(observing)
    assert.deepEqual(stops().map((e) => e.stop?.since), [T0 - HOUR, T0 + 5 * MINUTE, T0 + 9 * MINUTE])
  })

  it('is not written again after a restart of the driver, or when a stop only gets another name', async () => {
    const { world, deps, pass, stops } = setup([session('s1'), DIRTY])
    await pass(observing)
    world.now += 2 * MINUTE
    const { memory } = passDeps(world, dirs[0])
    await pass(observing, { memory })
    world.sessions[0].state = 'idle'
    world.now += 2 * MINUTE
    await pass(observing, { memory })
    assert.ok(deps.memory !== memory)
    assert.equal(stops().length, 1)
  })

  it('says how the last message was read and which rule came before the step', async () => {
    const { world, pass, stops } = setup([session('s1', { message: 'Which name do you prefer?' }), DIRTY])
    await pass(observing)
    world.now += MINUTE
    newTurn(world, { message: 'Want me to commit the changes?' })
    await pass(observing)
    world.now += MINUTE
    newTurn(world, { message: 'BLOCKED: no access' })
    await pass(observing)
    assert.deepEqual(stops().map(({ rule, stop }) => [rule, stop?.step, stop?.message, stop?.heldByRule, stop?.guards]), [
      ['asked-owner', 'commit', 'question', 'asked-owner', []],
      ['commit', 'commit', 'offer', undefined, ['idle-time']],
      ['agent-blocked', 'commit', 'blocker', 'agent-blocked', []]
    ])
  })

  it('names every guard, so that one behind the idle time is seen too', async () => {
    const { pass, stops } = setup([session('s1', { kind: 'chat', updatedAt: T0 - MINUTE }), DIRTY])
    await pass(observing)
    assert.deepEqual(stops()[0].stop?.guards, ['idle-time', 'chat'])
  })

  it('has no step where code waits, and is not written for finished work', async () => {
    const { world, pass, stops } = setup([session('s1'), tree()])
    world.pr = pullRequest({ ci: 'pending' })
    await pass(observing)
    assert.deepEqual(stops().map((e) => [e.key, e.rule, e.stop?.step, e.detail]), [['local:s1', 'wait-ci', undefined, 'due: nothing code can ask for']])
    world.pr = pullRequest({ ci: 'success', merged: true, closed: true })
    world.now += MINUTE
    newTurn(world)
    await pass(observing)
    assert.equal(stops().length, 1)
  })

  it('goes with the journal when that is rotated', async () => {
    const { dir, pass, stops } = setup([session('s1'), DIRTY])
    await pass(observing)
    const paths = driverPaths(dir)
    const [entry] = stops()
    assert.ok(Buffer.byteLength(JSON.stringify(entry)) < 1_500)
    for (let i = 0; i < 40; i++) appendJournal(paths, [entry], 5_000)
    assert.ok(fs.statSync(paths.journalPath).size < 5_000 + 1_500)
    assert.deepEqual(fs.readdirSync(paths.dir).filter((f) => f.startsWith('journal')).sort(), ['journal.jsonl', 'journal.jsonl.1'])
  })
})

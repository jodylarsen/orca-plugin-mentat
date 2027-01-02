/** One slot serves every gate job on the machine: waiting for it is no stall (docs/session-driver.md section 5.2). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readJournalTail, recordProblem } from './driver-store'
import type { DriverRecord, GateDef, GatesFact, SessionFacts } from './driver-types'
import { FakeWorld, HOUR, MINUTE, T0, TIP, actSettings, policyWith, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { GATE_SLOT_WAIT_ALARM_MINUTES, needsDecision, sessionView } from './session-driver'
import { MIN, NOW, OTHER, decide, facts, gates, git, pr, session as sessionFact, settings } from './session-driver-fixtures'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('a session that waits for the gate slot', () => {
  const waiting = (over: Partial<GatesFact> = {}, f: Partial<SessionFacts> = {}): SessionFacts => facts({ gates: gates({ due: ['lint'], slotHeldBy: 'other work', ...over }), ...f })
  const listed = (record: DriverRecord, now: number): boolean => needsDecision(sessionView(record), { now, stallMinutes: 120 })
  /** Passes every ten minutes from `from` for `minutes`; the alarms of all of them. */
  const wait = (record: DriverRecord, f: SessionFacts, from: number, minutes: number): { record: DriverRecord; alarms: string[]; now: number } => {
    const alarms: string[] = []
    let next = record
    let now = from
    for (; now <= from + minutes * MIN; now += 10 * MIN) {
      const res = decide({ record: next, facts: f, now })
      next = res.record
      alarms.push(...res.decision.alarms.map((a) => `${a.kind}: ${a.detail}`))
      assert.equal(listed(next, now), false, `listed after ${(now - NOW) / MIN} minutes`)
    }
    return { record: next, alarms, now: now - 10 * MIN }
  }

  it('says so, with the session that holds it', () => {
    const { decision, record } = decide({ facts: waiting() })
    assert.deepEqual([decision.state, decision.actions, decision.held], ['gates_due', [], 'waiting for the gate slot, held by "other work"'])
    assert.equal(sessionView(record).held, decision.held)
    assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
  })

  it('raises no stall and is not listed, and is told once when it waits for too long', () => {
    const { alarms } = wait(decide({ facts: waiting() }).record, waiting(), NOW, 6 * 60)
    assert.equal(GATE_SLOT_WAIT_ALARM_MINUTES, 120)
    assert.deepEqual(alarms, ['gate-slot: waited 120 minutes for the gate slot, held by "other work"'])
  })

  it('keeps its place in time when the slot was free for a moment and went to another session', () => {
    const first = wait(decide({ facts: waiting() }).record, waiting(), NOW, 110)
    const free = decide({ record: first.record, facts: waiting({ slotHeldBy: undefined }), now: first.now + MIN })
    assert.equal(free.decision.actions[0]?.kind, 'run-gates')
    const again = decide({ record: free.record, facts: waiting(), now: NOW + 121 * MIN })
    assert.deepEqual(again.decision.alarms.map((a) => a.kind), ['gate-slot'])
  })

  it('starts the wait again for another commit', () => {
    const first = wait(decide({ facts: waiting() }).record, waiting(), NOW, 110)
    const moved = waiting({ tip: OTHER }, { git: git({ tip: OTHER }) })
    assert.deepEqual(decide({ record: first.record, facts: moved, now: NOW + 121 * MIN }).decision.alarms, [])
  })

  it('counts time held for another reason as before', () => {
    const drafting = waiting({}, { session: sessionFact({ ownerDraft: true }) })
    const { record } = decide({ facts: drafting })
    assert.equal(record.held, 'the owner has unsent text in the session')
    const later = decide({ record, facts: drafting, now: NOW + 120 * MIN })
    assert.deepEqual([later.decision.alarms.map((a) => a.kind), listed(later.record, NOW + 120 * MIN)], [['stall'], true])
  })

  it('starts the stall time when the wait is over', () => {
    const { record, now } = wait(decide({ facts: waiting() }).record, waiting(), NOW, 60)
    const guard = facts({ gates: gates({ due: ['guards'], noMergeBase: ['guards'] }) })
    const over = decide({ record, facts: guard, now })
    const quiet = decide({ record: over.record, facts: guard, now: now + 119 * MIN })
    assert.deepEqual(quiet.decision.alarms, [])
    assert.deepEqual(decide({ record: quiet.record, facts: guard, now: now + 120 * MIN }).decision.alarms.map((a) => a.kind), ['stall'])
  })

  it('counts the time in which the slot is free and the run still does not start', () => {
    const first = wait(decide({ facts: waiting() }).record, waiting(), NOW, 60)
    const free = waiting({ slotHeldBy: undefined })
    let { record } = first
    const alarms: Array<[number, string]> = []
    for (let minute = 10; minute <= 180; minute += 10) {
      const res = decide({ record, facts: free, now: first.now + minute * MIN })
      assert.equal(res.decision.actions[0]?.kind, 'run-gates')
      record = res.record
      alarms.push(...res.decision.alarms.map((a): [number, string] => [minute, a.kind]))
    }
    assert.deepEqual([alarms, listed(record, first.now + 180 * MIN)], [[[120, 'stall']], true])
  })

  it('does not count the time its own advisory gates run', () => {
    const f = facts({ pr: pr({ ci: 'pending' }), gates: gates({ advisoryRunning: true }) })
    assert.deepEqual(wait(decide({ facts: f }).record, f, NOW, 5 * 60).alarms, [])
  })

  it('is no wait where the driver may not act', () => {
    const { decision, record } = decide({ facts: waiting(), settings: settings({ mode: 'observe' }) })
    assert.deepEqual([decision.held, record.slotWait], ['observe mode', undefined])
  })
})

describe('passes while one gate job runs', () => {
  it('alarm for a run that is called off at every pass once the slot is free', async () => {
    const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-slot-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('s1'), tree()])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    const used = actSettings({ driverRunGates: true })
    const deps: DriverPassDeps = { ...passDeps(world, dir), settings: used, settingsNow: () => used, startGateRun: () => false }
    world.job = { key: 'local:other', tip: TIP, requestKey: 'k', identity: { key: 'local:other', host: 'local', sessionId: 'other', kind: 'terminal', project: 'example', worktreePath: '/work/other' } }
    await runDriverPass(deps)
    assert.ok(recordOf(dir, 's1').slotWait)
    world.job = null
    for (let i = 0; i < 13; i++) {
      world.now += 10 * MINUTE
      await runDriverPass(deps)
    }
    assert.deepEqual([world.notes.length, recordOf(dir, 's1').state], [1, 'gates_due'])
    assert.match(world.notes[0], /no change for \d+ minutes/)
  })

  it('name the session that holds the slot, and alarm for nobody who waits', async () => {
    const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-slot-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('s1', { updatedAt: T0 - 2 * HOUR }), tree()], [session('s2'), tree()])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
    const used = actSettings({ driverRunGates: true })
    const deps: DriverPassDeps = { ...passDeps(world, dir), settings: used, settingsNow: () => used }
    const pass = (): Promise<DriverPassResult> => runDriverPass(deps)
    await pass()
    for (let i = 0; i < 11; i++) {
      world.now += 10 * MINUTE
      const { view } = await pass()
      assert.deepEqual(view.escalations, [])
      assert.equal(view.sessions.find((s) => s.key === 'local:s2')?.held, 'waiting for the gate slot, held by "Session s1"')
    }
    assert.deepEqual([world.notes, recordOf(dir, 's2').state], [[], 'gates_due'])
    const held = readJournalTail(driverPaths(dir), 100).filter((e) => e.event === 'run-gates' && e.key === 'local:s2')
    assert.ok(held.length <= 2, `${held.length} lines`)
  })
})

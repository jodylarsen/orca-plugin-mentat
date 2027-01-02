/** Advisory gates run on their own (docs/session-driver.md section 5.2): they never hold the work back and nobody is asked to fix them. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readJournalTail, writeRecord } from './driver-store'
import type { GateDef, GateReceipt, GatesFact, JournalEntry, ProjectPolicy, SessionFacts } from './driver-types'
import { DIFF_GUARDS_COMMAND, dueAdvisoryGates, gateCommandHash } from './quality-gates'
import { BASE_SHA, FakeWorld, MINUTE, T0, TIP, actSettings, policyWith, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { withAdvisoryRun, withReceipts } from './session-driver'
import { MERGED, NOW, OTHER, decide, facts, failure, gates, git, holds, pr, role, session as sessionFact, settings, MIN } from './session-driver-fixtures'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: false }
const GUARDS: GateDef = { ...LINT, id: 'guards', kind: 'guard', argv: [DIFF_GUARDS_COMMAND] }

describe('the decision about advisory gates', () => {
  const due = (over: Partial<GatesFact> = {}, f: Partial<SessionFacts> = {}): SessionFacts => facts({ pr: pr({ ci: 'pending' }), gates: gates({ advisoryDue: ['lint'], ...over }), ...f })
  const run = { kind: 'run-gates', rule: 'run-gates', gates: ['lint'], tip: facts().git!.tip, advisory: true }

  it('runs them when nothing else goes out, and leaves the state as it is', () => {
    const { decision, record } = decide({ facts: due() })
    assert.deepEqual([decision.state, decision.actions, decision.held, decision.next], ['ci_pending', [run], undefined, null])
    assert.deepEqual([record.held, record.step], [undefined, undefined])
    const capped = decide({ facts: due({}, { pr: pr({ ci: 'none' }) }) })
    assert.deepEqual(capped.decision.actions.map((a) => a.kind), ['escalate'], 'one action in a pass')
    assert.deepEqual(decide({ record: capped.record, facts: due({}, { pr: pr({ ci: 'none' }) }), now: NOW + MIN }).decision.actions, [run])
  })

  it('lets the next step and the required gates go first', () => {
    assert.deepEqual(decide({ facts: due({}, { pr: pr() }) }).decision.actions.map((a) => a.kind), ['nudge'])
    const required = decide({ facts: due({ due: ['test'] }) }).decision.actions
    assert.deepEqual(required, [{ kind: 'run-gates', rule: 'run-gates', gates: ['test'], tip: run.tip }])
  })

  it('asks nobody to fix one that failed', () => {
    const { decision } = decide({ facts: due({ advisoryDue: [], advisoryFailing: ['lint'] }) })
    assert.deepEqual([decision.state, decision.actions], ['ci_pending', []])
  })

  const silent: Array<[string, Partial<SessionFacts>]> = [
    ['the session has a role', { role: role({ supervisor: true }) }],
    ['the project is paused', { holds: holds({ projectPaused: true }) }],
    ['the session is working', { session: sessionFact({ status: 'working' }) }],
    ['the session asked something', { session: sessionFact({ lastMessage: 'Which name do you prefer?' }) }],
    ['the session waits on a prompt', { session: sessionFact({ permissionWait: true }) }],
    ['the session is gone', { session: sessionFact({ present: false, reachable: false }) }],
    ['the session only just stopped', { session: sessionFact({ statusSince: NOW - MIN }) }],
    ['a fact was not read', { pr: pr({ ci: 'unknown' }) }],
    ['the worktree is dirty', { git: git({ dirty: 1 }) }],
    ['the work is merged', { pr: MERGED.pr }],
    ['the rules are not approved', { gates: gates({ advisoryDue: ['lint'], approved: false }) }],
    ['the plan is for another tip', { gates: gates({ advisoryDue: ['lint'], tip: OTHER }) }],
    ['they run already', { gates: gates({ advisoryDue: ['lint'], advisoryRunning: true }) }]
  ]
  for (const [name, over] of silent) {
    it(`starts none when ${name}`, () => {
      const first = decide({ facts: due({}, over) })
      for (const { decision } of [first, decide({ record: first.record, facts: due({}, over), now: NOW + 1 })]) {
        assert.ok(!decision.actions.some((a) => a.kind === 'run-gates'), JSON.stringify(decision.actions))
      }
    })
  }

  it('starts none with gate runs off, in observe mode, or in a project that is not listed', () => {
    for (const over of [{ runGates: false }, { mode: 'observe' as const }, { actProjects: new Set<string>() }]) assert.deepEqual(decide({ facts: due(), settings: settings(over) }).decision.actions, [])
  })

  it('does not count a run of them as the run the work waits for', () => {
    const { decision } = decide({ facts: facts({ gates: gates({ advisoryRunning: true }) }) })
    assert.deepEqual([decision.state, decision.actions[0]?.kind], ['merge_ready', 'nudge'])
    assert.equal(decide({ facts: facts({ gates: gates({ advisoryRunning: true, failing: [failure] }) }) }).decision.rule, 'fix-gates')
  })
})

describe('which gates run beside the required ones', () => {
  it('takes the required ones too when the project waived them', () => {
    const policy: ProjectPolicy = { base: 'main', gates: [{ ...LINT, required: true }, { ...GUARDS, id: 'advice' }] }
    assert.deepEqual(dueAdvisoryGates(policy, TIP, [], { mergeBase: BASE_SHA }), ['advice'])
    assert.deepEqual(dueAdvisoryGates({ ...policy, gatesWaived: true, criteria: ['committed'] }, TIP, [], { mergeBase: BASE_SHA }), ['lint', 'advice'])
  })
})

describe('a pass with advisory gates', () => {
  const gateSettings = actSettings({ driverRunGates: true })
  const observing = actSettings({ driverMode: 'observe', driverRunGates: true })

  function setup(policy: ProjectPolicy, ...list: Array<[FakeSession, FakeTree]>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-advisory-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add(...list)
    world.pr = pullRequest({ ci: 'pending' })
    world.policy = policyWith({ example: policy })
    const deps = passDeps(world, dir)
    const pass = (over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => {
      const used = over.settings ?? gateSettings
      return runDriverPass({ ...deps, settings: used, settingsNow: () => used, ...over })
    }
    const journal = (event: JournalEntry['event']): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === event)
    return { dir, world, deps, pass, journal }
  }

  const ADVISORY: ProjectPolicy = { base: 'main', gates: [LINT, GUARDS] }
  const receipt = (gate: GateDef, passed: boolean): GateReceipt => ({ gateId: gate.id, kind: gate.kind, tip: TIP, commandHash: gateCommandHash(gate, BASE_SHA, { projectGates: ADVISORY.gates }), mergeBase: BASE_SHA, exit: passed ? 0 : 1, timedOut: false, passed, durationMs: 1, logPath: '', logTail: '', at: T0 })

  it('starts one job for a project that has only advisory gates, bound like any other', async () => {
    const { dir, world, pass, journal } = setup(ADVISORY, [session('s1'), tree()])
    const res = await pass()
    assert.deepEqual([res.started, world.started.map((r) => [r.tip, r.mergeBase, r.advisory, r.gates.map((g) => g.id)])], [1, [[TIP, BASE_SHA, true, ['lint', 'guards']]]])
    const record = recordOf(dir, 's1')
    assert.deepEqual([record.state, record.intent, record.advisoryRun?.requestKey], ['ci_pending', null, world.started[0].requestKey])
    assert.deepEqual(Object.keys(record.advisoryRun?.binding?.commands ?? {}), ['lint', 'guards'])
    assert.deepEqual(journal('run-gates').map((e) => [e.result, e.rule, e.detail]), [['done', 'run-gates', 'advisory: lint, guards']])
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([world.started.length, recordOf(dir, 's1').state], [1, 'ci_pending'])
  })

  it('starts them once the required gates have passed, and never holds a message back meanwhile', async () => {
    const required = { ...LINT, id: 'test', argv: ['test'], required: true }
    const { dir, world, deps, pass } = setup({ base: 'main', gates: [required, LINT] }, [session('s1'), tree()])
    await pass()
    assert.deepEqual(world.started.map((r) => [r.advisory, r.gates.map((g) => g.id)]), [[undefined, ['test', 'lint']]])
    world.job = null
    const record = recordOf(dir, 's1')
    writeRecord(deps.paths, { ...withReceipts(record, [receipt(required, true)]), intent: null }, record.rev)
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual(world.started.slice(1).map((r) => [r.advisory, r.gates.map((g) => g.id)]), [[true, ['lint']]])
    assert.deepEqual(world.started.slice(1).map((r) => r.projectGates.map((g) => g.id)), [['test', 'lint']], 'the diff guards know every gate of the project')
    world.pr = pullRequest({ ci: 'success' })
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([world.sent.length, recordOf(dir, 's1').advisoryRun?.requestKey], [1, world.started[1].requestKey])
  })

  it('does not run one again that has its result, and shows a failure to nobody but the owner', async () => {
    const { dir, world, deps, pass } = setup(ADVISORY, [session('s1'), tree()])
    await pass()
    world.job = null
    const record = recordOf(dir, 's1')
    writeRecord(deps.paths, withAdvisoryRun(withReceipts(record, [receipt(LINT, false), receipt(GUARDS, true)]), null), record.rev)
    world.now += 2 * MINUTE
    const res = await pass()
    assert.deepEqual([world.started.length, world.sent.length, res.view.escalations.length], [1, 0, 0])
  })

  it('gives the slot to required gates first', async () => {
    const { world, pass } = setup(ADVISORY, [session('s1', { updatedAt: T0 - 300 * MINUTE }), tree()], [session('s2', { project: 'other' }), tree()])
    world.policy = policyWith({ example: ADVISORY, other: { base: 'main', gates: [{ ...LINT, required: true }] } })
    await pass({ settings: actSettings({ driverRunGates: true, driverActProjects: 'example,other' }) })
    assert.deepEqual(world.started.map((r) => r.key), ['local:s2'])
  })

  it('leaves a diff guard without a merge base alone', async () => {
    const { world, pass } = setup({ base: 'main', gates: [GUARDS] }, [session('s1'), tree({ mergeBase: null })])
    await pass()
    assert.equal(world.started.length, 0)
  })

  it('journals once in observe mode that the run would start', async () => {
    const { dir, world, pass, journal } = setup(ADVISORY, [session('s1'), tree()])
    await pass({ settings: observing })
    world.pr = pullRequest({ ci: 'pending', draft: true })
    world.now += 2 * MINUTE
    await pass({ settings: observing })
    assert.deepEqual([world.started.length, recordOf(dir, 's1').advisoryRun], [0, undefined])
    assert.deepEqual(journal('run-gates').map((e) => [e.result, e.held, e.rule, e.detail]), [['would', undefined, 'run-gates', 'observe mode; advisory: lint, guards']])
  })

  it('changes nothing about the lines for messages that are held back meanwhile', async () => {
    const { dir, world, deps, pass, journal } = setup(ADVISORY, [session('s1'), tree()])
    const over = { settings: actSettings({ driverRunGates: true, driverDisabledRules: 'undraft,fix-ci' }), startGateRun: () => false }
    const held = (): string[] => journal('nudge').map((e) => `${e.held} ${e.rule}`)
    const next = (): Promise<DriverPassResult> => {
      world.now += 2 * MINUTE
      return pass(over)
    }
    world.pr = pullRequest({ ci: 'success', draft: true })
    await next()
    await next()
    assert.deepEqual(held(), ['true undraft'])
    world.pr = pullRequest({ ci: 'failure' })
    await next()
    assert.deepEqual(held(), ['true undraft', 'true fix-ci'], 'another message at the same commit has its own line')
    const record = recordOf(dir, 's1')
    writeRecord(deps.paths, withReceipts(record, [receipt(LINT, true), receipt(GUARDS, true)]), record.rev)
    await next()
    assert.deepEqual(held(), ['true undraft', 'true fix-ci'], 'the results are no news about the message')
  })

  it('raises an escalation once when the project waived its gates, whatever their run finds', async () => {
    const required = { ...LINT, required: true }
    const { dir, world, deps, pass, journal } = setup({ base: 'main', gates: [required], gatesWaived: true, criteria: ['committed', 'pushed', 'pr-open', 'pr-merged'] }, [session('s1'), tree()])
    world.pr = pullRequest({ closed: true })
    await pass()
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([world.started.length, world.started[0]?.advisory, journal('escalate').length, world.notes.length], [1, true, 1, 1])
    for (const passed of [false, true]) {
      world.job = null
      const record = recordOf(dir, 's1')
      writeRecord(deps.paths, withAdvisoryRun(withReceipts(record, [{ ...receipt(required, passed), at: world.now }]), null), record.rev)
      world.now += 2 * MINUTE
      await pass()
    }
    assert.deepEqual([recordOf(dir, 's1').rule, journal('escalate').length, world.notes.length], ['pr-closed', 1, 1])
  })

  it('forgets a run whose job is gone', async () => {
    const { world, pass } = setup(ADVISORY, [session('s1'), tree()])
    await pass()
    world.job = null
    world.now += 2 * MINUTE
    await pass()
    assert.equal(world.started.length, 2)
  })
})

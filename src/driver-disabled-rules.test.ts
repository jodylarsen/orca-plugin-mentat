/** The switch per kind of nudge (docs/session-driver.md section 8, `driverDisabledRules`). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { RuleId, SessionFacts } from './driver-types'
import { FakeWorld, actSettings, session as fakeSession, tree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'
import { needsDecision, recordNudge, sessionView } from './session-driver'
import { MIN, NOW, decide, facts, gates, git, pr, session, settings } from './session-driver-fixtures'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const OFF = 'this kind of nudge is switched off'
const without = (...rules: RuleId[]) => settings({ disabledRules: new Set(rules) })
const dirty = (over: Partial<SessionFacts> = {}): SessionFacts => facts({ git: git({ dirty: 1 }), ...over })

describe('a kind of nudge that is switched off', () => {
  it('keeps its state and its step, and sends nothing', () => {
    const on = decide({ facts: dirty() }).decision
    const { decision, record } = decide({ facts: dirty(), settings: without('commit') })
    assert.equal(on.actions[0]?.kind, 'nudge')
    assert.deepEqual([decision.state, decision.rule, decision.next, decision.progressKey], [on.state, on.rule, on.next, on.progressKey])
    assert.deepEqual([decision.actions, decision.held, decision.guards], [[], OFF, ['rule-off']])
    assert.equal(sessionView(record).held, OFF)
  })

  it('leaves the other kinds alone', () => {
    assert.equal(decide({ facts: dirty(), settings: without('push', 'merge') }).decision.actions[0]?.kind, 'nudge')
  })

  it('names the other holds after it', () => {
    const { decision } = decide({ facts: dirty({ session: session({ siblingBusy: true }) }), settings: without('commit') })
    assert.deepEqual([decision.held, decision.guards], [OFF, ['rule-off', 'sibling-busy']])
  })

  it('does not ask a cut-off turn for a step that is switched off', () => {
    const cutOff = dirty({ session: session({ lastTurnOutcome: 'failure' }) })
    assert.equal(decide({ facts: cutOff }).decision.actions[0]?.kind, 'nudge')
    for (const rule of ['commit', 'interrupted'] as const) {
      const { decision } = decide({ facts: cutOff, settings: without(rule) })
      assert.deepEqual([decision.state, decision.actions, decision.held], ['interrupted', [], OFF], rule)
    }
  })

  it('does not become blocked by messages that went out before', () => {
    const first = decide({ facts: dirty() })
    const nudged = [NOW, NOW + 61 * MIN].reduce((record, at) => recordNudge(record, { at, rule: 'commit', factsKey: first.decision.factsKey, result: 'sent' }), first.record)
    const now = NOW + 130 * MIN
    assert.equal(decide({ record: nudged, facts: dirty(), now }).decision.state, 'blocked')
    assert.deepEqual([decide({ record: nudged, facts: dirty(), now, settings: without('commit') }).decision.held], [OFF])
  })

  it('is listed once it lasts, like other held work', () => {
    const { record } = decide({ facts: dirty(), settings: without('commit') })
    const now = NOW + 121 * MIN
    const later = decide({ record, facts: dirty(), now, settings: without('commit') })
    assert.deepEqual([later.decision.actions.map((a) => a.kind), later.decision.alarms.map((a) => a.kind)], [['escalate'], ['stall']])
    assert.equal(needsDecision(sessionView(later.record), { now, stallMinutes: 120 }), true)
  })

  it('never keeps an escalation, an alarm or a gate run back', () => {
    const all = settings({ runGates: true, disabledRules: new Set<RuleId>(['facts-unknown', 'pr-closed', 'run-gates', 'fix-gates', 'round-cap']) })
    const closed = facts({ pr: pr({ closed: true }) })
    assert.deepEqual(decide({ facts: closed, settings: all }).decision.actions, decide({ facts: closed }).decision.actions)
    assert.equal(decide({ facts: closed, settings: all }).decision.actions[0]?.kind, 'escalate')
    assert.equal(decide({ facts: facts({ gates: gates({ due: ['lint'] }) }), settings: all }).decision.actions[0]?.kind, 'run-gates')
  })
})

describe('a pass with a kind of nudge switched off', () => {
  for (const mode of ['act', 'observe'] as const) {
    it(`sends nothing in ${mode} mode and journals the hold once, not as a message it would have sent`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-off-'))
      dirs.push(dir)
      const world = new FakeWorld()
      world.add([fakeSession('s1'), tree({ dirty: 1 })])
      const deps = passDeps(world, dir)
      const run = (disabled: string) => {
        const now = actSettings({ driverMode: mode, driverDisabledRules: disabled })
        return runDriverPass({ ...deps, settings: now, settingsNow: () => now })
      }
      const { view } = await run('commit')
      assert.deepEqual([view.sessions[0].held, view.disabledRules, world.sent], [OFF, ['commit'], []])
      const about = () => readJournalTail(driverPaths(dir), 100).filter((e) => e.event === 'nudge')
      await run('commit')
      assert.deepEqual(about().map((e) => [e.held, e.detail]), [[true, `${OFF}; next: commit the changes`]])
      await run('')
      assert.equal(about().some((e) => !e.held), true)
    })
  }
})

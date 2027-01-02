/** The limits on the messages about one step (docs/session-driver.md section 4.2, guards 5 and 10). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import type { DriverRecord, NudgeRecord } from './driver-types'
import { recordNudge, sessionView } from './session-driver'
import { MIN, NOW, decide, facts, git, session } from './session-driver-fixtures'
import { session as fakeSession, tree } from './fixtures/driver-fakes-world'
import { serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const DIRTY = facts({ git: git({ dirty: 1 }) })
const CUT_OFF = { ...DIRTY, session: session({ lastTurnOutcome: 'failure' }) }
const first = decide({ facts: DIRTY })

/** A record with commit messages at these minutes after NOW. */
const withNudges = (...list: Array<[minute: number, result: NudgeRecord['result']]>): DriverRecord =>
  list.reduce((record, [minute, result]) => recordNudge(record, { at: NOW + minute * MIN, rule: 'commit', factsKey: first.decision.factsKey, result }), first.record)
const at = (record: DriverRecord, minute: number, over = DIRTY) => decide({ record, facts: over, now: NOW + minute * MIN })

describe('the cap on messages about one step', () => {
  const both = withNudges([0, 'sent'], [61, 'sent'])

  it('holds the message to a cut-off turn also inside the waiting time', () => {
    for (const minute of [62, 76, 120]) {
      const { decision } = at(both, minute, CUT_OFF)
      assert.deepEqual([decision.state, decision.actions, decision.guards?.[0]], ['interrupted', [], 'renudge-time'], `minute ${minute}`)
    }
    const { decision } = at(both, 122, CUT_OFF)
    assert.deepEqual([decision.state, decision.rule], ['blocked', 'nudge-cap'])
  })

  it('is not reached by one of two messages, so a cut-off turn is asked to go on', () => {
    const [action] = at(withNudges([0, 'sent']), 20, CUT_OFF).decision.actions
    assert.ok(action?.kind === 'nudge' && action.rule === 'interrupted')
  })
})

describe('a message whose delivery is not known', () => {
  const cases: Array<[string, DriverRecord, number]> = [
    ['the first', withNudges([0, 'unknown']), 1],
    ['the last', withNudges([0, 'sent'], [61, 'unknown']), 62],
    ['the last, a day later', withNudges([0, 'sent'], [61, 'unknown']), 1500]
  ]
  for (const [name, record, minute] of cases) {
    it(`is reported at once: ${name}`, () => {
      const r = at(record, minute)
      assert.equal(r.decision.state, 'needs_commit')
      assert.deepEqual([r.decision.actions.filter((a) => a.kind === 'nudge'), r.decision.guards?.[0], sessionView(r.record).holds], [[], 'uncertain', ['uncertain']])
    })
  }

  it('puts the session on the list in the next pass, not after an hour', async () => {
    const s = serviceFake(dirs, {}, [fakeSession('s1'), tree({ dirty: 1 })])
    await s.pass()
    s.world.sendResult = { result: 'unknown' }
    await s.pass(61 * MIN)
    await s.pass(2 * MIN)
    assert.deepEqual([s.world.sent.length, s.listed(), s.record('s1').state], [2, ['s1'], 'needs_commit'])
  })
})

/** What a stall of work is counted from, and how often it is told of (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recordProblem } from './driver-store'
import type { DriverRecord, SessionFacts } from './driver-types'
import { needsDecision, sessionView } from './session-driver'
import { MIN, NOW, OTHER, REVIEWED, decide, facts, gates, git, holds, pr, review, session, withKinds } from './session-driver-fixtures'

const RUNNING = facts({ pr: pr({ ci: 'pending' }) })
const NOT_SAID = facts({ pr: pr({ mergeable: 'unknown' }) })
const UNREAD = facts({ pr: null, prSource: 'error', review: null, reviewSource: 'error' })

interface Told {
  minute: number
  detail: string
}

/** Passes at these minutes, with the facts `at` gives for each: every stall alarm, every escalation, and the minutes the row was listed. */
function play(minutes: readonly number[], at: (minute: number, index: number) => SessionFacts, over: Parameters<typeof decide>[0] = {}) {
  let record: DriverRecord | null = null
  const alarms: Told[] = []
  const escalated: number[] = []
  const listed: number[] = []
  minutes.forEach((minute, i) => {
    const now = NOW + minute * MIN
    const out: ReturnType<typeof decide> = decide({ ...over, record, facts: at(minute, i), now })
    record = out.record
    alarms.push(...out.decision.alarms.filter((a) => a.kind === 'stall').map(({ detail }) => ({ minute, detail })))
    if (out.decision.actions.some((a) => a.kind === 'escalate')) escalated.push(minute)
    if (needsDecision(sessionView(out.record), { now, stallMinutes: 120 })) listed.push(minute)
  })
  return { record: record as unknown as DriverRecord, alarms, escalated, listed }
}
const every = (step: number, until: number): number[] => Array.from({ length: until / step + 1 }, (_, i) => i * step)

describe('the stall time', () => {
  it('starts again when CI ends and the forge has not yet said whether the pull request can be merged', () => {
    const { alarms, escalated, listed, record } = play(every(2, 400), (minute) => (minute < 118 ? RUNNING : NOT_SAID))
    assert.deepEqual(alarms.map((a) => a.minute), [238])
    assert.match(alarms[0].detail, /^no change for 120 minutes: The forge has not said/)
    assert.deepEqual([escalated, listed[0], listed.length], [[238], 238, 82])
    assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null)
  })

  it('is told of at twice the limit, once, when two reasons alternate at every pass', () => {
    const { alarms, escalated, listed } = play(every(2, 1_000), (_, i) => (i % 2 === 0 ? RUNNING : NOT_SAID))
    assert.deepEqual([alarms.map((a) => a.minute), escalated, listed[0], listed.length], [[240], [240], 240, 381])
    assert.match(alarms[0].detail, /^240 minutes in this state at the same commit, the last 0 of them: CI is running/)
  })

  it('is told of for each thing that is waited for so long, and not again at twice the limit', () => {
    const { alarms, escalated } = play(every(5, 400), (minute) => (minute < 130 ? RUNNING : NOT_SAID))
    assert.deepEqual([alarms.map((a) => a.minute), escalated], [[120, 250], [120, 250]])
  })

  it('is not told of twice for one wait that begins before twice the limit', () => {
    // The last wait has lasted 110 minutes when the state reaches twice the limit, and 120 ten minutes later.
    const change = (minute: number): SessionFacts => (minute < 60 ? RUNNING : minute < 130 ? NOT_SAID : RUNNING)
    assert.deepEqual(play(every(5, 400), change).alarms.map((a) => a.minute), [240])
  })

  const WAITS: Array<[string, SessionFacts, SessionFacts, Parameters<typeof decide>[0]?]> = [
    ['the head of the pull request, then CI', facts({ pr: pr({ head: OTHER }) }), RUNNING],
    ['a prompt, then a question', facts({ session: session({ permissionWait: true }) }), facts({ holds: holds({ ownerQuestionOpen: true }) })],
    ['a review, then one of the whole pull request', facts({ review: 'none' }), facts({ review: review({ scope: 'delta', basis: 'delta-unanchored' }) }), withKinds(REVIEWED)],
    ['the merge base, then the gates', facts({ gates: gates({ due: ['lint'], noMergeBase: ['lint'] }) }), facts({ gates: gates({ due: ['lint'] }), session: session({ ownerDraft: true }) })]
  ]
  for (const [name, first, second, over] of WAITS) {
    it(`starts again within one state: ${name}`, () => {
      assert.deepEqual(play(every(10, 230), (minute) => (minute < 100 ? first : second), over).alarms.map((a) => a.minute), [220])
    })
  }

  it('starts again at a new commit whatever is waited for, and goes on for one reason in other words', () => {
    const moved = facts({ git: git({ tip: OTHER }), pr: pr({ head: OTHER, ci: 'pending' }), gates: gates({ tip: OTHER }) })
    assert.deepEqual(play(every(10, 230), (minute) => (minute < 100 ? RUNNING : moved)).alarms.map((a) => a.minute), [220])
    const suspected = facts({ pr: pr({ mergeable: 'unknown', conflictSuspected: true }) })
    assert.deepEqual(play(every(10, 230), (minute) => (minute < 100 ? suspected : NOT_SAID)).alarms.map((a) => a.minute), [120])
  })

  it('does not move in a pass that did not read the forge', () => {
    const { alarms, record } = play(every(10, 130), (minute) => (minute >= 40 && minute <= 60 ? UNREAD : RUNNING))
    assert.deepEqual([alarms.map((a) => a.minute), record.wait], [[120], { on: 'wait-ci/ci', since: NOW }])
    const { record: held } = play([0, 10], (minute) => (minute === 10 ? UNREAD : RUNNING))
    assert.deepEqual([held.state, held.wait], ['unknown', { on: 'wait-ci/ci', since: NOW }])
  })
})

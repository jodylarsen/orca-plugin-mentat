/**
 * What a pass that does not know who is held keeps back is told once by the first pass that knows
 * (docs/session-driver.md section 6), whatever kind of news it is.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverDecision, DriverRecord, SessionFacts } from './driver-types'
import { withoutMarks, withoutNews } from './driver-withheld-news'
import { recordNudge, type DecideInput } from './session-driver'
import { MERGED, MIN, NOW, OTHER, REVIEWED, decide, facts, gates, git, pr, review, session, withKinds } from './session-driver-fixtures'

interface Step {
  at: number
  facts: SessionFacts
  withheld?: boolean
}

/** The passes one after the other on one record: what each told, and the last record. */
function play(steps: readonly Step[], input: Partial<DecideInput> = {}, first: DriverRecord | null = null) {
  let record = first
  const told = steps.map(({ at, facts: f, withheld }) => {
    const judged = decide({ ...input, record, facts: f, now: NOW + at * MIN })
    const out = withheld ? withoutNews(record, judged) : judged
    record = out.record
    return newsOf(out.decision)
  })
  return { told, record: record as DriverRecord | null }
}

const newsOf = ({ alarms, actions }: DriverDecision): string[] => [...alarms.map((a) => a.kind), ...actions.flatMap((a) => (a.kind === 'escalate' ? [`escalate ${a.rule}`] : []))]

const DIRTY = facts({ git: git({ dirty: 1 }) })
const REOPENED = { ...MERGED, git: git({ dirty: 1 }) }
const WORKING = facts({ session: session({ status: 'working', statusSince: NOW }) })
const SLOT = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
const SILENT = { ...facts(), pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as SessionFacts

/** Work whose messages did not help, or did not go out. */
function nudged(result: 'sent' | 'failed'): DriverRecord {
  const { record, decision } = decide({ facts: DIRTY })
  const nudge = { rule: decision.rule, factsKey: decision.factsKey, ...(decision.progressKey ? { progressKey: decision.progressKey } : {}), result }
  return [0, 1, 2, 3].reduce((r, i) => recordNudge(r, { ...nudge, at: NOW + i * 60 * MIN }), record)
}

const CASES: ReadonlyArray<{ name: string; before: Step[]; news: SessionFacts; at: number; tells: string; input?: Partial<DecideInput>; first?: DriverRecord }> = [
  { name: 'finished work with a step to do again', before: [{ at: 0, facts: MERGED }], news: REOPENED, at: 2, tells: 'reopened' },
  { name: 'the last review round', before: [{ at: 0, facts: facts() }], news: facts({ review: review({ verdict: 'findings', round: 3 }) }), at: 2, tells: 'round-cap', input: withKinds(REVIEWED) },
  { name: 'a pull request for another base', before: [{ at: 0, facts: facts() }], news: facts({ pr: pr({ base: 'parent' }) }), at: 2, tells: 'pr-base-mismatch' },
  { name: 'a merge without its checks', before: [{ at: 0, facts: facts() }], news: { ...MERGED, review: 'none' }, at: 2, tells: 'merged-unverified', input: withKinds(REVIEWED) },
  { name: 'a session that works too long', before: [{ at: 0, facts: WORKING }], news: WORKING, at: 91, tells: 'stuck' },
  { name: 'a stall', before: [{ at: 0, facts: facts({ pr: pr({ ci: 'pending' }) }) }], news: facts({ pr: pr({ ci: 'pending' }) }), at: 130, tells: 'stall' },
  { name: 'a long wait for the gate slot', before: [{ at: 0, facts: SLOT }], news: SLOT, at: 130, tells: 'gate-slot' },
  { name: 'a forge that does not answer', before: [{ at: 0, facts: facts() }, { at: 2, facts: SILENT }], news: SILENT, at: 124, tells: 'escalate facts-unknown' },
  { name: 'messages that change nothing', before: [], news: DIRTY, at: 600, tells: 'nudge-cap', first: nudged('sent') },
  { name: 'messages Orca refuses', before: [], news: DIRTY, at: 600, tells: 'send-refused', first: nudged('failed') }
]

describe('news a pass kept back', () => {
  for (const { name, before, news, at, tells, input, first } of CASES) {
    it(`is told once by the next pass that knows who is held: ${name}`, () => {
      const known = play([...before, { at, facts: news }], input, first).told.at(-1)
      assert.ok(known?.includes(tells), `${known}`)
      const later = [1, 2, 3, 4].map((n) => ({ at: at + 2 * n, facts: news, withheld: n < 3 }))
      const { told } = play([...before, { at, facts: news, withheld: true }, ...later], input, first)
      assert.deepEqual(told.slice(before.length), [[], [], [], known, []])
    })
  }

  it('is still told when the session was in a turn in between', () => {
    const inTurn = { ...REOPENED, session: session({ status: 'working', statusSince: NOW + 3 * MIN }) }
    const { told } = play([{ at: 0, facts: MERGED }, { at: 2, facts: REOPENED, withheld: true }, { at: 4, facts: inTurn, withheld: true }, { at: 6, facts: REOPENED }, { at: 8, facts: REOPENED }])
    assert.deepEqual(told, [[], [], [], ['reopened'], []])
  })

  it('is not told when it no longer applies', () => {
    const { told, record } = play([{ at: 0, facts: MERGED }, { at: 2, facts: REOPENED, withheld: true }, { at: 4, facts: MERGED }])
    assert.deepEqual([told, record?.stateSince], [[[], [], []], NOW])
  })

  it('is not made of other work the session went over to', () => {
    const other = facts({ git: git({ branch: 'fix-y', tip: OTHER, dirty: 1, upstream: null, ahead: null }), pr: 'none' })
    const { told } = play([{ at: 0, facts: MERGED }, { at: 2, facts: other, withheld: true }, { at: 4, facts: other }])
    assert.deepEqual(told, play([{ at: 0, facts: MERGED }, { at: 2, facts: other }, { at: 4, facts: other }]).told)
  })

  it('is taken out of a later state of the record without the marks of news that was told', () => {
    const first = decide({ facts: facts(), now: NOW }).record
    const silent = decide({ record: first, facts: SILENT, now: NOW + 2 * MIN }).record
    const judged = decide({ record: silent, facts: SILENT, now: NOW + 124 * MIN })
    assert.deepEqual(newsOf(judged.decision).filter((n) => n.startsWith('escalate')), ['escalate facts-unknown'], 'control')
    const mark = judged.record.escalated.at(-1) ?? ''
    // The store may never have got the judgement, or have more from the owner since.
    assert.deepEqual(withoutMarks(silent, judged, { ...silent, escalated: ['told before'], alarmsRaised: ['raised before'] }), { ...silent, escalated: ['told before'], alarmsRaised: ['raised before'] })
    const later = withoutMarks(silent, judged, { ...judged.record, rev: 9, escalated: ['told before', mark] })
    assert.deepEqual([later.rev, later.escalated, later.escalationOpen, later.alarmsRaised], [9, ['told before'], undefined, silent.alarmsRaised])
  })
})

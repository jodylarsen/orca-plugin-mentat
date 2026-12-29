/** A forge that stops answering, and one that answers again, are no news about a session (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverRecord, SessionFacts } from './driver-types'
import { MIN, NOW, OTHER, REVIEWED, TIP, broken, decide, facts, failure, gates, git, holds, pr, review, session, settings, sha, withKinds } from './session-driver-fixtures'
import { recordNudge, withOwnerCriteria, type DecideInput } from './session-driver'
import { buildCriteria } from './work-item'

type Outage = (f: SessionFacts) => SessionFacts
const NOTHING_READ = { pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as const

const OUTAGES: Array<[string, Outage]> = [
  ['gives no answer', (f) => ({ ...f, ...NOTHING_READ })],
  // The pull request itself was read, what comes after it was not.
  ['answers in part', (f) => (f.pr && f.pr !== 'none' ? { ...f, pr: { ...f.pr, ci: 'unknown', ciSource: 'error', mergeable: 'unknown' }, review: null, reviewSource: 'error' } : f)]
]

/** The same facts one commit later. */
const atNewTip = (f: SessionFacts): SessionFacts => ({
  ...f,
  git: f.git && { ...f.git, tip: OTHER },
  gates: f.gates && { ...f.gates, tip: OTHER },
  pr: f.pr && f.pr !== 'none' ? { ...f.pr, head: OTHER } : f.pr
})

interface Row {
  facts: SessionFacts
  input?: Partial<DecideInput>
  /** What an earlier pass left behind. */
  before?: (record: DriverRecord) => DriverRecord
  /** Minutes between two passes. */
  gap?: number
  /** What is raised: an escalation, unless false, and these alarms. */
  escalates?: false
  alarms?: string[]
  /** Told of once whatever is committed later. */
  onceForAllTips?: true
}

const gone = session({ present: false, reachable: false })
const ahead = git({ ahead: 2 })
const ROWS: Record<string, Row> = {
  'session-lost, commits not pushed': { facts: facts({ session: gone, git: ahead }) },
  'session-lost, pull request open': { facts: facts({ session: session({ reachable: false }) }) },
  'agent-blocked, by status': { facts: facts({ session: session({ status: 'blocked' }) }) },
  'agent-blocked, by message': { facts: facts({ session: session({ lastMessage: 'BLOCKED: no access' }) }) },
  'unverifiable, no gates': { facts: facts({ gates: gates({ configured: false }) }), alarms: ['no-gates'] },
  'unverifiable, gates not approved': { facts: facts({ gates: gates({ approved: false }) }), alarms: ['gates-unapproved'] },
  'unverifiable, gate runs off': {
    facts: facts({ gates: gates({ due: ['lint'] }) }),
    input: { settings: settings({ runGates: false }), ...withKinds(['gates-pass', 'pr-merged']) },
    alarms: ['criterion-unverifiable']
  },
  'unverifiable, gate broken': { facts: facts({ gates: gates({ failing: [broken] }) }), alarms: ['gate-broken'] },
  'unverifiable, other remote': { facts: facts({ git: git({ upstream: null, ahead: null, otherRemote: 'fork' }) }), alarms: ['criterion-unverifiable'], onceForAllTips: true },
  'unverifiable, push remote': { facts: facts({ git: git({ upstream: null, ahead: null, pushRemote: { name: 'fork', from: 'branch' } }) }), alarms: ['criterion-unverifiable'], onceForAllTips: true },
  'unverifiable, base not compared': {
    facts: facts({ git: git({ baseRef: null, mergedIntoBase: null }) }),
    input: withKinds(['merged-to-base']),
    alarms: ['criterion-unverifiable']
  },
  'unverifiable, no CI': { facts: facts({ pr: pr({ ci: 'none' }) }), alarms: ['criterion-unverifiable'] },
  'unverifiable, no review tool': { facts: facts({ review: null, reviewSource: 'unconfigured' }), input: withKinds(REVIEWED), alarms: ['criterion-unverifiable'] },
  'pr-closed': { facts: facts({ pr: pr({ closed: true }) }) },
  'pr-base-mismatch': { facts: facts({ pr: pr({ base: 'parent' }) }), alarms: ['pr-base-mismatch'] },
  'round-cap': {
    facts: facts({ gates: gates({ failing: [failure] }) }),
    before: (r) => ({ ...r, failedGateTips: ['1', '2', '3'].map(sha) }),
    alarms: ['round-cap']
  },
  stuck: { facts: facts({ session: session({ status: 'working', statusSince: NOW }) }), gap: 100, escalates: false, alarms: ['stuck'] },
  'tree-unknown, once it lasts': { facts: facts({ git: git({ dirty: 1, treeUnknown: '"big.bin" may have changed' }) }), gap: 130 }
}

/** Passes one after the other, on one record. */
function player({ input, before, gap = 2 }: Row, first: SessionFacts) {
  let record: DriverRecord | null = before ? before(decide({ ...input, facts: facts() }).record) : null
  let now = NOW
  return (f: SessionFacts = first) => {
    const result = decide({ ...input, record, facts: f, now })
    record = result.record
    now += gap * MIN
    const { alarms, actions } = result.decision
    return { record, alarms: alarms.map((a) => a.kind), escalations: actions.filter((a) => a.kind === 'escalate').length }
  }
}

const raisedIn = (passes: ReadonlyArray<{ alarms: string[]; escalations: number }>) => ({
  alarms: passes.flatMap((p) => p.alarms),
  escalations: passes.reduce((sum, p) => sum + p.escalations, 0)
})

describe('one forge outage', () => {
  for (const [how, outage] of OUTAGES) {
    for (const [name, row] of Object.entries(ROWS)) {
      it(`raises nothing again when the forge ${how}: ${name}`, () => {
        const pass = player(row, row.facts)
        const expected = { alarms: row.alarms ?? [], escalations: row.escalates === false ? 0 : 1 }
        assert.deepEqual(raisedIn([pass(), pass()]), expected, 'raised once at first')
        const told = pass().record
        for (const f of [outage(row.facts), outage(row.facts), row.facts, row.facts]) {
          const { record, ...raised } = pass(f)
          assert.deepEqual(raised, { alarms: [], escalations: 0 }, `${record.state}: ${record.reason}`)
          assert.deepEqual([record.escalated, record.alarmsRaised], [told.escalated, told.alarmsRaised])
        }
        const moved = atNewTip(row.facts)
        assert.deepEqual(raisedIn([pass(moved), pass(moved), pass(moved)]), row.onceForAllTips ? { alarms: [], escalations: 0 } : expected, 'a new tip is news once')
      })
    }
  }

  it('tells of other work at the same tip, and not of other words about a blocker', () => {
    const row = ROWS['agent-blocked, by message']
    const pass = player(row, row.facts)
    pass()
    assert.equal(pass({ ...row.facts, session: session({ lastMessage: 'BLOCKED: the disk is full' }) }).escalations, 0)
    const lost = player({ facts: row.facts }, facts({ git: ahead }))
    lost()
    assert.equal(lost(ROWS['session-lost, commits not pushed'].facts).escalations, 1)
    const { git: g } = ROWS['session-lost, commits not pushed'].facts
    const back = facts({ git: { ...g!, branch: 'fix-y' } })
    lost(back)
    assert.equal(lost({ ...back, session: gone }).escalations, 1, 'the work changed')
  })
})

describe('a session that is gone, with a forge that does not answer', () => {
  const silent = (f: SessionFacts): SessionFacts => ({ ...f, ...NOTHING_READ })
  const merged = facts({ pr: pr({ merged: true, closed: true }) })
  const unreachable = session({ reachable: false })

  it('is not called lost when its work was merged', () => {
    for (const session of [unreachable, gone]) {
      const seen = { ...merged, session }
      const pass = player({ facts: seen }, seen)
      const first = pass()
      const state = session.present ? 'merged' : 'done'
      assert.equal(first.record.state, state)
      const { record, ...raised } = pass(silent(seen))
      assert.deepEqual([record.state, raised], [state, { alarms: [], escalations: 0 }], record.reason)
      const back = pass()
      assert.deepEqual([back.record.state, back.alarms, back.escalations], [state, [], 0])
      assert.deepEqual([back.record.escalated, back.record.alarmsRaised], [first.record.escalated, first.record.alarmsRaised])
    }
  })

  const noForge = { pr: null, prSource: 'unconfigured', review: null, reviewSource: 'unconfigured' } as const
  const unsure = git({ dirty: 1, treeUnknown: '"big.bin" may have changed' })
  const cases: Array<[string, SessionFacts, Partial<DecideInput>, string, RegExp]> = [
    ['commits not pushed, no forge set up', facts({ session: gone, git: ahead, ...noForge }), {}, 'session_lost', /its work is unfinished/],
    ['commits not pushed, no answer', silent(facts({ session: gone, git: ahead })), {}, 'session_lost', /its work is unfinished/],
    ['a dirty tree, no answer', silent(facts({ session: gone, git: git({ dirty: 1 }) })), {}, 'session_lost', /its work is unfinished/],
    ['a gate that failed, no answer', silent(facts({ session: gone, gates: gates({ failing: [failure] }) })), {}, 'session_lost', /its work is unfinished/],
    ['the pull request is open', facts({ session: gone }), {}, 'session_lost', /its work is unfinished/],
    ['nothing missing locally, no answer', silent(facts({ session: gone })), {}, 'unknown', /the forge did not answer/],
    ['a remote branch that is gone, no answer', silent(facts({ session: gone, git: git({ ahead: null }) })), {}, 'unknown', /remote branch is gone/],
    ['a tree that may have changed', facts({ session: gone, git: unsure }), withKinds(['committed', 'pushed']), 'unknown', /whether the worktree is clean/],
    ['no gates and no answer', silent(facts({ session: gone, gates: gates({ configured: false }) })), {}, 'unknown', /the forge did not answer/],
    // Nobody will ever read these, so the session is not left as unknown.
    ['nothing missing locally, no forge set up', facts({ session: gone, ...noForge }), {}, 'session_lost', /not known whether its work is finished/],
    ['the pull request has no CI', facts({ session: gone, pr: pr({ ci: 'none' }) }), withKinds(['ci-green']), 'session_lost', /not known whether its work is finished/]
  ]
  for (const [name, f, input, state, reason] of cases) {
    it(`${state}: ${name}`, () => {
      const { decision } = decide({ ...input, facts: f })
      assert.equal(decision.state, state, decision.reason)
      assert.match(decision.reason, reason)
      assert.deepEqual(decision.actions.map((a) => a.kind), state === 'unknown' ? [] : ['escalate'])
    })
  }
})

describe('work the driver has read as merged', () => {
  const mergedPr = pr({ merged: true, closed: true })
  const idle = settings({ mode: 'act' })
  const silent: Outage = (f) => ({ ...f, ...NOTHING_READ })
  const withoutPull = (over: Partial<SessionFacts>): Outage => (f) => ({ ...f, pr: null, ...over })
  const FORGES: Array<[string, Outage, RegExp]> = [
    ['gives no answer', silent, /PR #7 was merged when the forge last answered, 1971-/],
    ['does not answer for the list of pull requests', withoutPull({ prSource: 'error', prFailure: 'refused' }), /PR #7 was merged when the forge last answered, 1971-/],
    ['gives an answer that settles nothing', withoutPull({ prSource: 'error' }), /PR #7 was merged when the forge last answered, 1971-/],
    ['is not set up any more', withoutPull({ prSource: 'unconfigured' }), /PR #7 was merged when the forge last answered, 1971-/],
    ['is not asked, because the origin is another one', withoutPull({ prSource: 'not-asked' }), /PR #7 was merged when the forge last answered, 1971-/],
    ['does not answer for CI', (f) => ({ ...f, pr: { ...mergedPr, ci: 'unknown', ciSource: 'error' } }), /when it was last read, 1971-/]
  ]
  const CASES: Record<string, [SessionFacts, Partial<DecideInput>?]> = {
    'gates due': [facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) })],
    'a failed gate': [facts({ pr: mergedPr, gates: gates({ failing: [failure] }) })],
    'no gates set up': [facts({ pr: mergedPr, gates: gates({ configured: false }) })],
    'every check met': [facts({ pr: mergedPr })],
    'every check met, session gone': [facts({ pr: mergedPr, session: gone })],
    'gates due and a session that works': [facts({ pr: mergedPr, gates: gates({ due: ['lint'] }), session: session({ status: 'working' }) })],
    'gates due and a turn that was cut off': [facts({ pr: mergedPr, gates: gates({ due: ['lint'] }), session: session({ lastTurnOutcome: 'failure' }) })],
    'a squash merge into the base, no pull-request criterion but CI': [
      facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) }),
      withKinds(['committed', 'gates-pass', 'ci-green', 'merged-to-base'])
    ],
    'the acceptance by the owner open, gates due': [
      facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) }),
      withKinds(['gates-pass', 'pr-merged', 'ci-green', 'owner-accepted'])
    ]
  }
  for (const [how, outage, words] of FORGES) {
    for (const [name, [f, input = {}]] of Object.entries(CASES)) {
      it(`stays as it was when the forge ${how}: ${name}`, () => {
        const settled = decide({ ...input, facts: f })
        // The exit routine, when it is due, was asked for before the outage.
        const [nudge] = settled.decision.actions
        const before = nudge?.kind === 'nudge' ? recordNudge(settled.record, { at: NOW, rule: nudge.rule, factsKey: settled.decision.factsKey, result: 'sent' }) : settled.record
        const at = (record: DriverRecord, minutes: number, now: SessionFacts) => decide({ ...input, record, facts: now, now: NOW + minutes * MIN })
        const lists = (r: DriverRecord) => [r.escalated, r.alarmsRaised, r.work, r.nudges, r.stateSince]
        let { record } = at(before, 2, f)
        const told = lists(record)
        for (const minutes of [4, 6]) {
          const { decision, record: next } = at(record, minutes, outage(f))
          record = next
          assert.deepEqual([decision.state, decision.rule, decision.actions, decision.alarms], [settled.decision.state, settled.decision.rule, [], []], decision.reason)
          assert.match(decision.criteria.map((c) => c.evidence).join('; '), words)
          assert.deepEqual(lists(record), told)
        }
        const back = at(record, 8, f)
        assert.deepEqual([back.decision.state, back.decision.rule], [settled.decision.state, settled.decision.rule])
        assert.deepEqual([back.decision.actions, back.decision.alarms, lists(back.record)], [[], [], told])
      })
    }
  }

  it('is asked for the exit routine during the outage when it was due and not sent before, once', () => {
    const f = facts({ pr: mergedPr })
    for (const [, outage] of FORGES) {
      const busy = decide({ facts: { ...f, session: session({ statusSince: NOW }) } })
      assert.deepEqual([busy.decision.rule, busy.decision.actions], ['exit-routine', []])
      const out = decide({ record: busy.record, facts: outage(f), now: NOW + 20 * MIN })
      assert.deepEqual(out.decision.actions.map((a) => [a.kind, a.rule]), [['nudge', 'exit-routine']])
      const sent = recordNudge(out.record, { at: NOW + 20 * MIN, rule: 'exit-routine', factsKey: out.decision.factsKey, result: 'sent' })
      for (const now of [outage(f), f]) assert.deepEqual(decide({ record: sent, facts: now, now: NOW + 60 * MIN }).decision.actions, [])
    }
  })

  it('is asked about new changes in its tree as with the forge answering', () => {
    const { record } = decide({ facts: facts({ pr: mergedPr }) })
    const dirty = facts({ pr: mergedPr, git: git({ dirty: 1 }) })
    const told = [silent(dirty), dirty].map((f) => decide({ record, facts: f, now: NOW + 2 * MIN }).decision).map((d) => [d.rule, d.actions[0]?.kind, d.alarms])
    assert.equal(told[0][0], 'commit')
    assert.deepEqual(told[0], told[1])
  })

  it('is judged from the facts of the pass at a new tip, and nothing comes back with the old one', () => {
    const due = { gates: gates({ due: ['lint'] }) }
    const { record } = decide({ facts: facts({ pr: mergedPr, ...due }) })
    const late = silent(facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER, due: ['lint'] }) }))
    const moved = decide({ record, facts: late, now: NOW + 2 * MIN })
    assert.deepEqual(moved.decision.actions, [{ kind: 'run-gates', rule: 'run-gates', gates: ['lint'], tip: OTHER }])
    const old = decide({ record: moved.record, facts: silent(facts(due)), now: NOW + 4 * MIN })
    assert.deepEqual(old.decision.actions, [{ kind: 'run-gates', rule: 'run-gates', gates: ['lint'], tip: TIP }])
  })

  it('is judged from the facts of the pass on another branch and with another base', () => {
    const f = facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) })
    const { record } = decide({ facts: f })
    for (const over of [{ branch: 'fix-y', upstream: 'origin/fix-y' }, { base: 'release', baseRef: 'origin/release' }]) {
      const { decision } = decide({ record, facts: silent({ ...f, git: git(over) }), now: NOW + 2 * MIN })
      assert.deepEqual([decision.state, decision.actions[0]?.kind], ['gates_due', 'run-gates'], JSON.stringify(over))
    }
  })

  it('is no longer trusted once the forge said otherwise', () => {
    const f = facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) })
    const open = decide({ record: decide({ facts: f }).record, facts: { ...f, pr: pr() }, now: NOW + 2 * MIN })
    assert.equal(decide({ record: open.record, facts: silent(f), now: NOW + 4 * MIN }).decision.state, 'gates_due')
  })

  it('still trusts the merge when the owner changes the criteria', () => {
    const f = facts({ pr: mergedPr, gates: gates({ due: ['lint'] }) })
    const record = withOwnerCriteria(decide({ facts: f }).record, buildCriteria(['gates-pass', 'pr-merged']), NOW)
    assert.equal(decide({ record, facts: silent(f), now: NOW + 2 * MIN }).decision.state, 'merged')
  })

  it('shows a prompt that waits, also during the outage', () => {
    const f = facts({ pr: mergedPr, holds: holds({ ownerQuestionOpen: true }) })
    const first = decide({ facts: f })
    assert.equal(first.decision.rule, 'owner-question')
    assert.equal(decide({ record: first.record, facts: silent(f), now: NOW + 2 * MIN }).decision.rule, 'owner-question')
  })

  it('is not marked as merged without a review when the verdict cannot be read', () => {
    const own = withKinds(REVIEWED)
    const f = facts({ pr: mergedPr, review: review() })
    const { record } = decide({ ...own, facts: f, settings: settings({ mode: 'observe' }) })
    const out = decide({ ...own, record, facts: { ...f, review: null, reviewSource: 'error' }, settings: idle, now: NOW + 2 * MIN })
    assert.deepEqual([out.decision.state, out.decision.alarms, out.record.work], ['unknown', [], record.work])
    assert.match(out.decision.reason, /review verdict could not be read/)
  })

  it('that was first seen with a CI state the forge does not know is listed until it does', () => {
    const half = facts({ pr: { ...mergedPr, ci: 'unknown' } })
    const first = decide({ facts: half })
    const again = decide({ record: first.record, facts: half, now: NOW + 2 * MIN })
    assert.deepEqual([first.decision.rule, again.decision.rule, again.decision.alarms], ['merged-unverified', 'merged-unverified', []])
    assert.equal(decide({ record: again.record, facts: facts({ pr: mergedPr }), now: NOW + 4 * MIN }).decision.rule, 'exit-routine')
  })
})

describe('a remembered merge read without the list of required checks', () => {
  it('still says so while its CI state cannot be read', () => {
    const merged = pr({ merged: true, closed: true, requiredUnread: 403 })
    const first = decide({ facts: facts({ pr: merged }) })
    const { requiredUnread: _read, ...bare } = merged
    const again = decide({ record: first.record, facts: facts({ pr: { ...bare, ci: 'unknown', ciSource: 'error' } }), now: NOW + 2 * MIN })
    for (const { decision } of [first, again]) assert.match(decision.criteria.find((c) => c.kind === 'ci-green')?.evidence ?? '', /CI succeeded .*could not be read with this token/)
  })
})

describe('work that is finished in git, with no pull-request criterion', () => {
  it('is not touched by an outage', () => {
    const own = withKinds(['committed', 'merged-to-base'])
    const landed = git({ mergedIntoBase: true })
    for (const [name, f] of Object.entries({
      merged: facts({ pr: 'none', git: landed }),
      'merged, with a pull request': facts({ git: landed, pr: pr({ merged: true, closed: true }) }),
      'not merged': facts({ pr: 'none' }),
      'dirty, with a merged pull request': facts({ git: { ...landed, dirty: 1 }, pr: pr({ merged: true, closed: true }) })
    })) {
      const observe = { ...own, settings: settings({ mode: 'observe' }) }
      const first = decide({ ...observe, facts: f })
      const out = decide({ ...observe, record: first.record, facts: { ...f, ...NOTHING_READ }, now: NOW + 2 * MIN })
      assert.deepEqual([out.decision.state, out.decision.rule, out.decision.alarms], [first.decision.state, first.decision.rule, []], name)
      assert.deepEqual([out.record.escalated, out.record.stateSince], [first.record.escalated, NOW], name)
    }
  })
})

/**
 * What counts as a lost part of the forge's facts, what a lost part may hide, and the clocks it leaves
 * alone (docs/session-driver.md section 4, rule 38).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CriterionKind, DriverRecord, PrFact, SessionFacts, UncheckedMerge } from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, driverNote, needsDecision, sessionView, transferWork, type DecideInput } from './session-driver'
import { MIN, NOW, OTHER, POLICY, REVIEWED, TIP, decide, facts, failure, gates, git, holds, pr, review, session, settings, withKinds } from './session-driver-fixtures'

const NO_ANSWER = { pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as const
const NOT_SET_UP = { pr: null, prSource: 'unconfigured', review: null, reviewSource: 'error' } as const
const OTHER_REPOSITORY = { pr: null, prSource: 'not-asked', review: null, reviewSource: 'error' } as const
const silent = (f: SessionFacts): SessionFacts => ({ ...f, ...NO_ANSWER })
const noCi = (over: Partial<PrFact> = {}): PrFact => pr({ ...over, ci: 'unknown', ciSource: 'error' })
const merged = { merged: true, closed: true }
const gone = session({ present: false, reachable: false })

/** Passes at given minutes, one after the other on one record. */
function player(input: Partial<DecideInput> = {}, first: DriverRecord | null = null) {
  let record = first
  return (minutes: number, f: SessionFacts, over: Partial<DecideInput> = {}) => {
    const out = decide({ ...input, ...over, record, facts: f, now: NOW + minutes * MIN })
    record = out.record
    const { state, rule, reason, actions, alarms } = out.decision
    return { record, state, rule, reason, actions, act: actions.map((a) => `${a.kind} ${a.rule}`), alarms: alarms.map((a) => a.kind), decision: out.decision }
  }
}

describe('an answered "not known" is no loss', () => {
  const cases: Array<[string, Partial<PrFact>, string]> = [
    ['CI failed, so the pull request is blocked', { ci: 'failure', ciFailing: ['build'], mergeable: 'unknown' }, 'nudge fix-ci'],
    ['turned into a draft', { draft: true, mergeable: 'unknown' }, 'nudge undraft'],
    ['a draft that was retargeted', { draft: true, base: 'parent', mergeable: 'unknown' }, 'escalate pr-base-mismatch']
  ]
  for (const [name, over, act] of cases) {
    it(name, () => {
      const pass = player()
      assert.equal(pass(0, facts()).rule, 'merge')
      assert.deepEqual(pass(2, facts({ pr: pr(over) })).act, [act])
    })
  }

  it('findings of a review, on a branch that fell behind its base', () => {
    const pass = player(withKinds(REVIEWED))
    pass(0, facts())
    assert.deepEqual(pass(2, facts({ pr: pr({ mergeable: 'unknown' }), review: review({ verdict: 'findings' }) })).act, ['nudge fix-review'])
  })

  it('counts the CI round, and keeps the merge message back until the forge has said it can be merged', () => {
    const pass = player()
    pass(0, facts())
    assert.deepEqual(pass(2, facts({ pr: pr({ ci: 'failure', mergeable: 'unknown' }) })).record.failedCiHeads, [TIP])
    const waits = player()
    waits(0, facts())
    const held = waits(2, facts({ pr: pr({ mergeable: 'unknown' }) }))
    assert.deepEqual([held.state, held.rule, held.act], ['ci_pending', 'wait-ci', []])
  })

  it('a CI state the forge gave and the driver does not count as passed', () => {
    const pass = player()
    pass(0, facts())
    assert.match(pass(2, facts({ pr: pr({ ci: 'unknown' }) })).reason, /could not be read/)
  })
})

describe('a clock through an outage', () => {
  const ready: Partial<DecideInput> = { settings: settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules }) }

  it('raises a stall that was raised before the outage never again', () => {
    const pass = player(ready)
    pass(0, facts())
    const told = pass(24 * 60, facts())
    assert.deepEqual([told.act, told.alarms], [['escalate merge'], ['stall']])
    const out = pass(24 * 60 + 2, silent(facts()))
    assert.deepEqual([out.state, out.act, out.alarms], ['unknown', [], []])
    for (const minutes of [24 * 60 + 4, 48 * 60, 48 * 60 + 10, 72 * 60 + 10]) {
      const later = pass(minutes, facts())
      assert.deepEqual([later.state, later.act, later.alarms], ['merge_ready', [], []])
      assert.deepEqual([later.record.stateSince, later.record.lastProgressAt], [NOW, NOW])
    }
  })

  it('runs on, so a forge that drops out often does not put a stall off', () => {
    const pass = player()
    const pending = facts({ pr: pr({ ci: 'pending' }) })
    const raised: string[] = []
    for (let minutes = 0; minutes <= 240; minutes += 10) raised.push(...pass(minutes, minutes % 60 === 50 ? silent(pending) : pending).alarms.map((a) => `${minutes} ${a}`))
    assert.deepEqual(raised, ['120 stall'])
  })

  it('lists work held by a lost part once, whatever the number of outages', () => {
    const pass = player(ready)
    pass(0, facts())
    const escalated: number[] = []
    for (const [from, to] of [[2, 182], [400, 700]]) {
      for (let minutes = from; minutes <= to; minutes += 20) {
        const held = pass(minutes, silent(facts()))
        assert.deepEqual([held.state, held.alarms], ['unknown', []])
        if (held.act.length > 0) escalated.push(minutes)
        const listed = needsDecision(sessionView(held.record), { now: NOW + minutes * MIN, stallMinutes: 120 })
        assert.equal(listed, minutes - from >= 120, `${minutes}`)
      }
      assert.deepEqual(pass(to + 10, facts()).act, [])
    }
    assert.deepEqual(escalated, [122])
  })

  it('counts from the first pass that lost the part, through turns and passes that could not read git', () => {
    const pass = player()
    pass(0, facts())
    pass(2, silent(facts()))
    pass(60, silent(facts({ session: session({ status: 'working' }) })))
    pass(90, { ...silent(facts()), git: null, gates: null })
    assert.deepEqual(pass(100, silent(facts())).act, [])
    assert.deepEqual(pass(122, silent(facts())).act, ['escalate facts-unknown'])
  })

  it('starts the count again for the same part once it was read', () => {
    const pass = player()
    pass(0, facts())
    pass(2, silent(facts()))
    pass(100, facts())
    assert.deepEqual(pass(130, silent(facts())).act, [])
    assert.deepEqual(pass(250, silent(facts())).act, ['escalate facts-unknown'])
  })

  it('does not count a wait for the gate slot that lasted through the outage', () => {
    const waits = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
    const pass = player()
    for (const minutes of [0, 10]) pass(minutes, waits)
    for (const minutes of [20, 80, 100]) pass(minutes, silent({ ...waits, gates: gates({ slotHeldBy: 'another' }) }))
    assert.deepEqual(pass(130, facts({ gates: gates({ due: ['lint'] }) })).alarms, [])
  })

  it('tells of finished work that has a step again also across an outage', () => {
    const pass = player()
    pass(0, facts({ pr: pr(merged) }))
    pass(2, silent(facts()))
    assert.deepEqual(pass(4, facts({ pr: pr(merged), git: git({ dirty: 1 }) })).alarms, ['reopened'])
  })

  it('stays behind when another session takes the work over', () => {
    const pass = player()
    pass(0, facts())
    const { record } = pass(2, silent(facts()))
    assert.ok(record.lost)
    const moved = transferWork(record, record, record.work!.key, NOW)
    assert.deepEqual([moved?.from.lost, moved?.to.lost], [undefined, undefined])
  })
})

describe('a forge that is not set up, and another origin', () => {
  it('not set up any more: the owner is told', () => {
    const pass = player()
    pass(0, facts())
    const out = pass(2, { ...facts(), ...NOT_SET_UP })
    assert.deepEqual([out.state, out.act, out.alarms], ['blocked', ['escalate unverifiable'], ['criterion-unverifiable']])
  })

  it('no review tool any more: the owner is told', () => {
    const pass = player(withKinds(REVIEWED))
    pass(0, facts())
    const out = pass(2, facts({ review: null, reviewSource: 'unconfigured' }))
    assert.deepEqual([out.state, out.act], ['blocked', ['escalate unverifiable']])
  })

  it('changes no verdict that needs nothing from the forge', () => {
    const f = facts({ gates: gates({ approved: false }) })
    for (const nothing of [NOT_SET_UP, OTHER_REPOSITORY]) {
      const pass = player()
      pass(0, facts())
      assert.deepEqual(pass(2, { ...f, ...nothing }).act, ['escalate unverifiable'])
    }
  })

  it('an origin that does not match the pinned address gives what the facts of the pass give', () => {
    const pass = player()
    pass(0, facts({ pr: pr({ closed: true }) }))
    const out = pass(2, { ...facts(), ...OTHER_REPOSITORY })
    assert.deepEqual([out.state, out.reason], ['unknown', 'The pull request could not be read from the forge.'])
    assert.equal(out.record.lost, undefined)
    const lost = decide({ ...withKinds(['committed', 'merged-to-base']), facts: { ...facts({ session: gone }), ...OTHER_REPOSITORY } })
    assert.deepEqual([lost.decision.state, lost.decision.actions[0]?.kind], ['session_lost', 'escalate'])
  })
})

describe('work that needs nothing from the forge', () => {
  const landed = pr(merged)
  const kinds: CriterionKind[][] = [['committed', 'gates-pass'], ['committed', 'pushed', 'gates-pass'], ['gates-pass', 'merged-to-base']]
  for (const list of kinds) {
    it(`is never held: ${list.join(', ')}`, () => {
      for (const pull of ['none' as const, pr(), pr({ closed: true })]) {
        const pass = player(withKinds(list))
        pass(0, facts({ pr: pull }))
        assert.deepEqual(pass(2, silent(facts({ gates: gates({ due: ['lint'] }) }))).act, ['run-gates run-gates'])
        assert.deepEqual(pass(4, silent(facts({ gates: gates({ failing: [failure] }) }))).act, ['nudge fix-gates'])
      }
    })
  }

  it('is held when a pull request had merged it: nothing is due then, whatever its gates say', () => {
    for (const mergedIntoBase of [false, true]) {
      const pass = player(withKinds(['gates-pass', 'merged-to-base']))
      const f = facts({ pr: landed, git: git({ mergedIntoBase }), gates: gates({ due: ['lint'] }) })
      assert.equal(pass(0, f).rule, 'merged-unverified')
      assert.deepEqual([pass(2, silent(f)).state, pass(4, silent(f)).act], ['unknown', []])
    }
  })
})

describe('a step that comes before anything the forge says', () => {
  const steps: Array<[string, Partial<SessionFacts>, string]> = [
    ['commit', { git: git({ dirty: 1 }) }, 'nudge commit'],
    ['run the gates', { gates: gates({ due: ['lint'] }) }, 'run-gates run-gates'],
    ['fix the gates', { gates: gates({ failing: [failure] }) }, 'nudge fix-gates'],
    ['approve the rules', { gates: gates({ approved: false }) }, 'escalate unverifiable']
  ]
  const onlyCi = (f: SessionFacts): SessionFacts => ({ ...f, pr: noCi() })
  for (const [name, over, act] of steps) {
    it(`stands whichever request failed: ${name}`, () => {
      for (const lose of [silent, onlyCi]) {
        const pass = player()
        pass(0, facts())
        const out = pass(2, lose(facts(over)))
        assert.deepEqual(out.act, [act])
        assert.deepEqual(out.record.failedGateTips, name === 'fix the gates' ? [TIP] : [])
        const mergedFirst = player()
        mergedFirst(0, facts({ pr: pr(merged) }))
        assert.deepEqual(mergedFirst(2, silent(facts(over))).act, [], 'nothing is due for merged work')
      }
    })
  }

  it('a cap on the fix rounds of the gates stands too', () => {
    const f = { gates: gates({ failing: [failure] }) }
    const pass = player({}, { ...decide().record, failedGateTips: ['1', '2', '3', '4', '5', '6'].map((d) => d.repeat(40)) })
    assert.equal(pass(2, facts({ ...f, session: session({ status: 'working' }) })).rule, 'working')
    assert.deepEqual(pass(4, silent(facts({ ...f, git: git({ dirty: 1 }) }))).act, ['escalate round-cap'])
  })

  it('a step that rests on the pull request alone stands without its CI state', () => {
    const pass = player()
    pass(0, facts())
    assert.deepEqual(pass(2, facts({ pr: noCi({ mergeable: 'no' }) })).act, ['nudge resolve-conflict'])
    assert.deepEqual(pass(4, facts({ pr: noCi({ closed: true }) })).act, ['escalate pr-closed'])
  })
})

describe('a session rule during an outage', () => {
  const own = withKinds(['committed', 'pushed', 'merged-to-base'])
  const f = facts({ pr: pr(merged) })

  it('calls no merged work lost', () => {
    const before: Array<[string, SessionFacts]> = [
      ['permission-wait', { ...f, session: session({ permissionWait: true }) }],
      ['owner-question', { ...f, holds: holds({ ownerQuestionOpen: true }) }],
      ['agent-blocked', { ...f, session: session({ status: 'blocked' }) }],
      ['paused', { ...f, holds: holds({ projectPaused: true }) }],
      ['exit-routine', f]
    ]
    for (const input of [own, {}]) {
      for (const [rule, first] of before) {
        const pass = player(input)
        assert.equal(pass(0, first).rule, rule)
        const out = pass(2, silent({ ...f, session: gone }))
        assert.deepEqual([out.state, out.act], ['unknown', []], `${rule}: ${out.reason}`)
        assert.match(out.reason, /PR #7 was merged when it was last read/)
      }
    }
  })

  it('says that it does not know, also without a remembered merge', () => {
    const out = decide({ ...own, facts: silent({ ...f, session: gone }) }).decision
    assert.deepEqual([out.state, out.actions, out.criteria[2].status], ['unknown', [], 'unknown'])
    assert.match(out.reason, /not known whether its work is finished.*did not answer/)
  })

  it('shows no finished work as working', () => {
    const pass = player()
    pass(0, { ...f, session: session({ permissionWait: true }) })
    assert.equal(pass(2, silent({ ...f, session: session({ status: 'working' }) })).state, 'unknown')
  })

  it('shows a prompt of a session that came back to merged work', () => {
    const pass = player()
    assert.equal(pass(0, { ...f, session: gone }).state, 'done')
    assert.equal(pass(2, silent({ ...f, session: session({ permissionWait: true }) })).rule, 'permission-wait')
  })
})

describe('a session and a worktree that go away during an outage', () => {
  const f = facts({ pr: pr(merged) })
  const left = { ...silent(f), git: null, gates: null, worktreeGone: true, session: gone }
  const seen: Array<[string, SessionFacts, RegExp]> = [
    ['changes that were not committed', facts({ git: git({ dirty: 1 }) }), /changes that were not committed/],
    ['new files', facts({ git: git({ untracked: 2 }) }), /changes that were not committed/],
    ['a tree nobody knows', facts({ git: git({ dirty: 1, treeUnknown: '"big.bin" may have changed' }) }), /may have had changes/]
  ]
  for (const [name, last, reason] of seen) {
    it(`is not done, and told of once: ${name}`, () => {
      const pass = player()
      pass(0, f)
      assert.equal(pass(2, silent(last)).state, 'unknown')
      const out = pass(4, left)
      assert.deepEqual([out.state, out.act], ['session_lost', ['escalate session-lost']])
      assert.match(out.reason, reason)
      for (const minutes of [6, 200]) assert.deepEqual([pass(minutes, left).state, pass(minutes, left).act], ['session_lost', []])
    })
  }

  it('is not done either when the last look saw a later commit', () => {
    const pass = player()
    pass(0, f)
    pass(2, silent(facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER }) })))
    assert.equal(pass(4, left).state, 'unknown')
    assert.equal(pass(6, left).state, 'unknown')
    assert.deepEqual(pass(130, left).act, ['escalate facts-unknown'])
  })

  it('is done when nothing was left', () => {
    const pass = player()
    pass(0, f)
    pass(2, silent(facts()))
    assert.deepEqual([pass(4, left).state, pass(6, left).state], ['done', 'done'])
  })
})

describe('how a remembered state is told', () => {
  it('in words that fit a sentence', () => {
    const cases: Array<[SessionFacts, RegExp]> = [
      [facts({ session: gone, pr: pr({ ci: 'pending' }) }), /At a+, the session was lost when it was last read\.$/],
      [facts({ session: session({ status: 'waiting' }) }), /the session was waiting for the owner when it was last read\.$/],
      [facts(), /the work was ready to merge when it was last read\.$/]
    ]
    for (const [f, words] of cases) {
      const pass = player()
      pass(0, f)
      assert.match(pass(2, silent(facts())).reason, words)
    }
  })
})

describe('what is shown of held work', () => {
  it('is the state before, beside the unknown', () => {
    const pass = player()
    pass(0, facts({ pr: pr({ closed: true }) }))
    const row = sessionView(pass(2, silent(facts())).record)
    assert.deepEqual([row.state, row.unconfirmed], ['unknown', { state: 'blocked', rule: 'pr-closed', since: NOW, part: 'pr' }])
    assert.equal(sessionView(pass(4, facts()).record).unconfirmed, undefined)
    assert.equal(driverNote([row], { now: NOW + 2 * MIN, stallMinutes: 120 }), '', 'the check says nothing of it')
  })
})

describe('a blocked session', () => {
  it('is escalated once for a tip, whatever words it uses, and shows the last ones', () => {
    const pass = player()
    const says = (words: string) => facts({ session: session({ lastMessage: `BLOCKED: ${words}` }) })
    assert.deepEqual(pass(0, says('no access')).act, ['escalate agent-blocked'])
    for (let i = 1; i <= 25; i++) {
      const out = pass(2 * i, says(`reason number ${i}`))
      assert.deepEqual([out.act, out.reason.includes(`reason number ${i}`)], [[], true])
    }
    const { record } = pass(60, facts({ session: session({ status: 'blocked' }) }))
    assert.equal(record.escalated.length, 1)
    assert.deepEqual(pass(62, facts({ git: git({ tip: OTHER }), session: session({ lastMessage: 'BLOCKED: no access' }) })).act, ['escalate agent-blocked'])
  })
})

describe('what a pass that lost a part does not tell', () => {
  it('a wait for the gate slot of two hours', () => {
    const waits = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
    const pass = player()
    pass(0, waits)
    pass(110, waits)
    const nothingDue = { ...waits, gates: gates({ slotHeldBy: 'another' }) }
    assert.deepEqual(pass(130, silent(nothingDue)).alarms, [])
    assert.deepEqual(pass(132, waits).alarms, ['gate-slot'])
  })

  const list = Array.from({ length: 10 }, (_, i): UncheckedMerge => ({ pr: 100 + i, tip: OTHER, kinds: ['review-clean'], at: NOW }))
  const base = decide({ facts: facts({ pr: pr(merged) }) }).record
  const own: Partial<DecideInput> = { policy: { ...POLICY, criteria: REVIEWED } }

  it('a merge without its checks, when the list of them is full', () => {
    const pass = player(own, { ...base, work: { ...base.work!, uncheckedMerges: list } })
    const told = pass(2, facts({ pr: pr(merged) })).record
    const out = pass(4, facts({ pr: noCi(merged) }))
    assert.deepEqual([out.state, out.alarms], ['unknown', []])
    assert.deepEqual(out.record.alarmsRaised, told.alarmsRaised)
  })

  it('a check as missing that was met when it was last read', () => {
    const pass = player(own)
    assert.deepEqual(pass(0, facts({ pr: pr(merged), review: 'none' })).decision.unverified, ['review-clean'])
    const out = pass(2, facts({ pr: noCi(merged), review: 'none' }))
    assert.deepEqual([out.state, out.decision.unverified], ['unknown', ['review-clean']])
    const clean = player(own)
    assert.equal(clean(0, facts({ pr: pr(merged) })).decision.unverified, undefined)
    assert.equal(clean(2, facts({ pr: noCi(merged) })).decision.unverified, undefined, 'nothing was missing when it was read')
  })
})

describe('a remembered decision with a state nobody knows', () => {
  it('does not break a pass that lost a part', () => {
    const { record } = decide()
    for (const state of ['exploded', 'constructor', 7]) {
      const lastRead = { ...record.work!.lastRead!, state: state as unknown as DriverRecord['state'] }
      const out = decide({ record: { ...record, work: { ...record.work!, lastRead } }, facts: silent(facts()), now: NOW + 2 * MIN })
      assert.equal(out.decision.state, 'unknown')
    }
  })
})

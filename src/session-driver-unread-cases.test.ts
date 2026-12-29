/**
 * Passes that did not read a part of the forge's facts, case by case: the merge that stays known, what is
 * said on an unknown state, and the clocks (docs/session-driver.md section 4). The claims over all
 * combinations are in `session-driver-unread.test.ts`.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CriterionKind, DriverRecord, PrFact, SessionFact, SessionFacts, UncheckedMerge } from './driver-types'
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

describe('an answered "not known" is an answer', () => {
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

  it('lists work that stays unknown once, whatever the number of outages', () => {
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

  it('counts from the first pass that did not read the part, through turns and passes that could not read git', () => {
    const pass = player()
    pass(0, facts())
    pass(2, silent(facts()))
    pass(60, silent(facts({ session: session({ status: 'working' }) })))
    pass(90, { ...silent(facts()), git: null, gates: null })
    assert.deepEqual(pass(100, silent(facts())).act, [])
    assert.deepEqual(pass(122, silent(facts())).act, ['escalate facts-unknown'])
  })

  it('starts the count again once everything was read', () => {
    const pass = player()
    pass(0, facts())
    pass(2, silent(facts()))
    pass(100, facts())
    assert.deepEqual(pass(130, silent(facts())).act, [])
    assert.deepEqual(pass(250, silent(facts())).act, ['escalate facts-unknown'])
  })

  it('does not start the count again when another part is the one that fails', () => {
    const pass = player()
    pass(0, facts())
    const raised: string[] = []
    for (let minutes = 2; minutes <= 300; minutes += 2) raised.push(...pass(minutes, minutes % 4 === 0 ? facts({ pr: noCi() }) : silent(facts())).act.map((a) => `${minutes} ${a}`))
    assert.deepEqual(raised, ['122 escalate facts-unknown'])
  })

  it('starts the count again for another tip, and tells of that one too', () => {
    const pass = player()
    pass(0, facts())
    for (const minutes of [2, 122]) pass(minutes, silent(facts()))
    const moved = silent(facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER }) }))
    assert.deepEqual([pass(124, moved).act, pass(240, moved).act, pass(244, moved).act], [[], [], ['escalate facts-unknown']])
  })

  it('does not count a wait for the gate slot that lasted through the outage', () => {
    const waits = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
    const pass = player()
    for (const minutes of [0, 10]) pass(minutes, waits)
    for (const minutes of [20, 80, 100]) pass(minutes, silent(waits))
    assert.deepEqual(pass(130, facts({ gates: gates({ due: ['lint'] }) })).alarms, [])
  })

  it('tells of finished work that has a step again also across an outage', () => {
    const pass = player()
    pass(0, facts({ pr: pr(merged) }))
    pass(2, facts({ pr: noCi(merged), review: null, reviewSource: 'error' }))
    assert.deepEqual(pass(4, facts({ pr: pr(merged), git: git({ dirty: 1 }) })).alarms, ['reopened'])
  })

  it('stays behind when another session takes the work over', () => {
    const pass = player()
    pass(0, facts())
    const { record } = pass(2, silent(facts()))
    assert.ok(record.unread)
    const moved = transferWork(record, record, record.work!.key, NOW)
    assert.deepEqual([moved?.from.unread, moved?.to.unread], [undefined, undefined])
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
    const lost = decide({ ...withKinds(['committed', 'merged-to-base']), facts: { ...facts({ session: gone }), ...OTHER_REPOSITORY } })
    assert.deepEqual([lost.decision.state, lost.decision.actions[0]?.kind], ['session_lost', 'escalate'], 'the tip is not in the base, and nothing was unread that the forge was asked for')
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

  it('has nothing due when a pull request had merged it, whatever its gates say', () => {
    for (const mergedIntoBase of [false, true]) {
      const pass = player(withKinds(['gates-pass', 'merged-to-base']))
      const f = facts({ pr: landed, git: git({ mergedIntoBase }), gates: gates({ due: ['lint'] }) })
      assert.equal(pass(0, f).rule, 'merged-unverified')
      assert.deepEqual([pass(2, silent(f)).rule, pass(4, silent(f)).act], ['merged-unverified', []])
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
        const whole = decide({ record: decide({ facts: facts({ pr: pr(merged) }) }).record, facts: facts({ ...over, pr: pr(merged) }), now: NOW + 2 * MIN }).decision
        assert.deepEqual(mergedFirst(2, silent(facts(over))).act, whole.actions.map((a) => `${a.kind} ${a.rule}`), 'merged work gets no step of its gates')
        if (name !== 'commit') assert.deepEqual(whole.actions, [])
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
        assert.deepEqual([out.state, out.act], ['done', []], `${rule}: ${out.reason}`)
        assert.match(out.decision.criteria.at(-1)?.evidence ?? '', /PR #7 was merged when the forge last answered, 1971-/)
      }
    }
  })

  it('says that it does not know, also without a remembered merge', () => {
    const out = decide({ ...own, facts: silent({ ...f, session: gone }) }).decision
    assert.deepEqual([out.state, out.actions, out.criteria[2].status], ['unknown', [], 'unknown'])
    assert.match(out.reason, /not known whether its work is finished.*did not answer/)
  })

  it('shows no merged work as working, and other finished work as it does when the forge answers', () => {
    const pass = player()
    pass(0, { ...f, session: session({ permissionWait: true }) })
    assert.equal(pass(2, silent({ ...f, session: session({ status: 'working' }) })).state, 'merged')
    const open = player(withKinds(['committed', 'pushed', 'pr-open']))
    assert.equal(open(0, facts()).state, 'done')
    assert.equal(open(2, silent(facts({ session: session({ status: 'working' }) }))).state, 'working')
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

  /** A session and its worktree that went away, after one pass more: with the forge answering, or not. */
  const leftAfter = (first: SessionFacts, last: SessionFacts, input: Partial<DecideInput> = {}) => {
    const pass = player(input)
    pass(0, first)
    pass(2, last)
    const out = pass(4, left)
    return [out.state, out.act]
  }

  const seen: Array<[string, Partial<SessionFacts>]> = [
    ['changes that were not committed', { git: git({ dirty: 1 }) }],
    ['new files', { git: git({ untracked: 2 }) }],
    ['a tree nobody knows', { git: git({ dirty: 1, treeUnknown: '"big.bin" may have changed' }) }],
    ['nothing', {}]
  ]
  for (const [name, over] of seen) {
    it(`get the same answer whether or not the forge answered in the last pass: ${name}`, () => {
      const last = { ...f, ...over }
      for (const input of [{}, withKinds(['pushed', 'pr-merged'])]) assert.deepEqual(leftAfter(f, silent(last), input), leftAfter(f, last, input))
      if (!last.git?.treeUnknown) assert.deepEqual(leftAfter(f, silent(last), withKinds(['pushed', 'pr-merged'])), ['done', []], 'nothing about the tree was asked for')
    })
  }

  it('is not done when a gate had become due in the outage', () => {
    const own = withKinds(['pushed', 'gates-pass', 'pr-open'])
    const pass = player(own)
    assert.equal(pass(0, facts()).state, 'done')
    assert.deepEqual(pass(2, silent(facts({ gates: gates({ due: ['lint'] }) }))).act, ['run-gates run-gates'])
    assert.equal(pass(4, silent(facts({ git: null, gates: null }))).state, 'unknown')
    assert.equal(pass(6, left).state, 'unknown', 'the gate never ran')
  })

  it('is not done either when the last look saw a later commit', () => {
    const pass = player()
    pass(0, f)
    pass(2, silent(facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER }) })))
    assert.deepEqual([pass(4, left).state, pass(6, left).state], ['unknown', 'unknown'])
    assert.deepEqual(pass(130, left).act, ['escalate facts-unknown'])
  })

  it('is done when nothing was left', () => {
    const pass = player()
    pass(0, f)
    pass(2, silent(facts()))
    assert.deepEqual([pass(4, left).state, pass(6, left).state], ['done', 'done'])
  })
})

describe('what is shown of work nobody could read', () => {
  it('is the part, and nothing of what was known before', () => {
    const pass = player()
    pass(0, facts({ pr: pr({ closed: true }) }))
    const row = sessionView(pass(2, silent(facts())).record)
    assert.deepEqual([row.state, row.rule, row.unread], ['unknown', 'facts-unknown', 'pr'])
    assert.doesNotMatch(JSON.stringify(row), /blocked|closed/)
    assert.equal(sessionView(pass(4, facts()).record).unread, undefined)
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

describe('what a pass that did not read a part does not tell', () => {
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
    assert.deepEqual([out.state, out.alarms], ['merged', []])
    assert.deepEqual(out.record.alarmsRaised, told.alarmsRaised)
  })

  it('a check as missing that was met when it was last read', () => {
    const pass = player(own)
    assert.deepEqual(pass(0, facts({ pr: pr(merged), review: 'none' })).decision.unverified, ['review-clean'])
    const out = pass(2, facts({ pr: noCi(merged), review: 'none' }))
    assert.deepEqual([out.state, out.decision.unverified], ['merged', ['review-clean']])
    const clean = player(own)
    assert.equal(clean(0, facts({ pr: pr(merged) })).decision.unverified, undefined)
    assert.equal(clean(2, facts({ pr: noCi(merged) })).decision.unverified, undefined, 'nothing was missing when it was read')
  })
})

describe('a merge the forge reported stays known at that tip', () => {
  const f = facts({ pr: pr(merged) })
  const deleted = git({ ahead: null })
  const inBase = withKinds(['committed', 'pushed', 'merged-to-base'])
  const nobody: Array<[string, Partial<SessionFacts>]> = [
    ['no forge is set up any more', NOT_SET_UP],
    ['the origin is another one', OTHER_REPOSITORY]
  ]
  for (const [why, nothing] of nobody) {
    it(`when its branch was deleted at the merge and ${why}`, () => {
      for (const there of [true, false]) {
        const seen = { ...f, git: deleted, ...(there ? {} : { session: gone }) }
        const pass = player()
        const first = pass(0, seen)
        const out = pass(2, { ...seen, pr: null, prSource: nothing.prSource! })
        assert.deepEqual([out.state, out.rule, out.alarms], [first.state, first.rule, []], out.reason)
        assert.equal(out.state, there ? 'merged' : 'done')
      }
    })

    it(`when it was a squash merge into the base and ${why}`, () => {
      const pass = player(inBase)
      assert.equal(pass(0, f).rule, 'exit-routine')
      const out = pass(2, { ...f, ...nothing })
      assert.deepEqual([out.state, out.rule, out.decision.criteria.at(-1)?.status], ['merged', 'exit-routine', 'met'], out.reason)
      const left = pass(4, { ...f, ...nothing, session: gone })
      assert.deepEqual([left.state, left.act], ['done', []], left.reason)
    })
  }

  it('is replaced by what a pass reads, and by nothing else', () => {
    const pass = player()
    pass(0, f)
    const kept = pass(2, silent(f)).record.work?.mergeRead
    assert.deepEqual([kept?.pr.number, kept?.tip, kept?.at], [7, TIP, NOW])
    assert.equal(pass(4, f).record.work?.mergeRead?.at, NOW, 'unchanged, so the record is not written for it in every pass')
    assert.equal(pass(20, f).record.work?.mergeRead?.at, NOW + 20 * MIN)
    assert.equal(pass(22, facts({ pr: pr({ ...merged, ci: 'failure' }) })).record.work?.mergeRead?.pr.ci, 'failure')
    assert.equal(pass(24, facts({ pr: pr({ number: 8 }) })).record.work?.mergeRead, undefined, 'another pull request is open')
    pass(26, f)
    assert.equal(pass(28, facts({ pr: 'none' })).record.work?.mergeRead, undefined)
  })

  it('is dropped with another base, another tip and other work', () => {
    const others = [git({ base: 'release', baseRef: 'origin/release' }), git({ tip: OTHER }), git({ branch: 'fix-y', upstream: 'origin/fix-y' })]
    for (const other of others) {
      const pass = player()
      pass(0, f)
      const out = pass(2, silent({ ...f, git: other, gates: gates({ tip: other.tip }) }))
      assert.deepEqual([out.state, out.record.work?.mergeRead], ['unknown', undefined], out.reason)
    }
  })

  it('does not stand in for the CI state of another pull request', () => {
    const pass = player()
    pass(0, f)
    const out = pass(2, facts({ pr: noCi({ ...merged, number: 9 }) }))
    assert.deepEqual([out.state, out.record.unread?.held?.part, out.act], ['unknown', 'ci', []])
  })

  it('does not stand in when it lacks commits of the branch, for which another one may be open by now', () => {
    const pass = player()
    const late = git({ tip: OTHER, ahead: 0 })
    const seen = facts({ pr: pr(merged), git: late, gates: gates({ tip: OTHER }) })
    assert.equal(pass(0, seen).rule, 'open-pr')
    const out = pass(2, silent(seen))
    assert.deepEqual([out.state, out.act], ['unknown', []])
  })
})

describe('marks of a merge without its checks', () => {
  const own = withKinds(REVIEWED)

  it('are not made of a check nobody could read', () => {
    for (const over of [{ pr: noCi(merged) }, { pr: pr(merged), review: null, reviewSource: 'error' as const }]) {
      const pass = player(own)
      const first = pass(0, facts(over))
      assert.deepEqual([first.state, first.alarms, first.record.work?.uncheckedMerges], ['unknown', [], undefined])
      assert.equal(pass(2, facts({ pr: pr(merged) })).rule, 'exit-routine', 'every check was met')
    }
  })

  it('are neither changed nor cleared in a pass that did not read the check', () => {
    const pass = player(own)
    const { uncheckedMerges } = pass(0, facts({ pr: pr({ ...merged, ci: 'failure' }), review: 'none' })).record.work!
    assert.deepEqual(uncheckedMerges?.map((m) => m.kinds), [['ci-green', 'review-clean']])
    const unread: Array<Partial<SessionFacts>> = [{ pr: noCi(merged), review: 'none' }, { pr: noCi(merged), review: null, reviewSource: 'error' }, NO_ANSWER, NOT_SET_UP, OTHER_REPOSITORY]
    for (const [i, over] of unread.entries()) {
      const out = pass(2 + 2 * i, facts(over))
      assert.deepEqual([out.record.work?.uncheckedMerges, out.alarms], [uncheckedMerges, []])
    }
    assert.deepEqual(pass(20, facts({ pr: pr(merged), review: 'none' })).record.work?.uncheckedMerges?.map((m) => m.kinds), [['review-clean']])
  })
})

describe('a conflict that was read, in a pass that could not read the forge', () => {
  it('sends nothing, and is asked about again without other news', () => {
    for (const verdict of ['none' as const, review({ verdict: 'findings', round: 3 })]) {
      const f = facts({ pr: pr({ mergeable: 'no' }), review: verdict })
      const pass = player(withKinds(REVIEWED))
      assert.equal(pass(0, f).rule, 'resolve-conflict')
      const out = pass(2, silent(f))
      assert.deepEqual([out.state, out.act, out.alarms], ['unknown', [], []])
      assert.deepEqual([pass(4, f).rule, pass(6, f).alarms], ['resolve-conflict', []])
    }
  })
})

describe('a turn that was cut off, while the state of the work is not known', () => {
  const cut = session({ lastTurnOutcome: 'failure' })
  const stops: Array<[string, Partial<PrFact>, string]> = [
    ['a wrong base', { base: 'parent' }, 'pr-base-mismatch'],
    ['a closed pull request', { closed: true }, 'pr-closed'],
    ['no CI', { ci: 'none' }, 'unverifiable']
  ]
  for (const [name, over, rule] of stops) {
    it(`gets no message: ${name}`, () => {
      const f = facts({ session: cut, pr: pr(over) })
      const pass = player()
      const first = pass(0, f)
      assert.equal(first.rule, rule)
      const unread = [{ ...silent(f), prFailure: undefined }, silent(f), { ...f, ...OTHER_REPOSITORY }, facts({ session: cut, pr: noCi(over) })]
      for (const [i, less] of unread.entries()) {
        const out = pass(2 + 2 * i, less)
        assert.deepEqual([out.act, out.alarms], [[], []], out.reason)
      }
      const back = pass(20, f)
      assert.deepEqual([back.rule, back.act, back.alarms, back.record.stateSince], [rule, [], [], NOW])
    })
  }

  it('gets the message when a step is due that the pass did read', () => {
    const pass = player()
    pass(0, facts({ session: cut }))
    assert.deepEqual(pass(120, silent(facts({ session: cut, git: git({ dirty: 1 }) }))).act, ['nudge interrupted'])
  })

  it('gets none on a tree nobody knows either', () => {
    assert.deepEqual(decide({ facts: facts({ session: cut, git: git({ dirty: 1, treeUnknown: '"big.bin" may have changed' }) }) }).decision.actions, [])
  })
})

describe('an offer of the next step, while nobody knows which step is due', () => {
  it('is neither answered nor made a question for the owner', () => {
    const offer = facts({ session: session({ lastMessage: 'Shall I merge it?' }) })
    const pass = player()
    assert.equal(pass(0, offer).rule, 'merge')
    const out = pass(2, silent(offer))
    assert.deepEqual([out.state, out.act], ['unknown', []])
    assert.equal(pass(4, offer).record.stateSince, NOW)
    const other = player()
    assert.equal(other(0, silent(facts({ session: session({ lastMessage: 'Which one do you prefer?' }) }))).rule, 'asked-owner')
  })
})

describe('work that is not merged, judged by the facts of the pass', () => {
  const next = (record: DriverRecord, f: SessionFacts, input: Partial<DecideInput> = {}) => decide({ ...input, record, facts: f, now: NOW + 2 * MIN })

  it('judges new commits on a closed pull request from the facts of the pass', () => {
    const { record } = decide({ facts: facts({ pr: pr({ closed: true }) }) })
    const late = facts({ git: git({ tip: OTHER, ahead: 1 }), gates: gates({ tip: OTHER }), pr: null, prSource: 'error', prFailure: 'unreachable' })
    assert.deepEqual(next(record, late).decision.actions.map((a) => [a.kind, a.rule]), [['nudge', 'push']])
  })

  it('judges work with other criteria from the facts of the pass', () => {
    const { record } = decide({ facts: facts({ pr: pr({ closed: true }) }) })
    assert.equal(record.work?.source, 'default')
    const now = next(record, silent(facts()), { policy: { ...POLICY, criteria: ['committed', 'pushed'] } })
    assert.equal(now.decision.state, 'done')
  })

  it('holds nothing back for a forge that is not set up or never answered', () => {
    for (const none of [{ ...NO_ANSWER }, { ...NO_ANSWER, prSource: 'unconfigured' as const, prFailure: undefined }]) {
      const first = decide({ facts: facts({ ...none, gates: gates({ due: ['lint'] }) }) })
      assert.equal(first.decision.rule, 'run-gates')
      const failed = next(first.record, facts({ ...none, gates: gates({ failing: [failure] }) }))
      assert.deepEqual(failed.decision.actions.map((a) => a.rule), ['fix-gates'])
    }
  })

  it('lets a new pull request be looked at before the forge has judged it', () => {
    const { record } = decide({ facts: facts({ pr: 'none' }) })
    const fresh = next(record, facts({ pr: pr({ mergeable: 'unknown' }) }))
    assert.deepEqual([fresh.decision.state, fresh.decision.rule], ['ci_pending', 'wait-ci'])
    // The checks it had for the head before the push say nothing about this one.
    const stale = decide({ facts: facts({ git: git({ ahead: 1 }), pr: pr({ head: OTHER }) }) }).record
    assert.equal(next(stale, facts({ pr: pr({ mergeable: 'unknown' }) })).decision.rule, 'wait-ci')
  })

  it('sees a merge although the forge no longer says whether the pull request can be merged', () => {
    const { record } = decide()
    assert.equal(next(record, facts({ pr: pr({ ...merged, mergeable: 'unknown' }) })).decision.rule, 'exit-routine')
    const half = next(record, facts({ pr: pr({ ...merged, mergeable: 'unknown', ci: 'unknown', ciSource: 'error' }) }))
    assert.deepEqual([half.decision.rule, half.decision.alarms, half.record.work?.uncheckedMerges], ['facts-unknown', [], undefined], 'the merge is new, and its CI state was not read')
  })

  it('still shows what the session itself reports during the outage', () => {
    const { record } = decide({ facts: facts({ pr: pr({ closed: true }) }) })
    const seen = (over: Partial<SessionFact>) => next(record, silent(facts({ session: session(over) }))).decision
    assert.equal(seen({ status: 'waiting' }).rule, 'permission-wait')
    assert.equal(seen({ status: 'working' }).rule, 'working')
    assert.deepEqual([seen({ lastMessage: 'BLOCKED: no access' }).rule, seen({ lastMessage: 'BLOCKED: no access' }).actions[0]?.kind], ['agent-blocked', 'escalate'])
    const lost = next(record, silent(facts({ git: git({ ahead: 1 }), session: gone }))).decision
    assert.equal(lost.state, 'session_lost')
  })

  it('keeps the fix rounds and the wait for the gate slot through the outage', () => {
    const waits = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
    const slot = decide({ facts: waits }).record
    const held = next(slot, silent(facts()))
    assert.deepEqual([held.decision.rule, held.record.failedGateTips, held.record.slotWait], ['facts-unknown', [], slot.slotWait])
    const capped = { ...slot, failedGateTips: ['1', '2', '3'].map((d) => d.repeat(40)) }
    assert.deepEqual(next(capped, silent(facts())).record.failedGateTips, capped.failedGateTips)
  })
})

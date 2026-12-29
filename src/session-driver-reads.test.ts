/**
 * Losing a fact can make a decision unknown; it can never make it another decision
 * (docs/session-driver.md section 4). A fixed grid of facts, criteria and messages, each through every
 * kind of outage, and the cases that were found with it.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverRecord, GatesFact, GitFact, PrFact, SessionFact, SessionFacts } from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, decideSession, type DecideInput } from './session-driver'
import { MIN, NOW, OTHER, POLICY, REVIEWED, broken, decide, facts, failure, gates, git, identity, pr, review, session, settings, sha, withKinds } from './session-driver-fixtures'

type Part = 'ci' | 'mergeable' | 'review'
const NO_ANSWER = { pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as const
const LIST_FAILS = { ...NO_ANSWER, prFailure: 'refused' } as const

function without(f: SessionFacts, parts: readonly Part[]): SessionFacts {
  if (!f.pr || f.pr === 'none') return f
  return {
    ...f,
    pr: { ...f.pr, ...(parts.includes('ci') ? { ci: 'unknown' as const, ciFailing: [] } : {}), ...(parts.includes('mergeable') ? { mergeable: 'unknown' as const } : {}) },
    ...(parts.includes('review') ? { review: null, reviewSource: 'error' as const } : {})
  }
}

const OUTAGES: Record<string, (f: SessionFacts) => SessionFacts> = {
  'no answer': (f) => ({ ...f, ...NO_ANSWER }),
  'the list fails': (f) => ({ ...f, ...LIST_FAILS }),
  ...Object.fromEntries(
    ([['ci'], ['mergeable'], ['review'], ['ci', 'mergeable'], ['ci', 'review'], ['mergeable', 'review'], ['ci', 'mergeable', 'review']] as Part[][]).map((parts) => [
      `not read: ${parts.join(', ')}`,
      (f: SessionFacts) => without(f, parts)
    ])
  )
}

const TREES: Record<string, Partial<GitFact>> = {
  pushed: {},
  dirty: { dirty: 1 },
  ahead: { ahead: 2 },
  'remote branch gone': { ahead: null },
  'never pushed': { ahead: null, upstream: null },
  'in the base': { mergedIntoBase: true },
  'base not compared': { baseRef: null, mergedIntoBase: null }
}
const closed = { closed: true }
const merged = { merged: true, closed: true }
const PULLS: Record<string, Partial<PrFact> | 'none'> = {
  none: 'none',
  green: {},
  conflict: { mergeable: 'no' },
  red: { ci: 'failure' },
  pending: { ci: 'pending' },
  'no CI': { ci: 'none' },
  draft: { draft: true },
  closed,
  'wrong base': { base: 'parent' },
  'merged into a wrong base': { ...merged, base: 'parent' },
  merged,
  'merged, CI failed': { ...merged, ci: 'failure' },
  'merged before the last commits': { ...merged, head: OTHER },
  'another head': { head: OTHER }
}
const PLANS: Record<string, Partial<GatesFact>> = { passed: {}, due: { due: ['lint'] }, failed: { failing: [failure] }, broken: { failing: [broken] }, 'none set up': { configured: false } }
const REVIEWS: Record<string, SessionFacts['review']> = { clean: review(), none: 'none', findings: review({ verdict: 'findings' }), 'at the cap': review({ verdict: 'findings', round: 3 }) }
const SESSIONS: Record<string, Partial<SessionFact>> = {
  idle: {},
  'cut off': { lastTurnOutcome: 'failure' },
  'offers the merge': { lastMessage: 'Shall I merge it?' },
  'offers the push': { lastMessage: 'Should I push?' },
  'offers to close out': { lastMessage: 'PR #7 is merged. Want me to clean up?' },
  'asks something else': { lastMessage: 'Which one do you prefer?' },
  'reports a blocker': { lastMessage: 'BLOCKED: no access' },
  working: { status: 'working' },
  waiting: { status: 'waiting' },
  gone: { present: false, reachable: false }
}
const CRITERIA: Record<string, Partial<DecideInput>> = {
  default: {},
  reviewed: withKinds(REVIEWED),
  'pull request open': withKinds(['committed', 'pushed', 'pr-open']),
  'in the base': withKinds(['committed', 'gates-pass', 'merged-to-base']),
  accepted: withKinds(['gates-pass', 'ci-green', 'pr-merged', 'owner-accepted'])
}

interface Combination {
  name: string
  input: Partial<DecideInput>
  facts: SessionFacts
}

/** Every combination; the review only varies for work that asks for one. */
function* grid(): Generator<Combination> {
  for (const [k, input] of Object.entries(CRITERIA))
    for (const [t, tree] of Object.entries(TREES))
      for (const [p, pull] of Object.entries(PULLS))
        for (const [g, plan] of Object.entries(PLANS))
          for (const [s, state] of Object.entries(SESSIONS))
            for (const [r, verdict] of Object.entries(k === 'reviewed' ? REVIEWS : { clean: REVIEWS.clean }))
              yield {
                name: [k, t, p, g, s, r].join(' | '),
                input,
                facts: facts({ git: git(tree), pr: pull === 'none' ? 'none' : pr(pull), gates: gates(plan), review: verdict, session: session(state) })
              }
}

/** Everything a pass may not change when it reads less. */
const keptOf = ({ alarmsRaised, escalated, nudges, failedGateTips, failedCiHeads, roundCap, work }: DriverRecord) =>
  JSON.stringify([alarmsRaised, escalated, nudges, failedGateTips, failedCiHeads, roundCap?.rule, roundCap?.tip, work?.uncheckedMerges, work?.rev])

describe('a pass that reads less from the forge than the one before', () => {
  // Merge messages are off by default, and an interrupted turn must not get past that switch.
  const own: Array<[string, DecideInput['settings'], (c: Combination) => boolean, number]> = [
    ['every kind of nudge on', settings(), () => true, 300_000],
    ['the default switches', settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules }), ({ name }) => / (cut off|idle) /.test(name), 60_000]
  ]
  for (const [title, set, isTried, atLeast] of own) {
    it(`gives the same rule or unknown, and the pass after it goes on as if nothing had been: ${title}`, () => {
      let count = 0
      const wrong: string[] = []
      const run = (c: Combination, record: DriverRecord | null, f: SessionFacts, minutes: number) =>
        decideSession({ policy: POLICY, identity, settings: set, ...c.input, record, facts: f, now: NOW + minutes * MIN })
      for (const c of grid()) {
        if (!isTried(c)) continue
        const before = run(c, null, c.facts, 0)
        // What the pass after it does without an outage.
        const control = run(c, before.record, c.facts, 4)
        const kept = keptOf(before.record)
        for (const [how, outage] of Object.entries(OUTAGES)) {
          const less = outage(c.facts)
          if (less === c.facts) continue
          count += 1
          const out = run(c, before.record, less, 2)
          const { rule, state, actions, alarms } = out.decision
          const fail = (what: string): void => void wrong.push(`${what}: ${c.name} | ${how}: ${before.decision.state}/${before.decision.rule} -> ${state}/${rule} ${actions[0]?.kind ?? ''}`)
          if (alarms.length > 0 || actions.some((a) => a.kind === 'escalate')) fail('raised')
          if (rule !== before.decision.rule && !(rule === 'facts-unknown' && state === 'unknown' && actions.length === 0)) fail('another decision')
          if (actions.length > 0 && control.decision.actions[0]?.kind !== actions[0].kind) fail('another act')
          if (keptOf(out.record) !== kept) fail('changed the record')
          const after = run(c, out.record, c.facts, 4)
          if (JSON.stringify(after.decision) !== JSON.stringify(control.decision)) fail('not as before')
          if (keptOf(after.record) !== keptOf(control.record)) fail('another record after it')
        }
      }
      assert.ok(count >= atLeast, `${count}`)
      assert.deepEqual([wrong.length, wrong.slice(0, 20)], [0, []])
    })
  }
})

describe('a stop that a forge outage must not undo', () => {
  const cut = session({ lastTurnOutcome: 'failure' })
  const silent = OUTAGES['no answer']
  const noFlag = OUTAGES['not read: mergeable']
  const cases: Array<[string, SessionFacts, Partial<DecideInput>, (f: SessionFacts) => SessionFacts, string, RegExp]> = [
    ['a wrong base and a cut-off turn', facts({ session: cut, pr: pr({ base: 'parent' }) }), {}, silent, 'pr-base-mismatch', /not read: the forge did not answer.*blocked when it was last read/],
    ['a closed pull request and a cut-off turn', facts({ session: cut, pr: pr(closed) }), {}, silent, 'pr-closed', /not read: the forge did not answer.*blocked when/],
    ['no CI and a cut-off turn', facts({ session: cut, pr: pr({ ci: 'none' }) }), {}, silent, 'unverifiable', /not read: the forge did not answer/],
    ['no CI and a cut-off turn, only CI not read', facts({ session: cut, pr: pr({ ci: 'none' }) }), {}, OUTAGES['not read: ci'], 'unverifiable', /CI state of PR #7 was not read/],
    ['a merge into a wrong base, with commits not on origin', facts({ git: git({ ahead: 2 }), pr: pr({ ...merged, base: 'parent' }) }), {}, silent, 'pr-base-mismatch', /not read/],
    ['a conflict, only the mergeable flag not read', facts({ pr: pr({ mergeable: 'no' }), review: 'none' }), withKinds(REVIEWED), noFlag, 'resolve-conflict', /Whether PR #7 can be merged was not read.*conflict when/],
    ['a conflict at the review cap', facts({ pr: pr({ mergeable: 'no' }), review: REVIEWS['at the cap'] }), withKinds(REVIEWED), noFlag, 'resolve-conflict', /Whether PR #7 can be merged was not read/]
  ]
  for (const [name, f, input, outage, rule, reason] of cases) {
    it(name, () => {
      const first = decide({ ...input, facts: f })
      assert.equal(first.decision.rule, rule)
      const out = decide({ ...input, record: first.record, facts: outage(f), now: NOW + 2 * MIN })
      assert.deepEqual([out.decision.state, out.decision.rule, out.decision.actions, out.decision.alarms], ['unknown', 'facts-unknown', [], []], out.decision.reason)
      assert.match(out.decision.reason, reason)
      const back = decide({ ...input, record: out.record, facts: f, now: NOW + 4 * MIN })
      assert.deepEqual([back.decision.rule, back.decision.alarms, back.record.escalated], [rule, [], first.record.escalated])
    })
  }
})

describe('where the rule ends', () => {
  const silent = OUTAGES['no answer']
  const next = (record: DriverRecord, f: SessionFacts, input: Partial<DecideInput> = {}) => decide({ ...input, record, facts: f, now: NOW + 2 * MIN })

  it('judges new commits on a closed pull request from the facts of the pass', () => {
    const { record } = decide({ facts: facts({ pr: pr(closed) }) })
    const late = facts({ git: git({ tip: OTHER, ahead: 1 }), gates: gates({ tip: OTHER }), pr: null, prSource: 'error', prFailure: 'unreachable' })
    assert.deepEqual(next(record, late).decision.actions.map((a) => [a.kind, a.rule]), [['nudge', 'push']])
  })

  it('judges work with other criteria from the facts of the pass', () => {
    const { record } = decide({ facts: facts({ pr: pr(closed) }) })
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
    const noCi = next(record, facts({ pr: pr({ ...merged, mergeable: 'unknown', ci: 'unknown' }) }))
    assert.deepEqual([noCi.decision.rule, noCi.decision.alarms, noCi.record.work?.uncheckedMerges], ['facts-unknown', [], undefined], 'CI was green when it was last read')
  })

  it('still shows what the session itself reports during the outage', () => {
    const { record } = decide({ facts: facts({ pr: pr(closed) }) })
    const seen = (over: Partial<SessionFact>) => next(record, silent(facts({ session: session(over) }))).decision
    assert.equal(seen({ status: 'waiting' }).rule, 'permission-wait')
    assert.equal(seen({ status: 'working' }).rule, 'working')
    assert.deepEqual([seen({ lastMessage: 'BLOCKED: no access' }).rule, seen({ lastMessage: 'BLOCKED: no access' }).actions[0]?.kind], ['agent-blocked', 'escalate'])
    const lost = next(record, silent(facts({ git: git({ ahead: 1 }), session: session(SESSIONS.gone) }))).decision
    assert.equal(lost.state, 'session_lost')
  })

  it('is done when a merged session and its worktree go away during the outage', () => {
    const f = facts({ pr: pr(merged) })
    const out = next(decide({ facts: f }).record, silent(f))
    assert.equal(out.decision.state, 'unknown')
    const left = { ...silent(f), git: null, gates: null, worktreeGone: true, session: session(SESSIONS.gone) }
    assert.deepEqual([next(out.record, left).decision.state, next(out.record, left).decision.actions], ['done', []])
    const open = next(decide({ facts: facts({ pr: pr(closed) }) }).record, silent(facts()))
    assert.equal(next(open.record, left).decision.state, 'unknown', 'it was not finished')
  })

  it('keeps the fix rounds and the wait for the gate slot through the outage', () => {
    const waits = facts({ gates: gates({ due: ['lint'], slotHeldBy: 'another' }) })
    const slot = decide({ facts: waits }).record
    const failed = next(slot, silent(facts({ gates: gates({ failing: [failure] }) })))
    assert.deepEqual([failed.decision.rule, failed.record.failedGateTips, failed.record.slotWait], ['facts-unknown', [], slot.slotWait])
    const capped = { ...slot, failedGateTips: ['1', '2', '3'].map(sha) }
    assert.deepEqual(next(capped, silent(facts({ gates: gates({ failing: [failure] }) }))).record.failedGateTips, capped.failedGateTips)
  })
})

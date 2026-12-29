/**
 * Losing a fact can make a decision unknown; it can never make it another decision
 * (docs/session-driver.md section 4). A fixed grid of facts, criteria and messages, each with every request
 * that can fail and with every answer that says less, and the cases that were found with it.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverDecision, DriverRecord, GatesFact, GitFact, PrFact, SessionFact, SessionFacts } from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, decideSession, type DecideInput } from './session-driver'
import { MIN, NOW, OTHER, POLICY, REVIEWED, broken, decide, facts, failure, gates, git, identity, pr, review, session, settings, sha, withKinds } from './session-driver-fixtures'

type Part = 'ci' | 'review'
type Change = (f: SessionFacts) => SessionFacts
const NO_ANSWER = { pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as const
const silent: Change = (f) => ({ ...f, ...NO_ANSWER })

const withPull = (f: SessionFacts, over: Partial<PrFact>): SessionFacts => (f.pr && f.pr !== 'none' ? { ...f, pr: { ...f.pr, ...over } } : f)
const LOSSES: Record<Part, Change> = {
  ci: (f) => withPull(f, { ci: 'unknown', ciSource: 'error', ciFailing: [] }),
  review: (f) => (f.pr && f.pr !== 'none' ? { ...f, review: null, reviewSource: 'error' } : f)
}

/** What a failed request takes away. Whether a pull request can be merged fails only with the pull request itself. */
const OUTAGES: Record<string, { needs: Part[]; lose: Change }> = {
  'no answer': { needs: [], lose: silent },
  ci: { needs: ['ci'], lose: LOSSES.ci },
  review: { needs: ['review'], lose: LOSSES.review },
  'ci and review': { needs: ['ci', 'review'], lose: (f) => LOSSES.review(LOSSES.ci(f)) }
}

/** What reads less and is no failed request: an answer, or nobody to ask. */
const ANSWERS: Record<string, Change> = {
  'mergeable not known': (f) => withPull(f, { mergeable: 'unknown' }),
  'CI not known': (f) => withPull(f, { ci: 'unknown', ciFailing: [] }),
  'no verdict and no review tool': (f) => ({ ...f, review: null, reviewSource: 'unconfigured' }),
  'not set up': (f) => ({ ...f, ...NO_ANSWER, prSource: 'unconfigured', prFailure: undefined }),
  'another origin than the pinned one': (f) => ({ ...f, ...NO_ANSWER, prSource: 'not-asked', prFailure: undefined }),
  'answers that settled nothing': (f) => ({ ...f, ...NO_ANSWER, prFailure: undefined })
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
  blocked: { status: 'blocked' },
  gone: { present: false, reachable: false }
}
const CRITERIA: Record<string, Partial<DecideInput>> = {
  default: {},
  reviewed: withKinds(REVIEWED),
  'pull request open': withKinds(['committed', 'pushed', 'pr-open']),
  'in the base': withKinds(['committed', 'gates-pass', 'merged-to-base']),
  accepted: withKinds(['gates-pass', 'ci-green', 'pr-merged', 'owner-accepted'])
}
/** Work whose criteria rest on the part. */
const WANTS: Record<Part, readonly string[]> = { ci: ['default', 'reviewed', 'accepted'], review: ['reviewed'] }
/** Pull requests of which no rule asks for the review: another verdict makes no other case. */
const UNREVIEWED: ReadonlySet<string> = new Set(['none', 'closed', 'wrong base', 'merged into a wrong base', 'merged before the last commits', 'another head'])

interface Combination {
  name: string
  criteria: string
  session: string
  facts: SessionFacts
}

interface Only {
  trees?: readonly string[]
  plans?: readonly string[]
  sessions?: readonly string[]
  oneReview?: true
}

const pick = <T>(of: Record<string, T>, names: readonly string[] = Object.keys(of)): Array<[string, T]> => names.map((name) => [name, of[name]])

/** Every combination, or only those named; the review varies where a rule asks for it. */
function* grid({ trees, plans, sessions, oneReview }: Only = {}): Generator<Combination> {
  for (const criteria of Object.keys(CRITERIA))
    for (const [t, tree] of pick(TREES, trees))
      for (const [p, pull] of Object.entries(PULLS))
        for (const [g, plan] of pick(PLANS, plans))
          for (const [s, state] of pick(SESSIONS, sessions))
            for (const [r, verdict] of pick(REVIEWS, criteria === 'reviewed' && !oneReview && !UNREVIEWED.has(p) ? undefined : ['clean']))
              yield {
                name: [criteria, t, p, g, s, r].join(' | '),
                criteria,
                session: s,
                facts: facts({ git: git(tree), pr: pull === 'none' ? 'none' : pr(pull), gates: gates(plan), review: verdict, session: session(state) })
              }
}

const ALL_ON = settings()
/** Merge messages are off by default, and an interrupted turn must not get past that switch. */
const BY_DEFAULT = settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules })

/** Everything a pass may not change when it lost a part, the clocks included. */
const keptOf = ({ alarmsRaised, escalated, nudges, failedGateTips, failedCiHeads, roundCap, work, stateSince, lastProgressAt, excusedUntil }: DriverRecord) =>
  JSON.stringify([alarmsRaised, escalated, nudges, failedGateTips, failedCiHeads, roundCap?.rule, roundCap?.tip, work?.uncheckedMerges, work?.rev, stateSince, lastProgressAt, excusedUntil])
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const toldOf = ({ state, rule, actions, alarms }: DriverDecision) => [state, rule, actions.map((a) => a.kind), alarms.map((a) => a.kind)]

const run = (set: DecideInput['settings'], criteria: string, record: DriverRecord | null, f: SessionFacts, minutes: number) =>
  decideSession({ policy: POLICY, identity, settings: set, ...CRITERIA[criteria], record, facts: f, now: NOW + minutes * MIN })

const SILENT = ['unknown', 'facts-unknown', [], []]

/** Below and above the time after which work counts as stalled. */
const GAPS = [2, 130]

/** The failed requests this work can lose something by, at these facts. */
const lossesFor = (criteria: string, f: SessionFacts): Array<[string, SessionFacts]> =>
  Object.entries(OUTAGES)
    .filter(([, { needs }]) => needs.every((part) => WANTS[part].includes(criteria)))
    .map(([how, { lose }]): [string, SessionFacts] => [how, lose(f)])
    .filter(([, less]) => less !== f)

/** The steps that rest on nothing the forge says. */
const OWN_STEPS: ReadonlySet<string | undefined> = new Set(['commit', 'run-gates', 'fix-gates'])

interface Passes {
  set: DecideInput['settings']
  c: Combination
  before: DriverRecord
  /** What there is to read in the pass, and after it. */
  now: SessionFacts
  gap: number
}

/**
 * One pass that lost a part and the pass after it, against the same passes without the loss. Work that is
 * held says nothing and stays as it was; any other decision is the one the whole facts give.
 */
function compare({ set, c, before, now, gap }: Passes, wrong: string[]): number {
  const less = lossesFor(c.criteria, now)
  if (less.length === 0) return 0
  const go = (record: DriverRecord, f: SessionFacts, minutes: number) => run(set, c.criteria, record, f, minutes)
  const kept = keptOf(before)
  const whole = go(before, now, gap)
  let skipped: ReturnType<typeof go> | undefined
  let next: ReturnType<typeof go> | undefined
  let first: string | undefined
  // The first two losses are the pull request and its CI state: a step that rests on neither is judged alike.
  const isOwnStep = before.work?.lastRead?.mergedPr === undefined && whole.decision.state !== 'session_lost' && OWN_STEPS.has(whole.decision.workStep?.rule)
  for (const [how, lost] of less) {
    const out = go(before, lost, gap)
    const { decision, record } = out
    const fail = (what: string): void => void wrong.push(`${what}: ${c.name} | ${how} | ${gap}: ${before.state}/${before.rule} -> ${toldOf(decision).join('/')} for ${toldOf(whole.decision).join('/')}`)
    first ??= JSON.stringify(toldOf(decision))
    if (isOwnStep && JSON.stringify(toldOf(decision)) !== first) fail('judged by which part failed')
    const isHeld = record.lost?.from !== undefined
    if (isHeld && !same(toldOf(decision), SILENT)) fail('held and not silent')
    if (isHeld && keptOf(record) !== kept) fail('held and changed')
    // Of work that a pull request had merged, a check that is missing now is told of once the forge answers.
    const later = whole.decision.alarms.map((a) => a.kind).filter((kind) => !decision.alarms.some((a) => a.kind === kind))
    const isLater = later.length > 0 && same(toldOf(decision), toldOf({ ...whole.decision, alarms: decision.alarms })) && later.every((kind) => kind === 'merged-unverified')
    if (!isHeld && isLater) {
      if (!later.every((kind) => go(record, now, gap + 2).decision.alarms.some((a) => a.kind === kind))) fail('an alarm not told a pass later')
      continue
    }
    const isSame = same(toldOf(decision), toldOf(whole.decision))
    if (!isHeld && !isSame && !same(toldOf(decision), SILENT)) fail('another decision')
    const after = go(record, now, gap + 2)
    // Not known for the first time, so nothing was remembered: what is news is told a pass later.
    if (!isHeld && !isSame) {
      if (!same(toldOf(after.decision), toldOf(whole.decision))) fail('not told a pass later')
      continue
    }
    const control = isHeld ? (skipped ??= go(before, now, gap + 2)) : (next ??= go(whole.record, now, gap + 2))
    if (!same(after.decision, control.decision)) fail('not as before')
    if (keptOf(after.record) !== keptOf(control.record) || after.record.lost) fail('another record after it')
  }
  return less.length
}

describe('a pass in which a request to the forge fails', () => {
  const check = (atLeast: number, cases: () => Generator<Passes>): void => {
    const wrong: string[] = []
    let count = 0
    for (const passes of cases()) count += compare(passes, wrong)
    assert.ok(count >= atLeast, `count ${count}`)
    assert.deepEqual([wrong.length, wrong.slice(0, 20)], [0, []])
  }
  const first = (set: DecideInput['settings'], c: Combination) => run(set, c.criteria, null, c.facts, 0).record

  it('decides the same or nothing, and the pass after it goes on as if nothing had been', () => {
    check(88_000, function* () {
      for (const c of grid()) yield { set: ALL_ON, c, before: first(ALL_ON, c), now: c.facts, gap: GAPS[0] }
    })
  })

  it('does so after a gap longer than the stall time, and with the default switches', () => {
    check(37_000, function* () {
      for (const c of grid({ sessions: ['idle', 'cut off', 'working', 'waiting'], oneReview: true })) {
        const before = first(BY_DEFAULT, c)
        for (const gap of GAPS) yield { set: BY_DEFAULT, c, before, now: c.facts, gap }
      }
    })
  })

  it('does so when the worktree or its gates change between the passes', () => {
    check(15_000, function* () {
      const changes: Array<[string, Partial<SessionFacts>]> = [['dirty', { git: git(TREES.dirty) }], ['ahead', { git: git(TREES.ahead) }], ...pick(PLANS).map(([name, plan]): [string, Partial<SessionFacts>] => [name, { gates: gates(plan) }])]
      for (const c of grid({ trees: ['pushed', 'dirty'], plans: ['passed', 'due'], sessions: ['idle', 'cut off'], oneReview: true })) {
        const before = first(ALL_ON, c)
        for (const [name, over] of changes) for (const gap of GAPS) yield { set: ALL_ON, c: { ...c, name: `${c.name} -> ${name}` }, before, now: { ...c.facts, ...over }, gap }
      }
    })
  })

  it('does so when the session changes between the passes', () => {
    check(97_000, function* () {
      for (const c of grid({ trees: ['pushed', 'dirty', 'remote branch gone'], plans: ['passed', 'due'], oneReview: true })) {
        const before = first(ALL_ON, c)
        for (const [name, state] of pick(SESSIONS, ['idle', 'cut off', 'working', 'waiting', 'blocked', 'gone']))
          if (name !== c.session) for (const gap of GAPS) yield { set: ALL_ON, c: { ...c, name: `${c.name} -> ${name}` }, before, now: { ...c.facts, session: session(state) }, gap }
      }
    })
  })
})

describe('a pass that reads less without a failed request', () => {
  it('is judged by its own facts, as if nothing had been remembered', () => {
    const wrong: string[] = []
    let count = 0
    for (const c of grid({ sessions: ['idle', 'cut off', 'offers the merge', 'gone'], oneReview: true })) {
      const { record } = run(ALL_ON, c.criteria, null, c.facts, 0)
      // Work that is done and has no session is archived.
      if (!record.work) continue
      const { lastRead: _remembered, ...work } = record.work
      for (const [how, change] of Object.entries(ANSWERS)) {
        const less = change(c.facts)
        if (less === c.facts) continue
        count += 1
        const out = run(ALL_ON, c.criteria, record, less, 2)
        const fresh = run(ALL_ON, c.criteria, { ...record, work }, less, 2)
        if (!same(out.decision, fresh.decision) || out.record.lost) wrong.push(`${c.name} | ${how}: ${toldOf(out.decision).join('/')} for ${toldOf(fresh.decision).join('/')}`)
      }
    }
    assert.ok(count >= 55_000, `count ${count}`)
    assert.deepEqual([wrong.length, wrong.slice(0, 20)], [0, []])
  })
})

describe('a stop that a forge outage must not undo', () => {
  const cut = session({ lastTurnOutcome: 'failure' })
  const cases: Array<[string, SessionFacts, Partial<DecideInput>, (f: SessionFacts) => SessionFacts, string, RegExp]> = [
    ['a wrong base and a cut-off turn', facts({ session: cut, pr: pr({ base: 'parent' }) }), {}, silent, 'pr-base-mismatch', /not read: the forge did not answer.*blocked when it was last read/],
    ['a closed pull request and a cut-off turn', facts({ session: cut, pr: pr(closed) }), {}, silent, 'pr-closed', /not read: the forge did not answer.*blocked when/],
    ['no CI and a cut-off turn', facts({ session: cut, pr: pr({ ci: 'none' }) }), {}, silent, 'unverifiable', /not read: the forge did not answer/],
    ['no CI and a cut-off turn, only CI not read', facts({ session: cut, pr: pr({ ci: 'none' }) }), {}, LOSSES.ci, 'unverifiable', /CI state of PR #7 was not read/],
    ['a merge into a wrong base, with commits not on origin', facts({ git: git({ ahead: 2 }), pr: pr({ ...merged, base: 'parent' }) }), {}, silent, 'pr-base-mismatch', /not read/],
    ['a conflict and no review', facts({ pr: pr({ mergeable: 'no' }), review: 'none' }), withKinds(REVIEWED), silent, 'resolve-conflict', /not read: the forge did not answer.*conflict when/],
    ['a conflict at the review cap', facts({ pr: pr({ mergeable: 'no' }), review: REVIEWS['at the cap'] }), withKinds(REVIEWED), silent, 'resolve-conflict', /not read: the forge did not answer/]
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
    const noCi = next(record, facts({ pr: pr({ ...merged, mergeable: 'unknown', ci: 'unknown', ciSource: 'error' }) }))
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
    const held = next(slot, silent(facts()))
    assert.deepEqual([held.decision.rule, held.record.failedGateTips, held.record.slotWait], ['facts-unknown', [], slot.slotWait])
    const capped = { ...slot, failedGateTips: ['1', '2', '3'].map(sha) }
    assert.deepEqual(next(capped, silent(facts())).record.failedGateTips, capped.failedGateTips)
  })
})

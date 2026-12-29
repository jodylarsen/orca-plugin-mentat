/**
 * What a pass that did not read a part of the forge's facts may do (docs/session-driver.md section 4):
 * merged work is judged as if the forge had answered, other work gets no step that follows what was not
 * read, and the first pass that reads everything goes on as if no such pass had been. A fixed grid of
 * facts, criteria and messages, each with every way in which a part can stay unread, in rows of passes.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverDecision, DriverRecord, GatesFact, GitFact, PrFact, SessionFact, SessionFacts } from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, decideSession, type DecideInput } from './session-driver'
import { MIN, NOW, OTHER, POLICY, REVIEWED, broken, facts, failure, gates, git, identity, pr, review, session, settings, withKinds } from './session-driver-fixtures'

const closed = { closed: true }
const merged = { merged: true, closed: true }

type Way = 'read' | 'request failed' | 'settled nothing' | 'not set up' | 'not asked' | 'ci' | 'review' | 'ci and review'
type Change = (f: SessionFacts) => SessionFacts

/** Without the pull request there is no review to look up, but for a merge that is remembered. */
const withoutPull = (over: Partial<SessionFacts>): Change => (f) => {
  const isMerged = f.pr !== null && f.pr !== 'none' && f.pr.merged
  return { ...f, pr: null, ...(isMerged ? {} : { review: null, reviewSource: 'error' }), ...over }
}
const withoutCi: Change = (f) => (f.pr && f.pr !== 'none' ? { ...f, pr: { ...f.pr, ci: 'unknown', ciSource: 'error', ciFailing: [] } } : f)
const withoutReview: Change = (f) => (f.pr && f.pr !== 'none' ? { ...f, review: null, reviewSource: 'error' } : f)
const WAYS: Record<Way, Change> = {
  read: (f) => f,
  'request failed': withoutPull({ prSource: 'error', prFailure: 'unreachable' }),
  'settled nothing': withoutPull({ prSource: 'error' }),
  'not set up': withoutPull({ prSource: 'unconfigured' }),
  'not asked': withoutPull({ prSource: 'not-asked' }),
  ci: withoutCi,
  review: withoutReview,
  'ci and review': (f) => withoutReview(withoutCi(f))
}
const UNREAD = (Object.keys(WAYS) as Way[]).filter((way) => way !== 'read')
/** Why the pull request was not read makes a difference only for merged work, and in rows of passes. */
const SAME_AS_FAILED: ReadonlySet<Way> = new Set<Way>(['settled nothing', 'not asked'])
/** After these the review of merged work is not known, which nothing remembers. */
const LOSES_REVIEW: ReadonlySet<Way> = new Set<Way>(['review', 'ci and review'])

const TREES: Record<string, Partial<GitFact>> = {
  pushed: {},
  dirty: { dirty: 1 },
  ahead: { ahead: 2 },
  'remote branch gone': { ahead: null },
  'never pushed': { ahead: null, upstream: null },
  'in the base': { mergedIntoBase: true },
  'base not compared': { baseRef: null, mergedIntoBase: null }
}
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
/** Pull requests of which no rule asks for the review: another verdict makes no other case. */
const UNREVIEWED: ReadonlySet<string> = new Set(['none', 'closed', 'wrong base', 'merged into a wrong base', 'merged before the last commits', 'another head'])

interface Combination {
  name: string
  criteria: string
  session: string
  facts: SessionFacts
}

interface Only {
  criteria?: readonly string[]
  trees?: readonly string[]
  plans?: readonly string[]
  sessions?: readonly string[]
  oneReview?: boolean
}

const pick = <T>(of: Record<string, T>, names: readonly string[] = Object.keys(of)): Array<[string, T]> => names.map((name) => [name, of[name]])

/** Every combination, or only those named; the review varies where a rule asks for it. */
function* grid({ criteria: only, trees, plans, sessions, oneReview }: Only = {}): Generator<Combination> {
  for (const criteria of only ?? Object.keys(CRITERIA))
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

const run = (set: DecideInput['settings'], criteria: string, record: DriverRecord | null, f: SessionFacts, minutes: number) =>
  decideSession({ policy: POLICY, identity, settings: set, ...CRITERIA[criteria], record, facts: f, now: NOW + minutes * MIN })
type Out = ReturnType<typeof run>

/** A pass with the forge answering. Many rows share one, so it is run once for a record and the facts. */
const wholePasses = new WeakMap<DriverRecord, Map<string, { f: SessionFacts; out: Out }>>()
function runWhole(set: DecideInput['settings'], criteria: string, record: DriverRecord, f: SessionFacts, minutes: number): Out {
  const known = wholePasses.get(record) ?? new Map<string, { f: SessionFacts; out: Out }>()
  wholePasses.set(record, known)
  const found = known.get(String(minutes))
  if (found?.f === f) return found.out
  const out = run(set, criteria, record, f, minutes)
  known.set(String(minutes), { f, out })
  return out
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const toldOf = ({ state, rule, actions, alarms }: DriverDecision) => [state, rule, actions.map((a) => `${a.kind} ${a.rule}`), alarms.map((a) => a.kind)].join('/')

/** A record without the times of single passes, and without the one escalation about work nobody could read. */
function essence({ previous: _previous, lastSeenAt: _seen, interruptedAt, escalationOpen: _open, unread, criteria, escalated, work, ...rest }: DriverRecord) {
  const { mergeRead, ...terms } = work ?? {}
  return {
    ...rest,
    interrupted: interruptedAt !== undefined,
    criteria: criteria.map(({ kind, status }) => [kind, status]),
    escalated: escalated.filter((key) => !key.startsWith('not-read:')),
    work: { ...terms, merge: mergeRead?.pr.number }
  }
}
/** The words apart: they say of a merge that is remembered when it was read. */
const decisionEssence = ({ criteria, reason: _reason, actions, ...rest }: DriverDecision) => ({
  ...rest,
  actions: actions.map((a) => (a.kind === 'run-gates' ? a : [a.kind, a.rule])),
  criteria: criteria.map(({ kind, status }) => [kind, status])
})
const clocksOf = ({ stateSince, lastProgressAt, excusedUntil, slotWait, wait }: DriverRecord) => [stateSince, lastProgressAt, excusedUntil, slotWait, wait]

interface Pass {
  way: Way
  /** Minutes since the pass before. */
  gap: number
  /** What changed since the first pass. */
  over?: Partial<SessionFacts>
}

const firstPasses = new WeakMap<Combination, DriverRecord>()
/** The record after the pass every row about the combination starts with. A combination is only used with one set of settings. */
function firstRecord(set: DecideInput['settings'], c: Combination): DriverRecord {
  const record = firstPasses.get(c) ?? run(set, c.criteria, null, c.facts, 0).record
  firstPasses.set(c, record)
  return record
}

interface Row {
  c: Combination
  set?: DecideInput['settings']
  passes: readonly Pass[]
}

const isMergedPull = ({ facts: { pr: pull } }: Combination): boolean => pull !== null && pull !== 'none' && pull.merged

/** The merge the pass before read is the one this work needs: it has the tip of the branch. */
const hasMerge = (c: Combination, record: DriverRecord): boolean => record.work?.mergeRead !== undefined && !c.name.includes('merged before the last commits')

const newsOf = ({ decision }: Out): Array<[string, string]> => [
  ...decision.actions.filter((a) => a.kind === 'escalate').map((a): [string, string] => [`escalate ${a.rule}`, '']),
  ...decision.alarms.map((a): [string, string] => [`alarm ${a.kind}`, a.detail])
]

/** What one unread pass did against the same pass with the forge answering. */
function unreadProblems(c: Combination, way: Way, before: DriverRecord, out: Out, whole: Out, hadNoForge: boolean): string[] {
  const { decision, record } = out
  const isHeld = record.unread?.held !== undefined
  const problems: string[] = []
  if (hasMerge(c, before) && !LOSES_REVIEW.has(way)) {
    if (!same(decisionEssence(decision), decisionEssence(whole.decision)) || !same(essence(record), essence(whole.record))) problems.push('merged work judged otherwise')
  }
  const steps = decision.actions.filter((a) => a.kind !== 'escalate')
  const given = whole.decision.actions.map((a) => `${a.kind} ${a.rule}`)
  if (steps.some((a) => !given.includes(`${a.kind} ${a.rule}`))) problems.push('a step the whole facts do not give')
  const news = newsOf(whole).map(([what]) => what)
  // With no forge set up nobody knows any more that work was finished with an open pull request, so what the session says shows.
  const isToldBySession = hadNoForge && whole.decision.state === 'done' && !hasMerge(c, before)
  const isNews = (what: string): boolean => !news.includes(what) && what !== 'escalate facts-unknown' && !(way === 'not set up' && /unverifiable$/.test(what)) && !isToldBySession
  for (const [what, detail] of newsOf(out)) if (isNews(what)) problems.push(`news the whole facts do not give (${what} ${detail})`)
  if (isHeld && steps.length > 0) problems.push('a step on an unknown state')
  if (isHeld && !same(clocksOf(record), clocksOf(before))) problems.push('a clock moved')
  if (isHeld && !same([record.work?.uncheckedMerges, record.work?.rev], [before.work?.uncheckedMerges, before.work?.rev])) problems.push('a mark changed')
  return problems
}

/**
 * Whether a pass had a state of its own: with no forge set up that is told of, and what the session itself
 * says shows where the whole facts call the work finished. The next state is then an ordinary change.
 */
const hasOwnState = (way: Way, { decision, record }: Out, whole: Out): boolean => !record.unread?.held && (decision.rule !== whole.decision.rule || (way === 'not set up' && decision.rule === 'unverifiable'))

/** One row of passes and a last one that reads everything, against a control run without the passes that decided nothing. */
function playRow({ c, set = ALL_ON, passes }: Row, wrong: string[]): void {
  let record = firstRecord(set, c)
  let control = record
  let minutes = 0
  let hasOther = false
  const raised: string[] = []
  const done: string[] = []
  const fail = (what: string, { decision }: Out, other: Out): void => void wrong.push(`${what}: ${c.name} | ${done.join(', ')}: ${toldOf(decision)} for ${toldOf(other.decision)}`)
  for (const { way, gap, over } of [...passes, { ...passes.at(-1)!, way: 'read' as const }]) {
    minutes += gap
    done.push(`${way} +${gap}`)
    const now = over ? { ...c.facts, ...over } : c.facts
    const out = run(set, c.criteria, record, WAYS[way](now), minutes)
    raised.push(...newsOf(out).map((news) => news.join(' ').trim()))
    if (way === 'read') {
      const expected = runWhole(set, c.criteria, control, now, minutes)
      const isSame = hasOther
        ? same([out.decision.state, out.decision.rule, out.record.nudges, out.record.failedCiHeads, out.record.work?.uncheckedMerges], [expected.decision.state, expected.decision.rule, expected.record.nudges, expected.record.failedCiHeads, expected.record.work?.uncheckedMerges])
        : same(decisionEssence(out.decision), decisionEssence(expected.decision)) && same(essence(out.record), essence(expected.record))
      if (!isSame) fail('not as without the unread passes', out, expected)
      if (out.record.unread) fail('still unread', out, expected)
      control = expected.record
    } else {
      const whole = runWhole(set, c.criteria, record, now, minutes)
      for (const problem of unreadProblems(c, way, record, out, whole, done.some((pass) => pass.startsWith('not set up')))) fail(problem, out, whole)
      hasOther ||= hasOwnState(way, out, whole)
      if (!out.record.unread?.held) control = runWhole(set, c.criteria, control, now, minutes).record
    }
    record = out.record
  }
  const twice = raised.filter((what, i) => raised.indexOf(what) !== i && !what.startsWith('alarm stall'))
  if (twice.length > 0) wrong.push(`raised twice: ${c.name} | ${done.join(', ')}: ${twice.join('; ')}`)
}

function check(atLeast: number, rows: Iterable<Row>): void {
  const wrong: string[] = []
  let count = 0
  for (const row of rows) {
    playRow(row, wrong)
    count += 1
  }
  assert.deepEqual([wrong.length, wrong.slice(0, 20)], [0, []])
  assert.ok(count >= atLeast, `count ${count}`)
}

/** Below and above the time after which work counts as stalled. */
const GAPS = [2, 130]
const SOME: Only = { trees: ['pushed', 'dirty', 'remote branch gone'], plans: ['passed', 'due'], sessions: ['idle', 'cut off', 'working', 'offers the merge', 'reports a blocker'], oneReview: true }

describe('one unread pass, and the pass after it', () => {
  // In two halves, so that no test runs for long.
  const halves: Record<string, readonly string[]> = { 'on origin or not': ['pushed', 'dirty', 'ahead', 'never pushed'], 'deleted or merged branches': ['remote branch gone', 'in the base', 'base not compared'] }
  for (const criteria of Object.keys(CRITERIA)) {
    for (const [half, trees] of Object.entries(halves)) {
      it(`do what they would with the forge answering, or nothing: ${criteria}, ${half}`, () => {
        check(5_000, (function* () {
          for (const c of grid({ criteria: [criteria], trees, plans: ['passed', 'due', 'failed', 'none set up'], oneReview: true }))
            for (const way of UNREAD) if (isMergedPull(c) || !SAME_AS_FAILED.has(way)) yield { c, passes: [{ way, gap: 2 }] }
        })())
      })
    }
  }

  it('whatever the review says', () => {
    check(6_000, (function* () {
      for (const c of grid({ ...SOME, criteria: ['reviewed'], sessions: ['idle', 'cut off', 'offers the merge', 'gone'], oneReview: false })) for (const way of UNREAD) yield { c, passes: [{ way, gap: 2 }] }
    })())
  })

  it('after a gap longer than the stall time, with the default switches', () => {
    check(5_000, (function* () {
      for (const c of grid(SOME)) for (const way of UNREAD) yield { c, set: BY_DEFAULT, passes: [{ way, gap: 130 }] }
    })())
  })
})

const changed = (over: Partial<SessionFact>): Partial<SessionFacts> => ({ session: session(over) })
/** Rows of two and three unread passes; the pass that reads everything comes after them. */
const SEQUENCES: Record<string, readonly Way[]> = {
  'another part each time': ['request failed', 'ci', 'request failed'],
  'an answer that settles nothing, then a failed request': ['settled nothing', 'request failed'],
  'read in between': ['request failed', 'read', 'request failed'],
  'the review, then CI, then both': ['review', 'ci', 'ci and review'],
  'another origin, then no answer': ['not asked', 'request failed'],
  'no forge set up, then no answer': ['not set up', 'request failed']
}

describe('several unread passes, and the pass after them', () => {
  for (const [name, ways] of Object.entries(SEQUENCES)) {
    it(`go on as if there had been none: ${name}`, () => {
      check(4_000, (function* () {
        for (const c of grid(SOME)) for (const gap of GAPS) yield { c, passes: ways.map((way) => ({ way, gap })) }
      })())
    })
  }

  it('also when the session changes between them', () => {
    check(4_000, (function* () {
      const states: Array<[string, Partial<SessionFact>]> = pick(SESSIONS, ['idle', 'cut off', 'working', 'waiting', 'gone'])
      for (const c of grid({ ...SOME, trees: ['pushed', 'remote branch gone'], sessions: ['idle', 'working'] }))
        for (const [name, state] of states)
          for (const ways of [SEQUENCES['another part each time'], SEQUENCES['an answer that settles nothing, then a failed request']])
            if (name !== c.session) yield { c, passes: ways.map((way, i) => ({ way, gap: GAPS[i % 2], ...(i > 0 ? { over: changed(state) } : {}) })) }
    })())
  })

  it('also when the worktree or its gates change between them', () => {
    check(4_000, (function* () {
      const changes: Array<Partial<SessionFacts>> = [{ git: git(TREES.dirty) }, { git: git(TREES.ahead) }, { gates: gates(PLANS.due) }, { gates: gates(PLANS.failed) }]
      for (const c of grid({ ...SOME, trees: ['pushed', 'dirty'], sessions: ['idle', 'cut off'] }))
        for (const over of changes) for (const gap of GAPS) yield { c, passes: [{ way: 'request failed', gap }, { way: 'ci', gap, over }, { way: 'settled nothing', gap, over }] }
    })())
  })
})

describe('a session and its worktree that go away', () => {
  it('get the same answer whether or not the pass before could read the forge', () => {
    const gone = session(SESSIONS.gone)
    const wrong: string[] = []
    let count = 0
    for (const c of grid({ sessions: ['idle', 'cut off', 'working'], oneReview: true })) {
      const first = firstRecord(ALL_ON, c)
      const left = (record: DriverRecord) => run(ALL_ON, c.criteria, record, { ...WAYS['request failed'](c.facts), git: null, gates: null, worktreeGone: true, session: gone }, 4).decision
      const control = left(run(ALL_ON, c.criteria, first, c.facts, 2).record)
      for (const way of ['request failed', 'settled nothing', 'not asked', 'ci'] as const) {
        const { record } = run(ALL_ON, c.criteria, first, WAYS[way](c.facts), 2)
        count += 1
        if (toldOf(left(record)) !== toldOf(control)) wrong.push(`${c.name} | ${way}: ${toldOf(left(record))} for ${toldOf(control)}`)
      }
    }
    assert.deepEqual([wrong.length, wrong.slice(0, 20)], [0, []])
    assert.ok(count >= 20_000, `count ${count}`)
  })
})

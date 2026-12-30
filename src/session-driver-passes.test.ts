/**
 * The whole core over many passes: facts that change at random, nudges that arrive, get lost or are
 * refused, and what must hold in every pass whatever happened before.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recordProblem } from './driver-store'
import type { CriterionKind, DriverDecision, DriverRecord, NudgeRecord, ProjectPolicy, SessionFact, SessionFacts } from './driver-types'
import { NUDGE_RULES, decideSession, needsDecision, recordNudge, sessionView, withOwnerReset } from './session-driver'
import type { CutMessage } from './session-driver-guards'
import { openMerges } from './session-driver-merge'
import { MIN, NOW, POLICY, broken, decide, facts, failure, gates, git, holds, identity, pr, review, role, session, settings, sha } from './session-driver-fixtures'
import { buildCriteria } from './work-item'

const SEEDS = 400
const PASSES = 40
const ALL_KINDS: CriterionKind[] = ['committed', 'pushed', 'gates-pass', 'pr-open', 'ci-green', 'review-clean', 'pr-merged', 'merged-to-base', 'owner-accepted']
/** Work under way, or held by the owner: nothing is overdue. */
const NOT_OVERDUE = new Set(['done', 'unmanaged', 'paused', 'working', 'gates_running'])

type Random = () => number

/** mulberry32: the same numbers for the same seed. */
function randomFrom(seed: number): Random {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
const pick = <T>(random: Random, list: readonly T[]): T => list[Math.floor(random() * list.length)]

/** One thing changes in the world. */
function change(f: SessionFacts, random: Random, now: number): SessionFacts {
  const g = f.git ?? git()
  const p = f.pr && f.pr !== 'none' ? f.pr : pr({ head: g.tip })
  const tip = sha(pick(random, ['1', '2', '3', '4', '5', '6', '7', '8', '9']))
  const changes: Array<() => SessionFacts> = [
    () => ({ ...f, git: { ...g, tip, ahead: 1 }, gates: gates({ tip, due: ['lint'] }) }),
    () => ({ ...f, git: { ...g, ahead: 0 }, pr: { ...p, head: g.tip, ci: pick(random, ['pending', 'success', 'failure', 'none', 'unknown'] as const) } }),
    () => ({ ...f, git: { ...g, dirty: pick(random, [0, 0, 2]) } }),
    () => ({ ...f, git: { ...g, mergedIntoBase: pick(random, [true, false, null]), baseRef: pick(random, [undefined, 'origin/main', 'origin/other', null]) } }),
    () => ({ ...f, git: { ...g, upstream: pick(random, ['origin/fix-x', null]), ahead: pick(random, [0, 1, null]) } }),
    () => ({ ...f, git: random() < 0.5 ? null : g }),
    () => ({ ...f, gates: pick(random, [null, gates({ tip: g.tip }), gates({ tip: g.tip, failing: [failure] }), gates({ tip: g.tip, due: ['scan'], failing: [broken] }), gates({ tip: g.tip, running: true }), gates({ tip: g.tip, due: ['lint'] })]) }),
    () => ({ ...f, pr: pick(random, [p, p, 'none' as const, null]), prSource: pick(random, ['ok', 'error', 'unconfigured'] as const) }),
    () => ({ ...f, pr: { ...p, mergeable: pick(random, ['yes', 'no', 'unknown'] as const), draft: random() < 0.2, base: random() < 0.15 ? 'parent' : 'main' } }),
    () => ({ ...f, pr: { ...p, merged: random() < 0.4, closed: random() < 0.2 } }),
    () => ({ ...f, review: pick(random, [null, 'none' as const, review({ head: p.head }), review({ head: p.head, verdict: 'findings', round: 1 + Math.floor(random() * 4) }), review({ head: p.head, basis: 'delta-unanchored' })]) }),
    () => ({ ...f, session: session({ status: pick(random, ['done', 'done', 'idle', 'working', 'waiting', 'blocked', 'error'] as const), statusSince: now, lastTurnEndedAt: now, lastTurnOutcome: pick(random, ['success', 'success', 'failure', 'cancellation'] as const) }) }),
    () => ({ ...f, session: session({ statusSince: now, lastTurnEndedAt: now, lastMessage: pick(random, ['Done.', 'Shall I merge it?', 'BLOCKED: no access', 'Which one do you prefer?']) }) }),
    () => ({ ...f, session: { ...f.session, present: random() < 0.8, reachable: random() < 0.8, siblingBusy: random() < 0.3 } }),
    () => ({ ...f, holds: holds({ ownerQuestionOpen: random() < 0.3, agentPaused: random() < 0.1 }) }),
    () => ({ ...f, role: random() < 0.3 ? role({ [pick(random, ['supervisor', 'question', 'briefing', 'unknown'] as const)]: true }) : role() })
  ]
  return pick(random, changes)()
}

interface Pass {
  facts: SessionFacts
  before: DriverRecord | null
  record: DriverRecord
  decision: DriverDecision
  now: number
}

/** The passes of one seed. Every action is carried out the way the loop does it. */
function play(seed: number): Pass[] {
  const random = randomFrom(seed)
  const own = seed % 3 === 0 ? { ownerCriteria: buildCriteria(ALL_KINDS) } : {}
  let world = facts()
  let record: DriverRecord | null = null
  let now = NOW
  return Array.from({ length: PASSES }, () => {
    if (random() < 0.45) world = change(world, random, now)
    const before = record
    const { record: next, decision } = decideSession({ record, identity, facts: world, policy: POLICY, settings: settings(), now, ...own })
    const pass: Pass = { facts: world, before, record: next, decision, now }
    const [action] = decision.actions
    const result = pick(random, ['sent', 'sent', 'sent', 'failed', 'unknown'] as const satisfies ReadonlyArray<NudgeRecord['result']>)
    record = action?.kind === 'nudge' ? recordNudge(next, { at: now, rule: action.rule, factsKey: decision.factsKey, result }) : next
    if (random() < 0.01) record = withOwnerReset(record, now)
    now += Math.ceil(random() * 45) * MIN
    return pass
  })
}

/** The facts each criterion needs. Without them it can be unknown or unmet, never met. */
function unread(kind: CriterionKind, f: SessionFacts): boolean {
  const { pr: p, gates: plan, review: verdict } = f
  // An open pull request and the verdict on its head are read from the forge and the review tool alone.
  const forgeAlone = (kind === 'pr-open' || kind === 'review-clean') && p !== null && p !== 'none' && !p.merged
  if (!f.git && !forgeAlone) return true
  if (kind === 'gates-pass') return plan === null
  if (kind === 'review-clean') return p === null || verdict === null
  if (kind === 'ci-green') return p === null || (p !== 'none' && (p.ci === 'unknown' || p.ci === 'none'))
  if (kind === 'pr-open' || kind === 'pr-merged') return p === null
  if (!f.git || kind !== 'merged-to-base' || (p && p !== 'none' && p.merged)) return false
  const { baseRef, mergedIntoBase } = f.git
  return mergedIntoBase === null || baseRef === null || baseRef === 'origin/other'
}

describe('many passes over changing facts', () => {
  const games = Array.from({ length: SEEDS }, (_, seed) => ({ seed, passes: play(seed) }))
  const each = (check: (pass: Pass, where: string) => void): void =>
    games.forEach(({ seed, passes }) => passes.forEach((pass, i) => check(pass, `seed ${seed}, pass ${i}: ${pass.decision.state}/${pass.decision.rule}, ${pass.decision.reason}`)))

  it('reaches what the other tests are about', () => {
    const seen = new Map<string, number>()
    const count = (name: string): void => void seen.set(name, (seen.get(name) ?? 0) + 1)
    each(({ decision, record, now }) => {
      count(decision.rule)
      decision.actions.forEach((a) => count(a.kind))
      if (now - Math.max(record.stateSince, record.lastProgressAt) >= 120 * MIN) count('quiet')
    })
    for (const name of ['role', 'round-cap', 'nudge-cap', 'nudge', 'run-gates', 'escalate', 'exit-routine', 'pr-base-mismatch', 'interrupted', 'asked-owner', 'quiet']) {
      assert.ok((seen.get(name) ?? 0) >= 20, `${name}: ${seen.get(name) ?? 0}`)
    }
  })

  it('never acts on a session with a role of its own', () => {
    each(({ facts: f, decision }, where) => {
      const { supervisor, question, briefing, unknown } = f.role
      if (supervisor || question || briefing || unknown) assert.deepEqual([decision.state, decision.actions], ['unmanaged', []], where)
    })
  })

  it('sends no nudge the owner has no switch for', () => {
    each(({ decision }, where) => {
      for (const a of decision.actions) if (a.kind === 'nudge') assert.ok(NUDGE_RULES.includes(a.rule), where)
    })
  })

  it('never meets a criterion from a fact that was not read', () => {
    each(({ facts: read, before, decision }, where) => {
      const merge = before?.work?.mergeRead
      // The merge that was read at this tip stays known.
      const isKnown = merge !== undefined && merge.tip === read.git?.tip && (read.pr === null || (read.pr !== 'none' && read.pr.ciSource === 'error'))
      const f = isKnown ? { ...read, pr: merge.pr } : read
      for (const c of decision.criteria) if (unread(c.kind, f)) assert.notEqual(c.status, 'met', `${where}: ${c.kind} ${c.evidence}`)
    })
  })

  it('stays at a reached cap while the tip is the same and nothing was merged', () => {
    each(({ facts: f, before, decision, record }, where) => {
      const cap = before?.roundCap
      if (!cap || !f.git || f.git.tip !== cap.tip || !record.work || record.work.key !== before.work?.key) return
      // A merge into the base ends a cap on CI or the review.
      const isMerged = f.pr !== null && f.pr !== 'none' && f.pr.merged && f.pr.base === record.work.base
      if (isMerged && cap.rule !== 'fix-gates') return
      const finished = decision.criteria.every((c) => c.status === 'met' || decision.unverified?.includes(c.kind))
      if (!finished) assert.ok(!decision.actions.some((a) => a.kind === 'nudge') && record.roundCap?.tip === cap.tip, where)
    })
  })

  it('leaves no unfinished work quiet for longer than the limit without an action, an alarm or an entry in the list', () => {
    each(({ decision, record, now }, where) => {
      const quietSince = record.unread?.held ? record.unread.since : Math.max(record.stateSince, record.lastProgressAt)
      const waitSince = record.unread?.held ? quietSince : Math.max(quietSince, record.wait?.since ?? 0)
      const quiet = now - waitSince >= 120 * MIN || now - quietSince >= 240 * MIN
      if (!quiet || NOT_OVERDUE.has(decision.state)) return
      assert.ok(needsDecision(sessionView(record), { now, stallMinutes: 120 }), `${where}: not listed`)
      if (['unknown', 'blocked', 'session_lost'].includes(decision.state)) assert.ok(record.escalated.length > 0, `${where}: not escalated`)
      else assert.ok(record.alarmsRaised.some((key) => key.startsWith(`stall:${decision.state}:`)), `${where}: no alarm`)
    })
  })

  it('asks no session to close out while the owner has not acknowledged a merge without its checks', () => {
    let open = 0
    each(({ decision, record }, where) => {
      if (openMerges({ ...record, rule: 'done' }).length === 0) return
      open += 1
      assert.notEqual(decision.rule, 'exit-routine', where)
      if (decision.rule !== 'role') assert.ok(needsDecision(sessionView(record), { now: -Infinity, stallMinutes: 120 }), `${where}: not listed`)
    })
    assert.ok(open >= 20, `${open}`)
  })

  it('keeps to one action, one nudge an hour for a step, and records the store accepts', () => {
    each(({ before, decision, record, now }, where) => {
      assert.ok(decision.actions.length <= 1, where)
      assert.equal(recordProblem(JSON.parse(JSON.stringify(record))), null, where)
      if (decision.actions[0]?.kind !== 'nudge') return
      const same = (before?.nudges ?? []).filter((n) => n.clearedAt === undefined && n.result !== 'failed' && n.progressKey === decision.progressKey)
      assert.ok(same.length < 2 && same.every((n) => n.result === 'sent' && now - n.at > 60 * MIN), where)
    })
  })
})

describe('a chat whose whole message is no longer known', () => {
  const ROW = 'a'.repeat(64)
  // A conversation that gave the whole message also gave what the agent said before it: here nothing.
  const chat = (lastMessage: string, over: Partial<SessionFact> & CutMessage = {}): SessionFact => session({ kind: 'chat', lastMessage, ...({ messageId: ROW, earlierMessages: [], ...over } as Partial<SessionFact>) })
  const cut = (over: CutMessage = {}): SessionFact => chat('The change is in.', { messageMayBeCut: true, earlierMessages: undefined, ...over })
  const QUESTION = 'Which of the two names do you prefer?'
  const lost = git({ baseRef: null, mergedIntoBase: null })
  const main: ProjectPolicy = { ...POLICY, base: 'main' }

  for (const [message, rule] of [[QUESTION, 'asked-owner'], ['BLOCKED: no access.', 'agent-blocked']]) {
    it(`keeps its reading and has one note on the base, the present one: ${rule}`, () => {
      const first = decide({ facts: facts({ session: chat(message) }), policy: main }).record
      let record = first
      for (const [seen, base] of [[chat(message), 'release'], [cut(), 'release'], [cut(), 'other'], [cut(), 'other']] as const) {
        record = decide({ record, facts: facts({ session: seen, git: lost }), policy: { ...POLICY, base } }).record
        assert.equal(record.rule, rule)
        assert.equal(record.reason.split('Mind that').length, 2, record.reason)
        assert.ok(record.reason.startsWith(`${first.reason} Mind that the base branch "${base}"`), record.reason)
        assert.equal(recordProblem(record), null)
      }
      record = decide({ record, facts: facts({ session: cut() }), policy: main }).record
      assert.deepEqual([record.rule, record.reason], [rule, first.reason], 'the note goes with what it was about')
    })
  }

  it('keeps no reading for another message, for one without an ID, or for other work', () => {
    const { record } = decide({ facts: facts({ session: chat(QUESTION) }) })
    const ruleOf = (session: SessionFact, over: Partial<SessionFacts> = {}): string => decide({ record, facts: facts({ session, ...over }) }).record.rule
    assert.equal(ruleOf(cut()), 'asked-owner', 'control')
    assert.equal(ruleOf(cut({ messageId: 'b'.repeat(64) })), 'merge')
    assert.equal(ruleOf(cut({ messageId: undefined })), 'merge')
    const other = git({ branch: 'fix-y' })
    const moved = decide({ record, facts: facts({ session: cut(), git: other }) }).record
    assert.notEqual(moved.rule, 'asked-owner')
    assert.notEqual(decide({ record: moved, facts: facts({ session: cut(), git: other }) }).record.rule, 'asked-owner', 'nor in the pass after')
  })

  it('has a reading that asks nothing stand against the words of its start', () => {
    const start = { status: 'blocked', ownStatus: 'done', lastMessage: 'Earlier I was blocked on the index.' } as const
    const { record } = decide({ facts: facts({ session: chat('Now nothing is blocked.') }) })
    assert.equal(decide({ record, facts: facts({ session: { ...cut(), ...start } }) }).record.rule, 'merge')
    assert.equal(decide({ record, facts: facts({ session: { ...cut({ messageId: 'b'.repeat(64) }), ...start } }) }).record.rule, 'agent-blocked')
  })
})

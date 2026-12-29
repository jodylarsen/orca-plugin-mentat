/** A forge that stops answering, and one that answers again, are no news about a session (docs/session-driver.md section 4). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverRecord, SessionFacts } from './driver-types'
import { MIN, NOW, OTHER, REVIEWED, broken, decide, facts, failure, gates, git, pr, session, settings, sha, withKinds } from './session-driver-fixtures'
import type { DecideInput } from './session-driver'

type Outage = (f: SessionFacts) => SessionFacts
const NOTHING_READ = { pr: null, prSource: 'error', prFailure: 'unreachable', review: null, reviewSource: 'error' } as const

const OUTAGES: Array<[string, Outage]> = [
  ['gives no answer', (f) => ({ ...f, ...NOTHING_READ })],
  // The pull request itself was read, what comes after it was not.
  ['answers in part', (f) => (f.pr && f.pr !== 'none' ? { ...f, pr: { ...f.pr, ci: 'unknown', mergeable: 'unknown' }, review: null, reviewSource: 'error' } : f)]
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

  it('tells of other work, and of another blocker, at the same tip', () => {
    const row = ROWS['agent-blocked, by message']
    const pass = player(row, row.facts)
    pass()
    assert.equal(pass({ ...row.facts, session: session({ lastMessage: 'BLOCKED: the disk is full' }) }).escalations, 1)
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

  it('is not called lost when its work was merged, and is merged again after the outage', () => {
    for (const session of [unreachable, gone]) {
      const seen = { ...merged, session }
      const pass = player({ facts: seen }, seen)
      const first = pass()
      const state = session.present ? 'merged' : 'done'
      assert.equal(first.record.state, state)
      const { record, ...raised } = pass(silent(seen))
      assert.deepEqual([record.state, record.rule, raised], ['unknown', 'facts-unknown', { alarms: [], escalations: 0 }])
      assert.match(record.reason, session.present ? /^The session cannot be reached/ : /^Orca no longer lists the session/)
      assert.match(record.reason, /not known whether its work is finished.*the forge did not answer/)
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

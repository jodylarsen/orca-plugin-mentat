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

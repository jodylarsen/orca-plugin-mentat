import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { recordProblem } from './driver-store'
import type {
  CriterionKind,
  DriverRecord,
  DriverSettings,
  GateFailure,
  GateReceipt,
  GatesFact,
  GitFact,
  HoldFact,
  NudgeRecord,
  PrFact,
  ProjectPolicy,
  ReviewFact,
  RoleFact,
  RuleId,
  SessionFact,
  SessionFacts,
  SessionIdentity,
  WorkState
} from './driver-types'
import {
  DEFAULT_DRIVER_SETTINGS,
  computeFactsKey,
  decideSession,
  NUDGE_RULES,
  driverNote,
  initialRecord,
  needsDecision,
  recordNudge,
  sessionView,
  withIntent,
  withOwnerAccepted,
  withOwnerCriteria,
  withOwnerReset,
  withReceipts,
  type DecideInput
} from './session-driver'
import {
  broken,
  decide,
  deepFreeze,
  facts,
  failure,
  gates,
  git,
  holds,
  identity,
  MERGED,
  MERGED_DONE,
  MIN,
  NOW,
  OTHER,
  POLICY,
  pr,
  review,
  REVIEWED,
  role,
  session,
  settings,
  sha,
  termsOf,
  TIP,
  withKinds
} from './session-driver-fixtures'
import { adoptWork, buildCriteria, effectiveDefaultCriteria } from './work-item'

type Row = [name: string, input: Partial<DecideInput>, state: WorkState, rule: RuleId, action: 'nudge' | 'run-gates' | 'escalate' | null]

describe('the rule table', () => {
  const rows: Row[] = [
    ['1 role unknown', { facts: facts({ role: role({ unknown: true }) }) }, 'unmanaged', 'role', null],
    ['1 supervisor', { facts: facts({ role: role({ supervisor: true }) }) }, 'unmanaged', 'role', null],
    ['1 question session', { facts: facts({ role: role({ question: true }) }) }, 'unmanaged', 'role', null],
    ['1 briefing session', { facts: facts({ role: role({ briefing: true }) }) }, 'unmanaged', 'role', null],
    ['1 before 3', { facts: facts({ role: role({ unknown: true }), git: null }) }, 'unmanaged', 'role', null],
    ['2 excluded project', { facts: facts({ holds: holds({ projectExcluded: true }) }) }, 'unmanaged', 'role', null],
    ['3 git not read', { facts: facts({ git: null }) }, 'unknown', 'facts-unknown', null],
    ['4 no work item', { facts: facts({ git: git({ branch: 'main', aheadOfBase: 0 }) }) }, 'unmanaged', 'no-work', null],
    ['5 project paused', { facts: facts({ holds: holds({ projectPaused: true }) }) }, 'paused', 'paused', null],
    ['5 agent paused', { facts: facts({ holds: holds({ agentPaused: true }) }) }, 'paused', 'paused', null],
    ['5 before 6', { facts: { ...MERGED, holds: holds({ agentPaused: true }) } }, 'paused', 'paused', null],
    ['6 merged, session open', { facts: MERGED }, 'merged', 'exit-routine', 'nudge'],
    ['7 merged, session closed', MERGED_DONE, 'done', 'done', null],
    ['7 all met without a merge criterion', withKinds(['committed', 'pushed']), 'done', 'done', null],
    ['8 not listed', { facts: facts({ session: session({ present: false }) }) }, 'session_lost', 'session-lost', 'escalate'],
    ['8 not reachable', { facts: facts({ session: session({ reachable: false }) }) }, 'session_lost', 'session-lost', 'escalate'],
    ['9 permission prompt', { facts: facts({ session: session({ permissionWait: true }) }) }, 'needs_owner', 'permission-wait', null],
    ['9 status waiting', { facts: facts({ session: session({ status: 'waiting' }) }) }, 'needs_owner', 'permission-wait', null],
    ['10 owner question open', { facts: facts({ holds: holds({ ownerQuestionOpen: true }) }) }, 'needs_owner', 'owner-question', null],
    ['11 status blocked', { facts: facts({ session: session({ status: 'blocked' }) }) }, 'blocked', 'agent-blocked', 'escalate'],
    ['11 answered BLOCKED:', { facts: facts({ session: session({ lastMessage: 'BLOCKED: my rules reserve this merge' }) }) }, 'blocked', 'agent-blocked', 'escalate'],
    ['12 working', { facts: facts({ session: session({ status: 'working', lastMessage: 'BLOCKED: old text' }) }) }, 'working', 'working', null],
    ['13 turn failed', { facts: facts({ session: session({ lastTurnOutcome: 'failure' }) }) }, 'interrupted', 'interrupted', 'nudge'],
    ['14 asked the owner', { facts: facts({ session: session({ lastMessage: 'Which name do you prefer?' }) }) }, 'needs_owner', 'asked-owner', null],
    ['15 dirty', { facts: facts({ git: git({ dirty: 1 }) }) }, 'needs_commit', 'commit', 'nudge'],
    ['15 untracked', { facts: facts({ git: git({ untracked: 1 }) }) }, 'needs_commit', 'commit', 'nudge'],
    ['16 no gates', { facts: facts({ gates: gates({ configured: false }) }) }, 'blocked', 'unverifiable', 'escalate'],
    ['16 gates not approved', { facts: facts({ gates: gates({ approved: false }) }) }, 'blocked', 'unverifiable', 'escalate'],
    ['16 gate runs off', { facts: facts({ gates: gates({ due: ['lint'] }) }), settings: settings({ runGates: false }), ...withKinds(['gates-pass']) }, 'blocked', 'unverifiable', 'escalate'],
    ['16 gate runs off, default criteria', { facts: facts({ gates: gates({ due: ['lint'] }) }), settings: settings({ runGates: false }) }, 'merge_ready', 'merge', 'nudge'],
    ['16 gate plan not read', { facts: facts({ gates: null }) }, 'unknown', 'facts-unknown', null],
    ['16 gate plan for another tip', { facts: facts({ gates: gates({ tip: OTHER }) }) }, 'unknown', 'facts-unknown', null],
    ['17 gates running', { facts: facts({ gates: gates({ running: true, due: ['lint'] }) }) }, 'gates_running', 'gates-running', null],
    ['18a gate could not be run', { facts: facts({ gates: gates({ failing: [broken] }) }) }, 'blocked', 'unverifiable', 'escalate'],
    ['18a and another failed', { facts: facts({ gates: gates({ failing: [failure, broken] }) }) }, 'gates_failed', 'fix-gates', 'nudge'],
    ['18 gate timed out', { facts: facts({ gates: gates({ failing: [{ ...broken, timedOut: true }] }) }) }, 'gates_failed', 'fix-gates', 'nudge'],
    ['18 gate failed', { facts: facts({ gates: gates({ failing: [failure], due: ['test'] }) }) }, 'gates_failed', 'fix-gates', 'nudge'],
    ['19 gates due', { facts: facts({ gates: gates({ due: ['lint', 'test'] }) }) }, 'gates_due', 'run-gates', 'run-gates'],
    ['20 no upstream', { facts: facts({ git: git({ upstream: null, ahead: null }) }) }, 'needs_push', 'push', 'nudge'],
    ['20 ahead', { facts: facts({ git: git({ ahead: 1 }) }) }, 'needs_push', 'push', 'nudge'],
    ['20 remote branch gone', { facts: facts({ git: git({ ahead: null }) }) }, 'needs_push', 'push', 'nudge'],
    ['20 remote branch gone, forge not read', { facts: facts({ git: git({ ahead: null }), pr: null, prSource: 'error' }) }, 'unknown', 'facts-unknown', null],
    ['21 no forge', { facts: facts({ pr: null, prSource: 'unconfigured' }) }, 'blocked', 'unverifiable', 'escalate'],
    ['22 forge read failed', { facts: facts({ pr: null, prSource: 'error' }) }, 'unknown', 'facts-unknown', null],
    ['23 no pull request', { facts: facts({ pr: 'none' }) }, 'needs_pr', 'open-pr', 'nudge'],
    ['24 closed', { facts: facts({ pr: pr({ closed: true }) }) }, 'blocked', 'pr-closed', 'escalate'],
    ['24 closed, only pr-open wanted', { facts: facts({ pr: pr({ closed: true }) }), ...withKinds(['pr-open']) }, 'blocked', 'pr-closed', 'escalate'],
    ['25 head is not the tip', { facts: facts({ pr: pr({ head: OTHER, mergeable: 'no', ci: 'failure' }) }) }, 'ci_pending', 'wait-ci', null],
    ['26 conflict before CI', { facts: facts({ pr: pr({ mergeable: 'no', ci: 'pending' }) }) }, 'conflict', 'resolve-conflict', 'nudge'],
    ['27 CI pending', { facts: facts({ pr: pr({ ci: 'pending' }) }) }, 'ci_pending', 'wait-ci', null],
    ['27 CI not read', { facts: facts({ pr: pr({ ci: 'unknown' }) }) }, 'unknown', 'facts-unknown', null],
    ['28 CI failed', { facts: facts({ pr: pr({ ci: 'failure', ciFailing: ['build'] }) }) }, 'ci_failed', 'fix-ci', 'nudge'],
    ['29 no CI', { facts: facts({ pr: pr({ ci: 'none' }) }) }, 'blocked', 'unverifiable', 'escalate'],
    ['30 no review tool', { facts: facts({ review: null, reviewSource: 'unconfigured' }), ...withKinds(REVIEWED) }, 'blocked', 'unverifiable', 'escalate'],
    ['30 review not read', { facts: facts({ review: null, reviewSource: 'error' }), ...withKinds(REVIEWED) }, 'unknown', 'facts-unknown', null],
    ['31 no verdict', { facts: facts({ review: 'none' }), ...withKinds(REVIEWED) }, 'review_due', 'run-review', 'nudge'],
    ['31 run errored', { facts: facts({ review: review({ verdict: 'error', round: 9 }) }), ...withKinds(REVIEWED) }, 'review_due', 'run-review', 'nudge'],
    ['31 verdict for another head', { facts: facts({ review: review({ head: OTHER }) }), ...withKinds(REVIEWED) }, 'review_due', 'run-review', 'nudge'],
    ['32 findings, round 2', { facts: facts({ review: review({ verdict: 'findings', round: 2 }) }), ...withKinds(REVIEWED) }, 'review_findings', 'fix-review', 'nudge'],
    ['32 findings, round 3', { facts: facts({ review: review({ verdict: 'findings', round: 3 }) }), ...withKinds(REVIEWED) }, 'blocked', 'round-cap', 'escalate'],
    ['33 draft', { facts: facts({ pr: pr({ draft: true }) }) }, 'pr_draft', 'undraft', 'nudge'],
    ['34 ready to merge', {}, 'merge_ready', 'merge', 'nudge'],
    ['34 reviewed and ready', withKinds(REVIEWED), 'merge_ready', 'merge', 'nudge'],
    ['34 no pull request wanted', { facts: facts({ pr: 'none' }), ...withKinds(['committed', 'merged-to-base']) }, 'merge_ready', 'merge', 'nudge'],
    ['34 base distance not read', { facts: facts({ git: git({ mergedIntoBase: null }) }), ...withKinds(['merged-to-base']) }, 'unknown', 'facts-unknown', null],
    ['35 file missing', { facts: facts({ files: { 'a.md': false } }), ...withKinds([], ['a.md']) }, 'unfinished', 'continue', 'nudge'],
    ['35 file not looked at', withKinds([], ['a.md']), 'unknown', 'facts-unknown', null],
    ['36 owner acceptance', withKinds(['committed', 'owner-accepted']), 'needs_owner', 'owner-accept', null],
    ['6 merged with findings', { facts: { ...MERGED, review: review({ verdict: 'findings' }) }, ...withKinds(REVIEWED) }, 'merged', 'merged-unverified', null],
    ['6 merged without a verdict', { facts: { ...MERGED, review: 'none' }, ...withKinds(REVIEWED) }, 'merged', 'merged-unverified', null],
    ['6 merged, only merged-to-base wanted', { facts: facts({ pr: 'none', git: git({ mergedIntoBase: true }) }), ...withKinds(['committed', 'merged-to-base']) }, 'merged', 'exit-routine', 'nudge'],
    ['6 squash merged, merged-to-base wanted', { facts: MERGED, ...withKinds(['pr-merged', 'merged-to-base']) }, 'merged', 'exit-routine', 'nudge'],
    ['22a merge that does not say what it carried', { facts: facts({ git: git({ tip: OTHER, mergedIntoBase: null }), gates: gates({ tip: OTHER }), pr: pr({ merged: true }) }) }, 'unknown', 'facts-unknown', null],
    ['22a the same, remote branch gone', { facts: facts({ git: git({ tip: OTHER, ahead: null, mergedIntoBase: null }), gates: gates({ tip: OTHER }), pr: pr({ merged: true }) }) }, 'unknown', 'facts-unknown', null],
    ['24a targets a stack parent', { facts: facts({ pr: pr({ base: 'parent' }) }) }, 'blocked', 'pr-base-mismatch', 'escalate'],
    ['24a merged into a stack parent', { facts: facts({ pr: pr({ base: 'parent', merged: true, closed: true }), git: git({ ahead: null }) }) }, 'blocked', 'pr-base-mismatch', 'escalate'],
    ['31 clean delta without its whole rounds', { facts: facts({ review: review({ scope: 'delta', basis: 'delta-unanchored', round: 0 }) }), ...withKinds(REVIEWED) }, 'review_due', 'run-review', 'nudge'],
    ['34 clean delta after three whole rounds', { facts: facts({ review: review({ scope: 'delta', basis: 'delta-chain', round: 3 }) }), ...withKinds(REVIEWED) }, 'merge_ready', 'merge', 'nudge'],
    ['33a not known whether it can be merged', { facts: facts({ pr: pr({ mergeable: 'unknown' }) }) }, 'ci_pending', 'wait-ci', null],
    ['33a conflict not confirmed', { facts: facts({ pr: pr({ mergeable: 'unknown', conflictSuspected: true }) }) }, 'ci_pending', 'wait-ci', null],
    ['33 draft before 33a', { facts: facts({ pr: pr({ draft: true, mergeable: 'unknown' }) }) }, 'pr_draft', 'undraft', 'nudge'],
    ['17 a run in progress, nothing listed as due', { facts: facts({ gates: gates({ running: true, failing: [failure] }) }) }, 'gates_running', 'gates-running', null],
    ['26 not known whether it conflicts', { facts: facts({ pr: pr({ mergeable: 'unknown', ci: 'failure' }) }) }, 'ci_failed', 'fix-ci', 'nudge'],
    ['32 review past the last round', { facts: facts({ review: review({ verdict: 'findings', round: 4 }) }), ...withKinds(REVIEWED) }, 'blocked', 'round-cap', 'escalate'],
    ['35 one of two files missing', { facts: facts({ files: { 'a.md': true, 'b.md': false } }), ...withKinds([], ['a.md', 'b.md']) }, 'unfinished', 'continue', 'nudge'],
    ['35 one file missing, one not looked at', { facts: facts({ files: { 'b.md': false } }), ...withKinds([], ['a.md', 'b.md']) }, 'unfinished', 'continue', 'nudge'],
    ['34 the base did not resolve', { facts: facts({ git: git({ base: 'main', baseRef: null, mergedIntoBase: null }) }), ...withKinds(['merged-to-base']) }, 'blocked', 'unverifiable', 'escalate']
  ]
  for (const [name, input, state, rule, action] of rows) {
    it(name, () => {
      const { decision, record } = decide(input)
      assert.deepEqual([decision.state, decision.rule, decision.actions[0]?.kind ?? null], [state, rule, action])
      assert.ok(decision.actions.length <= 1)
      assert.ok(decision.reason.endsWith('.'), decision.reason)
      assert.deepEqual([record.state, record.rule, record.reason, record.next], [decision.state, decision.rule, decision.reason, decision.next])
      if (action === 'nudge' || action === 'run-gates') assert.ok(decision.next)
    })
  }

  it('skips a rule whose criterion the work does not have', () => {
    const red = facts({ git: git({ dirty: 1, ahead: 1 }), gates: null, pr: pr({ head: TIP, ci: 'failure' }) })
    assert.equal(decide({ facts: red, ...withKinds(['pr-merged']) }).decision.state, 'merge_ready')
  })

  it('passes gates-pass on receipts that exist, also with gate runs off', () => {
    assert.equal(decide({ settings: settings({ runGates: false }), ...withKinds(REVIEWED) }).decision.state, 'merge_ready')
  })

  it('names the gates and the tip to run', () => {
    const [action] = decide({ facts: facts({ gates: gates({ due: ['lint', 'test'] }) }) }).decision.actions
    assert.deepEqual(action, { kind: 'run-gates', rule: 'run-gates', gates: ['lint', 'test'], tip: TIP })
  })

  it('says why a gate could not be run, on one quoted line', () => {
    const { decision, record } = decide({ facts: facts({ gates: gates({ failing: [broken] }) }) })
    assert.equal(decision.reason, 'Gate "scan" could not be run on aaaaaaaaaaaa: "spawn scan \\"x\\" ENOENT".')
    assert.deepEqual([decision.next, decision.alarms.map((a) => a.kind)], ['fix the gate command or the machine', ['gate-broken']])
    assert.deepEqual(record.failedGateTips, [], 'no fix round')
    assert.deepEqual(decide({ facts: facts({ gates: gates({ failing: [failure, broken] }) }) }).record.failedGateTips, [TIP])
  })

  it('runs a broken gate again on its own schedule, beside a gate that failed', () => {
    const plan = (over: Partial<GatesFact>, g: Partial<GitFact> = {}) => decide({ facts: facts({ git: git(g), gates: gates(over) }) }).decision
    const waits = plan({ failing: [failure, broken] })
    assert.deepEqual([waits.rule, waits.alarms], ['fix-gates', []])
    const [action] = waits.actions
    assert.ok(action.kind === 'nudge')
    assert.doesNotMatch(/Do this now: .*/.exec(action.body)?.[0] ?? '', /"scan"/, 'the worker is not asked to fix a gate that did not start')
    const retry = plan({ failing: [failure], due: ['scan', 'test'], retryDue: ['scan'] })
    assert.deepEqual(retry.actions, [{ kind: 'run-gates', rule: 'run-gates', gates: ['scan'], tip: TIP }])
    assert.equal(plan({ failing: [failure], due: ['scan'], retryDue: ['scan'] }, { dirty: 1 }).rule, 'commit', 'gates need a clean tree')
    const both = plan({ failing: [{ ...broken, id: 'audit' }], due: ['scan'], retryDue: ['scan'] })
    assert.deepEqual(both.actions, [{ kind: 'run-gates', rule: 'run-gates', gates: ['scan'], tip: TIP }])
  })

  it('never starts a guard without a merge base, and says what it waits for', () => {
    const plan = { due: ['guards'], noMergeBase: ['guards'] }
    const f = facts({ gates: gates(plan) })
    const { decision, record } = decide({ facts: f })
    assert.deepEqual([decision.state, decision.actions, decision.reason], ['gates_due', [], 'Gate "guards" waits: the merge base with the base branch is not known.'])
    assert.deepEqual(decide({ record, facts: f, now: NOW + 120 * MIN }).decision.alarms.map((a) => a.kind), ['stall'])
    const more = decide({ facts: facts({ gates: gates({ ...plan, due: ['lint', 'guards'] }) }) }).decision.actions
    assert.deepEqual(more, [{ kind: 'run-gates', rule: 'run-gates', gates: ['lint'], tip: TIP }])
    const failedToo = decide({ facts: facts({ gates: gates({ ...plan, retryDue: ['guards'], failing: [failure] }) }) }).decision
    assert.equal(failedToo.rule, 'fix-gates')
  })

  it('sets the alarm that goes with a criterion nothing can check', () => {
    const kinds = (f: Partial<SessionFacts>): string[] => decide({ facts: facts(f) }).decision.alarms.map((a) => a.kind)
    assert.deepEqual(kinds({ gates: gates({ configured: false }) }), ['no-gates'])
    assert.deepEqual(kinds({ gates: gates({ approved: false }) }), ['gates-unapproved'])
    assert.deepEqual(kinds({ pr: null, prSource: 'unconfigured' }), ['criterion-unverifiable'])
  })
})

describe('a tree that may have changed', () => {
  const UNSURE = '"big.bin" may have changed'
  const unsure = git({ dirty: 1, treeUnknown: UNSURE })
  const merged = pr({ merged: true, closed: true })
  const cases: Array<[string, Partial<DecideInput>]> = [
    ['nothing else to do', { facts: facts({ git: unsure }) }],
    ['commits to push', { facts: facts({ git: { ...unsure, ahead: 2 } }) }],
    ['gates that are due', { facts: facts({ git: unsure, gates: gates({ due: ['lint'] }) }) }],
    ['advisory gates that are due', { facts: facts({ git: unsure, gates: gates({ advisoryDue: ['lint'] }) }) }],
    ['a failed gate', { facts: facts({ git: unsure, gates: gates({ failing: [failure] }) }) }],
    ['a turn that was cut off', { facts: facts({ git: unsure, session: session({ lastTurnOutcome: 'failure' }) }) }],
    ['work that is merged', { facts: facts({ git: unsure, pr: merged }) }],
    ['merged work that need not be committed', { facts: facts({ git: unsure, pr: merged }), ...withKinds(['pr-merged']) }],
    ['criteria without the commit', { facts: facts({ git: { ...unsure, ahead: 2 } }), ...withKinds(['pushed', 'pr-merged']) }]
  ]
  for (const [name, input] of cases) {
    it(`gets no message and no gate run, with the reason: ${name}`, () => {
      const { decision } = decide(input)
      assert.deepEqual([decision.state, decision.rule, decision.actions], ['unknown', 'facts-unknown', []])
      assert.ok(decision.reason.includes(UNSURE), decision.reason)
    })
  }

  it('still shows what the session itself waits for, and a session that is gone', () => {
    assert.equal(decide({ facts: facts({ git: unsure, session: session({ permissionWait: true }) }) }).decision.rule, 'permission-wait')
    assert.equal(decide({ facts: facts({ git: unsure, session: session({ status: 'working' }) }) }).decision.rule, 'working')
    assert.equal(decide({ facts: facts({ git: unsure, session: session({ present: false }) }) }).decision.rule, 'session-lost')
  })

  it('stays unknown on merged work whose session asks something in its last message', () => {
    const say = (lastMessage: string, over: Partial<GitFact> = {}) => decide({ facts: facts({ git: { ...unsure, ...over }, pr: merged, session: session({ lastMessage }) }) }).decision
    for (const text of ['Merged. Want me to clean up?', 'Which name do you prefer?']) assert.deepEqual([say(text).state, say(text).rule], ['unknown', 'facts-unknown'], text)
    assert.equal(say('BLOCKED: no access').rule, 'agent-blocked')
    assert.equal(decide({ facts: { ...MERGED, session: session({ lastMessage: 'Which name do you prefer?' }) } }).decision.rule, 'asked-owner')
  })

  it('is other facts than a tree known to be changed', () => {
    const key = (over: Partial<GitFact>): string => computeFactsKey('unknown', facts({ git: git({ dirty: 1, ...over }) }))
    assert.notEqual(key({ treeUnknown: UNSURE }), key({}))
    assert.equal(key({ treeUnknown: UNSURE }), key({ treeUnknown: 'another file' }), 'one more file is no news')
  })
})

describe('after the merge', () => {
  const gone = { upstream: 'origin/fix-x', ahead: null }
  const mergedPr = pr({ merged: true, closed: true })
  it('is merged when the remote branch is gone or the merge was a squash', () => {
    for (const g of [git(gone), git({ upstream: null, ahead: null }), git({ mergedIntoBase: false }), git({ ...gone, mergedIntoBase: true, tip: OTHER })]) {
      assert.equal(decide({ facts: facts({ git: g, pr: mergedPr, gates: null }) }).decision.state, 'merged')
    }
  })

  it('takes later commits through gates and push to a new pull request', () => {
    const late = (g: Partial<GitFact>, plan: Partial<GatesFact> = {}) =>
      decide({ facts: facts({ git: git({ tip: OTHER, ...g }), gates: gates({ tip: OTHER, ...plan }), pr: mergedPr }) }).decision
    assert.equal(late({ dirty: 1 }).state, 'needs_commit')
    assert.equal(late({ ahead: 1 }, { due: ['lint'] }).state, 'gates_due')
    assert.equal(late({ ahead: 1 }).state, 'needs_push')
    assert.equal(late(gone).state, 'needs_push')
    const open = late({})
    assert.deepEqual([open.state, open.rule], ['needs_pr', 'open-pr'])
    assert.match(open.reason, /PR #7 is merged and lacks commits of this branch/)
    const [action] = open.actions
    assert.ok(action.kind === 'nudge')
    assert.match(action.body, /Do this now: PR #7 is already merged.*open a new pull request/)
  })
})

describe('bases and merges', () => {
  const RELEASE: ProjectPolicy = { base: 'release', gates: [] }

  it('never calls the work merged into a base that was not compared', () => {
    const wrong = facts({ pr: 'none', git: git({ base: 'main', baseRef: 'origin/main', mergedIntoBase: true }) })
    const { decision } = decide({ facts: { ...wrong, git: git({ dirty: 1, base: 'release', baseRef: null, mergedIntoBase: null, aheadOfBase: null }) }, policy: RELEASE, ...withKinds(['merged-to-base']) })
    assert.deepEqual([decision.state, decision.rule], ['blocked', 'unverifiable'])
    assert.match(decision.reason, /"release"/)
    const other = decide({ facts: { ...wrong, git: { ...wrong.git!, dirty: 1 } }, policy: RELEASE, ...withKinds(['merged-to-base']) }).decision
    assert.deepEqual([other.state, other.criteria[0].status], ['blocked', 'unknown'])
    assert.doesNotMatch(JSON.stringify(other), /the tip is in/)
  })

  it('follows a changed base in the approved rules, with the default criteria only', () => {
    const first = decide()
    const now = facts({ pr: 'none', git: git({ base: 'release', baseRef: 'origin/release' }) })
    const { record, decision } = decide({ record: first.record, facts: now, policy: { ...POLICY, base: 'release' } })
    assert.deepEqual([record.work?.base, record.work?.rev], ['release', 1])
    const [action] = decision.actions
    assert.ok(action.kind === 'nudge')
    assert.match(action.body, /open a pull request for this branch into "release"/)
    const kept = decide({ record, facts: { ...now, git: git({ base: null, baseRef: null }) } }).record
    assert.equal(kept.work?.base, 'release', 'an unresolved base replaces nothing')
    const own = decide(withKinds(['committed', 'pr-merged'])).record
    assert.equal(decide({ record: own, facts: now, policy: { ...POLICY, base: 'release' } }).record.work?.base, 'main')
  })

  it('shows a pull request into a stack parent as such, open or merged', () => {
    for (const over of [{}, { merged: true, closed: true }, { ci: 'failure' as const }, { mergeable: 'no' as const }]) {
      const { decision } = decide({ facts: facts({ pr: pr({ base: 'parent', ...over }) }) })
      assert.equal(decision.rule, 'pr-base-mismatch')
      assert.match(decision.reason, /PR #7 .*"parent".*"main"/)
      assert.deepEqual(decision.alarms.map((a) => a.kind), ['pr-base-mismatch'])
    }
  })

  it('does not tell of one again when the forge works out whether it conflicts', () => {
    const into = (mergeable: 'yes' | 'no' | 'unknown') => facts({ pr: pr({ base: 'parent', mergeable }) })
    const first = decide({ facts: into('unknown') })
    assert.deepEqual(first.decision.actions.map((a) => a.kind), ['escalate'])
    const later = (['no', 'yes', 'no'] as const).reduce((before, mergeable, i) => {
      const now = decide({ record: before.record, facts: into(mergeable), now: NOW + (i + 1) * MIN })
      assert.deepEqual([now.decision.rule, now.decision.actions, now.decision.alarms, now.decision.factsKey], ['pr-base-mismatch', [], [], first.decision.factsKey], mergeable)
      return now
    }, first)
    const moved = decide({ record: later.record, facts: facts({ pr: pr({ base: 'release' }) }), now: NOW + 5 * MIN })
    assert.deepEqual(moved.decision.actions.map((a) => a.kind), ['escalate'], 'another wrong base is news')
  })

  it('says why it waits for the merge check, and lists a wait that lasts', () => {
    const suspected = facts({ pr: pr({ mergeable: 'unknown', conflictSuspected: true }) })
    const first = decide({ facts: suspected })
    assert.match(first.decision.reason, /conflict.*not confirmed/)
    assert.match(decide({ facts: facts({ pr: pr({ mergeable: 'unknown' }) }) }).decision.reason, /not said whether PR #7 can be merged/)
    assert.deepEqual(decide({ record: first.record, facts: suspected, now: NOW + 120 * MIN }).decision.alarms.map((a) => a.kind), ['stall'])
  })

  it('tells once that work was merged without its checks, and lists the session', () => {
    const f = { ...MERGED, pr: pr({ merged: true, closed: true, ci: 'failure' }), gates: gates({ failing: [broken] }) }
    const first = decide({ facts: f })
    assert.deepEqual([first.decision.state, first.decision.actions[0]?.kind, first.decision.unverified], ['merged', undefined, ['gates-pass', 'ci-green']])
    assert.deepEqual(first.decision.alarms, [{ kind: 'merged-unverified', detail: 'PR #7 was merged without gates-pass, ci-green' }])
    const row = sessionView(first.record)
    assert.deepEqual(row.unverified, ['gates-pass', 'ci-green'])
    assert.equal(needsDecision(row, { now: NOW, stallMinutes: 120 }), true)
    assert.match(driverNote([row], { now: NOW, stallMinutes: 120 }), /> merged without: gates-pass, ci-green/)
    const next = decide({ record: first.record, facts: { ...f, git: git({ upstream: null, ahead: null }) } }).decision
    assert.deepEqual([next.alarms, next.unverified], [[], ['gates-pass', 'ci-green']])
    const clean = decide({ facts: MERGED })
    assert.deepEqual([clean.decision.unverified, clean.decision.alarms, 'unverified' in clean.record], [undefined, [], false])
  })

  it('starts nothing for the checks of merged work', () => {
    const { decision } = decide({ facts: { ...MERGED, gates: gates({ due: ['lint'] }) }, ...withKinds(['gates-pass', 'pr-merged', 'owner-accepted']) })
    assert.deepEqual([decision.state, decision.actions, decision.unverified], ['needs_owner', [], ['gates-pass']])
  })
})

describe('finished work whose session waits for a person', () => {
  const DELIVERED = { files: { 'a.md': true } }
  const own = withKinds(['committed'], ['a.md'])
  const run = (over: Partial<SessionFacts>, record: DriverRecord | null = null, now = NOW) => decide({ facts: facts({ ...DELIVERED, ...over }), record, now, ...(record ? {} : own) })
  const cases: Array<[string, Partial<SessionFacts>, WorkState, RuleId]> = [
    ['a permission prompt', { session: session({ permissionWait: true }) }, 'needs_owner', 'permission-wait'],
    ['an open owner question', { holds: holds({ ownerQuestionOpen: true }) }, 'needs_owner', 'owner-question'],
    ['a blocker in the last message', { session: session({ lastMessage: 'BLOCKED: no access' }) }, 'blocked', 'agent-blocked'],
    ['the status blocked', { session: session({ status: 'blocked' }) }, 'blocked', 'agent-blocked'],
    ['a running turn', { session: session({ status: 'working' }) }, 'working', 'working'],
    ['nothing', {}, 'done', 'done'],
    ['a question in the last message', { session: session({ lastMessage: 'Want me to do more?' }) }, 'done', 'done'],
    ['a turn that was cut off', { session: session({ lastTurnOutcome: 'failure' }) }, 'done', 'done'],
    ['a prompt of a session that is gone', { session: session({ present: false, permissionWait: true }) }, 'done', 'done'],
    ['a turn of a session that cannot be reached', { session: session({ reachable: false, status: 'working' }) }, 'done', 'done']
  ]
  for (const [name, over, state, rule] of cases) {
    it(`shows ${name}`, () => {
      const { decision } = run(over)
      assert.deepEqual([decision.state, decision.rule, decision.actions.map((a) => a.kind)], [state, rule, state === 'blocked' ? ['escalate'] : []])
    })
  }

  it('takes only the line the driver asks for as a blocker', () => {
    const LOOSE = 'This was blocked on the missing token earlier; everything is pushed now.'
    const said = (lastMessage: string, input: Partial<DecideInput> = {}) => decide({ facts: facts({ ...DELIVERED, session: session({ lastMessage }) }), ...own, ...input }).decision
    for (const text of [LOOSE, 'Blocker: the token, which is there now.', 'BLOCKED: none']) assert.deepEqual([said(text).state, said(text).actions], ['done', []], text)
    assert.equal(said('**BLOCKED:** no access').rule, 'agent-blocked')
    assert.equal(said(LOOSE, { facts: facts({ session: session({ status: 'blocked', lastMessage: LOOSE }) }), ...withKinds(['committed']) }).rule, 'agent-blocked', 'the status is no text')
    const merged = (lastMessage: string) => decide({ facts: { ...MERGED, session: session({ lastMessage }) } }).decision
    assert.equal(merged(LOOSE).rule, 'exit-routine')
    assert.equal(merged(`${LOOSE} Which name do you prefer?`).rule, 'asked-owner', 'a question beside it still holds the exit routine')
    assert.equal(merged('BLOCKED: no access').rule, 'agent-blocked')
    const open = decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage: LOOSE }) }) }).decision
    assert.equal(open.rule, 'agent-blocked', 'unfinished work is judged as before')
  })

  it('is done when it goes away after a merge that was read without its CI, in an outage', () => {
    const silent = { pr: null, prSource: 'error' as const }
    const merge = pr({ merged: true, closed: true, ci: 'unknown', ciSource: 'error' })
    const kinds = withKinds(['committed', 'pushed', 'pr-open', 'pr-merged'])
    const passes: SessionFacts[] = [facts(), facts(silent), facts({ pr: merge, holds: holds({ ownerQuestionOpen: true }) })]
    const record = passes.reduce<DriverRecord | null>((before, f, i) => decide({ facts: f, record: before, now: NOW + i * MIN, ...kinds }).record, null)
    assert.deepEqual([record?.state, record?.rule], ['needs_owner', 'owner-question'])
    const gone = decide({ record, facts: facts({ ...silent, git: null, gates: null, worktreeGone: true, session: session({ present: false, reachable: false }) }), now: NOW + 3 * MIN }).decision
    assert.deepEqual([gone.state, gone.rule], ['done', 'done'])
  })

  it('is done again when the session and its worktree go away, whatever it showed last', () => {
    for (const [name, over, state] of cases) {
      const before = run(over).record
      assert.equal(before.state, state)
      const gone = run({ git: null, gates: null, files: {}, worktreeGone: true, session: session({ present: false, reachable: false }) }, before, NOW + MIN).decision
      assert.deepEqual([gone.state, gone.rule], ['done', 'done'], name)
    }
    const inReview = withKinds(['committed', 'pr-open'])
    for (const [name, over, state] of cases.slice(0, 5)) {
      const silent = { pr: null, prSource: 'error' as const }
      const before = [over, { ...over, ...silent }, { ...over, ...silent }].reduce<DriverRecord | null>((record, facts_, i) => decide({ facts: facts(facts_), record, now: NOW + i * MIN, ...inReview }).record, null)
      assert.equal(before?.state, state, name)
      const gone = run({ ...silent, git: null, gates: null, worktreeGone: true, session: session({ present: false, reachable: false }) }, before, NOW + 3 * MIN).decision
      assert.equal(gone.state, 'done', `${name}, while the forge did not answer`)
    }
    const open = decide({ facts: facts({ session: session({ status: 'working' }) }) }).record
    const lost = run({ git: null, gates: null, worktreeGone: true, session: session({ present: false, reachable: false }) }, open, NOW + MIN).decision
    assert.equal(lost.state, 'unknown', 'work that was not finished is not done')
  })
})

describe('work merged without its checks', () => {
  const red = { ...MERGED, pr: pr({ merged: true, closed: true, ci: 'failure' }) }
  const noMerge = withKinds(['committed', 'pr-open', 'ci-green'])

  it('waits for the owner also when no criterion asks for the merge', () => {
    const { decision, record } = decide({ facts: red, ...noMerge })
    assert.deepEqual([decision.state, decision.rule, decision.actions], ['merged', 'merged-unverified', []])
    assert.equal(needsDecision(sessionView(record), { now: NOW, stallMinutes: 120 }), true)
    assert.equal(decide({ facts: { ...red, session: session({ present: false }) }, ...noMerge }).decision.state, 'done')
  })

  it('waits for the owner on the next branch, whose work is finished without a merge', () => {
    const first = decide({ facts: red }).record
    const { decision } = decide({ record: first, facts: facts({ git: git({ branch: 'fix-y' }), pr: 'none' }), ...withKinds(['committed']) })
    assert.deepEqual([decision.state, decision.rule], ['merged', 'merged-unverified'])
  })

  it('is not hidden by a question in the last message, and is by a prompt', () => {
    for (const kinds of [{}, noMerge]) {
      const said = (over: Partial<SessionFact>) => decide({ facts: { ...red, session: session(over) }, ...kinds }).decision.rule
      assert.equal(said({ lastMessage: 'Should I merge?' }), 'merged-unverified')
      assert.equal(said({ lastMessage: 'Which one do you prefer?' }), 'merged-unverified')
      assert.equal(said({ lastMessage: 'BLOCKED: no access' }), 'agent-blocked')
      assert.equal(said({ permissionWait: true }), 'permission-wait')
    }
    const clean = decide({ facts: { ...MERGED, session: session({ lastMessage: 'Which one do you prefer?' }) } }).decision
    assert.equal(clean.rule, 'asked-owner', 'the exit routine still waits for the answer')
  })
})

describe('a file and the acceptance by the owner before the merge', () => {
  const EXISTS = { 'a.md': true }
  const LANDS: Array<[string, CriterionKind[], Partial<SessionFacts>, WorkState]> = [
    ['pr-merged', ['committed', 'pushed', 'pr-open', 'ci-green', 'owner-accepted', 'pr-merged'], {}, 'merge_ready'],
    ['merged-to-base', ['committed', 'owner-accepted', 'merged-to-base'], { pr: 'none' }, 'merge_ready'],
    ['pr-merged, not known whether it can be merged', ['pr-open', 'owner-accepted', 'pr-merged'], { pr: pr({ mergeable: 'unknown' }) }, 'ci_pending']
  ]
  for (const [name, kinds, over, next] of LANDS) {
    it(`come before it: ${name}`, () => {
      const own = withKinds(kinds, ['a.md'])
      const run = (files: SessionFacts['files'], record: DriverRecord | null = null) => decide({ facts: facts({ ...over, files }), record, ...(record ? {} : own) })
      const missing = run({ 'a.md': false }).decision
      assert.deepEqual([missing.state, missing.rule, missing.actions[0]?.kind], ['unfinished', 'continue', 'nudge'])
      const unread = run({}).decision
      assert.deepEqual([unread.state, unread.rule, unread.actions], ['unknown', 'facts-unknown', []])
      const there = run(EXISTS)
      assert.deepEqual([there.decision.state, there.decision.rule, there.decision.actions], ['needs_owner', 'owner-accept', []])
      const accepted = run(EXISTS, withOwnerAccepted(there.record, NOW)).decision
      assert.equal(accepted.state, next, accepted.reason)
    })
  }

  it('keep an offer to merge with the owner', () => {
    const { decision } = decide({ facts: facts({ files: { 'a.md': false }, session: session({ lastMessage: 'Should I merge?' }) }), ...withKinds(['pr-merged'], ['a.md']) })
    assert.deepEqual([decision.state, decision.actions], ['needs_owner', []])
  })

  it('are judged after a merge as before', () => {
    const merged = (files: SessionFacts['files'], kinds: CriterionKind[]) => decide({ facts: { ...MERGED, files }, ...withKinds(kinds, ['a.md']) }).decision
    assert.equal(merged(EXISTS, ['pr-merged', 'owner-accepted']).rule, 'owner-accept')
    assert.equal(merged({ 'a.md': false }, ['pr-merged', 'owner-accepted']).rule, 'continue')
    assert.equal(merged(EXISTS, ['pr-merged']).rule, 'exit-routine')
  })

  it('are checked once the pull request needs nothing more', () => {
    const { decision } = decide({ facts: facts({ pr: pr({ ci: 'failure' }), files: { 'a.md': false } }), ...withKinds(['ci-green', 'pr-merged'], ['a.md']) })
    assert.equal(decision.rule, 'fix-ci')
  })
})

describe('work item', () => {
  it('keeps the work item while the branch stays the same', () => {
    const first = decide().record
    assert.deepEqual(decide({ record: first, now: NOW + MIN }).record.work, first.work)
  })

  it('follows the rules and settings with default criteria, and keeps the rest of the work item', () => {
    const first = { ...decide().record, failedCiHeads: [OTHER], escalated: ['x'] }
    const policy: ProjectPolicy = { ...POLICY, criteria: ['committed', 'pushed', 'pr-open'] }
    const { record, decision } = decide({ record: first, now: NOW + MIN, policy })
    assert.deepEqual(termsOf(record.work), { ...termsOf(first.work), criteria: buildCriteria(['committed', 'pushed', 'pr-open']), rev: 1 })
    assert.deepEqual([decision.state, record.failedCiHeads, record.escalated], ['done', [OTHER], []])
    const off = decide({ record: first, settings: settings({ runGates: false }) }).record
    assert.ok(!off.work?.criteria.some((c) => c.kind === 'gates-pass'))
    const dropped = decide({ record: first, policy: { ...POLICY, criteria: [] } })
    assert.deepEqual([dropped.record.work, dropped.decision.rule, dropped.decision.criteria], [first.work, 'no-work', []])
  })

  it('keeps the work of a session that is gone while no default criteria can be used', () => {
    const { record } = decide()
    const none = settings({ defaultCriteria: [] })
    const later = decide({ record, settings: none, policy: null, facts: facts({ git: git({ dirty: 1 }), session: session({ present: false, reachable: false }) }) })
    assert.deepEqual([later.record.work?.criteria, later.decision.state], [record.work?.criteria, 'session_lost'])
  })

  it('keeps the work of a live session undriven while no default criteria can be used, and drives it again after', () => {
    const none = settings({ defaultCriteria: [] })
    const messy = facts({ git: git({ dirty: 1 }) })
    const cap = { rule: 'fix-ci' as const, tip: TIP, reason: 'CI failed.', at: NOW }
    const before = { ...decide({ policy: null, facts: messy }).record, failedCiHeads: [OTHER], roundCap: cap }
    const off = decide({ record: before, settings: none, policy: null, facts: messy })
    assert.deepEqual([off.decision.state, off.decision.rule, off.decision.actions, off.decision.alarms], ['unmanaged', 'no-work', [], []])
    assert.match(off.decision.reason, /^The work on "fix-x" is not driven: .*criteria/)
    assert.deepEqual([off.record.work, off.record.pastWork, off.record.failedCiHeads, off.record.roundCap], [before.work, undefined, [OTHER], cap])
    const on = decide({ record: off.record, policy: null, facts: messy })
    assert.deepEqual([on.record.work, on.record.failedCiHeads, on.record.roundCap?.rule], [before.work, [OTHER], 'fix-ci'])
  })

  it('takes earlier work up again undriven, with its counts, when the session comes back to it meanwhile', () => {
    const none = settings({ defaultCriteria: [] })
    const elsewhere = facts({ git: git({ branch: '', tip: OTHER }) })
    const first = { ...decide({ policy: null }).record, failedCiHeads: [OTHER] }
    const past = { ...first, work: null, failedCiHeads: [], pastWork: [{ work: first.work!, failedGateTips: [], failedCiHeads: [OTHER], leftAt: NOW }] }
    const away = decide({ record: past, settings: none, policy: null, facts: elsewhere }).record
    const back = decide({ record: away, settings: none, policy: null }).record
    assert.deepEqual([back.work, back.failedCiHeads, back.pastWork], [first.work, [OTHER], undefined])
  })

  it('leaves a session alone while another one in the worktree carries the work', () => {
    const messy = facts({ git: git({ dirty: 1 }) })
    const before = { ...decide({ facts: MERGED }).record, failedCiHeads: [OTHER] }
    const shadowed = decide({ record: before, facts: messy, shadowedBy: `lead\n${'x'.repeat(200)}` })
    const { decision, record } = shadowed
    assert.deepEqual([decision.state, decision.rule, decision.next, decision.actions, decision.alarms, decision.criteria], ['unmanaged', 'no-work', null, [], [], []])
    assert.match(decision.reason, /^Another session in this worktree carries the work: "lead\\nx+\.\.\."\.$/)
    assert.ok(decision.reason.length < 140)
    assert.deepEqual([record.work, record.escalated, record.failedCiHeads], [null, [], []])
    const later = decide({ record, facts: messy })
    assert.deepEqual([later.record.work?.branch, later.decision.state, later.decision.actions[0]?.kind], ['fix-x', 'needs_commit', 'nudge'])
  })

  it('checks the role before, and git after, the session that carries the work', () => {
    assert.equal(decide({ shadowedBy: 'lead', facts: facts({ role: role({ supervisor: true }) }) }).decision.rule, 'role')
    assert.equal(decide({ shadowedBy: 'lead', facts: facts({ git: null }) }).decision.rule, 'no-work')
  })

  it('never changes criteria the owner set for the work', () => {
    const own = decide(withKinds(['committed', 'pr-merged'])).record
    assert.deepEqual(decide({ record: own, policy: { ...POLICY, criteria: ['committed'] } }).record.work, own.work)
  })

  it('starts rounds and escalations again on another branch, and keeps the nudge history', () => {
    const sent: NudgeRecord = { at: NOW, rule: 'push', factsKey: 'k', result: 'sent' }
    const before: DriverRecord = {
      ...recordNudge(decide().record, sent),
      state: 'done',
      failedGateTips: [OTHER],
      failedCiHeads: [OTHER],
      escalated: ['x'],
      interruptedAt: 5
    }
    const { record, decision } = decide({ record: before, facts: facts({ git: git({ branch: 'fix-y', dirty: 1 }) }) })
    assert.equal(record.work?.branch, 'fix-y')
    assert.deepEqual([record.failedGateTips, record.failedCiHeads, record.escalated, record.interruptedAt], [[], [], [], undefined])
    assert.deepEqual(record.nudges, [sent])
    assert.deepEqual(decision.alarms, [], 'new work on another branch is not reopened work')
  })

  it('keeps the owner criteria through a detached HEAD and a failed git read', () => {
    const first = decide(withKinds(['committed'])).record
    const detached = decide({ record: first, facts: facts({ git: git({ branch: '' }) }) })
    assert.equal(detached.decision.rule, 'no-work')
    const unread = decide({ record: detached.record, facts: facts({ git: null }) }).record
    assert.deepEqual(unread.work, first.work)
    assert.equal(decide({ record: unread }).decision.state, 'done')
  })

  it('uses owner criteria on a branch with no commit yet, and refuses broken ones', () => {
    const bare = facts({ git: git({ aheadOfBase: 0 }), files: { 'a.md': false } })
    const { record } = decide({ facts: bare, ...withKinds([], ['a.md']) })
    assert.equal(record.work?.source, 'owner')
    const broken = decide({ facts: bare, ...withKinds([], ['../a.md']) }).decision
    assert.equal(broken.rule, 'no-work')
    assert.match(broken.reason, /criteria the owner set/)
  })
})

describe('guards', () => {
  const dirty = (over: Partial<SessionFact> = {}): SessionFacts => facts({ git: git({ dirty: 1 }), session: session(over) })
  const due = facts({ gates: gates({ due: ['lint'] }) })
  const pending = withIntent(decide().record, { action: 'nudge', rule: 'commit', factsKey: 'k', requestKey: 'r', startedAt: NOW })
  const rows: Array<[string, Partial<DecideInput>, RegExp]> = [
    ['1 observe mode', { settings: settings({ mode: 'observe' }) }, /observe mode/],
    ['1 mode off', { settings: settings({ mode: 'off' }) }, /off/],
    ['1 project not listed', { settings: settings({ actProjects: new Set() }) }, /project "example"/],
    ['2 idle 9 minutes', { facts: dirty({ statusSince: NOW - 10 * MIN + 1 }) }, /idle for 9 of 10 minutes/],
    ['2 status unknown', { facts: dirty({ status: 'unknown' }) }, /not idle/],
    ['3 owner draft', { facts: dirty({ ownerDraft: true }) }, /unsent text/],
    ['4 unconfirmed action', { record: pending }, /not confirmed/]
  ]
  for (const [name, input, why] of rows) {
    it(`${name} holds a nudge and keeps the step`, () => {
      const { decision, record } = decide({ facts: dirty(), ...input })
      assert.equal(decision.state, 'needs_commit')
      assert.deepEqual(decision.actions, [])
      assert.match(decision.held ?? '', why)
      assert.equal(record.held, decision.held)
      assert.equal(decision.next, 'commit the changes')
    })
  }
  for (const [name, input, why] of rows.filter(([n]) => !n.startsWith('2') && !n.startsWith('3'))) {
    it(`${name} holds a gate run`, () => {
      const { decision } = decide({ ...input, facts: due })
      assert.deepEqual([decision.state, decision.actions.length], ['gates_due', 0])
      assert.match(decision.held ?? '', why)
    })
  }

  it('asks for no merge and no exit routine over a tree that is not clean, whatever the criteria say', () => {
    const noCommit = withKinds(['pr-merged'])
    const merged = MERGED.pr
    const run = (tree: Partial<GitFact>, over: Partial<SessionFacts> = {}, by = settings()) => decide({ facts: facts({ git: git(tree), ...over }), settings: by, ...noCommit })
    for (const by of [settings(), settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules })]) {
      const mergesOn = !by.disabledRules?.has('merge')
      for (const tree of [{ dirty: 3 }, { untracked: 1 }]) {
        const ready = run(tree, {}, by).decision
        assert.deepEqual([ready.state, ready.rule, ready.actions], ['merge_ready', 'merge', []])
        assert.deepEqual(ready.guards, mergesOn ? ['tree-not-clean'] : ['rule-off', 'tree-not-clean'])
        const { decision, record } = run(tree, { pr: merged }, by)
        assert.deepEqual([decision.state, decision.rule, decision.actions, decision.guards], ['merged', 'exit-routine', [], ['tree-not-clean']])
        assert.match(record.held ?? '', /worktree is not clean/)
        const cutOff = run(tree, { session: session({ lastTurnOutcome: 'failure' }) }, by).decision
        assert.deepEqual([cutOff.rule, cutOff.actions, cutOff.guards?.at(-1)], ['interrupted', [], 'tree-not-clean'], 'that message names the merge as the step after it')
      }
      for (const over of [{}, { pr: merged }]) assert.deepEqual(run({ treeUnknown: '"big.bin" may have changed' }, over, by).decision.actions, [])
      assert.equal(run({}, { pr: merged }, by).decision.actions[0]?.kind, 'nudge')
      assert.equal(run({}, {}, by).decision.actions.length, mergesOn ? 1 : 0)
    }
    assert.equal(run({ dirty: 1, ahead: 1 }, { session: session({ lastMessage: 'Shall I merge?' }) }).decision.actions.length, 0)
  })

  /** Passes that send what is due: the rules of the messages and what each asked for. */
  const sendAll = (passes: readonly SessionFacts[], minutes: number, input: Partial<DecideInput>) =>
    passes.reduce<{ record: DriverRecord | null; sent: string[]; rule?: RuleId }>(({ record, sent }, f, i) => {
      const now = NOW + i * minutes * MIN
      const { decision, record: next } = decide({ record, facts: f, now, ...(record ? {} : input), settings: settings({ maxNudgesPerDay: 100 }) })
      const [action] = decision.actions
      if (action?.kind !== 'nudge') return { record: next, sent, rule: decision.rule }
      return { record: recordNudge(next, { at: now, rule: action.rule, factsKey: decision.factsKey, progressKey: decision.progressKey, result: 'sent' }), sent: [...sent, action.body], rule: decision.rule }
    }, { record: null, sent: [] })

  it('counts the request for a whole review apart from the ones for the first review', () => {
    const none = facts({ review: 'none' })
    const delta = facts({ review: review({ scope: 'delta', basis: 'delta-unanchored', round: 0 }) })
    const { sent, rule } = sendAll([none, none, none, delta, delta, delta, delta], 61, withKinds(REVIEWED))
    assert.deepEqual(sent.map((body) => body.includes('Review the whole pull request')), [false, false, true, true])
    assert.equal(rule, 'nudge-cap')
  })

  it('counts the commit step by the tip, whichever files come and go', () => {
    const trees: Array<Partial<GitFact>> = [{ dirty: 1 }, { untracked: 1 }, { dirty: 1, untracked: 2 }]
    const { sent, rule } = sendAll(Array.from({ length: 60 }, (_, i) => facts({ git: git(trees[i % 3]) })), 20, {})
    assert.deepEqual([sent.length, rule], [2, 'nudge-cap'])
  })

  it('counts the idle time from the end of the last turn when that is later than the status', () => {
    const ended = (minutes: number) => decide({ facts: dirty({ statusSince: NOW - 30 * MIN, lastTurnEndedAt: NOW - minutes * MIN }) }).decision
    assert.deepEqual([ended(3).guards, ended(3).held], [['idle-time'], 'idle for 3 of 10 minutes'])
    assert.equal(ended(10).actions.length, 1)
    const older = decide({ facts: dirty({ statusSince: NOW - 3 * MIN, lastTurnEndedAt: NOW - 30 * MIN }) }).decision
    assert.deepEqual(older.guards, ['idle-time'])
  })

  it('says in the next step that the tree is not clean first, also in the check of the supervisor', () => {
    const noCommit = withKinds(['pr-merged'])
    const unclean = /worktree is not clean.*first, then (merge PR #7|run the exit routine)/
    for (const over of [{}, { pr: MERGED.pr }]) {
      for (const by of [settings(), settings({ disabledRules: DEFAULT_DRIVER_SETTINGS.disabledRules }), settings({ maxNudgesPerFacts: 0 })]) {
        const { decision, record } = decide({ facts: facts({ git: git({ dirty: 1 }), ...over }), settings: by, ...noCommit })
        assert.match(decision.next ?? '', unclean)
        const later = { now: NOW + 48 * 60 * MIN, stallMinutes: 120 }
        const note = driverNote([sessionView(record)], later)
        assert.match(note, unclean)
        for (const line of note.split('\n').filter((l) => /merge PR|exit routine/.test(l))) assert.match(line, unclean)
      }
    }
    assert.equal(decide(noCommit).decision.next, 'merge PR #7')
  })

  it('still sends every other message over a tree that is not clean', () => {
    const { decision } = decide({ facts: facts({ git: git({ dirty: 1 }), pr: pr({ ci: 'failure' }) }), ...withKinds(['ci-green', 'pr-merged']) })
    assert.deepEqual([decision.rule, decision.actions[0]?.kind], ['fix-ci', 'nudge'])
  })

  it('2 lets a nudge out at 10 minutes', () => {
    const { decision, record } = decide({ facts: dirty({ statusSince: NOW - 10 * MIN }), record: { ...decide().record, held: 'old' } })
    assert.equal(decision.actions.length, 1)
    assert.ok(!('held' in decision) && !('held' in record))
  })

  it('says of the supervisor that it is one, and of the others in its worktree that they are there', () => {
    const reason = (over: object) => {
      const { state, rule, reason: text } = decide({ facts: facts({ role: { ...role({ supervisor: true }), ...over } }) }).decision
      assert.deepEqual([state, rule], ['unmanaged', 'role'])
      return text
    }
    assert.equal(reason({}), 'This is the supervisor session.')
    assert.equal(reason({ besideSupervisor: true }), "This session is in the supervisor's worktree, where the driver leaves every session alone.")
  })

  it('does not hold on a draft nobody could read', () => {
    assert.equal(decide({ facts: dirty({ ownerDraft: null }) }).decision.actions.length, 1)
  })

  it('holds a terminal session whose prompt was not looked at, and not a chat the owner lets it drive', () => {
    const terminal = decide({ facts: dirty({ permissionWait: null }) }).decision
    assert.deepEqual([terminal.state, terminal.actions, terminal.held], ['needs_commit', [], 'could not tell whether the session waits on a prompt'])
    const chat = dirty({ permissionWait: null, kind: 'chat' })
    assert.equal(decide({ facts: chat, settings: settings({ driveChats: true }) }).decision.actions.length, 1)
    const held = decide({ facts: chat }).decision
    assert.deepEqual([held.state, held.actions], ['needs_commit', []])
    assert.match(held.held ?? '', /chats are not driven/)
  })

  it('asks for the commit first when the gates are due on a tree with changes', () => {
    const f = facts({ git: git({ untracked: 1 }), gates: gates({ due: ['lint'] }) })
    const { decision } = decide({ facts: f, ...withKinds(['gates-pass']) })
    assert.deepEqual([decision.state, decision.rule, decision.actions[0]?.kind], ['needs_commit', 'commit', 'nudge'])
    const passed = decide({ facts: { ...f, gates: gates() }, ...withKinds(['gates-pass']) }).decision
    assert.equal(passed.state, 'needs_commit', 'no gate has seen the changes')
    const red = decide({ facts: { ...f, gates: gates({ failing: [failure] }) }, ...withKinds(['gates-pass']) }).decision
    assert.equal(red.state, 'gates_failed')
    const running = decide({ facts: { ...f, gates: gates({ running: true }) }, ...withKinds(['gates-pass']) }).decision
    assert.equal(running.state, 'gates_running')
  })

  it('leaves the worktree alone while another session in it is busy', () => {
    assert.match(decide({ facts: dirty({ siblingBusy: true }) }).decision.held ?? '', /another session in this worktree/)
  })

  it('escalates in observe mode too: the list is sent to nobody', () => {
    const f = facts({ pr: pr({ closed: true }) })
    assert.equal(decide({ facts: f, settings: settings({ mode: 'observe' }) }).decision.actions[0]?.kind, 'escalate')
  })
})

describe('nudge caps', () => {
  const f = facts({ git: git({ dirty: 1 }) })
  const key = computeFactsKey('needs_commit', f)
  const sent = (minutesAgo: number, over: Partial<NudgeRecord> = {}): NudgeRecord => ({
    at: NOW - minutesAgo * MIN,
    rule: 'commit',
    factsKey: key,
    result: 'sent',
    ...over
  })
  const base = decide({ facts: f }).record
  const run = (nudges: NudgeRecord[], over: Partial<DecideInput> = {}) => decide({ record: { ...base, nudges }, facts: f, ...over })
  const body = (r: ReturnType<typeof decide>): string => {
    const [a] = r.decision.actions
    return a?.kind === 'nudge' ? a.body : ''
  }

  it('waits out the renudge time, then sends the second nudge', () => {
    assert.match(run([sent(60)]).decision.held ?? '', /60 of 60 minutes/)
    assert.match(body(run([sent(61)])), /nudge 2 of 2/)
  })

  it('blocks instead of a third nudge, and escalates once', () => {
    const first = run([sent(130), sent(61)])
    assert.deepEqual([first.decision.state, first.decision.rule, first.decision.actions.map((a) => a.kind)], ['blocked', 'nudge-cap', ['escalate']])
    assert.equal(first.decision.factsKey, key)
    assert.deepEqual(first.decision.alarms.map((a) => a.kind), ['nudge-cap'])
    assert.equal(first.decision.next, 'commit the changes')
    const second = decide({ record: first.record, facts: f, now: NOW + MIN })
    assert.deepEqual([second.decision.state, second.decision.actions, second.decision.alarms], ['blocked', [], []])
  })

  it('gives the last nudge its full wait before the cap', () => {
    const r = run([sent(130), sent(5)])
    assert.equal(r.decision.state, 'needs_commit')
    assert.match(r.decision.held ?? '', /5 of 60 minutes/)
  })

  it('does not count a failed nudge', () => {
    assert.match(body(run([sent(1, { result: 'failed' }), sent(2, { result: 'failed' })])), /nudge 1 of 2/)
  })

  it('starts a fresh count at a new tip', () => {
    const moved = facts({ git: git({ dirty: 1, tip: OTHER }) })
    assert.match(body(run([sent(130), sent(61)], { facts: moved })), /nudge 1 of 2/)
  })

  it('blocks at the daily cap over all facts, and only counts 24 hours', () => {
    const many = (n: number, minutesAgo: number): NudgeRecord[] => Array.from({ length: n }, (_, i) => sent(minutesAgo, { factsKey: `k${i}` }))
    assert.equal(run(many(7, 90)).decision.state, 'needs_commit')
    const capped = run(many(8, 90)).decision
    assert.deepEqual([capped.state, capped.rule], ['blocked', 'nudge-cap'])
    assert.equal(run(many(8, 24 * 60)).decision.state, 'needs_commit')
  })

  it('holds a lost cleanup receipt until the owner clears that exact delivery', () => {
    const input = { facts: MERGED, settings: settings({ verifyRetirement: true }) }
    const { record, decision } = decide(input)
    const uncertain = recordNudge(record, { at: NOW, rule: 'exit-routine', factsKey: decision.factsKey, progressKey: decision.progressKey, result: 'unknown' })
    const now = NOW + 100 * MIN
    const held = decide({ ...input, record: uncertain, now })
    assert.deepEqual(held.record.holds, ['uncertain'])
    assert.equal(held.decision.actions.length, 0)
    const cleared = withOwnerReset(held.record, now, 'uncertain')
    assert.match(body(decide({ ...input, now, record: cleared })), /cleanup-merged-worktree/)
    const missing = decide({ ...input, now, record: { ...cleared, nudges: [] } })
    assert.equal(missing.decision.state, 'blocked')
    assert.ok(!missing.record.holds?.length)
    assert.ok(!missing.decision.actions.some((a) => a.kind === 'nudge'))
  })

  it('asks for the exit routine once and never calls finished work blocked', () => {
    const open = decide({ facts: MERGED })
    assert.match(body(open), /nudge 1 of 1/)
    const asked = recordNudge(open.record, { at: NOW, rule: 'exit-routine', factsKey: open.decision.factsKey, result: 'sent' })
    const later = decide({ record: asked, facts: MERGED, now: NOW + 100 * MIN }).decision
    assert.deepEqual([later.state, later.actions], ['merged', []])
    assert.match(later.held ?? '', /already asked/)
  })
})

describe('nudge budgets', () => {
  /** Decide, and record the nudge as the runner does. */
  const push = (record: DriverRecord | null, over: Partial<DecideInput>, result: NudgeRecord['result'] = 'sent') => {
    const r = decide({ record, ...over })
    const [action] = r.decision.actions
    const now = over.now ?? NOW
    const next = action?.kind === 'nudge' ? recordNudge(r.record, { at: now, rule: action.rule, factsKey: r.decision.factsKey, result }) : r.record
    return { ...r, record: next, nudged: action?.kind === 'nudge' ? action.rule : null }
  }
  const DIRTY = facts({ git: git({ dirty: 1 }) })

  /** For each step: its facts, facts the step does not address, and facts that are progress for it. */
  const STEPS: Array<[RuleId, SessionFacts, Array<Partial<SessionFacts>>, Partial<SessionFacts>]> = [
    ['commit', DIRTY, [{ pr: pr({ ci: 'pending' }) }, { pr: 'none' }, { review: 'none' }, { git: git({ dirty: 9, upstream: null, ahead: null }) }], { git: git({ dirty: 1, tip: OTHER }) }],
    ['push', facts({ git: git({ ahead: 1 }) }), [{ pr: pr({ ci: 'failure' }) }, { git: git({ ahead: 1, mergedIntoBase: null }) }], { git: git({ tip: OTHER, ahead: 1 }), gates: gates({ tip: OTHER }) }],
    ['open-pr', facts({ pr: 'none' }), [{ git: git({ mergedIntoBase: null }) }, { review: 'none' }], { git: git({ tip: OTHER }), gates: gates({ tip: OTHER }) }],
    ['resolve-conflict', facts({ pr: pr({ mergeable: 'no' }) }), [{ pr: pr({ mergeable: 'no', ci: 'failure' }) }, { pr: pr({ mergeable: 'no', draft: true }) }], { git: git({ tip: OTHER }), gates: gates({ tip: OTHER }), pr: pr({ head: OTHER, mergeable: 'no' }) }],
    ['fix-ci', facts({ pr: pr({ ci: 'failure', ciFailing: ['a'] }) }), [{ pr: pr({ ci: 'failure', ciFailing: ['b'] }) }, { pr: pr({ ci: 'failure', mergeable: 'unknown' }) }], { git: git({ tip: OTHER }), gates: gates({ tip: OTHER }), pr: pr({ head: OTHER, ci: 'failure' }) }],
    ['merge', facts(), [{ review: 'none' }, { git: git({ mergedIntoBase: null }) }], { git: git({ tip: OTHER }), gates: gates({ tip: OTHER }), pr: pr({ head: OTHER }) }]
  ]
  for (const [rule, f, unrelated, progress] of STEPS) {
    it(`gives ${rule} a new allowance only when its own facts move`, () => {
      const one = push(null, { facts: f })
      assert.equal(one.nudged, rule)
      const soon = unrelated.map((over) => push(one.record, { facts: { ...f, ...over }, now: NOW + MIN }))
      for (const r of soon) assert.deepEqual([r.nudged, r.decision.held], [null, 'last nudge 1 of 60 minutes ago'])
      const two = push(one.record, { facts: f, now: NOW + 61 * MIN })
      assert.equal(two.nudged, rule)
      for (const over of unrelated) {
        const { decision } = push(two.record, { facts: { ...f, ...over }, now: NOW + 122 * MIN })
        assert.deepEqual([decision.state, decision.rule, decision.alarms.map((a) => a.kind)], ['blocked', 'nudge-cap', ['nudge-cap']])
      }
      assert.equal(push(two.record, { facts: { ...f, ...progress }, now: NOW + 122 * MIN }).nudged, rule)
    })
  }

  it('asks for the exit routine once for a work item and tip, whatever happens to the upstream', () => {
    const asked = push(null, { facts: MERGED })
    assert.deepEqual([asked.nudged, asked.record.work?.exitAskedTip], ['exit-routine', TIP])
    const gone = { ...MERGED, git: git({ upstream: null, ahead: null }) }
    const later = push(asked.record, { facts: gone, now: NOW + 2 * MIN })
    assert.deepEqual([later.decision.state, later.nudged], ['merged', null])
    assert.match(later.decision.held ?? '', /already asked/)
    const unsure = push(null, { facts: MERGED }, 'unknown')
    assert.equal(push(unsure.record, { facts: gone, now: NOW + 100 * MIN }).nudged, null, 'a message that may have arrived counts')
    const refused = push(null, { facts: MERGED }, 'failed')
    assert.equal(push(refused.record, { facts: MERGED, now: NOW + 40 * MIN }).nudged, 'exit-routine')
  })

  it('sends a step no more once its delivery is not known, until the work moves or the owner clears it', () => {
    const unsure = push(null, { facts: DIRTY }, 'unknown')
    for (const minutes of [2, 61, 24 * 60 + 1]) {
      const r = push(unsure.record, { facts: DIRTY, now: NOW + minutes * MIN })
      assert.deepEqual([r.decision.state, r.nudged], ['needs_commit', null])
      assert.match(r.decision.held ?? '', /not known whether .* arrived/)
    }
    const late = push(unsure.record, { facts: DIRTY, now: NOW + 121 * MIN }).decision
    assert.deepEqual(late.alarms.map((a) => a.kind), ['stall'], 'the hold is told')
    const flipped = push(unsure.record, { facts: { ...DIRTY, pr: pr({ ci: 'failure' }) }, now: NOW + 61 * MIN })
    assert.equal(flipped.nudged, null)
    assert.equal(push(unsure.record, { facts: facts({ git: git({ dirty: 1, tip: OTHER }) }), now: NOW + 61 * MIN }).nudged, 'commit')
    assert.equal(push(withOwnerReset(unsure.record, NOW + 60 * MIN), { facts: DIRTY, now: NOW + 61 * MIN }).nudged, 'commit')
  })

  it('takes the progress key of an intent that a crash left over from the record', () => {
    const planned = decide({ facts: DIRTY })
    const stored = JSON.parse(JSON.stringify(planned.record)) as DriverRecord
    const recovered = recordNudge(stored, { at: NOW, rule: 'commit', factsKey: planned.decision.factsKey, result: 'unknown' })
    assert.equal(recovered.nudges[0].progressKey, planned.decision.progressKey)
    assert.equal(push(recovered, { facts: { ...DIRTY, pr: 'none' }, now: NOW + 61 * MIN }).nudged, null)
  })

  describe('messages Orca refused', () => {
    const refuse = (times: number) => {
      let record: DriverRecord | null = null
      for (let i = 0; i < times; i++) {
        const r = push(record, { facts: DIRTY, now: NOW + i * 31 * MIN }, 'failed')
        assert.equal(r.nudged, 'commit')
        record = r.record
      }
      return record!
    }
    const at = (minutes: number) => NOW + minutes * MIN
    it('are escalated after three in a row, once', () => {
      const r = push(refuse(3), { facts: DIRTY, now: at(93) })
      assert.deepEqual([r.decision.state, r.decision.rule, r.decision.actions.map((a) => a.kind), r.decision.alarms.map((a) => a.kind)], ['blocked', 'send-refused', ['escalate'], ['send-refused']])
      const again = push(r.record, { facts: { ...DIRTY, pr: 'none' }, now: at(124) }).decision
      assert.deepEqual([again.rule, again.actions, again.alarms], ['send-refused', [], []])
    })
    it('are tried again after progress, 24 hours, or a reset, and once a day after that', () => {
      const record = refuse(3)
      assert.equal(push(record, { facts: facts({ git: git({ dirty: 1, tip: OTHER }) }), now: at(93) }).nudged, 'commit')
      assert.equal(push(withOwnerReset(record, at(92)), { facts: DIRTY, now: at(93) }).nudged, 'commit')
      assert.equal(push(record, { facts: DIRTY, now: at(62 + 24 * 60) - 1 }).nudged, null)
      const next = push(record, { facts: DIRTY, now: at(62 + 24 * 60) }, 'failed')
      assert.equal(next.nudged, 'commit')
      assert.equal(push(next.record, { facts: DIRTY, now: at(62 + 24 * 60 + 60) }).decision.rule, 'send-refused')
    })
    it('are counted afresh after a delivered message', () => {
      const record = refuse(2)
      const sent = push(record, { facts: DIRTY, now: at(62) })
      const failed = push(sent.record, { facts: DIRTY, now: at(130) }, 'failed')
      assert.equal(push(failed.record, { facts: DIRTY, now: at(161) }).nudged, 'commit')
    })
    it('do not call finished work blocked', () => {
      let record: DriverRecord | null = null
      for (let i = 0; i < 3; i++) record = push(record, { facts: MERGED, now: at(31 * i) }, 'failed').record
      const { decision } = push(record, { facts: MERGED, now: at(93) })
      assert.deepEqual([decision.state, decision.actions, decision.alarms.map((a) => a.kind)], ['merged', [], ['send-refused']])
    })
  })
})

describe('fix rounds', () => {
  const failGates = (record: DriverRecord | null, tip: string) =>
    decide({ record, facts: facts({ git: git({ tip }), gates: gates({ tip, failing: [failure] }) }) })
  const failCi = (record: DriverRecord | null, tip: string) =>
    decide({ record, facts: facts({ git: git({ tip }), gates: gates({ tip }), pr: pr({ head: tip, ci: 'failure' }) }) })

  it('allows 3 gate rounds and blocks the 4th; the same tip counts once', () => {
    let record: DriverRecord | null = null
    for (const tip of ['1', '1', '2', '3'].map(sha)) {
      const r = failGates(record, tip)
      assert.equal(r.decision.state, 'gates_failed')
      record = r.record
    }
    assert.equal(record?.failedGateTips.length, 3)
    const last = failGates(record, sha('4')).decision
    assert.deepEqual([last.state, last.rule, last.actions[0]?.kind, last.alarms[0]?.kind], ['blocked', 'round-cap', 'escalate', 'round-cap'])
  })

  it('allows 2 CI rounds and blocks the 3rd', () => {
    const one = failCi(null, sha('1'))
    const two = failCi(one.record, sha('2'))
    assert.equal(two.decision.state, 'ci_failed')
    const three = failCi(two.record, sha('3')).decision
    assert.deepEqual([three.state, three.rule], ['blocked', 'round-cap'])
  })

  it('blocks far past a limit too, as after the owner lowered it', () => {
    const tips = ['1', '2', '3', '4', '5', '6'].map(sha)
    const record = { ...decide().record, failedGateTips: tips, failedCiHeads: tips }
    for (const f of [facts({ gates: gates({ failing: [failure] }) }), facts({ pr: pr({ ci: 'failure' }) })]) {
      assert.equal(decide({ record, facts: f }).decision.rule, 'round-cap')
    }
    const two = { ...decide().record, failedGateTips: [sha('1')], failedCiHeads: [sha('1')] }
    const lowered = settings({ maxGateRounds: 0, maxCiRounds: 0 })
    for (const f of [facts({ gates: gates({ failing: [failure] }) }), facts({ pr: pr({ ci: 'failure' }) })]) {
      assert.equal(decide({ record: two, facts: f, settings: lowered }).decision.rule, 'round-cap')
    }
  })

  const on = (tip: string, over: Partial<SessionFacts> = {}, prOver: Partial<PrFact> = {}, plan: Partial<GatesFact> = {}): SessionFacts =>
    facts({ git: git({ tip }), gates: gates({ tip, ...plan }), pr: pr({ head: tip, ...prOver }), review: 'none', ...over })
  const cappedCi = () => ['1', '2', '3'].map(sha).reduce<DriverRecord | null>((record, tip) => failCi(record, tip).record, null)!
  const cappedGates = () => ['1', '2', '3', '4'].map(sha).reduce<DriverRecord | null>((record, tip) => failGates(record, tip).record, null)!

  it('stays blocked at the cap when another fact changes', () => {
    const ci = sha('3')
    const gate = sha('4')
    const rows: Array<[DriverRecord, SessionFacts[]]> = [
      [cappedCi(), [on(ci, {}, { ci: 'failure', mergeable: 'no' }), on(ci, {}, { ci: 'pending' }), on(ci), on(ci, {}, { ci: 'failure', draft: true }), on(ci, { git: git({ tip: ci, dirty: 1 }) }, { ci: 'failure' })]],
      [cappedGates(), [on(gate, {}, {}, { failing: [{ ...failure, id: 'test' }] }), on(gate, {}, {}, { due: ['lint'] }), on(gate), on(gate, { git: git({ tip: gate, untracked: 1 }) }, {}, { failing: [failure] })]]
    ]
    for (const [capped, list] of rows) {
      const told = decide({ record: capped, facts: list[0] }).record
      for (const f of list) {
        const { decision } = decide({ record: told, facts: f, now: NOW + 300 * MIN })
        assert.deepEqual([decision.state, decision.rule, decision.actions, decision.alarms], ['blocked', 'round-cap', [], []])
      }
    }
  })

  it('stays capped through a failed read and a turn of the agent', () => {
    const tip = sha('3')
    const passes = [facts({ git: null }), on(tip, { pr: null, prSource: 'error' }), on(tip, { session: session({ status: 'working' }) })]
    const record = passes.reduce((r, f) => decide({ record: r, facts: f }).record, cappedCi())
    assert.equal(decide({ record, facts: on(tip, {}, { mergeable: 'no' }) }).decision.rule, 'round-cap')
  })

  it('sends nothing at a new tip until it is past the check that failed', () => {
    const tip = sha('5')
    const at = (f: SessionFacts) => decide({ record: cappedCi(), facts: f })
    assert.equal(at(on(tip, {}, { ci: 'pending' })).decision.state, 'ci_pending')
    assert.deepEqual([at(on(tip, {}, { ci: 'pending', mergeable: 'no' })).decision.rule, at(on(tip, {}, { ci: 'failure' })).decision.rule], ['round-cap', 'round-cap'])
    assert.equal(at(on(tip, {}, {}, { due: ['lint'] })).decision.actions[0]?.kind, 'run-gates', 'the check itself may run')
    const past = at(on(tip))
    assert.deepEqual([past.decision.state, past.record.roundCap, past.record.failedCiHeads], ['merge_ready', undefined, []])
    const gatesPast = decide({ record: cappedGates(), facts: on(tip) })
    assert.deepEqual([gatesPast.decision.state, gatesPast.record.failedGateTips], ['merge_ready', []])
  })

  it('is lifted by the owner, and when the work no longer has the criterion', () => {
    const f = on(sha('3'), {}, { ci: 'failure' })
    const reset = decide({ record: withOwnerReset(cappedCi(), NOW), facts: f })
    assert.deepEqual([reset.decision.state, reset.record.failedCiHeads], ['ci_failed', [sha('3')]])
    const dropped = withOwnerCriteria(cappedCi(), buildCriteria(['committed', 'pr-merged']), NOW)
    assert.equal(decide({ record: dropped, facts: f }).decision.state, 'merge_ready')
  })

  it('ends with the merge', () => {
    const { decision, record } = decide({ record: cappedCi(), facts: on(sha('3'), {}, { ci: 'success', merged: true, closed: true }) })
    assert.deepEqual([decision.state, record.roundCap], ['merged', undefined])
  })

  it('holds a review cap at the next head too', () => {
    const third = decide({ facts: facts({ review: review({ verdict: 'findings', round: 3 }) }), ...withKinds(REVIEWED) }).record
    const next = (over: Partial<SessionFacts>) => decide({ record: third, facts: on(OTHER, over) }).decision
    assert.equal(next({}).rule, 'round-cap')
    assert.equal(next({ review: review({ head: OTHER, round: 4 }) }).state, 'merge_ready')
  })
})

describe('a pull request GitHub blocks for a reason the token may not read', () => {
  it('waits, and the stall alarm names the reason', () => {
    const f = facts({ pr: pr({ ci: 'pending', requiredUnread: 'blocked', mergeable: 'unknown' }) })
    const first = decide({ facts: f })
    assert.deepEqual([first.decision.state, first.decision.rule, first.decision.actions], ['ci_pending', 'wait-ci', []])
    assert.match(first.decision.reason, /^GitHub blocks the merge of PR #7 at \w+, and with this token it cannot be told whether a required check or an approval is missing\.$/)
    const [alarm] = decide({ record: first.record, facts: f, now: NOW + 120 * MIN }).decision.alarms
    assert.equal(alarm.kind, 'stall')
    assert.match(alarm.detail, /a required check or an approval is missing/)
  })
  it('is unknown, with the reason, while GitHub has not worked that out, and goes on as before after it', () => {
    const ready = decide({ facts: facts({ pr: pr({ ci: 'pending' }) }) })
    const { decision, record } = decide({ record: ready.record, facts: facts({ pr: pr({ ci: 'unknown', requiredUnread: 'undecided' }) }), now: NOW + MIN })
    assert.deepEqual([decision.state, decision.actions, decision.alarms], ['unknown', [], []])
    assert.match(decision.reason, /^GitHub has not worked out yet whether it blocks the merge of PR #7 at \w+, .*required check is missing\.$/)
    const after = decide({ record, facts: facts({ pr: pr({ ci: 'pending' }) }), now: NOW + 2 * MIN })
    assert.equal(ready.record.wait?.since, NOW)
    assert.deepEqual([after.decision.state, after.record.wait], ['ci_pending', ready.record.wait])
  })
  it('is another wait than the one for checks that run, so the stall time starts again', () => {
    const at = (over: Partial<PrFact>): SessionFacts => facts({ pr: pr({ ci: 'pending', ...over }) })
    const runs = decide({ facts: at({}) })
    const blocked = at({ requiredUnread: 'blocked', mergeable: 'unknown' })
    const later = decide({ record: runs.record, facts: blocked, now: NOW + 100 * MIN })
    const stalled = (minutes: number): string[] => decide({ record: later.record, facts: blocked, now: NOW + minutes * MIN }).decision.alarms.map((a) => a.kind)
    assert.deepEqual([stalled(125), stalled(220)], [[], ['stall']])
  })
})

describe('interrupted turns', () => {
  const working = decide({ facts: facts({ session: session({ status: 'working' }) }) }).record
  const after = (over: Partial<SessionFacts>, record = working) => decide({ record, now: NOW + 20 * MIN, facts: facts(over) })
  const idle = (over: Partial<SessionFact> = {}) => session({ statusSince: NOW, ...over })

  it('is set by a restart after a pass that saw the session working', () => {
    for (const f of [{ bootAt: NOW + 1 }, { orcaStartedAt: NOW + 1 }]) {
      const r = after({ ...f, session: idle() })
      assert.equal(r.decision.state, 'interrupted')
      assert.equal(r.record.interruptedAt, NOW + 20 * MIN)
    }
    assert.notEqual(after({ bootAt: NOW, session: idle() }).decision.state, 'interrupted')
  })

  it('is set by status error and by an interruption', () => {
    assert.equal(after({ session: idle({ status: 'error' }) }).decision.state, 'interrupted')
    assert.equal(after({ session: idle({ lastTurnOutcome: 'interruption' }) }).decision.state, 'interrupted')
  })

  it('is never set by a turn the owner cancelled, and ends with one', () => {
    const r = after({ bootAt: NOW + 1, session: idle({ lastTurnOutcome: 'cancellation' }) })
    assert.equal(r.record.interruptedAt, undefined)
    assert.notEqual(r.decision.state, 'interrupted')
    const set = after({ bootAt: NOW + 1, session: idle() }).record
    const cancelled = decide({ record: set, now: NOW + 40 * MIN, facts: facts({ session: session({ lastTurnOutcome: 'cancellation' }) }) })
    assert.deepEqual([cancelled.record.interruptedAt, cancelled.decision.state], [undefined, 'merge_ready'])
  })

  it('stays set until there is evidence of a newer turn', () => {
    const set = after({ bootAt: NOW + 1, session: idle() }).record
    const at = NOW + 20 * MIN
    const later = (over: Partial<SessionFact>) => decide({ record: set, now: NOW + 41 * MIN, facts: facts({ session: session(over) }) })
    assert.equal(later({}).decision.state, 'interrupted', 'an outcome without a time proves nothing')
    assert.equal(later({ lastTurnEndedAt: at }).decision.state, 'interrupted', 'the outcome of an earlier turn')
    assert.equal(later({ lastTurnOutcome: 'failure', lastTurnEndedAt: at + 1 }).decision.state, 'interrupted')
    for (const over of [{ status: 'working' as const }, { lastTurnEndedAt: at + 1 }]) assert.ok(!('interruptedAt' in later(over).record))
  })

  it('does not hide what a complete turn between two passes ended with', () => {
    const failed = after({ session: idle({ lastTurnOutcome: 'failure' }) }).record
    const asked = session({ lastTurnEndedAt: NOW + 30 * MIN, lastMessage: 'Which colour should it be?' })
    const r = decide({ record: failed, now: NOW + 40 * MIN, facts: facts({ session: asked }) })
    assert.deepEqual([r.decision.state, r.decision.actions], ['needs_owner', []])
  })

  it('is not set by a restart after the turn had ended', () => {
    const ended = after({ bootAt: NOW + 5, session: idle({ lastTurnEndedAt: NOW + 2 }) })
    assert.equal(ended.record.interruptedAt, undefined)
  })

  it('never turns an escalation of the work into a nudge', () => {
    const cut = { session: session({ lastTurnOutcome: 'failure' }) }
    const heads: DriverRecord = { ...decide().record, failedCiHeads: [sha('1'), sha('2')], failedGateTips: [sha('1'), sha('2'), sha('3')] }
    const rows: Array<[Partial<SessionFacts>, RuleId]> = [
      [{ pr: pr({ ci: 'failure' }) }, 'round-cap'],
      [{ gates: gates({ failing: [failure] }) }, 'round-cap'],
      [{ pr: pr({ closed: true }) }, 'pr-closed'],
      [{ gates: gates({ approved: false }) }, 'unverifiable']
    ]
    for (const [over, rule] of rows) {
      const { decision } = decide({ record: heads, facts: facts({ ...cut, ...over }) })
      assert.deepEqual([decision.state, decision.rule, decision.actions[0]?.kind], ['blocked', rule, 'escalate'])
    }
    const review3 = decide({ facts: facts({ ...cut, review: review({ verdict: 'findings', round: 3 }) }), ...withKinds(REVIEWED) }).decision
    assert.deepEqual([review3.rule, review3.actions[0]?.kind], ['round-cap', 'escalate'])
  })

  it('does not go round the nudge cap of the step that comes next', () => {
    const dirty = facts({ git: git({ dirty: 1 }) })
    const first = decide({ facts: dirty })
    const sent = (minutesAgo: number): NudgeRecord => ({ at: NOW - minutesAgo * MIN, rule: 'commit', factsKey: first.decision.factsKey, result: 'sent' })
    const record = [sent(130), sent(61)].reduce(recordNudge, first.record)
    const { decision } = decide({ record, facts: { ...dirty, session: session({ lastTurnOutcome: 'failure' }) } })
    assert.deepEqual([decision.state, decision.rule], ['blocked', 'nudge-cap'])
  })

  it('is noticed when Orca did not list the session in between', () => {
    const gone = after({ session: session({ present: false, status: 'unknown' }) }).record
    assert.equal(after({ bootAt: NOW + 1, session: idle() }, gone).decision.state, 'interrupted')
  })

  it('carries the step that comes next, with its data', () => {
    const r = after({ session: idle({ lastTurnOutcome: 'failure' }), gates: gates({ failing: [failure] }) })
    const [action] = r.decision.actions
    assert.ok(action.kind === 'nudge')
    assert.match(action.body, /Continue from where you stopped\. After that: fix what these quality gates report/)
    assert.match(action.body, /^> boom$/m)
  })
})

describe('alarms and timing', () => {
  const pendingCi = facts({ pr: pr({ ci: 'pending' }) })
  it('raises a stall once, at stallMinutes in the state', () => {
    const first = decide({ facts: pendingCi }).record
    assert.deepEqual(decide({ record: first, facts: pendingCi, now: NOW + 120 * MIN - 1 }).decision.alarms, [])
    const late = decide({ record: first, facts: pendingCi, now: NOW + 120 * MIN })
    assert.deepEqual(late.decision.alarms.map((a) => a.kind), ['stall'])
    assert.deepEqual(decide({ record: late.record, facts: pendingCi, now: NOW + 130 * MIN }).decision.alarms, [])
  })

  it('starts the stall time again at a new push', () => {
    const first = decide({ facts: pendingCi }).record
    const pushed = facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER }), pr: pr({ head: OTHER, ci: 'pending' }) })
    const moved = decide({ record: first, facts: pushed, now: NOW + 100 * MIN }).record
    assert.equal(moved.stateSince, NOW)
    assert.deepEqual(decide({ record: moved, facts: pushed, now: NOW + 220 * MIN - 1 }).decision.alarms, [])
    assert.deepEqual(decide({ record: moved, facts: pushed, now: NOW + 220 * MIN }).decision.alarms.map((a) => a.kind), ['stall'])
  })

  const STALLS: Array<[WorkState, Partial<DecideInput>]> = [
    ['needs_commit', { facts: facts({ git: git({ dirty: 1 }) }) }],
    ['gates_due', { facts: facts({ gates: gates({ due: ['lint'] }) }) }],
    ['gates_failed', { facts: facts({ gates: gates({ failing: [failure] }) }) }],
    ['needs_push', { facts: facts({ git: git({ ahead: 1 }) }) }],
    ['needs_pr', { facts: facts({ pr: 'none' }) }],
    ['ci_pending', { facts: pendingCi }],
    ['conflict', { facts: facts({ pr: pr({ mergeable: 'no' }) }) }],
    ['ci_failed', { facts: facts({ pr: pr({ ci: 'failure' }) }) }],
    ['review_due', { facts: facts({ review: 'none' }), ...withKinds(REVIEWED) }],
    ['review_findings', { facts: facts({ review: review({ verdict: 'findings' }) }), ...withKinds(REVIEWED) }],
    ['pr_draft', { facts: facts({ pr: pr({ draft: true }) }) }],
    ['merge_ready', {}],
    ['unfinished', { facts: facts({ files: { 'a.md': false } }), ...withKinds([], ['a.md']) }],
    ['interrupted', { facts: facts({ session: session({ lastTurnOutcome: 'failure' }) }) }],
    ['needs_owner', { facts: facts({ session: session({ status: 'waiting' }) }) }],
    ['merged', { facts: MERGED }]
  ]
  for (const [state, input] of STALLS) {
    it(`raises one stall alarm for ${state}, at the exact minute, and lists the session`, () => {
      const held = { ...input, settings: settings({ mode: 'observe' }) }
      const first = decide(held)
      assert.equal(first.decision.state, state)
      const at = (now: number) => decide({ ...held, record: first.record, now })
      const early = at(NOW + 120 * MIN - 1)
      assert.deepEqual([early.decision.alarms, early.decision.actions], [[], []])
      assert.equal(needsDecision(sessionView(early.record), { now: NOW + 120 * MIN - 1, stallMinutes: 120 }), false)
      const late = at(NOW + 120 * MIN)
      assert.deepEqual([late.decision.alarms.map((a) => a.kind), late.decision.actions.map((a) => a.kind)], [['stall'], ['escalate']])
      const row = sessionView(late.record)
      assert.equal(needsDecision(row, { now: NOW + 120 * MIN, stallMinutes: 120 }), true)
      assert.match(driverNote([row], { now: NOW + 120 * MIN, stallMinutes: 120 }), /1\. /)
      const again = decide({ ...held, record: late.record, now: NOW + 300 * MIN }).decision
      assert.deepEqual([again.alarms, again.actions], [[], []])
    })
  }

  it('still sends the nudge that is due when the stall alarm goes out', () => {
    const green = facts()
    const first = decide({ facts: green, settings: settings({ mode: 'observe' }) }).record
    const { decision, record } = decide({ record: first, facts: green, now: NOW + 130 * MIN })
    assert.deepEqual([decision.alarms.map((a) => a.kind), decision.actions.map((a) => a.kind)], [['stall'], ['nudge']])
    const sent = recordNudge(record, { at: NOW + 130 * MIN, rule: decision.rule, factsKey: decision.factsKey, result: 'sent' })
    const next = decide({ record: sent, facts: green, now: NOW + 132 * MIN }).decision
    assert.deepEqual([next.alarms, next.actions], [[], []], 'the stall was told with the message')
  })

  it('does not repeat the stall alarm when an unrelated fact changes', () => {
    const f = facts({ git: git({ dirty: 1 }) })
    const observe = { settings: settings({ mode: 'observe' }) }
    const first = decide({ facts: f, ...observe }).record
    const late = decide({ record: first, facts: f, now: NOW + 121 * MIN, ...observe }).record
    const { alarms, actions } = decide({ record: late, facts: { ...f, pr: pr({ ci: 'pending' }) }, now: NOW + 123 * MIN, ...observe }).decision
    assert.deepEqual([alarms, actions], [[], []])
  })

  it('raises stuck after stuckMinutes of work with no new commit', () => {
    const busy = facts({ session: session({ status: 'working', statusSince: NOW }) })
    const first = decide({ facts: busy }).record
    const at = (minutes: number, f = busy) => decide({ record: first, facts: f, now: NOW + minutes * MIN }).decision
    assert.deepEqual(at(90).alarms, [])
    assert.deepEqual(at(91).alarms.map((a) => a.kind), ['stuck'])
    assert.equal(at(91).rule, 'working')
    assert.deepEqual(at(91, { ...busy, git: git({ tip: OTHER }) }).alarms, [])
  })

  it('raises reopened when finished work has a step again', () => {
    const done = decide({ facts: MERGED }).record
    assert.deepEqual(decide({ record: done, facts: { ...MERGED, git: git({ dirty: 1 }) } }).decision.alarms.map((a) => a.kind), ['reopened'])
  })

  it('puts a lasting unknown on the list after stallMinutes, once', () => {
    const unread = facts({ git: null })
    const first = decide({ facts: unread })
    assert.deepEqual(decide({ record: first.record, facts: unread, now: NOW + 119 * MIN }).decision.actions, [])
    const late = decide({ record: first.record, facts: unread, now: NOW + 120 * MIN })
    assert.deepEqual(late.decision.actions.map((a) => a.kind), ['escalate'])
    assert.deepEqual(decide({ record: late.record, facts: unread, now: NOW + 125 * MIN }).decision.actions, [])
  })

  it('moves stateSince only on a change of state and lastProgressAt also on a new tip', () => {
    const first = decide().record
    assert.ok(!('previous' in first))
    const same = decide({ record: first, now: NOW + MIN }).record
    assert.deepEqual([same.stateSince, same.lastProgressAt, same.lastSeenAt], [NOW, NOW, NOW + MIN])
    const moved = facts({ git: git({ tip: OTHER }), gates: gates({ tip: OTHER }), pr: pr({ head: OTHER }) })
    const tip = decide({ record: same, now: NOW + 2 * MIN, facts: moved }).record
    assert.deepEqual([tip.state, tip.stateSince, tip.lastProgressAt], ['merge_ready', NOW, NOW + 2 * MIN])
    const state = decide({ record: tip, now: NOW + 3 * MIN, facts: facts({ git: git({ tip: OTHER, dirty: 1 }) }) }).record
    assert.deepEqual([state.previous, state.stateSince, state.lastProgressAt], ['merge_ready', NOW + 3 * MIN, NOW + 3 * MIN])
  })
})

describe('computeFactsKey', () => {
  const key = (over: Partial<SessionFacts> = {}, state: WorkState = 'ci_failed'): string => computeFactsKey(state, facts(over))
  it('is 16 hex characters and ignores time, status, message and boot', () => {
    assert.match(key(), /^[0-9a-f]{16}$/)
    assert.equal(key({ observedAt: 1, bootAt: 5, session: session({ statusSince: 1, lastMessage: 'x', status: 'working', lastTurnOutcome: 'failure' }) }), key())
    assert.equal(key({ git: git({ dirty: 1 }) }), key({ git: git({ dirty: 4 }) }))
    assert.equal(key({ pr: pr({ ciFailing: ['a', 'b'] }) }), key({ pr: pr({ ciFailing: ['b', 'a'] }) }))
  })
  it('changes with the state and every fact behind it', () => {
    const variants = [
      key(),
      key({}, 'needs_push'),
      key({ git: git({ tip: OTHER }) }),
      key({ git: git({ dirty: 1 }) }),
      key({ git: git({ ahead: 1 }) }),
      key({ git: null }),
      key({ pr: 'none' }),
      key({ pr: null, prSource: 'error' }),
      key({ pr: null, prSource: 'unconfigured' }),
      key({ pr: pr({ ci: 'failure' }) }),
      key({ pr: pr({ draft: true }) }),
      key({ pr: pr({ mergeable: 'no' }) }),
      key({ review: review({ verdict: 'findings' }) }),
      key({ review: review({ round: 2 }) }),
      key({ gates: gates({ failing: [failure] }) }),
      key({ gates: gates({ due: ['lint'] }) }),
      key({ files: { 'a.md': false } })
    ]
    assert.equal(new Set(variants).size, variants.length)
  })
})

describe('answering the next step', () => {
  const ask = (lastMessage: string, answerNextStep = true, over: Partial<SessionFacts> = {}) =>
    decide({ facts: facts({ ...over, session: session({ lastMessage }) }), settings: settings({ answerNextStep }) }).decision
  it('is on by default', () => assert.equal(DEFAULT_DRIVER_SETTINGS.answerNextStep, true))
  it('nudges a session that asked about the next step, unless the setting is off', () => {
    assert.deepEqual([ask('Want me to merge it?').state, ask('Want me to merge it?').actions[0]?.kind], ['merge_ready', 'nudge'])
    const off = ask('Want me to merge it?', false)
    assert.deepEqual([off.state, off.rule, 'held' in off], ['needs_owner', 'asked-owner', false])
  })
  it('holds a session that offered another step than the one its facts call for', () => {
    const { state, rule, actions } = ask('Want me to merge it?', true, { git: git({ dirty: 1 }) })
    assert.deepEqual([state, rule, actions], ['needs_owner', 'asked-owner', []])
    assert.equal(ask('Should I run the tests?').state, 'needs_owner', 'a green pull request, and a question about the tests')
  })
  it('holds a session that offered the step for another pull request', () => {
    assert.equal(ask('Shall I merge PR #7?').state, 'merge_ready')
    assert.equal(ask('Shall I merge PR #8?').state, 'needs_owner')
  })
  it('leaves every other question, wait and blocker alone', () => {
    assert.equal(ask('Which colour should the button be?').state, 'needs_owner')
    assert.equal(ask('Should I use approach A or B for the merge logic?').state, 'needs_owner')
    assert.equal(ask('Merging is your call').state, 'needs_owner')
    assert.equal(ask('BLOCKED: the merge is reserved').state, 'blocked')
  })

  const OFFERS: Array<[string, RuleId[]]> = [
    ['Do you want me to commit?', ['commit']],
    ['Should I run the tests?', ['run-gates']],
    ['Shall I fix the lint errors?', ['fix-gates', 'fix-ci']],
    ['Shall I push?', ['push']],
    ['Want me to open the PR?', ['open-pr']],
    ['Shall I rebase on main?', ['resolve-conflict']],
    ['Shall I fix CI?', ['fix-ci']],
    ['Should I run the review?', ['run-review']],
    ['Shall I fix the review findings?', ['fix-review']],
    ['Want me to mark the PR ready?', ['undraft']],
    ['Shall I merge?', ['merge']],
    ['Shall I clean up the worktree?', ['exit-routine']],
    ['Should I proceed?', []],
    ['Shall I commit and push?', []],
    ['Which rollout window should we use?', []]
  ]
  const DUE: Array<[RuleId, SessionFacts]> = [
    ['commit', facts({ git: git({ dirty: 1 }) })],
    ['run-gates', facts({ gates: gates({ due: ['lint'] }) })],
    ['fix-gates', facts({ gates: gates({ failing: [failure] }) })],
    ['push', facts({ git: git({ ahead: 1 }) })],
    ['open-pr', facts({ pr: 'none' })],
    ['resolve-conflict', facts({ pr: pr({ mergeable: 'no' }) })],
    ['fix-ci', facts({ pr: pr({ ci: 'failure' }) })],
    ['run-review', facts({ review: 'none' })],
    ['fix-review', facts({ review: review({ verdict: 'findings' }) })],
    ['undraft', facts({ pr: pr({ draft: true }) })],
    ['merge', facts()],
    ['exit-routine', MERGED],
    ['continue', facts({ files: { 'a.md': false } })]
  ]
  for (const [due, f] of DUE) {
    it(`answers only an offer of the due step: ${due}`, () => {
      const kinds = due === 'continue' ? withKinds([], ['a.md']) : withKinds(REVIEWED)
      const run = (lastMessage: string, answerNextStep = true) =>
        decide({ facts: { ...f, session: session({ lastMessage }) }, settings: settings({ answerNextStep }), ...kinds }).decision
      assert.equal(run('Done.').rule, due)
      for (const [text, rules] of OFFERS) {
        const { state, rule, actions } = run(text)
        if (rules.includes(due)) assert.deepEqual([rule, actions.length], [due, 1], text)
        else assert.deepEqual([state, rule, actions], ['needs_owner', 'asked-owner', []], text)
        assert.equal(run(text, false).rule, 'asked-owner', text)
      }
    })
  }

  it('says in every message what to do when a question to the owner is open', () => {
    const sent: string[] = []
    const cutOff = { lastTurnOutcome: 'failure' as const }
    for (const [due, f] of DUE) {
      const kinds = due === 'continue' ? withKinds([], ['a.md']) : withKinds(REVIEWED)
      const offer = OFFERS.find(([, rules]) => rules.includes(due))?.[0]
      for (const [over, answers] of [[{}, false], [cutOff, false], ...(offer ? [[{ lastMessage: offer }, true], [{ ...cutOff, lastMessage: offer }, true]] as const : [])] as const) {
        const { actions } = decide({ facts: { ...f, session: session(over) }, settings: settings({ answerNextStep: true }), ...kinds }).decision
        const [action] = actions
        if (action?.kind !== 'nudge') continue
        sent.push(action.rule)
        // Gates are run by Mentat: a cut-off turn is then asked to go on with nothing but itself.
        const isAnswer = answers && due !== 'run-gates'
        assert.match(action.body, /If you asked the owner a question that is still open and this step depends on the answer, do not do the step: answer with one line starting "BLOCKED:" and repeat the question\. A question that does not affect this step is no reason to wait\.$/)
        assert.equal(/You asked whether to do this step\. The owner's settings allow it, so this message is the answer\./.test(action.body), isAnswer, `${due}: ${JSON.stringify(over)}`)
      }
    }
    assert.deepEqual([...new Set(sent)].sort(), [...NUDGE_RULES].sort(), 'every kind of message was looked at')
  })

  it('puts the question an agent repeats after BLOCKED: on the list, once for a tip', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`
    const reply = 'BLOCKED: waiting for the owner: is the staging database the right target?'
    for (const base of [facts({ git: git({ dirty: 1 }) }), MERGED]) {
      const said = (lastMessage: string, record: DriverRecord | null) =>
        decide({ record, facts: { ...base, session: session({ lastMessage: `${lastMessage} ${secret}`, quotable: `${lastMessage} [redacted]` }) } })
      const first = said(reply, null)
      assert.deepEqual([first.decision.state, first.decision.rule, first.decision.actions.map((a) => a.kind)], ['blocked', 'agent-blocked', ['escalate']])
      assert.match(first.decision.reason, /"waiting for the owner: is the staging database the right target\? \[redacted\]"/)
      const note = driverNote([sessionView(first.record)], { now: NOW, stallMinutes: 120 })
      assert.match(note, /is the staging database the right target\?/)
      assert.ok(!JSON.stringify([first, note]).includes(secret))
      const second = said('BLOCKED: waiting for the owner: which database?', first.record)
      assert.deepEqual([second.decision.rule, second.decision.actions], ['agent-blocked', []])
    }
  })

  it('applies every hold before the exit routine and before an interrupted turn goes on', () => {
    const interrupted = { lastTurnOutcome: 'failure' as const }
    for (const [base, over] of [[MERGED, {}], [facts(), interrupted]] as const) {
      const held = (s: Partial<SessionFact>, h: Partial<HoldFact> = {}) => {
        const { state, actions } = decide({ facts: { ...base, session: session({ ...over, ...s }), holds: holds(h) } }).decision
        assert.ok(actions.every((a) => a.kind !== 'nudge'))
        return state
      }
      assert.equal(held({ lastMessage: 'Which rollout window should we use?' }), 'needs_owner')
      assert.equal(held({ lastMessage: 'I am waiting for your answer.' }), 'needs_owner')
      assert.equal(held({ lastMessage: 'BLOCKED: no access' }), 'blocked')
      assert.equal(held({ permissionWait: true }), 'needs_owner')
      assert.equal(held({}, { ownerQuestionOpen: true }), 'needs_owner')
    }
  })
})

describe('record helpers', () => {
  const record = deepFreeze(decide().record)
  const receipt = (over: Partial<GateReceipt> = {}): GateReceipt => ({
    gateId: 'lint',
    kind: 'lint',
    tip: TIP,
    commandHash: 'h',
    exit: 0,
    timedOut: false,
    passed: true,
    durationMs: 1,
    logPath: '/work/log',
    logTail: '',
    at: 1,
    ...over
  })

  it('starts with an empty record for the session', () => {
    const r = initialRecord(identity, NOW)
    assert.deepEqual([r.key, r.handle, r.label, r.work, r.intent, r.rev, r.stateSince], ['local:s1', 'term_1', 'worker', null, null, 0, NOW])
  })

  it('keeps nudges, intent, receipts and rev through a decision', () => {
    const intent = { action: 'nudge', rule: 'merge', factsKey: 'k', requestKey: 'r', startedAt: 1 } as const
    const before = { ...withReceipts(withIntent(record, intent), [receipt()]), rev: 4 }
    const next = decide({ record: before }).record
    assert.deepEqual([next.intent, next.receipts, next.rev], [intent, [receipt()], 4])
    assert.equal(withIntent(next, null).intent, null)
  })

  it('keeps the newest receipt per gate, tip and command, for the two newest tips', () => {
    const r = withReceipts(withReceipts(record, [receipt({ at: 1 }), receipt({ at: 2, tip: OTHER }), receipt({ at: 3, commandHash: 'h2' })]), [
      receipt({ at: 5, passed: false }),
      receipt({ at: 4, tip: sha('c') })
    ])
    assert.deepEqual(
      r.receipts.map((x) => [x.tip[0], x.commandHash, x.at, x.passed]),
      [
        ['a', 'h2', 3, true],
        ['c', 'h', 4, true],
        ['a', 'h', 5, false]
      ]
    )
  })

  it('keeps what the store accepts, and drops receipts of old commands first', () => {
    const many = Array.from({ length: 900 }, (_, i) => receipt({ gateId: `g${i % 300}`, commandHash: `h${Math.floor(i / 300)}`, at: i, logTail: 'x'.repeat(30_000) }))
    const r = withReceipts(record, many, new Set(['h0']))
    assert.deepEqual([r.receipts.length, recordProblem(r)], [500, null])
    assert.equal(r.receipts.filter((x) => x.commandHash === 'h0').length, 300, 'every receipt of a current command stays')
    assert.ok(r.receipts.reduce((sum, x) => sum + x.logTail.length, 0) <= 1_000_000)
    assert.equal(r.receipts.at(-1)?.logTail.length, 20_000)
    const same = Array.from({ length: 600 }, (_, i) => receipt({ gateId: `g${i % 200}`, commandHash: `h${i}`, at: i }))
    const latest = withReceipts(record, same).receipts
    assert.equal(latest.filter((x) => x.at >= 400).length, 200, 'the newest run of every gate stays')
    assert.equal(recordProblem(withReceipts(record, [receipt({ exit: 1 }), receipt({ gateId: 't', timedOut: true })])), null)
    assert.deepEqual(withReceipts(record, [receipt({ exit: 1 })]).receipts[0].passed, false)
  })

  it('takes criteria and acceptance from the owner', () => {
    const own = withOwnerCriteria({ ...record, escalated: ['x'] }, buildCriteria(['committed', 'owner-accepted']), NOW)
    assert.deepEqual([own.work?.source, own.work?.criteria.length, own.escalated], ['owner', 2, []])
    assert.equal(decide({ record: own }).decision.rule, 'owner-accept')
    assert.equal(decide({ record: withOwnerAccepted(own, NOW) }).decision.state, 'done')
    const bare = initialRecord(identity, NOW)
    assert.equal(withOwnerCriteria(bare, buildCriteria(['committed']), NOW), bare)
    assert.equal(withOwnerAccepted(bare, NOW), bare)
  })

  it('remembers the project and worktree of a session without a work item', () => {
    const { record: none } = decide({ facts: facts({ git: git({ branch: 'main', aheadOfBase: 0 }) }) })
    assert.deepEqual([none.work, sessionView(none).project, sessionView(none).worktreePath], [null, 'example', '/work/repo'])
    const later = decide({ record: none, identity: { ...identity, project: '', worktreePath: '' }, facts: facts({ git: null }) }).record
    assert.deepEqual([later.project, later.worktreePath], ['example', '/work/repo'])
  })

  it('skips broken entries in the lists of a record', () => {
    const broken = JSON.parse(JSON.stringify({ ...record, nudges: [null, 3], criteria: [null], receipts: [null], work: { ...record.work, source: 'owner', criteria: [null, { id: 'C1', kind: 'committed' }] } }))
    const view = sessionView(broken)
    assert.deepEqual([view.nudges, 'lastNudgeAt' in view, view.criteria], [0, false, []])
    assert.equal(sessionView({ ...broken, nudges: null, criteria: null }).nudges, 0)
    assert.deepEqual(withReceipts(broken, [receipt()]).receipts, [receipt()])
    const next = decide({ record: broken })
    assert.deepEqual([next.decision.state, next.record.work?.criteria.length], ['done', 1])
  })

  it('makes the panel row', () => {
    const sent = recordNudge(recordNudge(record, { at: 5, rule: 'merge', factsKey: 'k', result: 'sent' }), { at: 9, rule: 'merge', factsKey: 'k', result: 'failed' })
    const view = sessionView(sent, 'https://forge.example/pr/7')
    assert.deepEqual(
      [view.label, view.project, view.branch, view.state, view.nudges, view.lastNudgeAt, view.criteriaSource, view.prUrl],
      ['worker', 'example', 'fix-x', 'merge_ready', 1, 5, 'default', 'https://forge.example/pr/7']
    )
    assert.deepEqual([view.workKey, view.workRev, view.tip, 'files' in view], ['local:/work/repo#fix-x', 0, TIP, false])
    assert.deepEqual(sessionView(withOwnerCriteria(record, buildCriteria([], ['a.md', 'b.md']), NOW)).files, ['a.md', 'b.md'])
    assert.equal(sessionView(initialRecord({ ...identity, label: undefined, agent: undefined }, NOW)).label, 's1')
  })

  it('caps the lists it keeps', () => {
    const full: DriverRecord = {
      ...record,
      escalated: Array.from({ length: 20 }, (_, i) => `e${i}`),
      alarmsRaised: Array.from({ length: 50 }, (_, i) => `a${i}`),
      failedCiHeads: Array.from({ length: 10 }, (_, i) => `h${i}`)
    }
    const next = decide({ record: full, facts: facts({ pr: pr({ ci: 'failure' }) }) }).record
    assert.deepEqual([next.escalated.length, next.alarmsRaised.length, next.failedCiHeads.length], [20, 50, 10])
    assert.equal(next.failedCiHeads.at(-1), TIP)
  })

  it('agrees with adoptWork on the default criteria', () => {
    const adopted = adoptWork({ identity, git: git(), policy: POLICY, defaultCriteria: effectiveDefaultCriteria(POLICY, settings()), now: NOW })
    assert.ok('work' in adopted)
    assert.deepEqual(termsOf(record.work), adopted.work)
  })
})

/** What is still known of a branch whose session is gone and whose worktree moved (docs/session-driver.md section 4, rule 3b). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { lastMergeBase, lastSeenFiles, lastSeenGit } from './driver-moved-worktree'
import type { CriterionKind, DriverRecord, GateReceipt, SessionFacts } from './driver-types'
import { MIN, NOW, OTHER, TIP, decide, facts, gates, git, holds, pr, review, session, settings, sha, withKinds } from './session-driver-fixtures'

const KINDS: CriterionKind[] = ['committed', 'pushed', 'gates-pass', 'pr-open', 'ci-green', 'review-clean', 'pr-merged']
const HERE = git({ branch: 'other', tip: OTHER, dirty: 3 })
const first = (over: Partial<SessionFacts> = {}): DriverRecord => decide({ ...withKinds(KINDS), facts: facts(over) }).record
const gone = session({ present: false, reachable: false })
/** One pass after the session went and the worktree moved. */
const after = (record: DriverRecord, over: Partial<SessionFacts>) =>
  decide({ record, now: NOW + MIN, facts: facts({ session: gone, worktreeOn: 'other', git: lastSeenGit(record, record.work!, record.lastTip!, HERE), ...over }) })
const merged = { pr: pr({ merged: true, closed: true }) }

describe('lastSeenGit', () => {
  it('has the branch, the tip and what was met there, and nothing of the branch the worktree is on', () => {
    const { tip, branch, dirty, treeUnknown, upstream, ahead, remoteUnread, mergedIntoBase, aheadOfBase } = lastSeenGit(first(), first().work!, TIP, HERE)
    assert.deepEqual([tip, branch, dirty, treeUnknown, upstream, ahead, remoteUnread, mergedIntoBase, aheadOfBase], [TIP, 'fix-x', 0, undefined, 'origin/fix-x', 0, undefined, null, null])
  })

  it('does not know a tree or a remote branch that was not in order', () => {
    const record = first({ git: git({ dirty: 1, ahead: 1 }) })
    const { criteria } = after(record, { pr: pr() }).decision
    assert.deepEqual(criteria.slice(0, 2).map((c) => [c.kind, c.status, c.evidence]), [
      ['committed', 'unknown', 'the worktree is on another branch now'],
      ['pushed', 'unknown', 'the worktree is on another branch now']
    ])
  })
})

describe('the work after its worktree moved', () => {
  it('holds cleanup of a detached worktree after its session is gone', () => {
    const record = first(merged)
    const { decision } = decide({ record, now: NOW + MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: '', git: lastSeenGit(record, record.work!, TIP, HERE), ...merged }) })
    assert.equal(decision.state, 'blocked')
    assert.equal(decision.rule, 'exit-routine')
    assert.ok(!decision.actions.some((a) => a.kind === 'nudge'))
  })

  it('records retirement when the merge is first read after HEAD detached', () => {
    const record = first()
    const result = decide({ record, now: NOW + MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: '', git: lastSeenGit(record, record.work!, TIP, HERE), ...merged }) })
    assert.equal(result.decision.state, 'blocked')
    assert.match(result.decision.reason, /no branch/)
    assert.equal(result.record.work?.retirementTip, TIP)
  })

  it('remembers a detached merge while paused beyond the retirement deadline', () => {
    const record = first()
    const paused = decide({ record, now: NOW + MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: '', holds: holds({ projectPaused: true }), git: lastSeenGit(record, record.work!, TIP, HERE), ...merged }) })
    assert.equal(paused.decision.state, 'paused')
    assert.deepEqual(paused.decision.actions, [])
    assert.equal(paused.record.work?.retirementTip, TIP)
    const later = decide({ record: paused.record, now: NOW + 48 * 60 * MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: '', git: lastSeenGit(paused.record, paused.record.work!, TIP, HERE), pr: null }) })
    assert.equal(later.decision.rule, 'exit-routine')
  })

  it('keeps reused work settled when HEAD later detaches', () => {
    const record = after(first(), merged).record
    assert.equal(record.state, 'done')
    const next = decide({ record, now: NOW + 2 * MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: '', git: lastSeenGit(record, record.work!, TIP, HERE), ...merged }) })
    assert.deepEqual([next.decision.state, next.decision.actions], ['done', []])
  })

  it('never escalates cleanup of a reused worktree when the old work merges later', () => {
    const record = first()
    const { decision } = decide({
      record, now: NOW + MIN, settings: settings({ verifyRetirement: true }),
      facts: facts({ session: gone, worktreeOn: 'other', git: lastSeenGit(record, record.work!, TIP, HERE), ...merged })
    })
    assert.deepEqual([decision.state, decision.actions], ['done', []])
  })

  it('is finished by a merge of its last tip, and marked with the checks that were missing', () => {
    const clean = after(first(), merged)
    assert.deepEqual([clean.decision.state, clean.record.work?.uncheckedMerges], ['done', undefined])
    const lacking = after(first(), { ...merged, gates: gates({ due: ['lint'] }), review: review({ verdict: 'findings', round: 1 }) })
    assert.deepEqual([lacking.decision.state, lacking.record.work?.uncheckedMerges?.[0].kinds], ['done', ['gates-pass', 'review-clean']])
  })

  it('is unknown while the CI state or the review of the merge is not read', () => {
    for (const over of [{ pr: pr({ merged: true, closed: true, ci: 'unknown', ciSource: 'error' }) }, { ...merged, review: null, reviewSource: 'error' as const }]) {
      const { decision } = after(first(), over)
      assert.deepEqual([decision.state, decision.actions], ['unknown', []])
    }
  })

  it('is lost when its pull request is open, closed or not there', () => {
    for (const found of [pr(), pr({ closed: true }), 'none'] as const) assert.equal(after(first(), { pr: found }).decision.state, 'session_lost')
  })

  it('is paused with its project, and the merge is marked meanwhile', () => {
    const { decision, record } = after(first(), { ...merged, review: 'none', holds: holds({ projectPaused: true }) })
    assert.deepEqual([decision.state, record.work?.uncheckedMerges?.length], ['paused', 1])
  })
})

describe('lastSeenFiles', () => {
  it('has the files that were there, and says nothing of the others', () => {
    const criteria = [{ id: 'C1', kind: 'file-exists' as const, path: 'a.md' }, { id: 'C2', kind: 'file-exists' as const, path: 'b.md' }]
    const record = first()
    const seen: DriverRecord = { ...record, work: { ...record.work!, criteria }, criteria: [{ id: 'C1', kind: 'file-exists', status: 'met', evidence: '' }, { id: 'C2', kind: 'file-exists', status: 'unmet', evidence: '' }] }
    assert.deepEqual(lastSeenFiles(seen), { 'a.md': true })
  })
})

describe('lastMergeBase', () => {
  it('is the one of the newest receipt at the tip', () => {
    const receipt = (tip: string, at: number, mergeBase?: string): GateReceipt => ({ gateId: 'guards', kind: 'lint', tip, commandHash: 'h', ...(mergeBase ? { mergeBase } : {}), exit: 0, timedOut: false, passed: true, durationMs: 1, logPath: '', logTail: '', at })
    const record = { ...first(), receipts: [receipt(TIP, 2, sha('2')), receipt(TIP, 1, sha('1')), receipt(OTHER, 3, sha('3')), receipt(TIP, 4)] }
    assert.deepEqual([lastMergeBase(record, TIP), lastMergeBase(record, sha('9'))], [sha('2'), null])
  })
})

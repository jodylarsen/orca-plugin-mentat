import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { judgeWorktree, outermost, planFingerprint, planRetirement, renderPlan, type GitView, type RetireFacts, type ReviewRecord, type TerminalRow, type WorktreeRow } from './worktree-retire'

const TIP = 'c'.repeat(40)
const PATH = '/w/ocuio/review-ocuio-362-claude'
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0)
const HOUR = 3600 * 1000
const MARKER = 'a1'.repeat(16)
const GITDIR = '/repo/.git/worktrees/review-ocuio-362-claude'

const wt = (over: Partial<WorktreeRow> = {}): WorktreeRow => ({ id: `r::${PATH}`, path: PATH, repo: 'ocuio', name: 'review-ocuio-362-claude', branch: '', isMain: false, isArchived: false, kind: 'git', agents: [], ...over })
const git = (over: Partial<GitView> = {}): GitView => ({
  tip: TIP, branch: '', base: 'main', dirty: 0, untracked: 0, mergedIntoBase: false, aheadOfBase: 3, mainCheckout: false,
  liveBaseTip: 'b'.repeat(40), baseRefTip: 'b'.repeat(40), ignoredEntries: [], hasOwnWork: false,
  headOnOrigin: true, gitDir: GITDIR, marker: MARKER, unpreservedWork: false, untrackedEntries: [], lastChangeMs: NOW - 30 * HOUR, moveProblem: null, ...over
})
const record = (over: Partial<ReviewRecord> = {}): ReviewRecord => ({ purpose: 'review', repo: 'ocuio', pr: '362', head: TIP, outDir: `${PATH}/out`, gitDir: GITDIR, marker: MARKER, recordedAtMs: NOW - 40 * HOUR, ...over })
const term = (over: Partial<TerminalRow> = {}): TerminalRow => ({ handle: 'term_1', worktreePath: PATH, title: 'Setup', connected: false, orphaned: false, ...over })

function facts(over: Partial<RetireFacts> = {}, g: GitView = git(), rec: ReviewRecord | null = record()): RetireFacts {
  return {
    worktrees: [wt()], terminals: [], git: new Map([[PATH, g]]), pendingAskHandles: new Set(), asksRead: true, holds: new Set(), finished: new Set(),
    allowProtected: new Set(), callerPath: '/w/me', queueRoot: '/home/u/reports/orca-review-queue', reviewRecords: new Map(rec === null ? [] : [[PATH, rec]]), nowMs: NOW, quietMs: 24 * HOUR, ...over
  }
}
const codes = (f: RetireFacts): string[] => judgeWorktree(f, f.worktrees[0]).reasons.map((r) => r.code)

describe('a detached review worktree', () => {
  it('is retired when its record fits, HEAD is on origin, it is clean and quiet', () => {
    const v = judgeWorktree(facts(), wt())
    assert.equal(v.verdict, 'retire')
    assert.equal(v.review, 'record')
  })

  it('stays a keep without a record, with the detached reasons it always had', () => {
    assert.ok(codes(facts({}, git(), null)).includes('no-branch'))
  })

  it('does not trust a record written for another checkout, as when a link was put in the old place', () => {
    assert.ok(codes(facts({}, git(), record({ gitDir: '/repo/.git/worktrees/other' }))).includes('no-branch'))
    assert.ok(codes(facts({}, git({ gitDir: null }))).includes('no-branch'))
  })

  it('does not trust a record whose marker is not the one inside the checkout, as when git reused the folder name', () => {
    assert.ok(codes(facts({}, git({ marker: 'b2'.repeat(16) }))).includes('no-branch'))
    assert.ok(codes(facts({}, git({ marker: null }))).includes('no-branch'))
  })

  it('keeps a worktree whose reflog holds work that nothing else keeps, or where that is unknown', () => {
    assert.ok(codes(facts({}, git({ unpreservedWork: true }))).includes('unpreserved-work'))
    assert.ok(codes(facts({}, git({ unpreservedWork: null }))).includes('unpreserved-unknown'))
    assert.ok(codes(facts({}, git({ unpreservedWork: undefined }))).includes('unpreserved-unknown'))
  })

  it('does not trust a record whose head is not the worktree\'s HEAD', () => {
    assert.ok(codes(facts({}, git(), record({ head: 'd'.repeat(40) }))).includes('no-branch'))
  })

  it('keeps a worktree whose HEAD is not proven to be on origin, or whose answer is unknown', () => {
    assert.ok(codes(facts({}, git({ headOnOrigin: false }))).includes('not-on-origin'))
    assert.ok(codes(facts({}, git({ headOnOrigin: null }))).includes('origin-unknown'))
    assert.ok(codes(facts({}, git({ headOnOrigin: undefined }))).includes('origin-unknown'))
    assert.ok(!codes(facts({}, git({ headOnOrigin: null }))).includes('not-on-origin'), 'unknown is not told as a no')
  })

  it('keeps tracked changes and an unknown tree, but not untracked or ignored files', () => {
    assert.ok(codes(facts({}, git({ dirty: 1 }))).includes('dirty'))
    assert.ok(codes(facts({}, git({ treeUnknown: 'filter' }))).includes('tree-unknown'))
    const v = judgeWorktree(facts({}, git({ untracked: 2, untrackedEntries: ['out/a.json', 'notes.md'], ignoredEntries: ['cache.bin', 'node_modules/'] })), wt())
    assert.equal(v.verdict, 'retire')
    assert.deepEqual(v.moveEntries, ['out/a.json', 'notes.md', 'cache.bin'])
  })

  it('keeps it when the files cannot be listed or cannot be moved safely', () => {
    assert.ok(codes(facts({}, git({ untracked: 2, untrackedEntries: [] }))).includes('unmovable'))
    assert.ok(codes(facts({}, git({ moveProblem: 'out/link is a symbolic link' }))).includes('unmovable'))
  })

  it('keeps a worktree that holds the review queue, or when there is none', () => {
    assert.ok(codes(facts({ queueRoot: '/w/ocuio/review-ocuio-362-claude/reports/orca-review-queue' })).includes('unmovable'))
    assert.ok(codes(facts({ queueRoot: PATH })).includes('unmovable'))
    assert.ok(codes(facts({ queueRoot: undefined })).includes('unmovable'))
    assert.ok(!codes(facts({ queueRoot: '/w/ocuio/review-ocuio-362-claude-2/q' })).includes('unmovable'))
  })

  it('waits for the quiet time, counted from the later of the last change and the record', () => {
    assert.ok(codes(facts({}, git({ lastChangeMs: NOW - 2 * HOUR }))).includes('not-quiet'))
    assert.ok(codes(facts({}, git(), record({ recordedAtMs: NOW - 2 * HOUR }))).includes('not-quiet'))
    assert.ok(codes(facts({}, git({ lastChangeMs: null }))).includes('quiet-unknown'))
    assert.ok(codes(facts({ nowMs: undefined })).includes('quiet-unknown'))
    assert.equal(judgeWorktree(facts({ quietMs: 1 * HOUR }, git({ lastChangeMs: NOW - 2 * HOUR })), wt()).verdict, 'retire')
    assert.equal(judgeWorktree(facts({ quietMs: 24 * HOUR }, git({ lastChangeMs: NOW - 24 * HOUR })), wt()).verdict, 'retire')
  })

  it('keeps a worktree whose queue lies in its private git folder, with or without files to move, or whose git folder is unknown', () => {
    const inGit = facts({ queueRoot: `${GITDIR}/queue` }, git())
    assert.ok(codes(inGit).includes('unmovable'))
    assert.ok(codes(facts({ finished: new Set(['ocuio/review-ocuio-362-claude']) }, git({ gitDir: null as any }))).includes('unmovable'), 'null is what the reader gives')
    // a worktree named in the request has no record to match, so only the git folder itself can be missing
    assert.ok(codes(facts({ finished: new Set(['ocuio/review-ocuio-362-claude']) }, git({ gitDir: '' }))).includes('unmovable'))
    assert.deepEqual(codes(facts({}, git())), [], 'a worktree with nothing against it')
  })

  it('still keeps for every blocker that applies to any worktree', () => {
    assert.ok(codes(facts({ holds: new Set(['ocuio/review-ocuio-362-claude']) })).includes('hold'))
    assert.ok(codes(facts({ callerPath: PATH })).includes('caller'))
    assert.ok(codes(facts({}, git(), record())).length === 0)
    const protectedRepo = facts()
    protectedRepo.worktrees = [wt({ repo: 'ITMC' })]
    assert.ok(codes(protectedRepo).includes('protected-repo'))
    const live = facts()
    live.worktrees = [wt({ agents: [{ state: 'working', live: true }] })]
    assert.ok(codes(live).includes('live-agent'))
  })

  it('closes a connected Setup shell, but a connected agent terminal keeps it', () => {
    const setup = judgeWorktree(facts({ terminals: [term({ connected: true })] }), wt())
    assert.equal(setup.verdict, 'retire')
    assert.deepEqual(setup.closeConnected, ['term_1'])
    assert.ok(codes(facts({ terminals: [term({ connected: true, title: 'Claude' })] })).includes('live-agent'))
  })

  it('keeps it while a connected terminal has an open question, or the questions are unread', () => {
    assert.ok(codes(facts({ terminals: [term({ connected: true })], pendingAskHandles: new Set(['term_1']) })).includes('open-ask'))
    assert.ok(codes(facts({ terminals: [term({ connected: true })], asksRead: false })).includes('asks-unread'))
  })

  it('is judged as a branch worktree when it has one', () => {
    const f = facts()
    f.worktrees = [wt({ branch: 'x' })]
    f.git = new Map([[PATH, git({ branch: 'x' })]])
    assert.equal(judgeWorktree(f, f.worktrees[0]).review, null)
  })
})

describe('a recorded worktree that the request names too', () => {
  it('is retired without the quiet time, but a record-only run keeps the quiet time', () => {
    const recent = git({ lastChangeMs: NOW - HOUR })
    const named = facts({ finished: new Set(['ocuio/review-ocuio-362-claude']) }, recent)
    assert.equal(judgeWorktree(named, named.worktrees[0]).verdict, 'retire')
    const only = facts({ finished: new Set(['ocuio/review-ocuio-362-claude']), reviewOnly: true }, recent)
    assert.ok(codes(only).includes('not-quiet'))
  })
})

describe('a record-only run ignores the request\'s own list everywhere', () => {
  it('does not let finished close a connected agent terminal', () => {
    const f = facts({ reviewOnly: true, finished: new Set(['ocuio/review-ocuio-362-claude']), terminals: [term({ connected: true, title: 'Claude' })] })
    assert.ok(codes(f).includes('live-agent'))
  })
})

describe('outermost', () => {
  it('stays fast on a long list', () => {
    const many = Array.from({ length: 50_000 }, (_, i) => `out/dir${i % 50}/file${i}.json`)
    const started = Date.now()
    assert.equal(outermost([...many, 'out/dir1/']).length, many.length - many.filter((m) => m.startsWith('out/dir1/')).length + 1)
    assert.ok(Date.now() - started < 1500)
  })

  it('drops what lies under a folder entry, and repeats', () => {
    assert.deepEqual(outermost(['out/', 'out/debug.log', 'notes.md', 'notes.md', 'outer.txt']), ['out/', 'notes.md', 'outer.txt'])
    assert.deepEqual(outermost(['a/b/', 'a/', 'a/b/c']), ['a/'])
  })
})

describe('a record-only run and other terminals', () => {
  it('plans no orphan terminal to close', () => {
    const f = facts({ reviewOnly: true, terminals: [term({ handle: 'term_o', worktreePath: '', title: 'u@h:~/x/workspaces/other/feature-x', orphaned: true })] })
    assert.equal(planRetirement(f).orphans.length, 0)
    const full = facts({ terminals: [term({ handle: 'term_o', worktreePath: '', title: 'u@h:~/x/workspaces/other/feature-x', orphaned: true })] })
    assert.equal(planRetirement(full).orphans.length, 1)
  })
})

describe('a detached worktree without a record', () => {
  it('is retired only when the request names it, and then without the quiet time', () => {
    const named = facts({ finished: new Set(['ocuio/review-ocuio-362-claude']) }, git({ lastChangeMs: NOW }), null)
    const v = judgeWorktree(named, named.worktrees[0])
    assert.equal(v.verdict, 'retire')
    assert.equal(v.review, 'named')
  })

  it('is kept when named but HEAD is not on origin, as the two on an unmerged commit', () => {
    const f = facts({ finished: new Set(['ocuio/review-ocuio-362-claude']) }, git({ headOnOrigin: false }), null)
    assert.ok(codes(f).includes('not-on-origin'))
  })

  it('is never retired by a run that takes review records only', () => {
    const f = facts({ finished: new Set(['ocuio/review-ocuio-362-claude']), reviewOnly: true }, git(), null)
    assert.ok(codes(f).includes('not-review'))
    const withRecord = facts({ reviewOnly: true })
    assert.equal(judgeWorktree(withRecord, withRecord.worktrees[0]).verdict, 'retire')
  })
})

describe('a review-only run with no caller', () => {
  it('does not take the current folder for the caller', () => {
    assert.ok(!codes(facts({ callerPath: '', reviewOnly: true })).includes('caller'))
  })

  it('keeps a branch worktree that would be retired in a full run', () => {
    const f = facts({ reviewOnly: true }, git({ branch: 'b', mergedIntoBase: true, aheadOfBase: 0, hasOwnWork: true, liveBaseTip: 'b'.repeat(40) }), null)
    f.worktrees = [wt({ branch: 'b' })]
    assert.ok(codes(f).includes('not-review'))
  })
})

describe('the plan of review worktrees', () => {
  it('binds the fingerprint to the files that will be moved and to how it counted', () => {
    const who = new Map([[PATH, { id: `r::${PATH}`, branch: '', tip: TIP }]])
    const a = planFingerprint(planRetirement(facts({}, git({ untracked: 1, untrackedEntries: ['a'] }))), who)
    const b = planFingerprint(planRetirement(facts({}, git({ untracked: 1, untrackedEntries: ['b'] }))), who)
    assert.notEqual(a, b)
  })

  it('says what it will move', () => {
    const text = renderPlan(planRetirement(facts({}, git({ untracked: 1, untrackedEntries: ['a'] }))), { apply: false })
    assert.match(text, /RETIRE ocuio\/review-ocuio-362-claude/)
    assert.match(text, /move 1 untracked\/ignored path/)
  })
})

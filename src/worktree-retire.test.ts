import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PROTECTED_REPOS,
  backlogLine,
  judgeWorktree,
  moveEntriesOf,
  parseTerminals,
  parseWorktrees,
  entryMatches,
  namesOneWorktree,
  orphanSkip,
  orphanTerminals,
  planFingerprint,
  planRetirement,
  titleWorkspace,
  renderPlan,
  type GitView,
  type RetireFacts,
  type TerminalRow,
  type WorktreeRow
} from './worktree-retire'

const TIP = 'a'.repeat(40)
const MAIN_TIP = 'b'.repeat(40)

const wt = (over: Partial<WorktreeRow> = {}): WorktreeRow => ({
  id: 'r1::/w/agentic-dev/done-one',
  path: '/w/agentic-dev/done-one',
  repo: 'agentic-dev',
  name: 'done-one',
  branch: 'done-one',
  isMain: false,
  isArchived: false,
  kind: 'git',
  agents: [],
  ...over
})

const git = (over: Partial<GitView> = {}): GitView => ({
  tip: TIP,
  branch: 'done-one',
  base: 'main',
  dirty: 0,
  untracked: 0,
  mergedIntoBase: true,
  aheadOfBase: 0,
  mainCheckout: false,
  liveBaseTip: MAIN_TIP,
  baseRefTip: MAIN_TIP,
  ignoredEntries: [],
  hasOwnWork: true,
  ...over
})

const term = (over: Partial<TerminalRow> = {}): TerminalRow => ({
  handle: 'term_1',
  worktreePath: '/w/agentic-dev/done-one',
  title: 'Agent work',
  connected: false,
  orphaned: false,
  ...over
})

function facts(over: Partial<RetireFacts> = {}, rows: WorktreeRow[] = [wt()]): RetireFacts {
  return {
    worktrees: rows,
    terminals: [],
    git: new Map(rows.map((r) => [r.path, git()])),
    pendingAskHandles: new Set(),
    asksRead: true,
    holds: new Set(),
    finished: new Set(),
    allowProtected: new Set(),
    callerPath: '/w/orca-supervisor-plugin/me',
    ...over
  }
}

const reasonsOf = (f: RetireFacts, path = '/w/agentic-dev/done-one'): string[] => judgeWorktree(f, f.worktrees.find((w) => w.path === path)!).reasons.map((r) => r.code)

describe('judgeWorktree', () => {
  it('retires a merged, clean, pushed worktree with only disconnected terminals', () => {
    const f = facts({ terminals: [term(), term({ handle: 'term_2' })] })
    const v = judgeWorktree(f, f.worktrees[0])
    assert.equal(v.verdict, 'retire')
    assert.deepEqual(v.reasons, [])
    assert.deepEqual(v.closeTerminals, ['term_1', 'term_2'])
  })

  it('refuses the main checkout, by Orca flag and by git fact', () => {
    assert.deepEqual(reasonsOf(facts({}, [wt({ isMain: true })])), ['main-checkout'])
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ mainCheckout: true }))
    assert.ok(reasonsOf(f).includes('main-checkout'))
  })

  it('refuses the caller\'s own worktree, however the path is spelled', () => {
    const f = facts({ callerPath: '/w/agentic-dev/done-one/' })
    assert.ok(reasonsOf(f).includes('caller'))
    assert.ok(reasonsOf(facts({ callerPath: '/w/agentic-dev/done-one/src/../' })).includes('caller'))
  })

  it('refuses every protected repo, and only an explicit override lifts it', () => {
    for (const repo of PROTECTED_REPOS) {
      const rows = [wt({ repo })]
      assert.ok(reasonsOf(facts({}, rows)).includes('protected-repo'), repo)
      assert.ok(!reasonsOf(facts({ allowProtected: new Set([repo]) }, rows)).includes('protected-repo'), repo)
    }
    assert.ok(reasonsOf(facts({}, [wt({ repo: 'itmc' })])).includes('protected-repo'), 'case is ignored')
  })

  it('refuses a held worktree by repo/name or path, and a held project', () => {
    assert.ok(reasonsOf(facts({ holds: new Set(['agentic-dev/done-one']) })).includes('hold'))
    assert.ok(reasonsOf(facts({ holds: new Set(['/w/agentic-dev/done-one']) })).includes('hold'))
    assert.ok(reasonsOf(facts({ holds: new Set(['agentic-dev']) })).includes('hold'))
    assert.ok(!reasonsOf(facts({ holds: new Set(['done-one']) })).includes('hold'), 'a bare name is ambiguous and never matches')
  })

  it('refuses anything that is not a git worktree or is archived', () => {
    assert.ok(reasonsOf(facts({}, [wt({ kind: 'folder-workspace' })])).includes('not-git'))
    assert.ok(reasonsOf(facts({}, [wt({ isArchived: true })])).includes('archived'))
  })

  it('refuses when git could not be read', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', { error: 'not the top of a work tree' })
    assert.deepEqual(reasonsOf(f), ['git-unread'])
    f.git.delete('/w/agentic-dev/done-one')
    assert.deepEqual(reasonsOf(f), ['git-unread'])
  })

  it('refuses a detached HEAD and the base branch itself', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ branch: '' }))
    assert.ok(reasonsOf(f).includes('no-branch'))
    f.git.set('/w/agentic-dev/done-one', git({ branch: 'main' }))
    assert.ok(reasonsOf(f).includes('base-branch'))
  })

  it('refuses unless the tip is in the live base, never a stale tracking ref', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ mergedIntoBase: false, aheadOfBase: 2 }))
    assert.ok(reasonsOf(f).includes('not-merged'))
    f.git.set('/w/agentic-dev/done-one', git({ mergedIntoBase: null, aheadOfBase: null }))
    assert.ok(reasonsOf(f).includes('not-merged'))
    f.git.set('/w/agentic-dev/done-one', git({ liveBaseTip: null }))
    assert.ok(reasonsOf(f).includes('base-unverified'))
    f.git.set('/w/agentic-dev/done-one', git({ liveBaseTip: 'c'.repeat(40) }))
    assert.ok(reasonsOf(f).includes('base-unverified'), 'origin moved since the last fetch')
    f.git.set('/w/agentic-dev/done-one', git({ aheadOfBase: 1 }))
    assert.ok(reasonsOf(f).includes('not-merged'), 'work only on this branch')
  })

  it('refuses dirty, unknown, untracked and ignored-but-not-disposable files', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ dirty: 1 }))
    assert.ok(reasonsOf(f).includes('dirty'))
    f.git.set('/w/agentic-dev/done-one', git({ treeUnknown: 'a filter' }))
    assert.ok(reasonsOf(f).includes('tree-unknown'))
    f.git.set('/w/agentic-dev/done-one', git({ untracked: 3 }))
    assert.ok(reasonsOf(f).includes('untracked'))
    f.git.set('/w/agentic-dev/done-one', git({ ignoredEntries: ['node_modules/', 'target/', 'packages/x/node_modules/'] }))
    assert.equal(reasonsOf(f).length, 0, 'disposable build output directories do not block, nested or not')
  })

  describe('ignored files of a merged worktree', () => {
    const PATH = '/w/agentic-dev/done-one'
    const movable = { gitDir: '/repo/.git/worktrees/done-one', moveProblem: null }
    const judged = (view: Partial<GitView>, over: Partial<RetireFacts> = {}) => {
      const f = facts({ queueRoot: '/home/u/reports/orca-review-queue', ...over })
      f.git.set(PATH, git({ gitDir: movable.gitDir, ...view }))
      return judgeWorktree(f, f.worktrees[0])
    }

    // Shapes recorded on 2027-01-01 from the three worktrees that were kept only for ignored files.
    it('is not kept for the settings file the agent tool wrote, nor for a folder the repository declares regenerable', () => {
      const a = judged({ ignoredEntries: ['.claude/settings.local.json'] })
      assert.equal(a.verdict, 'retire')
      assert.deepEqual(a.moveEntries, [])
      const b = judged({ ignoredEntries: ['scripts/ci-k8s/schemas/a.json', 'scripts/ci-k8s/schemas/b.json', 'target/'], regenerable: ['scripts/ci-k8s/schemas/'] })
      assert.equal(b.verdict, 'retire')
      assert.deepEqual(b.moveEntries, [])
    })

    it('moves any other ignored file aside instead of keeping the worktree', () => {
      const v = judged({ ignoredEntries: ['notes.local.md', '.claude/settings.local.json', 'out/a', 'out/b'], ...movable })
      assert.equal(v.verdict, 'retire')
      assert.deepEqual([...v.moveEntries].sort(), ['notes.local.md', 'out/a', 'out/b'])
    })

    it('keeps it when its files cannot be moved: no queue, no git folder, a link, a queue inside it', () => {
      const entries = { ignoredEntries: ['notes.local.md'] }
      const codes = (view: Partial<GitView>, over: Partial<RetireFacts> = {}): string[] => judged({ ...entries, ...view }, over).reasons.map((r) => r.code)
      assert.ok(codes(movable, { queueRoot: undefined }).includes('unmovable'))
      assert.ok(codes(movable, { queueRoot: `${PATH}/q` }).includes('unmovable'))
      assert.ok(codes({ moveProblem: null, gitDir: null }).includes('unmovable'), 'the git folder is not known')
      assert.ok(codes({ ...movable, moveProblem: 'x is a symbolic link' }).includes('unmovable'))
      assert.ok(!codes(movable).includes('unmovable'))
    })

    it('keeps it while an ignored folder could not be looked through, whatever the repository declares', () => {
      const v = judged({ ignoredEntries: [], regenerable: ['gen/'], ignoredOpaque: ['gen/: gen/link is a link or a special file'] })
      assert.equal(v.verdict, 'keep')
      assert.ok(v.reasons.some((r) => r.code === 'ignored-unread'))
    })

    it('applies none of this to a detached review worktree: its agent files and declared paths are moved like any other file', () => {
      assert.deepEqual(moveEntriesOf({ ...git({ branch: '', ignoredEntries: ['.claude/settings.local.json', 'reports/', 'target/'], regenerable: ['reports/'] }) }).sort(), ['.claude/settings.local.json', 'reports/'])
    })

    it('still keeps a worktree with untracked files, whatever is ignored', () => {
      assert.ok(judged({ untracked: 1, ignoredEntries: ['.claude/settings.local.json'] }).reasons.some((r) => r.code === 'untracked'))
    })

    it('keeps it when the review queue lies inside it or its git folder, with nothing to move', () => {
      const codes = (over: Partial<RetireFacts>, view: Partial<GitView> = {}): string[] => judged({ ignoredEntries: ['target/'], gitDir: '/repo/.git/worktrees/done-one', ...view }, over).reasons.map((r) => r.code)
      assert.ok(codes({ queueRoot: `${PATH}/target/queue` }).includes('unmovable'))
      assert.ok(codes({ queueRoot: '/repo/.git/worktrees/done-one/queue' }).includes('unmovable'))
      assert.deepEqual(codes({ queueRoot: '/home/u/q' }), [])
      assert.ok(codes({ queueRoot: '/home/u/q' }, { gitDir: null }).includes('unmovable'), 'a git folder that could not be read keeps it')
    })

    it('binds the moved files to the plan, so a new ignored file after the plan is a change', () => {
      const base = { ...movable, ignoredEntries: ['a.local'] }
      const one = planFingerprint({ verdicts: [judged(base)], orphans: [] }, new Map())
      const two = planFingerprint({ verdicts: [judged({ ...base, ignoredEntries: ['a.local', 'b.local'] })], orphans: [] }, new Map())
      assert.notEqual(one, two)
    })
  })

  it('refuses a live agent that is working or waiting, with or without an allowlist', () => {
    const rows = [wt({ agents: [{ state: 'working', live: true }] })]
    const f = facts({ terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) }, rows)
    assert.ok(reasonsOf(f).includes('live-agent'))
    const waiting = [wt({ agents: [{ state: 'waiting', live: true }] })]
    assert.ok(reasonsOf(facts({ terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) }, waiting)).includes('live-agent'))
  })

  it('treats every agent state but done as live, blocked included', () => {
    for (const state of ['working', 'waiting', 'blocked', 'something-new']) {
      const rows = [wt({ agents: [{ state, live: false }] })]
      assert.ok(reasonsOf(facts({}, rows)).includes('live-agent'), state)
    }
    assert.ok(!reasonsOf(facts({}, [wt({ agents: [{ state: 'done', live: false }] })])).includes('live-agent'))
  })

  it('refuses a connected terminal unless the worktree is named finished', () => {
    const f = facts({ terminals: [term({ connected: true })] })
    const v = judgeWorktree(f, f.worktrees[0])
    assert.ok(v.reasons.some((r) => r.code === 'live-agent'))
    assert.deepEqual(v.closeTerminals, [])
    assert.deepEqual(v.connected, ['term_1'])
    const g = facts({ terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) })
    const w = judgeWorktree(g, g.worktrees[0])
    assert.equal(w.verdict, 'retire')
    assert.deepEqual(w.closeTerminals, [], 'a connected agent is never closed here')
    assert.deepEqual(w.connected, ['term_1'], 'it is reported; Orca stops it with the worktree')
  })

  it('refuses a finished worker that has an open ask, or when asks could not be read', () => {
    const base = { terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) }
    assert.ok(reasonsOf(facts({ ...base, pendingAskHandles: new Set(['term_1']) })).includes('open-ask'))
    assert.ok(reasonsOf(facts({ ...base, asksRead: false })).includes('asks-unread'))
  })

  it('closes a connected Setup shell only of a worktree named finished and without a live agent', () => {
    const named = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })], finished: new Set(['agentic-dev/done-one']) })
    const v = judgeWorktree(named, named.worktrees[0])
    assert.equal(v.verdict, 'retire')
    assert.deepEqual(v.closeTerminals, ['setup'])
    const unnamed = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })] })
    const u = judgeWorktree(unnamed, unnamed.worktrees[0])
    assert.equal(u.verdict, 'keep', 'a Setup title proves nothing: its script may still run')
    assert.deepEqual(u.closeTerminals, [])
    const beside = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })], finished: new Set(['agentic-dev/done-one']) }, [wt({ agents: [{ state: 'working', live: true }] })])
    assert.equal(judgeWorktree(beside, beside.worktrees[0]).verdict, 'keep')
  })

  it('gives a connected Setup shell the same ask checks as any connected terminal', () => {
    const base = { terminals: [term({ handle: 'setup', title: 'Setup', connected: true })], finished: new Set(['agentic-dev/done-one']) }
    assert.ok(reasonsOf(facts({ ...base, pendingAskHandles: new Set(['setup']) })).includes('open-ask'))
    assert.ok(reasonsOf(facts({ ...base, asksRead: false })).includes('asks-unread'))
  })

  it('treats a terminal that is both connected and orphaned as connected', () => {
    const f = facts({ terminals: [term({ connected: true, orphaned: true })] })
    const v = judgeWorktree(f, f.worktrees[0])
    assert.ok(v.reasons.some((r) => r.code === 'live-agent'))
    assert.deepEqual(v.closeTerminals, [])
  })

  it('does not take a new worktree at the base tip for finished work unless it is named', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ tip: MAIN_TIP }))
    assert.ok(reasonsOf(f).includes('no-own-work'))
    const named = facts({ finished: new Set(['agentic-dev/done-one']) })
    named.git.set('/w/agentic-dev/done-one', git({ tip: MAIN_TIP }))
    assert.deepEqual(reasonsOf(named), [])
  })

  it('does not take an unused worktree for finished work, even after the base moved past it', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ hasOwnWork: false }))
    assert.ok(reasonsOf(f).includes('no-own-work'), 'the branch log records no commit of its own')
    f.git.set('/w/agentic-dev/done-one', git({ hasOwnWork: null }))
    assert.ok(reasonsOf(f).includes('no-own-work'), 'an unreadable log is no evidence')
    const named = facts({ finished: new Set(['agentic-dev/done-one']) })
    named.git.set('/w/agentic-dev/done-one', git({ hasOwnWork: false }))
    assert.deepEqual(reasonsOf(named), [])
  })

  it('leaves the orphans of a folder with an absolute-path hold alone', () => {
    const skip = orphanSkip({ holds: new Set(['/home/me/orca/workspaces/p/gone']), allowProtected: new Set() })
    assert.equal(skip('p/gone'), true)
    assert.equal(skip('p/other'), false)
  })

  it('matches a hold, but not a finished entry, by the folder\'s name as well as Orca\'s display name', () => {
    const rows2 = [wt({ name: 'Display Name', path: '/w/agentic-dev/folder-name' })]
    assert.equal(entryMatches('finished', 'agentic-dev/folder-name', rows2), false)
    const rows = [wt({ name: 'Display Name', path: '/w/agentic-dev/folder-name' })]
    for (const entry of ['agentic-dev/Display Name', 'agentic-dev/folder-name']) {
      const f = facts({ holds: new Set([entry]) }, rows)
      f.git.set('/w/agentic-dev/folder-name', git())
      assert.ok(judgeWorktree(f, rows[0]).reasons.some((r) => r.code === 'hold'), entry)
    }
  })

  it('binds a closing Setup shell\'s connection to the plan', () => {
    const f = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })], finished: new Set(['agentic-dev/done-one']) })
    assert.deepEqual(judgeWorktree(f, f.worktrees[0]).closeConnected, ['setup'])
    const g = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: false })] })
    assert.deepEqual(judgeWorktree(g, g.worktrees[0]).closeConnected, [])
  })

  it('refuses when Orca and git disagree about the branch', () => {
    const f = facts()
    f.git.set('/w/agentic-dev/done-one', git({ branch: 'other' }))
    assert.ok(reasonsOf(f).includes('branch-mismatch'))
  })

  it('lets a repository name finish nothing: only repo/name or a path names a finished worktree', () => {
    const rows = [wt(), wt({ id: 'r1::/w/agentic-dev/b', path: '/w/agentic-dev/b', name: 'b', branch: 'b' })]
    const f = facts({ terminals: [term({ connected: true }), term({ handle: 't2', worktreePath: '/w/agentic-dev/b', connected: true })], finished: new Set(['agentic-dev']) }, rows)
    f.git.set('/w/agentic-dev/b', git({ branch: 'b' }))
    assert.ok(reasonsOf(f).includes('live-agent'))
    assert.ok(reasonsOf(f, '/w/agentic-dev/b').includes('live-agent'))
    assert.equal(namesOneWorktree('agentic-dev'), false)
    assert.equal(namesOneWorktree('done-one'), false)
    assert.equal(namesOneWorktree('agentic-dev/done-one'), true)
    assert.equal(namesOneWorktree('/w/agentic-dev/done-one'), true)
  })

  it('lets a hold take a repository by name or by a paused project\'s slug', () => {
    assert.ok(reasonsOf(facts({ holds: new Set(['Agentic-Dev']) })).includes('hold'))
    const rows = [wt({ repo: 'Book Tidal Court' })]
    assert.ok(reasonsOf(facts({ holds: new Set(['book-tidal-court']) }, rows)).includes('hold'))
  })

  it('knows which request entries match nothing', () => {
    const rows = [wt()]
    assert.equal(entryMatches('holds', 'agentic-dev', rows), true)
    assert.equal(entryMatches('holds', 'agentic-dev/typo', rows), false)
    assert.equal(entryMatches('finished', 'agentic-dev', rows), false)
    assert.equal(entryMatches('finished', '/w/agentic-dev/done-one', rows), true)
  })

  it('keeps every reason, not only the first', () => {
    const f = facts({ holds: new Set(['agentic-dev']) })
    f.git.set('/w/agentic-dev/done-one', git({ dirty: 2, mergedIntoBase: false }))
    assert.deepEqual(reasonsOf(f).sort(), ['dirty', 'hold', 'not-merged'])
  })
})

describe('planRetirement', () => {
  it('judges every worktree and lists orphan terminals of workspace folders that are gone', () => {
    const rows = [wt(), wt({ id: 'r1::/w/ocuio/live', path: '/w/ocuio/live', repo: 'ocuio', name: 'live' })]
    const orphan = (handle: string, title: string, over: Partial<TerminalRow> = {}) => term({ handle, worktreePath: '', title, orphaned: true, ...over })
    const f = facts(
      {
        terminals: [
          orphan('orph', 'me@host:~/orca/workspaces/ocuio/gone'),
          orphan('orph2', 'me@host:~/orca/workspaces/ocuio/live'),
          orphan('sub', 'me@host:~/orca/workspaces/ocuio/live/packages/app'),
          orphan('conn', 'me@host:~/orca/workspaces/ocuio/gone2', { connected: true }),
          orphan('build', 'Build: complete'),
          orphan('home', 'me@host:~'),
          orphan('downloads', 'me@host:~/Downloads'),
          orphan('vim', 'vim: notes.md')
        ]
      },
      rows
    )
    f.git.set('/w/ocuio/live', git())
    const plan = planRetirement(f)
    assert.equal(plan.verdicts.length, 2)
    assert.deepEqual(plan.orphans.map((o) => o.handle), ['orph'])
  })

  it('names the workspace folder of a title only for a workspaces path', () => {
    assert.equal(titleWorkspace('me@h:~/orca/workspaces/p/a'), 'p/a')
    assert.equal(titleWorkspace('me@h:/home/me/orca/workspaces/p/a/src'), 'p/a')
    for (const t of ['Build: complete', 'me@h:~', 'me@h:~/p', '', 'me@h:~/workspaces/p']) assert.equal(titleWorkspace(t), null, t)
    assert.deepEqual(orphanTerminals([], []), [])
  })
})

describe('parsing orca output', () => {
  const row = (over: Record<string, unknown> = {}) => ({ worktreeId: 'r::/p/a', path: '/p/a', repo: 'a', displayName: 'wa', branch: 'refs/heads/feat/x', isMainWorktree: false, isArchived: false, workspaceKind: 'git', agents: [{ state: 'done', hasLivePty: true }, { state: 'working' }], ...over })

  it('reads worktree ps rows', () => {
    const rows = parseWorktrees({ worktrees: [row(), row({ worktreeId: 'r::/p/b', path: '/p/b', isMainWorktree: true, branch: '', agents: [] })] })
    assert.equal(rows[0].branch, 'feat/x')
    assert.deepEqual(rows[0].agents, [{ state: 'done', live: true }, { state: 'working', live: undefined }])
    assert.equal(rows[1].isMain, true)
  })

  it('throws on anything incomplete, so no missing field reads as inactive', () => {
    assert.throws(() => parseWorktrees({}), /worktrees/)
    assert.throws(() => parseWorktrees({ worktrees: [row({ agents: undefined })] }), /agents/)
    assert.throws(() => parseWorktrees({ worktrees: [row({ agents: [{ hasLivePty: false }] })] }), /state/)
    assert.throws(() => parseWorktrees({ worktrees: [row({ path: '' })] }), /path or id/)
    assert.throws(() => parseWorktrees({ worktrees: [null] }), /path or id/)
    assert.throws(() => parseWorktrees({ worktrees: [row()], truncated: true }), /truncated/)
    for (const missing of ['repo', 'displayName', 'branch', 'workspaceKind']) assert.throws(() => parseWorktrees({ worktrees: [row({ [missing]: undefined })] }), /missing/, missing)
    for (const missing of ['isArchived', 'isMainWorktree']) assert.throws(() => parseWorktrees({ worktrees: [row({ [missing]: undefined })] }), /isArchived or isMainWorktree/, missing)
  })

  it('reads terminals and throws on a missing flag or handle', () => {
    const t = parseTerminals({ terminals: [{ handle: 'h', worktreePath: '/p', title: 'T', connected: true, orphaned: false }] })
    assert.deepEqual(t, [{ handle: 'h', worktreePath: '/p', title: 'T', connected: true, orphaned: false }])
    assert.throws(() => parseTerminals({ terminals: [{ handle: 3 }] }), /handle/)
    assert.throws(() => parseTerminals({ terminals: [{ handle: 'h', orphaned: false }] }), /connected/)
    assert.throws(() => parseTerminals({ terminals: [{ handle: 'h', connected: true }] }), /orphaned/)
    assert.throws(() => parseTerminals({ terminals: [null] }), /handle/)
    assert.throws(() => parseTerminals({ terminals: [], truncated: true }), /truncated/)
    assert.throws(() => parseTerminals({ terminals: [{ handle: 'h', connected: true, orphaned: false }] }), /no worktree path/)
    assert.throws(() => parseTerminals({ terminals: [{ handle: 'h', worktreePath: '', connected: true, orphaned: false }] }), /no worktree path/)
    assert.equal(parseTerminals({ terminals: [{ handle: 'h', worktreePath: '', connected: false, orphaned: true }] }).length, 1)
    assert.throws(() => parseTerminals({}), /terminals/)
  })
})

describe('planFingerprint', () => {
  const who = (over: Record<string, string> = {}) => new Map([['/w/agentic-dev/done-one', { id: 'r1::/w/agentic-dev/done-one', branch: 'done-one', tip: TIP, ...over }]])

  it('changes with the tip, the branch, the worktree id and the terminals', () => {
    const plan = planRetirement(facts())
    const a = planFingerprint(plan, who())
    assert.match(a, /^[0-9a-f]{16}$/)
    assert.equal(a, planFingerprint(plan, who()))
    assert.notEqual(a, planFingerprint(plan, who({ tip: 'c'.repeat(40) })))
    assert.notEqual(a, planFingerprint(plan, who({ branch: 'other' })), 'a branch swapped at the same tip')
    assert.notEqual(a, planFingerprint(plan, who({ id: 'r2::/w/agentic-dev/done-one' })), 'a replacement worktree at the same path')
    assert.notEqual(a, planFingerprint(planRetirement(facts({ terminals: [term()] })), who()))
  })
})

describe('reports', () => {
  it('renders one verdict line per worktree, with reasons, and says dry-run', () => {
    const f = facts({ holds: new Set(['agentic-dev/held']) }, [wt(), wt({ id: 'r1::/w/agentic-dev/held', path: '/w/agentic-dev/held', name: 'held' })])
    f.git.set('/w/agentic-dev/held', git())
    const text = renderPlan(planRetirement(f), { apply: false })
    assert.match(text, /RETIRE agentic-dev\/done-one/)
    assert.match(text, /KEEP\s+agentic-dev\/held .*hold/)
    assert.match(text, /dry run/i)
  })

  it('writes the backlog line with the SHAs and the selector', () => {
    const line = backlogLine({ at: new Date('2026-12-30T01:02:03Z'), verdict: judgeWorktree(facts(), wt()), row: wt(), git: git(), closed: ['term_1'], command: 'orca worktree rm --worktree id:r1::/w/agentic-dev/done-one --delete-branch' })
    assert.match(line, /^- 2026-12-30T01:02Z worktree-retire: RETIRED agentic-dev\/done-one/)
    assert.ok(line.includes(TIP.slice(0, 8)))
    assert.ok(line.includes(MAIN_TIP.slice(0, 8)))
    assert.ok(line.includes('term_1'))
    assert.ok(!line.includes('\n'))
  })
})

describe('judgeWorktree: integration branches', () => {
  it('never retires a worktree that is on an integration branch', () => {
    const rows = [wt({ branch: 'develop' })]
    const f = facts({ git: new Map([[rows[0].path, git({ branch: 'develop' })]]) }, rows)
    assert.ok(reasonsOf(f, rows[0].path).includes('base-branch'))
  })
})

describe('judgeWorktree: the default branch under another merge target', () => {
  it('stays protected when the work was found in develop', () => {
    const rows = [wt({ branch: 'trunk' })]
    const f = facts({ git: new Map([[rows[0].path, git({ branch: 'trunk', base: 'develop', defaultBranch: 'trunk' })]]) }, rows)
    assert.ok(reasonsOf(f, rows[0].path).includes('base-branch'))
  })
})

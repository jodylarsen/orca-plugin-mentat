import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PROTECTED_REPOS,
  backlogLine,
  judgeWorktree,
  parseTerminals,
  parseWorktrees,
  planRetirement,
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
    f.git.set('/w/agentic-dev/done-one', git({ ignoredEntries: ['notes.local.md'] }))
    assert.ok(reasonsOf(f).includes('ignored-files'))
    f.git.set('/w/agentic-dev/done-one', git({ ignoredEntries: ['node_modules/', 'target/'] }))
    assert.equal(reasonsOf(f).length, 0, 'disposable build output does not block')
  })

  it('refuses a live agent that is working or waiting, with or without an allowlist', () => {
    const rows = [wt({ agents: [{ state: 'working', live: true }] })]
    const f = facts({ terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) }, rows)
    assert.ok(reasonsOf(f).includes('live-agent'))
    const waiting = [wt({ agents: [{ state: 'waiting', live: true }] })]
    assert.ok(reasonsOf(facts({ terminals: [term({ connected: true })], finished: new Set(['agentic-dev/done-one']) }, waiting)).includes('live-agent'))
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

  it('treats a connected Setup shell of a worktree without a live agent as finished, but not other shells', () => {
    const f = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })] })
    const v = judgeWorktree(f, f.worktrees[0])
    assert.equal(v.verdict, 'retire')
    assert.deepEqual(v.closeTerminals, ['setup'])
    const g = facts({ terminals: [term({ handle: 'sh', title: 'me@host:~/x', connected: true })] })
    assert.ok(judgeWorktree(g, g.worktrees[0]).reasons.some((r) => r.code === 'live-agent'))
  })

  it('does not close a Setup shell beside a live agent, and does not retire then', () => {
    const rows = [wt({ agents: [{ state: 'working', live: true }] })]
    const f = facts({ terminals: [term({ handle: 'setup', title: 'Setup', connected: true })] }, rows)
    const v = judgeWorktree(f, f.worktrees[0])
    assert.equal(v.verdict, 'keep')
    assert.deepEqual(v.closeTerminals, [])
  })

  it('keeps every reason, not only the first', () => {
    const f = facts({ holds: new Set(['agentic-dev']) })
    f.git.set('/w/agentic-dev/done-one', git({ dirty: 2, mergedIntoBase: false }))
    assert.deepEqual(reasonsOf(f).sort(), ['dirty', 'hold', 'not-merged'])
  })
})

describe('planRetirement', () => {
  it('judges every worktree and lists orphan terminals of worktrees that are gone', () => {
    const rows = [wt(), wt({ id: 'r1::/w/ocuio/live', path: '/w/ocuio/live', repo: 'ocuio', name: 'live' })]
    const f = facts(
      {
        terminals: [
          term({ handle: 'orph', worktreePath: '', title: 'me@host:~/orca/workspaces/ocuio/gone', orphaned: true }),
          term({ handle: 'orph2', worktreePath: '', title: 'me@host:~/orca/workspaces/ocuio/live', orphaned: true }),
          term({ handle: 'conn', worktreePath: '', title: 'x', orphaned: true, connected: true })
        ]
      },
      rows
    )
    f.git.set('/w/ocuio/live', git())
    const plan = planRetirement(f)
    assert.equal(plan.verdicts.length, 2)
    assert.deepEqual(plan.orphans.map((o) => o.handle), ['orph'])
  })
})

describe('parsing orca output', () => {
  it('reads worktree ps rows and tolerates a missing field', () => {
    const rows = parseWorktrees({
      worktrees: [
        { worktreeId: 'r::/p/a', path: '/p/a', repo: 'a', displayName: 'wa', branch: 'refs/heads/feat/x', isMainWorktree: false, isArchived: false, workspaceKind: 'git', agents: [{ state: 'done', hasLivePty: true }, { state: 'working' }] },
        { worktreeId: 'r::/p/b', path: '/p/b', repo: 'b', displayName: 'wb', branch: '', isMainWorktree: true, workspaceKind: 'git' }
      ]
    })
    assert.equal(rows[0].branch, 'feat/x')
    assert.deepEqual(rows[0].agents, [{ state: 'done', live: true }, { state: 'working', live: false }])
    assert.equal(rows[1].isMain, true)
    assert.deepEqual(rows[1].agents, [])
  })

  it('throws on a shape it does not know, so nothing is judged on a guess', () => {
    assert.throws(() => parseWorktrees({}), /worktrees/)
    assert.throws(() => parseTerminals({ terminals: [{ handle: 3 }] }), /handle/)
  })

  it('reads terminals', () => {
    const t = parseTerminals({ terminals: [{ handle: 'h', worktreePath: '/p', title: 'T', connected: true, orphaned: false }] })
    assert.deepEqual(t, [{ handle: 'h', worktreePath: '/p', title: 'T', connected: true, orphaned: false }])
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

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GitRunner } from './driver-git'
import type { GitView } from './worktree-retire'
import { checkRequest, runRetirement, type RetireDeps } from './worktree-retire-run'

const TIP = 'a'.repeat(40)
const MAIN = 'b'.repeat(40)
const A = { path: '/w/p/a', repo: 'p', displayName: 'a' }
const ME = { path: '/w/me', repo: 'p', displayName: 'me' }
const ps = (rows: Array<Record<string, unknown>>) => ({
  worktrees: rows.map((r) => ({ worktreeId: `r::${r.path}`, workspaceKind: 'git', isMainWorktree: false, isArchived: false, agents: [], branch: `refs/heads/${r.displayName}`, ...r }))
})

/** A merged branch worktree `p/a` that holds ignored files; `moved` flips once its files went to the queue. */
function deps(ignored: string[], view: Partial<GitView> = {}) {
  const order: string[] = []
  const moves: Array<readonly string[]> = []
  let moved = false
  const d: RetireDeps = {
    cli: async (args) => {
      const key = args.slice(0, 2).join(' ')
      if (key === 'worktree rm') order.push('rm')
      if (key === 'worktree ps') return ps([A, ME])
      if (key === 'terminal list') return { terminals: [] }
      if (key === 'orchestration inbox') return { messages: [] }
      return {}
    },
    git: (async () => ({ code: 0, stdout: '', stderr: '' })) as GitRunner,
    gitView: async (_g, p) => ({
      tip: TIP, branch: p.split('/').pop() ?? '', base: 'main', dirty: 0, untracked: 0, mergedIntoBase: true, aheadOfBase: 0, mainCheckout: false,
      liveBaseTip: MAIN, baseRefTip: MAIN, ignoredEntries: moved ? [] : ignored, hasOwnWork: true, gitDir: '/g/a', moveProblem: null, ...view
    }),
    readHolds: () => [],
    appendBacklog: () => undefined,
    now: () => new Date('2027-01-01T01:00:00Z'),
    queueRoot: '/q',
    moveOut: (m) => {
      moves.push(m.entries)
      order.push('move')
      moved = true
      return { queueDir: '/q/p-a', moved: m.entries.length, undo: () => ({ ok: true, detail: 'put back' }) }
    }
  }
  return { d, order, moves }
}

const run = async (d: RetireDeps) => {
  const extra = { callerPath: '/w/me', finished: ['p/a'] }
  const seen = await runRetirement(d, checkRequest(extra))
  return runRetirement(d, checkRequest({ ...extra, apply: true, planHash: seen.planHash }))
}

describe('retiring a merged worktree that holds ignored files', () => {
  it('moves a file nothing marks regenerable to the queue first, then removes the worktree', async () => {
    const { d, order, moves } = deps(['notes.local.md', '.claude/settings.local.json', 'target/'])
    const out = await run(d)
    assert.equal(out.failures, 0, out.report)
    assert.deepEqual(moves, [['notes.local.md']])
    assert.deepEqual(order, ['move', 'rm'])
  })

  it('removes it with no move when only the agent file and build output are ignored', async () => {
    const { d, order, moves } = deps(['.claude/settings.local.json', 'target/'])
    const out = await run(d)
    assert.equal(out.failures, 0, out.report)
    assert.deepEqual(moves, [])
    assert.deepEqual(order, ['rm'])
  })

  it('removes nothing while an ignored folder could not be looked through', async () => {
    const { d, order } = deps([], { ignoredOpaque: ['gen/: gen/link is a link or a special file'] })
    const out = await run(d)
    assert.deepEqual(order, [])
    assert.match(out.report, /ignored-unread/)
  })
})

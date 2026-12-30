import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GitResult, GitRunner } from './driver-git'
import { checkRequest, runRetirement, type RetireDeps } from './worktree-retire-run'

const TIP = 'a'.repeat(40)
const MAIN = 'b'.repeat(40)

const ps = (rows: Array<Record<string, unknown>>) => ({
  worktrees: rows.map((r) => ({ worktreeId: `r::${r.path}`, workspaceKind: 'git', isMainWorktree: false, isArchived: false, agents: [], branch: `refs/heads/${r.displayName}`, ...r }))
})
const WT_A = { path: '/w/p/a', repo: 'p', displayName: 'a' }
const WT_B = { path: '/w/p/b', repo: 'p', displayName: 'b' }

interface Calls {
  cli: string[][]
  backlog: string[]
}

function deps(over: { ps?: unknown; terminals?: unknown[]; inbox?: unknown | Error; tip?: string; merged?: boolean; status?: string; fail?: string } = {}): { d: RetireDeps; calls: Calls } {
  const calls: Calls = { cli: [], backlog: [] }
  const git: GitRunner = async (_cwd, args): Promise<GitResult> => {
    const out = (stdout: string, code = 0): GitResult => ({ code, stdout, stderr: '' })
    const sub = args.find((a) => !a.startsWith('-') && !a.includes('='))
    if (sub === 'ls-remote') return out(`${MAIN}\trefs/heads/main\n`)
    if (sub === 'ls-files') return out('')
    return out('')
  }
  const d: RetireDeps = {
    cli: async (args) => {
      calls.cli.push(args)
      const key = args.slice(0, 2).join(' ')
      if (over.fail && args.join(' ').includes(over.fail)) throw new Error('refused by Orca')
      if (key === 'worktree ps') return over.ps ?? ps([WT_A, WT_B])
      if (key === 'terminal list') return { terminals: over.terminals ?? [] }
      if (key === 'orchestration inbox') {
        if (over.inbox instanceof Error) throw over.inbox
        return over.inbox ?? { messages: [] }
      }
      return {}
    },
    git,
    gitView: async (_git, p) => ({
      tip: over.tip ?? TIP,
      branch: p.split('/').pop() ?? '',
      base: 'main',
      dirty: 0,
      untracked: 0,
      mergedIntoBase: over.merged ?? true,
      aheadOfBase: over.merged === false ? 1 : 0,
      mainCheckout: false,
      liveBaseTip: MAIN,
      baseRefTip: MAIN,
      ignoredEntries: []
    }),
    readHolds: () => [],
    appendBacklog: (line) => void calls.backlog.push(line),
    now: () => new Date('2026-12-30T01:00:00Z')
  }
  return { d, calls }
}

const req = { callerPath: '/w/me' }

describe('checkRequest', () => {
  it('requires the caller\'s worktree and refuses unknown keys and bad types', () => {
    assert.throws(() => checkRequest({}), /callerPath/)
    assert.throws(() => checkRequest({ callerPath: 'relative' }), /absolute/)
    assert.throws(() => checkRequest({ callerPath: '/x', apply: 'yes' }), /apply/)
    assert.throws(() => checkRequest({ callerPath: '/x', force: true }), /force/)
    assert.throws(() => checkRequest({ callerPath: '/x', finished: [3] }), /finished/)
    assert.deepEqual(checkRequest({ callerPath: '/x' }), { callerPath: '/x', apply: false, finished: [], holds: [], allowProtected: [] })
  })
})

describe('runRetirement', () => {
  it('is a dry run by default: it changes nothing and says so', async () => {
    const { d, calls } = deps()
    const out = await runRetirement(d, { ...checkRequest(req) })
    assert.equal(out.applied.length, 0)
    assert.match(out.report, /RETIRE p\/a/)
    assert.match(out.report, /Dry run/)
    assert.equal(calls.cli.filter((c) => c[0] === 'worktree' && c[1] === 'rm').length, 0)
    assert.equal(calls.cli.filter((c) => c[0] === 'terminal' && c[1] === 'close').length, 0)
    assert.equal(calls.backlog.length, 0)
  })

  it('on apply closes the disconnected terminals, removes with an exact selector and never forces, then logs', async () => {
    const { d, calls } = deps({ ps: ps([WT_A]), terminals: [{ handle: 'term_x', worktreePath: '/w/p/a', title: 't', connected: false, orphaned: false }] })
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    const closes = calls.cli.filter((c) => c[0] === 'terminal' && c[1] === 'close')
    assert.deepEqual(closes, [['terminal', 'close', '--terminal', 'term_x']])
    const rm = calls.cli.filter((c) => c[0] === 'worktree' && c[1] === 'rm')
    assert.deepEqual(rm, [['worktree', 'rm', '--worktree', 'id:r::/w/p/a', '--delete-branch']])
    assert.ok(!calls.cli.flat().includes('--force'))
    assert.equal(out.applied[0].ok, true)
    assert.equal(calls.backlog.length, 1)
    assert.match(calls.backlog[0], /RETIRED p\/a/)
  })

  it('closes terminals before removing', async () => {
    const { d, calls } = deps({ ps: ps([WT_A]), terminals: [{ handle: 'term_x', worktreePath: '/w/p/a', title: 't', connected: false, orphaned: false }] })
    await runRetirement(d, checkRequest({ ...req, apply: true }))
    const order = calls.cli.map((c) => c.slice(0, 2).join(' '))
    assert.ok(order.indexOf('terminal close') < order.indexOf('worktree rm'))
  })

  it('removes nothing that is kept: unmerged work', async () => {
    const { d, calls } = deps({ merged: false })
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    assert.equal(out.applied.length, 0)
    assert.equal(calls.cli.filter((c) => c[1] === 'rm').length, 0)
    assert.match(out.report, /KEEP\s+p\/a .*not-merged/)
  })

  it('reads again before acting and refuses when the tip moved since the plan', async () => {
    const { d, calls } = deps({ ps: ps([WT_A]) })
    let reads = 0
    const first = d.gitView
    d.gitView = async (g, p) => {
      reads += 1
      const v = await first(g, p)
      return reads > 1 ? { ...v, tip: 'c'.repeat(40) } : v
    }
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /changed/)
    assert.equal(calls.cli.filter((c) => c[1] === 'rm').length, 0)
    assert.equal(calls.backlog.length, 0)
  })

  it('reads again before acting and refuses when the work became dirty', async () => {
    const { d, calls } = deps({ ps: ps([WT_A]) })
    let reads = 0
    const first = d.gitView
    d.gitView = async (g, p) => {
      reads += 1
      const v = await first(g, p)
      return reads > 1 ? { ...v, dirty: 1 } : v
    }
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    assert.equal(out.applied[0].ok, false)
    assert.equal(calls.cli.filter((c) => c[1] === 'rm').length, 0)
  })

  it('reports an Orca refusal and logs nothing for it, and goes on with the next', async () => {
    const { d, calls } = deps({ fail: 'id:r::/w/p/a' })
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    assert.deepEqual(out.applied.map((a) => a.ok), [false, true])
    assert.match(out.applied[0].error ?? '', /refused by Orca/)
    assert.equal(calls.backlog.length, 1)
    assert.match(calls.backlog[0], /p\/b/)
  })

  it('keeps worktrees with connected terminals unless named finished, and reports them', async () => {
    const t = [{ handle: 'term_live', worktreePath: '/w/p/a', title: 'agent', connected: true, orphaned: false }]
    const { d } = deps({ ps: ps([WT_A]), terminals: t })
    const out = await runRetirement(d, checkRequest({ ...req }))
    assert.match(out.report, /KEEP\s+p\/a .*live-agent/)
    const named = await runRetirement(deps({ ps: ps([WT_A]), terminals: t }).d, checkRequest({ ...req, finished: ['p/a'] }))
    assert.match(named.report, /RETIRE p\/a/)
    assert.match(named.report, /term_live/)
  })

  it('a pending ask on a connected terminal keeps the worktree even when named finished', async () => {
    const t = [{ handle: 'term_live', worktreePath: '/w/p/a', title: 'agent', connected: true, orphaned: false }]
    const { d } = deps({ ps: ps([WT_A]), terminals: t, inbox: { messages: [{ id: 1, from: 'term_live', body: 'question' }] } })
    const out = await runRetirement(d, checkRequest({ ...req, finished: ['p/a'] }))
    assert.match(out.report, /KEEP\s+p\/a .*open-ask/)
  })

  it('an unreadable inbox keeps worktrees that have connected terminals', async () => {
    const t = [{ handle: 'term_live', worktreePath: '/w/p/a', title: 'agent', connected: true, orphaned: false }]
    const { d } = deps({ ps: ps([WT_A]), terminals: t, inbox: new Error('no run') })
    const out = await runRetirement(d, checkRequest({ ...req, finished: ['p/a'] }))
    assert.match(out.report, /KEEP\s+p\/a .*asks-unread/)
  })

  it('stored holds and the request\'s holds both keep a worktree', async () => {
    const { d } = deps()
    d.readHolds = () => ['p/a']
    const out = await runRetirement(d, checkRequest({ ...req, holds: ['p/b'] }))
    assert.match(out.report, /KEEP\s+p\/a .*hold/)
    assert.match(out.report, /KEEP\s+p\/b .*hold/)
  })

  it('refuses the caller\'s own worktree', async () => {
    const { d } = deps()
    const out = await runRetirement(d, checkRequest({ callerPath: '/w/p/a' }))
    assert.match(out.report, /KEEP\s+p\/a .*caller/)
  })

  it('closes an orphaned terminal whose worktree is gone, only on apply', async () => {
    const orphan = { handle: 'term_o', worktreePath: '', title: 'me@h:~/orca/workspaces/p/gone', connected: false, orphaned: true }
    const dry = deps({ ps: ps([WT_A]), terminals: [orphan] })
    await runRetirement(dry.d, checkRequest(req))
    assert.equal(dry.calls.cli.filter((c) => c[1] === 'close').length, 0)
    const live = deps({ ps: ps([WT_A]), terminals: [orphan] })
    await runRetirement(live.d, checkRequest({ ...req, apply: true }))
    assert.ok(live.calls.cli.some((c) => c.join(' ') === 'terminal close --terminal term_o'))
  })

  it('judges nothing when Orca\'s lists cannot be read', async () => {
    const { d } = deps()
    d.cli = async () => {
      throw new Error('Orca is not running')
    }
    await assert.rejects(runRetirement(d, checkRequest({ ...req, apply: true })), /Orca is not running/)
  })

  it('keeps a worktree whose git could not be read', async () => {
    const { d } = deps()
    d.gitView = async () => ({ error: 'not the top of a work tree' })
    const out = await runRetirement(d, checkRequest({ ...req, apply: true }))
    assert.equal(out.applied.length, 0)
    assert.match(out.report, /git-unread/)
  })
})

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { defaultPaths, OrcaCliError, readPausedState } from './supervisor-state'
import { appendBacklogLine, createRetireService, readStoredHolds, RETIRE_HOLDS_FILE } from './worktree-retire-service'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const temp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-svc-'))
  dirs.push(d)
  return d
}
const CLI_CONTEXT = { panel: { id: 'orca-cli', surface: 'panel' } }
const TIP = 'a'.repeat(40)
const MAIN = 'b'.repeat(40)

function service(opts: { holds?: unknown; paused?: unknown; fail?: boolean; chat?: boolean; sendError?: Error } = {}) {
  const home = temp()
  const paths = defaultPaths(home)
  fs.mkdirSync(paths.stateDir, { recursive: true })
  if (opts.holds !== undefined) fs.writeFileSync(path.join(paths.stateDir, RETIRE_HOLDS_FILE), typeof opts.holds === 'string' ? opts.holds : JSON.stringify(opts.holds))
  if (opts.paused !== undefined) fs.writeFileSync(paths.pausedPath, JSON.stringify(opts.paused))
  const calls: string[][] = []
  const errors: unknown[] = []
  const agents = opts.chat ? [{ state: 'done', address: 'orca_session_id:session1', orcaSessionId: 'session1', paneKey: 'p1' }] : []
  const handler = createRetireService({
    supervisorHandle: () => 'term_supervisor',
    sessionHolds: () => ({ sources: {
      pausedProjects: new Set(), pausedAgents: new Set(readPausedState(paths).agents),
      excluded: () => false, openQuestionHandles: new Set()
    } }),
    cli: async (args) => {
      calls.push(args)
      if (opts.fail) throw new Error('Orca is not running')
      if (args[1] === 'send' && opts.sendError) throw opts.sendError
      if (args[1] === 'send') return { messageId: 'msg_chat' }
      if (args[0] === 'worktree' && args[1] === 'ps') return { worktrees: [{ worktreeId: 'r::/w/p/a', path: '/w/p/a', repo: 'p', displayName: 'a', branch: 'refs/heads/a', workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents }, { worktreeId: 'r::/w/me', path: '/w/me', repo: 'p', displayName: 'me', branch: 'refs/heads/me', workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents: [] }] }
      if (args[0] === 'terminal') return { terminals: [] }
      return { messages: [] }
    },
    paths,
    home,
    realPath: (p) => p,
    gitView: async (_g, p) => ({ tip: TIP, branch: p.split('/').pop() ?? '', base: 'main', dirty: 0, untracked: 0, mergedIntoBase: true, aheadOfBase: 0, mainCheckout: false, liveBaseTip: MAIN, baseRefTip: MAIN, ignoredEntries: [], hasOwnWork: true, gitDir: '/g/private' }),
    now: () => new Date('2026-12-30T02:00:00Z'),
    logError: (_s, e) => void errors.push(e)
  })
  return { handler, calls, home, paths, errors }
}

/** A dry run's plan hash: what an owner reads before an apply. */
async function hashOf(handler: ReturnType<typeof service>['handler']): Promise<string> {
  const seen = await handler({ callerPath: '/w/me' }, CLI_CONTEXT)
  assert.ok(seen.ok, JSON.stringify(seen))
  return seen.planHash
}

describe('mentat.retireWorktrees', () => {
  it('can reach a chat without a terminal, unless that session is paused', async () => {
    for (const paused of [false, true]) {
      const { handler, calls } = service({ chat: true, paused: { agents: paused ? ['agent:local:p1'] : [] } })
      const who = { key: 'local:session1', sessionId: 'session1', host: 'local', kind: 'chat' as const, project: 'p', paneKey: 'p1', worktreePath: '/w/p/a' }
      assert.equal(await handler.retirementProblem(who, 'a', TIP), paused ? 'retirement held: hold' : null)
      assert.ok(!calls.some((c) => c[1] === 'send'))
      const planHash = await hashOf(handler)
      const r = await handler({ callerPath: '/w/me', apply: true, planHash }, CLI_CONTEXT)
      assert.ok(r.ok, JSON.stringify(r))
      assert.match(r.report, paused ? /KEEP.*paused/ : /SENT.*orca_session_id:session1/)
      assert.equal(calls.filter((c) => c[1] === 'send').length, paused ? 0 : 1)
      assert.ok(!calls.some((c) => c[1] === 'rm'))
      if (!paused) {
        assert.match(await handler.retirementProblem(who, 'a', TIP) ?? '', /cleanup-requested/)
        const next = await handler({ callerPath: '/w/me' }, CLI_CONTEXT)
        assert.ok(next.ok && /KEEP.*already requested/.test(next.report))
      }
    }
  })

  it('releases the receipt only for a definite refusal', async () => {
    for (const error of [new OrcaCliError('refused', 'denied'), new OrcaCliError('timed out', 'timeout'), new OrcaCliError('socket hang up', 'ECONNRESET'), new OrcaCliError('malformed reply', ''), new Error('no reply')]) {
      const { handler } = service({ chat: true, sendError: error })
      const result = await handler({ callerPath: '/w/me', apply: true, planHash: await hashOf(handler) }, CLI_CONTEXT)
      assert.equal(result.ok, false)
      const plan = await handler({ callerPath: '/w/me' }, CLI_CONTEXT)
      assert.ok(plan.ok)
      assert.match(plan.report, error.message === 'refused' ? /SEND.*session1/ : /KEEP.*cleanup-requested/)
    }
  })

  it('refuses any caller but the command line and reads nothing', async () => {
    const { handler, calls } = service()
    for (const ctx of [undefined, { panel: { id: 'panel-1', surface: 'panel' } }, { panel: 'orca-cli' }]) {
      const r = await handler({ callerPath: '/w/me' }, ctx)
      assert.equal(r.ok, false)
    }
    assert.deepEqual(calls, [])
  })

  it('refuses an apply without a plan hash', async () => {
    const { handler, calls } = service()
    const r = await handler({ callerPath: '/w/me', apply: true }, CLI_CONTEXT)
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /planHash/)
    assert.deepEqual(calls, [])
  })

  it('refuses a bad request with the reason', async () => {
    const { handler } = service()
    const r = await handler({ callerPath: '/w/me', force: true }, CLI_CONTEXT)
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /force/)
  })

  it('plans without changing anything by default', async () => {
    const { handler, calls, home } = service()
    const r = await handler({ callerPath: '/w/me' }, CLI_CONTEXT)
    assert.ok(r.ok)
    assert.match(r.report, /RETIRE p\/a/)
    assert.ok(!calls.some((c) => c[1] === 'rm'))
    assert.ok(!fs.existsSync(path.join(home, 'reports', 'orca-backlog.md')))
  })

  it('applies, and appends the retirement to the backlog', async () => {
    const { handler, calls, home } = service()
    const planHash = await hashOf(handler)
    const r = await handler({ callerPath: '/w/me', apply: true, planHash }, CLI_CONTEXT)
    assert.ok(r.ok && r.applied[0].ok, JSON.stringify(r))
    assert.ok(calls.some((c) => c.join(' ') === 'worktree rm --worktree id:r::/w/p/a --delete-branch --environment local'))
    assert.match(fs.readFileSync(path.join(home, 'reports', 'orca-backlog.md'), 'utf8'), /^- 2026-12-30T02:00Z worktree-retire: RETIRED p\/a/)
  })

  it('keeps worktrees held in the stored holds file or by a paused project', async () => {
    const a = service({ holds: { holds: ['p/a'] } })
    assert.match(((await a.handler({ callerPath: '/w/me' }, CLI_CONTEXT)) as any).report, /KEEP\s+p\/a .*hold/)
    const b = service({ paused: { projects: ['p'], agents: [] } })
    assert.match(((await b.handler({ callerPath: '/w/me' }, CLI_CONTEXT)) as any).report, /KEEP\s+p\/a .*hold/)
  })

  it('judges nothing when the holds file cannot be read', async () => {
    const { handler, calls } = service({ holds: '{not json' })
    const r = await handler({ callerPath: '/w/me', apply: true, planHash: '0123456789abcdef' }, CLI_CONTEXT)
    assert.equal(r.ok, false)
    assert.match((r as { error: string }).error, /retire-holds/)
    assert.ok(!calls.some((c) => c[1] === 'rm'))
  })

  it('answers an error, logged, when Orca cannot be read', async () => {
    const { handler, errors } = service({ fail: true })
    const r = await handler({ callerPath: '/w/me', apply: true, planHash: '0123456789abcdef' }, CLI_CONTEXT)
    assert.equal(r.ok, false)
    assert.equal(errors.length, 1)
  })

  it('answers not ok, with every per-worktree result, when a removal failed', async () => {
    const { handler, home } = service()
    const planHash = await hashOf(handler)
    const failing = createRetireService({
      cli: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'rm') throw new Error('refused by Orca')
        if (args[0] === 'worktree') return { worktrees: [{ worktreeId: 'r::/w/p/a', path: '/w/p/a', repo: 'p', displayName: 'a', branch: 'refs/heads/a', workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents: [] }, { worktreeId: 'r::/w/me', path: '/w/me', repo: 'p', displayName: 'me', branch: 'refs/heads/me', workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents: [] }] }
        if (args[0] === 'terminal') return { terminals: [] }
        return { messages: [] }
      },
      paths: defaultPaths(home),
      home,
      realPath: (p) => p,
      gitView: async (_g, p) => ({ tip: TIP, branch: p.split('/').pop() ?? '', base: 'main', dirty: 0, untracked: 0, mergedIntoBase: true, aheadOfBase: 0, mainCheckout: false, liveBaseTip: MAIN, baseRefTip: MAIN, ignoredEntries: [], hasOwnWork: true, gitDir: '/g/private' }),
      logError: () => {}
    })
    const seen = await failing({ callerPath: '/w/me' }, CLI_CONTEXT)
    assert.ok(seen.ok)
    const r = await failing({ callerPath: '/w/me', apply: true, planHash: (seen as { planHash: string }).planHash }, CLI_CONTEXT)
    assert.equal(r.ok, false)
    assert.equal((r as { failures: number }).failures, 1)
    assert.equal((r as { applied: unknown[] }).applied.length, 1)
    assert.ok(planHash)
  })

  it('refuses a second run while one is in progress', async () => {
    const { handler } = service()
    const [a, b] = await Promise.all([handler({ callerPath: '/w/me' }, CLI_CONTEXT), handler({ callerPath: '/w/me' }, CLI_CONTEXT)])
    assert.deepEqual([a.ok, b.ok].sort(), [false, true])
  })
})

describe('stored holds and the backlog file', () => {
  it('rejects a holds file of the wrong shape', () => {
    const { paths } = service({ holds: { holds: [1] } })
    assert.throws(() => readStoredHolds(paths), /holds/)
  })

  it('starts a new line when the backlog does not end with one', () => {
    const f = path.join(temp(), 'r', 'b.md')
    appendBacklogLine(f, '- one')
    fs.appendFileSync(f, 'no newline')
    appendBacklogLine(f, '- two')
    assert.equal(fs.readFileSync(f, 'utf8'), '- one\nno newline\n- two\n')
  })
})

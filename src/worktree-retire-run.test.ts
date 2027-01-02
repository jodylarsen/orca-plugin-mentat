import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GitRunner } from './driver-git'
import type { GitView } from './worktree-retire'
import { checkRequest, retireDirectly, retirementProblem, runRetirement, type RetireDeps } from './worktree-retire-run'

const TIP = 'a'.repeat(40)
const MAIN = 'b'.repeat(40)

const ps = (rows: Array<Record<string, unknown>>) => ({
  worktrees: rows.map((r) => ({ worktreeId: `r::${r.path}`, workspaceKind: 'git', isMainWorktree: false, isArchived: false, agents: [], branch: `refs/heads/${r.displayName}`, ...r }))
})
const WT_A = { path: '/w/p/a', repo: 'p', displayName: 'a' }
const WT_B = { path: '/w/p/b', repo: 'p', displayName: 'b' }
const WT_ME = { path: '/w/me', repo: 'p', displayName: 'me' }
const TERM_A = { handle: 'term_x', worktreePath: '/w/p/a', title: 't', connected: false, orphaned: false }
const LIVE_A = { handle: 'term_live', worktreePath: '/w/p/a', title: 'agent', connected: true, orphaned: false }
const OWNER = { address: 'term_live', orcaSessionId: 'owner', state: 'done', hasLivePty: true }

interface Calls {
  cli: string[][]
  backlog: string[]
}

interface Over {
  ps?: unknown
  terminals?: unknown[] | (() => unknown[])
  inbox?: unknown | Error
  merged?: boolean
  fail?: string
}

function deps(over: Over = {}): { d: RetireDeps; calls: Calls } {
  const calls: Calls = { cli: [], backlog: [] }
  const d: RetireDeps = {
    cli: async (args) => {
      calls.cli.push(args)
      const key = args.slice(0, 2).join(' ')
      if (over.fail && args.join(' ').includes(over.fail)) throw new Error('refused by Orca')
      if (key === 'worktree ps') return over.ps ?? ps([WT_A, WT_B, WT_ME])
      if (key === 'terminal read') return { terminal: { source: 'screen' } }
      if (key === 'terminal list') return { terminals: typeof over.terminals === 'function' ? over.terminals() : (over.terminals ?? []) }
      if (key === 'orchestration inbox') {
        if (over.inbox instanceof Error) throw over.inbox
        return over.inbox ?? { messages: [] }
      }
      return {}
    },
    git: (async () => ({ code: 0, stdout: '', stderr: '' })) as GitRunner,
    gitView: async (_git, p) => ({
      tip: TIP,
      branch: p.split('/').pop() ?? '',
      base: 'main',
      dirty: 0,
      untracked: 0,
      mergedIntoBase: over.merged ?? true,
      aheadOfBase: over.merged === false ? 1 : 0,
      mainCheckout: false,
      liveBaseTip: MAIN,
      baseRefTip: MAIN,
      ignoredEntries: [],
      hasOwnWork: true
    }),
    readHolds: () => [],
    appendBacklog: (line) => void calls.backlog.push(line),
    now: () => new Date('2026-12-30T01:00:00Z')
  }
  return { d, calls }
}

const req = { callerPath: '/w/me' }
const dry = (d: RetireDeps, extra: Record<string, unknown> = {}) => runRetirement(d, checkRequest({ ...req, ...extra }))
/** What an owner does: read a dry run, then apply exactly its plan. */
async function apply(d: RetireDeps, extra: Record<string, unknown> = {}) {
  const seen = await dry(d, extra)
  return runRetirement(d, checkRequest({ ...req, ...extra, apply: true, planHash: seen.planHash }))
}
const rmCalls = (c: Calls) => c.cli.filter((x) => x[0] === 'worktree' && x[1] === 'rm')
const closeCalls = (c: Calls) => c.cli.filter((x) => x[0] === 'terminal' && x[1] === 'close')

describe('checkRequest', () => {
  it('requires the caller\'s worktree and refuses unknown keys and bad types', () => {
    assert.throws(() => checkRequest({}), /callerPath/)
    assert.throws(() => checkRequest({ callerPath: 'relative' }), /absolute/)
    assert.throws(() => checkRequest({ callerPath: '/x', apply: 'yes' }), /apply/)
    assert.throws(() => checkRequest({ callerPath: '/x', force: true }), /force/)
    assert.throws(() => checkRequest({ callerPath: '/x', finished: [3] }), /finished/)
    assert.throws(() => checkRequest({ callerPath: '/x', holds: [' p/a'] }), /holds/)
    assert.deepEqual(checkRequest({ callerPath: '/x' }), { callerPath: '/x', apply: false, planHash: '', finished: [], holds: [], allowProtected: [], reviewOnly: false })
    assert.equal(checkRequest({ callerPath: '/x', reviewOnly: true }).reviewOnly, true)
    assert.throws(() => checkRequest({ callerPath: '/x', reviewOnly: 'yes' }), /reviewOnly/)
  })

  it('refuses an apply without the hash of a plan, or with a malformed one', () => {
    assert.throws(() => checkRequest({ callerPath: '/x', apply: true }), /planHash/)
    assert.throws(() => checkRequest({ callerPath: '/x', apply: true, planHash: 'nope' }), /planHash/)
    assert.equal(checkRequest({ callerPath: '/x', apply: true, planHash: '0123456789abcdef' }).apply, true)
  })

  it('refuses a finished entry that does not name one worktree, and an allowProtected that is not protected', () => {
    for (const bad of ['p', 'a', 'p/a/b/']) assert.throws(() => checkRequest({ callerPath: '/x', finished: [bad] }), /finished/, bad)
    assert.throws(() => checkRequest({ callerPath: '/x', allowProtected: ['agentic-dev'] }), /not a protected/)
    assert.deepEqual(checkRequest({ callerPath: '/x', finished: ['p/a', '/w/p/b'], allowProtected: ['itmc'] }).finished, ['p/a', '/w/p/b'])
  })
})

describe('the driver retirement check', () => {
  const who = { key: 'local:owner', host: 'local', sessionId: 'owner', kind: 'terminal' as const, handle: OWNER.address, project: 'p', worktreePath: WT_A.path }
  const owned = { ...WT_A, agents: [OWNER] }
  it('reads git only for the named worktree and never sends, closes or removes anything', async () => {
    const { d, calls } = deps({ ps: ps([owned, WT_B]), terminals: [LIVE_A, TERM_A] })
    const git = d.gitView
    const paths: string[] = []
    d.gitView = (runner, folder) => { paths.push(folder); return git(runner, folder) }
    assert.equal(await retirementProblem(d, who, 'a', TIP), null)
    assert.deepEqual(paths, [WT_A.path])
    assert.deepEqual(calls.cli.map((c) => c.slice(0, 2).join(' ')), ['worktree ps', 'terminal list', 'orchestration inbox'])
    for (const args of calls.cli) assert.equal(args[args.indexOf('--environment') + 1], 'local')
    assert.deepEqual(calls.backlog, [])
    for (const other of [{ sessionId: 'other' }, { handle: 'term_other' }, { worktreePath: WT_B.path }, { host: 'remote' }]) {
      assert.ok(await retirementProblem(d, { ...who, ...other }, 'a', TIP))
    }
    assert.ok(await retirementProblem(d, who, 'b', TIP))
    assert.ok(await retirementProblem(d, who, 'a', MAIN))
    d.readHolds = () => ['p/a']
    assert.match(await retirementProblem(d, who, 'a', TIP) ?? '', /hold/)
  })

  it('cannot bypass retirement blockers, grant an override or target a shell or a sleeping worker', async () => {
    for (const over of [
      { merged: false }, { inbox: new Error('unavailable') }, { ps: ps([{ ...owned, repo: 'ITMC' }]) },
      { ps: ps([{ ...owned, agents: [{ ...OWNER, state: 'working' }] }]) }, { ps: ps([WT_A]) },
      { terminals: [LIVE_A, { ...LIVE_A, handle: 'term_other' }] }
    ]) {
      const { d } = deps({ ps: ps([owned]), terminals: [LIVE_A], ...over })
      assert.ok(await retirementProblem(d, who, 'a', TIP))
    }
  })

  it('accepts an exact fast-forward merge only for the verified owner of a used branch', async () => {
    const { d } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    const read = d.gitView
    for (const hasOwnWork of [true, false, null]) {
      d.gitView = async (git, folder) => ({ ...await read(git, folder), liveBaseTip: TIP, baseRefTip: TIP, hasOwnWork })
      assert.equal((await retirementProblem(d, who, 'a', TIP)) === null, hasOwnWork === true)
      assert.ok(await retirementProblem(d, { ...who, sessionId: 'other' }, 'a', TIP))
    }
  })

  it('treats an empty pane as absent and checks any non-empty pane', async () => {
    for (const paneKey of ['', '   ', 'different']) {
      const { d } = deps({ ps: ps([{ ...WT_A, agents: [{ ...OWNER, paneKey }] }]), terminals: [LIVE_A] })
      assert.equal(await retirementProblem(d, who, 'a', TIP) === null, paneKey !== 'different')
    }
  })

  it('does not use a paired host listing to address a local terminal', async () => {
    const { d } = deps({ ps: ps([{ ...owned, hostId: 'remote' }]), terminals: [LIVE_A] })
    await assert.rejects(retirementProblem(d, who, 'a', TIP), /local/)
  })
})

describe('runRetirement', () => {
  it('shows the owning session in the dry run and hands it the entire cleanup skill before any cleanup', async () => {
    const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [OWNER] }, WT_ME]), terminals: [LIVE_A, TERM_A] })
    d.supervisorHandle = () => 'term_supervisor'
    const inner = d.cli
    const mail: string[] = []
    d.cli = async (args, options) => {
      const result = await inner(args, options)
      if (args[1] !== 'send') return result
      mail.push(options?.stdin ?? '')
      return { messageId: 'msg_1' }
    }
    const extra = { finished: ['p/a'] }
    const seen = await dry(d, extra)
    assert.match(seen.report, /cleanup-merged-worktree.*term_live/)
    assert.equal(mail.length, 0)
    const out = await runRetirement(d, checkRequest({ ...req, ...extra, apply: true, planHash: seen.planHash }))
    assert.equal(out.failures, 0)
    assert.deepEqual(calls.cli.filter((c) => c[1] === 'send'), [[
      'orchestration', 'send', '--environment', 'local', '--from', 'term_supervisor', '--to', 'term_live',
      '--type', 'handoff', '--subject', 'Run cleanup-merged-worktree', '--body-file', '-'
    ]])
    assert.equal(mail.length, 1)
    assert.match(mail[0], /cleanup-merged-worktree/)
    assert.match(mail[0], /update memories, backlog, and tickets/)
    assert.ok(mail[0].includes(TIP))
    assert.match(mail[0], /worktree "\/w\/p\/a".*branch "a".*session "owner"/)
    assert.match(out.report, /SENT.*term_live/)
    assert.equal(out.applied[0].removed, undefined)
    assert.equal(closeCalls(calls).length + rmCalls(calls).length, 0)
    assert.doesNotMatch(calls.backlog.join(''), /RETIRED/)
  })

  it('binds the plan to the agent and instance, even at the same path, handle and tip', async () => {
    for (const replacement of [
      { agents: [{ ...OWNER, orcaSessionId: 'other' }] }, { agents: [] }, { worktreeInstanceId: 'other' }
    ]) {
      const row = { ...WT_A, agents: [OWNER], worktreeInstanceId: 'first' }
      const { d, calls } = deps({ ps: ps([row, WT_ME]), terminals: [LIVE_A] })
      d.supervisorHandle = () => 'term_supervisor'
      const finished = ['p/a']
      const { planHash } = await dry(d, { finished })
      const request = checkRequest({ ...req, finished, apply: true, planHash })
      const inner = d.cli
      let n = 0
      d.cli = async (args) => args[1] === 'ps' && ++n > 1 ? ps([{ ...row, ...replacement }, WT_ME]) : inner(args)
      const result = await runRetirement(d, request)
      assert.match(result.applied[0].error ?? '', /changed since the plan/)
      await assert.rejects(runRetirement(d, request), /not the one you were shown/)
      assert.ok(!calls.cli.some((c) => ['send', 'close', 'rm'].includes(c[1])))
    }
  })

  it('never substitutes direct cleanup for missing, ambiguous or unsafe recipients', async () => {
    for (const agents of [
      [{ ...OWNER, state: 'working' }], [OWNER, { ...OWNER, address: 'orca_session_id:chat', orcaSessionId: 'chat', hasLivePty: false }],
      [{ ...OWNER, address: '@all' }], [{ ...OWNER, address: undefined }], [{ ...OWNER, address: 'term_elsewhere' }],
      [{ state: 'done', orcaSessionId: 'owner' }], [{ state: 'done', orcaSessionId: 'owner', address: null }],
      [{ state: 'done', address: 'orca_session_id:other', orcaSessionId: 'owner' }]
    ]) {
      const { d, calls } = deps({ ps: ps([{ ...WT_A, agents }, WT_ME]), terminals: [LIVE_A] })
      d.supervisorHandle = () => 'term_supervisor'
      const out = await apply(d, { finished: ['p/a'] })
      assert.match(out.report, /KEEP\s+p\/a/)
      assert.ok(!calls.cli.some((c) => ['send', 'close', 'rm'].includes(c[1])))
    }
  })

  it('holds a terminal with a draft or unreadable screen, including a draft added after planning', async () => {
    for (const screen of [{ source: 'screen', draft: 'unfinished' }, {}]) {
      const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [OWNER] }, WT_ME]), terminals: [LIVE_A] })
      const cli = d.cli
      let reads = 0
      d.cli = async (args) => args[1] === 'read' && ++reads === 3 ? { terminal: screen } : cli(args)
      const out = await apply(d, { finished: ['p/a'] })
      assert.match(out.report, /changed since the plan: draft/)
      assert.ok(!calls.cli.some((a) => ['send', 'rm', 'close'].includes(a[1])))
    }
  })

  it('rechecks the draft after the last slow session read', async () => {
    const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [OWNER] }, WT_ME]), terminals: [LIVE_A] })
    d.supervisorHandle = () => 'term_sup'
    let checked = 0
    d.sessionHolds = () => { checked++; return undefined }
    const cli = d.cli
    d.cli = async (args) => args[1] === 'read' && checked >= 3 ? { terminal: { source: 'screen', draft: 'wait' } } : cli(args)
    const result = await apply(d, { finished: ['p/a'] })
    assert.match(result.report, /draft/)
    assert.ok(!calls.cli.some((a) => a[1] === 'send'))
  })

  it('refuses malformed host IDs without filtering out potential blockers', async () => {
    for (const hostId of [null, '', '  ', false, 4, 'local ', 'ssh:', 'runtime:%zz']) {
      await assert.rejects(dry(deps({ terminals: [{ ...LIVE_A, hostId }] }).d), /host/i)
      await assert.rejects(dry(deps({ ps: ps([WT_ME, { ...WT_A, hostId }]) }).d), /host/i)
    }
  })

  it('directly retires only explicitly finished, proven disconnected terminal sessions', async () => {
    const gone = { ...OWNER, hasLivePty: false }
    for (const terminal of [{ ...LIVE_A, connected: false }, LIVE_A, undefined]) {
      const { d } = deps({ ps: ps([{ ...WT_A, agents: [gone] }, WT_ME]), terminals: terminal ? [terminal] : [] })
      assert.match((await dry(d)).report, /KEEP.*p\/a/)
      const named = await dry(d, { finished: ['p/a'] })
      assert.match(named.report, terminal?.connected === false ? /RETIRE p\/a/ : /KEEP.*p\/a/)
      const result = await apply(d, { finished: ['p/a'] })
      assert.equal(result.applied.some((a) => a.removed), terminal?.connected === false)
    }
    const unknown = deps({ ps: ps([{ ...WT_A, agents: [{ ...gone, hasLivePty: undefined }] }, WT_ME]), terminals: [{ ...LIVE_A, connected: false }] })
    assert.match((await dry(unknown.d, { finished: ['p/a'] })).report, /KEEP.*p\/a/)
  })

  it('keeps proof of the disconnected owner until worktree removal, even when close drops a terminal', async () => {
    const row = { ...WT_A, agents: [{ ...OWNER, hasLivePty: false, paneKey: 'tab:leaf' }] }
    const terminals = [{ ...LIVE_A, connected: false }, TERM_A]
    const { d, calls } = deps({ ps: ps([row, WT_ME]), terminals })
    const cli = d.cli
    d.cli = async (args) => {
      if (args[1] === 'close') terminals.splice(terminals.findIndex((t) => args.includes(t.handle)), 1)
      return cli(args)
    }
    const notice = /disconnected term_live .*session owner.*tab:leaf/
    assert.match((await dry(d, { finished: ['p/a'] })).report, notice)
    const out = await apply(d, { finished: ['p/a'] })
    assert.equal(out.applied[0].removed, true)
    assert.match(calls.backlog[0], notice)
    assert.deepEqual(out.applied[0].closed, [TERM_A.handle])
    assert.equal(rmCalls(calls).length, 1)
  })

  it('rejects a replaced or reconnected disconnected owner through the final read', async () => {
    for (const change of ['session', 'pane', 'reconnected']) {
      const agent = { ...OWNER, hasLivePty: false, paneKey: 'p1' }
      const terminal = { ...LIVE_A, connected: false }
      const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [agent] }, WT_ME]), terminals: [terminal] })
      const finished = ['p/a']
      const { planHash } = await dry(d, { finished })
      const request = checkRequest({ ...req, finished, apply: true, planHash })
      const cli = d.cli
      let n = 0
      d.cli = async (args) => {
        if (args[1] === 'ps' && ++n === 3) {
          if (change === 'session') agent.orcaSessionId = 'different'
          if (change === 'pane') agent.paneKey = 'other'
          if (change === 'reconnected') terminal.connected = true
        }
        return cli(args)
      }
      const out = await runRetirement(d, request)
      assert.match(out.applied[0].error ?? '', /changed since the plan/)
      await assert.rejects(runRetirement(d, request), /not the one you were shown/)
      assert.equal(closeCalls(calls).length + rmCalls(calls).length, 0)
    }
  })

  it('keeps unrelated local work when a listing also contains a paired host', async () => {
    const { d } = deps({ ps: ps([WT_A, { ...WT_A, hostId: 'runtime:paired' }, WT_ME]), terminals: [{ ...LIVE_A, hostId: 'runtime:paired' }] })
    assert.match((await dry(d)).report, /RETIRE p\/a/)
  })

  it('holds a sessionless worktree with a receipt until explicitly named finished', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]) })
    d.cleanupRequested = () => true
    assert.match((await dry(d)).report, /KEEP.*cleanup-requested/)
    assert.match((await dry(d, { finished: ['p/a'] })).report, /RETIRE p\/a/)
  })

  it('leaves the session and all terminals alone on an absent sender, self-send, refusal or missing receipt', async () => {
    for (const from of ['', OWNER.address, 'refused', 'unknown']) {
      const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [OWNER] }, WT_ME]), terminals: [LIVE_A, TERM_A], fail: from === 'refused' ? 'orchestration send' : undefined })
      d.supervisorHandle = () => from
      const out = await apply(d, { finished: ['p/a'] })
      assert.equal(out.failures, 1)
      assert.equal(calls.cli.filter((c) => c[1] === 'send').length, from === 'refused' || from === 'unknown' ? 1 : 0)
      assert.equal(closeCalls(calls).length + rmCalls(calls).length + calls.backlog.length, 0)
    }
  })

  it('stops a chat handoff for an open ask, a stale hold check or a new blocker on the last look', async () => {
    const chat = { state: 'done', address: 'orca_session_id:owner', orcaSessionId: 'owner' }
    for (const issue of ['question', 'unread', 'held', 'dirty']) {
      const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [chat] }, WT_ME]) })
      d.supervisorHandle = () => 'term_supervisor'
      const { planHash } = await dry(d)
      const inner = d.gitView
      let reads = 0
      d.gitView = async (git, p) => {
        const view = await inner(git, p)
        if (p === WT_A.path && ++reads === 2) {
          if (issue === 'unread') d.sessionHolds = () => ({ error: 'holds unavailable' })
          if (issue === 'held') d.readHolds = () => ['p/a']
          if (issue === 'dirty') return { ...view, dirty: 1 }
          if (issue === 'question') {
            const cli = d.cli
            d.cli = async (args) => args[1] === 'inbox' ? { messages: [{ id: 'msg_1', from: chat.address, to: 'term_sup' }] } : cli(args)
          }
        }
        return view
      }
      const result = await runRetirement(d, checkRequest({ ...req, apply: true, planHash }))
      assert.match(result.applied[0].error ?? '', /open-ask|hold|dirty/, issue)
      assert.ok(!calls.cli.some((c) => ['send', 'close', 'rm'].includes(c[1])))
    }
  })

  it('is a dry run by default: it changes nothing, says so and prints the plan hash', async () => {
    const { d, calls } = deps()
    const out = await dry(d)
    assert.equal(out.applied.length, 0)
    assert.match(out.report, /RETIRE p\/a/)
    assert.match(out.report, /Dry run/)
    assert.match(out.report, new RegExp(`planHash: ${out.planHash}`))
    assert.equal(rmCalls(calls).length + closeCalls(calls).length + calls.backlog.length, 0)
  })

  it('on apply closes the disconnected terminals, removes with an exact selector and never forces, then logs', async () => {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: [TERM_A] })
    const out = await apply(d)
    assert.deepEqual(closeCalls(calls), [['terminal', 'close', '--terminal', 'term_x', '--environment', 'local']])
    assert.deepEqual(rmCalls(calls), [['worktree', 'rm', '--worktree', 'id:r::/w/p/a', '--delete-branch', '--environment', 'local']])
    assert.ok(!calls.cli.flat().includes('--force'))
    assert.equal(out.applied[0].ok, true)
    assert.equal(out.applied[0].removed, true)
    assert.match(calls.backlog[0], /RETIRED p\/a/)
  })

  it('does not tell the plan hash it wants in the refusal', async () => {
    const { d } = deps()
    const seen = await dry(d)
    await assert.rejects(runRetirement(d, checkRequest({ ...req, apply: true, planHash: '0000000000000000' })), (e: Error) => !e.message.includes(seen.planHash))
  })

  it('refuses an apply whose plan is not the one that was shown', async () => {
    const { d, calls } = deps()
    await assert.rejects(runRetirement(d, checkRequest({ ...req, apply: true, planHash: '0000000000000000' })), /not the one you were shown/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('refuses an apply when the world changed after the dry run', async () => {
    let terminals: unknown[] = []
    const { d, calls } = deps({ terminals: () => terminals })
    const seen = await dry(d)
    terminals = [LIVE_A]
    await assert.rejects(runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash })), /not the one you were shown/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('closes terminals before removing', async () => {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: [TERM_A] })
    await apply(d)
    const order = calls.cli.map((c) => c.slice(0, 2).join(' '))
    assert.ok(order.indexOf('terminal close') < order.indexOf('worktree rm'))
  })

  it('removes nothing that is kept: unmerged work', async () => {
    const { d, calls } = deps({ merged: false })
    const out = await apply(d)
    assert.equal(out.applied.length, 0)
    assert.equal(rmCalls(calls).length, 0)
    assert.match(out.report, /KEEP\s+p\/a .*not-merged/)
  })

  function changing(mutate: (v: GitView) => GitView) {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]) })
    let changed = false
    const first = d.gitView
    d.gitView = async (g, p) => {
      const v = await first(g, p)
      return changed && !('error' in v) ? mutate(v) : v
    }
    return { d, calls, change: () => void (changed = true) }
  }

  it('refuses a plan whose tip moved before the apply even reads the worktree', async () => {
    const { d, calls, change } = changing((v) => ({ ...v, tip: 'c'.repeat(40) }))
    const seen = await dry(d)
    change()
    await assert.rejects(runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash })), /not the one you were shown/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('refuses when the tip moves between the apply\'s plan read and its re-read', async () => {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]) })
    const first = d.gitView
    let reads = 0
    d.gitView = async (g, p) => {
      if (p.endsWith('/a')) reads += 1
      const v = await first(g, p)
      return reads === 2 && p.endsWith('/a') && !('error' in v) ? { ...v, tip: 'c'.repeat(40) } : v
    }
    const seen = await dry(d)
    reads = 0
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /tip moved/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('does not close a terminal that was not in the plan, and not a Setup shell that appeared', async () => {
    for (const appeared of [TERM_A, { handle: 'term_setup', worktreePath: '/w/p/a', title: 'Setup', connected: true, orphaned: false }]) {
      let terminals: unknown[] = []
      let lists = 0
      const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => (++lists > 2 ? [appeared] : terminals) })
      const seen = await dry(d, { finished: ['p/a'] }) // list 1
      const out = await runRetirement(d, checkRequest({ ...req, finished: ['p/a'], apply: true, planHash: seen.planHash })) // list 2 plans, list 3 re-reads
      assert.equal(out.applied[0].ok, false)
      assert.match(out.applied[0].error ?? '', /appeared|connected terminals differ|changed its connection/)
      assert.equal(closeCalls(calls).length, 0)
      assert.equal(rmCalls(calls).length, 0)
    }
  })

  it('refuses the removal when the work became dirty between the first read and the removal', async () => {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: [TERM_A] })
    const first = d.gitView
    let reads = 0
    d.gitView = async (g, p) => {
      if (p.endsWith('/a')) reads += 1
      const v = await first(g, p)
      // of this worktree: 1 plan, 2 first re-read, 3 last re-read (after the terminal was closed)
      return reads === 3 && p.endsWith('/a') && !('error' in v) ? { ...v, dirty: 1 } : v
    }
    const seen = await dry(d)
    reads = 0
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /dirty/)
    assert.deepEqual(out.applied[0].closed, ['term_x'], 'what was closed is still told')
    assert.equal(rmCalls(calls).length, 0)
    assert.equal(calls.backlog.length, 0)
  })

  it('refuses the removal when an agent connected after the plan', async () => {
    let terminals: unknown[] = []
    let reads = 0
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => terminals })
    const seen = await dry(d)
    const inner = d.cli
    d.cli = async (args) => {
      if (args[0] === 'terminal' && args[1] === 'list') {
        reads += 1
        if (reads === 2) terminals = [LIVE_A]
      }
      return inner(args)
    }
    // the plan read of the apply is the first list; the first re-read sees the new terminal
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /live-agent/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('refuses a replacement worktree or branch with the same tip', async () => {
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]) })
    const seen = await dry(d)
    const inner = d.cli
    let n = 0
    d.cli = async (args) => {
      if (args[0] === 'worktree' && args[1] === 'ps' && ++n === 2) return ps([{ ...WT_A, worktreeId: 'other::/w/p/a' }, WT_ME])
      return inner(args)
    }
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /not the same worktree/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('reports an Orca refusal with what was already closed, logs nothing for it, and goes on with the next', async () => {
    const { d, calls } = deps({ fail: 'id:r::/w/p/a', terminals: [TERM_A] })
    const out = await apply(d)
    const a = out.applied.find((x) => x.worktree === '/w/p/a')!
    assert.equal(a.ok, false)
    assert.deepEqual(a.closed, ['term_x'])
    assert.match(a.error ?? '', /refused by Orca/)
    assert.equal(out.failures, 1)
    assert.equal(calls.backlog.length, 1)
    assert.match(calls.backlog[0], /p\/b/)
  })

  it('a backlog line that cannot be written is a warning, not a failed removal', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [TERM_A] })
    d.appendBacklog = () => {
      throw new Error('EACCES')
    }
    const out = await apply(d)
    assert.equal(out.applied[0].ok, true)
    assert.equal(out.applied[0].removed, true)
    assert.deepEqual(out.applied[0].closed, ['term_x'])
    assert.match(out.applied[0].warning ?? '', /EACCES/)
    assert.match(out.report, /WARNING/)
  })

  it('keeps worktrees with connected terminals unless named finished, and reports them', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [LIVE_A] })
    assert.match((await dry(d)).report, /KEEP\s+p\/a .*live-agent/)
    const named = await dry(deps({ ps: ps([WT_A, WT_ME]), terminals: [LIVE_A] }).d, { finished: ['p/a'] })
    assert.match(named.report, /RETIRE p\/a/)
    assert.match(named.report, /term_live/)
  })

  it('a pending ask on a connected terminal keeps the worktree even when named finished', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [LIVE_A], inbox: { messages: [{ id: 'msg_1', type: 'question', from: 'term_live', to: 'term_sup', body: 'question' }] } })
    assert.match((await dry(d, { finished: ['p/a'] })).report, /KEEP\s+p\/a .*open-ask/)
  })

  it('an unreadable, malformed or possibly cut inbox keeps worktrees that have connected terminals', async () => {
    const cases: unknown[] = [new Error('no run'), {}, { messages: 'x' }, { messages: [null] }, { messages: [{}] }, { messages: [{ id: 'm', from: 'x' }] }, { messages: [], truncated: true }, { messages: Array.from({ length: 500 }, () => ({})) }]
    for (const inbox of cases) {
      const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [LIVE_A], inbox })
      assert.match((await dry(d, { finished: ['p/a'] })).report, /KEEP\s+p\/a .*asks-unread/)
    }
  })

  it('refuses a disconnected Setup shell that reconnects after the dry run, though it stays in the close list', async () => {
    const setup = { handle: 'term_setup', worktreePath: '/w/p/a', title: 'Setup', connected: false, orphaned: false }
    let connected = false
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => [{ ...setup, connected }] })
    const seen = await dry(d, { finished: ['p/a'] })
    connected = true
    // the hash covers which planned terminals are connected, so the plan is refused
    await assert.rejects(runRetirement(d, checkRequest({ ...req, finished: ['p/a'], apply: true, planHash: seen.planHash })), /not the one you were shown/)
    assert.equal(closeCalls(calls).length, 0)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('reads git before Orca\'s lists in the re-read, so a worker that started during that git read is seen', async () => {
    let terminals: unknown[] = [TERM_A]
    let aReads = 0
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => terminals })
    const inner = d.gitView
    d.gitView = async (g, p) => {
      const v = await inner(g, p)
      if (p.endsWith('/a')) aReads += 1
      // of this worktree: 1 dry run, 2 the apply's plan, 3 the first re-read: a worker connects while git talks to the remote
      if (p.endsWith('/a') && aReads === 3) terminals = [TERM_A, LIVE_A]
      return v
    }
    const seen = await dry(d)
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /live-agent/)
    assert.equal(closeCalls(calls).length, 0, 'nothing was closed on the old picture')
    assert.equal(rmCalls(calls).length, 0)
  })

  it('refuses the removal when a disconnected Setup shell that was closed shows as connected again', async () => {
    const setup = (connected: boolean) => ({ handle: 'term_setup', worktreePath: '/w/p/a', title: 'Setup', connected, orphaned: false })
    let lists = 0
    // lists: 1 dry run, 2 the apply's plan (disconnected), 3 first re-read (disconnected), then it comes back connected
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => [setup(++lists > 3)] })
    const seen = await dry(d, { finished: ['p/a'] })
    const out = await runRetirement(d, checkRequest({ ...req, finished: ['p/a'], apply: true, planHash: seen.planHash }))
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /changed its connection|live-agent|differ/)
    assert.deepEqual(out.applied[0].closed, ['term_setup'])
    assert.equal(rmCalls(calls).length, 0)
  })

  it('removes a finished worktree whose closed Setup shell is still shown as connected for a moment', async () => {
    const setup = { handle: 'term_setup', worktreePath: '/w/p/a', title: 'Setup', connected: true, orphaned: false }
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: [setup] })
    const out = await apply(d, { finished: ['p/a'] })
    assert.equal(out.applied[0].ok, true, JSON.stringify(out.applied))
    assert.equal(rmCalls(calls).length, 1)
  })

  it('removes a finished worktree whose connected Setup shell this run closed, though it is gone from the list afterwards', async () => {
    const closed = new Set<string>()
    const setup = { handle: 'term_setup', worktreePath: '/w/p/a', title: 'Setup', connected: true, orphaned: false }
    const { d, calls } = deps({ ps: ps([WT_A, WT_ME]), terminals: () => [setup].filter((t) => !closed.has(t.handle)) })
    const inner = d.cli
    d.cli = async (args) => {
      if (args[0] === 'terminal' && args[1] === 'close') closed.add(args[3])
      return inner(args)
    }
    const out = await apply(d, { finished: ['p/a'] })
    assert.equal(out.applied[0].ok, true, JSON.stringify(out.applied))
    assert.deepEqual(out.applied[0].closed, ['term_setup'])
    assert.equal(rmCalls(calls).length, 1)
  })

  it('keeps a worktree that has another worktree inside its folder', async () => {
    const { d } = deps({ ps: ps([WT_A, { path: '/w/p/a/build/worker', repo: 'p', displayName: 'inner' }, WT_ME]) })
    assert.match((await dry(d)).report, /KEEP\s+p\/a .*contains-worktree/)
  })

  it('judges nothing from a worktree list at its limit or with two rows for one folder', async () => {
    const many = Array.from({ length: 2000 }, (_, i) => ({ path: `/w/p/w${i}`, repo: 'p', displayName: `w${i}` }))
    await assert.rejects(dry(deps({ ps: ps(many) }).d), /worktree list may be cut/)
    await assert.rejects(dry(deps({ ps: ps([WT_A, { ...WT_A, worktreeId: 'old::/w/p/a' }, WT_ME]) }).d), /same folder/)
  })

  it('judges nothing from a list that may be cut', async () => {
    const full = Array.from({ length: 2000 }, (_, i) => ({ handle: `t${i}`, worktreePath: '/z', title: '', connected: false, orphaned: false }))
    await assert.rejects(dry(deps({ terminals: full }).d), /cut at its limit/)
    await assert.rejects(dry(deps({ ps: { ...ps([WT_A, WT_ME]), truncated: true } }).d), /truncated/)
  })

  it('stored holds and the request\'s holds both keep a worktree; a stale stored hold is only a note', async () => {
    const { d } = deps()
    d.readHolds = () => ['p/a', 'p/gone']
    const out = await dry(d, { holds: ['p/b'] })
    assert.match(out.report, /KEEP\s+p\/a .*hold/)
    assert.match(out.report, /KEEP\s+p\/b .*hold/)
    assert.deepEqual(out.staleHolds, ['p/gone'])
  })

  it('refuses the whole run when a hold, a finished entry or the caller matches nothing', async () => {
    await assert.rejects(dry(deps().d, { holds: ['p/typo'] }), /holds: p\/typo/)
    await assert.rejects(dry(deps().d, { finished: ['p/typo'] }), /finished: p\/typo/)
    await assert.rejects(runRetirement(deps().d, checkRequest({ callerPath: '/elsewhere' })), /callerPath/)
    const { d, calls } = deps()
    await assert.rejects(apply(d, { holds: ['backlog-next'] }), /holds: backlog-next/)
    assert.equal(rmCalls(calls).length, 0)
  })

  it('refuses the caller\'s own worktree', async () => {
    const out = await runRetirement(deps().d, checkRequest({ callerPath: '/w/p/a' }))
    assert.match(out.report, /KEEP\s+p\/a .*caller/)
  })

  it('sees through a symlinked caller path and symlinked terminal paths', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [{ ...LIVE_A, worktreePath: '/alias/a' }] })
    d.realPath = (p) => (p.startsWith('/alias/') ? p.replace('/alias/', '/w/p/') : p === '/alias/me' ? '/w/me' : p)
    const named = await runRetirement(d, checkRequest({ callerPath: '/alias/a' }))
    assert.match(named.report, /KEEP\s+p\/a .*caller/)
    assert.match(named.report, /KEEP\s+p\/a .*live-agent/, 'the aliased terminal still counts')
    d.readHolds = () => ['/alias/a']
    assert.match((await runRetirement(d, checkRequest({ callerPath: '/w/me' }))).report, /KEEP\s+p\/a .*hold/)
  })

  it('accepts a symlinked path in holds and finished, and does not call such a stored hold stale', async () => {
    const { d } = deps({ ps: ps([WT_A, WT_ME]), terminals: [LIVE_A] })
    d.realPath = (p) => (p.startsWith('/alias/') ? p.replace('/alias/', '/w/p/') : p)
    const out = await dry(d, { finished: ['/alias/a'] })
    assert.match(out.report, /RETIRE p\/a/)
    d.readHolds = () => ['/alias/a']
    const held = await dry(d, { holds: ['/alias/a'] })
    assert.match(held.report, /KEEP\s+p\/a .*hold/)
    assert.deepEqual(held.staleHolds, [])
  })

  it('refuses a finished entry that names two worktrees', async () => {
    const { d } = deps({ ps: ps([WT_A, { ...WT_B, displayName: 'a' }, WT_ME]) })
    await assert.rejects(dry(d, { finished: ['p/a'] }), /matches 2 worktrees/)
  })

  it('reads git for at most four worktrees at a time', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ path: `/w/p/w${i}`, repo: 'p', displayName: `w${i}` }))
    const { d } = deps({ ps: ps([...rows, WT_ME]) })
    const inner = d.gitView
    let running = 0
    let peak = 0
    d.gitView = async (g, p) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 2))
      running -= 1
      return inner(g, p)
    }
    await dry(d)
    assert.ok(peak <= 4 && peak > 1, `peak ${peak}`)
  })

  it('closes an orphaned terminal whose worktree is gone, only on apply, and not when it reconnected', async () => {
    const orphan = { handle: 'term_o', worktreePath: '', title: 'me@h:~/orca/workspaces/p/gone', connected: false, orphaned: true }
    const dryRun = deps({ ps: ps([WT_A, WT_ME]), terminals: [orphan] })
    await dry(dryRun.d)
    assert.equal(closeCalls(dryRun.calls).length, 0)
    const live = deps({ ps: ps([WT_A, WT_ME]), terminals: [orphan] })
    await apply(live.d)
    assert.ok(live.calls.cli.some((c) => c.join(' ') === 'terminal close --terminal term_o --environment local'))

    let reconnected = false
    const racing = deps({ ps: ps([WT_ME]), terminals: () => [{ ...orphan, connected: reconnected }] })
    const seen = await dry(racing.d)
    reconnected = true
    // the plan itself differs now, so the hash refuses; the recheck inside closeOrphan is for a change between plan and act
    await assert.rejects(runRetirement(racing.d, checkRequest({ ...req, apply: true, planHash: seen.planHash })), /not the one you were shown/)
    assert.equal(closeCalls(racing.calls).length, 0)
  })

  it('leaves the orphan terminals of a held or protected repository alone', async () => {
    const orphan = (handle: string, repo: string) => ({ handle, worktreePath: '', title: `me@h:~/orca/workspaces/${repo}/gone`, connected: false, orphaned: true })
    const { d, calls } = deps({ ps: ps([WT_ME]), terminals: [orphan('o_held', 'heldrepo'), orphan('o_itmc', 'ITMC'), orphan('o_free', 'free')] })
    d.readHolds = () => ['heldrepo']
    const seen = await dry(d)
    assert.deepEqual(seen.plan.orphans.map((o) => o.handle), ['o_free'])
    await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash }))
    assert.deepEqual(closeCalls(calls), [['terminal', 'close', '--terminal', 'o_free', '--environment', 'local']])
  })

  it('does not close an orphan that reconnected between the plan and the close', async () => {
    const orphan = { handle: 'term_o', worktreePath: '', title: 'me@h:~/orca/workspaces/p/gone', connected: false, orphaned: true }
    let lists = 0
    const { d, calls } = deps({ ps: ps([WT_ME]), terminals: () => (++lists > 2 ? [{ ...orphan, connected: true }] : [orphan]) })
    const seen = await dry(d) // list 1
    const out = await runRetirement(d, checkRequest({ ...req, apply: true, planHash: seen.planHash })) // list 2 plans, list 3 rechecks
    assert.equal(out.applied[0].ok, false)
    assert.match(out.applied[0].error ?? '', /no longer an orphaned/)
    assert.equal(closeCalls(calls).length, 0)
  })

  it('judges nothing when Orca\'s lists cannot be read', async () => {
    const { d } = deps()
    d.cli = async () => {
      throw new Error('Orca is not running')
    }
    await assert.rejects(dry(d), /Orca is not running/)
  })

  it('judges nothing when a safety field is missing from Orca\'s answer', async () => {
    await assert.rejects(dry(deps({ terminals: [{ handle: 'h', worktreePath: '/w/p/a', title: 't' }] }).d), /connected or orphaned/)
    await assert.rejects(dry(deps({ ps: { worktrees: [{ worktreeId: 'r::/w/p/a', path: '/w/p/a' }] } }).d), /repository|agents/)
    await assert.rejects(dry(deps({ terminals: [{ handle: 'h', title: 't', connected: true, orphaned: false }] }).d), /no worktree path/)
  })

  it('keeps a worktree whose git could not be read', async () => {
    const { d } = deps()
    d.gitView = async () => ({ error: 'not the top of a work tree' })
    const out = await dry(d)
    assert.equal(out.plan.verdicts.filter((v) => v.verdict === 'retire').length, 0)
    assert.match(out.report, /git-unread/)
  })
})

describe('the driver retires a finished session\'s worktree itself', () => {
  const who = { key: 'local:owner', host: 'local', sessionId: 'owner', kind: 'terminal' as const, handle: OWNER.address, project: 'p', worktreePath: WT_A.path }
  const owned = { ...WT_A, agents: [OWNER] }
  it('removes the worktree and its branch with no cleanup handed to the session', async () => {
    const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    d.supervisorHandle = () => 'term_supervisor'
    assert.equal(await retireDirectly(d, who, 'a', TIP), null)
    assert.equal(calls.cli.filter((c) => c[0] === 'orchestration' && c[1] === 'send').length, 0)
    const rm = rmCalls(calls)
    assert.equal(rm.length, 1)
    assert.ok(rm[0].includes('--delete-branch'))
    assert.equal(calls.backlog.length, 1)
  })
  it('does not remove the worktree of a session that is no longer listed, or when another one is there', async () => {
    const { d, calls } = deps({ ps: ps([WT_A]) })
    assert.match(String(await retireDirectly(d, who, 'a', TIP)), /not the one listed/)
    const two = deps({ ps: ps([{ ...owned, agents: [OWNER, { ...OWNER, address: 'term_other', orcaSessionId: 'o2' }] }]), terminals: [LIVE_A] })
    assert.match(String(await retireDirectly(two.d, who, 'a', TIP)), /not the one listed/)
    assert.equal(rmCalls(calls).length + rmCalls(two.calls).length, 0)
  })
  it('stops when the sessions of the worktree change between the check and the removal', async () => {
    let listings = 0
    const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    const inner = d.cli
    d.cli = async (args, options) => {
      if (args[0] === 'worktree' && args[1] === 'ps' && ++listings > 1) return ps([{ ...owned, agents: [OWNER, { ...OWNER, address: 'term_new', orcaSessionId: 'o3', state: 'done' }] }])
      return inner(args, options)
    }
    assert.match(String(await retireDirectly(d, who, 'a', TIP)), /sessions of the worktree differ/)
    assert.equal(rmCalls(calls).length, 0)
  })
  it('removes nothing when any check of the retirement fails, and names the reason', async () => {
    const cases: Array<[string, Parameters<typeof deps>[0], RegExp]> = [
      ['not merged', { ps: ps([owned]), terminals: [LIVE_A], merged: false }, /not-merged/],
      ['a live agent', { ps: ps([{ ...owned, agents: [{ ...OWNER, state: 'working' }] }]), terminals: [LIVE_A] }, /live-agent/],
      ['another repository', { ps: ps([{ ...owned, repo: 'ITMC' }]), terminals: [LIVE_A] }, /differs/],
      ['open asks not readable', { ps: ps([owned]), terminals: [LIVE_A], inbox: new Error('unavailable') }, /ask/],
    ]
    for (const [name, over, pattern] of cases) {
      const { d, calls } = deps(over)
      assert.match(String(await retireDirectly(d, who, 'a', TIP)), pattern, name)
      assert.equal(rmCalls(calls).length, 0, name)
    }
    const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    for (const [branch, tip] of [['b', TIP], ['a', MAIN]]) assert.match(String(await retireDirectly(d, who, branch, tip)), /differs/)
    d.readHolds = () => ['p/a']
    assert.match(String(await retireDirectly(d, who, 'a', TIP)), /hold/)
    assert.equal(rmCalls(calls).length, 0)
  })
  it('removes nothing when the driver is stopped while the retirement is read', async () => {
    const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    assert.match(String(await retireDirectly(d, who, 'a', TIP, () => false)), /no longer/)
    assert.equal(rmCalls(calls).length, 0)
  })
  it('asks again before closing anything and before the removal, and stops when it is no longer allowed', async () => {
    for (const allowedCalls of [1, 2, 3]) {
      const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
      let asked = 0
      assert.match(String(await retireDirectly(d, who, 'a', TIP, () => ++asked <= allowedCalls)), /no longer/)
      assert.equal(rmCalls(calls).length, 0, `after ${allowedCalls}`)
    }
  })
  it('names the terminals it closed when the removal then fails, and refuses a session whose own terminal is disconnected', async () => {
    const other = { ...TERM_A, handle: 'term_shell', connected: false }
    const failing = deps({ ps: ps([owned]), terminals: [LIVE_A, other], fail: 'worktree rm' })
    assert.match(String(await retireDirectly(failing.d, who, 'a', TIP)), /terminals closed: term_shell/)
    const own = { ...TERM_A, handle: OWNER.address, connected: false }
    const gone = deps({ ps: ps([owned]), terminals: [own] })
    assert.match(String(await retireDirectly(gone.d, who, 'a', TIP)), /cleanup-session/)
    assert.equal(rmCalls(gone.calls).length, 0)
  })
  it('stops closing terminals once it is no longer allowed', async () => {
    const shells = [{ ...TERM_A, handle: 'term_s1' }, { ...TERM_A, handle: 'term_s2' }]
    const { d, calls } = deps({ ps: ps([owned]), terminals: [LIVE_A, ...shells] })
    // Allowed for the first look, the check before the closes and the first close only.
    let asked = 0
    assert.match(String(await retireDirectly(d, who, 'a', TIP, () => ++asked <= 3)), /no longer/)
    assert.deepEqual(closeCalls(calls).map((c) => c[3]), ['term_s1'])
    assert.equal(rmCalls(calls).length, 0)
  })
  it('refuses a listed session that is not the one the driver judged', async () => {
    const { d, calls } = deps({ ps: ps([{ ...WT_A, agents: [{ ...OWNER, orcaSessionId: 'someone-else' }] }]), terminals: [LIVE_A] })
    assert.match(String(await retireDirectly(d, who, 'a', TIP)), /not the one the driver judged/)
    assert.equal(rmCalls(calls).length, 0)
  })
  it('does not take a worktree another tip or host names', async () => {
    const { d } = deps({ ps: ps([owned]), terminals: [LIVE_A] })
    assert.ok(await retireDirectly(d, { ...who, host: 'remote' }, 'a', TIP))
    assert.ok(await retireDirectly(d, who, 'a', 'nope'))
  })
})

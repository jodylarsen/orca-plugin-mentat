import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { defaultPaths } from './supervisor-state'
import { createRecordService, createRetireService, reviewQueueDir } from './worktree-retire-service'
import { REVIEW_RECORD_DIR, readReviewRecords, writeReviewRecord } from './worktree-review-record'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const temp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retire-sched-')))
  dirs.push(d)
  return d
}
const CLI = { panel: { id: 'orca-cli', surface: 'panel' } }
const TIP = 'c'.repeat(40)
const NOW = new Date('2026-12-30T12:00:00Z')
const HOUR = 3600 * 1000

function setup(opts: { record?: boolean; quietHours?: () => number; recordedHoursAgo?: number; cliFails?: boolean; unreadable?: boolean; rmFails?: boolean; noFiles?: boolean } = {}) {
  const home = temp()
  const paths = defaultPaths(home)
  fs.mkdirSync(paths.stateDir, { recursive: true })
  const wtPath = path.join(home, 'workspaces', 'ocuio', 'review-1')
  const adminDir = path.join(home, 'admin', 'review-1')
  fs.mkdirSync(adminDir, { recursive: true })
  fs.mkdirSync(wtPath, { recursive: true })
  if (!opts.noFiles) {
    fs.mkdirSync(path.join(wtPath, 'out'), { recursive: true })
    fs.writeFileSync(path.join(wtPath, 'out', 'r.json'), '{}')
  }
  fs.mkdirSync(path.join(home, 'workspaces', 'p', 'me'), { recursive: true })
  const me = path.join(home, 'workspaces', 'p', 'me')
  const recordDir = path.join(paths.stateDir, REVIEW_RECORD_DIR)
  if (opts.record !== false) writeReviewRecord(recordDir, { worktreePath: wtPath, repo: 'ocuio', pr: '1', head: TIP, outDir: '/out', gitDir: adminDir, marker: 'a1'.repeat(16) }, NOW.getTime() - (opts.recordedHoursAgo ?? 40) * HOUR)
  const calls: string[][] = []
  const errors: unknown[] = []
  const row = (p: string, name: string, branch: string) => ({ worktreeId: `r::${p}`, path: p, repo: p === wtPath ? 'ocuio' : 'p', displayName: name, branch, workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents: [] })
  const handler = createRetireService({
    cli: async (args) => {
      calls.push(args)
      if (opts.cliFails) throw new Error('Orca is not running')
      if (opts.rmFails && args[0] === 'worktree' && args[1] === 'rm') throw new Error('refused by Orca')
      if (args[0] === 'worktree' && args[1] === 'ps') return { worktrees: [row(wtPath, 'review-1', ''), row(me, 'me', 'refs/heads/me')] }
      if (args[0] === 'terminal') return { terminals: [] }
      return { messages: [] }
    },
    paths,
    home,
    realPath: (p) => p,
    gitView: async (_g, p) => (p === wtPath && opts.unreadable ? { error: 'permission denied' } as any : p === wtPath
      ? { tip: TIP, branch: '', base: 'main', dirty: 0, untracked: fs.existsSync(path.join(wtPath, 'out')) ? 1 : 0, mergedIntoBase: false, aheadOfBase: 2, mainCheckout: false, liveBaseTip: 'b'.repeat(40), baseRefTip: 'b'.repeat(40), ignoredEntries: [], hasOwnWork: false, headOnOrigin: true, gitDir: adminDir, marker: 'a1'.repeat(16), unpreservedWork: false, untrackedEntries: fs.existsSync(path.join(wtPath, 'out')) ? ['out/'] : [], lastChangeMs: NOW.getTime() - 30 * HOUR, moveProblem: null }
      : { tip: 'd'.repeat(40), branch: 'me', base: 'main', dirty: 0, untracked: 0, mergedIntoBase: false, aheadOfBase: 1, mainCheckout: false, liveBaseTip: 'b'.repeat(40), baseRefTip: 'b'.repeat(40), ignoredEntries: [], hasOwnWork: true }),
    now: () => NOW,
    ...(opts.quietHours ? { quietHours: opts.quietHours } : {}),
    logError: (_s, e) => void errors.push(e)
  })
  return { handler, calls, home, paths, wtPath, recordDir, errors }
}
const rms = (calls: string[][]) => calls.filter((c) => c[0] === 'worktree' && c[1] === 'rm')

describe('the scheduled run', () => {
  it('retires a recorded review worktree, moves its files to the queue and drops its record', async () => {
    const s = setup()
    const r = await s.handler.runScheduled()
    assert.equal(r.ran, true, r.message)
    assert.equal(r.retired, 1)
    assert.equal(r.failures, 0)
    assert.equal(rms(s.calls).length, 1)
    assert.equal(fs.existsSync(s.wtPath) ? fs.existsSync(path.join(s.wtPath, 'out')) : false, false)
    assert.equal(fs.readFileSync(path.join(reviewQueueDir(s.home), 'ocuio-review-1', 'files', 'out', 'r.json'), 'utf8'), '{}')
    assert.equal(readReviewRecords(s.recordDir).records.size, 0)
    assert.match(fs.readFileSync(path.join(s.home, 'reports', 'orca-backlog.md'), 'utf8'), /RETIRED ocuio\/review-1 \(detached review worktree, by its review record/)
  })

  it('does nothing for a worktree without a record, and never takes another worktree', async () => {
    const s = setup({ record: false })
    const r = await s.handler.runScheduled()
    assert.equal(r.retired, 0)
    assert.match(r.message, /no review worktree is due/)
    assert.equal(rms(s.calls).length, 0)
  })

  it('tells, once, of a recorded worktree it could not judge, and does not call it not due', async () => {
    const s = setup({ unreadable: true })
    const r = await s.handler.runScheduled()
    assert.equal(r.retired, 0)
    assert.match(r.message, /1 could not be judged/)
    assert.equal(s.errors.length, 1)
    assert.match(String(s.errors[0]), /ocuio\/review-1.*permission denied/)
    await s.handler.runScheduled()
    assert.equal(s.errors.length, 1, 'the same trouble is not told every hour')
    assert.equal(rms(s.calls).length, 0)
  })

  it('does not apply when the setting was turned off while the plan was made', async () => {
    const s = setup()
    const r = await s.handler.runScheduled(() => false)
    assert.equal(r.ran, false)
    assert.match(r.message, /turned off while the plan was made/)
    assert.equal(r.retired, 0)
    assert.equal(rms(s.calls).length, 0)
  })

  it('tells a removal that keeps failing once, not at every run', async () => {
    const s = setup({ rmFails: true, noFiles: true })
    for (let i = 0; i < 3; i++) assert.equal((await s.handler.runScheduled()).failures, 1)
    assert.equal(s.errors.length, 1)
    assert.match(String(s.errors[0]), /refused by Orca/)
  })

  it('tells a failure again when it comes back after a run with nothing due', async () => {
    const s = setup({ rmFails: true, noFiles: true })
    await s.handler.runScheduled()
    assert.equal(s.errors.length, 1)
    fs.rmSync(s.recordDir, { recursive: true, force: true })
    assert.match((await s.handler.runScheduled()).message, /no review worktree is due/)
    writeReviewRecord(s.recordDir, { worktreePath: s.wtPath, repo: 'ocuio', pr: '1', head: TIP, outDir: '/out', gitDir: path.join(s.home, 'admin', 'review-1'), marker: 'a1'.repeat(16) }, NOW.getTime() - 40 * HOUR)
    await s.handler.runScheduled()
    assert.equal(s.errors.length, 2)
  })

  it('waits for the quiet time set in the setting', async () => {
    const quiet = setup({ quietHours: () => 72 })
    assert.equal((await quiet.handler.runScheduled()).retired, 0)
    const ok = setup({ quietHours: () => 12 })
    assert.equal((await ok.handler.runScheduled()).retired, 1)
    const bad = setup({ quietHours: () => Number.NaN })
    assert.equal((await bad.handler.runScheduled()).retired, 1, 'a value that is no number is the default, 24 hours')
  })

  it('does not run twice at once, and an unreadable Orca is no run', async () => {
    const s = setup()
    const [a, b] = await Promise.all([s.handler.runScheduled(), s.handler.runScheduled()])
    assert.equal([a, b].filter((r) => r.ran).length, 1)
    const down = setup({ cliFails: true })
    const r = await down.handler.runScheduled()
    assert.equal(r.ran, false)
    assert.equal(down.errors.length, 1)
  })

  it('closes no terminal of anything else, and says when a record cannot be read', async () => {
    const s = setup()
    fs.writeFileSync(path.join(s.recordDir, 'broken.json'), '{nope')
    const r = await s.handler.runScheduled()
    assert.equal(r.retired, 1)
    assert.ok(s.errors.some((e) => /review records/.test(String(e))))
    assert.equal(s.calls.filter((c) => c[0] === 'terminal' && c[1] === 'close').length, 0)
  })

  it('refuses to apply a plan that is not its own', async () => {
    const s = setup()
    const out = await s.handler({ callerPath: path.join(s.home, 'workspaces', 'p', 'me'), apply: true, planHash: '0123456789abcdef', reviewOnly: true }, CLI)
    assert.equal(out.ok, false)
    assert.equal(rms(s.calls).length, 0)
  })
})

describe('mentat.recordReviewWorktree', () => {
  function recorder(over: { branch?: string; head?: string; main?: boolean; gitAttached?: boolean } = {}) {
    const home = temp()
    const paths = defaultPaths(home)
    fs.mkdirSync(paths.stateDir, { recursive: true })
    const wt = path.join(home, 'wt')
    fs.mkdirSync(wt)
    fs.mkdirSync(path.join(home, 'gitdir-wt'))
    const errors: unknown[] = []
    const handler = createRecordService({
      cli: async () => ({ worktrees: [{ worktreeId: `r::${wt}`, path: wt, repo: 'ocuio', displayName: 'wt', branch: over.branch ?? '', workspaceKind: 'git', isArchived: false, isMainWorktree: over.main ?? false, agents: [] }] }),
      paths,
      realPath: (p) => p,
      git: (async (_cwd: string, args: string[]) => args[0] === 'symbolic-ref' ? { code: over.branch || over.gitAttached ? 0 : 1, stdout: over.branch || over.gitAttached ? 'refs/heads/x\n' : '', stderr: '' } : ({ code: 0, stdout: args.includes('--absolute-git-dir') ? `${gitDirOf(wt)}\n` : `${over.head ?? TIP}\n`, stderr: '' })) as any,
      now: () => NOW,
      logError: (_s, e) => void errors.push(e)
    })
    return { handler, wt, paths }
  }
  const gitDirOf = (wt: string): string => path.join(path.dirname(wt), 'gitdir-wt')
  const body = (wt: string) => ({ worktreePath: wt, repo: 'ocuio', pr: '362', head: TIP, outDir: '/home/u/reports/r1' })

  it('writes the record of a detached worktree at the reviewed head', async () => {
    const { handler, wt, paths } = recorder()
    const r = await handler(body(wt), CLI)
    assert.ok(r.ok, JSON.stringify(r))
    assert.equal(readReviewRecords(path.join(paths.stateDir, REVIEW_RECORD_DIR)).records.get(wt)?.head, TIP)
  })

  it('keeps the gitDir of the checkout in the record, and a missing folder listed first does not stop it', async () => {
    const { handler, wt, paths } = recorder()
    const r = await handler(body(wt), CLI)
    assert.ok(r.ok)
    const rec = readReviewRecords(path.join(paths.stateDir, REVIEW_RECORD_DIR)).records.get(wt)
    assert.equal(rec?.gitDir, gitDirOf(wt))
    assert.equal(fs.readFileSync(path.join(gitDirOf(wt), 'mentat-review-id'), 'utf8').trim(), rec?.marker)
    const again = await handler(body(wt), CLI)
    assert.ok(again.ok)
    assert.equal(readReviewRecords(path.join(paths.stateDir, REVIEW_RECORD_DIR)).records.get(wt)?.marker, rec?.marker, 'recorded again: the same id')
    // the default resolver throws for a folder that is gone; only that row is passed over
    const home = temp()
    const p2 = defaultPaths(home)
    fs.mkdirSync(p2.stateDir, { recursive: true })
    const real = path.join(home, 'wt')
    fs.mkdirSync(real)
    const gd = path.join(home, 'gd')
    fs.mkdirSync(gd)
    const row = (p: string) => ({ worktreeId: `r::${p}`, path: p, repo: 'ocuio', displayName: path.basename(p), branch: '', workspaceKind: 'git', isArchived: false, isMainWorktree: false, agents: [] })
    const h2 = createRecordService({ cli: async () => ({ worktrees: [row(path.join(home, 'gone')), row(real)] }), paths: p2, git: (async (_c: string, args: string[]) => (args[0] === 'symbolic-ref' ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: args.includes('--absolute-git-dir') ? `${gd}\n` : `${TIP}\n`, stderr: '' })) as any, now: () => NOW, logError: () => {} })
    assert.ok((await h2({ worktreePath: real, repo: 'ocuio', pr: '1', head: TIP, outDir: '/o' }, CLI)).ok)
  })

  it('refuses a worktree that git says is on a branch, whatever Orca listed', async () => {
    const { handler, wt, paths } = recorder({ gitAttached: true })
    const out = await handler(body(wt), CLI)
    assert.equal(out.ok, false)
    assert.match(String(out.error), /on a branch/)
    assert.deepEqual(fs.existsSync(path.join(paths.stateDir, 'review-worktrees')) ? fs.readdirSync(path.join(paths.stateDir, 'review-worktrees')) : [], [])
  })

  it('answers only the command line', async () => {
    const { handler, wt, paths } = recorder()
    for (const ctx of [undefined, { panel: { id: 'p1', surface: 'panel' } }]) assert.equal((await handler(body(wt), ctx)).ok, false)
    assert.equal(readReviewRecords(path.join(paths.stateDir, REVIEW_RECORD_DIR)).records.size, 0)
  })

  it('refuses a worktree with a branch, a main checkout, a HEAD that is not the one named, an unlisted path and a bad request', async () => {
    for (const over of [{ branch: 'work' }, { main: true }, { head: 'e'.repeat(40) }]) {
      const { handler, wt, paths } = recorder(over)
      assert.equal((await handler(body(wt), CLI)).ok, false)
      assert.equal(readReviewRecords(path.join(paths.stateDir, REVIEW_RECORD_DIR)).records.size, 0)
    }
    const { handler, wt } = recorder()
    assert.equal((await handler({ ...body(wt), worktreePath: path.join(wt, '..', 'other') }, CLI)).ok, false)
    assert.equal((await handler({ ...body(wt), head: 'abc' }, CLI)).ok, false)
  })
})

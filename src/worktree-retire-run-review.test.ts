import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { GitRunner } from './driver-git'
import type { GitView, ReviewRecord } from './worktree-retire'
import { checkRequest, runRetirement, type RetireDeps } from './worktree-retire-run'

const TIP = 'c'.repeat(40)
const NOW = new Date('2026-12-30T12:00:00Z')
const HOUR = 3600 * 1000
const REV = { path: '/w/ocuio/review-1', repo: 'ocuio', displayName: 'review-1' }
const ME = { path: '/w/me', repo: 'p', displayName: 'me' }
const ps = (rows: Array<Record<string, unknown>>) => ({ worktrees: rows.map((r) => ({ worktreeId: `r::${r.path}`, workspaceKind: 'git', isMainWorktree: false, isArchived: false, agents: [], branch: '', ...r })) })
const record = (over: Partial<ReviewRecord> = {}): ReviewRecord => ({ purpose: 'review', repo: 'ocuio', pr: '1', head: TIP, outDir: '/out', gitDir: '/g/review-1', marker: 'a1'.repeat(16), recordedAtMs: NOW.getTime() - 40 * HOUR, ...over })

interface Calls { undone: number; order: string[]; cli: string[][]; backlog: string[]; moves: Array<{ root: string; entries: readonly string[] }>; removed: string[] }

function deps(over: { view?: Partial<GitView>; records?: Map<string, ReviewRecord>; move?: 'ok' | 'fail' | 'none' | 'strand'; undo?: 'ok' | 'stuck'; viewAfter?: () => Partial<GitView> } = {}): { d: RetireDeps; calls: Calls } {
  const calls: Calls = { undone: 0, order: [], cli: [], backlog: [], moves: [], removed: [] }
  let reads = 0
  let moved = false
  const d: RetireDeps = {
    cli: async (args) => {
      calls.cli.push(args)
      if (args[0] === 'worktree' && args[1] === 'rm') calls.order.push('rm')
      const key = args.slice(0, 2).join(' ')
      if (key === 'worktree ps') return ps([REV, ME])
      if (key === 'terminal list') return { terminals: [] }
      if (key === 'orchestration inbox') return { messages: [] }
      return {}
    },
    git: (async () => ({ code: 0, stdout: '', stderr: '' })) as GitRunner,
    gitView: async (_g, p) => {
      reads++
      const later = reads > 4 && over.viewAfter ? over.viewAfter() : {}
      return {
        tip: TIP, branch: p === REV.path ? '' : 'me', base: 'main', dirty: 0, untracked: moved ? 0 : 2, mergedIntoBase: false, aheadOfBase: 4, mainCheckout: false, liveBaseTip: 'b'.repeat(40), baseRefTip: 'b'.repeat(40),
        ignoredEntries: moved ? [] : ['cache.bin'], hasOwnWork: false, headOnOrigin: true, gitDir: '/g/review-1', marker: 'a1'.repeat(16), unpreservedWork: false, untrackedEntries: moved ? [] : ['out/', 'notes.md'], lastChangeMs: NOW.getTime() - 30 * HOUR, moveProblem: null, ...over.view, ...later
      }
    },
    readHolds: () => [],
    appendBacklog: (line) => void calls.backlog.push(line),
    now: () => NOW,
    queueRoot: '/q',
    readReviewRecords: () => over.records ?? new Map([[REV.path, record()]]),
    ...(over.move === 'none' ? {} : { moveOut: (m) => {
      if (over.move === 'fail') throw new Error('a link is in the way')
      if (over.move === 'strand') throw Object.assign(new Error('stopped (EACCES); these could not be put back and are in /q/stranded: notes.md'), { strandedIn: '/q/stranded' })
      calls.moves.push({ root: m.root, entries: m.entries })
      calls.order.push('move')
      moved = true
      return { queueDir: '/q/ocuio-review-1', moved: m.entries.length, undo: () => { calls.undone++; return over.undo === 'stuck' ? { ok: false, detail: 'notes.md could not be put back' } : { ok: true, detail: 'put back' } } }
    } }),
    removeRecord: (p) => void calls.removed.push(p)
  }
  return { d, calls }
}
const base = { callerPath: '/w/me' }
const dry = (d: RetireDeps, extra: Record<string, unknown> = {}) => runRetirement(d, checkRequest({ ...base, ...extra }))
async function apply(d: RetireDeps, extra: Record<string, unknown> = {}) {
  const seen = await dry(d, extra)
  return runRetirement(d, checkRequest({ ...base, ...extra, apply: true, planHash: seen.planHash }))
}
const rms = (c: Calls) => c.cli.filter((x) => x[0] === 'worktree' && x[1] === 'rm')

describe('retiring a review worktree', () => {
  it('shows it in the dry run, with what it will move, and changes nothing', async () => {
    const { d, calls } = deps()
    const out = await dry(d)
    assert.match(out.report, /RETIRE ocuio\/review-1 .*move 3 untracked\/ignored/)
    assert.equal(calls.moves.length + rms(calls).length + calls.backlog.length, 0)
  })

  it('moves its files first, then removes it without force, logs it and drops its record', async () => {
    const { d, calls } = deps()
    const out = await apply(d)
    assert.equal(out.failures, 0)
    assert.deepEqual(calls.moves.map((m) => [...m.entries]), [['out/', 'notes.md', 'cache.bin']])
    assert.deepEqual(rms(calls), [['worktree', 'rm', '--worktree', `id:r::${REV.path}`, '--delete-branch', '--environment', 'local']])
    assert.deepEqual(calls.order, ['move', 'rm'])
    assert.match(calls.backlog[0], /detached review worktree, by its review record.*3 untracked or ignored path\(s\) moved to \/q\/ocuio-review-1/)
    assert.deepEqual(calls.removed, [REV.path])
  })

  it('does not remove it when the move is refused', async () => {
    const { d, calls } = deps({ move: 'fail' })
    const out = await apply(d)
    assert.equal(out.failures, 1)
    assert.match(out.applied[0].error ?? '', /not removed: a link is in the way/)
    assert.equal(rms(calls).length, 0)
    assert.equal(calls.backlog.length, 0)
  })

  it('does not remove it when there is nowhere to move its files to', async () => {
    const { d, calls } = deps({ move: 'none' })
    const out = await apply(d)
    assert.match(out.applied[0].error ?? '', /nowhere to move/)
    assert.equal(rms(calls).length, 0)
  })

  it('does not move or remove anything when the files changed since the plan', async () => {
    const { d, calls } = deps({ viewAfter: () => ({ untrackedEntries: ['out/', 'notes.md', 'late.txt'], untracked: 3 }) })
    const out = await apply(d)
    assert.match(out.applied[0].error ?? '', /changed since the plan/)
    assert.equal(calls.moves.length + rms(calls).length, 0)
  })

  it('does not remove it when a file appeared while its files were moved, and says where the others are', async () => {
    let late = false
    const { d, calls } = deps({ viewAfter: () => (late ? { untrackedEntries: ['late.txt'], untracked: 1 } : {}) })
    const inner = d.moveOut!
    d.moveOut = (m) => {
      const r = inner(m)
      late = true
      return r
    }
    // the plan's reads come first; only the read after the move sees the new file
    const seen = await dry(d)
    const out = await runRetirement(d, checkRequest({ ...base, apply: true, planHash: seen.planHash }))
    assert.match(out.applied[0].error ?? '', /new files appeared.*put back/)
    assert.equal(calls.undone, 1)
    assert.equal(rms(calls).length, 0)
  })

  it('says where the files are when reading again after the move throws', async () => {
    const { d, calls } = deps()
    const cli = d.cli
    let after = false
    const inner = d.moveOut!
    d.moveOut = (m) => {
      const r = inner(m)
      after = true
      return r
    }
    d.cli = async (args) => {
      if (after && args[0] === 'worktree' && args[1] === 'ps') throw new Error('Orca went away')
      return cli(args)
    }
    const seen = await dry(d)
    const out = await runRetirement(d, checkRequest({ ...base, apply: true, planHash: seen.planHash }))
    assert.match(out.applied[0].error ?? '', /Orca went away.*put back/)
    assert.equal(calls.undone, 1)
    assert.equal(rms(calls).length, 0)
  })

  it('does not remove it when it gained a tracked change meanwhile', async () => {
    const { d, calls } = deps({ viewAfter: () => ({ dirty: 1 }) })
    const out = await apply(d)
    assert.equal(out.failures, 1)
    assert.equal(rms(calls).length, 0)
  })

  it('leaves the files in the queue when the removal call fails, since Orca may still be removing, and names them', async () => {
    const { d, calls } = deps()
    const cli = d.cli
    d.cli = async (args) => {
      if (args[0] === 'worktree' && args[1] === 'rm') throw new Error('timed out')
      return cli(args)
    }
    const out = await apply(d)
    assert.match(out.applied[0].error ?? '', /timed out.*moved to \/q\/ocuio-review-1 and stay there/)
    assert.equal(calls.undone, 0, 'nothing is put back into a folder that may be going')
    assert.match(calls.backlog[0], /NOT CONFIRMED .*\/q\/ocuio-review-1/)
    assert.equal(calls.removed.length, 0)
  })

  it('names the queue folder and writes a backlog line when its files cannot be put back after a refused re-read', async () => {
    let late = false
    const { d, calls } = deps({ undo: 'stuck', viewAfter: () => (late ? { untrackedEntries: ['late.txt'], untracked: 1 } : {}) })
    const inner = d.moveOut!
    d.moveOut = (m) => {
      const r = inner(m)
      late = true
      return r
    }
    const seen = await dry(d)
    const out = await runRetirement(d, checkRequest({ ...base, apply: true, planHash: seen.planHash }))
    assert.match(out.applied[0].error ?? '', /moved to \/q\/ocuio-review-1; notes.md could not be put back/)
    assert.match(calls.backlog[0], /NOT RETIRED .*moved to \/q\/ocuio-review-1/)
  })

  it('writes a backlog line when a move fails halfway and part of it cannot be put back', async () => {
    const { d, calls } = deps({ move: 'strand' })
    const out = await apply(d)
    assert.match(out.applied[0].error ?? '', /could not be put back/)
    assert.match(calls.backlog[0], /NOT RETIRED .*some of its files are in \/q\/stranded/)
  })

  it('is kept when it has no record, and retired when the request names it', async () => {
    const none = deps({ records: new Map() })
    assert.match((await dry(none.d)).report, /KEEP\s+ocuio\/review-1 — .*no-branch/)
    const named = deps({ records: new Map() })
    const out = await apply(named.d, { finished: ['ocuio/review-1'] })
    assert.equal(out.failures, 0)
    assert.equal(rms(named.calls).length, 1)
    assert.match(named.calls.backlog[0], /named in the request/)
    assert.equal(named.calls.removed.length, 0)
  })

  it('applies its own plan only: a review-only run leaves a named worktree and takes a recorded one', async () => {
    const named = deps({ records: new Map() })
    const out = await apply(named.d, { reviewOnly: true, finished: ['ocuio/review-1'] })
    assert.equal(rms(named.calls).length, 0)
    assert.match(out.report, /not-review/)
    const rec = deps()
    await apply(rec.d, { reviewOnly: true })
    assert.equal(rms(rec.calls).length, 1)
  })

  it('runs with no caller when the scheduler asks, and still refuses a caller that is not inside a worktree when a person asks', async () => {
    const { d } = deps()
    const out = await runRetirement(d, { callerPath: '', apply: false, planHash: '', finished: [], holds: [], allowProtected: [], reviewOnly: true })
    assert.match(out.report, /RETIRE ocuio\/review-1/)
    await assert.rejects(runRetirement(d, { callerPath: '/nowhere', apply: false, planHash: '', finished: [], holds: [], allowProtected: [], reviewOnly: true }), /callerPath/)
  })
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { nodeGitRunner } from './driver-git'
import { readGitView } from './worktree-retire-git'

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
const g = (cwd: string, ...args: string[]): string => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8' }).trim()

let root = ''
let main = ''
const wt = (n: string): string => path.join(root, n)

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retire-git-')))
  const origin = path.join(root, 'origin.git')
  fs.mkdirSync(origin)
  g(origin, 'init', '--bare', '-b', 'main')
  main = path.join(root, 'main')
  g(root, 'clone', origin, main)
  g(main, 'checkout', '-b', 'main')
  fs.writeFileSync(path.join(main, 'a.txt'), '1\n')
  g(main, 'add', '.')
  g(main, 'commit', '-m', 'one')
  g(main, 'push', '-u', 'origin', 'main')
  g(main, 'remote', 'set-head', 'origin', 'main')
  // merged branch: fast-forwarded into main and pushed
  g(main, 'worktree', 'add', '-b', 'merged', wt('merged'))
  fs.writeFileSync(path.join(wt('merged'), 'b.txt'), '2\n')
  g(wt('merged'), 'add', '.')
  g(wt('merged'), 'commit', '-m', 'two')
  g(main, 'merge', '--ff-only', 'merged')
  g(main, 'push', 'origin', 'main')
  // unmerged branch with a local commit
  g(main, 'worktree', 'add', '-b', 'unmerged', wt('unmerged'), 'main')
  fs.writeFileSync(path.join(wt('unmerged'), 'c.txt'), '3\n')
  g(wt('unmerged'), 'add', '.')
  g(wt('unmerged'), 'commit', '-m', 'three')
  // clean branch at main, then dirty / untracked / ignored variants
  for (const n of ['dirty', 'untracked', 'ignored', 'stale']) g(main, 'worktree', 'add', '-b', n, wt(n), 'main')
  fs.writeFileSync(path.join(wt('dirty'), 'a.txt'), 'changed\n')
  fs.writeFileSync(path.join(wt('untracked'), 'new.txt'), 'x\n')
  fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'secret.local\nnode_modules/\n', { flag: 'a' })
  fs.writeFileSync(path.join(wt('ignored'), 'secret.local'), 'x\n')
  fs.mkdirSync(path.join(wt('ignored'), 'node_modules'))
  fs.writeFileSync(path.join(wt('ignored'), 'node_modules', 'x'), 'x\n')
  // origin moves on without this checkout fetching
  const other = path.join(root, 'other')
  g(root, 'clone', origin, other)
  fs.writeFileSync(path.join(other, 'd.txt'), '4\n')
  g(other, 'add', '.')
  g(other, 'commit', '-m', 'four')
  g(other, 'push', 'origin', 'main')
})
after(() => fs.rmSync(root, { recursive: true, force: true }))

describe('readGitView on real repositories', () => {
  it('reads a worktree without changes', async () => {
    const v = await readGitView(nodeGitRunner, wt('dirty'))
    assert.ok(!('error' in v), JSON.stringify(v))
    assert.equal(v.dirty, 1)
    assert.equal(v.branch, 'dirty')
    assert.equal(v.base, 'main')
  })

  it('sees an untracked file and an ignored non-disposable file', async () => {
    const u = await readGitView(nodeGitRunner, wt('untracked'))
    assert.ok(!('error' in u) && u.untracked === 1)
    const i = await readGitView(nodeGitRunner, wt('ignored'))
    assert.ok(!('error' in i))
    assert.ok(i.ignoredEntries.includes('secret.local'))
    assert.ok(i.ignoredEntries.some((e) => e.startsWith('node_modules')))
  })

  it('reports a branch with its own commit as not merged', async () => {
    const v = await readGitView(nodeGitRunner, wt('unmerged'))
    assert.ok(!('error' in v))
    assert.notEqual(v.mergedIntoBase, true)
    assert.equal(v.aheadOfBase, 1)
  })

  it('asks the remote for the live tip, which is newer than the checkout\'s last fetch', async () => {
    const v = await readGitView(nodeGitRunner, wt('stale'))
    assert.ok(!('error' in v))
    assert.match(v.liveBaseTip ?? '', /^[0-9a-f]{40}$/)
    assert.match(v.baseRefTip ?? '', /^[0-9a-f]{40}$/, JSON.stringify(v))
    assert.notEqual(v.liveBaseTip, v.baseRefTip, 'the plan must see that origin moved')
  })

  it('proves a merged branch against the one commit of the tracking ref, and a tracking ref that moved is not trusted', async () => {
    const v = await readGitView(nodeGitRunner, wt('merged'))
    assert.ok(!('error' in v))
    assert.equal(v.mergedIntoBase, true)
    assert.equal(v.aheadOfBase, 0)
    assert.equal(v.baseRefTip, g(main, 'rev-parse', 'refs/remotes/origin/main'))
    // a fetch that lands while the view is read moves the ref between the two reads
    let calls = 0
    const moving: typeof nodeGitRunner = async (cwd, args, opts) => {
      if (args[0] === 'rev-parse' && args.includes('--quiet') && ++calls === 2) g(main, 'fetch', 'origin')
      return nodeGitRunner(cwd, args, opts)
    }
    const w = await readGitView(moving, wt('stale'))
    assert.ok(!('error' in w))
    assert.equal(w.baseRefTip, null, 'the tracking ref changed during the read')
  })

  it('asks a relative origin from the checkout, not from where the ask runs', async () => {
    const rel = path.join(root, 'relclone')
    g(root, 'clone', path.join(root, 'origin.git'), rel)
    g(rel, 'remote', 'set-url', 'origin', '../origin.git')
    const v = await readGitView(nodeGitRunner, rel)
    assert.ok(!('error' in v))
    assert.match(v.liveBaseTip ?? '', /^[0-9a-f]{40}$/)
  })

  it('has no live tip when origin cannot be reached', async () => {
    g(wt('merged'), 'remote', 'set-url', 'origin', path.join(root, 'nowhere.git'))
    const v = await readGitView(nodeGitRunner, wt('merged'))
    assert.ok(!('error' in v))
    assert.equal(v.liveBaseTip, null)
  })

  it('records whether the branch has commits of its own, so an unused worktree is told from a finished one', async () => {
    const used = await readGitView(nodeGitRunner, wt('merged'))
    assert.ok(!('error' in used))
    assert.equal(used.hasOwnWork, true)
    const fresh = await readGitView(nodeGitRunner, wt('stale'))
    assert.ok(!('error' in fresh))
    assert.equal(fresh.hasOwnWork, false, 'created from main, never committed to')
  })

  it('does not take a branch that was only brought up to date for finished work', async () => {
    g(main, 'worktree', 'add', '-b', 'idle', wt('idle'), 'HEAD~1')
    g(wt('idle'), 'merge', '--ff-only', 'main')
    const v = await readGitView(nodeGitRunner, wt('idle'))
    assert.ok(!('error' in v))
    assert.equal(v.hasOwnWork, false, 'a fast-forward is synchronization, not work')
  })

  it('does not count a fast-forward made with -m, whatever suffix git writes after it', async () => {
    g(main, 'worktree', 'add', '-b', 'idle2', wt('idle2'), 'HEAD~1')
    g(wt('idle2'), 'merge', '-m', 'sync', 'main')
    const v = await readGitView(nodeGitRunner, wt('idle2'))
    assert.ok(!('error' in v))
    assert.equal(v.hasOwnWork, false)
  })

  it('counts a real merge as work even when the merged branch is called fix-fast-forward', async () => {
    g(main, 'worktree', 'add', '-b', 'mergey', wt('mergey'), 'HEAD~1')
    g(main, 'branch', 'fix-fast-forward', 'HEAD~1')
    g(main, 'worktree', 'add', wt('ffsrc'), 'fix-fast-forward')
    fs.writeFileSync(path.join(wt('ffsrc'), 'ff.txt'), 'x\n')
    g(wt('ffsrc'), 'add', '.')
    g(wt('ffsrc'), 'commit', '-m', 'ff source')
    // the only entry that can count is "merge fix-fast-forward: Merge made by the 'ort' strategy." (no commit of its own)
    g(wt('mergey'), 'merge', '--no-ff', '-m', 'merge it', 'fix-fast-forward')
    const v = await readGitView(nodeGitRunner, wt('mergey'))
    assert.ok(!('error' in v))
    assert.equal(v.hasOwnWork, true)
  })

  it('asks an origin given as a relative path without a leading dot from the checkout', async () => {
    const rel = path.join(root, 'relclone2')
    g(root, 'clone', path.join(root, 'origin.git'), rel)
    g(rel, 'remote', 'set-url', 'origin', path.join('..', 'origin.git').replace(/^\.\.\//, '../'))
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
    const deep = path.join(root, 'sub', 'deepclone')
    g(root, 'clone', path.join(root, 'origin.git'), deep)
    fs.cpSync(path.join(root, 'origin.git'), path.join(deep, 'remotes', 'origin.git'), { recursive: true })
    g(deep, 'remote', 'set-url', 'origin', 'remotes/origin.git')
    const v = await readGitView(nodeGitRunner, deep)
    assert.ok(!('error' in v))
    assert.match(v.liveBaseTip ?? '', /^[0-9a-f]{40}$/)
  })

  it('returns an error for a folder that is not a work tree', async () => {
    const v = await readGitView(nodeGitRunner, path.join(root, 'main', 'nope'))
    assert.ok('error' in v)
  })
})

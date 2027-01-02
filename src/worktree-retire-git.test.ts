import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { nodeGitRunner } from './driver-git'
import { moveEntriesOf } from './worktree-retire'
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
  fs.writeFileSync(path.join(main, '.git', 'info', 'exclude'), 'secret.local\nnode_modules/\n*.local\n', { flag: 'a' })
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

  it('names the files behind a wholly ignored folder, reads the declared regenerable paths and gets a branch worktree ready to move its leftovers', async () => {
    g(main, 'worktree', 'add', '-b', 'agentfiles', wt('agentfiles'), 'main')
    const w = wt('agentfiles')
    fs.writeFileSync(path.join(w, '.mentat-regenerable'), '# fetched\ngen/\n')
    g(w, 'add', '.mentat-regenerable')
    g(w, 'commit', '-m', 'declare')
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '.claude/\ngen/\n')
    fs.mkdirSync(path.join(w, '.claude'))
    fs.writeFileSync(path.join(w, '.claude', 'settings.local.json'), '{}')
    fs.mkdirSync(path.join(w, 'gen'))
    fs.writeFileSync(path.join(w, 'gen', 'schema.json'), '1')
    const v = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in v), JSON.stringify(v))
    assert.deepEqual([...v.ignoredEntries].sort(), ['.claude/settings.local.json', 'gen/schema.json'])
    assert.deepEqual(v.regenerable, ['gen/'])
    assert.equal(v.moveProblem, undefined, 'nothing is left to move, so nothing is looked at')
    fs.writeFileSync(path.join(w, 'secret.local'), 'x')
    const left = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in left))
    assert.equal(left.moveProblem, null)
    assert.ok(typeof left.gitDir === 'string' && left.gitDir !== '')
    // a link inside a declared folder is not discarded unseen: the folder cannot be judged, and keeps the worktree
    fs.symlinkSync('/etc/hostname', path.join(w, 'gen', 'link'))
    const linked = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in linked))
    assert.match((linked.ignoredOpaque ?? []).join(), /gen\/: gen\/link is a link/)
    fs.rmSync(path.join(w, 'gen', 'link'))
    fs.symlinkSync('/etc/hostname', path.join(w, 'odd.local'))
    const bad = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in bad))
    assert.match((bad.ignoredOpaque ?? []).join(), /odd.local: it is a link/)
  })

  it('takes a declaration only when it is a regular file of the commit, not a link whose target reads like one', async () => {
    const w = wt('linkdecl')
    g(main, 'worktree', 'add', '-b', 'linkdecl', w, 'main')
    fs.symlinkSync('gen/', path.join(w, '.mentat-regenerable'))
    g(w, 'add', '.mentat-regenerable')
    g(w, 'commit', '-m', 'declare by link')
    const v = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in v))
    assert.deepEqual(v.regenerable, [])
  })

  it('lists no emptied folder after its files were moved out, so the re-read finds nothing new', async () => {
    const w = wt('emptied')
    g(main, 'worktree', 'add', '-b', 'emptied', w, 'main')
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), 'scratchdir/\n')
    fs.mkdirSync(path.join(w, 'scratchdir', 'nested'), { recursive: true })
    fs.writeFileSync(path.join(w, 'scratchdir', 'nested', 'n.txt'), 'n')
    const before = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in before))
    assert.deepEqual(before.ignoredEntries, ['scratchdir/nested/n.txt'])
    fs.rmSync(path.join(w, 'scratchdir', 'nested', 'n.txt'))
    const after = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in after))
    assert.deepEqual(after.ignoredEntries, [])
  })

  it('does not take a folder for build output only because of its name: git lists it when an ignored file is all that is in it', async () => {
    const w = wt('collapsed')
    g(main, 'worktree', 'add', '-b', 'collapsed', w, 'main')
    fs.mkdirSync(path.join(w, 'build'))
    fs.writeFileSync(path.join(w, 'build', 'notes.local'), 'n')
    const v = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in v))
    assert.ok(v.ignoredEntries.includes('build/notes.local'), JSON.stringify(v.ignoredEntries))
    assert.ok(!v.ignoredEntries.includes('build/'), 'kept for judgement as the file')
  })

  it('cannot look through an ignored folder that holds another checkout, and reads no declaration for a detached review', async () => {
    const w = wt('nested')
    g(main, 'worktree', 'add', '-b', 'nested', w, 'main')
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '.worktrees/\n')
    fs.mkdirSync(path.join(w, '.worktrees', 'x'), { recursive: true })
    fs.writeFileSync(path.join(w, '.worktrees', 'x', '.git'), 'gitdir: /elsewhere\n')
    const v = await readGitView(nodeGitRunner, w)
    assert.ok(!('error' in v))
    assert.match((v.ignoredOpaque ?? []).join(), /another checkout/)
    // a review of a pull request head: the head declares `reports/` regenerable and ignores it, and none of that counts
    const r = wt('rev')
    g(main, 'worktree', 'add', '-b', 'rev-src', r, 'main')
    fs.writeFileSync(path.join(r, '.mentat-regenerable'), 'reports/\n')
    g(r, 'add', '.mentat-regenerable')
    g(r, 'commit', '-m', 'declare')
    g(r, 'checkout', '-q', '--detach')
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), 'reports/\n')
    fs.mkdirSync(path.join(r, 'reports'))
    fs.writeFileSync(path.join(r, 'reports', 'findings.md'), 'f')
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '.claude/\n')
    fs.mkdirSync(path.join(r, '.claude'))
    fs.writeFileSync(path.join(r, '.claude', 'settings.local.json'), '{}')
    const d = await readGitView(nodeGitRunner, r)
    assert.ok(!('error' in d))
    // the agent file is ignored here and is among the files a review moves, not discarded
    assert.ok(d.ignoredEntries.includes('.claude/'))
    assert.deepEqual(moveEntriesOf(d).sort(), ['.claude/', 'reports/'])
    assert.deepEqual(d.regenerable, [])
    assert.ok(d.ignoredEntries.includes('reports/'))
    assert.equal(d.ignoredOpaque, undefined)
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

describe('readGitView: a merge into an integration branch', () => {
  /** A worktree on `name` with one commit, pushed nowhere; returns its tip. */
  const branch = (name: string): string => {
    g(main, 'worktree', 'add', '-b', name, wt(name), 'origin/develop')
    fs.writeFileSync(path.join(wt(name), `${name}.txt`), `${name}\n`)
    g(wt(name), 'add', '.')
    g(wt(name), 'commit', '-m', name)
    return g(wt(name), 'rev-parse', 'HEAD')
  }
  let squash = ''
  const answer = (over: Record<string, unknown>) => async () => ({ pr: { number: 7, base: 'develop', merged: true, closed: true, mergeCommit: squash, ...over }, source: 'ok' }) as never
  const none = async () => ({ pr: 'none', source: 'ok' }) as never
  const view = async (name: string, lookup?: Parameters<typeof readGitView>[4]) => {
    const v = await readGitView(nodeGitRunner, wt(name), undefined, undefined, lookup)
    assert.ok(!('error' in v), JSON.stringify(v))
    return v
  }

  before(() => {
    g(main, 'remote', 'set-url', 'origin', path.join(root, 'origin.git'))
    g(main, 'fetch', 'origin')
    g(main, 'push', 'origin', 'origin/main:refs/heads/develop')
    g(main, 'fetch', 'origin')
    // ancestry: the branch is fast-forwarded into develop only
    branch('in-develop')
    g(wt('in-develop'), 'push', 'origin', 'HEAD:refs/heads/develop')
    // squash: develop gets another commit with the same change
    branch('squashed')
    branch('squashed-more')
    // what the squash merges left on develop: commits of their own, with neither head in their history
    g(main, 'worktree', 'add', '--detach', wt('develop-tip'), 'origin/develop')
    g(main, 'fetch', 'origin')
    g(wt('develop-tip'), 'reset', '--hard', 'origin/develop')
    g(wt('develop-tip'), 'merge', '--squash', 'squashed')
    g(wt('develop-tip'), 'commit', '-m', 'squash (#7)')
    squash = g(wt('develop-tip'), 'rev-parse', 'HEAD')
    g(wt('develop-tip'), 'push', 'origin', 'HEAD:refs/heads/develop')
    g(main, 'fetch', 'origin')
  })

  it('finds a branch that is in develop and not in main', async () => {
    const v = await view('in-develop')
    assert.equal(v.base, 'develop')
    assert.equal(v.mergedIntoBase, true)
    assert.equal(v.aheadOfBase, 0)
    assert.equal(v.liveBaseTip, v.baseRefTip)
  })

  it('takes the merged pull request whose head is the tip (squash or rebase merge)', async () => {
    const tip = g(wt('squashed'), 'rev-parse', 'HEAD')
    const v = await view('squashed', answer({ head: tip }))
    assert.equal(v.base, 'develop')
    assert.equal(v.mergedIntoBase, true)
    assert.equal(v.aheadOfBase, 0)
    assert.equal(v.mergedPr, 7)
  })

  it('checks the merge commit against the very tip it compares with the remote, when a fetch moves the ref meanwhile', async () => {
    const head = g(wt('squashed'), 'rev-parse', 'HEAD')
    const ref = 'refs/remotes/origin/develop'
    const now = g(main, 'rev-parse', ref)
    let moved = false
    const moving: typeof nodeGitRunner = async (cwd, args, opts) => {
      if (!moved && args[0] === 'rev-parse' && args.includes('--quiet') && args.includes(ref)) {
        moved = true
        g(main, 'update-ref', ref, `${squash}~1`)
      }
      return nodeGitRunner(cwd, args, opts)
    }
    try {
      const v = await readGitView(moving, wt('squashed'), undefined, undefined, answer({ head }))
      assert.ok(moved && !('error' in v))
      assert.notEqual(v.mergedIntoBase, true)
    } finally {
      g(main, 'update-ref', ref, now)
    }
  })

  it('refuses a squash merge whose commit the target no longer has, or the forge does not name', async () => {
    const head = g(wt('squashed'), 'rev-parse', 'HEAD')
    for (const mergeCommit of [head, 'f'.repeat(40), undefined]) {
      assert.notEqual((await view('squashed', answer({ head, mergeCommit }))).mergedIntoBase, true, String(mergeCommit))
    }
  })

  it('does not count develop for a pull request that went into a stack parent', async () => {
    const head = g(wt('in-develop'), 'rev-parse', 'HEAD')
    assert.notEqual((await view('in-develop', answer({ head, base: 'fix-parent' }))).mergedIntoBase, true)
  })

  it('keeps a branch that is in the default branch while its pull request is open, or the forge cannot be read', async () => {
    const head = g(wt('merged'), 'rev-parse', 'HEAD')
    const open = await view('merged', answer({ head, merged: false, closed: false }))
    assert.equal(open.mergedIntoBase, false)
    assert.equal(open.aheadOfBase, 0)
    assert.equal((await view('merged', async () => ({ pr: null, source: 'error' }) as never)).mergedIntoBase, false)
    assert.equal((await view('merged', none)).mergedIntoBase, true)
  })

  it('keeps a branch in the default branch whose pull request for this tip was closed unmerged, and says why', async () => {
    const head = g(wt('merged'), 'rev-parse', 'HEAD')
    const closed = await view('merged', answer({ head, merged: false, closed: true }))
    assert.equal(closed.mergedIntoBase, false)
    assert.match(closed.mergeBlocked ?? '', /closed without a merge/)
    // an older pull request, closed unmerged at another commit, says nothing about this one
    assert.equal((await view('merged', answer({ head: 'f'.repeat(40), merged: false, closed: true }))).mergedIntoBase, true)
    // merged into a stack parent that reached the default branch since: the work is there
    assert.equal((await view('merged', answer({ head, base: 'fix-parent' }))).mergedIntoBase, true)
    assert.match((await view('merged', async () => ({ pr: null, source: 'error' }) as never)).mergeBlocked ?? '', /forge/)
  })

  it('looks for no other target when the default branch is not known', async () => {
    const noDefault: typeof nodeGitRunner = async (cwd, args, opts) =>
      args.includes('refs/remotes/origin/HEAD') || args.some((a) => /^refs\/remotes\/origin\/(main|master)$/.test(a)) && args.includes('show-ref')
        ? { code: 1, stdout: '', stderr: '' } as never
        : nodeGitRunner(cwd, args, opts)
    const v = await readGitView(noDefault, wt('in-develop'), undefined, undefined, none)
    assert.ok(!('error' in v))
    assert.equal(v.base, null)
    assert.notEqual(v.mergedIntoBase, true)
  })

  it('refuses a branch with a commit beyond the merged head', async () => {
    const head = g(wt('squashed-more'), 'rev-parse', 'HEAD')
    fs.writeFileSync(path.join(wt('squashed-more'), 'extra.txt'), 'x\n')
    g(wt('squashed-more'), 'add', '.')
    g(wt('squashed-more'), 'commit', '-m', 'extra')
    const v = await view('squashed-more', answer({ head }))
    assert.notEqual(v.mergedIntoBase, true)
  })

  it('refuses a merge into a branch that is not an integration branch', async () => {
    const head = g(wt('squashed'), 'rev-parse', 'HEAD')
    assert.notEqual((await view('squashed', answer({ head, base: 'fix-parent' }))).mergedIntoBase, true)
  })

  it('keeps a branch in develop whose pull request is open, or when the forge cannot be read', async () => {
    const open = await view('in-develop', answer({ merged: false, closed: false, base: 'main', head: g(wt('in-develop'), 'rev-parse', 'HEAD') }))
    assert.notEqual(open.mergedIntoBase, true)
    const failed = await view('in-develop', async () => ({ pr: null, source: 'error' }) as never)
    assert.notEqual(failed.mergedIntoBase, true)
    assert.equal((await view('in-develop', none)).mergedIntoBase, true)
  })
})

describe('readGitView: what keeps another target from counting', () => {
  const none = async () => ({ pr: 'none', source: 'ok' }) as never
  const view = async (name: string, lookup: Parameters<typeof readGitView>[4], required?: Parameters<typeof readGitView>[5], git = nodeGitRunner) => {
    const v = await readGitView(git, wt(name), undefined, undefined, lookup, required)
    assert.ok(!('error' in v), JSON.stringify(v))
    return v
  }

  it('judges only the base the project rules name, and nothing when the rules cannot be read', async () => {
    assert.notEqual((await view('in-develop', none, 'main')).mergedIntoBase, true)
    const named = await view('in-develop', none, 'develop')
    assert.deepEqual([named.base, named.mergedIntoBase], ['develop', true])
    const unread = await view('merged', none, null)
    assert.notEqual(unread.mergedIntoBase, true)
    assert.match(unread.mergeBlocked ?? '', /rules/)
  })

  it('keeps a worktree whose named base the cleanup skill cannot verify', async () => {
    const v = await view('in-develop', none, 'release')
    assert.notEqual(v.mergedIntoBase, true)
    assert.match(v.mergeBlocked ?? '', /release/)
  })

  it('tries no other branch when git cannot compare with the default one', async () => {
    const failing: typeof nodeGitRunner = async (cwd, args, opts) =>
      args[0] === 'merge-base' && args.includes('refs/remotes/origin/main') ? ({ code: 128, stdout: '', stderr: '' }) as never : nodeGitRunner(cwd, args, opts)
    const v = await view('in-develop', none, undefined, failing)
    assert.notEqual(v.mergedIntoBase, true)
    assert.match(v.mergeBlocked ?? '', /compare/)
  })

  it('tries no other branch when the repository has a forge that was not asked', async () => {
    g(main, 'config', `url.${path.join(root, 'origin.git')}.insteadOf`, 'https://forge.example/o/r.git')
    const url = g(main, 'remote', 'get-url', 'origin')
    g(main, 'config', 'remote.origin.url', 'https://forge.example/o/r.git')
    try {
      const silent = async () => ({ pr: null, source: 'unconfigured' }) as never
      assert.notEqual((await view('in-develop', silent)).mergedIntoBase, true)
      assert.notEqual((await view('in-develop', silent, 'develop')).mergedIntoBase, true)
      // a fetch can bring the tip into the named base between the first look and the comparison
      assert.match((await view('squashed', silent, 'develop')).mergeBlocked ?? '', /forge access/)
    } finally {
      g(main, 'config', 'remote.origin.url', url)
    }
  })
})

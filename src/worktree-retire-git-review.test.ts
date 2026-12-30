import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { nodeGitRunner } from './driver-git'
import { headOnOrigin, readGitView, unpreservedWork } from './worktree-retire-git'
import { MARKER_FILE, ensureMarker } from './worktree-review-record'

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
const g = (cwd: string, ...args: string[]): string => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8' }).trim()

let root = ''
let main = ''
let origin = ''
const wt = (n: string): string => path.join(root, n)
const tipOf = (n: string): string => g(wt(n), 'rev-parse', 'HEAD')
const commits: Record<string, string> = {}

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'retire-review-git-')))
  origin = path.join(root, 'origin.git')
  fs.mkdirSync(origin)
  g(origin, 'init', '--bare', '-b', 'main')
  main = path.join(root, 'main')
  g(root, 'clone', origin, main)
  g(main, 'checkout', '-b', 'main')
  for (const n of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(main, `${n}.txt`), `${n}\n`)
    g(main, 'add', '.')
    g(main, 'commit', '-m', n)
    commits[n] = g(main, 'rev-parse', 'HEAD')
  }
  // origin has main at "two" first, then moves on to "three" after the review looked at "two"
  g(main, 'push', 'origin', `${commits.two}:refs/heads/main`)
  g(main, 'push', 'origin', 'main')
  // a pull request head that is on no branch
  g(main, 'checkout', '-q', '-b', 'pr', commits.three)
  fs.writeFileSync(path.join(main, 'pr.txt'), 'pr\n')
  g(main, 'add', '.')
  g(main, 'commit', '-m', 'pr')
  commits.pr = g(main, 'rev-parse', 'HEAD')
  g(main, 'push', 'origin', `${commits.pr}:refs/pull/5/head`)
  // a commit that only this checkout has
  fs.writeFileSync(path.join(main, 'local.txt'), 'local\n')
  g(main, 'add', '.')
  g(main, 'commit', '-m', 'local only')
  commits.local = g(main, 'rev-parse', 'HEAD')
  g(main, 'checkout', '-q', 'main')
  for (const n of ['two', 'pr', 'local']) g(main, 'worktree', 'add', '--detach', wt(`d-${n}`), commits[n])
  g(main, 'worktree', 'add', '--detach', wt('d-fresh'), commits.two)
  g(main, 'worktree', 'add', '-b', 'branchy', wt('branchy'), 'main')
})
after(() => fs.rmSync(root, { recursive: true, force: true }))

describe('readGitView of a detached review worktree', () => {
  it('finds HEAD on origin when origin has moved on past it', async () => {
    const v = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in v), JSON.stringify(v))
    assert.equal(v.branch, '')
    assert.equal(v.headOnOrigin, true)
    assert.equal(v.gitDir, g(wt('d-two'), 'rev-parse', '--absolute-git-dir'))
  })

  it('finds HEAD on the head of a pull request that no branch has', async () => {
    const v = await readGitView(nodeGitRunner, wt('d-pr'))
    assert.ok(!('error' in v))
    assert.equal(v.headOnOrigin, true)
  })

  it('does not find a commit only this checkout has', async () => {
    const v = await readGitView(nodeGitRunner, wt('d-local'))
    assert.ok(!('error' in v))
    assert.equal(v.headOnOrigin, false)
  })

  it('counts only a branch or a pull request head, and the whole answer must read well', async () => {
    const tip = commits.local
    assert.equal(await headOnOrigin(nodeGitRunner, async () => `${tip}\trefs/tags/only\n`, wt('d-local'), tip), null)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => `${tip}\n`, wt('d-local'), tip), null)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => `${tip}\trefs/tags/only\n${commits.two}\trefs/heads/main\n`, wt('d-local'), tip), false)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => `${tip}\trefs/pull/9/head\n`, wt('d-local'), tip), true)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => `${tip}\trefs/pull/x/head\n`, wt('d-local'), tip), null)
  })

  it('cannot tell when origin cannot be asked, or gives no refs or a garbled answer', async () => {
    const tip = commits.two
    assert.equal(await headOnOrigin(nodeGitRunner, async () => null, wt('d-two'), tip), null)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => '', wt('d-two'), tip), null)
    assert.equal(await headOnOrigin(nodeGitRunner, async () => 'not a sha\trefs/heads/x\n', wt('d-two'), tip), null)
  })

  it('does not take a commit that is unknown here for one that leads to HEAD', async () => {
    const unknown = `${'1'.repeat(40)}\trefs/heads/elsewhere\n`
    assert.equal(await headOnOrigin(nodeGitRunner, async () => unknown, wt('d-local'), commits.local), false)
  })

  it('lists the untracked files and the time it last changed, and judges whether they move safely', async () => {
    fs.mkdirSync(path.join(wt('d-two'), 'out'))
    fs.writeFileSync(path.join(wt('d-two'), 'out', 'r.json'), '{}')
    fs.writeFileSync(path.join(wt('d-two'), 'notes.md'), 'n')
    const v = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in v))
    assert.deepEqual([...(v.untrackedEntries ?? [])].sort(), ['notes.md', 'out/'])
    assert.equal(v.moveProblem, null)
    assert.ok(typeof v.lastChangeMs === 'number' && Math.abs(v.lastChangeMs - Date.now()) < 60_000)
    fs.symlinkSync('/etc/hostname', path.join(wt('d-two'), 'out', 'link'))
    const w = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in w))
    assert.match(w.moveProblem ?? '', /symbolic link/)
  })

  it('has no marker until it is recorded, and a worktree made in its place later has none', async () => {
    const before = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in before))
    assert.equal(before.marker, null)
    const id = ensureMarker(before.gitDir!)
    assert.equal(ensureMarker(before.gitDir!), id, 'recording again keeps the id')
    const after = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in after))
    assert.equal(after.marker, id)
    // removed, then made again at the same place: git may reuse the folder name, never the file in it
    g(main, 'worktree', 'remove', '--force', wt('d-two'))
    g(main, 'worktree', 'add', '--detach', wt('d-two'), commits.two)
    const again = await readGitView(nodeGitRunner, wt('d-two'))
    assert.ok(!('error' in again))
    assert.equal(again.gitDir, before.gitDir, 'the same git folder name')
    assert.equal(again.marker, null)
  })

  it('tells work left in the reflog of a detached HEAD from a clean one', async () => {
    assert.equal(await unpreservedWork(nodeGitRunner, wt('d-pr'), tipOf('d-pr')), false)
    fs.writeFileSync(path.join(wt('d-pr'), 'trial.txt'), 't\n')
    g(wt('d-pr'), 'add', 'trial.txt')
    g(wt('d-pr'), 'commit', '-m', 'a trial fix')
    assert.equal(await unpreservedWork(nodeGitRunner, wt('d-pr'), tipOf('d-pr')), false, 'HEAD reaches it')
    g(wt('d-pr'), 'checkout', '-q', '--detach', commits.pr)
    const trial = g(wt('d-pr'), 'rev-parse', 'HEAD@{1}')
    assert.equal(await unpreservedWork(nodeGitRunner, wt('d-pr'), tipOf('d-pr')), true, 'only the reflog reaches it now')
    // a ref of this worktree alone goes with it: it keeps nothing
    g(wt('d-pr'), 'update-ref', 'refs/worktree/trial', trial)
    assert.equal(await unpreservedWork(nodeGitRunner, wt('d-pr'), tipOf('d-pr')), true, 'a private ref does not count')
    g(main, 'branch', 'keep-trial', trial)
    assert.equal(await unpreservedWork(nodeGitRunner, wt('d-pr'), tipOf('d-pr')), false, 'a branch does')
    g(main, 'branch', '-D', 'keep-trial')
    g(wt('d-pr'), 'update-ref', '-d', 'refs/worktree/trial')
    const v = await readGitView(nodeGitRunner, wt('d-pr'))
    assert.ok(!('error' in v))
    assert.equal(v.unpreservedWork, true)
  })

  it('finds a commit that only a private ref of the worktree holds, though HEAD never had it', async () => {
    // a fresh worktree: nothing in its reflog is unkept, so each answer below comes from the private refs alone
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
    const tree = g(fresh, 'rev-parse', 'HEAD^{tree}')
    for (const ns of ['refs/worktree/made', 'refs/rewritten/made', 'refs/bisect/made']) {
      const made = g(fresh, 'commit-tree', tree, '-p', tip, '-m', `never checked out ${ns}`)
      g(fresh, 'update-ref', ns, made)
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true, ns)
      g(fresh, 'update-ref', '-d', ns)
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false, `${ns} deleted`)
    }
  })

  it('finds a commit that only the reflog of a private ref still holds', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const tree = g(fresh, 'rev-parse', 'HEAD^{tree}')
    const made = g(fresh, 'commit-tree', tree, '-p', tip, '-m', 'only in a private reflog')
    g(fresh, 'update-ref', '--create-reflog', 'refs/worktree/saved', made)
    g(fresh, 'update-ref', 'refs/worktree/saved', tip)
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    g(fresh, 'update-ref', '-d', 'refs/worktree/saved')
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
  })

  it('finds a commit that is only the old value of a private ref\'s first reflog entry', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const tree = g(fresh, 'rev-parse', 'HEAD^{tree}')
    const made = g(fresh, 'commit-tree', tree, '-p', tip, '-m', 'old value only')
    // the ref is made without a log, then logging starts when it moves back: the log's one entry has the commit as its old value
    execFileSync('git', ['-c', 'core.logAllRefUpdates=false', ...ID, 'update-ref', 'refs/worktree/late', made], { cwd: fresh })
    g(fresh, 'update-ref', '--create-reflog', 'refs/worktree/late', tip)
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    g(fresh, 'update-ref', '-d', 'refs/worktree/late')
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
  })

  it('finds a commit that is only the old value of the oldest entry of the HEAD reflog', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const gitDir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const file = path.join(gitDir, 'logs', 'HEAD')
    const original = fs.readFileSync(file, 'utf8')
    const made = g(fresh, 'commit-tree', g(fresh, 'rev-parse', 'HEAD^{tree}'), '-p', tip, '-m', 'old value of HEAD log')
    fs.writeFileSync(file, `${made} ${tip} t <t@example.invalid> 1 +0000\tcheckout: moving\n${original}`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      fs.writeFileSync(file, original)
    }
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
  })

  it('falls back to the configuration for a git that echoes the option, and refuses any other failure', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const asking = (answer: { code: number; stdout: string }): typeof nodeGitRunner => async (cwd, args, opts) =>
      args[0] === 'rev-parse' && args[1] === '--show-ref-format' ? { ...answer, stderr: '' } : nodeGitRunner(cwd, args, opts)
    assert.equal(await unpreservedWork(asking({ code: 0, stdout: '--show-ref-format\n' }), fresh, tip), false, 'an old git: the files backend, as the configuration says')
    assert.equal(await unpreservedWork(asking({ code: 0, stdout: 'reftable\n' }), fresh, tip), null)
    assert.equal(await unpreservedWork(asking({ code: 128, stdout: '' }), fresh, tip), null, 'a failed question is no answer')
    assert.equal(await unpreservedWork(asking({ code: 0, stdout: 'files\n' }), fresh, tip), false)
  })

  it('counts a private ref to a blob as work nothing else keeps', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: fresh, input: 'only here\n', encoding: 'utf8' }).trim()
    g(fresh, 'update-ref', 'refs/worktree/blob', blob)
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    g(fresh, 'update-ref', '-d', 'refs/worktree/blob')
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
  })

  it('counts a blob that only a private reflog still names', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: fresh, input: 'only in a log\n', encoding: 'utf8' }).trim()
    g(fresh, 'update-ref', '--create-reflog', 'refs/worktree/saved', blob)
    g(fresh, 'update-ref', 'refs/worktree/saved', tip)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      g(fresh, 'update-ref', '-d', 'refs/worktree/saved')
    }
  })

  it('counts a commit that only a pseudoref of the worktree names, ORIG_HEAD for one', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const made = g(fresh, 'commit-tree', g(fresh, 'rev-parse', 'HEAD^{tree}'), '-p', tip, '-m', 'only in ORIG_HEAD')
    const file = path.join(g(fresh, 'rev-parse', '--absolute-git-dir'), 'ORIG_HEAD')
    fs.writeFileSync(file, `${made}\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
      fs.writeFileSync(file, 'not a hash\n')
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), null, 'a pseudoref that cannot be read is no answer')
    } finally {
      fs.rmSync(file)
    }
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
  })

  it('counts the stash a merge --autostash left in MERGE_AUTOSTASH, and a commit only FETCH_HEAD names', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const made = g(fresh, 'commit-tree', g(fresh, 'rev-parse', 'HEAD^{tree}'), '-p', tip, '-m', 'autostash')
    const dir = g(fresh, 'rev-parse', '--absolute-git-dir')
    fs.writeFileSync(path.join(dir, 'MERGE_AUTOSTASH'), `${made}\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      fs.rmSync(path.join(dir, 'MERGE_AUTOSTASH'))
    }
    // FETCH_HEAD: a commit only it names is unkept (the remote may be gone)
    fs.writeFileSync(path.join(dir, 'FETCH_HEAD'), `${made}\t\tbranch 'x' of /gone\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      fs.rmSync(path.join(dir, 'FETCH_HEAD'))
    }
  })

  it('does not count an annotated tag in FETCH_HEAD whose commit a branch keeps', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const dir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const tagObject = execFileSync('git', [...ID, 'tag', '-a', '-m', 'v', 'fetched-tag-1', commits.two], { cwd: fresh, stdio: 'pipe' }) && g(fresh, 'rev-parse', 'refs/tags/fetched-tag-1')
    g(fresh, 'tag', '-d', 'fetched-tag-1')
    fs.writeFileSync(path.join(dir, 'FETCH_HEAD'), `${tagObject}\tnot-for-merge\ttag 'fetched-tag-1' of /gone\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false)
    } finally {
      fs.rmSync(path.join(dir, 'FETCH_HEAD'))
    }
  })

  it('keeps an annotated tag that a pseudoref other than FETCH_HEAD names, and counts one that only FETCH_HEAD names through its commit only', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const dir = g(fresh, 'rev-parse', '--absolute-git-dir')
    execFileSync('git', [...ID, 'tag', '-a', '-m', 'v', 'pseudo-tag-1', commits.two], { cwd: fresh, stdio: 'pipe' })
    const tagObject = g(fresh, 'rev-parse', 'refs/tags/pseudo-tag-1')
    g(fresh, 'tag', '-d', 'pseudo-tag-1')
    // a tag object only ORIG_HEAD holds is lost with the worktree
    fs.writeFileSync(path.join(dir, 'ORIG_HEAD'), `${tagObject}\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      fs.rmSync(path.join(dir, 'ORIG_HEAD'))
    }
    // a tag of a commit that only the fetch names is unkept too
    const lone = g(fresh, 'commit-tree', g(fresh, 'rev-parse', 'HEAD^{tree}'), '-p', tip, '-m', 'only fetched')
    execFileSync('git', [...ID, 'tag', '-a', '-m', 'v', 'pseudo-tag-2', lone], { cwd: fresh, stdio: 'pipe' })
    const loneTag = g(fresh, 'rev-parse', 'refs/tags/pseudo-tag-2')
    g(fresh, 'tag', '-d', 'pseudo-tag-2')
    fs.writeFileSync(path.join(dir, 'FETCH_HEAD'), `${loneTag}\tnot-for-merge\ttag 'pseudo-tag-2' of /gone\n`)
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    } finally {
      fs.rmSync(path.join(dir, 'FETCH_HEAD'))
    }
  })

  it('cannot tell when the existence check of a private object fails for another reason than a missing object', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: fresh, input: 'a blob\n', encoding: 'utf8' }).trim()
    g(fresh, 'update-ref', '--create-reflog', 'refs/worktree/flaky', blob)
    g(fresh, 'update-ref', 'refs/worktree/flaky', tip)
    const flaky: typeof nodeGitRunner = async (cwd, args, options) => (args[0] === 'cat-file' && args[1] === '-e' ? { code: 128, stdout: '', stderr: 'timed out' } : nodeGitRunner(cwd, args, options))
    try {
      assert.equal(await unpreservedWork(flaky, fresh, tip), null)
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true, 'with a working check the blob is found')
    } finally {
      g(fresh, 'update-ref', '-d', 'refs/worktree/flaky')
    }
  })

  it('reads no marker from a link', async () => {
    if (process.platform === 'win32') return
    const fresh = wt('d-fresh')
    const gitDir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const real = path.join(gitDir, 'elsewhere')
    fs.writeFileSync(real, `${'b'.repeat(32)}\n`)
    fs.symlinkSync(real, path.join(gitDir, MARKER_FILE))
    try {
      const v = await readGitView(nodeGitRunner, fresh)
      assert.ok(!('error' in v))
      assert.equal(v.marker, null)
    } finally {
      fs.rmSync(path.join(gitDir, MARKER_FILE))
      fs.rmSync(real)
    }
  })

  it('reads no marker from a pipe', async () => {
    if (process.platform === 'win32') return
    const fresh = wt('d-fresh')
    const gitDir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const file = path.join(gitDir, MARKER_FILE)
    execFileSync('mkfifo', [file])
    try {
      const v = await readGitView(nodeGitRunner, fresh)
      assert.ok(!('error' in v))
      assert.equal(v.marker, null)
    } finally {
      fs.rmSync(file)
    }
  })

  it('does not wait for a reflog that is a pipe with no writer', async function () {
    if (process.platform === 'win32') return
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const gitDir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const file = path.join(gitDir, 'logs', 'HEAD')
    const original = fs.readFileSync(file, 'utf8')
    fs.rmSync(file)
    execFileSync('mkfifo', [file])
    try {
      assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), null)
    } finally {
      fs.rmSync(file)
      fs.writeFileSync(file, original)
    }
  })

  it('asks git for the ref format, not a configuration file: a worktree\'s own setting cannot make a reftable repository look like files', async () => {
    const repo = path.join(root, 'reftable2')
    try {
      execFileSync('git', ['init', '-q', '--ref-format=reftable', repo], { stdio: 'pipe' })
    } catch (err: any) {
      if (!/unknown option.*ref-format|unknown ref storage|invalid.*ref.format|unsupported.*ref.format/i.test(String(err?.stderr))) throw err
      return
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
    g(repo, 'add', '.')
    g(repo, 'commit', '-m', 'a')
    g(repo, 'config', 'extensions.worktreeConfig', 'true')
    g(repo, 'config', '--worktree', 'extensions.refStorage', 'files')
    assert.equal(await unpreservedWork(nodeGitRunner, repo, g(repo, 'rev-parse', 'HEAD')), null)
  })

  it('does not trim the end of a ref name that ends in a space character', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    const name = 'refs/worktree/late\u00a0'
    const made = g(fresh, 'commit-tree', g(fresh, 'rev-parse', 'HEAD^{tree}'), '-p', tip, '-m', 'nbsp')
    try {
      execFileSync('git', ['-c', 'core.logAllRefUpdates=false', ...ID, 'update-ref', name, made], { cwd: fresh, stdio: 'pipe' })
    } catch (err: any) {
      // only a git that refuses the name skips this; any other failure is a failure
      if (!/not a valid ref name|invalid ref name/i.test(String(err?.stderr))) throw err
      return
    }
    g(fresh, 'update-ref', '--create-reflog', name, tip)
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), true)
    g(fresh, 'update-ref', '-d', name)
  })

  it('cannot tell for a reflog too large to read, and does not throw on one with many entries', async () => {
    const fresh = wt('d-fresh')
    const tip = tipOf('d-fresh')
    g(fresh, 'update-ref', '--create-reflog', 'refs/worktree/big', tip)
    const gitDir = g(fresh, 'rev-parse', '--absolute-git-dir')
    const file = path.join(gitDir, 'logs', 'refs', 'worktree', 'big')
    const line = (a: string, b: string): string => `${a} ${b} t <t@example.invalid> 1 +0000\tupdate\n`
    fs.writeFileSync(file, Array.from({ length: 100_000 }, (_, i) => (i % 2 ? line(tip, commits.two) : line(commits.two, tip))).join(''))
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), null, 'too large')
    fs.writeFileSync(file, Array.from({ length: 3_000 }, (_, i) => (i % 2 ? line(tip, commits.two) : line(commits.two, tip))).join(''))
    assert.equal(await unpreservedWork(nodeGitRunner, fresh, tip), false, 'many entries')
    g(fresh, 'update-ref', '-d', 'refs/worktree/big')
  })

  it('cannot tell in a repository that does not keep its refs in files', async () => {
    const repo = path.join(root, 'reftable')
    try {
      execFileSync('git', ['init', '-q', '--ref-format=reftable', repo], { stdio: 'pipe' })
    } catch (err: any) {
      // only a git that does not know reftable skips this; any other failure is a failure
      if (!/unknown option.*ref-format|unknown ref storage|invalid.*ref.format|unsupported.*ref.format/i.test(String(err?.stderr))) throw err
      return
    }
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
    g(repo, 'add', '.')
    g(repo, 'commit', '-m', 'a')
    assert.equal(await unpreservedWork(nodeGitRunner, repo, g(repo, 'rev-parse', 'HEAD')), null)
  })

  it('does not list an empty folder left where an ignored file was', async () => {
    fs.appendFileSync(path.join(main, '.git', 'info', 'exclude'), '*.log\n')
    fs.mkdirSync(path.join(wt('d-local'), 'logs'))
    fs.writeFileSync(path.join(wt('d-local'), 'logs', 'debug.log'), 'l')
    const before = await readGitView(nodeGitRunner, wt('d-local'))
    assert.ok(!('error' in before))
    assert.ok(before.ignoredEntries.includes('logs/debug.log'))
    fs.rmSync(path.join(wt('d-local'), 'logs', 'debug.log'))
    const after = await readGitView(nodeGitRunner, wt('d-local'))
    assert.ok(!('error' in after))
    assert.deepEqual(after.untrackedEntries, [])
  })

  it('reads none of this for a worktree with a branch', async () => {
    const v = await readGitView(nodeGitRunner, wt('branchy'))
    assert.ok(!('error' in v))
    assert.equal(v.headOnOrigin, undefined)
    assert.equal(v.untrackedEntries, undefined)
  })
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { collectGitFact, nodeGitRunner, parseRemoteUrl, parseStatusV2, type GitRunner } from './driver-git'

const OID = 'a'.repeat(40)
const header = (...extra: string[]): string => [`# branch.oid ${OID}`, '# branch.head fix-x', ...extra].join('\n')
const CHANGED = `1 .M N... 100644 100644 100644 ${OID} ${OID} src/a.ts`
const RENAMED = `2 R. N... 100644 100644 100644 ${OID} ${OID} R100 new.ts\told.ts`
const UNMERGED = `u UU N... 100644 100644 100644 100644 ${OID} ${OID} ${OID} c.ts`

describe('parseStatusV2', () => {
  const cases: Array<[string, string, Partial<ReturnType<typeof parseStatusV2>>]> = [
    ['clean, no upstream', header(), { branch: 'fix-x', detached: false, upstream: null, ahead: null, behind: null, dirty: 0, untracked: 0 }],
    ['ahead and behind', header('# branch.upstream origin/fix-x', '# branch.ab +2 -3'), { upstream: 'origin/fix-x', ahead: 2, behind: 3 }],
    ['an upstream that is gone', header('# branch.upstream origin/fix-x'), { upstream: 'origin/fix-x', ahead: null, behind: null }],
    ['dirty', header(CHANGED), { dirty: 1, untracked: 0 }],
    ['renamed and unmerged', header(RENAMED, UNMERGED), { dirty: 2 }],
    ['untracked and ignored', header('? new file.txt', '! dist/'), { dirty: 0, untracked: 1 }],
    ['detached', `# branch.oid ${OID}\n# branch.head (detached)\n`, { branch: '', detached: true }],
    ['initial', '# branch.oid (initial)\n# branch.head main\n? a\n', { branch: 'main', detached: false, untracked: 1 }],
    ['CRLF line ends', header('# branch.upstream origin/fix-x', '# branch.ab +0 -0').replace(/\n/g, '\r\n'), { branch: 'fix-x', upstream: 'origin/fix-x', ahead: 0 }]
  ]
  for (const [name, text, want] of cases) {
    it(name, () => {
      const got = parseStatusV2(text)
      assert.deepEqual({ ...got, ...want }, got)
    })
  }
})

describe('parseRemoteUrl', () => {
  const cases: Array<[string, { host: string; repo: string } | null]> = [
    ['https://GitHub.com/owner/repo.git', { host: 'github.com', repo: 'owner/repo' }],
    ['https://forge.example:8443/owner/repo/', { host: 'forge.example', repo: 'owner/repo' }],
    ['git@forge.example:owner/repo.git', { host: 'forge.example', repo: 'owner/repo' }],
    ['forge.example:/owner/repo', { host: 'forge.example', repo: 'owner/repo' }],
    ['ssh://git@Forge.Example:2222/owner/repo.git', { host: 'forge.example', repo: 'owner/repo' }],
    ['git://forge.example/owner/repo.git', { host: 'forge.example', repo: 'owner/repo' }],
    ['https://forge.example/group/sub/repo.git', { host: 'forge.example', repo: 'group/sub/repo' }],
    ['/work/repo.git', null],
    ['../repo', null],
    ['C:\\work\\repo', null],
    ['C:/work/repo', null],
    ['file:///work/repo', null],
    ['https://forge.example/', null],
    ['https://forge.example/only', null],
    ['', null]
  ]
  for (const [url, want] of cases) it(url || '(empty)', () => assert.deepEqual(parseRemoteUrl(url), want))

  it('never returns credentials', () => {
    const got = parseRemoteUrl('https://user:MARKERSECRET@forge.example/owner/repo.git')
    assert.deepEqual(got, { host: 'forge.example', repo: 'owner/repo' })
    assert.ok(!JSON.stringify(got).includes('MARKERSECRET'))
  })
})

const hasGit = spawnSync('git', ['--version']).status === 0
const tmpDirs: string[] = []

/** A repository with one commit on `main` and a branch `fix-x` one commit ahead of it. */
function makeRepo(): { dir: string; git: (...args: string[]) => string; commit: (file: string) => void } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'driver-git-')))
  tmpDirs.push(root)
  const dir = path.join(root, 'repo')
  fs.mkdirSync(dir)
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (file: string): void => {
    fs.writeFileSync(path.join(dir, file), file)
    git('add', '--', file)
    git('commit', '-q', '-m', `add ${file}`)
  }
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('config', 'user.name', 'example')
  git('config', 'user.email', 'example@example.com')
  git('config', 'commit.gpgsign', 'false')
  commit('a.txt')
  git('checkout', '-q', '-b', 'fix-x')
  commit('b.txt')
  return { dir, git, commit }
}

describe('collectGitFact on a real repository', { skip: hasGit ? false : 'git is not installed' }, () => {
  after(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('reads a clean branch ahead of its base', async () => {
    const { dir, git } = makeRepo()
    git('remote', 'add', 'origin', 'https://user:MARKERSECRET@forge.example/owner/repo.git')
    const got = await collectGitFact(nodeGitRunner, dir, 'main')
    assert.ok(got)
    assert.deepEqual(got.fact, {
      tip: git('rev-parse', 'HEAD'),
      branch: 'fix-x',
      dirty: 0,
      untracked: 0,
      upstream: null,
      ahead: null,
      base: 'main',
      aheadOfBase: 1,
      mergedIntoBase: false,
      mainCheckout: true,
      remoteRepo: 'owner/repo',
      remoteHost: 'forge.example',
      lastCommitAt: Number(git('log', '-1', '--format=%ct')) * 1000
    })
    assert.equal(got.mergeBase, git('rev-parse', 'main'))
  })

  it('counts dirty and untracked files, and leaves the index alone', async () => {
    const { dir } = makeRepo()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed')
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new')
    const index = path.join(dir, '.git', 'index')
    const before = fs.readFileSync(index)
    const got = await collectGitFact(nodeGitRunner, dir, 'main')
    assert.equal(got?.fact.dirty, 1)
    assert.equal(got?.fact.untracked, 1)
    assert.deepEqual(fs.readFileSync(index), before)
  })

  it('sees a merged branch', async () => {
    const { dir, git } = makeRepo()
    git('branch', '-f', 'main', 'fix-x')
    const got = await collectGitFact(nodeGitRunner, dir, 'main')
    assert.equal(got?.fact.mergedIntoBase, true)
    assert.equal(got?.fact.aheadOfBase, 0)
  })

  it('reads a detached HEAD with an empty branch', async () => {
    const { dir, git } = makeRepo()
    git('checkout', '-q', '--detach')
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'main'))?.fact.branch, '')
  })

  it('tells a linked worktree from the main checkout', async () => {
    const { dir, git } = makeRepo()
    const linked = path.join(path.dirname(dir), 'linked')
    git('worktree', 'add', '-q', linked, '-b', 'other')
    assert.equal((await collectGitFact(nodeGitRunner, linked, 'main'))?.fact.mainCheckout, false)
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'main'))?.fact.mainCheckout, true)
  })

  it('prefers the remote branch, then the remote default, then main, and has no base without one', async () => {
    const { dir, git } = makeRepo()
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.base, null)
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.aheadOfBase, null)
    git('update-ref', 'refs/remotes/origin/main', 'fix-x')
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'main'))?.fact.aheadOfBase, 0, 'origin/main, not the local main')
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'no-such'))?.fact.base, 'main')
    git('update-ref', 'refs/remotes/origin/develop', 'main')
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop')
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.base, 'develop')
  })

  it('is null for a missing folder, a plain folder, a folder inside a repository and a repository with no commit', async () => {
    const { dir } = makeRepo()
    const root = path.dirname(dir)
    fs.mkdirSync(path.join(dir, 'sub'))
    const empty = path.join(root, 'empty')
    execFileSync('git', ['init', '-q', empty])
    for (const p of [path.join(root, 'gone'), root, path.join(dir, 'sub'), empty]) assert.equal(await collectGitFact(nodeGitRunner, p, 'main'), null, p)
  })

  it('is null when a required read fails, and unknown when only the base comparison does', async () => {
    const { dir } = makeRepo()
    const failing = (word: string): GitRunner => (cwd, args, opts) =>
      args.includes(word) ? Promise.resolve({ code: null, stdout: '', stderr: 'timed out' }) : nodeGitRunner(cwd, args, opts)
    for (const word of ['status', 'log', 'config', 'show-ref']) assert.equal(await collectGitFact(failing(word), dir, 'main'), null, word)
    assert.equal((await collectGitFact(failing('--is-ancestor'), dir, 'main'))?.fact.mergedIntoBase, null)
    assert.equal((await collectGitFact(failing('rev-list'), dir, 'main'))?.fact.aheadOfBase, null)
  })

  it('ignores an inherited GIT_DIR', async () => {
    const { dir } = makeRepo()
    const saved = process.env.GIT_DIR
    process.env.GIT_DIR = path.join(dir, 'nowhere')
    try {
      assert.ok(await collectGitFact(nodeGitRunner, dir, 'main'))
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved
    }
  })
})

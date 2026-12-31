import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { ReleaseError, release, repositoryOf, type ReleaseIo, type RunResult } from './release.ts'
import { VERSION_FILES } from './version-bump.ts'

const raw = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
const sh = (cwd: string, ...args: string[]): string => raw(cwd, ...args).trim()

interface Sim {
  dir: string
  bare: string
  root: string
  said: string[]
  asked: string[]
  gh: string[][]
  answer: boolean
  /** Failures to inject: `checks` (a failed check), `merge` (a refused merge), `nocheckyet` (n times "no checks reported"). */
  fail: { checks?: boolean; merge?: boolean; mergeLost?: boolean; mergeLostAndUnreadable?: boolean; mergeLostClosed?: boolean; badJson?: boolean; tagAnswerLost?: boolean; mergeOther?: boolean; onChecks?: () => void; createFails?: boolean; nocheckyet?: number; onAsk?: () => void }
  lostMerge?: boolean
  checksBeforeAsk?: number
  git: string[][]
  fetchUrls: string[]
  pushUrls: string[]
  prs: { number: number; branch: string; state: string; merge?: string; fork?: boolean }[]
  io: ReleaseIo
}

function sim(): Sim {
  const dir = mkdtempSync(join(tmpdir(), 'release-'))
  const bare = join(dir, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
  const root = join(dir, 'root')
  execFileSync('git', ['clone', '-q', bare, root], { stdio: 'ignore' })
  sh(root, 'checkout', '-q', '-b', 'main')
  // origin is a GitHub address as far as the release can tell; git reaches the local bare repository through it.
  sh(root, 'remote', 'set-url', 'origin', 'https://github.com/owner/name.git')
  sh(root, 'config', `url.${bare}.insteadOf`, 'https://github.com/owner/name.git')
  for (const path of VERSION_FILES) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `{\n  "name": "x",\n  "version": "0.1.7"\n}\n`)
  }
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'base')
  sh(root, 'push', '-q', 'origin', 'main')
  sh(root, 'tag', '-a', 'v0.1.7', '-m', 'Release v0.1.7')
  sh(root, 'push', '-q', 'origin', 'refs/tags/v0.1.7')

  const prs: { number: number; branch: string; state: string; merge?: string; fork?: boolean }[] = []
  const s: Sim = { dir, bare, root, said: [], asked: [], gh: [], answer: true, fail: {}, prs, git: [], fetchUrls: ['https://github.com/owner/name.git'], pushUrls: ['https://github.com/owner/name.git'], io: null as unknown as ReleaseIo }
  const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
  const gh = (args: readonly string[]): RunResult => {
    s.gh.push([...args])
    const [a, b] = args
    const flag = (name: string) => args[args.indexOf(name) + 1]
    if (a === 'pr' && b === 'list') {
      if (s.fail.badJson) return ok('nope')
      const open = prs.filter((p) => p.branch === flag('--head') && p.state === 'OPEN')
      return ok(JSON.stringify(open.map((p) => ({ number: p.number, url: `https://example.test/pull/${p.number}`, headRefOid: p.fork ? 'f'.repeat(40) : sh(bare, 'rev-parse', p.branch), isCrossRepository: p.fork === true, baseRefName: 'main' }))))
    }
    if (a === 'pr' && b === 'create') {
      if (s.fail.createFails) return { code: 1, stdout: '', stderr: 'not logged in' }
      prs.push({ number: prs.length + 1, branch: flag('--head'), state: 'OPEN' })
      return ok('https://example.test/pull/' + prs.length)
    }
    if (a === 'pr' && b === 'checks') {
      s.fail.onChecks?.()
      if (s.fail.nocheckyet) { s.fail.nocheckyet -= 1; return { code: 1, stdout: '', stderr: "no checks reported on the 'x' branch" } }
      return s.fail.checks ? { code: 1, stdout: 'Validate and test plugin\tfail', stderr: '' } : ok('pass')
    }
    if (a === 'pr' && b === 'merge') {
      if (s.fail.merge) return { code: 1, stdout: '', stderr: 'not mergeable: the base branch policy prohibits the merge' }
      const pr = prs[Number(args[2]) - 1]
      if (s.fail.mergeLostClosed) { pr.state = 'CLOSED'; return { code: 1, stdout: '', stderr: 'timed out' } }
      assert.equal(flag('--match-head-commit'), sh(bare, 'rev-parse', pr.branch), 'the merge names the head it was shown')
      const helper = join(dir, 'helper')
      if (!existsSync(helper)) execFileSync('git', ['clone', '-q', bare, helper], { stdio: 'ignore' })
      sh(helper, 'fetch', '-q', 'origin')
      sh(helper, 'checkout', '-q', '-B', 'main', 'origin/main')
      sh(helper, 'merge', '-q', '--no-ff', '-m', `Merge pull request #${pr.number}`, `origin/${pr.branch}`)
      sh(helper, 'push', '-q', 'origin', 'main')
      pr.state = 'MERGED'
      pr.merge = sh(helper, 'rev-parse', 'HEAD')
      if (s.fail.mergeLostAndUnreadable) { s.lostMerge = true; return { code: 1, stdout: '', stderr: 'timed out' } }
      return s.fail.mergeLost ? { code: 1, stdout: '', stderr: 'timed out' } : ok()
    }
    if (a === 'pr' && b === 'view') {
      const pr = prs[Number(args[2]) - 1]
      if (s.lostMerge && args.includes('state') && !args.includes('state,baseRefName,headRefOid') && s.fail.mergeLostAndUnreadable) return { code: 1, stdout: '', stderr: 'network' }
      return ok(JSON.stringify({ state: pr.state, baseRefName: 'main', headRefOid: sh(bare, 'rev-parse', pr.branch), mergeCommit: pr.merge ? { oid: s.fail.mergeOther ? sh(bare, 'rev-parse', `${pr.merge}^1`) : pr.merge } : null }))
    }
    return { code: 1, stdout: '', stderr: `unexpected gh ${args.join(' ')}` }
  }
  s.io = {
    run: (command, args, cwd) => {
      if (command === 'gh') return gh(args)
      s.git.push([...args])
      // What git would print for the rewritten addresses: the fixture reaches its bare repository through insteadOf.
      if (args[0] === 'remote' && args[1] === 'get-url') return ok((args.includes('--push') ? s.pushUrls : s.fetchUrls).join('\n'))
      try {
        const out = raw(cwd, ...args)
        if (s.fail.tagAnswerLost && args[0] === 'push' && args.some((a) => a.startsWith('refs/tags/'))) return { code: 1, stdout: '', stderr: 'connection reset' }
        return ok(out)
      } catch (error) {
        const e = error as { status: number; stderr?: Buffer | string }
        return { code: e.status ?? 1, stdout: '', stderr: String(e.stderr ?? '') }
      }
    },
    ask: async (question) => { s.asked.push(question); s.checksBeforeAsk = s.gh.filter((a) => a[1] === 'checks').length; s.fail.onAsk?.(); return s.answer },
    say: (line) => { s.said.push(line) },
    sleep: async () => {},
    tempPath: () => mkdtempSync(join(dir, 'work-'))
  }
  return s
}

const versionsAt = (repo: string, ref: string): string[] => VERSION_FILES.map((path) => JSON.parse(sh(repo, 'show', `${ref}:${path}`)).version)
const done = (s: Sim) => rmSync(s.dir, { recursive: true, force: true })

describe('make release (src/release.ts)', () => {
  it('bumps all four manifests in a pull request, and after a yes merges it and tags the merge commit', async () => {
    const s = sim()
    try {
      const result = await release(s.io, s.root)
      assert.deepEqual(result, { version: '0.2.0', pr: 1, merged: true, tagged: true })
      assert.deepEqual(versionsAt(s.bare, 'main'), ['0.2.0', '0.2.0', '0.2.0', '0.2.0'])
      assert.equal(sh(s.bare, 'cat-file', '-t', 'v0.2.0'), 'tag')
      assert.equal(sh(s.bare, 'rev-list', '-n1', 'v0.2.0'), sh(s.bare, 'rev-parse', 'main'))
      assert.equal(sh(s.bare, 'branch', '--list', 'release/v0.2.0'), '', 'the release branch is gone from origin')
      assert.equal(s.asked.length, 1)
      assert.equal(sh(s.root, 'worktree', 'list').split('\n').length, 1, 'the work copy is removed')
      assert.equal(sh(s.root, 'status', '--porcelain'), '', "the owner's checkout is untouched")
    } finally { done(s) }
  })
  it('asks only after the check passed (the check call comes first), and merges nothing on a no (a non-terminal answers no)', async () => {
    const s = sim()
    try {
      s.answer = false
      const result = await release(s.io, s.root)
      assert.deepEqual(result, { version: '0.2.0', pr: 1, merged: false, tagged: false })
      assert.ok((s.checksBeforeAsk ?? 0) >= 1, 'a check call came before the question')
      assert.ok(!s.gh.some((a) => a[1] === 'merge'))
      assert.deepEqual(versionsAt(s.bare, 'main'), ['0.1.7', '0.1.7', '0.1.7', '0.1.7'])
      assert.equal(sh(s.bare, 'tag', '-l', 'v0.2.*'), '')
      assert.equal(sh(s.bare, 'branch', '--list', 'release/v0.2.0').trim(), 'release/v0.2.0', 'the pull request stays open')
    } finally { done(s) }
  })
  it('finishes the open pull request when run again, and opens no second one', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      s.answer = true
      const again = await release(s.io, s.root)
      assert.deepEqual(again, { version: '0.2.0', pr: 1, merged: true, tagged: true })
      assert.equal(s.gh.filter((a) => a[1] === 'create').length, 1)
      assert.equal(sh(s.bare, 'rev-list', '-n1', 'v0.2.0'), sh(s.bare, 'rev-parse', 'main'))
    } finally { done(s) }
  })
  it('waits out "no checks reported" and stops on a failed check, without asking or merging', async () => {
    const s = sim()
    try {
      s.fail.nocheckyet = 3
      assert.equal((await release(s.io, s.root)).merged, true)
    } finally { done(s) }
    const f = sim()
    try {
      f.fail.checks = true
      await assert.rejects(release(f.io, f.root), (e) => e instanceof ReleaseError && /did not pass/.test(e.message))
      assert.equal(f.asked.length, 0)
      assert.ok(!f.gh.some((a) => a[1] === 'merge'))
      assert.equal(sh(f.root, 'worktree', 'list').split('\n').length, 1)
    } finally { done(f) }
  })
  it('makes no tag when the merge is refused', async () => {
    const s = sim()
    try {
      s.fail.merge = true
      await assert.rejects(release(s.io, s.root), /not mergeable/)
      assert.equal(sh(s.bare, 'tag', '-l', 'v0.2.*'), '')
    } finally { done(s) }
  })
  it('refuses, before opening anything, when the tag of the next version is on origin already', async () => {
    const s = sim()
    try {
      sh(s.root, 'tag', '-a', 'v0.2.0', '-m', 'x')
      sh(s.root, 'push', '-q', 'origin', 'refs/tags/v0.2.0')
      await assert.rejects(release(s.io, s.root), /v0\.2\.0 exists already/)
      assert.equal(s.gh.length, 0)
      assert.equal(sh(s.bare, 'branch', '--list', 'release/*'), '')
    } finally { done(s) }
  })
  it('ignores a pull request from a fork with the same branch name, opens its own and merges only that', async () => {
    const s = sim()
    try {
      s.prs.push({ number: 1, branch: 'release/v0.2.0', state: 'OPEN', fork: true })
      const result = await release(s.io, s.root)
      assert.equal(result.pr, 2)
      assert.ok(s.gh.some((a) => a[1] === 'create'))
      assert.deepEqual(s.gh.filter((a) => a[1] === 'merge').map((a) => a[2]), ['2'])
    } finally { done(s) }
  })
  it('names the repository of origin in every gh call, and refuses an origin that is not on github.com', async () => {
    const s = sim()
    try {
      await release(s.io, s.root)
      assert.ok(s.gh.length > 0 && s.gh.every((a) => a.slice(-2).join(' ') === '--repo github.com/owner/name'), JSON.stringify(s.gh.map((a) => a.slice(-2))))
    } finally { done(s) }
    const t = sim()
    try {
      t.fetchUrls = ['https://example.com/owner/name.git']
      await assert.rejects(release(t.io, t.root), /not a github\.com address/)
      assert.equal(t.gh.length, 0)
    } finally { done(t) }
    for (const [url, repo] of [['git@github.com:a/b.git', 'a/b'], ['ssh://git@github.com/a/b', 'a/b'], ['https://user@github.com/a/b.c.git/', 'a/b.c']] as const) assert.equal(repositoryOf(url), repo)
    assert.throws(() => repositoryOf('https://github.com.evil.test/a/b'), /not a github\.com address/)
  })
  it('goes on when a merge lands but its answer is lost, and says so when the state is unknown', async () => {
    const s = sim()
    try {
      s.fail.mergeLost = true
      assert.equal((await release(s.io, s.root)).tagged, true)
    } finally { done(s) }
  })
  it('leaves no local tag behind when the tag push fails, so the next run offers to tag it', async () => {
    const s = sim()
    try {
      writeFileSync(join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/tags/*) echo no tags >&2; exit 1;; esac; done\n', { mode: 0o755 })
      await assert.rejects(release(s.io, s.root), /MERGED/)
      assert.equal(sh(s.root, 'tag', '-l', 'v0.2.0'), '')
      rmSync(join(s.bare, 'hooks', 'pre-receive'))
      s.asked.length = 0
      await release(s.io, s.root)
      assert.match(s.asked[0], /v0\.2\.0 \(the version of main\) has no tag on origin/)
      assert.equal(sh(s.bare, 'cat-file', '-t', 'v0.2.0'), 'tag')
    } finally { done(s) }
  })
  it('refuses a head that is more than the bump, or another version, and merges nothing', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
      sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
      sh(s.root, 'reset', '-q', '--soft', 'HEAD')
      writeFileSync(join(s.root, 'evil.txt'), 'x')
      sh(s.root, 'add', '-A')
      sh(s.root, 'commit', '-q', '--amend', '-m', 'sneak')
      sh(s.root, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/release/v0.2.0')
      sh(s.root, 'switch', '-q', 'main')
      s.answer = true
      await assert.rejects(release(s.io, s.root), /is not the bump: .*evil\.txt/)
      assert.ok(!s.gh.some((a) => a[1] === 'merge'))
      assert.equal(sh(s.bare, 'tag', '-l', 'v0.2.0'), '')
    } finally { done(s) }
  })
  it('refuses a head that is not one commit directly on main (more commits, or a merge), whatever its files', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
      sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
      sh(s.root, 'commit', '-q', '--allow-empty', '-m', 'second commit')
      sh(s.root, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v0.2.0')
      sh(s.root, 'switch', '-q', 'main')
      s.answer = true
      await assert.rejects(release(s.io, s.root), /not one commit directly on a commit of main/)
      assert.ok(!s.gh.some((a) => a[1] === 'merge'))
    } finally { done(s) }
  })
  it('refuses a head that also moves a submodule, whatever diff.ignoreSubmodules says', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      sh(s.root, 'config', 'diff.ignoreSubmodules', 'all')
      sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
      sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
      sh(s.root, 'update-index', '--add', '--cacheinfo', `160000,${sh(s.root, 'rev-parse', 'HEAD')},dep`)
      sh(s.root, 'commit', '-q', '--amend', '-m', 'dependency')
      sh(s.root, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/release/v0.2.0')
      sh(s.root, 'switch', '-q', 'main')
      s.answer = true
      await assert.rejects(release(s.io, s.root), /is not the bump:.*dep/s)
      assert.ok(!s.gh.some((a) => a[1] === 'merge'))
    } finally { done(s) }
  })
  it('refuses a head whose manifests carry another version than the next one', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
      sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
      writeFileSync(join(s.root, VERSION_FILES[0]), '{\n  "name": "x",\n  "version": "9.9.9"\n}\n')
      sh(s.root, 'commit', '-q', '--amend', '-am', 'other version')
      sh(s.root, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/release/v0.2.0')
      sh(s.root, 'switch', '-q', 'main')
      s.answer = true
      await assert.rejects(release(s.io, s.root), /is not the planned bump/)
    } finally { done(s) }
  })
  it('merges nothing when the head changes while the owner is answering', async () => {
    const s = sim()
    try {
      s.fail.onAsk = () => {
        sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
        sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
        sh(s.root, 'commit', '-q', '--allow-empty', '-m', 'late')
        sh(s.root, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v0.2.0')
        sh(s.root, 'switch', '-q', 'main')
      }
      await assert.rejects(release(s.io, s.root), /changed while it was shown/)
      assert.ok(!s.gh.some((a) => a[1] === 'merge'))
    } finally { done(s) }
  })
  it('leaves no local branch behind, so a rerun after a closed pull request is refused with a way out, not a git error', async () => {
    const s = sim()
    try {
      s.answer = false
      await release(s.io, s.root)
      assert.equal(sh(s.root, 'branch', '--list', 'release/*'), '')
      s.prs[0].state = 'CLOSED'
      await assert.rejects(release(s.io, s.root), /origin has release\/v0\.2\.0 but no open pull request.*git push origin --delete release\/v0\.2\.0/)
    } finally { done(s) }
  })
  it('offers to tag the version main carries when its tag was lost, before it releases the next one', async () => {
    const s = sim()
    try {
      await release(s.io, s.root)
      sh(s.root, 'tag', '-d', 'v0.2.0')
      sh(s.root, 'push', '-q', 'origin', ':refs/tags/v0.2.0')
      s.asked.length = 0
      s.answer = true
      const recovered = await release(s.io, s.root)
      assert.deepEqual(recovered, { version: '0.2.0', pr: 0, merged: true, tagged: true })
      assert.match(s.asked[0], /v0\.2\.0 \(the version of main\) has no tag/)
      assert.equal(s.asked.length, 1, 'recovering a tag does not start the next release')
      assert.equal(sh(s.bare, 'cat-file', '-t', 'v0.2.0'), 'tag')
      assert.equal(sh(s.bare, 'tag', '-l', 'v0.3.*'), '')
      assert.match(sh(s.bare, 'log', '-1', '--format=%s', 'v0.2.0'), /Merge pull request/)
      assert.equal((await release(s.io, s.root)).version, '0.3.0')
    } finally { done(s) }
  })
  it('refuses when the tag exists only in the local repository, before opening anything', async () => {
    const s = sim()
    try {
      sh(s.root, 'tag', '-a', 'v0.2.0', '-m', 'x')
      await assert.rejects(release(s.io, s.root), /v0\.2\.0 exists already/)
      assert.equal(s.gh.length, 0)
    } finally { done(s) }
  })
  it('says the pull request is merged, and how to tag by hand, when the tag push fails', async () => {
    const s = sim()
    try {
      writeFileSync(join(s.bare, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/tags/*) echo no tags >&2; exit 1;; esac; done\n', { mode: 0o755 })
      await assert.rejects(release(s.io, s.root), /#1 is MERGED at [0-9a-f]{40}, but the tag is not made.*git tag -a v0\.2\.0/s)
    } finally { done(s) }
  })
  it('says the outcome is unknown, or that the pull request was closed, and tags nothing', async () => {
    const u = sim()
    try {
      u.fail.mergeLostAndUnreadable = true
      await assert.rejects(release(u.io, u.root), /not known whether it was merged/)
      assert.equal(sh(u.bare, 'tag', '-l', 'v0.2.*'), '')
    } finally { done(u) }
    const c = sim()
    try {
      c.fail.mergeLostClosed = true
      await assert.rejects(release(c.io, c.root), /was closed before it could be merged/)
      assert.equal(sh(c.bare, 'tag', '-l', 'v0.2.*'), '')
    } finally { done(c) }
  })
  it('refuses a push address of another repository (a pushurl or a pushInsteadOf), before any push', async () => {
    const s = sim()
    try {
      s.pushUrls = ['https://github.com/someone/else.git']
      await assert.rejects(release(s.io, s.root), /pushes origin to another repository/)
      assert.equal(s.gh.length, 0)
      assert.ok(!s.git.some((a) => a.includes('push')))
    } finally { done(s) }
  })
  it('hides an address that may carry a token', () => {
    assert.throws(() => repositoryOf('https://user:hunter2@example.com/a/b.git'), (e) => e instanceof ReleaseError && !/hunter2|example\.com/.test(e.message))
  })
  it('passes git only argument lists without a forced push, but the one lease on the branch it made', async () => {
    const s = sim()
    try {
      await release(s.io, s.root)
      const pushes = s.git.filter((a) => a.includes('push'))
      assert.ok(pushes.length >= 3)
      for (const args of pushes) {
        const flags = args.filter((x) => x === '-f' || x === '--force' || x.startsWith('--force') || x.startsWith('+') || x.includes(':+'))
        assert.ok(flags.every((x) => x.startsWith('--force-with-lease=refs/heads/release/v0.2.0:')), `unexpected force in ${args.join(' ')}`)
      }
      assert.ok(!s.gh.some((a) => a.includes('--admin')))
    } finally { done(s) }
  })
  it('stops on an answer that is not JSON, and when the pull request cannot be created tells how the pushed branch goes', async () => {
    const j = sim()
    try {
      j.fail.badJson = true
      await assert.rejects(release(j.io, j.root), /gave an answer that is not JSON/)
      assert.ok(!j.gh.some((a) => a[1] === 'merge'))
    } finally { done(j) }
    const c = sim()
    try {
      c.fail.createFails = true
      await assert.rejects(release(c.io, c.root), /opening the pull request failed: not logged in\nThe branch release\/v0\.2\.0 is on origin now/)
    } finally { done(c) }
  })
  it('refuses an origin with two addresses, and compares repository names without case', async () => {
    const s = sim()
    try {
      s.fetchUrls = ['https://github.com/owner/name.git', 'https://github.com/owner/other.git']
      await assert.rejects(release(s.io, s.root), /origin has 2 addresses/)
      assert.equal(s.gh.length, 0)
    } finally { done(s) }
    const t = sim()
    try {
      t.pushUrls = ['git@github.com:Owner/NAME.git']
      assert.equal((await release(t.io, t.root)).tagged, true)
    } finally { done(t) }
  })
  it('the command line takes exactly --part <value> or nothing', () => {
    const cli = fileURLToPath(new URL('./release-cli.ts', import.meta.url))
    for (const args of [['--part=patch'], ['--part'], ['x'], ['--part', 'nope', 'extra'], ['--part', 'nope']]) {
      const r = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
      assert.equal(r.status, 2, args.join(' '))
    }
  })
  it('counts a tag push whose answer was lost as done when origin has the tag at the merge commit', async () => {
    const s = sim()
    try {
      s.fail.tagAnswerLost = true
      const result = await release(s.io, s.root)
      assert.equal(result.tagged, true)
      assert.equal(sh(s.bare, 'rev-list', '-n1', 'v0.2.0'), sh(s.bare, 'rev-parse', 'main'))
      assert.match(s.said.join('\n'), /reported an error, but v0\.2\.0 is on origin/)
    } finally { done(s) }
  })
  it('moves nothing and tags nothing when the pull request head changes while its check is watched', async () => {
    const s = sim()
    try {
      s.fail.onChecks = () => {
        s.fail.onChecks = undefined
        sh(s.root, 'fetch', '-q', 'origin', 'release/v0.2.0')
        sh(s.root, 'switch', '-q', '--detach', 'FETCH_HEAD')
        sh(s.root, 'commit', '-q', '--allow-empty', '-m', 'during the watch')
        sh(s.root, 'push', '-q', 'origin', 'HEAD:refs/heads/release/v0.2.0')
        sh(s.root, 'switch', '-q', 'main')
      }
      await assert.rejects(release(s.io, s.root), /changed while its check was watched/)
      assert.equal(s.asked.length, 0)
    } finally { done(s) }
  })
  it('does not tag a merge commit that is not the merge of the head shown', async () => {
    const s = sim()
    try {
      s.fail.mergeOther = true
      await assert.rejects(release(s.io, s.root), /Do not tag it/)
      assert.equal(sh(s.bare, 'tag', '-l', 'v0.2.*'), '')
    } finally { done(s) }
  })
  it('warns when the tag of main is on origin at a commit outside main, and goes on', async () => {
    const s = sim()
    try {
      sh(s.root, 'checkout', '-q', '--detach', 'main')
      writeFileSync(join(s.root, 'stray.txt'), 'x')
      sh(s.root, 'add', '-A')
      sh(s.root, 'commit', '-q', '-m', 'stray')
      sh(s.root, 'tag', '-f', '-a', 'v0.1.7', '-m', 'moved')
      sh(s.root, 'push', '-q', '-f', 'origin', 'refs/tags/v0.1.7')
      sh(s.root, 'checkout', '-q', 'main')
      s.answer = false
      await release(s.io, s.root)
      assert.match(s.said.join('\n'), /Warning: v0\.1\.7 is on origin, but at [0-9a-f]{40}, which is not a commit of main/)
    } finally { done(s) }
  })
  it('recovery refuses a lightweight local tag, and counts a lost push answer as done when origin has the tag', async () => {
    const s = sim()
    try {
      await release(s.io, s.root)
      sh(s.root, 'tag', '-d', 'v0.2.0')
      sh(s.root, 'push', '-q', 'origin', ':refs/tags/v0.2.0')
      sh(s.root, 'tag', 'v0.2.0', sh(s.bare, 'rev-parse', 'main'))
      await assert.rejects(release(s.io, s.root), /lightweight tag/)
      sh(s.root, 'tag', '-d', 'v0.2.0')
      s.fail.tagAnswerLost = true
      const result = await release(s.io, s.root)
      assert.equal(result.version, '0.2.0')
      assert.equal(sh(s.bare, 'cat-file', '-t', 'v0.2.0'), 'tag')
    } finally { done(s) }
  })
  it('never forces a push, bypasses protection, or merges without naming the head the owner was shown', () => {
    const text = readFileSync(new URL('./release.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(text, /push[^\n]*--force(?!-with-lease)|--admin|push -f/)
    assert.match(text, /'--merge', '--match-head-commit'/)
  })
})

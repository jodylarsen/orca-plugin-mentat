/** Work that is on the integration branch although its tip is not, read from real repositories. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { collectGitFact, nodeGitRunner } from './driver-git'
import { landedFacts } from './driver-git-landed'

const hasGit = spawnSync('git', ['--version']).status === 0
const dirs: string[] = []

function repo() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'driver-landed-')))
  dirs.push(root)
  const dir = path.join(root, 'repo')
  fs.mkdirSync(dir)
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (file: string, text: string, message = `change ${file}`): void => {
    fs.writeFileSync(path.join(dir, file), text)
    git('add', '--', file)
    git('commit', '-q', '-m', message)
  }
  git('init', '-q')
  git('symbolic-ref', 'HEAD', 'refs/heads/main')
  git('config', 'user.name', 'example')
  git('config', 'user.email', 'example@example.com')
  git('config', 'commit.gpgsign', 'false')
  write('a.txt', 'a\n')
  return { dir, git, write }
}
const fact = async (dir: string) => (await collectGitFact(nodeGitRunner, dir, 'main'))?.fact

describe('work that landed on the base by content', { skip: hasGit ? false : 'git is not installed' }, () => {
  after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('sees a branch merged as a squash', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'fix-x')
    write('b.txt', 'b\n')
    write('c.txt', 'c\n')
    git('checkout', '-q', 'main')
    git('merge', '--squash', 'fix-x')
    git('commit', '-q', '-m', 'squash')
    git('checkout', '-q', 'fix-x')
    const got = await fact(dir)
    assert.deepEqual([got?.mergedIntoBase, got?.contentInBase], [false, true])
  })

  it('sees commits that were cherry-picked when the base changed other files since', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'fix-x')
    write('b.txt', 'b\n')
    git('checkout', '-q', 'main')
    write('other.txt', 'other\n')
    git('cherry-pick', 'fix-x')
    write('z.txt', 'z\n')
    git('checkout', '-q', 'fix-x')
    const got = await fact(dir)
    assert.deepEqual([got?.mergedIntoBase, got?.contentInBase], [false, true])
  })

  it('shows nothing for changes that were cherry-picked and then reverted on the base', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'fix-x')
    write('b.txt', 'b\n')
    git('checkout', '-q', 'main')
    write('other.txt', 'other\n')
    git('cherry-pick', 'fix-x')
    git('revert', '--no-edit', 'HEAD')
    git('checkout', '-q', 'fix-x')
    assert.equal((await fact(dir))?.contentInBase, undefined)
  })

  it('shows nothing when the base lacks a change made only by a merge on the branch', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'side')
    write('c.txt', 'side\n')
    git('checkout', '-q', 'main')
    write('c.txt', 'main\n')
    git('checkout', '-q', '-b', 'fix-x')
    git('merge', '-q', 'side', '-X', 'theirs')
    write('d.txt', 'd\n')
    git('checkout', '-q', 'main')
    git('cherry-pick', 'fix-x')
    git('checkout', '-q', 'fix-x')
    assert.equal((await fact(dir))?.contentInBase, undefined)
  })

  it('shows nothing for a branch whose changes the base lacks, or has differently', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'fix-x')
    write('b.txt', 'b\n')
    assert.equal((await fact(dir))?.contentInBase, undefined)
    git('checkout', '-q', 'main')
    write('b.txt', 'another b\n')
    git('checkout', '-q', 'fix-x')
    assert.equal((await fact(dir))?.contentInBase, undefined)
  })

  it('shows nothing for a file that is only partly there', async () => {
    const { dir, git, write } = repo()
    git('checkout', '-q', '-b', 'fix-x')
    write('b.txt', 'b\n')
    write('c.txt', 'c\n')
    git('checkout', '-q', 'main')
    write('b.txt', 'b\n', 'only one of two files')
    git('checkout', '-q', 'fix-x')
    assert.equal((await fact(dir))?.contentInBase, undefined)
  })

  it('never throws, and shows nothing when git fails', async () => {
    const failing = async () => ({ code: 128, stdout: '' })
    assert.deepEqual(await landedFacts(failing, 'refs/heads/main', 'a'.repeat(40), 'b'.repeat(40), false), {})
    const throwing = async (): Promise<never> => {
      throw new Error('boom')
    }
    assert.deepEqual(await landedFacts(throwing, 'refs/heads/main', 'a'.repeat(40), null, false), {})
  })

  describe('the branch a repository integrates on', () => {
    function gitflow(cutFrom: 'develop' | 'main') {
      const r = repo()
      r.git('update-ref', 'refs/remotes/origin/main', 'main')
      r.git('checkout', '-q', '-b', 'develop')
      r.write('d.txt', 'd\n')
      r.git('update-ref', 'refs/remotes/origin/develop', 'develop')
      r.git('checkout', '-q', '-b', 'fix-x', cutFrom)
      r.write('b.txt', 'b\n')
      return r
    }
    it('names develop when the work was cut from it and it has the base in its history', async () => {
      const { dir } = gitflow('develop')
      assert.equal((await fact(dir))?.integrationBranch, 'develop')
    })
    it('names nothing when the tip is already in develop: its history cannot tell it from a hotfix that was merged there', async () => {
      const { dir, git, write } = gitflow('develop')
      git('checkout', '-q', 'develop')
      git('merge', '-q', '--ff-only', 'fix-x')
      write('later.txt', 'later\n')
      git('update-ref', 'refs/remotes/origin/develop', 'develop')
      git('checkout', '-q', 'fix-x')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration, got?.contentInBase], [undefined, undefined, undefined])
    })
    it('says the work is in develop after a squash there', async () => {
      const { dir, git, write } = gitflow('develop')
      git('checkout', '-q', 'develop')
      git('merge', '--squash', 'fix-x')
      git('commit', '-q', '-m', 'squash')
      write('later.txt', 'later\n')
      git('update-ref', 'refs/remotes/origin/develop', 'develop')
      git('checkout', '-q', 'fix-x')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration], ['develop', true])
    })
    it('still names develop when the base moved on by itself, and after a release', async () => {
      const { dir, git, write } = gitflow('develop')
      git('checkout', '-q', 'main')
      write('hotfix.txt', 'h\n')
      git('update-ref', 'refs/remotes/origin/main', 'main')
      git('checkout', '-q', 'fix-x')
      assert.equal((await fact(dir))?.integrationBranch, 'develop')
    })
    it('names nothing for work cut from the base, a hotfix that must not be excused for going into develop', async () => {
      const { dir } = gitflow('main')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration], [undefined, undefined])
    })
    it('names nothing for a hotfix cut from the base that was merged into develop', async () => {
      const { dir, git, write } = gitflow('main')
      git('checkout', '-q', 'develop')
      git('merge', '-q', '--no-ff', '-m', 'merge hotfix', 'fix-x')
      write('later.txt', 'l\n')
      git('update-ref', 'refs/remotes/origin/develop', 'develop')
      git('checkout', '-q', 'fix-x')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration], [undefined, undefined])
    })
    it('compares only what the branch changed, not the unreleased work develop had when it was cut', async () => {
      const { dir, git, write } = gitflow('develop')
      git('checkout', '-q', 'develop')
      git('merge', '--squash', 'fix-x')
      git('commit', '-q', '-m', 'squash')
      write('d.txt', 'changed later\n')
      git('update-ref', 'refs/remotes/origin/develop', 'develop')
      git('checkout', '-q', 'fix-x')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration], ['develop', true])
    })
    it('says nothing is in develop for a squash there that was reverted', async () => {
      const { dir, git, write } = gitflow('develop')
      git('checkout', '-q', 'develop')
      git('merge', '--squash', 'fix-x')
      git('commit', '-q', '-m', 'squash')
      git('revert', '--no-edit', 'HEAD')
      write('later.txt', 'l\n')
      git('update-ref', 'refs/remotes/origin/develop', 'develop')
      git('checkout', '-q', 'fix-x')
      const got = await fact(dir)
      assert.deepEqual([got?.integrationBranch, got?.contentInIntegration], ['develop', undefined])
    })
    it('names nothing when git cannot say whether the fork point is in the base', async () => {
      const { dir } = gitflow('develop')
      const failing = async (cwd: string, args: string[]) => (args.includes('--is-ancestor') ? { code: 128, stdout: '', stderr: '' } : nodeGitRunner(cwd, args))
      const got = await collectGitFact(failing as typeof nodeGitRunner, dir, 'main')
      assert.equal(got?.fact.integrationBranch, undefined)
    })
    it('names nothing when there is no develop, and when the base is develop itself', async () => {
      const { dir, git, write } = repo()
      git('checkout', '-q', '-b', 'fix-x')
      write('b.txt', 'b\n')
      assert.equal((await fact(dir))?.integrationBranch, undefined)
      const flow = gitflow('develop')
      assert.equal((await collectGitFact(nodeGitRunner, flow.dir, 'develop'))?.fact.integrationBranch, undefined)
    })
  })
})

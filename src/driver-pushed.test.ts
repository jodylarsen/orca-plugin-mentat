/** What "pushed" means, from real git to the driver's decision: origin holds the tip, whatever the upstream setting says. */
import { after, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { collectGitFact, nodeGitRunner, type GitRunner } from './driver-git'
import type { GitFact, SessionFacts, WorkItem } from './driver-types'
import { decide, facts, gates, git as gitFact, identity, pr, withKinds } from './session-driver-fixtures'
import { buildCriteria, evaluateCriteria, newWorkItem } from './work-item'

const hasGit = spawnSync('git', ['--version']).status === 0

// No test may read the configuration of the person who runs it. Each test file is its own process.
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-pushed-home-'))
Object.assign(process.env, { HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: emptyHome })
delete process.env.GIT_CONFIG_GLOBAL
const tmpDirs: string[] = [emptyHome]
after(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const IDENTITY = ['-c', 'user.name=example', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false']

interface Checkout {
  dir: string
  git: (...args: string[]) => string
  commit: (name: string) => void
}

function checkout(dir: string): Checkout {
  const git = (...args: string[]): string => execFileSync('git', ['-C', dir, ...IDENTITY, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  return { dir, git, commit: (name) => void git('commit', '-q', '--allow-empty', '-m', name) }
}

/** A repository whose `main` is on a bare `origin`, and a worktree of it made from `origin/main`, on branch `fix-y`. */
function makeRepos(): { repo: Checkout; tree: Checkout } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'driver-pushed-')))
  tmpDirs.push(root)
  const [bare, dir, treeDir] = ['origin.git', 'repo', 'tree'].map((name) => path.join(root, name))
  for (const d of [bare, dir]) fs.mkdirSync(d)
  checkout(bare).git('init', '-q', '--bare')
  const repo = checkout(dir)
  repo.git('init', '-q')
  repo.git('symbolic-ref', 'HEAD', 'refs/heads/main')
  repo.commit('first')
  repo.git('remote', 'add', 'origin', bare)
  repo.git('push', '-q', 'origin', 'main')
  repo.git('worktree', 'add', '-q', '--track', '-b', 'fix-y', treeDir, 'origin/main')
  return { repo, tree: checkout(treeDir) }
}

async function readFact({ dir }: Checkout, git: GitRunner = nodeGitRunner): Promise<GitFact | null> {
  return (await collectGitFact(git, dir, 'main'))?.fact ?? null
}

const workOn = (base: string, git: GitFact): WorkItem => ({
  ...newWorkItem({ identity, git, policy: null, criteria: buildCriteria(['pushed']), source: 'default', now: 0 }),
  base
})

/** The `pushed` criterion and the decision for these git facts, with no pull request yet. */
function judge(git: GitFact | null, over: Partial<SessionFacts> = {}) {
  const all = facts({ git, pr: 'none', gates: git && gates({ tip: git.tip }), ...over })
  const { decision } = decide({ facts: all, ...withKinds(['committed', 'pushed', 'pr-open']) })
  // Without git there is no work item to decide on, so the criterion is asked for directly.
  const [pushed] = evaluateCriteria(workOn('main', git ?? gitFact()), all)
  const nudge = decision.actions.find((a) => a.kind === 'nudge')
  return { status: pushed.status, evidence: pushed.evidence, state: decision.state, rule: decision.rule, reason: decision.reason, body: nudge?.kind === 'nudge' ? nudge.body : '' }
}

/** The push message names the work's own branch as the target, and no other branch anywhere. */
function assertPushTarget(got: ReturnType<typeof judge>, own: string, other: string): void {
  assert.deepEqual([got.status, got.state, got.rule], ['unmet', 'needs_push', 'push'])
  const [step] = got.body.match(/^Do this now: .*$/m) ?? ['']
  assert.equal(step, `Do this now: push your commits to the branch "${own}" on origin. The target is the branch with that same name, whatever your branch is set to track, so name it in the push.`)
  assert.ok(!got.body.includes(other), got.body)
  assert.match(got.evidence, new RegExp(`^origin has no branch "${own}"$`))
}

const missing = (n: number, ref: string): RegExp => new RegExp(`^${n} commits are not on "${ref}"$`)

describe('pushed, on a real repository', { skip: hasGit ? false : 'git is not installed' }, () => {
  it('is met for a branch pushed without -u', async () => {
    const { repo } = makeRepos()
    repo.git('checkout', '-q', '--no-track', '-b', 'fix-x')
    repo.commit('work')
    assert.equal(judge(await readFact(repo)).state, 'needs_push', 'control: not pushed yet')
    repo.git('push', '-q', 'origin', 'HEAD:refs/heads/fix-x')
    const fact = await readFact(repo)
    assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], ['origin/fix-x', 0, undefined])
    const got = judge(fact)
    assert.deepEqual([got.status, got.state], ['met', 'needs_pr'])
    assert.match(got.evidence, /is on "origin\/fix-x"$/)
  })

  it('is met for a branch that tracks the base and was pushed under its own name', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    assert.equal(tree.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main', 'control: it tracks the base')
    const before = judge(await readFact(tree))
    assert.deepEqual([before.status, before.state], ['unmet', 'needs_push'])
    assert.match(before.evidence, /origin has no branch "fix-y"/)
    tree.git('push', '-q', 'origin', 'fix-y')
    const fact = await readFact(tree)
    assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], ['origin/fix-y', 0, { name: 'origin/main', ahead: 1 }])
    assert.deepEqual([judge(fact).status, judge(fact).state], ['met', 'needs_pr'])
  })

  it('is met when origin has the tip and more', async () => {
    const { tree } = makeRepos()
    tree.commit('one')
    tree.commit('two')
    tree.git('push', '-q', 'origin', 'fix-y')
    tree.git('reset', '-q', '--hard', 'HEAD~1')
    assert.equal(judge(await readFact(tree)).status, 'met')
  })

  it('is not met with one more local commit, and says how many are missing from what', async () => {
    const { tree } = makeRepos()
    tree.commit('one')
    tree.git('push', '-q', 'origin', 'fix-y')
    tree.commit('two')
    const got = judge(await readFact(tree))
    assert.deepEqual([got.status, got.state, got.rule], ['unmet', 'needs_push', 'push'])
    assert.match(got.evidence, missing(1, 'origin/fix-y'))
  })

  it('is not met when origin has another history under the same name', async () => {
    const { repo, tree } = makeRepos()
    repo.git('checkout', '-q', '--orphan', 'unrelated')
    repo.commit('unrelated')
    repo.git('push', '-q', 'origin', 'unrelated:fix-y')
    tree.commit('work')
    const got = judge(await readFact(tree))
    assert.deepEqual([got.status, got.state], ['unmet', 'needs_push'])
    assert.match(got.evidence, missing(2, 'origin/fix-y'))
  })

  it('is met by an upstream of another name that has the tip, and not by one that lacks it', async () => {
    const { tree } = makeRepos()
    tree.commit('one')
    tree.git('push', '-q', '-u', 'origin', 'fix-y:review/y')
    const fact = await readFact(tree)
    assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], [null, null, { name: 'origin/review/y', ahead: 0 }])
    assert.deepEqual([judge(fact).status, judge(fact).state], ['met', 'needs_pr'])
    assert.match(judge(fact).evidence, /is on "origin\/review\/y"$/)
    tree.commit('two')
    assertPushTarget(judge(await readFact(tree)), 'fix-y', 'review/y')
    // The branch of its own name is the one compared as soon as there is one.
    tree.git('push', '-q', 'origin', 'HEAD~2:refs/heads/fix-y')
    assert.match(judge(await readFact(tree)).evidence, missing(2, 'origin/fix-y'))
  })

  for (const [name, parent] of [['a release branch', 'release-2.0'], ['the parent of a stack', 'stack/parent']]) {
    it(`names the branch itself as the target of the push when it was made from ${name}`, async () => {
      const { repo, tree } = makeRepos()
      repo.git('checkout', '-q', '--no-track', '-b', parent)
      repo.commit('parent')
      repo.git('push', '-q', 'origin', parent)
      tree.git('switch', '-q', '-c', 'fix', `origin/${parent}`)
      assert.equal(tree.git('rev-parse', '--abbrev-ref', '@{upstream}'), `origin/${parent}`, 'control: it tracks that branch')
      tree.commit('one')
      tree.commit('two')
      const fact = await readFact(tree)
      assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], [null, null, { name: `origin/${parent}`, ahead: 2 }])
      assertPushTarget(judge(fact), 'fix', parent)
      // The tracked branch is gone: nobody is asked to make it again.
      repo.git('push', '-q', 'origin', '--delete', parent)
      const deleted = await readFact(tree)
      assert.deepEqual(deleted?.tracked, { name: `origin/${parent}`, ahead: null })
      assertPushTarget(judge(deleted), 'fix', parent)
      // It counts for one thing: that it has the tip.
      tree.git('push', '-q', 'origin', `HEAD:refs/heads/${parent}`)
      const held = judge(await readFact(tree))
      assert.deepEqual([held.status, held.state], ['met', 'needs_pr'])
    })
  }

  it('is unknown when the references cannot be read', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    tree.git('push', '-q', 'origin', 'fix-y')
    const own = 'refs/remotes/origin/fix-y'
    for (const fails of [
      (args: readonly string[]) => args.includes('show-ref') && args.includes(own),
      (args: readonly string[]) => args.includes('--is-ancestor') && args.includes(own),
      (args: readonly string[]) => args.includes('for-each-ref')
    ]) {
      const git: GitRunner = (cwd, args, opts) => (fails(args) ? Promise.resolve({ code: 128, stdout: '', stderr: '' }) : nodeGitRunner(cwd, args, opts))
      const got = judge(await readFact(tree, git))
      assert.deepEqual([got.status, got.state], ['unknown', 'unknown'])
    }
    tree.commit('more')
    const noCount: GitRunner = (cwd, args, opts) => (args.some((a) => a.startsWith(`${own}..`)) ? Promise.resolve({ code: 128, stdout: '', stderr: '' }) : nodeGitRunner(cwd, args, opts))
    assert.equal(await readFact(tree, noCount), null)
  })

  it('takes nothing from another remote or from a local branch named like a remote one', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    for (const ref of ['refs/remotes/other/fix-y', 'refs/heads/origin/fix-y', 'refs/tags/origin/fix-y']) tree.git('update-ref', ref, 'HEAD')
    for (const [remote, branch] of [['other', 'fix-y'], ['.', 'origin/fix-y']]) {
      tree.git('config', 'remote.other.fetch', '+refs/heads/*:refs/remotes/other/*')
      tree.git('config', 'branch.fix-y.remote', remote)
      tree.git('config', 'branch.fix-y.merge', `refs/heads/${branch}`)
      const fact = await readFact(tree)
      assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], [null, null, undefined], remote)
      assert.equal(judge(fact).state, 'needs_push')
    }
  })

  it('is met once the base on origin has the tip, although the branch itself was never pushed or is deleted', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    tree.git('push', '-q', 'origin', 'HEAD:refs/heads/main')
    const got = judge(await readFact(tree))
    assert.equal(got.status, 'met')
    assert.match(got.evidence, /is in "origin\/main"$/)
  })
})

describe('pushed, for the base of the work', () => {
  const pushed = (base: string, git: Partial<GitFact>) => {
    const [result] = evaluateCriteria(workOn(base, gitFact()), facts({ git: gitFact(git), pr: 'none' }))
    return result
  }
  const onlyTracked = (name: string): Partial<GitFact> => ({ upstream: null, ahead: null, tracked: { name, ahead: 0 } })

  it('does not count a tracked branch that is the base of the work, or work without a base', () => {
    assert.equal(pushed('main', onlyTracked('origin/release')).status, 'met')
    assert.equal(pushed('release', onlyTracked('origin/release')).status, 'unmet', 'the base of the work, not the one git resolved')
    assert.equal(pushed('', onlyTracked('origin/release')).status, 'unmet')
  })

  it('takes the tip in the base for pushed only when that is the base of the work, on origin', () => {
    const inBase = { upstream: null, ahead: null, mergedIntoBase: true }
    assert.equal(pushed('main', { ...inBase, baseRef: 'origin/main' }).status, 'met')
    assert.equal(pushed('main', { ...inBase, baseRef: 'main' }).status, 'unmet', 'a local base')
    assert.equal(pushed('main', { ...inBase, base: 'origin/main', baseRef: 'origin/main' }).status, 'unmet', 'a local branch named like a remote one')
    assert.equal(pushed('release', { ...inBase, baseRef: 'origin/main' }).status, 'unmet', 'another base')
    assert.equal(pushed('main', { ...inBase, baseRef: 'origin/main', mergedIntoBase: null }).status, 'unmet', 'not known')
  })

  it('does not ask for a push of a tracked branch that is gone while the forge is not read', () => {
    const gone = gitFact({ upstream: null, ahead: null, tracked: { name: 'origin/review/x', ahead: null } })
    const states = (over: Partial<SessionFacts>) => decide({ facts: facts({ git: gone, ...over }) }).decision.state
    assert.deepEqual([states({ pr: null, prSource: 'error' }), states({ pr: pr() })], ['unknown', 'needs_push'])
    assertPushTarget(judge(gone), 'fix-x', 'review/x')
    const base = gitFact({ upstream: null, ahead: null, tracked: { name: 'origin/main', ahead: 2 } })
    assert.equal(decide({ facts: facts({ git: base }) }).decision.state, 'needs_push')
  })

  it('names a long branch in full', () => {
    const branch = `feature/${'long-name-'.repeat(9)}end`
    const { body } = judge(gitFact({ branch, upstream: null, ahead: null }))
    assert.ok(body.includes(`Do this now: push your commits to the branch "${branch}" on origin.`), body)
  })
})

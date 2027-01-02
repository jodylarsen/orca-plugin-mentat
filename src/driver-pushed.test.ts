/** What "pushed" means, from real git to the driver's decision: origin holds the tip, whatever the upstream setting says. */
import { after, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { collectGitFact, nodeGitRunner, type GitRunner } from './driver-git'
import type { GitFact, SessionFacts, WorkItem } from './driver-types'
import { computeFactsKey } from './session-driver'
import { decide, facts, gates, git as gitFact, identity, MIN, NOW, OTHER, pr, settings, TIP, withKinds } from './session-driver-fixtures'
import { buildCriteria, evaluateCriteria, newWorkItem, quoteName } from './work-item'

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

const PUSH_SETTING = { branch: 'its push remote (branch.<name>.pushRemote)', default: 'the default push remote (remote.pushDefault)' } as const

/** Nobody is asked to push, and the reason names the remote and the setting it comes from. */
function assertNotAsked(got: ReturnType<typeof judge>, remote: string, from: keyof typeof PUSH_SETTING): void {
  assert.deepEqual([got.status, got.state, got.rule, got.body], ['unknown', 'blocked', 'unverifiable', ''])
  for (const text of [got.evidence, got.reason]) {
    assert.ok(text.includes(`is set to push to ${quoteName(remote)}, ${PUSH_SETTING[from]}, and the driver reads only origin`), text)
    assert.ok(!text.includes('tracks'), text)
  }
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

  it('is read with this many git processes', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    const count = async (): Promise<number> => {
      let calls = 0
      assert.ok(await readFact(tree, (cwd, args, opts) => (calls++, nodeGitRunner(cwd, args, opts))))
      return calls
    }
    tree.git('branch', '--unset-upstream')
    // Three of these say whether the branch's content is on the base and which branch it integrates on (driver-git-landed.ts).
    assert.equal(await count(), 15, 'never pushed')
    tree.git('push', '-q', '-u', 'origin', 'fix-y')
    assert.equal(await count(), 17, 'pushed, and tracked')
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
    for (const [remote, branch, state] of [['other', 'fix-y', 'blocked'], ['.', 'origin/fix-y', 'needs_push']]) {
      tree.git('config', 'remote.other.fetch', '+refs/heads/*:refs/remotes/other/*')
      tree.git('config', 'branch.fix-y.remote', remote)
      tree.git('config', 'branch.fix-y.merge', `refs/heads/${branch}`)
      const fact = await readFact(tree)
      assert.deepEqual([fact?.upstream, fact?.ahead, fact?.tracked], [null, null, undefined], remote)
      assert.equal(judge(fact).state, state)
    }
  })

  it('is unknown for a branch that tracks another remote than origin, and asks for no push', async () => {
    const { repo, tree } = makeRepos()
    const fork = path.join(path.dirname(repo.dir), 'fork.git')
    fs.mkdirSync(fork)
    checkout(fork).git('init', '-q', '--bare')
    tree.git('remote', 'add', 'fork', fork)
    tree.commit('one')
    tree.git('push', '-q', '-u', 'fork', 'fix-y')
    const isUnread = async (name: string): Promise<void> => {
      const fact = await readFact(tree)
      assert.equal(fact?.otherRemote, name)
      const got = judge(fact)
      assert.deepEqual([got.status, got.state, got.rule, got.body], ['unknown', 'blocked', 'unverifiable', ''])
      for (const text of [got.evidence, got.reason]) assert.ok(text.includes(`tracks the remote "${name}"`) && text.includes('the driver reads only origin'), text)
    }
    await isUnread('fork')
    tree.commit('two')
    await isUnread('fork')
    // Without a fetch rule git names no upstream, but the remote is still the one the branch is set to.
    tree.git('config', '--unset-all', 'remote.fork.fetch')
    await isUnread('fork')
    // A URL can stand in place of a name, with a password in it.
    tree.git('config', 'branch.fix-y.remote', 'https://user:MARKERSECRET@forge.example/fork/repo.git')
    const byUrl = await readFact(tree)
    assert.ok(byUrl?.otherRemote)
    assert.doesNotMatch(JSON.stringify([byUrl, judge(byUrl)]), /MARKERSECRET/)
    tree.git('config', 'branch.fix-y.remote', 'fork')
    // What origin holds is proof whatever the branch tracks.
    tree.git('push', '-q', 'origin', 'fix-y')
    assert.deepEqual([judge(await readFact(tree)).status, judge(await readFact(tree)).state], ['met', 'needs_pr'])
    tree.commit('three')
    await isUnread('fork')
    tree.git('config', 'branch.fix-y.remote', 'origin')
    const back = await readFact(tree)
    assert.deepEqual([back?.otherRemote, judge(back).state], [undefined, 'needs_push'])
  })

  it('is unknown for a branch that is set to push to another remote than origin, and asks for no push', async () => {
    const { tree } = makeRepos()
    const set = (key: string, value: string): void => void tree.git('config', key, value)
    // What git itself says of the branch is the control: the driver must read the settings as git does.
    const gitPushesTo = (): string => tree.git('for-each-ref', '--format=%(push:remotename)', `refs/heads/${tree.git('branch', '--show-current')}`)
    const goesTo = async (name: string, from: 'branch' | 'default'): Promise<void> => {
      assert.equal(gitPushesTo(), name, 'control: git pushes there')
      const fact = await readFact(tree)
      assert.deepEqual([fact?.pushRemote, fact?.otherRemote], [{ name, from }, undefined])
      assertNotAsked(judge(fact), name, from)
    }
    const goesToOrigin = async (): Promise<void> => {
      const fact = await readFact(tree)
      assert.deepEqual([fact?.pushRemote, fact?.otherRemote, judge(fact).state], [undefined, undefined, 'needs_push'])
    }
    tree.commit('one')
    await goesToOrigin()

    set('branch.fix-y.pushRemote', 'fork')
    await goesTo('fork', 'branch')
    tree.commit('two')
    await goesTo('fork', 'branch')
    set('remote.pushDefault', 'mirror')
    await goesTo('fork', 'branch')
    set('branch.fix-y.pushRemote', 'origin')
    assert.equal(gitPushesTo(), 'origin', 'control: the setting of the branch wins')
    await goesToOrigin()
    tree.git('config', '--unset', 'branch.fix-y.pushRemote')
    await goesTo('mirror', 'default')
    tree.git('config', '--add', 'remote.pushDefault', 'fork')
    await goesTo('fork', 'default')
    // What origin holds is proof wherever the branch is set to go.
    tree.git('push', '-q', 'origin', 'fix-y')
    assert.deepEqual([judge(await readFact(tree)).status, judge(await readFact(tree)).state], ['met', 'needs_pr'])
    tree.commit('three')
    await goesTo('fork', 'default')

    tree.git('config', '--unset-all', 'remote.pushDefault')
    await goesToOrigin()
    set('remote.pushDefault', '')
    await goesToOrigin()
    set('branch.fix-y.pushRemote', '')
    await goesToOrigin()
    // Git itself then knows no place to push to. The driver asks for no push while a default is set.
    set('remote.pushDefault', 'mirror')
    assertNotAsked(judge(await readFact(tree)), 'mirror', 'default')
  })

  it('takes the push remote of no other branch, whatever the names have in common', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    const names = ['fix', 'fix.v2', 'Fix.v2', 'fix.pushremote', 'x.fix.v2', 'fix.v2.pushremote']
    for (const name of names) tree.git('config', `branch.${name}.pushRemote`, `fork-of-${name}`)
    // Refs of names that differ only in case are one file on some systems, so each branch is there alone.
    for (const name of names) {
      tree.git('checkout', '-q', '--no-track', '-b', name)
      assert.deepEqual((await readFact(tree))?.pushRemote, { name: `fork-of-${name}`, from: 'branch' })
      tree.git('config', '--unset', `branch.${name}.pushRemote`)
      const without = await readFact(tree)
      assert.deepEqual([without?.pushRemote, judge(without).state], [undefined, 'needs_push'], name)
      tree.git('config', `branch.${name}.pushRemote`, `fork-of-${name}`)
      tree.git('checkout', '-q', 'fix-y')
      tree.git('update-ref', '-d', `refs/heads/${name}`)
    }
  })

  it('names a push remote that is no plain name, without a password in it', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    for (const [key, from] of [['branch.fix-y.pushRemote', 'branch'], ['remote.pushDefault', 'default']] as const) {
      for (const [value, name] of [
        ['.', '.'],
        ['https://user:MARKERSECRET@forge.example/fork/repo.git', 'https://forge.example/fork/repo.git'],
        ['a "b"\nc', 'a "b"\nc']
      ]) {
        tree.git('config', key, value)
        const fact = await readFact(tree)
        assert.deepEqual(fact?.pushRemote, { name, from })
        assertNotAsked(judge(fact), name, from)
        assert.doesNotMatch(JSON.stringify([fact, judge(fact)]), /MARKERSECRET/)
      }
      tree.git('config', '--unset', key)
    }
  })

  it('leaves a branch that tracks another remote as it is, whatever its push remote says', async () => {
    const { tree } = makeRepos()
    tree.commit('work')
    tree.git('config', 'branch.fix-y.remote', 'fork')
    const alone = await readFact(tree)
    assert.equal(alone?.otherRemote, 'fork')
    for (const key of ['branch.fix-y.pushRemote', 'remote.pushDefault']) {
      for (const value of ['origin', 'fork', 'mirror', '']) {
        tree.git('config', key, value)
        assert.deepEqual(await readFact(tree), alone, `${key} ${value}`)
      }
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

  it('asks for the push of commits a parent of the stack has while origin has the branch without them', () => {
    const behind = gitFact({ upstream: 'origin/fix-x', ahead: 2, tracked: { name: 'origin/parent', ahead: 0 } })
    const { decision } = decide({ facts: facts({ git: behind, pr: pr({ head: 'c'.repeat(40), ci: 'success' }) }) })
    assert.deepEqual([decision.state, decision.rule], ['needs_push', 'push'])
    const [nudge] = decision.actions
    assert.ok(nudge?.kind === 'nudge' && nudge.body.includes('push your commits to the branch "fix-x" on origin') && !nudge.body.includes('parent'))
    assert.match(judge(behind).evidence, missing(2, 'origin/fix-x'))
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

  it('tells of another remote once, not again at each commit', () => {
    const at = (tip: string) => facts({ git: gitFact({ tip, upstream: null, ahead: null, otherRemote: 'fork' }), gates: gates({ tip }) })
    const first = decide({ facts: at('a'.repeat(40)) })
    assert.deepEqual([first.decision.alarms.map((a) => a.kind), first.decision.actions.map((a) => a.kind)], [['criterion-unverifiable'], ['escalate']])
    const next = decide({ record: first.record, facts: at('b'.repeat(40)) })
    assert.deepEqual([next.decision.state, next.decision.alarms, next.decision.actions], ['blocked', [], []])
  })

  it('names a long branch in full', () => {
    const branch = `feature/${'long-name-'.repeat(9)}end`
    const { body } = judge(gitFact({ branch, upstream: null, ahead: null }))
    assert.ok(body.includes(`Do this now: push your commits to the branch "${branch}" on origin.`), body)
  })
})

describe('a push remote other than origin', () => {
  type PushRemote = NonNullable<GitFact['pushRemote']>
  const FORK: PushRemote = { name: 'fork', from: 'branch' }
  const at = (pushRemote?: PushRemote, over: Partial<GitFact> = {}): SessionFacts => {
    const git = gitFact({ upstream: null, ahead: null, ...(pushRemote ? { pushRemote } : {}), ...over })
    return facts({ git, pr: 'none', gates: gates({ tip: git.tip }) })
  }
  const kinds = ({ decision }: ReturnType<typeof decide>) => [decision.alarms.map((a) => a.kind), decision.actions.map((a) => a.kind)]

  it('blocks the work with a step that is right for either setting, also when origin has some of the commits', () => {
    for (const from of ['branch', 'default'] as const) {
      for (const over of [{}, { upstream: 'origin/fix-x', ahead: 2 }]) {
        const { decision } = decide({ facts: at({ name: 'fork', from }, over) })
        assert.deepEqual([decision.state, decision.rule], ['blocked', 'unverifiable'])
        assert.equal(decision.next, 'set the push remote of the branch to origin or drop the criterion')
      }
    }
  })

  it('sends nothing to a session, observed or not', () => {
    assert.deepEqual(kinds(decide({ facts: at() })), [[], ['nudge']], 'control: without one a push is asked for')
    for (const over of [{}, { mode: 'observe' as const }, { actProjects: new Set<string>() }]) {
      const { decision } = decide({ facts: at(FORK), settings: settings(over) })
      assert.equal(decision.state, 'blocked')
      assert.ok(decision.actions.every((a) => a.kind === 'escalate'), JSON.stringify(decision.actions))
    }
  })

  it('is told of once: again for another remote, and not for a commit or for where it is set', () => {
    const first = decide({ facts: at(FORK) })
    assert.deepEqual(kinds(first), [['criterion-unverifiable'], ['escalate']])
    const next = decide({ record: first.record, facts: at(FORK, { tip: OTHER }) })
    assert.deepEqual(kinds(next), [[], []])
    const moved = decide({ record: next.record, facts: at({ ...FORK, from: 'default' }, { tip: OTHER }) })
    assert.deepEqual(kinds(moved), [[], []])
    assert.deepEqual(kinds(decide({ record: moved.record, facts: at({ ...FORK, name: 'mirror' }, { tip: OTHER }) })), [['criterion-unverifiable'], ['escalate']])
  })

  it('keeps the key under which a tracked remote was told of', () => {
    const { record } = decide({ facts: at(undefined, { otherRemote: 'fork' }) })
    assert.deepEqual(record.escalated, [`other-remote:${record.work?.key}:fork`])
  })

  it('is another fact for a decision, and no progress', () => {
    const key = (f: SessionFacts): string => computeFactsKey('blocked', f)
    const keys = [at(), at(FORK), at({ ...FORK, name: 'mirror' }), at({ ...FORK, from: 'default' }), at(undefined, { otherRemote: 'fork' })].map(key)
    assert.equal(new Set(keys).size, keys.length)
    // The clock a stall is counted from goes on.
    const first = decide({ facts: at(FORK) })
    const later = decide({ record: first.record, facts: at({ ...FORK, name: 'mirror' }), now: NOW + 10 * MIN })
    assert.deepEqual([later.record.stateSince, later.record.lastProgressAt], [NOW, NOW])
    // The messages that were sent about the push still count once the setting is gone again.
    const asked = decide({ facts: at() })
    const { step } = asked.record
    assert.ok(step)
    const nudges = [3, 2].map((h) => ({ at: NOW - h * 60 * MIN, ...step, result: 'sent' as const }))
    const max = settings({ maxNudgesPerFacts: 2 })
    const capped = decide({ record: { ...asked.record, nudges }, facts: at(), settings: max })
    assert.equal(capped.decision.rule, 'nudge-cap', 'control')
    const blocked = decide({ record: capped.record, facts: at(FORK), settings: max, now: NOW + MIN })
    assert.equal(blocked.decision.rule, 'unverifiable')
    assert.equal(blocked.record.lastProgressAt, NOW, 'the state stays blocked')
    assert.equal(decide({ record: blocked.record, facts: at(), settings: max, now: NOW + 2 * MIN }).decision.rule, 'nudge-cap')
  })

  it('changes nothing for work that origin has', () => {
    const states = (over: Partial<GitFact>) => [undefined, FORK].map((pushRemote) => {
      const { decision } = decide({ facts: facts({ git: gitFact({ ...over, ...(pushRemote ? { pushRemote } : {}) }) }) })
      return [decision.state, decision.rule, decision.actions]
    })
    for (const over of [{ tip: TIP }, { upstream: null, ahead: null, mergedIntoBase: true, baseRef: 'origin/main' }]) {
      const [without, withFork] = states(over)
      assert.deepEqual(withFork, without)
    }
  })
})

/**
 * The cleanup skill's helper (`agent-plugin/mentat/skills/cleanup-merged-worktree/scripts/check.py`)
 * against real temporary repositories: it decides whether a worktree may be removed and moves files
 * out of it, so its refusals are tested as much as its success.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent-plugin', 'mentat', 'skills', 'cleanup-merged-worktree', 'scripts', 'check.py')
const hasTools = ['python3', 'git'].every((tool) => spawnSync(tool, ['--version']).status === 0)
const ENV: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete ENV[key]

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** A repository on main with a linked worktree on `feature`, whose one commit is merged into main. */
function setup(merged = true): { main: string; wt: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-check-')))
  dirs.push(base)
  const main = join(base, 'main')
  mkdirSync(main)
  git(main, 'init', '-q', '-b', 'main')
  writeFileSync(join(main, 'a.txt'), 'a')
  git(main, 'add', 'a.txt')
  git(main, 'commit', '-q', '-m', 'one')
  const wt = join(base, 'wt')
  git(main, 'worktree', 'add', '-q', wt, '-b', 'feature')
  if (merged) return { main, wt }
  writeFileSync(join(wt, 'b.txt'), 'b')
  git(wt, 'add', 'b.txt')
  git(wt, 'commit', '-q', '-m', 'two')
  return { main, wt }
}

const run = (cwd: string, ...args: string[]) => spawnSync('python3', ['-I', SCRIPT, ...args], { cwd, env: ENV, encoding: 'utf8' })

describe('cleanup-merged-worktree check.py', { skip: !hasTools && 'needs python3 and git' }, () => {
  it('accepts a branch merged into develop with --target, and not without it', () => {
    const { main, wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    git(main, 'branch', 'develop', head)
    assert.notEqual(run(wt).status, 0)
    const result = run(wt, '--target', 'develop')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).target, 'develop')
  })

  it('accepts a squash-merged branch whose tip is the merged pull request head', () => {
    const { wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    const main = dirname(wt) + '/main'
    git(main, 'merge', '-q', '--squash', 'feature')
    git(main, 'commit', '-q', '-m', 'squash (#7)')
    const result = run(wt, '--merged-head', head, '--merge-commit', git(main, 'rev-parse', 'HEAD'))
    assert.equal(result.status, 0, result.stderr)
  })

  it('refuses a squash merge without its merge commit, or when the target no longer has it', () => {
    const { wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    for (const more of [[], ['--merge-commit', head], ['--merge-commit', 'f'.repeat(40)]]) {
      const result = run(wt, '--merged-head', head, ...more)
      assert.notEqual(result.status, 0, more.join(' '))
      assert.match(result.stderr, /merge commit/)
    }
  })

  it('refuses a branch with a commit beyond the merged pull request head', () => {
    const { wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'more')
    const result = run(wt, '--merged-head', head, '--merge-commit', git(wt, 'rev-parse', 'main'))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /merged pull request/)
  })

  it('takes no name in place of a commit id', () => {
    const { wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    for (const more of [['--merged-head', head, '--merge-commit', 'main'], ['--merge-commit', head], ['--main-tip', 'main']]) {
      const result = run(wt, ...more)
      assert.notEqual(result.status, 0, more.join(' '))
      assert.match(result.stderr, /full commit id|needs --merged-head/)
    }
  })

  it('takes only the fetched tip of the target in a repository with a remote', () => {
    const { main, wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    const base = git(main, 'rev-parse', 'main')
    git(main, 'remote', 'add', 'origin', main)
    git(main, 'update-ref', 'refs/remotes/origin/develop', head)
    assert.equal(run(wt, '--target', 'develop', '--target-tip', head).status, 0)
    git(main, 'update-ref', 'refs/remotes/origin/develop', base)
    const result = run(wt, '--target', 'develop', '--target-tip', head)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /fetch develop/)
    // another remote's branch of that name says nothing about origin's
    git(main, 'remote', 'add', 'fork', main)
    git(main, 'update-ref', 'refs/remotes/fork/develop', head)
    assert.notEqual(run(wt, '--target', 'develop', '--target-tip', head).status, 0)
    // nor does a local branch spelled like origin's ref, when that ref is not there
    git(main, 'update-ref', '-d', 'refs/remotes/origin/develop')
    git(main, 'branch', 'refs/remotes/origin/develop', head)
    assert.notEqual(run(wt, '--target', 'develop', '--target-tip', head).status, 0)
  })

  it('takes no target tip in place of the local branch in a repository without remotes', () => {
    const { main, wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    assert.notEqual(run(wt, '--target', 'develop', '--target-tip', head).status, 0)
    git(main, 'branch', 'develop', 'main')
    assert.notEqual(run(wt, '--target', 'develop', '--target-tip', head).status, 0)
  })

  it('takes the merged head and the merge commit only together', () => {
    const { wt } = setup()
    for (const more of [['--merged-head', ''], ['--merged-head', git(wt, 'rev-parse', 'HEAD')]]) {
      assert.notEqual(run(wt, ...more).status, 0, more.join(' '))
    }
  })

  it('takes a default branch of another name, from origin/HEAD or from the caller', () => {
    const { main, wt } = setup(false)
    const head = git(wt, 'rev-parse', 'HEAD')
    git(main, 'branch', 'trunk', head)
    assert.notEqual(run(wt, '--target', 'trunk').status, 0)
    const given = run(wt, '--target', 'trunk', '--default-branch', 'trunk')
    assert.equal(given.status, 0, given.stderr)
    git(main, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
    const named = run(wt, '--target', 'trunk')
    assert.equal(named.status, 0, named.stderr)
  })

  it('refuses a target that is no integration branch', () => {
    const { main, wt } = setup(false)
    git(main, 'branch', 'fix-parent', git(wt, 'rev-parse', 'HEAD'))
    const result = run(wt, '--target', 'fix-parent')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not an integration branch/)
  })

  it('refuses a branch with a commit that is not in main', () => {
    const { wt } = setup(false)
    const result = run(wt)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not proven merged/)
  })

  it('lists untracked files of a merged worktree and moves a selected one without clobbering', () => {
    const { main, wt } = setup()
    mkdirSync(join(wt, 'notes'))
    writeFileSync(join(wt, 'notes', 'n.md'), 'note')
    const inventory = run(wt)
    assert.equal(inventory.status, 0, inventory.stderr)
    assert.deepEqual(JSON.parse(inventory.stdout).untracked, ['notes/n.md'])
    const moved = run(wt, '--move', 'notes/n.md')
    assert.equal(moved.status, 0, moved.stderr)
    assert.equal(readFileSync(join(main, 'notes', 'n.md'), 'utf8'), 'note')
    assert.equal(existsSync(join(wt, 'notes', 'n.md')), false)
    assert.deepEqual(readdirSync(join(wt, 'notes')), [])
  })

  it('refuses a destination that already exists', () => {
    const { main, wt } = setup()
    writeFileSync(join(main, 'x.txt'), 'main copy')
    writeFileSync(join(wt, 'x.txt'), 'wt copy')
    const result = run(wt, '--move', 'x.txt')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Destination collision/)
    assert.equal(readFileSync(join(wt, 'x.txt'), 'utf8'), 'wt copy')
  })

  it('refuses a destination folder that is a link, and a name that is a file, and moves nothing', () => {
    const { main, wt } = setup()
    const elsewhere = join(dirname(main), 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(main, 'linked'))
    mkdirSync(join(wt, 'linked'))
    writeFileSync(join(wt, 'linked', 'f.txt'), 'f')
    assert.notEqual(run(wt, '--move', 'linked/f.txt').status, 0)
    assert.equal(existsSync(join(elsewhere, 'f.txt')), false)
    assert.equal(existsSync(join(wt, 'linked', 'f.txt')), true)
    writeFileSync(join(main, 'cfg'), 'a file')
    mkdirSync(join(wt, 'cfg'))
    writeFileSync(join(wt, 'cfg', 'x'), 'x')
    const blocked = run(wt, '--move', 'cfg/x')
    assert.notEqual(blocked.status, 0)
    assert.equal(existsSync(join(wt, 'cfg', 'x')), true)
  })

  it('moves a file whose name starts with a hyphen when it follows --', () => {
    const { main, wt } = setup()
    writeFileSync(join(wt, '--notes'), 'dash')
    const result = run(wt, '--move', '--', '--notes')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(main, '--notes'), 'utf8'), 'dash')
  })

  it('moves a file with a long name, and leaves a bystander', () => {
    const { main, wt } = setup()
    const long = `${'x'.repeat(251)}.md`
    writeFileSync(join(wt, long), 'long')
    writeFileSync(join(wt, '.preserving-0'), 'bystander')
    const result = run(wt, '--move', long)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(join(main, long), 'utf8'), 'long')
    assert.equal(readFileSync(join(wt, '.preserving-0'), 'utf8'), 'bystander')
    assert.deepEqual(readdirSync(wt).filter((name) => name !== '.git' && name !== 'a.txt').sort(), ['.preserving-0'])
  })

  /** A repository with a remote called origin whose main is one commit ahead of local main, which stays where it was. */
  function lagging(extra?: (main: string) => void): { main: string; wt: string; live: string } {
    const { main, wt } = setup()
    writeFileSync(join(main, 'later.txt'), 'later')
    extra?.(main)
    git(main, 'add', '-A')
    git(main, 'commit', '-q', '-m', 'later')
    const live = git(main, 'rev-parse', 'main')
    git(main, 'reset', '-q', '--hard', 'HEAD~1')
    return { main, wt, live }
  }

  it('says a lagging local main must be fast-forwarded', () => {
    const { wt, live } = lagging()
    const result = run(wt, '--main-tip', live)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Local main lags the live main: fast-forward/)
  })

  it('refuses the fast-forward when it would overwrite an ignored file of the main checkout', () => {
    const { main, wt } = setup()
    writeFileSync(join(main, '.gitignore'), 'local.json\n')
    git(main, 'add', '.gitignore')
    git(main, 'commit', '-q', '-m', 'ignore')
    git(wt, 'merge', '-q', '--ff-only', 'main')
    writeFileSync(join(main, 'local.json'), 'mine')
    git(main, 'checkout', '-q', '-b', 'tmp')
    git(main, 'add', '-f', 'local.json')
    git(main, 'commit', '-q', '-m', 'tracked later')
    const live = git(main, 'rev-parse', 'tmp')
    git(main, 'checkout', '-q', 'main')
    writeFileSync(join(main, 'local.json'), 'mine')
    const result = run(wt, '--main-tip', live)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /overwrite ignored files/)
  })

  it('makes a preserved file owner-only', () => {
    const { main, wt } = setup()
    writeFileSync(join(wt, 'conf.txt'), 'c', { mode: 0o644 })
    chmodSync(join(wt, 'conf.txt'), 0o644)
    assert.equal(run(wt, '--move', 'conf.txt').status, 0)
    assert.equal(statSync(join(main, 'conf.txt')).mode & 0o777, 0o600)
  })

  it('says the live main commit must be fetched when it is not in the repository', () => {
    const { wt } = setup()
    const result = run(wt, '--main-tip', 'f'.repeat(40))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /fetch main/)
  })

  it('says so, without a fast-forward hint, when local main is ahead', () => {
    const { main, wt } = setup()
    const live = git(main, 'rev-parse', 'main')
    writeFileSync(join(main, 'ahead.txt'), 'x')
    git(main, 'add', 'ahead.txt')
    git(main, 'commit', '-q', '-m', 'ahead')
    const result = run(wt, '--main-tip', live)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ahead of or has diverged/)
  })

  it('refuses an existing destination folder that gives others more access than the source folder', () => {
    const { main, wt } = setup()
    mkdirSync(join(main, 'private'), { mode: 0o755 })
    mkdirSync(join(wt, 'private'), { mode: 0o700 })
    writeFileSync(join(wt, 'private', 'key.txt'), 'k')
    const result = run(wt, '--move', 'private/key.txt')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /more access than the source folder/)
    assert.equal(existsSync(join(wt, 'private', 'key.txt')), true)
  })

  it('moves several files under a read-only parent, creating private folders', () => {
    const { main, wt } = setup()
    for (const name of ['a', 'b']) {
      mkdirSync(join(wt, 'ro', name), { recursive: true })
      writeFileSync(join(wt, 'ro', name, 'f.txt'), name)
    }
    chmodSync(join(wt, 'ro'), 0o500)
    try {
      const result = run(wt, '--move', 'ro/a/f.txt', 'ro/b/f.txt')
      assert.equal(result.status, 0, result.stderr)
      assert.equal(readFileSync(join(main, 'ro', 'b', 'f.txt'), 'utf8'), 'b')
      assert.equal(statSync(join(main, 'ro')).mode & 0o077, 0)
    } finally {
      chmodSync(join(wt, 'ro'), 0o700)
    }
  })

  it('refuses a file in a read-only folder before linking anything', () => {
    const { main, wt } = setup()
    mkdirSync(join(wt, 'ro'))
    writeFileSync(join(wt, 'ro', 'f.txt'), 'f')
    chmodSync(join(wt, 'ro'), 0o500)
    try {
      const result = run(wt, '--move', 'ro/f.txt')
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /not writable/)
      assert.equal(existsSync(join(main, 'ro')), false)
    } finally {
      chmodSync(join(wt, 'ro'), 0o700)
    }
  })

  it('refuses when the main checkout gives others more access than this checkout', () => {
    const { main, wt } = setup()
    chmodSync(wt, 0o700)
    chmodSync(main, 0o755)
    writeFileSync(join(wt, 'top.txt'), 't')
    const result = run(wt, '--move', 'top.txt')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /more access than this checkout/)
  })

  it('names a branch exactly, also with a trailing no-break space', () => {
    const { wt } = setup()
    git(wt, 'branch', 'feature\u00a0')
    git(wt, 'checkout', '-q', 'feature\u00a0')
    assert.equal(JSON.parse(run(wt).stdout).branch, 'feature\u00a0')
  })

  it('refuses when main is checked out in a linked worktree, not the primary checkout', () => {
    const { main, wt } = setup()
    git(main, 'checkout', '-q', '-b', 'develop')
    const tmpMain = join(dirname(main), 'tmp-main')
    git(main, 'worktree', 'add', '-q', tmpMain, 'main')
    const result = run(wt)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /primary checkout/)
  })
  /** A repository whose linked worktree lives at <main>/.worktrees/wt, as the standing workflow makes it. */
  function nested(ignore: 'gitignore' | 'exclude' | 'none' = 'gitignore'): { main: string; wt: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'cleanup-nested-')))
    dirs.push(base)
    const main = join(base, 'main')
    mkdirSync(main)
    git(main, 'init', '-q', '-b', 'main')
    writeFileSync(join(main, 'a.txt'), 'a')
    git(main, 'add', 'a.txt')
    if (ignore === 'gitignore') { writeFileSync(join(main, '.gitignore'), '.worktrees/\n'); git(main, 'add', '.gitignore') }
    git(main, 'commit', '-q', '-m', 'one')
    if (ignore === 'exclude') writeFileSync(join(main, '.git', 'info', 'exclude'), '.worktrees/\n', { flag: 'a' })
    const wt = join(main, '.worktrees', 'wt')
    git(main, 'worktree', 'add', '-q', wt, '-b', 'feature')
    return { main, wt }
  }

  it('accepts a worktree under the main checkout that main ignores, and moves a file out of it', () => {
    for (const how of ['gitignore', 'exclude'] as const) {
      const { main, wt } = nested(how)
      writeFileSync(join(wt, 'n.md'), 'note')
      const inventory = run(wt)
      assert.equal(inventory.status, 0, inventory.stderr)
      assert.deepEqual(JSON.parse(inventory.stdout).untracked, ['n.md'])
      const moved = run(wt, '--move', 'n.md')
      assert.equal(moved.status, 0, moved.stderr)
      assert.equal(readFileSync(join(main, 'n.md'), 'utf8'), 'note')
      assert.equal(existsSync(join(wt, 'n.md')), false)
    }
  })

  it('refuses a worktree under the main checkout that main does not ignore', () => {
    const { wt } = nested('none')
    const result = run(wt)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not ignored/)
  })

  it('refuses a --move destination that would land inside the worktree being removed', () => {
    const { main, wt } = nested()
    mkdirSync(join(wt, '.worktrees', 'wt'), { recursive: true })
    writeFileSync(join(wt, '.worktrees', 'wt', 'x.txt'), 'x')
    const result = run(wt, '--move', '.worktrees/wt/x.txt')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /inside a worktree/)
    assert.equal(existsSync(join(wt, '.worktrees', 'wt', 'x.txt')), true)
    assert.equal(existsSync(join(main, '.worktrees', 'wt', 'x.txt')), false)
  })

  it('refuses a --move destination inside a sibling worktree', () => {
    const { main, wt } = nested()
    const sibling = join(main, '.worktrees', 'other')
    git(main, 'worktree', 'add', '-q', sibling, '-b', 'other')
    mkdirSync(join(wt, '.worktrees', 'other'), { recursive: true })
    writeFileSync(join(wt, '.worktrees', 'other', 'x.txt'), 'x')
    const result = run(wt, '--move', '.worktrees/other/x.txt')
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /inside a worktree/)
    assert.equal(existsSync(join(sibling, 'x.txt')), false)
  })

  it('does not inventory sibling worktrees that live beside it under .worktrees', () => {
    const { main, wt } = nested()
    const sibling = join(main, '.worktrees', 'other')
    git(main, 'worktree', 'add', '-q', sibling, '-b', 'other')
    writeFileSync(join(sibling, 'secret.txt'), 's')
    writeFileSync(join(wt, 'mine.txt'), 'm')
    const info = JSON.parse(run(wt).stdout)
    assert.deepEqual(info.untracked, ['mine.txt'])
    assert.deepEqual(info.ignored, [])
  })
})

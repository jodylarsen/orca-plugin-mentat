/**
 * The cleanup skill's helper (`agent-plugin/mentat/skills/cleanup-merged-worktree/scripts/check.py`)
 * against real temporary repositories: it decides whether a worktree may be removed and moves files
 * out of it, so its refusals are tested as much as its success.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent-plugin', 'mentat', 'skills', 'cleanup-merged-worktree', 'scripts', 'check.py')
const hasTools = ['python3', 'git'].every((tool) => spawnSync(tool, ['--version']).status === 0)
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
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

  it('refuses a stale local main when the live main is supplied', () => {
    const { main, wt } = setup()
    writeFileSync(join(main, 'later.txt'), 'later')
    git(main, 'add', 'later.txt')
    git(main, 'commit', '-q', '-m', 'later')
    const live = git(main, 'rev-parse', 'main')
    git(main, 'remote', 'add', 'origin', main)
    git(main, 'reset', '-q', '--hard', 'HEAD~1')
    const result = run(wt, '--main-tip', live)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Local main is not at the live main/)
  })

  it('creates the folders it needs no wider than the folder they mirror', () => {
    const { main, wt } = setup()
    mkdirSync(join(wt, 'private'), { mode: 0o700 })
    writeFileSync(join(wt, 'private', 'key.txt'), 'k')
    assert.equal(run(wt, '--move', 'private/key.txt').status, 0)
    assert.equal(statSync(join(main, 'private')).mode & 0o077, 0)
  })

  it('names the branch correctly when a tag has the same name', () => {
    const { wt } = setup()
    git(wt, 'tag', 'feature')
    assert.equal(JSON.parse(run(wt).stdout).branch, 'feature')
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
})

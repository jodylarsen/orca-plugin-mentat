import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  COMMIT_IDENTITY,
  commitSupervisorHome,
  createSerialQueue,
  defaultPromptDirCandidate,
  ensureSupervisorHome,
  findSupervisorHomeWorktree,
  nodeGit,
  nodeHomeFs,
  promptDirInsideHome,
  refreshSupervisorSettings,
  registerSupervisorHome,
  supervisorHomeDir,
  type GitResult,
  type GitRunner
} from './supervisor-home'
import { KNOWN_PROFILE_BLOBS, SUPERVISOR_SETTINGS, supervisorSettingsText } from './supervisor-home-settings'

const tempDirs: string[] = []
const tempDir = (prefix = 'mentat-svhome-'): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const hasGit = spawnSync('git', ['--version']).status === 0
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'supervisor-settings.json')

/** Plain git for reading a repository the test built, without the user's configuration. */
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull }
  }).trim()

const io = { git: nodeGit, fs: nodeHomeFs }

describe('supervisor home settings', () => {
  it('equals the stored fixture, byte for byte (the reference supervisor home plus the narrowed git rules of issue #57)', () => {
    assert.equal(supervisorSettingsText(), fs.readFileSync(FIXTURE, 'utf8'))
    assert.deepEqual(SUPERVISOR_SETTINGS, JSON.parse(fs.readFileSync(FIXTURE, 'utf8')))
  })

  it('allows no git option that writes a file or runs a program (issue #57)', () => {
    const allow: string[] = SUPERVISOR_SETTINGS.permissions.allow
    const gitRules = allow.filter((rule) => rule.startsWith('Bash(git '))
    for (const rule of gitRules) {
      if (/^Bash\(git (log|diff|show|fetch|remote|branch|merge)\b/.test(rule)) assert.equal(rule.includes(':*'), false, `open-ended git rule ${rule}`)
    }
    assert.equal(allow.some((rule) => /git (fetch|remote|merge|branch)/.test(rule)), false)
  })

  it('grants no merge power and allows python3 only for the one supervisor script (owner decisions on PR #56)', () => {
    const { allow, deny } = SUPERVISOR_SETTINGS.permissions as { allow: string[]; deny: string[] }
    assert.equal(allow.some((rule) => rule.startsWith('Bash(gh pr merge')), false)
    assert.equal(deny.includes('Bash(gh pr merge --admin*)'), true)
    assert.deepEqual(
      allow.filter((rule) => rule.includes('python3')),
      ['Bash(python3 -I ~/.mentat/supervisor/scripts/orca-sup/sup.py:*)']
    )
    assert.equal(deny.some((rule) => rule.includes('python3')), false)
  })

  it('denies the orca plugin group, which reaches the owner-only approval handlers (round 3 of PR #56)', () => {
    const deny: string[] = SUPERVISOR_SETTINGS.permissions.deny
    for (const exe of ['orca', 'orca-ide', 'timeout 60 orca', 'timeout 60 orca-ide', 'timeout 120 orca', 'timeout 120 orca-ide']) {
      assert.equal(deny.includes(`Bash(${exe} plugin:*)`), true, `${exe} plugin`)
      assert.equal(deny.includes(`Bash(${exe} --json plugin:*)`), true, `${exe} --json plugin`)
      assert.equal(deny.includes(`Bash(${exe} -*)`), true, `${exe} with a flag before the command`)
    }
    assert.equal((SUPERVISOR_SETTINGS.permissions.allow as string[]).some((rule) => rule.includes('git rev-list:*')), false)
  })

  it('allows the one MCP tool that records a finished check, and no other MCP tool (the profile cannot write the file itself)', () => {
    const { allow, deny } = SUPERVISOR_SETTINGS.permissions as { allow: string[]; deny: string[] }
    assert.deepEqual(allow.filter((rule) => rule.startsWith('mcp__')), ['mcp__plugin_mentat_mentat__check_complete'])
    for (const tool of ['Edit', 'Write', 'Bash(mv:*)']) assert.ok(deny.includes(tool), `${tool} still denied`)
  })

  it('carries nothing that belongs to one machine or site', () => {
    const text = fs.readFileSync(FIXTURE, 'utf8')
    for (const needle of ['sup-forgejo', 'forgejo', '/home/', '/Users/', 'C:\\', os.hostname(), os.userInfo().username]) {
      assert.equal(text.toLowerCase().includes(needle.toLowerCase()), false, `settings mention ${needle}`)
    }
    assert.equal(/\b[a-z0-9-]+\.(?:net|lan|local|internal|corp|com|org)\b/i.test(text), false, 'settings name a host')
    assert.equal(supervisorSettingsText().includes('forgejo'), false)
  })

  it('is a locked-down profile: dontAsk, no Edit, Write or push allowed', () => {
    assert.equal(SUPERVISOR_SETTINGS.permissions.defaultMode, 'dontAsk')
    for (const tool of ['Edit', 'Write']) assert.ok(SUPERVISOR_SETTINGS.permissions.deny.includes(tool), `${tool} denied`)
    assert.equal(SUPERVISOR_SETTINGS.permissions.allow.some((a) => a.includes('git push')), false)
  })
})

describe('supervisor home paths', () => {
  it('is <home>/.mentat/supervisor', () => {
    assert.equal(supervisorHomeDir('/h'), path.join('/h', '.mentat', 'supervisor'))
  })

  it('prefers <home>/.mentat/supervisor/prompts, and the legacy folder only when it exists and the new one holds nothing', () => {
    const home = tempDir()
    const fresh = path.join(home, '.mentat/supervisor/prompts')
    const legacy = path.join(home, 'prompts/orca-supervisor')
    const view = { exists: fs.existsSync, entries: (p: string) => fs.readdirSync(p) }
    assert.equal(defaultPromptDirCandidate(home, view), fresh, 'neither exists')
    fs.mkdirSync(legacy, { recursive: true })
    assert.equal(defaultPromptDirCandidate(home, view), legacy, 'only the legacy folder exists')
    fs.mkdirSync(fresh, { recursive: true })
    assert.equal(defaultPromptDirCandidate(home, view), legacy, 'an empty new folder is not a library')
    fs.writeFileSync(path.join(fresh, '.gitkeep'), '')
    assert.equal(defaultPromptDirCandidate(home, view), legacy, 'creating the supervisor home does not move the prompts')
    fs.writeFileSync(path.join(fresh, 'supervisor-prompt-v1.md'), 'x')
    assert.equal(defaultPromptDirCandidate(home, view), fresh, 'both hold prompts: the new folder wins')
    fs.rmSync(legacy, { recursive: true })
    fs.rmSync(path.join(fresh, 'supervisor-prompt-v1.md'))
    assert.equal(defaultPromptDirCandidate(home, view), fresh, 'only the new folder exists')
  })

  it('judges whether the prompt folder is in the repository by real path, also for a folder not created yet', () => {
    const base = tempDir()
    const real = path.join(base, 'real-home')
    fs.mkdirSync(path.join(real, 'prompts'), { recursive: true })
    const link = path.join(base, 'link-home')
    fs.symlinkSync(real, link)
    const resolve = (p: string): string | null => {
      try {
        return fs.realpathSync(p)
      } catch {
        return path.join(fs.realpathSync(path.dirname(p)), path.basename(p))
      }
    }
    assert.equal(promptDirInsideHome(real, path.join(real, 'prompts'), resolve), true)
    assert.equal(promptDirInsideHome(real, path.join(link, 'prompts'), resolve), true, 'through a link')
    assert.equal(promptDirInsideHome(link, path.join(real, 'prompts'), resolve), true, 'home named through a link')
    assert.equal(promptDirInsideHome(real, path.join(real, 'later'), resolve), true, 'not created yet')
    assert.equal(promptDirInsideHome(real, path.join(base, 'elsewhere'), resolve), false)
    assert.equal(promptDirInsideHome(real, `${real}-sibling`, (p) => p), false, 'a name that only starts the same')
    assert.equal(promptDirInsideHome(real, path.join(real, 'prompts'), () => null), false, 'unresolvable is not inside')
  })
})

describe('ensureSupervisorHome with a recording git', () => {
  /** A git stand-in: `init` makes the .git folder, everything else is recorded and succeeds. */
  function fakeGit(options: { failInitialBranch?: boolean; missing?: boolean; stagedClean?: boolean } = {}) {
    const calls: Array<{ cwd: string; args: string[] }> = []
    const run: GitRunner = async (cwd, args) => {
      calls.push({ cwd, args })
      if (options.missing) throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
      const ok: GitResult = { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'init') {
        if (options.failInitialBranch && args.includes('--initial-branch=main')) {
          return { code: 129, stdout: '', stderr: 'error: unknown option `initial-branch=main`' }
        }
        fs.mkdirSync(path.join(cwd, '.git'), { recursive: true })
      }
      return ok
    }
    return { run, calls }
  }

  it('starts with `git init --initial-branch=main`', async () => {
    const dir = path.join(tempDir(), 'sv')
    const { run, calls } = fakeGit()
    const res = await ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs })
    assert.equal(res.initialised, true)
    const init = calls.find((c) => c.args[0] === 'init')!
    assert.deepEqual(init.args, ['init', '--initial-branch=main'])
    assert.equal(init.cwd, dir)
  })

  it('falls back to git init and symbolic-ref for git older than 2.28', async () => {
    const dir = path.join(tempDir(), 'sv')
    const { run, calls } = fakeGit({ failInitialBranch: true })
    await ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs })
    const verbs = calls.map((c) => c.args.join(' '))
    assert.ok(verbs.includes('init'), verbs.join('\n'))
    assert.ok(verbs.includes('symbolic-ref HEAD refs/heads/main'), verbs.join('\n'))
    assert.ok(verbs.indexOf('init') < verbs.indexOf('symbolic-ref HEAD refs/heads/main'))
  })

  it('every commit sets the neutral identity per command and skips hooks and signing', async () => {
    const dir = path.join(tempDir(), 'sv')
    const { run, calls } = fakeGit()
    await ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs })
    const commits = calls.filter((c) => c.args.includes('commit'))
    assert.equal(commits.length, 2)
    for (const c of commits) {
      assert.ok(c.args.includes(`user.name=${COMMIT_IDENTITY.name}`), c.args.join(' '))
      assert.ok(c.args.includes(`user.email=${COMMIT_IDENTITY.email}`), c.args.join(' '))
      assert.ok(c.args.includes('--no-verify'))
      assert.ok(c.args.includes('--no-gpg-sign'))
    }
    // The user's configuration is neither read nor written.
    assert.equal(calls.some((c) => c.args[0] === 'config'), false)
  })

  it('stages the README alone for the first commit and the other created files for the second', async () => {
    const dir = path.join(tempDir(), 'sv')
    const { run, calls } = fakeGit()
    const res = await ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs })
    const adds = calls.filter((c) => c.args[0] === 'add').map((c) => c.args)
    assert.deepEqual(adds[0], ['add', '--', 'README.md'])
    assert.deepEqual(adds[1].slice(0, 2), ['add', '--'])
    assert.deepEqual([...adds[1].slice(2)].sort(), ['.claude/settings.json', '.gitignore', 'prompts/.gitkeep'])
    assert.equal(adds.flat().includes('.claude/settings.local.json'), false, 'the local skeleton is never staged')
    assert.ok(res.created.includes('.claude/settings.local.json'))
  })

  it('throws a clear error when git is not installed, before it touches the folder', async () => {
    const dir = path.join(tempDir(), 'sv')
    const { run } = fakeGit({ missing: true })
    await assert.rejects(ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs }), /git/i)
    assert.equal(fs.existsSync(dir), false)
  })

  it('reports a git failure with git’s own words', async () => {
    const dir = path.join(tempDir(), 'sv')
    const run: GitRunner = async (_cwd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'git version 2', stderr: '' }
      if (args[0] === 'init') return { code: 128, stdout: '', stderr: 'fatal: cannot mkdir .git: Permission denied' }
      return { code: 0, stdout: '', stderr: '' }
    }
    await assert.rejects(ensureSupervisorHome(dir, { git: run, fs: nodeHomeFs }), /Permission denied/)
  })
})

describe('ensureSupervisorHome with real git', { skip: !hasGit }, () => {
  const log = (dir: string): string[] => git(dir, 'log', '--reverse', '--format=%s').split('\n')

  it('makes the README-only first commit and a second commit with everything else, on main', async () => {
    const dir = path.join(tempDir(), 'sv')
    const res = await ensureSupervisorHome(dir, io)
    assert.equal(res.initialised, true)
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '2')
    const [first, second] = git(dir, 'rev-list', '--reverse', 'HEAD').split('\n')
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', first).split('\n'), ['README.md'])
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', second).split('\n').sort(), [
      '.claude/settings.json',
      '.gitignore',
      'prompts/.gitkeep'
    ])
    assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main', 'no other branch')
    assert.equal(git(dir, 'status', '--porcelain'), '', 'nothing left over')
  })

  it('writes the generic settings, the ignore file, the local skeleton and the prompts folder', async () => {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    assert.equal(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), fs.readFileSync(FIXTURE, 'utf8'))
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8')), {})
    assert.ok(fs.statSync(path.join(dir, 'prompts')).isDirectory())
    assert.deepEqual(fs.readdirSync(path.join(dir, 'prompts')), ['.gitkeep'], 'no prompt file is written')
    const readme = fs.readFileSync(path.join(dir, 'README.md'), 'utf8')
    for (const word of ['Mentat', 'settings.local.json', 'prompts/', '.claude/settings.json']) assert.ok(readme.includes(word), word)
    assert.equal(/forgejo|sup-forgejo|\/home\//i.test(readme), false)
  })

  it('commits as the neutral identity, whatever the user’s git configuration says', async () => {
    const dir = path.join(tempDir(), 'sv')
    const fakeHome = tempDir('mentat-svhome-cfg-')
    fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[user]\n\tname = Someone Else\n\temail = else@example.com\n[commit]\n\tgpgsign = true\n')
    const saved = { HOME: process.env.HOME, GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME, GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL }
    process.env.HOME = fakeHome
    process.env.GIT_AUTHOR_NAME = 'Env Author'
    process.env.GIT_COMMITTER_EMAIL = 'env@example.com'
    try {
      await ensureSupervisorHome(dir, io)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    assert.equal(git(dir, 'log', '--format=%an <%ae>|%cn <%ce>').split('\n').every((l) => l === 'Mentat <mentat@localhost>|Mentat <mentat@localhost>'), true)
    assert.equal(fs.existsSync(path.join(fakeHome, '.gitconfig')), true)
    assert.match(fs.readFileSync(path.join(fakeHome, '.gitconfig'), 'utf8'), /Someone Else/, 'the user config is untouched')
  })

  it('keeps .claude/settings.local.json out of git', async () => {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    assert.equal(git(dir, 'check-ignore', '.claude/settings.local.json'), '.claude/settings.local.json')
    assert.equal(git(dir, 'ls-files').split('\n').includes('.claude/settings.local.json'), false)
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\.claude\/settings\.local\.json$/m)
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^__pycache__\/$/m)
  })

  it('is idempotent: a second run changes nothing and adds no commit', async () => {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    const head = git(dir, 'rev-parse', 'HEAD')
    const res = await ensureSupervisorHome(dir, io)
    assert.deepEqual(res.created, [])
    assert.equal(res.initialised, false)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '2')
    assert.equal(git(dir, 'status', '--porcelain'), '')
  })

  it('leaves the history of an existing repository alone and creates only missing files, uncommitted', async () => {
    const dir = tempDir()
    git(dir, 'init', '--initial-branch=main')
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'mine\n')
    fs.writeFileSync(path.join(dir, 'README.md'), 'my own readme\n')
    git(dir, 'add', '--', 'mine.txt', 'README.md')
    git(dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '-m', 'my work')
    const head = git(dir, 'rev-parse', 'HEAD')
    fs.mkdirSync(path.join(dir, '.claude'))
    fs.writeFileSync(path.join(dir, '.claude/settings.json'), '{"mine":true}\n')

    const res = await ensureSupervisorHome(dir, io)

    assert.equal(res.initialised, false)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head, 'no commit, no history change')
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1')
    assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'my own readme\n')
    assert.equal(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), '{"mine":true}\n')
    assert.deepEqual([...res.created].sort(), ['.claude/settings.local.json', '.gitignore', 'prompts/.gitkeep'])
    assert.match(git(dir, 'status', '--porcelain'), /\.gitignore/)
  })

  it('in a folder with files that is not a repository: inits, never overwrites, commits only what it created', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'README.md'), 'my own readme\n')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'notes\n')
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n')

    const res = await ensureSupervisorHome(dir, io)

    assert.equal(res.initialised, true)
    assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'my own readme\n')
    assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'node_modules/\n')
    // Only one commit: the README existed, so there is no README-only commit, and the plugin's own files follow.
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1')
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['.claude/settings.json', 'prompts/.gitkeep'])
    assert.match(git(dir, 'status', '--porcelain'), /\?\? notes\.txt/, 'a file that was already there stays untouched and uncommitted')
  })

  it('does not run twice at the same time through a serial queue', async () => {
    const dir = path.join(tempDir(), 'sv')
    const queue = createSerialQueue()
    const results = await Promise.all([queue(() => ensureSupervisorHome(dir, io)), queue(() => ensureSupervisorHome(dir, io))])
    assert.equal(results[0].initialised, true)
    assert.equal(results[1].initialised, false)
    assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '2')
    assert.deepEqual(log(dir).length, 2)
  })
})

describe('commitSupervisorHome', { skip: !hasGit }, () => {
  async function homeRepo(): Promise<string> {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    return dir
  }

  it('commits changed and new files, with the message, as the neutral identity', async () => {
    const dir = await homeRepo()
    fs.mkdirSync(path.join(dir, 'prompts/proposals'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'prompts/proposals/p1.md'), 'a proposal\n')
    fs.writeFileSync(path.join(dir, 'README.md'), 'edited\n')
    const res = await commitSupervisorHome(dir, 'chore: supervisor self-review after check #7', io)
    assert.equal(res.committed, true)
    assert.equal(git(dir, 'log', '-1', '--format=%s|%an|%ae'), 'chore: supervisor self-review after check #7|Mentat|mentat@localhost')
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['README.md', 'prompts/proposals/p1.md'])
    assert.equal(git(dir, 'status', '--porcelain'), '')
  })

  it('makes no commit when the tree is clean', async () => {
    const dir = await homeRepo()
    const head = git(dir, 'rev-parse', 'HEAD')
    const res = await commitSupervisorHome(dir, 'chore: nothing', io)
    assert.equal(res.committed, false)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
  })

  it('a change only in the ignored local settings is not dirty, and the local settings never enter a commit', async () => {
    const dir = await homeRepo()
    fs.writeFileSync(path.join(dir, '.claude/settings.local.json'), '{"permissions":{"allow":["Bash(x:*)"]}}\n')
    assert.equal((await commitSupervisorHome(dir, 'chore: x', io)).committed, false)
    // Even when the ignore rule is gone, the local settings stay out.
    fs.writeFileSync(path.join(dir, '.gitignore'), '')
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    assert.equal((await commitSupervisorHome(dir, 'chore: y', io)).committed, true)
    assert.equal(git(dir, 'ls-files').split('\n').includes('.claude/settings.local.json'), false)
  })

  it('with `only`, stages just that folder and leaves the rest of the repository alone', async () => {
    const dir = await homeRepo()
    fs.writeFileSync(path.join(dir, 'notes-with-secrets.txt'), 'x\n')
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    const res = await commitSupervisorHome(dir, 'chore: scoped', io, { only: [path.join(dir, 'prompts')] })
    assert.equal(res.committed, true)
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['prompts/new.md'])
    assert.match(git(dir, 'status', '--porcelain'), /notes-with-secrets\.txt/)
  })

  it('with `only`, a file already staged outside the folder stays staged and uncommitted', async () => {
    const dir = await homeRepo()
    fs.writeFileSync(path.join(dir, 'staged-notes.txt'), 'x\n')
    git(dir, 'add', 'staged-notes.txt')
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    assert.equal((await commitSupervisorHome(dir, 'chore: scoped', io, { only: [path.join(dir, 'prompts')] })).committed, true)
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['prompts/new.md'])
    assert.match(git(dir, 'status', '--porcelain'), /A\s+staged-notes\.txt/)
    // Nothing in the folder changed: nothing to commit, although the index is not empty.
    assert.equal((await commitSupervisorHome(dir, 'chore: again', io, { only: [path.join(dir, 'prompts')] })).committed, false)
  })

  it('commits nothing when git resolves to a parent repository (an incomplete .git)', async () => {
    const parent = tempDir()
    git(parent, 'init', '-q')
    const dir = path.join(parent, 'sv')
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x\n')
    const res = await commitSupervisorHome(dir, 'chore: nope', io)
    assert.equal(res.committed, false)
    assert.match(git(parent, 'status', '--porcelain'), /\?\? sv\//)
    assert.equal(git(parent, 'diff', '--cached', '--name-only'), '')
  })

  it('ignores GIT_DIR and the repository-local hooks of the environment it runs in', async () => {
    const dir = await homeRepo()
    const other = tempDir()
    git(other, 'init', '-q')
    fs.writeFileSync(path.join(dir, 'prompts/e.md'), 'x\n')
    const marker = path.join(tempDir(), 'hook-ran')
    fs.writeFileSync(path.join(dir, '.git/hooks/post-commit'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 })
    const saved = process.env.GIT_DIR
    process.env.GIT_DIR = path.join(other, '.git')
    try {
      assert.equal((await commitSupervisorHome(dir, 'chore: env', io)).committed, true)
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = saved
    }
    assert.equal(git(dir, 'log', '-1', '--format=%s'), 'chore: env')
    assert.equal(fs.existsSync(marker), false, 'no hook ran')
  })

  it('leaves out the paths it is told to exclude', async () => {
    const dir = await homeRepo()
    fs.mkdirSync(path.join(dir, 'state'))
    fs.writeFileSync(path.join(dir, 'state/prompt-approved.json'), '{}\n')
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    await commitSupervisorHome(dir, 'chore: z', io, { exclude: [path.join(dir, 'state')] })
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['prompts/new.md'])
  })

  it('does nothing in a folder that is not a repository, and never creates one', async () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a')
    const res = await commitSupervisorHome(dir, 'chore: a', io)
    assert.equal(res.committed, false)
    assert.equal(fs.existsSync(path.join(dir, '.git')), false)
  })

  it('does nothing on a detached HEAD, so work is not lost on no branch', async () => {
    const dir = await homeRepo()
    git(dir, 'checkout', '--detach')
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    const res = await commitSupervisorHome(dir, 'chore: d', io)
    assert.equal(res.committed, false)
    assert.match(res.reason ?? '', /branch/i)
  })

  it('creates no branch', async () => {
    const dir = await homeRepo()
    fs.writeFileSync(path.join(dir, 'prompts/new.md'), 'x\n')
    await commitSupervisorHome(dir, 'chore: e', io)
    assert.equal(git(dir, 'branch', '--format=%(refname:short)'), 'main')
  })
})

describe('registerSupervisorHome', () => {
  const rows = (...paths: string[]) => ({ repos: paths.map((p, i) => ({ id: `repo-${i}`, path: p, displayName: 'supervisor' })) })

  it('adds the folder as a git repo by path when no registered repo has that real path', async () => {
    const calls: string[][] = []
    const cli = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'repo' && args[1] === 'list') return rows('/somewhere/else/supervisor')
      return { repo: { id: 'new-id' } }
    }
    const res = await registerSupervisorHome('/real/home/.mentat/supervisor', cli, (p) => p)
    assert.deepEqual(res, { registered: true, id: 'new-id' })
    assert.deepEqual(calls[1], ['repo', 'add', '--path', '/real/home/.mentat/supervisor', '--kind', 'git', '--environment', 'local'])
  })

  it('matches by real path, not by name: a same-named repo elsewhere does not count', async () => {
    const cli = async (args: string[]) => (args[1] === 'list' ? rows('/other/supervisor') : { repo: { id: 'x' } })
    const res = await registerSupervisorHome('/mine/.mentat/supervisor', cli, (p) => p)
    assert.equal(res.registered, true)
  })

  it('does not add again when a repo is registered at the same real path, however it is spelled', async () => {
    const calls: string[][] = []
    const cli = async (args: string[]) => {
      calls.push(args)
      return rows('/link/supervisor')
    }
    const real = (p: string) => (p === '/link/supervisor' ? '/real/.mentat/supervisor' : p)
    const res = await registerSupervisorHome('/real/.mentat/supervisor', cli, real)
    assert.deepEqual(res, { registered: false, id: 'repo-0' })
    assert.equal(calls.length, 1, 'only the list call')
  })

  it('does not add blindly when the list cannot be read: it throws', async () => {
    const calls: string[][] = []
    const cli = async (args: string[]) => {
      calls.push(args)
      throw new Error('orca is not running')
    }
    await assert.rejects(registerSupervisorHome('/h/.mentat/supervisor', cli, (p) => p), /not running/)
    assert.equal(calls.some((a) => a[1] === 'add'), false)
  })

  it('does not add on an unexpected list answer', async () => {
    const calls: string[][] = []
    const cli = async (args: string[]) => {
      calls.push(args)
      return { nonsense: true }
    }
    await assert.rejects(registerSupervisorHome('/h/.mentat/supervisor', cli, (p) => p), /repo list/)
    assert.equal(calls.some((a) => a[1] === 'add'), false)
  })

  it('a second run after the first finds the repo it added', async () => {
    const registry: string[] = []
    const cli = async (args: string[]) => {
      if (args[1] === 'list') return rows(...registry)
      registry.push(args[args.indexOf('--path') + 1])
      return { repo: { id: 'r' } }
    }
    assert.equal((await registerSupervisorHome('/h/.mentat/supervisor', cli, (p) => p)).registered, true)
    assert.equal((await registerSupervisorHome('/h/.mentat/supervisor', cli, (p) => p)).registered, false)
    assert.equal(registry.length, 1)
  })
})

describe('findSupervisorHomeWorktree', () => {
  const wt = (p: string, extra: Record<string, unknown> = {}) => ({ path: p, isMainWorktree: true, ...extra })

  it('finds the main worktree whose real path is the supervisor home', () => {
    const found = findSupervisorHomeWorktree([wt('/a/other'), wt('/link/supervisor', { id: 'w' })], '/real/supervisor', (p) =>
      p === '/link/supervisor' ? '/real/supervisor' : p
    )
    assert.equal(found?.id, 'w')
  })

  it('ignores linked worktrees and same-named folders elsewhere', () => {
    assert.equal(findSupervisorHomeWorktree([wt('/x/supervisor'), wt('/real/supervisor', { isMainWorktree: false })], '/real/supervisor', (p) => p), undefined)
  })

  it('ignores malformed rows', () => {
    assert.equal(findSupervisorHomeWorktree([null, {}, { path: 5 }] as any, '/real/supervisor', (p) => p), undefined)
  })
})

describe('refreshSupervisorSettings', { skip: !hasGit }, () => {
  const SETTINGS = '.claude/settings.json'
  const LOCAL = '.claude/settings.local.json'
  // The profile the Mentat before check_complete shipped: one an older home really has committed.
  const STALE = fs.readFileSync(path.join(path.dirname(FIXTURE), 'supervisor-settings-before-check-complete.json'), 'utf8')
  const settingsOf = (dir: string): string => fs.readFileSync(path.join(dir, SETTINGS), 'utf8')

  /** A supervisor home made by an older Mentat: its committed settings are not the current profile. */
  async function staleHome(): Promise<string> {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    fs.writeFileSync(path.join(dir, SETTINGS), STALE)
    git(dir, 'add', '--', SETTINGS)
    git(dir, '-c', 'user.name=Old', '-c', 'user.email=old@example.com', 'commit', '-m', 'old profile')
    return dir
  }

  it('brings committed settings that differ from the profile up to date, and commits only that file as Mentat', async () => {
    const dir = await staleHome()
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine\n')
    const before = Number(git(dir, 'rev-list', '--count', 'HEAD'))

    const res = await refreshSupervisorSettings(dir, io)

    assert.equal(res.updated, true)
    assert.equal(settingsOf(dir), supervisorSettingsText())
    assert.equal(Number(git(dir, 'rev-list', '--count', 'HEAD')), before + 1)
    assert.deepEqual(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [SETTINGS])
    assert.equal(git(dir, 'log', '-1', '--format=%an <%ae>'), `${COMMIT_IDENTITY.name} <${COMMIT_IDENTITY.email}>`)
    assert.equal(git(dir, 'status', '--porcelain'), '?? notes.txt', 'nothing else staged or changed')
  })

  it('never touches the local settings file', async () => {
    const dir = await staleHome()
    const local = '{"permissions":{"allow":["Bash(site-tool:*)"]}}\n'
    fs.writeFileSync(path.join(dir, LOCAL), local)
    await refreshSupervisorSettings(dir, io)
    assert.equal(fs.readFileSync(path.join(dir, LOCAL), 'utf8'), local)
    assert.equal(git(dir, 'ls-files').split('\n').includes(LOCAL), false)
  })

  it('does nothing when the settings already are the profile', async () => {
    const dir = path.join(tempDir(), 'sv')
    await ensureSupervisorHome(dir, io)
    const head = git(dir, 'rev-parse', 'HEAD')
    const res = await refreshSupervisorSettings(dir, io)
    assert.deepEqual(res, { updated: false })
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
  })

  it('leaves settings with changes that are not committed alone, and says why', async () => {
    const dir = await staleHome()
    const edited = STALE.replace('python3', 'python3 --edited')
    fs.writeFileSync(path.join(dir, SETTINGS), edited)
    const head = git(dir, 'rev-parse', 'HEAD')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /not committed/)
    assert.equal(settingsOf(dir), edited)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
  })

  it('leaves settings that were never committed alone, and says why', async () => {
    const dir = tempDir()
    git(dir, 'init', '--initial-branch=main')
    fs.writeFileSync(path.join(dir, 'README.md'), 'mine\n')
    git(dir, 'add', '--', 'README.md')
    git(dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '-m', 'mine')
    fs.mkdirSync(path.join(dir, '.claude'))
    fs.writeFileSync(path.join(dir, SETTINGS), '{"mine":true}\n')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /not committed/)
    assert.equal(settingsOf(dir), '{"mine":true}\n')
  })

  it('leaves a staged edit alone even when the working copy matches HEAD (review round 1)', async () => {
    const dir = await staleHome()
    fs.writeFileSync(path.join(dir, SETTINGS), '{"staged":true}\n')
    git(dir, 'add', '--', SETTINGS)
    fs.writeFileSync(path.join(dir, SETTINGS), STALE)
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /not committed/)
    assert.equal(git(dir, 'show', `:${SETTINGS}`), '{"staged":true}')
  })

  it('leaves an edit hidden by skip-worktree alone (review round 1)', async () => {
    const dir = await staleHome()
    git(dir, 'update-index', '--skip-worktree', '--', SETTINGS)
    fs.writeFileSync(path.join(dir, SETTINGS), '{"hidden":true}\n')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.equal(settingsOf(dir), '{"hidden":true}\n')
  })

  it('does nothing while a merge is in progress (review round 1)', async () => {
    const dir = await staleHome()
    fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), `${git(dir, 'rev-parse', 'HEAD')}\n`)
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /merge/)
    assert.equal(settingsOf(dir), STALE)
  })

  it('changes nothing when the commit cannot be made or the branch moved, so a later start tries again (review rounds 1 and 3)', async () => {
    const dir = await staleHome()
    const head = git(dir, 'rev-parse', 'HEAD')
    const failing = (what: string): GitRunner => async (cwd, args, options) => (args.includes(what) ? { code: 1, stdout: '', stderr: `fatal: ${what} failed` } : nodeGit(cwd, args, options))
    await assert.rejects(refreshSupervisorSettings(dir, { git: failing('commit-tree'), fs: nodeHomeFs }), /commit-tree failed/)
    const moved = await refreshSupervisorSettings(dir, { git: failing('update-ref'), fs: nodeHomeFs })
    assert.equal(moved.updated, false)
    assert.match(String(moved.reason), /could not be moved .*update-ref failed/)
    assert.equal(settingsOf(dir), STALE)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(git(dir, 'status', '--porcelain'), '', 'nothing left staged or changed')
    assert.equal((await refreshSupervisorSettings(dir, io)).updated, true)
  })

  it('moves the branch back and keeps an edit saved while the branch moved (review rounds 3 and 5)', async () => {
    const dir = await staleHome()
    const head = git(dir, 'rev-parse', 'HEAD')
    const edited = '{"saved":"meanwhile"}\n'
    const racing: GitRunner = async (cwd, args, options) => {
      const res = await nodeGit(cwd, args, options)
      if (args.includes('update-ref') && !args.some((a) => a.startsWith('undo:'))) fs.writeFileSync(path.join(dir, SETTINGS), edited)
      return res
    }
    const res = await refreshSupervisorSettings(dir, { git: racing, fs: nodeHomeFs })
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /moved back/)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(settingsOf(dir), edited, 'the edit is kept')
  })

  it('refuses a file git would store differently: a clean filter or a line-ending attribute (review)', async () => {
    const dir = await staleHome()
    fs.writeFileSync(path.join(dir, '.gitattributes'), '.claude/settings.json filter=strip\n')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /attributes/)
    assert.equal(settingsOf(dir), STALE)
  })

  it('updates a file whose stat data alone changed (review)', async () => {
    const dir = await staleHome()
    const later = new Date(Date.now() + 5_000)
    fs.utimesSync(path.join(dir, SETTINGS), later, later)
    assert.equal((await refreshSupervisorSettings(dir, io)).updated, true)
    assert.equal(settingsOf(dir), supervisorSettingsText())
  })

  it('never blocks on a FIFO in place of the settings (review)', { skip: process.platform === 'win32' }, async () => {
    const dir = await staleHome()
    fs.rmSync(path.join(dir, SETTINGS))
    execFileSync('mkfifo', [path.join(dir, SETTINGS)])
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /not a regular file/)
  })

  it('keeps every other name of the tree byte for byte, also one that is not UTF-8, and leaves other staged work alone (review round 4)', { skip: process.platform !== 'linux' }, async () => {
    const dir = await staleHome()
    const odd = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]) // "caf\xe9.txt" in Latin-1
    fs.writeFileSync(Buffer.concat([Buffer.from(dir + path.sep), odd]), 'x\n')
    execFileSync('git', ['add', '--', '.'], { cwd: dir, env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull } })
    git(dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '-m', 'odd name')
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'mine\n')
    git(dir, 'add', '--', 'staged.txt')
    const names = (rev: string): Buffer => execFileSync('git', ['ls-tree', '-z', '--name-only', rev], { cwd: dir })
    const before = names('HEAD')
    assert.equal((await refreshSupervisorSettings(dir, io)).updated, true)
    assert.deepEqual(names('HEAD'), before)
    assert.equal(git(dir, 'status', '--porcelain'), 'A  staged.txt')
  })

  it('replaces only a profile an earlier Mentat shipped: committed owner content is left, with the reason (review)', async () => {
    assert.ok(KNOWN_PROFILE_BLOBS.includes(git(path.dirname(FIXTURE), 'hash-object', 'supervisor-settings-before-check-complete.json')))
    const dir = await staleHome()
    const mine = STALE.replace('"Bash(awk:*)",', '"Bash(awk:*)",\n      "Bash(gh api:*)",')
    assert.notEqual(mine, STALE)
    fs.writeFileSync(path.join(dir, SETTINGS), mine)
    git(dir, 'add', '--', SETTINGS)
    git(dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', 'commit', '-m', 'my deny rule')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /no earlier Mentat shipped/)
    assert.equal(settingsOf(dir), mine)
    assert.equal(git(dir, 'log', '-1', '--format=%s'), 'my deny rule')
  })

  it('accepts -text and never writes CRLF, whatever core.autocrlf says (review)', async () => {
    const dir = await staleHome()
    fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), '.claude/settings.json -text\n')
    git(dir, 'config', 'core.autocrlf', 'true')
    assert.equal((await refreshSupervisorSettings(dir, io)).updated, true)
    assert.equal(settingsOf(dir), supervisorSettingsText())
  })

  it('moves the branch back when a git call fails after it moved (review)', async () => {
    const dir = await staleHome()
    const head = git(dir, 'rev-parse', 'HEAD')
    const rejecting: GitRunner = async (cwd, args, options) => {
      if (args.includes('read-tree') && !args.includes('-n') && args.includes('-u')) throw Object.assign(new Error('git timed out'), { code: 'ETIMEDOUT' })
      return nodeGit(cwd, args, options)
    }
    const res = await refreshSupervisorSettings(dir, { git: rejecting, fs: nodeHomeFs })
    assert.equal(res.updated, false)
    assert.match(String(res.reason), /timed out.*moved back/)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(settingsOf(dir), STALE)
  })

  it('keeps a checkout that finished before git failed to answer (review round 3)', async () => {
    const dir = await staleHome()
    const late: GitRunner = async (cwd, args, options) => {
      const res = await nodeGit(cwd, args, options)
      if (args.includes('read-tree') && !args.includes('-n') && args.includes('-u')) throw Object.assign(new Error('git timed out'), { code: 'ETIMEDOUT' })
      return res
    }
    assert.equal((await refreshSupervisorSettings(dir, { git: late, fs: nodeHomeFs })).updated, true)
    assert.equal(settingsOf(dir), supervisorSettingsText())
    assert.equal(git(dir, 'show', `HEAD:${SETTINGS}`) + '\n', supervisorSettingsText())
    assert.equal(git(dir, 'status', '--porcelain'), '')
  })

  it('knows an earlier profile in a sha256 repository (review round 3)', async () => {
    const dir = path.join(tempDir(), 'sv')
    fs.mkdirSync(dir)
    git(dir, 'init', '-q', '--object-format=sha256', '--initial-branch=main')
    fs.mkdirSync(path.join(dir, '.claude'))
    fs.writeFileSync(path.join(dir, SETTINGS), STALE)
    git(dir, 'add', '--', SETTINGS)
    git(dir, '-c', 'user.name=Old', '-c', 'user.email=old@example.com', 'commit', '-q', '-m', 'old profile')
    assert.equal((await refreshSupervisorSettings(dir, io)).updated, true)
    assert.equal(settingsOf(dir), supervisorSettingsText())
  })

  it('stages nothing when the file is saved before the index is refreshed (review)', async () => {
    const dir = await staleHome()
    const edited = '{"saved":"before refresh"}\n'
    const racing: GitRunner = async (cwd, args, options) => {
      if (args.includes('update-index') && args.includes('--refresh')) fs.writeFileSync(path.join(dir, SETTINGS), edited)
      return nodeGit(cwd, args, options)
    }
    const res = await refreshSupervisorSettings(dir, { git: racing, fs: nodeHomeFs })
    assert.equal(res.updated, false)
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '', 'the edit is not staged')
    assert.equal(settingsOf(dir), edited)
  })

  it('does nothing outside a repository or on a detached HEAD', async () => {
    const plain = tempDir()
    assert.equal((await refreshSupervisorSettings(plain, io)).updated, false)
    assert.equal(fs.existsSync(path.join(plain, SETTINGS)), false)
    const dir = await staleHome()
    git(dir, 'checkout', '-q', '--detach')
    const res = await refreshSupervisorSettings(dir, io)
    assert.equal(res.updated, false)
    assert.equal(settingsOf(dir), STALE)
  })
})

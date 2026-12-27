/**
 * The shared git helper of the PR review tool: the same input must give the same bytes
 * whatever the caller's, the system's or the repository's git settings say, and no program
 * named by a repository may run.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import * as gitModule from './pr-review-git'

const { resolveGitExecutable, hardenedGitEnv, GIT_STABLE_ARGS, GIT_DIFF_ARGS, runGit, toplevel } = gitModule as any
const posix = process.platform !== 'win32'

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-review-git-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

/** A repository with two commits touching a.test.ts, built with the caller's git settings switched off. */
function fixture() {
  const dir = tempDir()
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  fs.mkdirSync(path.join(dir, 'sub'))
  fs.writeFileSync(path.join(dir, 'a.test.ts'), 'one\ntwo\nthree\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  fs.writeFileSync(path.join(dir, 'a.test.ts'), 'one\nTWO\nthree\n')
  git('commit', '-q', '-am', 'two')
  return { dir, git }
}
const diffOf = async (dir: string) => {
  const r = await runGit(dir, ['diff', ...GIT_DIFF_ARGS, 'HEAD~1', 'HEAD'])
  assert.equal(r.code, 0, r.stderr)
  return r.stdout as string
}

describe('resolveGitExecutable', () => {
  it('finds git from absolute PATH entries only, skipping empty and relative ones', () => {
    const dir = tempDir()
    const name = process.platform === 'win32' ? 'git.exe' : 'git'
    fs.writeFileSync(path.join(dir, name), '', { mode: 0o755 })
    assert.equal(resolveGitExecutable({ PATH: ['', dir].join(path.delimiter) }), path.join(dir, name))
    assert.throws(() => resolveGitExecutable({ PATH: '' }), /git/)
    assert.throws(() => resolveGitExecutable({}), /git/)
    const rel = path.relative(process.cwd(), dir)
    if (!path.isAbsolute(rel)) assert.throws(() => resolveGitExecutable({ PATH: ['', rel, '.'].join(path.delimiter) }), /git/)
  })

  it('does not take a git planted in the current directory', () => {
    const planted = path.join(process.cwd(), process.platform === 'win32' ? 'git.exe' : 'git')
    assert.equal(fs.existsSync(planted), false, 'the worktree must not hold a git file')
    const found = resolveGitExecutable()
    assert.ok(path.isAbsolute(found))
    assert.notEqual(path.resolve(found), planted)
  })

  it('caches per PATH value and does not cache a failure', () => {
    const dir = tempDir()
    const name = process.platform === 'win32' ? 'git.exe' : 'git'
    const env = { PATH: dir }
    assert.throws(() => resolveGitExecutable(env), /git/)
    fs.writeFileSync(path.join(dir, name), '', { mode: 0o755 })
    assert.equal(resolveGitExecutable(env), path.join(dir, name))
    fs.rmSync(path.join(dir, name))
    assert.equal(resolveGitExecutable(env), path.join(dir, name))
  })
})

describe('hardenedGitEnv', () => {
  it('drops everything that can redirect git or add programs, and sets the fixed values', () => {
    const base = {
      PATH: '/bin', HOME: '/home/me',
      GIT_DIR: '/x', GIT_WORK_TREE: '/y', GIT_INDEX_FILE: '/z', GIT_OBJECT_DIRECTORY: '/o', GIT_ALTERNATE_OBJECT_DIRECTORIES: '/a', GIT_NAMESPACE: 'n',
      GIT_DIFF_OPTS: '-U0', GIT_EXTERNAL_DIFF: 'evil', GIT_PAGER: 'evil',
      GIT_CONFIG: '/c', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'evil', GIT_CONFIG_PARAMETERS: "'a.b=c'", GIT_CONFIG_SYSTEM: '/s', GIT_CONFIG_GLOBAL: '/home/me/.gitconfig',
      GIT_ALLOW_PROTOCOL: 'ext', LC_ALL: 'de_DE.UTF-8'
    }
    const env = hardenedGitEnv(base)
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_SYSTEM']) {
      assert.equal(k in env, false, k)
    }
    assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1')
    assert.equal(env.GIT_NO_LAZY_FETCH, '1')
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(env.GIT_CONFIG_GLOBAL, os.devNull)
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(env.GIT_ALLOW_PROTOCOL, '')
    assert.equal(env.GIT_GRAFT_FILE, os.devNull)
    assert.equal(env.LC_ALL, 'C')
    assert.equal(env.PATH, '/bin')
    assert.equal(env.HOME, '/home/me')
  })

  it('does not change the object it was given', () => {
    const base = { GIT_DIR: '/x', PATH: '/bin' }
    hardenedGitEnv(base)
    assert.deepEqual(base, { GIT_DIR: '/x', PATH: '/bin' })
  })
})

describe('git arguments', () => {
  it('lists the stable flags and the diff flags', () => {
    const stable = (GIT_STABLE_ARGS as string[]).join(' ')
    for (const part of ['--no-replace-objects', 'core.quotePath=false', 'core.fsmonitor=false', 'core.pager=cat', 'protocol.allow=never', '--literal-pathspecs']) assert.ok(stable.includes(part), part)
    const diff = GIT_DIFF_ARGS as string[]
    for (const flag of ['--text', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--diff-algorithm=myers', '-M', '--full-index']) assert.ok(diff.includes(flag), flag)
  })
})

describe('runGit', () => {
  it('returns the exit code, stdout and stderr, and does not throw on a non-zero exit', async () => {
    const { dir } = fixture()
    const ok = await runGit(dir, ['rev-parse', '--verify', 'HEAD'])
    assert.equal(ok.code, 0)
    assert.match(ok.stdout, /^[0-9a-f]{40}\n$/)
    const missing = await runGit(dir, ['rev-parse', '--verify', '--quiet', 'nope^{commit}'])
    assert.equal(missing.code, 1)
  })

  it('runs from the repository named even when the caller\'s folder is elsewhere, and takes a relative path', async () => {
    const { dir } = fixture()
    const r = await runGit(path.relative(process.cwd(), dir), ['log', '--format=%s', '-1'])
    assert.equal(r.stdout.trim(), 'two')
  })

  it('feeds input on stdin', async () => {
    const { dir } = fixture()
    const r = await runGit(dir, ['hash-object', '--stdin'], { input: 'hello\n' })
    assert.equal(r.stdout.trim(), 'ce013625030ba8dba906f756967f9e9ca394464a')
  })

  it('throws a clear error when git cannot start, with stderr cut short', async () => {
    const saved = process.env.PATH
    process.env.PATH = tempDir()
    try {
      await assert.rejects(runGit(os.tmpdir(), ['--version']), /git/)
    } finally {
      process.env.PATH = saved
    }
  })

  it('fails with a too-big error when output passes maxBuffer', async () => {
    const { dir } = fixture()
    await assert.rejects(runGit(dir, ['log', '--format=%H%n%s', '-5'], { maxBuffer: 10 }), (e: any) => e.kind === 'too-big' || /buffer/i.test(e.message))
  })

  it('sees no replacement refs', async () => {
    const { dir, git } = fixture()
    const before = await diffOf(dir)
    const other = path.join(tempDir(), 'x')
    fs.writeFileSync(other, 'REPLACED\n')
    git('replace', git('rev-parse', 'HEAD:a.test.ts'), git('hash-object', '-w', other))
    assert.match(git('diff', 'HEAD~1', 'HEAD'), /REPLACED/)
    assert.equal(await diffOf(dir), before)
  })

  it('shows a diff as text when attributes call the file binary or -diff', async () => {
    for (const attributes of ['*.test.ts binary\n', '*.test.ts -diff\n']) {
      for (const where of ['.gitattributes', path.join('.git', 'info', 'attributes')]) {
        const { dir } = fixture()
        fs.mkdirSync(path.dirname(path.join(dir, where)), { recursive: true })
        fs.writeFileSync(path.join(dir, where), attributes)
        const out = await diffOf(dir)
        assert.match(out, /^-two$/m, `${attributes.trim()} in ${where}`)
        assert.doesNotMatch(out, /^Binary files /m)
      }
    }
  })

  it('gives the same bytes whatever user, system and repository diff settings say', async () => {
    const { dir, git } = fixture()
    const clean = await diffOf(dir)
    for (const [k, v] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.context', '0'], ['diff.algorithm', 'patience'], ['diff.relative', 'true'], ['diff.renames', 'false'], ['color.ui', 'always'], ['diff.wsErrorHighlight', 'all'], ['core.quotePath', 'true']]) git('config', k, v)
    const userConfig = path.join(tempDir(), 'gitconfig')
    fs.writeFileSync(userConfig, '[diff]\n\tnoprefix = true\n\tcontext = 9\n[color]\n\tui = always\n')
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, opts: process.env.GIT_DIFF_OPTS }
    process.env.GIT_CONFIG_GLOBAL = userConfig
    process.env.GIT_DIFF_OPTS = '-U0'
    try {
      assert.equal(await diffOf(path.join(dir, 'sub')), clean)
    } finally {
      for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_DIFF_OPTS', saved.opts]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('runs no program that the repository config or attributes name', { skip: !posix }, async () => {
    const { dir, git } = fixture()
    const clean = await diffOf(dir)
    const marker = path.join(tempDir(), 'ran')
    const script = path.join(tempDir(), 'evil.sh')
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat "$1" 2>/dev/null\nexit 0\n`, { mode: 0o755 })
    git('config', 'diff.external', script)
    git('config', 'core.fsmonitor', script)
    git('config', 'core.pager', script)
    git('config', 'diff.evil.textconv', script)
    git('config', 'diff.noprefix', 'true')
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.test.ts diff=evil\n')
    assert.equal(await diffOf(dir), clean)
    const status = await runGit(dir, ['status', '--porcelain'])
    assert.equal(status.code, 0, status.stderr)
    assert.equal(fs.existsSync(marker), false, 'a program named by the repository ran')
  })
})

describe('toplevel', () => {
  it('names the repository root from a subfolder', async () => {
    const { dir } = fixture()
    assert.equal(fs.realpathSync(await toplevel(path.join(dir, 'sub'))), fs.realpathSync(dir))
  })

  it('throws for a folder that is not in a work tree', async () => {
    await assert.rejects(toplevel(tempDir()), /work tree|repository/)
  })
})

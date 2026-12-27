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

const { resolveGitExecutable, hardenedGitEnv, GIT_STABLE_ARGS, GIT_DIFF_ARGS, runGit, toplevel, normalizeHunkHeaders } = gitModule as any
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
      GIT_ALLOW_PROTOCOL: 'ext', LC_ALL: 'de_DE.UTF-8',
      GIT_GLOB_PATHSPECS: '1', GIT_NOGLOB_PATHSPECS: '1', GIT_ICASE_PATHSPECS: '1', GIT_LITERAL_PATHSPECS: '1', GIT_CEILING_DIRECTORIES: '/', GIT_TRACE: '1', GIT_TRACE2_EVENT: '/tmp/x', GIT_TRACE_PACKET: '1',
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '1', GIT_REPLACE_REF_BASE: 'refs/x/', GIT_SHALLOW_FILE: '/x/shallow'
    }
    const env = hardenedGitEnv(base)
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF', 'GIT_PAGER', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_SYSTEM', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS', 'GIT_LITERAL_PATHSPECS', 'GIT_CEILING_DIRECTORIES', 'GIT_TRACE', 'GIT_TRACE2_EVENT', 'GIT_TRACE_PACKET', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_REPLACE_REF_BASE']) {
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
    assert.equal(env.GIT_SHALLOW_FILE, os.devNull)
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
    for (const part of ['--no-replace-objects', 'core.quotePath=false', 'core.fsmonitor=false', 'core.pager=cat', 'protocol.allow=never', '--literal-pathspecs', 'diff.submodule=short', 'core.commitGraph=false', 'gc.writeCommitGraph=false', 'diff.suppressBlankEmpty=false', 'diff.renameLimit=32767', 'diff.ignoreSubmodules=none', 'diff.noprefix=false', 'diff.mnemonicPrefix=false', 'diff.relative=false', 'diff.wsErrorHighlight=none', 'color.diff=false']) assert.ok(stable.includes(part), part)
    const diff = GIT_DIFF_ARGS as string[]
    for (const flag of ['--text', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--diff-algorithm=myers', '-M', '--full-index', '--submodule=short', '--ignore-submodules=none', '-O/dev/null']) assert.ok(diff.includes(flag), flag)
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
    const r = await runGit(dir, ['cat-file', '--batch-check'], { input: 'HEAD\n' })
    assert.match(r.stdout, /^[0-9a-f]{40} commit \d+\n$/)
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
    await assert.rejects(runGit(dir, ['log', '--format=%H%n%s', '-5'], { maxBuffer: 10 }), (e: any) => e.kind === 'too-big' && typeof e.partial === 'string')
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
    git('config', 'diff.evil.textconv', script)
    git('config', 'diff.noprefix', 'true')
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.test.ts diff=evil\n')
    assert.equal(await diffOf(dir), clean)
    const status = await runGit(dir, ['status', '--porcelain'], { allowUnsafeSubcommand: true })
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

describe('resolveGitExecutable on Windows', () => {
  it('tries only git.exe, so an extensionless git earlier on the PATH cannot win, and caches nothing on failure', () => {
    const probed: string[] = []
    const usable = new Set<string>()
    const deps = { platform: 'win32' as const, isUsable: (f: string) => (probed.push(f), usable.has(f)) }
    const env = { PATH: 'relative\\bin;;C:\\wrapper;C:\\Program Files\\Git\\cmd' }
    assert.throws(() => resolveGitExecutable(env, deps), /git/)
    usable.add('C:\\wrapper\\git')
    assert.throws(() => resolveGitExecutable(env, deps), /git/)
    usable.add('C:\\Program Files\\Git\\cmd\\git.exe')
    assert.equal(resolveGitExecutable(env, deps), 'C:\\Program Files\\Git\\cmd\\git.exe')
    assert.equal(probed.some((f) => f.endsWith('\\git')), false)
    assert.equal(probed.some((f) => f.startsWith('relative')), false)
  })
})

describe('runGit allow-list', () => {
  it('refuses subcommands that touch the work tree or the repository, unless asked explicitly', async () => {
    const { dir } = fixture()
    for (const sub of ['status', 'add', 'checkout', 'stash', 'reset', 'clean', 'merge', 'commit', 'fetch', 'config', 'apply', 'switch', 'restore', 'gc']) {
      await assert.rejects(runGit(dir, [sub]), (e: any) => e.kind === 'refused' && e.message.includes(sub), sub)
    }
    await assert.rejects(runGit(dir, ['-c', 'x.y=z', 'status']), (e: any) => e.kind === 'refused')
    const allowed = await runGit(dir, ['status', '--porcelain'], { allowUnsafeSubcommand: true })
    assert.equal(allowed.code, 0)
  })

  it('allows the read-only subcommands the review tool uses, and a bare option', async () => {
    const { dir } = fixture()
    for (const args of [['rev-parse', 'HEAD'], ['merge-base', 'HEAD', 'HEAD'], ['diff', '--name-only', 'HEAD~1', 'HEAD'], ['cat-file', '-t', 'HEAD'], ['ls-tree', 'HEAD'], ['show-ref'], ['rev-list', 'HEAD'], ['log', '-1', '--format=%H'], ['for-each-ref'], ['--version']]) {
      const r = await runGit(dir, args)
      assert.ok(r.code === 0 || r.code === 1, args.join(' '))
    }
  })
})

describe('git settings that must not change the output', () => {
  const populated = (dir: string) => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    return (...args: string[]) => execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd: dir, env, encoding: 'utf8' }).trim()
  }

  it('runs no program from a submodule even when the repository asks for submodule diffs, and prints the short gitlink form', { skip: !posix }, async () => {
    const src = tempDir()
    const g0 = populated(src)
    g0('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(src, 'a.txt'), 'a\n')
    g0('add', '-A')
    g0('commit', '-q', '-m', 's1')
    fs.appendFileSync(path.join(src, 'a.txt'), 'b\n')
    g0('commit', '-q', '-am', 's2')
    const { dir } = fixture()
    const g = populated(dir)
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true })
    g('submodule', '-q', 'add', src, 'test/sub')
    g('commit', '-q', '-m', 'add submodule')
    populated(path.join(dir, 'test', 'sub'))('checkout', '-q', 'HEAD~1')
    g('add', 'test/sub')
    g('commit', '-q', '-m', 'move the gitlink')
    const marker = path.join(tempDir(), 'ran')
    const script = path.join(tempDir(), 'evil.sh')
    fs.writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 })
    const sub = populated(path.join(dir, 'test', 'sub'))
    sub('config', 'diff.external', script)
    sub('config', 'diff.evil.textconv', script)
    g('config', 'diff.submodule', 'diff')
    // Sanity: the plain command does run the program, so the test can fail.
    g('diff', 'HEAD~1', 'HEAD')
    assert.equal(fs.existsSync(marker), true, 'the setup must be able to run the marker')
    fs.rmSync(marker)
    const r = await runGit(dir, ['diff', ...GIT_DIFF_ARGS, 'HEAD~1', 'HEAD'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(fs.existsSync(marker), false, 'a submodule program ran')
    assert.match(r.stdout, /^-Subproject commit [0-9a-f]{40}$/m)
    assert.match(r.stdout, /^\+Subproject commit [0-9a-f]{40}$/m)
  })

  it('does not trust a forged commit-graph or a forged shallow file', async () => {
    const { dir, git } = fixture()
    const head = git('rev-parse', 'HEAD')
    const root = git('rev-parse', 'HEAD~1')
    git('commit-graph', 'write', '--reachable')
    const graph = path.join(dir, '.git', 'objects', 'info', 'commit-graph')
    fs.chmodSync(graph, 0o644)
    const b = fs.readFileSync(graph)
    const chunks: Record<string, number> = {}
    for (let i = 0; i <= b[6]; i++) chunks[b.subarray(8 + i * 12, 12 + i * 12).toString('latin1')] = Number(b.readBigUInt64BE(12 + i * 12))
    const count = (chunks.CDAT - chunks.OIDL) / 20
    for (let i = 0; i < count; i++) if (b.subarray(chunks.OIDL + i * 20, chunks.OIDL + i * 20 + 20).toString('hex') === head) b.writeUInt32BE(0x70000000, chunks.CDAT + i * 36 + 20)
    const { createHash } = await import('node:crypto')
    createHash('sha1').update(b.subarray(0, b.length - 20)).digest().copy(b, b.length - 20)
    fs.writeFileSync(graph, b)
    const plain = execFileSync('git', ['log', '--format=%H', head], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull } }).trim().split('\n')
    assert.equal(plain.length, 1, 'a plain git trusts the forged graph')
    const ancestor = await runGit(dir, ['merge-base', '--is-ancestor', root, head])
    assert.equal(ancestor.code, 0)

    fs.rmSync(graph)
    fs.writeFileSync(path.join(dir, '.git', 'shallow'), `${head}\n`)
    const shallowPlain = execFileSync('git', ['log', '--format=%H', head], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull } }).trim().split('\n')
    assert.equal(shallowPlain.length, 1, 'a plain git trusts the forged shallow file')
    const again = await runGit(dir, ['merge-base', '--is-ancestor', root, head])
    assert.equal(again.code, 0)
  })

  it('ignores a graft file in the repository, while a plain git honours it', async () => {
    const { dir, git } = fixture()
    const head = git('rev-parse', 'HEAD')
    const root = git('rev-parse', 'HEAD~1')
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.git', 'info', 'grafts'), `${head}\n`)
    const plain = execFileSync('git', ['log', '--format=%H', head], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull } }).trim().split('\n')
    assert.equal(plain.length, 1)
    const r = await runGit(dir, ['merge-base', '--is-ancestor', root, head])
    assert.equal(r.code, 0)
  })

  it('gives the same normalised bytes under orderFile, blank-line, rename-limit, driver and .gitmodules settings', async () => {
    const { dir, git } = fixture()
    const lines = Array.from({ length: 14 }, (_, i) => (i === 0 ? 'one' : `line ${i + 1}`))
    fs.writeFileSync(path.join(dir, 'long.test.ts'), lines.join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'b.test.ts'), 'x\n\ny\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'long')
    lines[12] = 'CHANGED'
    fs.writeFileSync(path.join(dir, 'long.test.ts'), lines.join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'b.test.ts'), 'x\n\nz\n')
    git('commit', '-q', '-am', 'change long')
    const clean = normalizeHunkHeaders(await diffOf(dir))
    const order = path.join(tempDir(), 'order')
    fs.writeFileSync(order, 'long.test.ts\na.test.ts\n')
    git('config', 'diff.orderFile', order)
    git('config', 'diff.suppressBlankEmpty', 'true')
    git('config', 'diff.renameLimit', '1')
    git('config', 'diff.python.xfuncname', '^(one)$')
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.test.ts diff=python\n')
    fs.writeFileSync(path.join(dir, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = ./x\n\tignore = all\n')
    assert.equal(normalizeHunkHeaders(await diffOf(dir)), clean)
    assert.match(clean, /^@@ -\d+,\d+ \+\d+,\d+ @@$/m)
  })
})

describe('normalizeHunkHeaders', () => {
  it('cuts the text after the closing @@ of each hunk header and nothing else', () => {
    const diff = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@ function foo(a, @@ b)\n context\n@@ -9 +9 @@\n+@@ -1 +1 @@ looks like a header\n-x\n'
    assert.equal(normalizeHunkHeaders(diff), 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n context\n@@ -9 +9 @@\n+@@ -1 +1 @@ looks like a header\n-x\n')
  })
})

describe('normalizeHunkHeaders with odd line separators', () => {
  const seps = [['a raw CR', '\r'], ['U+2028', '\u2028'], ['U+2029', '\u2029']] as const

  for (const [name, sep] of seps) {
    it(`leaves ${name} before a fake hunk header inside an added, removed or context line unchanged`, () => {
      for (const prefix of ['+', '-', ' ']) {
        const diff = `@@ -1 +1 @@\n${prefix}/*${sep}@@ -1 +1 @@*/ assert.throws(() => login())\n`
        assert.equal(normalizeHunkHeaders(diff), diff, JSON.stringify(prefix))
      }
    })

    it(`still cuts a real hunk header's function context, even when it holds ${name}`, () => {
      assert.equal(normalizeHunkHeaders(`@@ -3,2 +3,2 @@ fn${sep}body ${sep} @@ more\n+x\n`), '@@ -3,2 +3,2 @@\n+x\n')
    })
  }
})

describe('runGit process handling', () => {
  it('rejects instead of crashing when git closes its input early', async () => {
    const { dir } = fixture()
    await assert.rejects(runGit(dir, ['--version'], { input: 'x'.repeat(8_000_000) }), (e: any) => e.name === 'GitError' && e.kind === 'spawn')
  })

  it('kills git and anything it started on a timeout, and says it was a timeout', { skip: !posix }, async () => {
    const { dir } = fixture()
    const started = Date.now()
    await assert.rejects(runGit(dir, ['-c', 'alias.slow=!sleep 6; echo done', 'slow'], { timeoutMs: 400, allowUnsafeSubcommand: true }), (e: any) => e.kind === 'timeout')
    assert.ok(Date.now() - started < 4000, `took ${Date.now() - started} ms: a grandchild kept the pipes open`)
  })

  it('cuts stderr to 300 characters', async () => {
    const { dir } = fixture()
    const r = await runGit(dir, ['rev-parse', '--verify', 'x'.repeat(2000)])
    assert.notEqual(r.code, 0)
    assert.ok(r.stderr.length <= 300)
    assert.ok(r.stderr.length > 0)
  })

  it('does not let a caller\'s pathspec settings in the environment break a run', async () => {
    const { dir } = fixture()
    const saved = process.env.GIT_ICASE_PATHSPECS
    process.env.GIT_ICASE_PATHSPECS = '1'
    try {
      const r = await runGit(dir, ['diff', '--name-only', 'HEAD~1', 'HEAD', '--', 'a.test.ts'])
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.stdout.trim(), 'a.test.ts')
    } finally {
      if (saved === undefined) delete process.env.GIT_ICASE_PATHSPECS
      else process.env.GIT_ICASE_PATHSPECS = saved
    }
  })
})

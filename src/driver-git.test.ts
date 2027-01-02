import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { GIT_MAX_CONCURRENT, GIT_MAX_OUTPUT_BYTES, buildGitArgs, buildGitEnv, collectGitFact, createGitRunner, gitEnvironment, gitFactProblem, nodeGitRunner, parseRemoteUrl, parseStatusV2, type GitExec, type GitRunner } from './driver-git'
import { runDriverPass } from './driver-runner'
import { FakeWorld, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const OID = 'a'.repeat(40)
/** As `git status -z` prints it: every line and every old name ends in a NUL. */
const z = (...lines: string[]): string => lines.map((l) => `${l}\0`).join('')
const header = (...extra: string[]): string => z(`# branch.oid ${OID}`, '# branch.head fix-x', ...extra)
const CHANGED = `1 .M N... 100644 100644 100644 ${OID} ${OID} src/a.ts`
const RENAMED = `2 R. N... 100644 100644 100644 ${OID} ${OID} R100 new.ts\0old.ts`
const UNMERGED = `u UU N... 100644 100644 100644 100644 ${OID} ${OID} ${OID} c.ts`

describe('parseStatusV2', () => {
  const cases: Array<[string, string, Partial<ReturnType<typeof parseStatusV2>>]> = [
    ['clean, no upstream', header(), { branch: 'fix-x', detached: false, upstream: null, ahead: null, behind: null, dirty: 0, untracked: 0 }],
    ['ahead and behind', header('# branch.upstream origin/fix-x', '# branch.ab +2 -3'), { upstream: 'origin/fix-x', ahead: 2, behind: 3 }],
    ['an upstream that is gone', header('# branch.upstream origin/fix-x'), { upstream: 'origin/fix-x', ahead: null, behind: null }],
    ['dirty', header(CHANGED), { dirty: 1, untracked: 0 }],
    ['renamed and unmerged', header(RENAMED, UNMERGED), { dirty: 2 }],
    ['untracked and ignored', header('? new file.txt', '! dist/'), { dirty: 0, untracked: 1 }],
    ['detached', z(`# branch.oid ${OID}`, '# branch.head (detached)'), { branch: '', detached: true }],
    ['initial', z('# branch.oid (initial)', '# branch.head main', '? a'), { branch: 'main', detached: false, untracked: 1 }],
    ['an old name that looks like an entry', header(RENAMED.replace('old.ts', '? old.ts'), RENAMED.replace('old.ts', CHANGED)), { dirty: 2, untracked: 0, worktreeChanges: [] }],
    ['a name with line breaks', header('? a\r\n? b\n# branch.upstream x'), { untracked: 1, upstream: null }],
    ['which files differ from the index', header(CHANGED, CHANGED.replace('.M', 'MM').replace('src/a.ts', 'b c.ts'), CHANGED.replace('.M', 'M.'), CHANGED.replace('.M', '.D'), CHANGED.replace('N...', 'SC..'), RENAMED.replace('R.', 'RM'), UNMERGED), { dirty: 7, worktreeChanges: ['src/a.ts', 'b c.ts', 'new.ts'] }]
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

// No test may read the configuration of the person who runs it. Each test file is its own process.
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-git-home-'))
Object.assign(process.env, { HOME: emptyHome, USERPROFILE: emptyHome, XDG_CONFIG_HOME: emptyHome })
delete process.env.GIT_CONFIG_GLOBAL
after(() => fs.rmSync(emptyHome, { recursive: true, force: true }))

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

describe('buildGitEnv', () => {
  it('passes only the allowlist, no secret and no GIT_ variable of its own', () => {
    const env = buildGitEnv({
      PATH: '/bin', HOME: '/home/example', XDG_CONFIG_HOME: '/cfg', LC_ALL: 'de_DE.UTF-8', MY_API_TOKEN: 'MARKERSECRET', LC_SECRET: 'MARKERSECRET', OTHER: 'x',
      GIT_DIR: '/evil', GIT_INDEX_FILE: '/evil', GIT_CONFIG_COUNT: '1', GIT_CONFIG_GLOBAL: '/evil', GIT_SSH_COMMAND: 'evil', GIT_ASKPASS: 'evil', git_dir: '/evil', SSH_AUTH_SOCK: '/s'
    })
    assert.deepEqual(env, {
      PATH: '/bin', HOME: '/home/example', XDG_CONFIG_HOME: '/cfg', LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_ASKPASS: '', GIT_GRAFT_FILE: os.devNull
    })
  })
})

describe('gitEnvironment', () => {
  const win = { platform: 'win32' as const, pathApi: path.win32, realPath: (p: string) => p, readLink: () => null, identity: () => null }
  const posix = { platform: 'linux' as const, pathApi: path.posix, realPath: (p: string) => p, readLink: () => null, identity: () => null }

  it('keeps the trusted folders of PATH and nothing else, on each platform', () => {
    const linux = gitEnvironment('/work/repo', { PATH: '.::bin:/work/repo/bin:/usr/bin' }, posix)
    assert.deepEqual([linux?.PATH, linux?.NoDefaultCurrentDirectoryInExePath, linux?.GIT_TERMINAL_PROMPT], ['/usr/bin', undefined, '0'])
    assert.equal(gitEnvironment('/work/repo', { PATH: '/alias/bin:/usr/bin' }, { ...posix, platform: 'darwin', realPath: (p) => p.replace('/alias', '/work/repo') })?.PATH, '/usr/bin')
    const windows = gitEnvironment('C:\\work\\repo', { Path: '.;;bin;c:\\WORK\\repo\\bin;C:\\Git\\cmd' }, win)
    assert.deepEqual([windows?.Path ?? windows?.PATH, windows?.NoDefaultCurrentDirectoryInExePath], ['C:\\Git\\cmd', '1'])
  })

  it('is null when no trusted folder is left, and leaves it to the system without a PATH', () => {
    assert.equal(gitEnvironment('/work/repo', { PATH: '.' }, posix), null)
    assert.equal(gitEnvironment('C:\\work\\repo', { Path: '.;C:\\work\\repo' }, win), null)
    assert.deepEqual([gitEnvironment('/work/repo', {}, posix)?.PATH, gitEnvironment('/work/repo', {}, posix)?.GIT_ASKPASS], [undefined, ''])
  })
})

describe('buildGitArgs', () => {
  it('adds the flags that keep status and diffs from running programs, right after the command', () => {
    const tail = (args: string[], n: number) => buildGitArgs('/work/repo', args).slice(-n)
    assert.deepEqual(tail(['diff', 'a', 'b'], 6), ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', 'a', 'b'])
    assert.deepEqual(tail(['--literal-pathspecs', 'show', 'x'], 6), ['--literal-pathspecs', 'show', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', 'x'])
    assert.deepEqual(tail(['--no-optional-locks', 'status', '--porcelain'], 4), ['--no-optional-locks', 'status', '--ignore-submodules=dirty', '--porcelain'])
    assert.deepEqual(tail(['rev-parse', 'HEAD'], 2), ['rev-parse', 'HEAD'])
    assert.deepEqual(buildGitArgs('/work/repo', ['status']).slice(0, 2), ['-C', '/work/repo'])
  })

  it('finds the command past options a caller put before it, so their values are never taken for it', () => {
    const tail = (args: string[], n: number) => buildGitArgs('/work/repo', args).slice(-n)
    assert.deepEqual(tail(['-c', 'core.checkStat=default', 'status', '--porcelain'], 3), ['status', '--ignore-submodules=dirty', '--porcelain'])
    assert.deepEqual(tail(['--work-tree', '.', '-c', 'a=b', 'diff', '--text'], 5), ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--text'])
    assert.deepEqual(tail(['--no-replace-objects', '--work-tree=.', 'status'], 2), ['status', '--ignore-submodules=dirty'])
    // No command at all: the arguments pass through unchanged.
    assert.deepEqual(tail(['-c', 'a=b'], 2), ['-c', 'a=b'])
  })
})

describe('createGitRunner', () => {
  it('runs at most four git processes at a time over all runners, and every call in the end', async () => {
    const waiting: Array<() => void> = []
    let peak = 0
    const exec: GitExec = (_file, _args, _options, done) => {
      waiting.push(() => done(null, 'out', ''))
      peak = Math.max(peak, waiting.length)
    }
    const runners = [createGitRunner(1000, exec), createGitRunner(2000, exec)]
    const calls = Array.from({ length: 11 }, (_, i) => runners[i % 2](os.tmpdir(), ['status']))
    let ended = 0
    while (ended < calls.length) {
      await new Promise((resolve) => setImmediate(resolve))
      assert.ok(waiting.length > 0, 'the next call starts when one ends')
      waiting.shift()!()
      ended += 1
    }
    assert.ok((await Promise.all(calls)).every((r) => r.code === 0 && r.stdout === 'out'))
    assert.deepEqual([GIT_MAX_CONCURRENT, peak], [4, 4])
  })
  describe('the PATH git gets', () => {
    const before = process.env.PATH
    after(() => void (process.env.PATH = before))
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'driver-git-path-')))
    tmpDirs.push(root)
    const [worktree, tools] = ['repo', 'tools'].map((name) => path.join(root, name))
    for (const dir of [path.join(worktree, 'bin'), tools]) fs.mkdirSync(dir, { recursive: true })
    const link = (name: string, target: string): string => {
      fs.symlinkSync(target, path.join(root, name), 'junction')
      return path.join(root, name)
    }
    /** What git is started with; null when it is not started. */
    async function started(entries: string[]): Promise<{ env: Record<string, string | undefined> | null; result: Awaited<ReturnType<GitRunner>>; problem: string | null }> {
      let env: Record<string, string | undefined> | null = null
      const run = createGitRunner(1000, (_file, _args, options, done) => {
        env = { ...options.env }
        done(null, '', '')
      })
      process.env.PATH = entries.join(path.delimiter)
      const result = await run(worktree, ['status'])
      return { env, result, problem: await gitFactProblem(run, worktree) }
    }

    it('has no relative or empty entry and none in the worktree', async () => {
      const { env } = await started(['bin', '.', '', path.join(worktree, 'bin'), worktree, tools])
      assert.equal(env?.PATH ?? env?.Path, tools)
    })

    it('has no entry that leads to a folder of the worktree which is not there now, and no missing one', async () => {
      const { env } = await started([link('later', path.join(worktree, 'dist')), path.join(root, 'gone'), tools])
      assert.equal(env?.PATH ?? env?.Path, tools)
    })

    it('has no entry whose links pass through the worktree and leave it again, and none that is a loop', async () => {
      const out = path.join(root, 'out')
      fs.mkdirSync(out)
      fs.symlinkSync(out, path.join(worktree, 'hop'), 'junction')
      const [there, back] = ['loop-a', 'loop-b'].map((name) => path.join(root, name))
      const entries = [link('through', path.join(worktree, 'hop')), link('loop-a', back), link('loop-b', there), tools]
      const { env } = await started(entries)
      assert.equal(env?.PATH ?? env?.Path, tools)
    })

    it('has the folder a link leads to, not the link', async () => {
      const { env } = await started([link('tools-link', tools)])
      assert.equal(env?.PATH ?? env?.Path, tools)
    })

    it('with only an entry that cannot be read git is not started, and the reason says so', async () => {
      const { env, result, problem } = await started([link('alone', path.join(worktree, 'dist'))])
      assert.deepEqual([env, result.code], [null, null])
      assert.match(problem ?? '', /^git is not run: PATH has no folder .*missing/)
    })

    it('in a worktree that is gone git is not started, and the reason is the worktree', async () => {
      process.env.PATH = tools
      const run = createGitRunner(1000, () => assert.fail('git was started'))
      assert.match((await gitFactProblem(run, path.join(root, 'no-such-worktree'))) ?? '', /^git is not run: the folder .*no-such-worktree cannot be read/)
    })

    it('without a trusted folder git is not started, and the reason says so', async () => {
      const { env, result, problem } = await started(['.', path.join(worktree, 'bin')])
      assert.deepEqual([env, result.code], [null, null])
      assert.match(problem ?? '', /^git is not run: PATH has no folder/)
    })

    it('without a trusted folder the session is unknown in a pass, with that reason and no message', async () => {
      const state = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-git-'))
      tmpDirs.push(state)
      const world = new FakeWorld()
      world.add([session('s1', { worktree }), tree({ dirty: 1 })])
      process.env.PATH = '.'
      await runDriverPass(passDeps(world, state, { git: createGitRunner(1000, () => assert.fail('git was started')) }))
      const { state: is, reason } = recordOf(state, 's1')
      assert.deepEqual([is, world.sent], ['unknown', []])
      assert.match(reason, /git is not run: PATH has no folder/)
    })
  })

  it('reads the configuration, the status and the configuration again in one place, with nothing let in between', async () => {
    const waiting: Array<{ name: string; end: (code: number) => void }> = []
    const exec: GitExec = (_file, args, _options, done) => {
      const name = args.includes('--list') ? 'list' : args.includes('status') ? 'status' : args.includes('other') ? 'other' : 'rest'
      waiting.push({ name, end: (code) => done(code === 0 ? null : Object.assign(new Error('no'), { code }), '', '') })
    }
    const settle = () => new Promise((resolve) => setImmediate(resolve))
    const end = async (name: string, code = 0): Promise<string[]> => {
      waiting.splice(waiting.findIndex((w) => w.name === name), 1)[0].end(code)
      await settle()
      return waiting.map((w) => w.name).sort()
    }
    const run = createGitRunner(1000, exec)
    const fact = collectGitFact(run, os.tmpdir(), 'main')
    // Three take the other places, and five more wait for one.
    const others = Array.from({ length: 8 }, () => run(os.tmpdir(), ['other']))
    await settle()
    const seen = [waiting.map((w) => w.name).sort()]
    for (const name of ['list', 'status', 'list']) if (waiting.some((w) => w.name === name)) seen.push(await end(name))
    // Every place is given back before anything is asserted, or the tests after this one would wait for ever.
    while (waiting.length > 0) await end(waiting[0].name, waiting[0].name === 'other' ? 0 : 1)
    assert.deepEqual(seen, [
      ['list', 'other', 'other', 'other'],
      ['other', 'other', 'other', 'status'],
      ['list', 'other', 'other', 'other'],
      ['other', 'other', 'other', 'other']
    ])
    assert.equal(await fact, null)
    assert.equal((await Promise.all(others)).length, 8)
  })

  it('gives the place back when git fails or cannot be started', async () => {
    const failed: GitExec = (_file, _args, _options, done) => done(Object.assign(new Error('no'), { code: 'ENOENT' }), '', '')
    const throws: GitExec = () => {
      throw new Error('bad argument')
    }
    for (const exec of [failed, throws]) {
      const run = createGitRunner(1000, exec)
      const got = await Promise.all(Array.from({ length: 9 }, () => run(os.tmpdir(), ['status'])))
      assert.ok(got.every((r) => r.code === null && r.stderr !== ''))
    }
  })
})

/** git as a plain caller would run it: the control that shows a planted program does run without the driver's settings. */
const plainGit = (dir: string, ...args: string[]) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })

/** A command, for a git setting, that leaves `marker` behind and passes its input through. */
const markerCommand = (marker: string): string => `touch '${marker.replaceAll('\\', '/')}'; cat`

/** Give a tracked file a new time and the same size, so git must read it again to know whether it changed. */
function touchTracked(dir: string, file = 'a.txt'): void {
  const p = path.join(dir, file)
  fs.writeFileSync(p, 'A.txt'.padEnd(fs.statSync(p).size).slice(0, fs.statSync(p).size))
  fs.utimesSync(p, 1_000_000_000, 1_000_000_000)
}

describe('collectGitFact on a hostile repository', { skip: hasGit ? false : 'git is not installed' }, () => {
  after(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

  it('gives no output and no exit code when git writes more than the limit', async () => {
    const { dir, commit } = makeRepo()
    assert.equal(GIT_MAX_OUTPUT_BYTES, 64 * 1024 * 1024)
    commit('long.txt')
    fs.writeFileSync(path.join(dir, 'long.txt'), 'x\n'.repeat(5000))
    const whole = await nodeGitRunner(dir, ['diff'])
    assert.ok(whole.code === 0 && whole.stdout.length > 10_000)
    const cut = await createGitRunner(1000)(dir, ['diff'])
    assert.deepEqual([cut.code, cut.stdout], [null, ''])
    assert.match(cut.stderr, /more than 1000 bytes/)
  })

  it('says so when the configuration cannot be read', async () => {
    const { dir } = makeRepo()
    fs.appendFileSync(path.join(dir, '.git', 'config'), '\n[broken')
    assert.match((await gitFactProblem(nodeGitRunner, dir)) ?? '', /could not be read/)
    assert.equal(await collectGitFact(nodeGitRunner, dir, 'main'), null)
  })

  it('does not run a filter defined inside a submodule', async () => {
    const { dir, git } = makeRepo()
    const other = makeRepo()
    git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other.dir, 'sub')
    git('commit', '-q', '-m', 'sub')
    const sub = path.join(dir, 'sub')
    const marker = path.join(path.dirname(dir), 'marker')
    execFileSync('git', ['-C', sub, 'config', 'filter.x.clean', markerCommand(marker)])
    fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=x\n')
    touchTracked(sub)
    assert.ok(await collectGitFact(nodeGitRunner, dir, 'main'))
    git('config', 'diff.submodule', 'diff')
    assert.equal((await nodeGitRunner(dir, ['diff'])).code, 0)
    assert.ok(!fs.existsSync(marker))
    plainGit(dir, 'status')
    assert.ok(fs.existsSync(marker), 'control: plain git does run it')
  })

  it('gets settings git accepts: status and a diff work, and hooks, monitors, diff and text programs do not run', async () => {
    const { dir, git } = makeRepo()
    const marker = path.join(path.dirname(dir), 'marker')
    const run = markerCommand(marker)
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* diff=x\n')
    for (const key of ['core.fsmonitor', 'diff.external', 'diff.x.command', 'diff.x.textconv', 'core.pager']) git('config', key, run)
    for (const args of [['status', '--porcelain=v2'], ['diff', 'main', 'fix-x'], ['diff'], ['show', 'HEAD'], ['log', '-p', '-1']]) {
      const got = await nodeGitRunner(dir, args)
      assert.equal(got.code, 0, `${args.join(' ')}: ${got.stderr}`)
      assert.equal(got.stderr, '')
    }
    assert.match((await nodeGitRunner(dir, ['diff', 'main', 'fix-x'])).stdout, /^\+b\.txt$/m)
    assert.ok(!fs.existsSync(marker))
    for (const [key, want] of [['core.hooksPath', os.devNull], ['protocol.allow', 'never'], ['core.sshCommand', 'false'], ['credential.helper', '']]) {
      const got = await nodeGitRunner(dir, ['config', '--get', key])
      assert.deepEqual([got.code, got.stdout.trim()], [0, want], key)
    }
  })

  it('fetches nothing for a missing object: no program starts and the comparison is unknown', async () => {
    const { dir, git } = makeRepo()
    const marker = path.join(path.dirname(dir), 'marker')
    const commit = `tree ${git('rev-parse', 'HEAD^{tree}')}\nparent ${'1'.repeat(40)}\nauthor e <e@example.com> 1700000000 +0000\ncommitter e <e@example.com> 1700000000 +0000\n\nx\n`
    const oid = execFileSync('git', ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin', '--literally'], { input: commit, encoding: 'utf8' }).trim()
    git('update-ref', 'refs/remotes/origin/main', oid)
    git('remote', 'add', 'origin', 'ssh://git@forge.invalid/owner/repo.git')
    git('config', 'core.repositoryFormatVersion', '1')
    git('config', 'extensions.partialClone', 'origin')
    git('config', 'remote.origin.promisor', 'true')
    git('config', 'core.sshCommand', markerCommand(marker))
    const got = await collectGitFact(nodeGitRunner, dir, 'main')
    assert.ok(got)
    assert.deepEqual([got.fact.base, got.fact.aheadOfBase, got.fact.mergedIntoBase, got.mergeBase], ['main', null, null, null])
    assert.ok(!fs.existsSync(marker))
    plainGit(dir, 'cat-file', '-e', '1'.repeat(40))
    assert.ok(fs.existsSync(marker), 'control: plain git does start it')
  })

  it('takes only a branch of origin as the remote branch', async () => {
    const { dir, git } = makeRepo()
    const upstream = async () => {
      const got = await collectGitFact(nodeGitRunner, dir, 'main')
      assert.equal(got?.fact.tracked, undefined)
      return got && [got.fact.upstream, got.fact.ahead]
    }
    git('remote', 'add', 'origin', 'https://forge.example/owner/repo.git')
    git('remote', 'add', 'other', 'https://forge.example/other/repo.git')
    for (const ref of ['refs/remotes/origin/fix-x', 'refs/remotes/other/fix-x', 'refs/heads/origin/local']) git('update-ref', ref, 'main')
    const track = (remote: string, branch: string): void => {
      git('config', 'branch.fix-x.remote', remote)
      git('config', 'branch.fix-x.merge', `refs/heads/${branch}`)
    }
    track('origin', 'fix-x')
    assert.deepEqual(await upstream(), ['origin/fix-x', 1])
    // The subcommand is not always first: on a machine whose configuration defines a filter (git-lfs installed for all users), options that switch it off come before it.
    const noRefs: GitRunner = (cwd, args, opts) => (args.includes('for-each-ref') ? Promise.resolve({ code: null, stdout: '', stderr: '' }) : nodeGitRunner(cwd, args, opts))
    assert.equal(await collectGitFact(noRefs, dir, 'main'), null, 'an upstream that could not be checked')
    track('.', 'origin/local')
    assert.deepEqual(await upstream(), ['origin/fix-x', 1], 'a local branch named like a remote one: the branch of its own name is compared')
    track('other', 'fix-x')
    assert.deepEqual(await upstream(), ['origin/fix-x', 1], 'nor does another remote count')
    git('update-ref', '-d', 'refs/remotes/origin/fix-x')
    for (const [remote, branch] of [['.', 'origin/local'], ['other', 'fix-x']]) {
      track(remote, branch)
      assert.deepEqual(await upstream(), [null, null], `${remote}: origin has no branch of this name`)
    }
    git('update-ref', 'refs/remotes/origin/fix-x', 'main')
    git('config', 'remote.other.fetch', '+refs/heads/*:refs/remotes/origin/*')
    assert.deepEqual(await upstream(), [null, null], 'another remote that writes under origin')
    track('origin', 'fix-x')
    git('update-ref', '-d', 'refs/remotes/origin/fix-x')
    assert.deepEqual(await upstream(), ['origin/fix-x', null], 'a deleted remote branch')
  })

  it('ignores replacement objects and grafts', async () => {
    const { dir, git } = makeRepo()
    const before = (await nodeGitRunner(dir, ['diff', 'main', 'fix-x'])).stdout
    const fakeBlob = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: 'forged', encoding: 'utf8' }).trim()
    git('replace', git('rev-parse', 'fix-x:b.txt'), fakeBlob)
    assert.match(git('diff', 'main', 'fix-x'), /forged/, 'control: plain git shows the replacement')
    assert.equal((await nodeGitRunner(dir, ['diff', 'main', 'fix-x'])).stdout, before)
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.git', 'info', 'grafts'), `${git('rev-parse', 'main')} ${git('rev-parse', 'fix-x')}\n`)
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'main'))?.fact.mergedIntoBase, false)
  })
})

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
      baseRef: 'main',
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

  it('never compares with another branch when the named base is missing', async () => {
    const { dir, git } = makeRepo()
    git('update-ref', 'refs/remotes/origin/main', 'fix-x')
    const got = await collectGitFact(nodeGitRunner, dir, 'release')
    assert.ok(got)
    const { base, baseRef, aheadOfBase, mergedIntoBase } = got.fact
    assert.deepEqual([base, baseRef, aheadOfBase, mergedIntoBase, got.mergeBase], ['release', null, null, null, null])
    git('update-ref', 'refs/remotes/origin/release', 'main')
    const found = await collectGitFact(nodeGitRunner, dir, 'release')
    assert.deepEqual([found?.fact.baseRef, found?.fact.aheadOfBase, found?.fact.mergedIntoBase], ['origin/release', 1, false], 'once it is there')
  })

  it('takes `origin/release` for the branch `release` of origin', async () => {
    const { dir, git } = makeRepo()
    const found = async (hint: string) => {
      const fact = (await collectGitFact(nodeGitRunner, dir, hint))?.fact
      return [fact?.base, fact?.baseRef, fact?.aheadOfBase]
    }
    for (const hint of ['release', 'origin/release']) assert.deepEqual(await found(hint), ['release', null, null], `${hint} is not there`)
    git('branch', 'origin/release', 'fix-x')
    assert.deepEqual(await found('origin/release'), ['release', null, null], 'a local branch called like it is not on origin')
    git('update-ref', 'refs/remotes/origin/release', 'main')
    for (const hint of ['release', 'origin/release']) assert.deepEqual(await found(hint), ['release', 'origin/release', 1], hint)
    git('update-ref', 'refs/remotes/origin/origin/release', 'fix-x')
    assert.deepEqual(await found('origin/release'), ['origin/release', 'origin/origin/release', 0], 'origin has a branch that is really called so')
    assert.deepEqual(await found('release'), ['release', 'origin/release', 1])
  })

  it('names the exact ref it compared with: the remote branch, a local one without a remote, or the default', async () => {
    const { dir, git } = makeRepo()
    const refs = async (hint: string) => {
      const fact = (await collectGitFact(nodeGitRunner, dir, hint))?.fact
      return [fact?.base, fact?.baseRef]
    }
    assert.deepEqual(await refs('main'), ['main', 'main'], 'only a local base')
    assert.deepEqual(await refs(''), [null, null], 'a local branch is never the default')
    git('update-ref', 'refs/remotes/origin/main', 'main')
    assert.deepEqual(await refs('main'), ['main', 'origin/main'])
    assert.deepEqual(await refs(''), ['main', 'origin/main'], 'no base named')
  })

  it('prefers the remote branch, then the remote default, then main, and has no base without one', async () => {
    const { dir, git } = makeRepo()
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.base, null)
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.aheadOfBase, null)
    git('update-ref', 'refs/remotes/origin/main', 'fix-x')
    assert.equal((await collectGitFact(nodeGitRunner, dir, 'main'))?.fact.aheadOfBase, 0, 'origin/main, not the local main')
    assert.equal((await collectGitFact(nodeGitRunner, dir, ''))?.fact.base, 'main')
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

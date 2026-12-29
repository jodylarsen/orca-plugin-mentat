import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { GitConfigChangedError, collectGitFact, createGitRunner, gitFactProblem, type GitRunner } from './driver-git'
import { MAX_ASKED_PATHS, filtersOff, uncertainChange } from './driver-git-filters'
import { runGates, type GateRunOutcome } from './driver-gate-runner'
import type { GitFact } from './driver-types'
import { createSemaphore, runTestCommand } from './pr-lifecycle-test'

describe('filtersOff', () => {
  const entry = (key: string, value?: string): string => `${key}${value === undefined ? '' : `\n${value}`}\0`

  it('switches off every filter of the listing, once each, whatever scope or key it comes from', () => {
    const off = filtersOff([entry('core.bare', 'false'), entry('filter.lfs.clean', 'x'), entry('filter.lfs.required', 'true'), entry('filter.a.b.process', 'y\nfilter.z.clean'), entry('filter.novalue.smudge'), entry('filter.plain', '1')].join(''))
    assert.ok(!('problem' in off))
    assert.deepEqual([...off.names], ['lfs', 'a.b', 'novalue'])
    assert.deepEqual(off.options.slice(0, 8), ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'])
    assert.equal(off.options.length, 24)
  })

  it('adds nothing without filters', () => {
    assert.deepEqual(filtersOff(entry('core.bare', 'false')), { names: new Set(), options: [] })
  })

  it('refuses a name that would not reach git as it is, without its value', () => {
    for (const name of ['a=b', 'a\rb', 'a\uFFFDb']) {
      const off = filtersOff(entry(`filter.${name}.clean`, 'MARKERSECRET'))
      assert.ok('problem' in off, JSON.stringify(name))
      assert.match(off.problem, /filter/)
      assert.doesNotMatch(off.problem, /MARKERSECRET|[\r\n]/)
    }
  })

  it('refuses more filters than a command line can hold', () => {
    const off = filtersOff(Array.from({ length: 1000 }, (_, i) => entry(`filter.name-${i}.clean`, 'x')).join(''))
    assert.ok('problem' in off && /too many/.test(off.problem))
  })
})

describe('uncertainChange', () => {
  const names = new Set(['x'])
  const answer = (value: string) => async (input: string): Promise<string> => input.split('\0').filter(Boolean).map((p) => `${p}\0filter\0${value}\0`).join('')

  it('is about files whose filter is defined, and names them', async () => {
    assert.match((await uncertainChange(['a.bin'], names, answer('x'))) ?? '', /"a\.bin".*filter "x"/)
    assert.match((await uncertainChange(['a.bin', 'b.bin', 'c.bin'], names, answer('x'))) ?? '', /"a\.bin" and 2 more/)
    for (const value of ['unspecified', 'unset', 'set', 'other']) assert.equal(await uncertainChange(['a.bin'], names, answer(value)), null, value)
  })

  it('asks nothing when there is nothing to ask', async () => {
    const never = async (): Promise<string> => assert.fail('asked')
    assert.equal(await uncertainChange([], names, never), null)
    assert.equal(await uncertainChange(['a.bin'], new Set(), never), null)
  })

  it('is uncertain past the limit, for a name it cannot read, and for an answer that is not about the question', async () => {
    const never = async (): Promise<string> => assert.fail('asked')
    assert.match((await uncertainChange(Array.from({ length: MAX_ASKED_PATHS + 1 }, (_, i) => `f${i}`), names, never)) ?? '', /more than/)
    assert.match((await uncertainChange(['a\uFFFD'], names, never)) ?? '', /name/)
    for (const text of ['', 'b.bin\0filter\0unspecified\0', 'a.bin\0text\0set\0']) assert.ok(await uncertainChange(['a.bin'], names, async () => text), JSON.stringify(text))
  })
})

// ---------------------------------------------------------------------------
// Real git, with a filter program that writes into the repository as git-lfs does
// ---------------------------------------------------------------------------

const hasGit = spawnSync('git', ['--version']).status === 0
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'driver-filter-')))
// No test may read the configuration of the person who runs it, nor that of the machine. Each test file is its own process.
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home })
delete process.env.GIT_CONFIG_GLOBAL
after(() => fs.rmSync(home, { recursive: true, force: true }))

/** Older than any index, so that git trusts what the index says of the file. */
const OLD = new Date(1_000_000_000_000)
/** The program, and a transformation: what is stored differs from what is on disk, as with git-lfs. */
const PLANTED = "echo ran >> .git/marker; tr 'a-z' 'A-Z'"
type Scope = 'global' | 'local' | 'both'

interface Repo {
  dir: string
  /** git as a plain caller runs it. */
  plain: (...args: string[]) => string
  write: (file: string, text: string, at?: Date) => void
  ran: () => boolean
  fact: () => Promise<GitFact>
  gates: (runner?: GitRunner) => Promise<GateRunOutcome>
  gateRan: () => boolean
  git: GitRunner
}

let count = 0
function repo(scope: Scope = 'global', name = 'x'): Repo {
  const base = path.join(home, `r${++count}`)
  const dir = path.join(base, 'repo')
  fs.mkdirSync(dir, { recursive: true })
  const globalConfig = path.join(base, 'global')
  fs.writeFileSync(globalConfig, '[user]\n\tname = example\n\temail = example@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n')
  const own = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' }
  const plain = (...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...own }, stdio: ['ignore', 'pipe', 'pipe'] })
  const git = createGitRunner(undefined, (file, args, options, done) => execFile(file, args, { ...options, env: { ...options.env, ...own } }, done))
  const write = (file: string, text: string, at = OLD): void => {
    fs.writeFileSync(path.join(dir, file), text)
    fs.utimesSync(path.join(dir, file), at, at)
  }
  plain('init', '-q')
  plain('symbolic-ref', 'HEAD', 'refs/heads/main')
  for (const where of scope === 'both' ? ['global', 'local'] : [scope]) {
    plain('config', `--${where}`, `filter.${name}.clean`, PLANTED)
    plain('config', `--${where}`, `filter.${name}.smudge`, "tr 'A-Z' 'a-z'")
    plain('config', `--${where}`, `filter.${name}.required`, 'true')
  }
  write('.gitattributes', `*.bin filter=${name}\n`)
  write('big.bin', 'large\n')
  write('plain.txt', 'text\n')
  plain('add', '.')
  plain('commit', '-qm', 'first')
  const marker = path.join(dir, '.git', 'marker')
  assert.ok(fs.existsSync(marker), 'the filter is in use')
  assert.equal(plain('show', 'HEAD:big.bin'), 'LARGE\n')
  fs.rmSync(marker)
  const gateMark = path.join(base, 'gate')
  return {
    dir, plain, write, git,
    ran: () => fs.existsSync(marker),
    fact: async () => (await collectGitFact(git, dir, 'main'))?.fact ?? assert.fail('no fact'),
    gates: (runner = git) => runGates({
      worktreePath: dir,
      tip: plain('rev-parse', 'HEAD').trim(),
      gates: [{ id: 'g', kind: 'custom', argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(gateMark)}, '')`], cwd: '.', timeoutSeconds: 60, required: true }],
      deps: { runCommand: runTestCommand, git: runner, now: () => 1, logDir: path.join(base, 'logs'), slot: createSemaphore(1) }
    }),
    gateRan: () => fs.existsSync(gateMark)
  }
}

/** Every file and folder under `.git` with its size and time. */
function snapshot({ dir }: Repo): string[] {
  const root = path.join(dir, '.git')
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map((f) => {
    const s = fs.statSync(path.join(root, f), { bigint: true })
    return `${f} ${s.size} ${s.mtimeNs}`
  })
}

const LATER = new Date(1_100_000_000_000)
/** A change, and a plain git command that runs the program for it: status sees another size without reading the file. */
const CHANGES: Array<[string, (r: Repo) => void, control: string]> = [
  ['touched, same content', (r) => r.write('big.bin', 'large\n', LATER), 'status'],
  ['edited, same size', (r) => r.write('big.bin', 'other\n', LATER), 'status'],
  ['edited, another size', (r) => r.write('big.bin', 'much larger\n', LATER), 'diff']
]
const UNSURE = /"big\.bin".*filter "x".*runs no filter program/

describe('a file under a filter program', { skip: hasGit ? false : 'git is not installed' }, () => {
  for (const [name, change, control] of CHANGES) {
    describe(name, () => {
      it('control: plain git runs the program, which writes into the repository', () => {
        const r = repo()
        change(r)
        r.plain('--no-optional-locks', control)
        assert.ok(r.ran())
      })

      it('the reader runs nothing, changes nothing under .git and does not know whether the tree is clean', async () => {
        const r = repo()
        change(r)
        const before = snapshot(r)
        const fact = await r.fact()
        assert.deepEqual(snapshot(r), before)
        assert.equal(r.ran(), false)
        assert.match(fact.treeUnknown ?? '', UNSURE)
      })

      it('the gate runner stops with the reason, runs nothing and changes nothing under .git', async () => {
        const r = repo()
        change(r)
        const before = snapshot(r)
        const out = await r.gates()
        assert.deepEqual(snapshot(r), before)
        assert.deepEqual([r.ran(), r.gateRan(), out.receipts], [false, false, []])
        assert.match(out.voided ?? '', UNSURE)
      })
    })
  }

  for (const scope of ['local', 'both'] as const) {
    it(`runs no program that ${scope === 'local' ? "only the repository's own configuration defines" : 'the repository and the owner both define'}`, async () => {
      const r = repo(scope)
      CHANGES[0][1](r)
      const before = snapshot(r)
      assert.match((await r.fact()).treeUnknown ?? '', UNSURE)
      assert.match((await r.gates()).voided ?? '', UNSURE)
      assert.deepEqual([r.ran(), r.gateRan(), snapshot(r)], [false, false, before])
      r.plain('status')
      assert.ok(r.ran(), 'control: plain git does run it')
    })
  }

  it('switches off a filter from an included file, one of the worktree configuration, and odd names', async () => {
    for (const name of ['a.b', "it's", 'a"b', 'größe']) {
      const r = repo('global', name)
      CHANGES[0][1](r)
      assert.ok((await r.fact()).treeUnknown, name)
      assert.equal(r.ran(), false, name)
    }
    const included = repo()
    fs.writeFileSync(path.join(included.dir, '.git', 'extra'), `[filter "inc"]\n\tclean = "${PLANTED}"\n`)
    included.plain('config', 'include.path', 'extra')
    included.plain('config', 'extensions.worktreeConfig', 'true')
    included.plain('config', '--worktree', 'filter.wt.clean', PLANTED)
    for (const name of ['inc', 'wt']) {
      included.write('.gitattributes', `*.bin filter=${name}\n`)
      CHANGES[0][1](included)
      assert.match((await included.fact()).treeUnknown ?? '', new RegExp(`filter "${name}"`))
      assert.equal(included.ran(), false, name)
    }
  })

  it('reads nothing where a filter has a name that cannot be switched off, and says so', async () => {
    const r = repo('global', 'a=b')
    CHANGES[0][1](r)
    assert.equal(await collectGitFact(r.git, r.dir, 'main'), null)
    assert.match((await gitFactProblem(r.git, r.dir)) ?? '', /filter\.a=b\.clean/)
    assert.match((await r.gates()).voided ?? '', /filter\.a=b\.clean/)
    assert.deepEqual([r.ran(), r.gateRan()], [false, false])
  })

  it('runs no filter program inside a submodule', async () => {
    const r = repo()
    const other = repo()
    r.plain('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other.dir, 'sub')
    r.plain('commit', '-qm', 'sub')
    const sub = path.join(r.dir, 'sub')
    fs.rmSync(path.join(r.dir, '.git', 'marker'), { force: true })
    // There `.git` is a file, so the program of this test leaves its mark in the folder above.
    const inside = path.join(r.dir, 'inside')
    r.plain('-C', 'sub', 'config', 'filter.x.clean', `echo ran >> '${inside.replaceAll('\\', '/')}'; tr 'a-z' 'A-Z'`)
    fs.utimesSync(path.join(sub, 'big.bin'), LATER, LATER)
    const fact = await r.fact()
    assert.deepEqual([fact.dirty, fact.treeUnknown], [0, undefined])
    assert.deepEqual([(await r.gates()).voided, r.gateRan(), fs.existsSync(inside)], [undefined, true, false])
    r.plain('status')
    assert.ok(fs.existsSync(inside), 'control: plain git does run it')
  })
})

describe('a configuration that changes while the tree is read', { skip: hasGit ? false : 'git is not installed' }, () => {
  /** `r` with `change` done right after the first time the configuration was listed. */
  const changing = (r: Repo, change: () => void): { git: GitRunner; commands: string[] } => {
    const commands: string[] = []
    const git: GitRunner = async (cwd, args, opts) => {
      const res = await r.git(cwd, args, opts)
      commands.push(args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? '')
      if (commands.length === 1) change()
      return res
    }
    return { git, commands }
  }
  const CHANGED = /git configuration changed while it was read/
  const addFilter = (r: Repo) => (): void => {
    r.plain('config', 'filter.new.clean', PLANTED)
    r.write('.gitattributes', '*.bin filter=new\n')
    r.write('big.bin', 'large\n', LATER)
  }

  it('gives no fact when a filter was added, and says so; its program did run, once', async () => {
    const r = repo()
    await assert.rejects(collectGitFact(changing(r, addFilter(r)).git, r.dir, 'main'), (err: unknown) => err instanceof GitConfigChangedError && CHANGED.test(err.message))
    assert.ok(r.ran(), 'the window is detected, not closed')
    fs.rmSync(path.join(r.dir, '.git', 'marker'))
    assert.match((await r.fact()).treeUnknown ?? '', /filter "new"/, 'the next read knows the filter')
    assert.equal(r.ran(), false)
  })

  it('gives no fact when a filter was removed or has a name that cannot be switched off', async () => {
    for (const change of [(r: Repo) => r.plain('config', '--global', '--remove-section', 'filter.x'), (r: Repo) => r.plain('config', 'filter.a=b.clean', 'cat')]) {
      const r = repo()
      await assert.rejects(collectGitFact(changing(r, () => void change(r)).git, r.dir, 'main'), GitConfigChangedError)
    }
  })

  it('says so too when the status failed: a new filter program can be what broke it', async () => {
    const r = repo()
    const { git } = changing(r, () => void r.plain('config', 'filter.new.clean', 'cat'))
    const failing: GitRunner = async (cwd, args, opts) => (args.includes('status') ? { code: null, stdout: '', stderr: 'timed out' } : git(cwd, args, opts))
    await assert.rejects(collectGitFact(failing, r.dir, 'main'), GitConfigChangedError)
    assert.equal(await collectGitFact(failing, r.dir, 'main'), null, 'unchanged: a read that failed')
  })

  it('gives the fact as before when no filter came or went', async () => {
    const r = repo()
    const { git, commands } = changing(r, () => (r.plain('config', 'filter.x.clean', 'cat'), void r.plain('config', 'core.other', '1')))
    assert.deepEqual((await collectGitFact(git, r.dir, 'main'))?.fact, await r.fact())
    assert.deepEqual(commands.slice(0, 3), ['config', 'status', 'config'])
  })

  it('ends a gate run with that reason, before any gate', async () => {
    const r = repo()
    const out = await r.gates(changing(r, addFilter(r)).git)
    assert.match(out.voided ?? '', CHANGED)
    assert.deepEqual([out.receipts, r.gateRan()], [[], false])
  })
})

describe('what is known although a filter is set up', { skip: hasGit ? false : 'git is not installed' }, () => {
  const cases: Array<[string, (r: Repo) => void, { dirty: number; untracked: number }, RegExp | undefined]> = [
    ['an untouched tree is clean', () => {}, { dirty: 0, untracked: 0 }, undefined],
    ['an edited file under no filter is a change', (r) => r.write('plain.txt', 'changed\n'), { dirty: 1, untracked: 0 }, /uncommitted/],
    ['a touched file under no filter is none', (r) => r.write('plain.txt', 'text\n', LATER), { dirty: 0, untracked: 0 }, undefined],
    ['a staged change to a file under the filter is a change', (r) => (r.write('big.bin', 'other\n', LATER), void r.plain('add', 'big.bin'), fs.rmSync(path.join(r.dir, '.git', 'marker'))), { dirty: 1, untracked: 0 }, /uncommitted/],
    ['a deleted file under the filter is a change', (r) => fs.rmSync(path.join(r.dir, 'big.bin')), { dirty: 1, untracked: 0 }, /uncommitted/],
    ['an untracked file under the filter is untracked', (r) => r.write('new.bin', 'new\n'), { dirty: 0, untracked: 1 }, /untracked/],
    ['a change to a file whose filter nobody defines is a change', (r) => (r.write('.gitattributes', '*.bin filter=x\n*.txt filter=undefined\n'), r.write('plain.txt', 'changed\n')), { dirty: 2, untracked: 0 }, /uncommitted/]
  ]
  for (const [name, change, want, voided] of cases) {
    it(name, async () => {
      const r = repo()
      change(r)
      const { dirty, untracked, treeUnknown } = await r.fact()
      assert.deepEqual({ dirty, untracked, treeUnknown }, { ...want, treeUnknown: undefined })
      const out = await r.gates()
      if (voided) assert.match(out.voided ?? '', voided)
      else assert.deepEqual([out.voided, out.receipts.map((x) => x.passed)], [undefined, [true]])
      assert.equal(r.ran(), false)
    })
  }

  it('reads file names as they are: spaces, quotes, line breaks and names that look like entries', { skip: process.platform === 'win32' && 'Windows has no such names' }, async () => {
    const odd = [' lead.bin', 'tab\t"q".bin', 'line\n? break.bin', '1 .M N... x.bin', 'ünï.bin']
    const r = repo()
    for (const file of odd) r.write(file, 'large\n')
    r.plain('add', '.')
    r.plain('commit', '-qm', 'odd')
    fs.rmSync(path.join(r.dir, '.git', 'marker'))
    for (const file of odd) {
      r.write(file, 'large\n', LATER)
      const fact = await r.fact()
      assert.deepEqual([fact.dirty, fact.untracked, fact.treeUnknown !== undefined], [1, 0, true], file)
      r.write(file, 'large\n')
      r.plain('update-index', '--refresh')
    }
  })

  it('gives no fact when git does not answer which files are under a filter', async () => {
    const r = repo()
    CHANGES[0][1](r)
    const failing: GitRunner = (cwd, args, opts) => (args.includes('check-attr') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: broken' }) : r.git(cwd, args, opts))
    assert.equal(await collectGitFact(failing, r.dir, 'main'), null)
  })
})

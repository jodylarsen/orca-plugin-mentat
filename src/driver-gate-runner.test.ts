import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { gateAvailability, gateEnvironment, machineLookup, programProblem, resolveCommand, runGates, type CommandLookup, type GateRunInput, type GitRunner } from './driver-gate-runner'
import type { DriverPolicyConfig, GateDef, GateReceipt, GatesFact } from './driver-types'
import { createSemaphore, runTestCommand, type Semaphore, type TestRunOptions, type TestRunResult } from './pr-lifecycle-test'
import { BROKEN_GATE_RETRY_MS, DIFF_GUARDS_COMMAND, gateCommandHash, planGates } from './quality-gates'

const TIP = 'a'.repeat(40)
const BASE = 'c'.repeat(40)
const NOW = 1_000

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-gates-'))
  dirs.push(d)
  return d
}

const gate = (id: string, over: Partial<GateDef> = {}): GateDef => ({ id, kind: 'custom', argv: ['run', id], cwd: '.', timeoutSeconds: 60, required: true, ...over })
const guards = gate('guards', { kind: 'guard', argv: [DIFF_GUARDS_COMMAND] })

const GUARD_DIFF = 'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -0,0 +1 @@\n+x  # noqa\n'

interface Harness {
  input: GateRunInput
  ran: TestRunOptions[]
  gitCalls: string[][]
  state: { head: string; status: string; tags: string; others: string; diff: string; failGit: string }
  slot: Semaphore
}

/** The git subcommand in `args`, after the options that stand before it. */
const commandOf = (args: readonly string[]): string => args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? ''
/** A configuration folder that does not exist, so no test reads the real user's ignore file. */
const NO_CONFIG = path.join(os.tmpdir(), 'mentat-gates-no-such-config')
const ENV = { PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin', XDG_CONFIG_HOME: NO_CONFIG }

/** A run whose git answers come from `state`; `onRun` may change the state or the result of a gate. */
function harness(gates: GateDef[], onRun: (id: string, state: Harness['state']) => Partial<TestRunResult> | void = () => {}, over: Partial<GateRunInput> = {}): Harness {
  const root = fs.realpathSync(tempDir())
  fs.mkdirSync(path.join(root, 'repo', 'sub', 'dir'), { recursive: true })
  const state = { head: TIP, status: '', tags: 'H a.py\0', others: '', diff: '', failGit: '' }
  const ran: TestRunOptions[] = []
  const gitCalls: string[][] = []
  const slot = createSemaphore(1)
  const git: GitRunner = async (_cwd, args) => {
    gitCalls.push([...args])
    const command = commandOf(args)
    if (command === state.failGit) return { code: 128, stdout: '', stderr: 'fatal: broken' }
    if (command === 'config') return { code: args.includes('--list') ? 0 : 1, stdout: '', stderr: '' } // nothing is set
    const answers: Record<string, string> = { 'rev-parse': `${state.head}\n`, status: state.status, 'ls-files': args.includes('--others') ? state.others : state.tags, diff: state.diff }
    return { code: 0, stdout: answers[command], stderr: '' }
  }
  const runCommand = async (opts: TestRunOptions): Promise<TestRunResult> => {
    assert.equal(slot.inUse, 1, 'the slot is held while a gate runs')
    ran.push(opts)
    const result = onRun(opts.argv[1], state) ?? {}
    return { exit: 0, timedOut: false, signal: null, durationMs: 7, logPath: opts.logPath, logTail: 'tail', truncated: false, redactions: 0, ...result }
  }
  const input: GateRunInput = {
    worktreePath: path.join(root, 'repo'),
    tip: TIP,
    gates,
    mergeBase: BASE,
    deps: { runCommand, git, now: () => NOW, logDir: path.join(root, 'logs', 's1'), slot, env: ENV, platform: 'linux' },
    ...over
  }
  return { input, ran, gitCalls, state, slot }
}

describe('runGates: commands', () => {
  it('runs every gate, also after a failure, and records what happened', async () => {
    const lint = gate('lint', { kind: 'lint', cwd: 'sub/dir', timeoutSeconds: 5 })
    const h = harness([lint, gate('test')], (id) => (id === 'lint' ? { exit: 2, logTail: 'bad' } : undefined))
    const out = await runGates(h.input)
    const logPath = path.join(h.input.deps.logDir, `${TIP.slice(0, 12)}-lint.log`)
    assert.equal(out.voided, undefined)
    assert.deepEqual(out.receipts.map((r) => [r.gateId, r.passed]), [['lint', false], ['test', true]])
    assert.deepEqual(out.receipts[0], {
      gateId: 'lint', kind: 'lint', tip: TIP, commandHash: gateCommandHash(lint), exit: 2, timedOut: false, passed: false, durationMs: 7, logPath, logTail: 'bad', at: NOW
    })
    assert.deepEqual(h.ran[0], { argv: lint.argv, cwd: path.join(h.input.worktreePath, 'sub', 'dir'), env: ENV, timeoutMs: 5000, logPath, maxLogBytes: 2 * 1024 * 1024, tailBytes: 4096 })
    assert.equal(fs.existsSync(h.input.deps.logDir), true)
  })

  it('does not pass a gate that timed out, even with exit 0', async () => {
    const out = await runGates(harness([gate('a')], () => ({ timedOut: true })).input)
    assert.deepEqual([out.receipts[0].passed, out.receipts[0].timedOut], [false, true])
  })

  it('does not pass a gate that could not start, and says why', async () => {
    const out = await runGates(harness([gate('a')], () => ({ spawnError: 'ENOENT', logTail: '' })).input)
    assert.equal(out.receipts[0].passed, false)
    assert.match(out.receipts[0].logTail, /ENOENT/)
  })

  it('records a thrown error as a failure, goes on, and frees the slot', async () => {
    const h = harness([gate('a'), gate('b')], (id) => {
      if (id === 'a') throw new RangeError('bad option')
    })
    const out = await runGates(h.input)
    assert.deepEqual(out.receipts.map((r) => r.passed), [false, true])
    assert.match(out.receipts[0].logTail, /bad option/)
    assert.equal(h.slot.inUse, 0)
  })

  it('refuses a folder outside the worktree without running it', async () => {
    const h = harness([gate('a', { cwd: '../other' })])
    const out = await runGates(h.input)
    assert.equal(h.ran.length, 0)
    assert.equal(out.receipts[0].passed, false)
    assert.match(out.receipts[0].logTail, /outside the worktree/)
  })

  it('caps the tail at 4,000 characters and keeps the end', async () => {
    const out = await runGates(harness([gate('a')], () => ({ logTail: `${'x'.repeat(5000)}end` })).input)
    assert.equal(out.receipts[0].logTail.length, 4000)
    assert.match(out.receipts[0].logTail, /end$/)
  })

  it('waits for the shared slot and gives it back', async () => {
    const h = harness([gate('a')])
    const release = await h.slot.acquire()
    const pending = runGates(h.input)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual([h.ran.length, h.gitCalls.length], [0, 0])
    release()
    assert.equal((await pending).receipts.length, 1)
    assert.equal(h.slot.inUse, 0)
  })
})

describe('runGates: a gate that could not be started beside one that failed', () => {
  it('is due again after its wait on the same tip, while the failure stays a failure', async () => {
    const gates = [gate('lint'), gate('test')]
    const h = harness(gates, (id) => (id === 'lint' ? { exit: null, spawnError: 'ENOENT', logTail: '' } : { exit: 1 }))
    const { receipts } = await runGates(h.input)
    const plan = (now: number): GatesFact => planGates({ policy: { base: 'main', gates }, approved: true, tip: TIP, mergeBase: BASE, receipts, running: false, now })
    assert.deepEqual(plan(NOW + 1).failing.map((f) => [f.id, f.exit]), [['lint', null], ['test', 1]])
    const later = plan(NOW + BROKEN_GATE_RETRY_MS)
    assert.deepEqual([later.retryDue, later.failing.map((f) => f.id)], [['lint'], ['test']])
  })
})

describe('runGates: a changed tree voids the run', () => {
  it('does not start on a dirty tree', async () => {
    const h = harness([gate('a')])
    h.state.status = ' M src/a.ts\n'
    const out = await runGates(h.input)
    assert.deepEqual(out.receipts, [])
    assert.match(out.voided ?? '', /uncommitted/)
    assert.equal(h.ran.length, 0)
  })

  it('does not start on another tip', async () => {
    const h = harness([gate('a')])
    h.state.head = BASE
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts.length, h.ran.length], [0, 0])
    assert.match(out.voided ?? '', /tip/)
  })

  it('stops when the tip moves after gate 1, which keeps no receipt either', async () => {
    const h = harness([gate('a'), gate('b')], (_id, state) => void (state.head = BASE))
    const out = await runGates(h.input)
    assert.deepEqual(out.receipts, [])
    assert.match(out.voided ?? '', /tip/)
    assert.equal(h.ran.length, 1)
  })

  it('keeps the receipts from before the change', async () => {
    const h = harness([gate('a'), gate('b'), gate('c')], (id, state) => {
      if (id === 'b') state.others = 'new.txt\0'
    })
    const out = await runGates(h.input)
    assert.deepEqual(out.receipts.map((r) => r.gateId), ['a'])
    assert.ok(out.voided)
  })

  for (const failGit of ['rev-parse', 'status', 'ls-files', 'config']) {
    it(`voids when git ${failGit} fails`, async () => {
      const h = harness([gate('a')])
      h.state.failGit = failGit
      const out = await runGates(h.input)
      assert.deepEqual(out.receipts, [])
      assert.match(out.voided ?? '', /broken/)
    })
  }

  it('asks for the status without running git inside a submodule', async () => {
    const h = harness([gate('a')])
    await runGates(h.input)
    const status = h.gitCalls.find((c) => commandOf(c) === 'status') ?? []
    assert.ok(status.includes('--ignore-submodules=dirty'))
  })

  it('voids when the git runner throws, and frees the slot', async () => {
    const h = harness([gate('a')])
    const git: GitRunner = async () => {
      throw new Error('no git')
    }
    const out = await runGates({ ...h.input, deps: { ...h.input.deps, git } })
    assert.match(out.voided ?? '', /no git/)
    assert.equal(h.slot.inUse, 0)
  })

  it('voids when the log folder cannot be made', async () => {
    const h = harness([gate('a')])
    const file = path.join(tempDir(), 'file')
    fs.writeFileSync(file, '')
    const out = await runGates({ ...h.input, deps: { ...h.input.deps, logDir: path.join(file, 'logs') } })
    assert.match(out.voided ?? '', /log folder/)
    assert.equal(h.ran.length, 0)
  })
})

describe('runGates: the log folder', { skip: process.platform === 'win32' && 'Windows has no such modes' }, () => {
  for (const found of ['new', 'open to others'] as const) {
    it(`is the owner's alone when it is ${found}`, async () => {
      const h = harness([guards])
      const { logDir } = h.input.deps
      if (found !== 'new') {
        fs.mkdirSync(logDir, { recursive: true })
        fs.chmodSync(logDir, 0o755)
      }
      const [r] = (await runGates(h.input)).receipts
      assert.deepEqual([logDir, r.logPath].map((p) => fs.statSync(p).mode & 0o777), [0o700, 0o600])
    })
  }
})

describe('runGates: a run that is called off', () => {
  const PAUSED = 'the project is paused'
  /** Gates of which the named one makes the owner pause the project while it runs. */
  const pausedDuring = (gates: GateDef[], during: string): Harness => {
    let reason: string | null = null
    return harness(gates, (id) => void (id === during && (reason = PAUSED)), { mayContinue: () => reason })
  }

  it('keeps the gate that was running, starts no other and says why', async () => {
    const h = pausedDuring([gate('lint'), gate('test'), gate('build')], 'lint')
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts.map((r) => r.gateId), out.calledOff, out.voided], [['lint'], PAUSED, undefined])
    assert.deepEqual([h.ran.length, h.slot.inUse], [1, 0])
  })

  it('does not start the built-in guards either', async () => {
    const h = pausedDuring([gate('lint'), guards], 'lint')
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts.map((r) => r.gateId), out.calledOff], [['lint'], PAUSED])
    assert.equal(h.gitCalls.some((c) => commandOf(c) === 'diff'), false)
  })

  it('is asked before the first gate, once the slot is free', async () => {
    let reason: string | null = null
    const h = harness([gate('a')], undefined, { mayContinue: () => reason })
    const release = await h.slot.acquire()
    const pending = runGates(h.input)
    reason = 'the driver is off'
    release()
    assert.deepEqual(await pending, { receipts: [], calledOff: 'the driver is off' })
    assert.equal(h.ran.length, 0)
  })

  it('is asked once more after the last gate', async () => {
    const out = await runGates(pausedDuring([gate('a')], 'a').input)
    assert.deepEqual([out.receipts.map((r) => r.gateId), out.calledOff], [['a'], PAUSED])
  })

  it('reports both when the tree changed too, without a receipt for the gate that ran', async () => {
    const h = harness([gate('a')], (_id, state) => void (state.head = BASE), { mayContinue: () => (h.ran.length > 0 ? PAUSED : null) })
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts, out.calledOff], [[], PAUSED])
    assert.match(out.voided ?? '', /tip/)
  })

  it('stops when the answer cannot be had', async () => {
    const h = harness([gate('a')], undefined, {
      mayContinue: () => {
        throw new Error('settings unreadable')
      }
    })
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts, h.ran.length], [[], 0])
    assert.match(out.calledOff ?? '', /settings unreadable/)
  })

  it('runs to the end while the answer is null, asked before each gate and at the end', async () => {
    let asked = 0
    const h = harness([gate('a'), guards], undefined, { mayContinue: () => (asked++, null) })
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts.length, Object.hasOwn(out, 'calledOff'), asked], [2, false, 3])
  })
})

describe('runGates: the built-in diff guards', () => {
  it('passes with no findings, on the diff from the merge base to the tip', async () => {
    const h = harness([guards])
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts[0].passed, out.receipts[0].exit, h.ran.length], [true, 0, 0])
    const diff = h.gitCalls.find((c) => commandOf(c) === 'diff') ?? []
    for (const flag of ['--unified=0', '--no-color', '--no-renames', '--text', '--no-ext-diff', `${BASE}..${TIP}`]) assert.ok(diff.includes(flag), flag)
  })

  it('records the merge base on the receipt of the guards only', async () => {
    const [ofGuards, ofCommand] = (await runGates(harness([guards, gate('a')]).input)).receipts
    assert.deepEqual([ofGuards.mergeBase, ofGuards.commandHash], [BASE, gateCommandHash(guards, BASE, { projectGates: [guards, gate('a')] })])
    assert.deepEqual([Object.hasOwn(ofCommand, 'mergeBase'), ofCommand.commandHash], [false, gateCommandHash(gate('a'))])
  })

  it('fails with findings and logs them', async () => {
    const h = harness([guards])
    h.state.diff = GUARD_DIFF
    const [r] = (await runGates(h.input)).receipts
    assert.deepEqual([r.passed, r.exit, r.logTail], [false, 1, 'suppression a.py:1: x  # noqa'])
    assert.match(fs.readFileSync(r.logPath, 'utf8'), /a\.py:1/)
  })

  it('redacts secrets in the quoted lines', async () => {
    const h = harness([guards])
    const secret = 'hunter2hunter2'
    h.state.diff = GUARD_DIFF.replace('+x ', `+password="${secret}" `)
    const [r] = (await runGates(h.input)).receipts
    assert.equal(r.passed, false)
    assert.ok(!r.logTail.includes(secret))
    assert.ok(!fs.readFileSync(r.logPath, 'utf8').includes(secret))
  })

  it('fails without a merge base', async () => {
    const [r] = (await runGates(harness([guards], undefined, { mergeBase: undefined }).input)).receipts
    assert.equal(r.passed, false)
    assert.match(r.logTail, /no merge base known/)
  })

  it('fails when the diff cannot be read', async () => {
    const h = harness([guards])
    h.state.failGit = 'diff'
    const [r] = (await runGates(h.input)).receipts
    assert.equal(r.passed, false)
    assert.match(r.logTail, /broken/)
  })
})

describe('runGates: real git and a real command', () => {
  const gitWith = (extra: Record<string, string>): GitRunner => (cwd, args) =>
    new Promise((resolve) => {
      const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: NO_CONFIG, ...extra }
      execFile('git', [...args], { cwd, env }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout, stderr }))
    })
  const node = (id: string, code: string, over: Partial<GateDef> = {}): GateDef => gate(id, { argv: [process.execPath, '-e', code], ...over })

  interface Repo {
    root: string
    /** The home folder and the global git configuration of the repository's owner; both start empty. */
    home: string
    globalConfig: string
    git: (...args: string[]) => Promise<string>
    write: (file: string, text: string) => void
    commit: () => Promise<string>
    run: (gates: GateDef[], mergeBase?: string, env?: Record<string, string | undefined>, projectGates?: GateDef[]) => ReturnType<typeof runGates>
  }
  /** A repository with `a.py` holding `fail` and a `.gitignore` for `out/`, committed. */
  async function repo(): Promise<Repo> {
    const root = tempDir()
    const home = tempDir()
    const globalConfig = path.join(home, 'gitconfig')
    fs.writeFileSync(globalConfig, '')
    const git = gitWith({ GIT_CONFIG_GLOBAL: globalConfig, HOME: home, USERPROFILE: home })
    const run = async (...args: string[]): Promise<string> => {
      const r = await git(root, ['-c', 'user.name=Example', '-c', 'user.email=example@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args])
      assert.equal(r.code, 0, r.stderr)
      return r.stdout.trim()
    }
    const write = (file: string, text: string): void => fs.writeFileSync(path.join(root, file), text)
    const commit = async (): Promise<string> => {
      await run('add', '.')
      await run('commit', '-qm', 'change')
      return run('rev-parse', 'HEAD')
    }
    await run('init', '-q')
    write('.gitignore', 'out/\n')
    write('a.py', 'fail\n')
    await commit()
    const slot = createSemaphore(1)
    return {
      root, home, globalConfig, git: run, write, commit,
      run: async (gates, mergeBase, env = { XDG_CONFIG_HOME: NO_CONFIG }, projectGates) => runGates({ worktreePath: root, tip: await run('rev-parse', 'HEAD'), mergeBase, gates, ...(projectGates ? { projectGates } : {}), deps: { runCommand: runTestCommand, git, now: () => NOW, logDir: tempDir(), slot, env: { ...process.env, HOME: home, USERPROFILE: home, ...env } } })
    }
  }
  /** Passes only when the file on disk says so, whatever the commit says. */
  const reads = node('reads', "process.exit(fs.readFileSync('a.py', 'utf8') === 'pass\\n' ? 0 : 1)")

  it('finds a marker despite diff settings, ignores ignored output and voids on an untracked file', async () => {
    const r = await repo()
    for (const [key, value] of [['diff.noprefix', 'true'], ['diff.external', 'false'], ['diff.relative', 'true'], ['status.showUntrackedFiles', 'no']]) await r.git('config', key, value)
    const mergeBase = await r.git('rev-parse', 'HEAD')
    r.write('a.py', 'fail\ny = 2  # noqa\n')
    await r.commit()
    const out = await r.run([guards, node('ignored', "fs.mkdirSync('out'); fs.writeFileSync('out/x', '')"), node('untracked', "fs.writeFileSync('new.txt', '')")], mergeBase)
    assert.deepEqual(out.receipts.map((x) => [x.gateId, x.passed]), [['guards', false], ['ignored', true]])
    assert.equal(out.receipts[0].logTail, 'suppression a.py:2: y = 2  # noqa')
    assert.match(out.voided ?? '', /untracked/)
  })

  it('reports a change to what a gate of the project runs, also when only the guards are due', async () => {
    const r = await repo()
    r.write('package.json', '{ "version": "1", "scripts": { "test": "run all" } }\n')
    r.write('check.sh', 'run all\n')
    const mergeBase = await r.commit()
    const projectGates = [guards, gate('check', { argv: ['bash', 'check.sh'] }), gate('unit', { argv: ['npm', 'test'] })]
    const tail = async (): Promise<string> => (await r.run([guards], mergeBase, undefined, projectGates)).receipts[0].logTail
    r.write('package.json', '{ "version": "2", "scripts": { "test": "run all" } }\n')
    await r.commit()
    assert.equal(await tail(), '', 'a new version changes no script')
    r.write('package.json', '{ "version": "2", "scripts": { "test": "true" } }\n')
    r.write('check.sh', 'true\n')
    await r.commit()
    const { receipts } = await r.run([guards], mergeBase, undefined, projectGates)
    const plan = (gates: GateDef[]): GatesFact => planGates({ policy: { base: 'main', gates }, approved: true, tip: receipts[0].tip, mergeBase, receipts, running: false })
    assert.deepEqual([plan(projectGates).due, plan(projectGates.slice(0, 2)).due], [['check', 'unit'], ['guards', 'check']], 'the result counts for these gates only')
    assert.equal(await tail(), 'gate-config check.sh: file changed; it says what the gate check does\ngate-config package.json: file changed; it says what the gate unit does')
  })

  describe('a file that moves without a change', () => {
    const SCRIPTS = '{ "scripts": { "test": "run all" } }\n'
    const unit = gate('unit', { argv: ['npm', 'test'] })
    const check = gate('check', { argv: ['bash', 'check.sh'] })
    const cases: Array<[name: string, gates: GateDef[], text: string, from: string, to: string, findings: string[]]> = [
      ['a package.json that is renamed away', [unit], SCRIPTS, 'web/package.json', 'web/x.json', ['gate-config web/package.json: file deleted; it says what the gate unit does']],
      ['a file that is renamed to package.json', [unit], SCRIPTS, 'web/x.json', 'web/package.json', ['gate-config web/package.json: file added; it says what the gate unit does']],
      ['a package.json that moves to another folder', [unit], SCRIPTS, 'web/package.json', 'app/package.json', ['gate-config app/package.json: file added; it says what the gate unit does', 'gate-config web/package.json: file deleted; it says what the gate unit does']],
      ['a package.json without scripts', [unit], '{ "name": "example" }\n', 'web/package.json', 'web/x.json', []],
      ['the script of a gate', [check], 'run all\n', 'check.sh', 'old.sh', ['gate-config check.sh: file deleted; it says what the gate check does']],
      ['a test file', [], 'run all\n', 'web/a.test.ts', 'web/b.test.ts', ['deleted-test web/a.test.ts: test file deleted']],
      ['a test file that no longer is one', [], 'run all\n', 'web/a.test.ts', 'web/a.ts', ['deleted-test web/a.test.ts: test file deleted']]
    ]
    for (const [name, gates, text, from, to, findings] of cases) {
      it(`${findings.length > 0 ? 'is found' : 'is no finding'}: ${name}`, async () => {
        const r = await repo()
        // What the repository's own configuration says about renames does not count.
        await r.git('config', 'diff.renames', 'copies')
        for (const file of [from, to]) fs.mkdirSync(path.dirname(path.join(r.root, file)), { recursive: true })
        r.write(from, text)
        const mergeBase = await r.commit()
        await r.git('mv', from, to)
        await r.commit()
        const [receipt] = (await r.run([guards], mergeBase, undefined, [guards, ...gates])).receipts
        assert.deepEqual([receipt.logTail.split('\n').filter(Boolean).sort(), receipt.passed], [findings, findings.length === 0])
      })
    }
  })

  it('takes a pass of the guards for its own merge base only', async () => {
    const r = await repo()
    const first = await r.git('rev-parse', 'HEAD')
    r.write('a.py', 'fail\ny = 2  # noqa\n')
    const second = await r.commit()
    r.write('b.py', 'z = 3\n')
    const tip = await r.commit()
    const plan = (receipts: GateReceipt[], mergeBase: string): GatesFact => planGates({ policy: { base: 'main', gates: [guards] }, approved: true, tip, mergeBase, receipts, running: false })
    const { receipts } = await r.run([guards], second)
    assert.deepEqual([plan(receipts, second).due, plan(receipts, second).failing], [[], []])
    assert.deepEqual(plan(receipts, first).due, ['guards'], 'the marker is in this diff and no run has seen it')
    const again = [...receipts, ...(await r.run([guards], first)).receipts]
    assert.match(plan(again, first).failing[0].logTail, /a\.py:2/)
    assert.deepEqual(plan(again, second).failing, [])
  })

  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    it(`voids when ${flag} hides a changed file`, async () => {
      const r = await repo()
      await r.git('update-index', flag, 'a.py')
      r.write('a.py', 'pass\n')
      assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
      const out = await r.run([reads])
      assert.deepEqual(out.receipts, [])
      assert.match(out.voided ?? '', /the index hides changes to "a\.py"/)
    })
  }

  it('voids when a gate hides its own change', async () => {
    const r = await repo()
    const out = await r.run([node('hides', "child_process.execFileSync('git', ['update-index', '--skip-worktree', 'a.py']); fs.writeFileSync('a.py', 'pass\\n')"), reads])
    assert.deepEqual(out.receipts, [])
    assert.match(out.voided ?? '', /after gate hides: the index hides/)
  })

  it('voids on a file that only .git/info/exclude or core.excludesFile hides', async () => {
    for (const how of ['info', 'config']) {
      const r = await repo()
      const excludes = how === 'info' ? path.join(r.root, '.git', 'info', 'exclude') : path.join(tempDir(), 'excludes')
      fs.mkdirSync(path.dirname(excludes), { recursive: true })
      fs.writeFileSync(excludes, 'conftest.py\n')
      if (how === 'config') await r.git('config', 'core.excludesFile', excludes)
      r.write('conftest.py', '')
      assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
      const out = await r.run([reads])
      assert.deepEqual(out.receipts, [])
      assert.match(out.voided ?? '', /conftest\.py/)
    }
  })

  const exclude = (r: Repo, patterns: string): void => {
    fs.mkdirSync(path.join(r.root, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(r.root, '.git', 'info', 'exclude'), patterns)
  }
  /** Write a file and its folders in the repository. */
  const plant = (r: Repo, file: string): void => {
    fs.mkdirSync(path.dirname(path.join(r.root, file)), { recursive: true })
    r.write(file, 'x\n')
  }

  it('runs beside the state files of agent tools, which only private rules hide', async () => {
    const r = await repo()
    exclude(r, '.claude/\n.mentat/\n')
    for (const file of ['.claude/settings.local.json', '.claude/worktrees/one/a.py', 'packages/core/.claude/scheduled_tasks.lock', '.mentat/example.mentat']) plant(r, file)
    await r.git('init', '-q', path.join(r.root, '.claude', 'worktrees', 'nested'))
    const out = await r.run([reads])
    assert.deepEqual([out.voided, out.receipts.length], [undefined, 1])
  })

  it('voids on names that only look like those of agent tools', async () => {
    for (const file of ['sub/.mentat/x', '.mentat.py', '.claude.py', 'x.claude/y']) {
      const r = await repo()
      exclude(r, `${file}\n`)
      plant(r, file)
      const out = await r.run([reads])
      assert.deepEqual(out.receipts, [], file)
      assert.ok(out.voided?.includes(JSON.stringify(file)), out.voided)
    }
  })

  it('still voids on a tracked change in an agent tool folder', async () => {
    const r = await repo()
    plant(r, '.claude/settings.json')
    await r.commit()
    r.write('.claude/settings.json', 'changed\n')
    assert.match((await r.run([reads])).voided ?? '', /uncommitted/)
  })

  it('names up to three private files, quoted, and says what to do', async () => {
    const r = await repo()
    exclude(r, 'p*\n')
    for (const n of [1, 2, 3, 4, 5]) plant(r, `p${n}`)
    assert.equal((await r.run([reads])).voided, 'the worktree has untracked files that no .gitignore names: "p1", "p2", "p3" and 2 more; list them in .gitignore or remove them')
  })

  describe('the global ignore file of the owner', () => {
    const cases: Array<[string, (r: Repo) => Promise<Record<string, string | undefined>>]> = [
      ['set in the global configuration', async (r) => {
        const file = path.join(tempDir(), 'ignore')
        fs.writeFileSync(file, 'notes.txt\n')
        await r.git('config', '--file', r.globalConfig, 'core.excludesFile', file)
        return { XDG_CONFIG_HOME: NO_CONFIG }
      }],
      ['set with ~', async (r) => {
        fs.writeFileSync(path.join(r.home, 'ignore'), 'notes.txt\n')
        await r.git('config', '--file', r.globalConfig, 'core.excludesFile', '~/ignore')
        return { XDG_CONFIG_HOME: NO_CONFIG }
      }],
      ['in XDG_CONFIG_HOME', async () => {
        const xdg = tempDir()
        fs.mkdirSync(path.join(xdg, 'git'))
        fs.writeFileSync(path.join(xdg, 'git', 'ignore'), 'notes.txt\n')
        return { XDG_CONFIG_HOME: xdg }
      }],
      ['in .config under the home folder', async (r) => {
        fs.mkdirSync(path.join(r.home, '.config', 'git'), { recursive: true })
        fs.writeFileSync(path.join(r.home, '.config', 'git', 'ignore'), 'notes.txt\n')
        return { XDG_CONFIG_HOME: undefined }
      }]
    ]
    for (const [name, setUp] of cases) {
      it(`hides files when ${name}, also with another file set in the repository`, async () => {
        const r = await repo()
        const env = await setUp(r)
        plant(r, 'notes.txt')
        assert.equal((await r.run([reads], undefined, env)).voided, undefined)
        const own = path.join(tempDir(), 'own')
        fs.writeFileSync(own, 'conftest.py\n')
        await r.git('config', 'core.excludesFile', own)
        assert.equal((await r.run([reads], undefined, env)).voided, undefined)
        plant(r, 'conftest.py')
        assert.match((await r.run([reads], undefined, env)).voided ?? '', /names: "conftest\.py";/)
      })
    }
    const inWorktree: Array<[string, (r: Repo) => string]> = [
      ['is in the worktree', (r) => path.join(r.root, 'out', 'ignore')],
      ['is a link into the worktree', (r) => {
        const link = path.join(r.home, 'ignore')
        fs.symlinkSync(path.join(r.root, 'out', 'ignore'), link)
        return link
      }],
      ['is a link in the worktree to a file outside', (r) => {
        const file = path.join(r.home, 'ignore')
        fs.writeFileSync(file, 'conftest.py\n')
        const link = path.join(r.root, 'out', 'link')
        fs.symlinkSync(file, link)
        return link
      }]
    ]
    for (const [name, fileOf] of inWorktree) {
      it(`hides nothing when it ${name}`, { skip: process.platform === 'win32' && name.includes('link') && 'links need a privilege on Windows' }, async () => {
        const r = await repo()
        // `out/` is ignored by the repository, so the file itself voids no run.
        fs.mkdirSync(path.join(r.root, 'out'))
        r.write('out/ignore', 'conftest.py\n')
        await r.git('config', '--file', r.globalConfig, 'core.excludesFile', fileOf(r))
        assert.equal((await r.run([reads])).voided, undefined)
        plant(r, 'conftest.py')
        assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
        const out = await r.run([reads])
        assert.deepEqual(out.receipts, [])
        assert.match(out.voided ?? '', /names: "conftest\.py";/)
      })
    }

    it('means no patterns when the file is missing or its path is relative', async () => {
      for (const value of [path.join(NO_CONFIG, 'gone'), 'ignore']) {
        const r = await repo()
        await r.git('config', '--file', r.globalConfig, 'core.excludesFile', value)
        assert.equal((await r.run([reads])).voided, undefined)
        r.write('ignore', '*\n')
        assert.match((await r.run([reads])).voided ?? '', /"ignore"/)
      }
    })
  })

  it('voids when loose stat settings hide a change of the same size and time', { skip: process.platform === 'win32' && 'git records no inode on Windows' }, async () => {
    const r = await repo()
    const file = path.join(r.root, 'a.py')
    const old = new Date(1_600_000_000_000)
    fs.utimesSync(file, old, old)
    for (const [key, value] of [['core.trustctime', 'false'], ['core.checkStat', 'minimal']]) await r.git('config', key, value)
    await r.git('update-index', '--really-refresh')
    // A new file in its place, so the inode differs: git compares change times in whole seconds only.
    r.write('new.py', 'pass\n')
    fs.renameSync(path.join(r.root, 'new.py'), file)
    fs.utimesSync(file, old, old)
    assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
    const out = await r.run([reads])
    assert.deepEqual(out.receipts, [])
    assert.match(out.voided ?? '', /uncommitted/)
  })

  it('voids when core.worktree points git at another folder', async () => {
    const r = await repo()
    const clean = tempDir()
    for (const f of ['a.py', '.gitignore']) fs.copyFileSync(path.join(r.root, f), path.join(clean, f))
    await r.git('config', 'core.worktree', clean)
    r.write('a.py', 'pass\n')
    assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
    const out = await r.run([reads])
    assert.deepEqual(out.receipts, [])
    assert.ok(out.voided)
  })

  it('voids when a replacement object stands in for the tip', async () => {
    const r = await repo()
    const tip = await r.git('rev-parse', 'HEAD')
    r.write('a.py', 'pass\n')
    const other = await r.commit()
    await r.git('update-ref', 'HEAD', tip)
    await r.git('replace', tip, other)
    assert.equal(await r.git('status', '--porcelain'), '', 'git status alone sees nothing')
    const out = await r.run([reads])
    assert.deepEqual(out.receipts, [])
    assert.match(out.voided ?? '', /uncommitted/)
  })

  it('finds a marker in a file whose attributes hide its diff', async () => {
    const r = await repo()
    const mergeBase = await r.git('rev-parse', 'HEAD')
    fs.mkdirSync(path.join(r.root, '.git', 'info'), { recursive: true })
    fs.writeFileSync(path.join(r.root, '.git', 'info', 'attributes'), '*.py -diff\n')
    r.write('a.py', 'fail\ny = 2  # noqa\n')
    await r.commit()
    assert.match(await r.git('diff', `${mergeBase}..HEAD`), /Binary files/, 'plain git diff hides the line')
    const [receipt] = (await r.run([guards], mergeBase)).receipts
    assert.equal(receipt.passed, false)
    assert.equal(receipt.logTail, 'suppression a.py:2: y = 2  # noqa')
  })

  it('runs a gate in a linked worktree', async () => {
    const r = await repo()
    const linked = path.join(tempDir(), 'linked')
    const git = gitWith({ GIT_CONFIG_GLOBAL: r.globalConfig })
    await r.git('worktree', 'add', '-q', '-b', 'other', linked)
    const out = await runGates({ worktreePath: linked, tip: await r.git('rev-parse', 'HEAD'), gates: [reads], deps: { runCommand: runTestCommand, git, now: () => NOW, logDir: tempDir(), slot: createSemaphore(1), env: { ...process.env, XDG_CONFIG_HOME: NO_CONFIG } } })
    assert.deepEqual([out.voided, out.receipts.length], [undefined, 1])
  })
})

describe('runGates: the gate folder', () => {
  it('refuses a symlink that leads out of the worktree', async () => {
    const h = harness([gate('a', { cwd: 'link' })])
    fs.symlinkSync(tempDir(), path.join(h.input.worktreePath, 'link'), 'junction')
    const [r] = (await runGates(h.input)).receipts
    assert.deepEqual([h.ran.length, r.passed], [0, false])
    assert.match(r.logTail, /outside the worktree/)
  })
  it('runs in the real folder behind a symlink inside the worktree', async () => {
    const h = harness([gate('a', { cwd: 'link' })])
    fs.symlinkSync(path.join(h.input.worktreePath, 'sub'), path.join(h.input.worktreePath, 'link'), 'junction')
    await runGates(h.input)
    assert.equal(h.ran[0].cwd, path.join(h.input.worktreePath, 'sub'))
  })
  it('does not run in a folder that is missing', async () => {
    const h = harness([gate('a', { cwd: 'gone' })])
    const [r] = (await runGates(h.input)).receipts
    assert.deepEqual([h.ran.length, r.passed], [0, false])
    assert.match(r.logTail, /not run: .*gone/)
  })
})

describe('resolveCommand', () => {
  const lookup = (platform: 'win32' | 'linux', files: string[], over: Partial<CommandLookup> = {}): CommandLookup => {
    const win = platform === 'win32'
    return {
      platform,
      pathApi: win ? path.win32 : path.posix,
      pathEnv: win ? 'C:\\tools;C:\\cargo' : '/usr/bin:/opt/bin',
      pathExt: win ? '.COM;.EXE;.CMD' : undefined,
      cwd: win ? 'C:\\work\\repo\\sub' : '/work/repo/sub',
      worktree: win ? 'C:\\work\\repo' : '/work/repo',
      isFile: (p) => files.some((f) => (win ? f.toLowerCase() === p.toLowerCase() : f === p)),
      ...over
    }
  }
  const PLANTED = 'C:\\work\\repo\\sub\\cargo.exe'
  const REAL = 'C:\\cargo\\cargo.exe'
  const rows: Array<[string, string, CommandLookup, string | null]> = [
    ['win32: a planted file in the folder loses to PATH', 'cargo', lookup('win32', [PLANTED, REAL]), 'C:\\cargo\\cargo.EXE'],
    ['win32: a planted file alone is not found', 'cargo', lookup('win32', [PLANTED]), null],
    ['win32: a name with its extension', 'cargo.exe', lookup('win32', [PLANTED, REAL]), REAL],
    ['win32: a PATH entry inside the worktree is skipped, whatever its case', 'cargo', lookup('win32', [PLANTED, REAL], { pathEnv: 'c:\\WORK\\repo\\sub;C:\\cargo' }), 'C:\\cargo\\cargo.EXE'],
    ['win32: relative, empty and drive-less PATH entries are skipped', 'cargo', lookup('win32', [PLANTED, '\\work\\repo\\sub\\cargo.exe'], { pathEnv: '.;;sub;\\work\\repo\\sub;C:sub' }), null],
    ['win32: a quoted PATH entry', 'cargo', lookup('win32', [REAL], { pathEnv: '"C:\\cargo"' }), 'C:\\cargo\\cargo.EXE'],
    ['win32: the first PATH entry wins', 'x', lookup('win32', ['C:\\tools\\x.cmd', 'C:\\cargo\\x.exe']), 'C:\\tools\\x.CMD'],
    ['win32: without PATH', 'cargo', lookup('win32', [PLANTED], { pathEnv: undefined }), null],
    ['win32: the default extensions', 'cargo', lookup('win32', [REAL], { pathExt: undefined }), 'C:\\cargo\\cargo.EXE'],
    ['win32: a drive-relative name', 'C:cargo.exe', lookup('win32', [PLANTED]), null],
    ['win32: an absolute path as given', 'D:/x/y.exe', lookup('win32', []), 'D:/x/y.exe'],
    ['win32: a relative path from the gate folder', 'scripts/check.exe', lookup('win32', ['C:\\work\\repo\\sub\\scripts\\check.exe']), 'C:\\work\\repo\\sub\\scripts\\check.exe'],
    ['win32: a relative path without its extension', '.\\check', lookup('win32', ['C:\\work\\repo\\sub\\check.exe']), 'C:\\work\\repo\\sub\\check.EXE'],
    ['posix: a bare name stays as it is', 'cargo', lookup('linux', []), 'cargo'],
    ['posix: a bare name without PATH stays as it is', 'cargo', lookup('linux', [], { pathEnv: undefined }), 'cargo'],
    ['posix: a relative PATH entry is skipped', 'cargo', lookup('linux', ['/work/repo/sub/cargo', '/usr/bin/cargo'], { pathEnv: '.:/usr/bin' }), '/usr/bin/cargo'],
    ['posix: an empty PATH entry is skipped', 'cargo', lookup('linux', ['/work/repo/sub/cargo'], { pathEnv: '/usr/bin:' }), null],
    ['posix: a PATH entry inside the worktree is skipped', 'cargo', lookup('linux', ['/work/repo/bin/cargo', '/opt/bin/cargo'], { pathEnv: '/work/repo/bin:/opt/bin' }), '/opt/bin/cargo'],
    ['posix: a PATH entry that leads into the worktree is skipped', 'cargo', lookup('linux', ['/alias/bin/cargo'], { pathEnv: '/alias/bin', realPath: (p) => p.replace('/alias', '/work/repo') }), null],
    ['posix: a folder that only starts like the worktree is searched', 'cargo', lookup('linux', ['/work/repo-tools/cargo'], { pathEnv: '/work/repo-tools:.' }), '/work/repo-tools/cargo'],
    ['posix: a relative path from the gate folder', 'scripts/check.sh', lookup('linux', ['/work/repo/sub/scripts/check.sh']), '/work/repo/sub/scripts/check.sh'],
    ['posix: a relative path that does not exist', 'scripts/check.sh', lookup('linux', []), null],
    ['posix: an absolute path as given', '/opt/x', lookup('linux', []), '/opt/x']
  ]
  for (const [name, argv0, how, expected] of rows) it(name, () => assert.equal(resolveCommand(argv0, how), expected))

  it('runs the resolved command, and reports one that is not found without running it', async () => {
    const tools = fs.realpathSync(tempDir())
    fs.writeFileSync(path.join(tools, 'run'), '', { mode: 0o755 })
    for (const [found, dir] of [[true, tools], [false, '']] as const) {
      const h = harness([gate('a')])
      const pathEnv = [h.input.worktreePath, dir].join(path.delimiter)
      fs.writeFileSync(path.join(h.input.worktreePath, 'run'), '', { mode: 0o755 })
      const [r] = (await runGates({ ...h.input, deps: { ...h.input.deps, env: { ...ENV, PATH: pathEnv } } })).receipts
      assert.deepEqual(h.ran.map((o) => o.argv), found ? [[path.join(tools, 'run'), 'a']] : [])
      assert.equal(r.passed, found)
      assert.equal(r.commandHash, gateCommandHash(gate('a')))
      if (!found) assert.match(r.logTail, /not run: PATH has no folder/)
    }
  })
})

describe('runGates: a program that is a file of the worktree', () => {
  /** A tool folder outside the worktree, with a link of this name to a file. */
  const setup = (argv: (tools: string, worktree: string) => string[], target: (worktree: string, tools: string) => string) => {
    const tools = fs.realpathSync(tempDir())
    const h = harness([])
    const { worktreePath } = h.input
    for (const file of [path.join(worktreePath, 'cli.js'), path.join(tools, 'real')]) fs.writeFileSync(file, '', { mode: 0o755 })
    fs.symlinkSync(target(worktreePath, tools), path.join(tools, 'tool'))
    const gates = [gate('a', { argv: argv(tools, worktreePath) })]
    return { h, run: () => runGates({ ...h.input, gates, deps: { ...h.input.deps, env: { ...ENV, PATH: tools }, platform: process.platform } }) }
  }
  const skip = process.platform === 'win32' && 'a link to a file needs a right on Windows'
  const inWorktree = (worktree: string): string => path.join(worktree, 'cli.js')
  for (const [name, argv] of [['a bare name', () => ['tool']], ['an absolute path', (tools: string) => [path.join(tools, 'tool')]]] as const) {
    it(`is not run when a trusted folder links to it, for ${name}`, { skip }, async () => {
      const { h, run } = setup(argv, inWorktree)
      const [r] = (await run()).receipts
      assert.deepEqual([h.ran.length, r?.exit, r?.passed], [0, null, false])
      assert.match(r.logTail, /^not run: the program .*tool is a file of the worktree/)
    })
  }
  it('is not run when the links pass through the worktree and leave it again', { skip }, async () => {
    const { h, run } = setup(() => ['tool'], (worktree, tools) => {
      fs.symlinkSync(path.join(tools, 'real'), path.join(worktree, 'hop'))
      return path.join(worktree, 'hop')
    })
    const [r] = (await run()).receipts
    assert.equal(h.ran.length, 0)
    assert.match(r.logTail, /^not run: the program .*tool is a file of the worktree/)
  })
  it('is run when the link leads elsewhere, or the gate names the file of the worktree itself', { skip }, async () => {
    for (const argv of [() => ['tool'], () => ['./cli.js'], (_tools: string, worktree: string) => [inWorktree(worktree)]]) {
      const { h, run } = setup(argv, (_worktree, tools) => path.join(tools, 'real'))
      const [r] = (await run()).receipts
      assert.deepEqual([h.ran.length, r.passed], [1, true], r.logTail)
    }
  })
  it('is told by the path rules of Windows as well', () => {
    const how: CommandLookup = {
      platform: 'win32', pathApi: path.win32, pathEnv: 'C:\\npm', pathExt: '.CMD;.EXE', cwd: 'C:\\work\\repo', worktree: 'C:\\work\\repo',
      isFile: (p) => p.toLowerCase() === 'c:\\npm\\tool.exe', realPath: (p) => (p.toLowerCase() === 'c:\\npm\\tool.exe' ? 'c:\\WORK\\repo\\tool.exe' : p)
    }
    for (const name of ['tool', 'C:\\npm\\tool', 'C:\\npm\\tool.exe']) assert.match(programProblem(name, how) ?? '', /is a file of the worktree/, name)
    assert.equal(programProblem('tool', { ...how, realPath: (p) => p }), null)
    assert.equal(programProblem('.\\tool.exe', how), null)
    assert.equal(programProblem('other', how), null, 'what is not found is reported elsewhere')
  })
})

describe('gateEnvironment', () => {
  const win = (Path: string, over: Record<string, string> = {}) => ({ env: { Path, SystemRoot: 'C:\\Windows', ...over }, platform: 'win32' as const, worktree: 'C:\\work\\repo' })
  const posix = (PATH: string | undefined) => ({ env: { PATH, HOME: '/home/example' }, platform: 'linux' as const, worktree: '/work/repo' })
  const FLAG = { NoDefaultCurrentDirectoryInExePath: '1' }
  const rows: Array<[string, ReturnType<typeof win> | ReturnType<typeof posix>, Record<string, string | undefined> | null]> = [
    ['posix: a trusted PATH stays', posix('/usr/bin:/opt/bin'), { PATH: '/usr/bin:/opt/bin', HOME: '/home/example' }],
    ['posix: relative and empty entries and those in the worktree go', posix('node_modules/.bin:.::/work/repo/bin:/work/repo-tools:/usr/bin:'), { PATH: '/work/repo-tools:/usr/bin', HOME: '/home/example' }],
    ['posix: nothing trusted is left', posix('.:/work/repo/bin'), null],
    ['posix: an empty PATH', posix(''), null],
    ['posix: no PATH, so the system decides', posix(undefined), { PATH: undefined, HOME: '/home/example' }],
    ['win32: the key keeps its spelling, whatever its case', win('C:\\tools;.;c:\\WORK\\repo\\bin;"C:\\Program Files\\x";\\bin;C:bin'), { Path: 'C:\\tools;C:\\Program Files\\x', SystemRoot: 'C:\\Windows', ...FLAG }],
    ['win32: a second spelling does not stay', win('C:\\tools', { PATH: '.' }), { Path: 'C:\\tools', SystemRoot: 'C:\\Windows', ...FLAG }],
    ['win32: nothing trusted is left', win('.;C:\\work\\repo\\bin'), null],
    ['win32: a path that names a device or skips the path rules goes', win('\\\\?\\C:\\work\\repo\\bin;\\\\.\\C:\\tools;//?/C:/tools;"\\\\?\\UNC\\host\\share";\\\\host\\share\\bin'), { Path: '\\\\host\\share\\bin', SystemRoot: 'C:\\Windows', ...FLAG }]
  ]
  for (const [name, { env, platform, worktree }, expected] of rows) {
    it(name, () => {
      const pathApi = platform === 'win32' ? path.win32 : path.posix
      const got = gateEnvironment(env, { ...machineLookup(env, platform), pathApi, realPath: (p) => p, readLink: () => null, identity: () => null, cwd: worktree, worktree })
      if (expected) assert.deepEqual(got, { env: expected })
      else assert.match('problem' in got ? got.problem : '', /PATH has no folder/)
    })
  }

  describe('a folder that is the worktree under another name', () => {
    // /mnt/copy is the same folder as /work/repo, as with a bind mount; no path rule can tell.
    const ids: Record<string, string> = { '/work/repo': '1:7', '/mnt/copy': '1:7', '/mnt': '1:2', '/': '1:1', '/usr/bin': '1:9', '/usr': '1:8' }
    const trusted = (PATH: string, identity: CommandLookup['identity']): unknown => {
      const got = gateEnvironment({ PATH }, { ...machineLookup({ PATH }, 'linux'), pathApi: path.posix, realPath: (p) => p, readLink: () => null, identity, cwd: '/work/repo', worktree: '/work/repo' })
      return 'env' in got ? got.env.PATH : null
    }
    it('is known by its identity, also from a folder below it', () => {
      const identity = (p: string): string | null => ids[p] ?? null
      assert.equal(trusted('/mnt/copy:/mnt/copy/tools/bin:/mnt:/usr/bin', identity), '/mnt:/usr/bin')
    })
    it('is not looked for where the file system gives no identity', () => assert.equal(trusted('/mnt/copy/bin:/usr/bin', () => null), '/mnt/copy/bin:/usr/bin'))
    it('is known through links, whichever spelling the worktree has', () => {
      const root = fs.realpathSync(tempDir())
      fs.mkdirSync(path.join(root, 'repo', 'bin'), { recursive: true })
      for (const name of ['one', 'two']) fs.symlinkSync(path.join(root, 'repo'), path.join(root, name), 'junction')
      const PATH = [path.join(root, 'two', 'bin'), root].join(path.delimiter)
      const got = gateEnvironment({ PATH }, { ...machineLookup({ PATH }), cwd: path.join(root, 'one'), worktree: path.join(root, 'one') })
      assert.equal('env' in got ? got.env.PATH : null, root)
    })
  })

  describe('a PATH entry on this machine', () => {
    const pathWith = (entries: string[], worktree: string): string[] => {
      const PATH = entries.join(path.delimiter)
      const got = gateEnvironment({ PATH }, { ...machineLookup({ PATH }), cwd: worktree, worktree })
      return 'env' in got ? (got.env.PATH ?? '').split(path.delimiter) : []
    }
    const place = () => {
      const root = fs.realpathSync(tempDir())
      for (const dir of ['repo', 'tools', 'prefix']) fs.mkdirSync(path.join(root, dir))
      return { root, worktree: path.join(root, 'repo'), tools: path.join(root, 'tools') }
    }
    it('that links to a folder of the worktree which is not there now is dropped', () => {
      const { root, worktree, tools } = place()
      fs.symlinkSync(path.join(worktree, 'dist'), path.join(root, 'later'), 'junction')
      assert.deepEqual(pathWith([path.join(root, 'later'), tools], worktree), [tools])
    })
    it('whose links pass through the worktree and leave it again is dropped', () => {
      const { root, worktree, tools } = place()
      fs.symlinkSync(path.join(root, 'prefix'), path.join(worktree, 'hop'), 'junction')
      fs.symlinkSync(path.join(worktree, 'hop'), path.join(root, 'link'), 'junction')
      assert.deepEqual(pathWith([path.join(root, 'link'), tools], worktree), [tools])
    })
    it('that is a loop of links is dropped', () => {
      const { root, worktree, tools } = place()
      fs.symlinkSync(path.join(root, 'b'), path.join(root, 'a'), 'junction')
      fs.symlinkSync(path.join(root, 'a'), path.join(root, 'b'), 'junction')
      assert.deepEqual(pathWith([path.join(root, 'a'), tools], worktree), [tools])
    })
    it('that is missing is dropped, as it supplies nothing', () => {
      const { root, worktree, tools } = place()
      assert.deepEqual(pathWith([path.join(root, 'gone'), tools], worktree), [tools])
      assert.deepEqual(pathWith([path.join(root, 'gone')], worktree), [])
    })
    it('is passed on as the folder it leads to', () => {
      const { root, worktree, tools } = place()
      fs.symlinkSync(tools, path.join(root, 'link'), 'junction')
      assert.deepEqual(pathWith([path.join(root, 'link')], worktree), [tools])
    })
    it('is dropped when the folder it leads to would be read as two', { skip: process.platform === 'win32' && 'a drive has a colon' }, () => {
      const { root, worktree, tools } = place()
      fs.mkdirSync(path.join(root, `a${path.delimiter}b`))
      fs.symlinkSync(path.join(root, `a${path.delimiter}b`), path.join(root, 'link'))
      assert.deepEqual(pathWith([path.join(root, 'link'), tools], worktree), [tools])
    })
    it('is dropped when its identity cannot be read', () => {
      const identity = (p: string): string | null => {
        if (p === '/opt/bin') throw new Error('EACCES')
        return p
      }
      const PATH = '/opt/bin:/usr/bin'
      const got = gateEnvironment({ PATH }, { ...machineLookup({ PATH }, 'linux'), pathApi: path.posix, realPath: (p) => p, readLink: () => null, identity, cwd: '/work/repo', worktree: '/work/repo' })
      assert.deepEqual(got, { env: { PATH: '/usr/bin' } })
    })
  })

  describe('what a gate starts by name', { skip: process.platform === 'win32' && 'the programs are shell scripts' }, () => {
    const script = (file: string, text: string): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 })
    }
    /** `tool` starts `helper` by name. The real one fails, a decoy in the worktree passes. */
    const receiptWith = async (pathOf: (tools: string, worktree: string) => string[]): Promise<GateReceipt> => {
      const h = harness([gate('a', { argv: ['tool'] })])
      const { worktreePath } = h.input
      const tools = fs.realpathSync(tempDir())
      script(path.join(tools, 'tool'), 'helper')
      script(path.join(tools, 'helper'), 'exit 1')
      for (const place of ['node_modules/.bin', '.']) script(path.join(worktreePath, place, 'helper'), 'exit 0')
      const env = { ...ENV, PATH: [...pathOf(tools, worktreePath), '/usr/bin', '/bin'].join(':') }
      return (await runGates({ ...h.input, deps: { ...h.input.deps, runCommand: runTestCommand, env } })).receipts[0]
    }
    const cases: Array<[string, Parameters<typeof receiptWith>[0]]> = [
      ['a clean PATH', (tools) => [tools]],
      ['a relative folder in front', (tools) => ['node_modules/.bin', tools]],
      ['the current folder in front', (tools) => ['.', tools]],
      ['an empty entry in front', (tools) => ['', tools]],
      ['a folder of the worktree in front', (tools, worktree) => [path.join(worktree, 'node_modules/.bin'), tools]]
    ]
    for (const [name, pathOf] of cases) {
      it(`is not a file of the worktree with ${name}`, async () => {
        const r = await receiptWith(pathOf)
        assert.deepEqual([r.exit, r.passed], [1, false], r.logTail)
      })
    }
  })

  it('does not run a gate when no folder is left, not even one with an absolute path, and says why', async () => {
    const h = harness([gate('a', { argv: [process.execPath, 'a'] })])
    const [r] = (await runGates({ ...h.input, deps: { ...h.input.deps, env: { ...ENV, PATH: '.' } } })).receipts
    assert.deepEqual([h.ran.length, r.exit, r.timedOut, r.passed], [0, null, false, false])
    assert.match(r.logTail, /^not run: PATH has no folder/)
  })
})

describe('gateAvailability', () => {
  const config = (...commands: string[]): DriverPolicyConfig => ({
    projects: { example: { base: 'main', gates: commands.map((c, i) => gate(`g${i}`, { argv: c === DIFF_GUARDS_COMMAND ? [c] : [c, '--all'] })) } }
  })
  const machine = (platform: 'win32' | 'linux', files: string[], over: Partial<Parameters<typeof gateAvailability>[1]> = {}): Parameters<typeof gateAvailability>[1] => {
    const win = platform === 'win32'
    return {
      platform,
      pathApi: win ? path.win32 : path.posix,
      pathEnv: win ? 'C:\\tools;C:\\cargo' : '/usr/bin:/opt/bin',
      pathExt: win ? '.COM;.EXE;.CMD' : undefined,
      isFile: (p) => files.some((f) => (win ? f.toLowerCase() === p.toLowerCase() : f === p)),
      ...over
    }
  }
  const rows: Array<[string, string, Parameters<typeof gateAvailability>[1], 'ok' | 'unavailable' | 'unknown', RegExp?]> = [
    ['posix: a command on PATH', 'cargo', machine('linux', ['/opt/bin/cargo']), 'ok'],
    ['posix: a command that is nowhere on PATH', 'cargo', machine('linux', ['/other/cargo']), 'unavailable', /not found.*cargo/],
    ['posix: a command only a skipped PATH entry has', 'cargo', machine('linux', ['cargo', './cargo'], { pathEnv: '.:/usr/bin' }), 'unavailable', /not found/],
    ['posix: an absolute path with nothing trusted on PATH', '/opt/x', machine('linux', ['/opt/x'], { pathEnv: '.' }), 'unavailable', /PATH has no folder/],
    ['posix: no PATH', 'cargo', machine('linux', [], { pathEnv: undefined }), 'unknown', /PATH/],
    ['posix: an absolute path', '/opt/x', machine('linux', ['/opt/x']), 'ok'],
    ['posix: an absolute path that is missing', '/opt/x', machine('linux', []), 'unavailable', /not found.*\/opt\/x/],
    ['posix: a script of the worktree', 'scripts/check.sh', machine('linux', []), 'unknown', /worktree/],
    ['win32: a program', 'cargo', machine('win32', ['C:\\cargo\\cargo.exe']), 'ok'],
    ['win32: a missing program', 'cargo', machine('win32', []), 'unavailable', /not found/],
    ['win32: no PATH', 'cargo', machine('win32', [], { pathEnv: undefined }), 'unavailable', /not found/],
    ['win32: a batch launcher', 'npm', machine('win32', ['C:\\tools\\npm.cmd']), 'unavailable', /batch launcher/],
    ['win32: an absolute path without its extension', 'C:\\cargo\\cargo', machine('win32', ['C:\\cargo\\cargo.exe']), 'ok'],
    ['win32: a drive-relative name', 'C:cargo.exe', machine('win32', ['C:\\cargo\\cargo.exe']), 'unavailable', /not found/],
    ['win32: a script of the worktree', '.\\check', machine('win32', []), 'unknown', /worktree/],
    ['the built-in guards', DIFF_GUARDS_COMMAND, machine('linux', []), 'ok']
  ]
  for (const [name, command, lookup, status, reason] of rows) {
    it(`${name}: ${status}`, () => {
      const [{ project, gates }] = gateAvailability(config(command), lookup)
      assert.deepEqual([project, gates.length, gates[0].id, gates[0].status], ['example', 1, 'g0', status])
      if (reason) assert.match(gates[0].reason ?? '', reason)
      else assert.equal(Object.hasOwn(gates[0], 'reason'), false)
    })
  }

  it('reports every project and gate in the order of the rules, and nothing for no rules', () => {
    const two: DriverPolicyConfig = { projects: { one: { base: '', gates: [gate('a'), gate('b')] }, two: { base: '', gates: [] } } }
    assert.deepEqual(gateAvailability(two, machine('linux', [])).map((p) => [p.project, p.gates.map((g) => g.id)]), [['one', ['a', 'b']], ['two', []]])
    assert.deepEqual(gateAvailability({ projects: {} }, machine('linux', [])), [])
  })

  it('looks on this machine, at files that can be run, without running them', () => {
    const tools = fs.realpathSync(tempDir())
    const name = process.platform === 'win32' ? 'tool.exe' : 'tool'
    const ran = path.join(tools, 'ran')
    fs.writeFileSync(path.join(tools, name), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 })
    fs.mkdirSync(path.join(tools, 'folder'))
    const status = (command: string): string => gateAvailability(config(command), machineLookup({ PATH: tools }))[0].gates[0].status
    assert.deepEqual([status('tool'), status('folder'), status('gone')], ['ok', 'unavailable', 'unavailable'])
    assert.equal(fs.existsSync(ran), false)
  })
})

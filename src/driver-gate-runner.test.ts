import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runGates, type GateRunInput, type GitRunner } from './driver-gate-runner'
import type { GateDef } from './driver-types'
import { createSemaphore, runTestCommand, type Semaphore, type TestRunOptions, type TestRunResult } from './pr-lifecycle-test'
import { DIFF_GUARDS_COMMAND, gateCommandHash } from './quality-gates'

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
  state: { head: string; status: string; diff: string; failGit: string }
  slot: Semaphore
}

/** A run whose git answers come from `state`; `onRun` may change the state or the result of a gate. */
function harness(gates: GateDef[], onRun: (id: string, state: Harness['state']) => Partial<TestRunResult> | void = () => {}, over: Partial<GateRunInput> = {}): Harness {
  const root = tempDir()
  const state = { head: TIP, status: '', diff: '', failGit: '' }
  const ran: TestRunOptions[] = []
  const gitCalls: string[][] = []
  const slot = createSemaphore(1)
  const git: GitRunner = async (_cwd, args) => {
    gitCalls.push([...args])
    const command = args.find((a) => !a.startsWith('-')) ?? ''
    if (command === state.failGit) return { code: 128, stdout: '', stderr: 'fatal: broken' }
    const stdout = command === 'rev-parse' ? `${state.head}\n` : command === 'status' ? state.status : state.diff
    return { code: 0, stdout, stderr: '' }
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
    deps: { runCommand, git, now: () => NOW, logDir: path.join(root, 'logs', 's1'), slot },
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
    assert.deepEqual(h.ran[0], { argv: lint.argv, cwd: path.join(h.input.worktreePath, 'sub', 'dir'), timeoutMs: 5000, logPath, maxLogBytes: 2 * 1024 * 1024, tailBytes: 4096 })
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
      if (id === 'b') state.status = '?? new.txt\n'
    })
    const out = await runGates(h.input)
    assert.deepEqual(out.receipts.map((r) => r.gateId), ['a'])
    assert.ok(out.voided)
  })

  for (const failGit of ['rev-parse', 'status']) {
    it(`voids when git ${failGit} fails`, async () => {
      const h = harness([gate('a')])
      h.state.failGit = failGit
      const out = await runGates(h.input)
      assert.deepEqual(out.receipts, [])
      assert.match(out.voided ?? '', /broken/)
    })
  }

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

describe('runGates: the built-in diff guards', () => {
  it('passes with no findings, on the diff from the merge base to the tip', async () => {
    const h = harness([guards])
    const out = await runGates(h.input)
    assert.deepEqual([out.receipts[0].passed, out.receipts[0].exit, h.ran.length], [true, 0, 0])
    const diff = h.gitCalls.find((c) => c[0] === 'diff') ?? []
    for (const flag of ['--unified=0', '--no-color', '-M', '--no-ext-diff', `${BASE}..${TIP}`]) assert.ok(diff.includes(flag), flag)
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
  const git: GitRunner = (cwd, args) =>
    new Promise((resolve) => {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
      execFile('git', [...args], { cwd, env }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout, stderr }))
    })

  it('finds a marker despite diff settings, ignores ignored output and voids on an untracked file', async () => {
    const worktreePath = tempDir()
    const run = async (...args: string[]): Promise<string> => {
      const r = await git(worktreePath, ['-c', 'user.name=Example', '-c', 'user.email=example@localhost', '-c', 'commit.gpgsign=false', ...args])
      assert.equal(r.code, 0, r.stderr)
      return r.stdout.trim()
    }
    const write = (file: string, text: string): void => fs.writeFileSync(path.join(worktreePath, file), text)
    await run('init', '-q')
    for (const [key, value] of [['diff.noprefix', 'true'], ['diff.external', 'false'], ['status.showUntrackedFiles', 'no']]) await run('config', key, value)
    write('.gitignore', 'out/\n')
    write('a.py', 'x = 1\n')
    await run('add', '.')
    await run('commit', '-qm', 'one')
    const mergeBase = await run('rev-parse', 'HEAD')
    write('a.py', 'x = 1\ny = 2  # noqa\n')
    await run('commit', '-qam', 'two')
    const tip = await run('rev-parse', 'HEAD')
    const node = (id: string, code: string): GateDef => gate(id, { argv: [process.execPath, '-e', code] })
    const gates = [
      guards,
      node('ignored', "fs.mkdirSync('out'); fs.writeFileSync('out/x', '')"),
      node('untracked', "fs.writeFileSync('new.txt', '')")
    ]
    const out = await runGates({ worktreePath, tip, mergeBase, gates, deps: { runCommand: runTestCommand, git, now: () => NOW, logDir: tempDir(), slot: createSemaphore(1) } })
    assert.deepEqual(out.receipts.map((r) => [r.gateId, r.passed]), [['guards', false], ['ignored', true]])
    assert.equal(out.receipts[0].logTail, 'suppression a.py:2: y = 2  # noqa')
    assert.match(out.voided ?? '', /untracked/)
  })
})

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  buildTestEnv,
  commandHash,
  createSemaphore,
  isSecretLikeName,
  killProcessTree,
  runTestCommand,
  scrubSecrets,
  testRunPreconditions,
  windowsBatchProblem,
  type TestRunOptions
} from './pr-lifecycle-test'

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-lifecycle-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const NODE = process.execPath
const IS_WINDOWS = process.platform === 'win32'
const HANG = 'setInterval(() => {}, 1000)'

/** A run of `node -e <code>` with sensible defaults; each test overrides what it checks. */
function nodeRun(code: string, over: Partial<TestRunOptions> = {}, extraArgs: string[] = []): TestRunOptions {
  const dir = tempDir()
  return {
    argv: [NODE, '-e', code, ...extraArgs],
    cwd: dir,
    env: process.env,
    timeoutMs: 20_000,
    logPath: path.join(dir, 'runs', 'abc', 'tip.log'),
    maxLogBytes: 1_000_000,
    ...over
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

async function waitUntilDead(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs
  while (Date.now() < deadline) {
    if (!pidIsAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return !pidIsAlive(pid)
}

describe('runTestCommand: exit codes and the log', () => {
  it('reports exit 0, the log path and the output for a passing command', async () => {
    const opts = nodeRun('console.log("hello from the suite")')
    const r = await runTestCommand(opts)
    assert.equal(r.exit, 0)
    assert.equal(r.timedOut, false)
    assert.equal(r.signal, null)
    assert.equal(r.logPath, opts.logPath)
    assert.ok(r.durationMs >= 0)
    assert.match(r.logTail, /hello from the suite/)
    assert.match(fs.readFileSync(opts.logPath, 'utf8'), /hello from the suite/)
  })

  it('reports a non-zero exit code and keeps stderr in the log', async () => {
    const r = await runTestCommand(nodeRun('console.error("2 tests failed"); process.exit(1)'))
    assert.equal(r.exit, 1)
    assert.equal(r.timedOut, false)
    assert.match(r.logTail, /2 tests failed/)
  })

  it('runs in the given working directory', async () => {
    const opts = nodeRun('console.log("CWD=" + process.cwd())')
    const r = await runTestCommand(opts)
    assert.ok(r.logTail.includes(`CWD=${fs.realpathSync(opts.cwd)}`), r.logTail)
  })

  it('reports a spawn failure as exit null with a reason, not a throw', async () => {
    const dir = tempDir()
    const r = await runTestCommand(nodeRun('', { argv: [path.join(dir, 'no-such-binary')] }))
    assert.equal(r.exit, null)
    assert.equal(r.timedOut, false)
    assert.ok(r.spawnError)
  })

  it('reports an empty argument list as a spawn failure', async () => {
    const r = await runTestCommand(nodeRun('', { argv: [] }))
    assert.equal(r.exit, null)
    assert.match(r.spawnError ?? '', /empty/i)
  })

  it('never uses a shell: metacharacters in an argument stay literal arguments', async () => {
    const hostile = '; echo INJECTED && $(touch pwned)'
    const opts = nodeRun('console.log(JSON.stringify(process.argv.slice(1)))', {}, ['plain arg', hostile])
    const r = await runTestCommand(opts)
    assert.deepEqual(JSON.parse(r.logTail.trim().split('\n').pop() as string), ['plain arg', hostile])
    assert.equal(fs.existsSync(path.join(opts.cwd, 'pwned')), false)
  })

  it('puts the wrapper arguments before the command', async () => {
    const opts = nodeRun('', {
      wrapper: [NODE, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))'],
      argv: ['x', 'y z']
    })
    const r = await runTestCommand(opts)
    assert.equal(r.exit, 0)
    assert.deepEqual(JSON.parse(r.logTail.trim().split('\n').pop() as string), ['x', 'y z'])
  })
})

describe('runTestCommand: timeout and process-tree kill', () => {
  it('kills a hung command and reports exit null with timedOut true', async () => {
    const started = Date.now()
    const r = await runTestCommand(nodeRun(HANG, { timeoutMs: 300, killGraceMs: 200 }))
    assert.equal(r.exit, null)
    assert.equal(r.timedOut, true)
    assert.ok(Date.now() - started < 10_000, 'the run must end soon after the timeout')
    assert.ok(r.durationMs >= 250)
  })

  it('kills the grandchildren too', async () => {
    const dir = tempDir()
    const pidFile = path.join(dir, 'grandchild.pid')
    const code = [
      'const { spawn } = require("node:child_process")',
      'const fs = require("node:fs")',
      `const c = spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: "ignore" })`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`,
      HANG
    ].join(';\n')
    const r = await runTestCommand(nodeRun(code, { cwd: dir, timeoutMs: 1500, killGraceMs: 200 }))
    assert.equal(r.timedOut, true)
    assert.ok(fs.existsSync(pidFile), 'the child should have started its own child')
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'))
    assert.ok(Number.isInteger(grandchild) && grandchild > 0)
    assert.equal(await waitUntilDead(grandchild, 5000), true, 'the grandchild survived the kill')
  })

  it('escalates to a hard kill when the command ignores the polite signal', async () => {
    const code = `process.on("SIGTERM", () => {}); ${HANG}`
    const r = await runTestCommand(nodeRun(code, { timeoutMs: 300, killGraceMs: 200 }))
    assert.equal(r.timedOut, true)
    assert.equal(r.exit, null)
  })

  it('does not hang when a leftover grandchild keeps the output pipe open after the command exits', { skip: IS_WINDOWS }, async () => {
    const dir = tempDir()
    const pidFile = path.join(dir, 'leftover.pid')
    const code = [
      'const { spawn } = require("node:child_process")',
      'const fs = require("node:fs")',
      `const c = spawn(process.execPath, ["-e", ${JSON.stringify(HANG)}], { stdio: ["ignore", "inherit", "inherit"] })`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`,
      'c.unref()', // the command can exit while its child lives on, holding the output pipe
      'console.log("suite done")'
    ].join(';\n')
    const started = Date.now()
    const r = await runTestCommand(nodeRun(code, { cwd: dir, closeGraceMs: 200, killGraceMs: 200 }))
    assert.equal(r.exit, 0)
    assert.equal(r.timedOut, false)
    assert.ok(Date.now() - started < 10_000)
    assert.equal(await waitUntilDead(Number(fs.readFileSync(pidFile, 'utf8')), 5000), true, 'the leftover process survived')
  })
})

describe('runTestCommand: log cap and tail', () => {
  it('caps the log, keeps the head and the end, and does not block the child', async () => {
    const code = [
      'console.log("START-OF-OUTPUT")',
      'const line = "x".repeat(99) + "\\n"',
      'for (let i = 0; i < 50000; i++) process.stdout.write(line)',
      'console.log("END-OF-OUTPUT")'
    ].join(';\n')
    const opts = nodeRun(code, { maxLogBytes: 64 * 1024 })
    const r = await runTestCommand(opts)
    assert.equal(r.exit, 0)
    assert.equal(r.truncated, true)
    const size = fs.statSync(opts.logPath).size
    assert.ok(size <= 64 * 1024 + 200, `log is ${size} bytes`)
    const text = fs.readFileSync(opts.logPath, 'utf8')
    assert.match(text, /START-OF-OUTPUT/)
    assert.match(text, /END-OF-OUTPUT/)
    assert.match(text, /omitted by the log cap/)
    assert.match(r.logTail, /END-OF-OUTPUT/)
  })

  it('returns only the last tailBytes of the log as logTail', async () => {
    const opts = nodeRun('for (let i = 0; i < 200; i++) console.log("line " + i)', { tailBytes: 120 })
    const r = await runTestCommand(opts)
    assert.ok(Buffer.byteLength(r.logTail) <= 120)
    assert.match(r.logTail, /line 199/)
    assert.doesNotMatch(r.logTail, /line 1\n/)
    assert.equal(r.truncated, false)
  })
})

describe('runTestCommand: secret scrub', () => {
  it('redacts token-shaped text in the returned tail and in the stored log', async () => {
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4)
    const opts = nodeRun(`console.log("push with ${token} failed")`)
    const r = await runTestCommand(opts)
    assert.doesNotMatch(r.logTail, /ghp_A1b2/)
    assert.match(r.logTail, /\[REDACTED\]/)
    assert.doesNotMatch(fs.readFileSync(opts.logPath, 'utf8'), /ghp_A1b2/)
    assert.ok(r.redactions >= 1)
  })
})

describe('runTestCommand: environment', () => {
  it('does not pass secret-looking variables, but passes the allowlist', async () => {
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? os.homedir(),
      MY_SECRET_THING: 'fake-secret-value-1',
      GITHUB_TOKEN: 'fake-token-value-2',
      OPENAI_API_KEY: 'fake-key-value-3',
      UNLISTED_PLAIN_VAR: 'plain'
    }
    const r = await runTestCommand(nodeRun('console.log(JSON.stringify(Object.keys(process.env)))', { env }))
    const names: string[] = JSON.parse(r.logTail.trim().split('\n').pop() as string)
    assert.ok(names.includes('PATH'))
    for (const bad of ['MY_SECRET_THING', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'UNLISTED_PLAIN_VAR']) {
      assert.ok(!names.includes(bad), `${bad} leaked into the child`)
    }
  })

  it('passes a named extra variable, even a secret-looking one, and scrubs its value from the log', async () => {
    const value = 'extra-credential-value-9876'
    const opts = nodeRun('console.log("got " + process.env.CI_DEPLOY_TOKEN); process.exit(process.env.CI_DEPLOY_TOKEN === "' + value + '" ? 0 : 3)', {
      env: { PATH: process.env.PATH, CI_DEPLOY_TOKEN: value },
      envExtraNames: ['CI_DEPLOY_TOKEN']
    })
    const r = await runTestCommand(opts)
    assert.equal(r.exit, 0, 'the named variable must reach the child')
    assert.ok(!r.logTail.includes(value))
    assert.ok(!fs.readFileSync(opts.logPath, 'utf8').includes(value))
  })

  it('buildTestEnv: allowlist, named extras, pattern denial and invalid names', () => {
    const source = {
      PATH: '/bin',
      HOME: '/h',
      TMPDIR: '/t',
      LC_ALL: 'C',
      SSH_AUTH_SOCK: '/s',
      FORGE_TOKEN: 'x',
      NPM_CONFIG_KEY: 'x',
      EXTRA_PLAIN: 'e',
      EXTRA_SECRET: 's',
      EMPTY: undefined
    }
    const env = buildTestEnv(source, ['EXTRA_PLAIN', 'EXTRA_SECRET', 'EMPTY', 'not a name', 'MISSING'], 'linux')
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', TMPDIR: '/t', LC_ALL: 'C', EXTRA_PLAIN: 'e', EXTRA_SECRET: 's' })
  })

  it('buildTestEnv: matches Windows names case-insensitively and keeps SystemRoot', () => {
    const env = buildTestEnv({ Path: 'C:\\x', SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\t', ComSpec: 'cmd.exe', Foo: 'bar' }, [], 'win32')
    assert.deepEqual(env, { Path: 'C:\\x', SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\t', ComSpec: 'cmd.exe' })
  })

  it('isSecretLikeName flags token, key, secret and password names only', () => {
    for (const n of ['GITHUB_TOKEN', 'my_secret', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'SSH_AUTH_SOCK', 'API-KEY', 'PRIVATE_KEY_PATH']) {
      assert.equal(isSecretLikeName(n), true, n)
    }
    for (const n of ['PATH', 'HOME', 'KEYBOARD_LAYOUT', 'TMPDIR', 'LANG', 'MONKEY_PATCH']) {
      assert.equal(isSecretLikeName(n), false, n)
    }
  })
})

describe('runTestCommand: coverage', () => {
  const regex = 'All files\\s*\\|\\s*([0-9.]+)'
  it('parses coverage from the log with a one-group regex, using the last match', async () => {
    const r = await runTestCommand(nodeRun('console.log("All files | 50.0 |"); console.log("All files | 91.5 | 80 |")', { coverageRegex: regex }))
    assert.equal(r.coverage, 91.5)
  })

  it('reports undefined coverage when nothing matches', async () => {
    const r = await runTestCommand(nodeRun('console.log("no summary here")', { coverageRegex: regex }))
    assert.equal(r.coverage, undefined)
  })

  it('reports undefined coverage when no regex is given', async () => {
    const r = await runTestCommand(nodeRun('console.log("All files | 91.5 |")'))
    assert.equal(r.coverage, undefined)
  })

  it('ignores a capture that is not a percentage', async () => {
    const r = await runTestCommand(nodeRun('console.log("All files | 250 |")', { coverageRegex: regex }))
    assert.equal(r.coverage, undefined)
  })

  it('reads coverage through colour codes and from the end of a truncated log', async () => {
    const code = 'for (let i = 0; i < 20000; i++) console.log("noise noise noise noise " + i); console.log("\\u001b[32mAll files | 88.25 |\\u001b[0m")'
    const r = await runTestCommand(nodeRun(code, { coverageRegex: regex, maxLogBytes: 32 * 1024 }))
    assert.equal(r.truncated, true)
    assert.equal(r.coverage, 88.25)
  })

  it('rejects a regex without exactly one capture group before spawning anything', async () => {
    const none = nodeRun('console.log(1)', { coverageRegex: 'All files' })
    await assert.rejects(() => runTestCommand(none), /one capture group/)
    assert.equal(fs.existsSync(none.logPath), false)
    await assert.rejects(() => runTestCommand(nodeRun('console.log(1)', { coverageRegex: '(a)(b)' })), /one capture group/)
    await assert.rejects(() => runTestCommand(nodeRun('console.log(1)', { coverageRegex: '(' })))
  })
})

describe('killProcessTree', () => {
  it('uses taskkill /T /F on Windows', () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    killProcessTree(4242, 'hard', { platform: 'win32', execFile: (file, args) => void calls.push({ file, args }), kill: () => assert.fail('no signals on Windows') })
    assert.deepEqual(calls, [{ file: 'taskkill', args: ['/PID', '4242', '/T', '/F'] }])
  })

  it('signals the whole process group elsewhere', () => {
    const signals: Array<[number, string]> = []
    const kill = (pid: number, sig: string) => void signals.push([pid, sig])
    killProcessTree(4242, 'soft', { platform: 'linux', kill })
    killProcessTree(4242, 'hard', { platform: 'linux', kill })
    assert.deepEqual(signals, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])
  })

  it('ignores a group that is already gone', () => {
    const kill = () => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    }
    assert.doesNotThrow(() => killProcessTree(4242, 'hard', { platform: 'linux', kill }))
  })
})

describe('windowsBatchProblem', () => {
  it('refuses .cmd and .bat launchers on Windows, because running them needs a shell', () => {
    assert.match(windowsBatchProblem('C:\\tools\\npm.cmd', 'win32') ?? '', /shell/)
    assert.match(windowsBatchProblem('run.BAT', 'win32') ?? '', /shell/)
  })
  it('accepts executables on Windows and everything elsewhere', () => {
    assert.equal(windowsBatchProblem('node.exe', 'win32'), undefined)
    assert.equal(windowsBatchProblem('npm', 'win32'), undefined)
    assert.equal(windowsBatchProblem('npm.cmd', 'linux'), undefined)
  })
})

describe('scrubSecrets', () => {
  it('redacts common token shapes and counts them', () => {
    const text = [
      'a ghp_' + 'a'.repeat(36),
      'b github_pat_' + 'B'.repeat(50),
      'c AKIA' + 'Z'.repeat(16),
      'd sk-ant-' + 'q'.repeat(40),
      'e xoxb-1234567890-abcdef',
      'f eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlMTIzNDU2',
      'g Authorization: Bearer abcdef0123456789abcdef',
      'h -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
      'i password=hunter2hunter2',
      'j API_TOKEN: "abcd1234efgh"'
    ].join('\n')
    const { text: out, count } = scrubSecrets(text)
    for (const frag of ['ghp_aaaa', 'github_pat_BBBB', 'AKIAZZZZ', 'sk-ant-qqqq', 'xoxb-1234', 'eyJhbGci', 'abcdef0123456789', 'MIIabc', 'hunter2hunter2', 'abcd1234efgh']) {
      assert.ok(!out.includes(frag), `${frag} survived`)
    }
    assert.ok(count >= 10, `count was ${count}`)
    assert.match(out, /password=\[REDACTED\]/)
  })

  it('redacts caller-known values of at least 8 characters, and leaves ordinary text alone', () => {
    const { text, count } = scrubSecrets('value is s3cr3t-value here, short is abc and 12 passed', ['s3cr3t-value', 'abc'])
    assert.equal(text, 'value is [REDACTED] here, short is abc and 12 passed')
    assert.equal(count, 1)
    assert.equal(scrubSecrets('ok 12 tests, 0 failures, token count: 5').count, 0)
  })
})

describe('commandHash', () => {
  it('is a sha256 hex digest, stable for the same command', () => {
    const h = commandHash(['npm', 'test'], ['docker', 'run'])
    assert.match(h, /^[0-9a-f]{64}$/)
    assert.equal(h, commandHash(['npm', 'test'], ['docker', 'run']))
  })
  it('changes with the arguments, the wrapper and the argument boundaries', () => {
    const base = commandHash(['npm', 'test'])
    assert.notEqual(base, commandHash(['npm', 'run', 'test']))
    assert.notEqual(base, commandHash(['npm', 'test'], ['docker', 'run']))
    assert.notEqual(commandHash(['a b']), commandHash(['a', 'b']))
    assert.notEqual(commandHash(['a'], ['b']), commandHash(['b'], ['a']))
  })
  it('treats a missing wrapper as an empty one', () => {
    assert.equal(commandHash(['npm', 'test']), commandHash(['npm', 'test'], []))
  })
})

describe('createSemaphore', () => {
  it('lets maxRuns holders in and queues the rest in order', async () => {
    const sem = createSemaphore(2)
    const a = await sem.acquire()
    const b = await sem.acquire()
    assert.equal(sem.inUse, 2)
    assert.equal(sem.available, false)
    const order: string[] = []
    const c = sem.acquire().then((rel) => (order.push('c'), rel))
    const d = sem.acquire().then((rel) => (order.push('d'), rel))
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(order, [])
    assert.equal(sem.waiting, 2)
    a()
    const relC = await c
    assert.deepEqual(order, ['c'])
    b()
    const relD = await d
    assert.deepEqual(order, ['c', 'd'])
    relC()
    relD()
    assert.equal(sem.inUse, 0)
    assert.equal(sem.available, true)
  })

  it('tryAcquire returns null when full, and release is idempotent', async () => {
    const sem = createSemaphore(1)
    const rel = sem.tryAcquire()
    assert.ok(rel)
    assert.equal(sem.tryAcquire(), null)
    rel()
    rel()
    assert.equal(sem.inUse, 0)
    assert.ok(sem.tryAcquire())
  })

  it('run releases the slot when the function throws', async () => {
    const sem = createSemaphore(1)
    await assert.rejects(() => sem.run(async () => { throw new Error('boom') }), /boom/)
    assert.equal(sem.inUse, 0)
    assert.equal(await sem.run(async () => 7), 7)
  })

  it('rejects a maxRuns that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => createSemaphore(bad), /maxRuns/)
  })
})

describe('testRunPreconditions', () => {
  const ready = { state: 'testing', hasFullReceipt: false, worktreeClean: true, tipMatches: true, liveTerminals: 0, slotFree: true, commandConfigured: true }

  it('is ok when every condition holds', () => {
    assert.deepEqual(testRunPreconditions(ready).ok, true)
    assert.equal(testRunPreconditions(ready).code, 'ready')
  })

  const cases: Array<[string, Partial<typeof ready>, string]> = [
    ['no command configured', { commandConfigured: false }, 'no-command'],
    ['wrong state', { state: 'implementing' }, 'wrong-state'],
    ['a full receipt already on the tip', { hasFullReceipt: true }, 'has-receipt'],
    ['a dirty worktree', { worktreeClean: false }, 'dirty-worktree'],
    ['a moved tip', { tipMatches: false }, 'tip-moved'],
    ['a live terminal in the worktree', { liveTerminals: 1 }, 'live-terminal'],
    ['no free slot', { slotFree: false }, 'no-slot']
  ]
  for (const [name, change, code] of cases) {
    it(`blocks on ${name}`, () => {
      const r = testRunPreconditions({ ...ready, ...change })
      assert.equal(r.ok, false)
      assert.equal(r.code, code)
      assert.ok(r.reason.length > 0)
    })
  }

  it('reports the missing command before anything else, since it needs an alarm and not a wait', () => {
    const r = testRunPreconditions({ ...ready, commandConfigured: false, worktreeClean: false, slotFree: false })
    assert.equal(r.code, 'no-command')
  })
})

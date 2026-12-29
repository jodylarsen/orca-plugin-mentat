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

  it('rejects an empty command even when a wrapper is given', async () => {
    for (const argv of [[], ['']]) {
      const r = await runTestCommand(nodeRun('', { wrapper: [NODE, '-e', 'console.log("ran")'], argv }))
      assert.equal(r.exit, null)
      assert.match(r.spawnError ?? '', /empty/i)
      assert.equal(r.logTail, '')
    }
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

describe('runTestCommand: the log folder', { skip: process.platform === 'win32' && 'Windows has no such modes' }, () => {
  it('is made for the owner alone', async () => {
    const logPath = path.join(tempDir(), 'logs', 'run.log')
    await runTestCommand(nodeRun('console.log(1)', { logPath }))
    assert.deepEqual([path.dirname(logPath), logPath].map((p) => fs.statSync(p).mode & 0o777), [0o700, 0o600])
  })
})

describe('runTestCommand: colour codes around secrets', () => {
  const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4)

  it('redacts a token right after a colour code, in the tail and the stored log', async () => {
    const opts = nodeRun(`console.log("\\u001b[32m${token}\\u001b[0m")`)
    const r = await runTestCommand(opts)
    assert.doesNotMatch(r.logTail, /ghp_A1b2/)
    assert.doesNotMatch(fs.readFileSync(opts.logPath, 'utf8'), /ghp_A1b2/)
    assert.ok(r.redactions >= 1)
  })

  it('redacts a token that a colour code splits in two', async () => {
    const opts = nodeRun(`console.log("${token.slice(0, 20)}\\u001b[0m${token.slice(20)}")`)
    const r = await runTestCommand(opts)
    assert.doesNotMatch(r.logTail, /A1b2C3d4E5A1b2/)
    assert.doesNotMatch(fs.readFileSync(opts.logPath, 'utf8'), /A1b2C3d4E5A1b2/)
    assert.ok(r.redactions >= 1)
  })

  it('strips colour codes from the stored log as well as the tail', async () => {
    const opts = nodeRun('console.log("\\u001b[31mred text\\u001b[0m")')
    const r = await runTestCommand(opts)
    assert.equal(fs.readFileSync(opts.logPath, 'utf8').includes('\u001b'), false)
    assert.match(r.logTail, /red text/)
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
    const { env, extraValues } = buildTestEnv(source, ['EXTRA_PLAIN', 'EXTRA_SECRET', 'EMPTY', 'not a name', 'MISSING'], 'linux')
    assert.deepEqual(env, { PATH: '/bin', HOME: '/h', TMPDIR: '/t', LC_ALL: 'C', EXTRA_PLAIN: 'e', EXTRA_SECRET: 's' })
    assert.deepEqual(extraValues, ['e', 's'])
  })

  it('buildTestEnv: matches Windows names case-insensitively and keeps SystemRoot', () => {
    const { env } = buildTestEnv({ Path: 'C:\\x', SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\t', ComSpec: 'cmd.exe', NoDefaultCurrentDirectoryInExePath: '1', Foo: 'bar' }, [], 'win32')
    assert.deepEqual(env, { Path: 'C:\\x', SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\t', ComSpec: 'cmd.exe', NoDefaultCurrentDirectoryInExePath: '1' })
  })

  it('buildTestEnv: returns the values it added for extras even when the configured name differs in case (Windows)', () => {
    const { env, extraValues } = buildTestEnv({ Path: 'C:\\x', my_deploy_token: 'value-in-lower-case' }, ['MY_DEPLOY_TOKEN'], 'win32')
    assert.equal(env.my_deploy_token, 'value-in-lower-case')
    assert.deepEqual(extraValues, ['value-in-lower-case'])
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

describe('scrubSecrets: formats', () => {
  const cases: Array<[string, string, string]> = [
    ['a JSON key and value', '{"password":"hunter2hunter2","user":"x"}', 'hunter2'],
    ['a quoted separator', 'password: "hunter2hunter2"', 'hunter2'],
    ['a single-quoted value', "api_key = 'abcdef123456'", 'abcdef123456'],
    ['a short value', 'TOKEN=abc', 'abc'],
    ['URL userinfo', 'git clone https://deploy:s3cretPassw0rd@git.example.com/org/repo.git', 's3cretPassw0rd'],
    ['a GitLab token', 'glab auth glpat-' + 'x'.repeat(20), 'glpat-xxxx'],
    ['an npm token', 'npm_' + 'a1B2c3D4e5'.repeat(3) + 'a1B2c3', 'npm_a1B2'],
    ['a live Stripe secret key', 'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc', 'sk_live_4eC3'],
    ['a live Stripe restricted key', 'rk_live_' + '4eC39HqLyjWDarjtT1zdp7dc', 'rk_live_4eC3']
  ]
  for (const [name, line, secret] of cases) {
    it(`redacts ${name}`, () => {
      const { text, count } = scrubSecrets(line)
      assert.ok(!text.includes(secret), `${secret} survived in: ${text}`)
      assert.ok(count >= 1)
    })
  }

  it('keeps the shape of a key=value line so the log stays readable', () => {
    assert.equal(scrubSecrets('TOKEN=abc rest').text, 'TOKEN=[REDACTED] rest')
    assert.equal(scrubSecrets('{"password":"hunter2hunter2"}').text, '{"password":"[REDACTED]"}')
    assert.equal(scrubSecrets('https://deploy:s3cretPassw0rd@host/x').text, 'https://[REDACTED]@host/x')
  })

  it('finds a secret after a name=value pair whose value is not secret', () => {
    const { text } = scrubSecrets('a=b=token=hunter2hunter2')
    assert.ok(!text.includes('hunter2'), text)
  })

  it('finds a secret name that follows a long run of name characters', () => {
    const { text } = scrubSecrets('x'.repeat(300) + 'token=hunter2hunter2')
    assert.ok(!text.includes('hunter2'), text)
  })

  it('does not redact ordinary lines, counts or already-redacted values twice', () => {
    assert.equal(scrubSecrets('tokens: 100 used, 12 passed').count, 0)
    assert.equal(scrubSecrets('token: [REDACTED]').count, 0)
    assert.equal(scrubSecrets('plain text with a url https://example.com/path and a time 12:30:45').count, 0)
  })

  it('drops a private key block and its body, and nothing after it', () => {
    const { text, count } = scrubSecrets('before\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3Nza\nbody2\n-----END OPENSSH PRIVATE KEY-----\nafter')
    assert.equal(text, 'before\n[REDACTED]\nafter')
    assert.equal(count, 1)
    assert.equal(scrubSecrets('x\n-----BEGIN PRIVATE KEY-----\nunterminated body').text, 'x\n[REDACTED]')
  })

  it('strips colour codes before matching, so a code cannot hide or split a token', () => {
    const token = 'ghp_' + 'Q'.repeat(36)
    assert.equal(scrubSecrets(`\u001b[32m${token}\u001b[0m`).text, '[REDACTED]')
    assert.equal(scrubSecrets(`${token.slice(0, 10)}\u001b[0m${token.slice(10)}`).text, '[REDACTED]')
  })

  it('does not treat the tail of a longer word as a token prefix', () => {
    const word = 'xghp_' + 'a'.repeat(36)
    assert.equal(scrubSecrets(word).count, 0)
  })
})

describe('scrubSecrets: padding around the separator', () => {
  const SECRET = 'hunter2hunter2'
  for (const pad of [1, 9, 100, 5000]) {
    for (const [label, ws] of [['spaces', ' '], ['tabs', '\t']] as const) {
      it(`redacts a value with ${pad} ${label} on each side of the separator`, () => {
        for (const sep of ['=', ':']) {
          const padding = ws.repeat(pad)
          const { text } = scrubSecrets(`password${padding}${sep}${padding}${SECRET} tail`)
          assert.ok(!text.includes(SECRET), `leaked with ${sep}: ${text.slice(0, 40)}`)
          assert.ok(text.endsWith(' tail'))
        }
      })
    }
  }

  it('redacts with padding on one side only', () => {
    assert.ok(!scrubSecrets(`api_key${' '.repeat(50)}:abcdef123456`).text.includes('abcdef123456'))
    assert.ok(!scrubSecrets(`api_key:${' '.repeat(50)}abcdef123456`).text.includes('abcdef123456'))
  })

  it('redacts a quoted JSON pair with padding around the colon', () => {
    const { text } = scrubSecrets(`{"password"${' '.repeat(30)}:${' '.repeat(30)}"${SECRET}"}`)
    assert.ok(!text.includes(SECRET), text)
    assert.ok(text.endsWith('"}'))
  })

  it('redacts an Authorization header with padding around the colon', () => {
    const { text } = scrubSecrets(`Authorization${' '.repeat(30)}:${' '.repeat(30)}Custom-scheme zzzzzzzzzz`)
    assert.ok(!text.includes('zzzzzzzzzz'), text)
  })

  it('does not look past an earlier separator for the name', () => {
    // "token" is before the first separator; the second separator's name is "x", so its value is not a secret
    const { text } = scrubSecrets('token=aaa x=plainvalue')
    assert.equal(text, 'token=[REDACTED] x=plainvalue')
  })

  it('stays fast on huge runs of blanks around separators', () => {
    const lines = [
      'token' + ' '.repeat(16_000), // a name with no separator
      ' ='.repeat(8_000),
      ' '.repeat(16_000) + '=' + ' '.repeat(100),
      'password' + ' '.repeat(7_000) + '=' + ' '.repeat(7_000) + 'hunter2hunter2'
    ]
    const body = Array.from({ length: 100 }, (_, i) => lines[i % lines.length]).join('\n')
    const t = performance.now()
    const { text } = scrubSecrets(body)
    const ms = performance.now() - t
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms`)
    assert.ok(!text.includes('hunter2hunter2'))
  })

  it('replaces a 1 MB line of spaces around a separator without scanning it', () => {
    const t = performance.now()
    const { text } = scrubSecrets('password' + ' '.repeat(500_000) + '=' + ' '.repeat(500_000) + 'hunter2hunter2')
    assert.ok(performance.now() - t < 1000)
    assert.ok(!text.includes('hunter2hunter2'))
  })
})

describe('scrubSecrets: private keys on shared lines', () => {
  it('drops the body after an END and BEGIN that share a line', () => {
    const text = ['x', '-----BEGIN PRIVATE KEY-----', 'AAAA', '-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----', 'BBBB', 'CCCC', '-----END PRIVATE KEY-----', 'after'].join('\n')
    const out = scrubSecrets(text).text
    for (const leak of ['AAAA', 'BBBB', 'CCCC']) assert.ok(!out.includes(leak), `${leak} leaked: ${out}`)
    assert.ok(out.startsWith('x\n'))
    assert.ok(out.endsWith('\nafter'))
  })

  it('treats a lone END followed by a BEGIN on one line as the start of a key', () => {
    const out = scrubSecrets('-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----\nBBBB\nCCCC').text
    assert.ok(!out.includes('BBBB') && !out.includes('CCCC'), out)
  })

  it('keeps going after a complete key and a second BEGIN on the same line', () => {
    const out = scrubSecrets('-----BEGIN PRIVATE KEY-----AAAA-----END PRIVATE KEY-----mid-----BEGIN RSA PRIVATE KEY-----\nBBBB\n-----END RSA PRIVATE KEY-----\nafter').text
    assert.ok(!out.includes('AAAA') && !out.includes('BBBB'), out)
    assert.ok(out.includes('mid'))
    assert.ok(out.endsWith('\nafter'))
  })

  it('does not treat a certificate as a key', () => {
    const cert = '-----BEGIN CERTIFICATE-----\nMIIDdzCC\n-----END CERTIFICATE-----'
    assert.equal(scrubSecrets(cert).text, cert)
  })

  it('stays linear on many repeated markers', () => {
    const t = performance.now()
    scrubSecrets(Array.from({ length: 100 }, () => '-----BEGIN x '.repeat(1200)).join('\n'))
    scrubSecrets(Array.from({ length: 100 }, () => '-----END PRIVATE KEY-----'.repeat(600)).join('\n'))
    assert.ok(performance.now() - t < 1000)
  })
})

describe('scrubSecrets: URL userinfo', () => {
  it('redacts a password with an empty username', () => {
    assert.equal(scrubSecrets('redis://:p4ssw0rd@cache.example.com:6379/0').text, 'redis://:[REDACTED]@cache.example.com:6379/0')
  })
})

describe('scrubSecrets: linear time on hostile input', () => {
  const LIMIT_MS = 1000
  const timed = (text: string): { ms: number; out: string } => {
    const t = performance.now()
    const { text: out } = scrubSecrets(text)
    return { ms: performance.now() - t, out }
  }

  it('does not backtrack on a 1 MB line of repeated ".token"', () => {
    const { ms } = timed('.token'.repeat(Math.ceil(1_000_000 / 6)))
    assert.ok(ms < LIMIT_MS, `took ${Math.round(ms)} ms`)
  })

  it('does not backtrack on a 1 MB line of repeated "a-"', () => {
    const { ms } = timed('a-'.repeat(500_000))
    assert.ok(ms < LIMIT_MS, `took ${Math.round(ms)} ms`)
  })

  it('replaces a line over the length cap instead of scanning it', () => {
    const { out } = timed('a-'.repeat(500_000))
    assert.match(out, /^\[REDACTED: 1000000 character line omitted\]$/)
  })

  it('keeps every rule linear on lines just under the cap, for each rule family', () => {
    const units = ['.token', 'a-', 'eyJ', 'eyJaaaaaaaa.', 'ghp_', 'github_pat_', 'sk-', 'xoxb-', 'AKIA', 'Bearer ', 'authorization:', '://a:', 'https://', 'https://a:', 'http://a@', '=', ': ', 'token=', '--token ', '--token "', '--', '-p', 'sshpass ', 'docker login ', 'mysql ', '--a-', '"', ' ', '\u001b[', '-----BEGIN ', 'curl ', 'curl -u', '-u a:', '--user ', '--user', '\\', "',", '--token \\', "'--token',", 'docker  ', 'sshpass "', 'sshpass;', 'sshpass -p "']
    // A few hundredths of a second for each; a rule that backtracks over a line needs several seconds.
    const slow: string[] = []
    for (const unit of units) {
      const body = Array.from({ length: 50 }, () => unit.repeat(Math.floor(10_000 / unit.length))).join('\n')
      const { ms } = timed(body)
      if (ms >= LIMIT_MS) slow.push(`${JSON.stringify(unit)}: ${Math.round(ms)} ms`)
    }
    assert.deepEqual(slow, [])
  })

  /** Twice the text takes about twice the time, and four times when each part of it looks at all the others. */
  const assertInProportion = (once: string, twice: string, what: string): void => {
    const MAX_GROWTH = 3
    timed(twice) // compiled before anything is measured
    let [short, long] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
    // The best of three. Other work on the machine can spoil them all, so a bad result is measured again.
    for (let run = 1; run <= 12; run++) {
      short = Math.min(short, timed(once).ms)
      long = Math.min(long, timed(twice).ms)
      if (run >= 3 && long < MAX_GROWTH * short) return
    }
    assert.fail(`${what} took ${short.toFixed(1)} ms and twice as many ${long.toFixed(1)} ms`)
  }

  // The cost of short lines is per line and not per character, so a fixed time would only measure the machine.
  for (const unit of ['--token\n', '--token \\\n', "'--token',\n", "'curl',\n", 'docker login \\\n', '\n']) {
    it(`takes time in proportion to the number of lines, for ${JSON.stringify(unit)}`, () => {
      const LINES = 5_000
      assertInProportion(unit.repeat(LINES), unit.repeat(2 * LINES), `${LINES} lines`)
    })
  }

  // One word that is the value of every flag in it. A line stays under the length over which it is left out.
  const words: Array<[string, (chars: number) => string]> = [
    ['no password', (chars) => '-u,'.repeat(chars / 3)],
    ['an address after each flag', (chars) => '-u://,'.repeat(chars / 6)],
    ['one address at the end', (chars) => `${'-u,'.repeat(chars / 3)}://x`]
  ]
  const lines: Array<[string, (chars: number) => string]> = [
    ...words.map(([name, word]): [string, (chars: number) => string] => [name, (chars) => `curl ${word(chars)}`]),
    ['a user and a group', (chars) => `${'--user,'.repeat(chars / 14)}:${'1'.repeat(chars / 2)}`]
  ]
  for (const [name, line] of lines) {
    it(`takes time in proportion to the length of a line full of user flags, with ${name}`, () => {
      const [LINES, CHARS] = [20, 8_000]
      const text = (chars: number): string => `${line(chars)}\n`.repeat(LINES)
      assertInProportion(text(CHARS), text(2 * CHARS), `lines of ${CHARS} characters`)
    })
  }

  it('finds the password behind user flags that have none', () => {
    const rows = [
      ['curl -ux,-u me:abc123', 'curl -ux,-u me:[REDACTED]'],
      ['curl -u,-u,-u me:abc123', 'curl -u,-u,-u me:[REDACTED]'],
      ['curl -u -u me:abc123', 'curl -u -u me:[REDACTED]'],
      ['curl -u://,-u,me:abc123', 'curl -u://,-u,me:[REDACTED]'],
      ['--user,curl,--user,1:1000', '--user,curl,--user,1:[REDACTED]'],
      ['curl -u,-u\\"me:abc123\\"', 'curl -u,-u\\"me:[REDACTED]\\"']
    ]
    for (const [text, wanted] of rows) assert.equal(scrubSecrets(text).text, wanted)
  })

  it('redacts a real secret that follows hostile text on another line', () => {
    const { out } = timed('.token'.repeat(1000) + '\nTOKEN=abc')
    assert.match(out, /TOKEN=\[REDACTED\]$/)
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

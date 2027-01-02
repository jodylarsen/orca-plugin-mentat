import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, it } from 'node:test'
import {
  classifyAnswer,
  configProblems,
  overallVerdict,
  expandHome,
  parsePrReviewSettings,
  parseReviewerOutput,
  readPrReviewConfig,
  readTokenFile,
  reviewerInvocation,
  scanForSecrets,
  waitForCi,
  writePrReviewConfig,
  type CiStatus,
  type FetchFn,
  type ProcessOutcome,
  type ReviewerInvocation
} from './pr-review'
import * as prReview from './pr-review'
import { applyReviewProcess, defaultReviewProcess, stanceSection, type ReviewProcess } from './pr-review-process'
import { EXIT, buildPrompt, parseRunArgs, runPrReview, type RunDeps } from './pr-review-run'
import { createForgeApi } from './forge-api'
import { prReviewCliPath } from './worker'

const PSEUDO_TOOL_FIXTURE = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'claude-pseudo-tool-calls.md'), 'utf8')

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pr-review-test-'))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const ok = (stdout: string): ProcessOutcome => ({ code: 0, stdout, stderr: '', timedOut: false })
const claudeOut = (result: unknown, extra: Record<string, unknown> = {}) => ok(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, ...extra }))
const codexOut = (...items: unknown[]) =>
  ok([{ type: 'thread.started' }, ...items.map((item) => ({ type: 'item.completed', item })), { type: 'turn.completed' }].map((x) => JSON.stringify(x)).join('\n'))
const googleOut = (response: unknown, extra: Record<string, unknown> = {}) => ok(JSON.stringify({ response, ...extra }))

// Secret-shaped fixtures are assembled at runtime so this file never holds a literal match.
const FAKE = {
  github: 'gh' + 'p_' + 'A'.repeat(36),
  aws: 'AK' + 'IA' + 'B'.repeat(16),
  key: '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----',
  sk: 's' + 'k-ant-' + 'c'.repeat(40),
  slack: 'xo' + 'xb-' + '1234567890-abc',
  google: 'AI' + 'za' + 'D'.repeat(35)
}

describe('pr-review verdicts', () => {
  it('classifies clean answers, including after leading headings', () => {
    assert.equal(classifyAnswer('No findings.'), 'clean')
    assert.equal(classifyAnswer('  no findings — PR #1 head abcd1234'), 'clean')
    assert.equal(classifyAnswer('**No findings.**'), 'clean')
    assert.equal(classifyAnswer('# Review of PR #353\n\nNo findings.'), 'clean')
    assert.equal(classifyAnswer('## Review\n### PR #353 head abcd\nNo findings.'), 'clean')
    assert.equal(classifyAnswer('**Code review: PR #353**\nNo findings.'), 'clean')
    assert.equal(classifyAnswer('Review\n======\nNo findings.'), 'clean')
    assert.equal(classifyAnswer('﻿\n\n> No findings.'), 'clean')
  })

  it('classifies anything else with text as findings', () => {
    assert.equal(classifyAnswer('1. HIGH src/a.ts foo(): crash. No findings otherwise.'), 'findings')
    assert.equal(classifyAnswer('# Review\nI found two issues.\nNo findings.'), 'findings')
    assert.equal(classifyAnswer('# a\n# b\n# c\n# d\nNo findings.'), 'findings')
    assert.equal(classifyAnswer('No findingsXYZ'), 'findings')
  })

  it('classifies an empty or blank answer as error, never clean or findings', () => {
    assert.equal(classifyAnswer(''), 'error')
    assert.equal(classifyAnswer('  \n\t\n'), 'error')
  })

  it('reproduces #353 (prototype): an empty Claude answer is ERROR, not FINDINGS', () => {
    const results = [
      parseReviewerOutput('codex', codexOut({ type: 'agent_message', text: 'No findings.' })),
      parseReviewerOutput('claude', claudeOut('')),
      parseReviewerOutput('google', googleOut('No findings.'))
    ]
    assert.deepEqual(results.map((r) => r.verdict), ['clean', 'error', 'clean'])
    assert.match(results[1].detail!, /empty answer/)
    assert.equal(overallVerdict(results), 'error')
  })

  it('reproduces #353 (live run): a Claude answer of only pseudo tool calls is ERROR, not FINDINGS', () => {
    assert.equal(classifyAnswer(PSEUDO_TOOL_FIXTURE), 'error')
    const r = parseReviewerOutput('claude', claudeOut(PSEUDO_TOOL_FIXTURE))
    assert.equal(r.verdict, 'error')
    assert.match(r.detail!, /attempted tool use/)
    assert.equal(r.text, PSEUDO_TOOL_FIXTURE)
  })

  it('rejects any attempted tool call in an answer, even beside No findings', () => {
    assert.equal(classifyAnswer('No findings.\n\nBash\n{"command":"ls"}'), 'error')
    assert.equal(classifyAnswer('Read\n{"file_path": "/repo/main.tf"}\n'), 'error')
    assert.equal(classifyAnswer('<function_calls>\n<invoke name="Bash">\n</invoke>\n</function_calls>'), 'error')
    assert.equal(classifyAnswer('read_file\n{"path": "review.txt"}\nNo findings.'), 'error')
  })

  it('treats an answer that only announces what it will do as no review', () => {
    assert.equal(classifyAnswer("Let me look at the full omni-vm.tf file first."), 'error')
    assert.equal(classifyAnswer("I'll start by finding the repository checkout."), 'error')
    assert.equal(classifyAnswer('I need to see the complete file to review this change.'), 'error')
  })

  it('does not mistake real findings that mention shells or JSON for tool use', () => {
    assert.equal(classifyAnswer('HIGH deploy/run.sh main(): the Bash script expands $1 unquoted; quote it.'), 'findings')
    assert.equal(classifyAnswer('MEDIUM api.ts parse(): input {"command":"x"} is passed to exec; validate it first.'), 'findings')
    assert.equal(classifyAnswer("Let me be direct: HIGH src/a.ts foo() dereferences null when the list is empty. Repro: foo([]). Fix: guard the empty case."), 'findings')
  })

  it('turns failed, timed-out, unstartable or unparseable runs into errors', () => {
    assert.equal(parseReviewerOutput('claude', { code: 1, stdout: '', stderr: 'x', timedOut: false }).verdict, 'error')
    assert.equal(parseReviewerOutput('claude', { code: null, stdout: '', stderr: '', timedOut: true }).verdict, 'error')
    assert.equal(parseReviewerOutput('codex', { code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' }).verdict, 'error')
    assert.equal(parseReviewerOutput('claude', ok('not json')).verdict, 'error')
    assert.equal(parseReviewerOutput('claude', ok('{"result": 42}')).verdict, 'error')
    assert.equal(parseReviewerOutput('claude', claudeOut('No findings.', { is_error: true })).verdict, 'error')
    assert.equal(parseReviewerOutput('claude', claudeOut('No findings.', { subtype: 'error_max_turns' })).verdict, 'error')
    assert.equal(parseReviewerOutput('codex', ok('{"type":"thread.started"}\ngarbage')).verdict, 'error')
    assert.equal(parseReviewerOutput('codex', ok(JSON.stringify({ type: 'turn.failed' }))).verdict, 'error')
    assert.equal(parseReviewerOutput('codex', codexOut()).verdict, 'error')
    assert.equal(parseReviewerOutput('google', ok('{}')).verdict, 'error')
    assert.equal(parseReviewerOutput('google', googleOut('No findings.', { error: { message: 'quota' } })).verdict, 'error')
  })

  it('rejects a codex run that used a tool even when it says No findings', () => {
    for (const type of ['command_execution', 'mcp_tool_call', 'file_change', 'web_search']) {
      const r = parseReviewerOutput('codex', codexOut({ type, command: 'cat x' }, { type: 'agent_message', text: 'No findings.' }))
      assert.equal(r.verdict, 'error', type)
      assert.match(r.detail!, /codex used a tool/)
    }
  })

  it('uses the final codex agent message as the answer', () => {
    const r = parseReviewerOutput('codex', codexOut({ type: 'agent_message', text: 'Reviewing the diff now.' }, { type: 'reasoning', text: 'x' }, { type: 'agent_message', text: 'No findings.' }))
    assert.equal(r.verdict, 'clean')
  })

  it('rejects a google run that used a tool other than read_file', () => {
    const okRun = googleOut('No findings.', { stats: { tools: { byName: { read_file: { count: 3 } } } } })
    assert.equal(parseReviewerOutput('google', okRun).verdict, 'clean')
    const bad = googleOut('No findings.', { stats: { tools: { byName: { read_file: { count: 1 }, run_shell_command: { count: 1 } } } } })
    assert.match(parseReviewerOutput('google', bad).detail!, /google used a tool \(run_shell_command\)/)
  })

  it('aggregates: findings beat errors, errors beat clean, no reviewers is error', () => {
    const c = { name: 'a', verdict: 'clean' as const, text: 'No findings.' }
    const f = { name: 'b', verdict: 'findings' as const, text: 'bug' }
    const e = { name: 'c', verdict: 'error' as const, text: '' }
    assert.equal(overallVerdict([c, c]), 'clean')
    assert.equal(overallVerdict([c, e]), 'error')
    assert.equal(overallVerdict([e, f, c]), 'findings')
    assert.equal(overallVerdict([]), 'error')
  })
})

describe('pr-review settings', () => {
  it('defaults to empty and reports what is missing', () => {
    const { config, errors } = parsePrReviewSettings({})
    assert.deepEqual(errors, [])
    assert.equal(config.forgeApiUrl, '')
    assert.equal(config.tokenFile, '')
    assert.deepEqual(config.reviewers, [])
    assert.deepEqual([config.slots, config.ciWaitMinutes, config.noCiGraceMinutes, config.ciPollSeconds], [3, 45, 5, 30])
    assert.equal(configProblems(config).length, 3)
  })

  it('accepts a complete configuration and normalizes the URL', () => {
    const { config, errors } = parsePrReviewSettings({
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: '~/.config/forge/token',
      prReviewCodexCommand: 'codex',
      prReviewCodexModel: 'some-model-1.0',
      prReviewClaudeCommand: '/usr/local/bin/claude',
      prReviewSlots: 2,
      prReviewCiWaitMinutes: 10
    })
    assert.deepEqual(errors, [])
    assert.equal(config.forgeApiUrl, 'https://forge.example/api/v1/')
    assert.deepEqual(config.reviewers.map((r) => [r.name, r.command, r.model]), [
      ['codex', 'codex', 'some-model-1.0'],
      ['claude', '/usr/local/bin/claude', '']
    ])
    assert.deepEqual([config.slots, config.ciWaitMinutes], [2, 10])
    assert.deepEqual(configProblems(config), [])
  })

  it('rejects insecure or credential-bearing forge URLs', () => {
    for (const url of ['http://forge.example/api/v1', 'ftp://forge.example', 'https://u:p@forge.example/api', 'https://f.example/api?x=1', 'not a url']) {
      const { config, errors } = parsePrReviewSettings({ prReviewForgeApiUrl: url })
      assert.equal(config.forgeApiUrl, '', url)
      assert.equal(errors.length, 1, url)
    }
    assert.equal(parsePrReviewSettings({ prReviewForgeApiUrl: 'http://localhost:3000/api/v1' }).config.forgeApiUrl, 'http://localhost:3000/api/v1/')
  })

  it('disables reviewers with unsafe commands or models', () => {
    for (const cmd of ['codex --yolo', 'bin/codex', '/opt/../codex', 'codex;rm', '$(x)']) {
      const { config, errors } = parsePrReviewSettings({ prReviewCodexCommand: cmd })
      assert.deepEqual(config.reviewers, [], cmd)
      assert.equal(errors.length, 1, cmd)
    }
    const bad = parsePrReviewSettings({ prReviewClaudeCommand: 'claude', prReviewClaudeModel: 'x y' })
    assert.deepEqual(bad.config.reviewers, [])
    assert.match(bad.errors[0], /prReviewClaudeModel/)
  })

  it('rejects relative token paths and clamps or defaults bad integers', () => {
    assert.equal(parsePrReviewSettings({ prReviewTokenFile: 'token.txt' }).config.tokenFile, '')
    const r = parsePrReviewSettings({ prReviewSlots: 99, prReviewCiWaitMinutes: 2.5, prReviewMaxDiffKb: '300' })
    assert.equal(r.config.slots, 8)
    assert.equal(r.config.ciWaitMinutes, 45)
    assert.equal(r.config.maxDiffKb, 300)
    assert.equal(r.errors.length, 3)
  })

  it('keeps a limit on opening pull requests that cannot be used as a problem, never as "off", also through the config file', () => {
    assert.deepEqual(parsePrReviewSettings({}).config.prOpen, { forgeUser: '', maxOpenPrs: 0, problems: [] })
    assert.deepEqual(parsePrReviewSettings({ prOpenForgeUser: 'some-bot', prOpenMaxOpenPrs: 60 }).config.prOpen, { forgeUser: 'some-bot', maxOpenPrs: 60, problems: [] })
    for (const bad of [{ prOpenForgeUser: 'a b' }, { prOpenForgeUser: ' ' }, { prOpenForgeUser: 5 }, { prOpenForgeUser: false }, { prOpenMaxOpenPrs: '60' }, { prOpenMaxOpenPrs: 1.5 }, { prOpenMaxOpenPrs: -1 }, { prOpenMaxOpenPrs: 1001 }, { prOpenMaxOpenPrs: true }]) {
      const { configPath, errors } = writePrReviewConfig(tempDir(), bad, null)
      const { config } = readPrReviewConfig(configPath)
      assert.equal(config.prOpen.problems.length, 1, JSON.stringify(bad))
      assert.deepEqual(errors, config.prOpen.problems)
    }
  })

  it('writes a secret-free 0600 config and an executable shim that round-trip', () => {
    const dir = tempDir()
    const tokenFile = path.join(dir, 'token')
    fs.writeFileSync(tokenFile, 'super-secret-token-value\n', { mode: 0o600 })
    const res = writePrReviewConfig(dir, {
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: tokenFile,
      prReviewClaudeCommand: 'claude',
      supervisorTerminal: 'term_x',
      prReviewCodexCommand: { evil: true }
    }, "/plugins/it's here/src/pr-review-cli.ts")
    const text = fs.readFileSync(res.configPath, 'utf8')
    assert.equal(fs.statSync(res.configPath).mode & 0o777, 0o600)
    assert.ok(!text.includes('super-secret-token-value'))
    assert.ok(!text.includes('supervisorTerminal'))
    assert.ok(!text.includes('evil'))
    const shim = fs.readFileSync(res.shimPath!, 'utf8')
    assert.equal(fs.statSync(res.shimPath!).mode & 0o777, 0o700)
    assert.match(shim, /^#!\/bin\/sh\n/)
    assert.match(shim, /--use-system-ca /)
    assert.ok(shim.includes(`'/plugins/it'\\''s here/src/pr-review-cli.ts' --config '${res.configPath}' "$@"`))
    const back = readPrReviewConfig(res.configPath)
    assert.deepEqual(back.errors, [])
    assert.equal(back.config.tokenFile, tokenFile)
    assert.deepEqual(back.config.reviewers.map((r) => r.name), ['claude'])
    assert.equal(writePrReviewConfig(tempDir(), {}, null).shimPath, null)
  })

  it('locates the CLI next to the worker', () => {
    const cli = prReviewCliPath()
    assert.ok(cli && cli.endsWith(path.join('src', 'pr-review-cli.ts')) && fs.existsSync(cli))
  })

  it('reads the token without ever echoing its content in errors', () => {
    const dir = tempDir()
    const f = path.join(dir, 't')
    assert.throws(() => readTokenFile(f), /does not exist/)
    fs.writeFileSync(f, 'two words here')
    assert.throws(() => readTokenFile(f), (e: Error) => !e.message.includes('words'))
    fs.writeFileSync(f, '  abcdef0123456789\n')
    assert.equal(readTokenFile(f), 'abcdef0123456789')
  })

  it('builds read-only, tool-free reviewer invocations with optional models', () => {
    const codex = reviewerInvocation({ name: 'codex', command: 'codex', model: '' }, 'P', 15)
    assert.ok(codex.args.includes('read-only') && codex.args.includes('features.shell_tool=false'))
    assert.ok(!codex.args.includes('--model'))
    assert.equal(codex.stdin, 'P')
    const claude = reviewerInvocation({ name: 'claude', command: 'claude', model: 'm1' }, 'P', 15)
    assert.deepEqual(claude.args.slice(claude.args.indexOf('--tools'), claude.args.indexOf('--tools') + 2), ['--tools', ''])
    assert.deepEqual(claude.args.slice(1, 3), ['--model', 'm1'])
    const google = reviewerInvocation({ name: 'google', command: '~/bin/agy', model: '' }, 'P', 15)
    assert.equal(google.command, path.join(os.homedir(), 'bin/agy'))
    assert.deepEqual(google.files, [{ name: 'review.txt', content: 'P' }])
    assert.equal(google.stdin, '')
  })
})

describe('pr-review secret scan', () => {
  const clean = 'diff --git a/x b/x\n+const a = 1\n'

  it('passes an ordinary diff', () => {
    assert.deepEqual(scanForSecrets(clean, 1000, ['forge-token-123']), [])
  })

  it('flags each secret shape by rule name without echoing the match', () => {
    for (const [name, secret] of Object.entries(FAKE)) {
      const problems = scanForSecrets(`${clean}+x = "${secret}"\n`, 10_000)
      assert.equal(problems.length, 1, name)
      assert.ok(!problems[0].includes(secret), name)
    }
  })

  it('flags the forge token itself, an empty diff and an oversized diff', () => {
    assert.deepEqual(scanForSecrets(`${clean}+t = forge-token-123\n`, 1000, ['forge-token-123']), ['it contains the forge token'])
    assert.deepEqual(scanForSecrets('  \n', 1000), ['the diff is empty'])
    assert.match(scanForSecrets('x'.repeat(2001), 2000)[0], /over the 2000-byte cap/)
  })
})

describe('pr-review CI state machine', () => {
  function clock() {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => { t += ms } }
  }
  const opts = (c: ReturnType<typeof clock>) => ({ waitMs: 600_000, graceMs: 120_000, pollMs: 30_000, ...c })
  const seq = (...states: (CiStatus | Error)[]) => {
    let i = 0
    return async () => {
      const s = states[Math.min(i++, states.length - 1)]
      if (s instanceof Error) throw s
      return s
    }
  }

  it('waits through pending to success or failure', async () => {
    assert.equal(await waitForCi(seq({ state: 'pending', count: 2 }, { state: 'pending', count: 2 }, { state: 'success', count: 2 }), opts(clock())), 'success')
    assert.equal(await waitForCi(seq({ state: 'pending', count: 1 }, { state: 'failure', count: 1 }), opts(clock())), 'failure')
    assert.equal(await waitForCi(seq({ state: 'error', count: 1 }), opts(clock())), 'error')
    assert.equal(await waitForCi(seq({ state: 'warning', count: 1 }), opts(clock())), 'warning')
  })

  it('reports none after the grace period and timeout after the wait', async () => {
    const c1 = clock()
    assert.equal(await waitForCi(seq({ state: '', count: 0 }), opts(c1)), 'none')
    assert.equal(c1.now(), 120_000)
    const c2 = clock()
    assert.equal(await waitForCi(seq({ state: 'pending', count: 0 }, { state: 'pending', count: 3 }), opts(c2)), 'timeout')
    assert.equal(c2.now(), 600_000)
  })

  it('treats an unknown settled state as error', async () => {
    assert.equal(await waitForCi(seq({ state: 'mystery', count: 1 }), opts(clock())), 'error')
  })

  it('retries transient fetch errors but gives up after three in a row', async () => {
    assert.equal(await waitForCi(seq(new Error('x'), new Error('y'), { state: 'success', count: 1 }), opts(clock())), 'success')
    await assert.rejects(waitForCi(seq(new Error('a'), new Error('b'), new Error('c')), opts(clock())), /c/)
  })
})

describe('pr-review run', () => {
  const TOKEN = 'forge-token-abcdef123456'
  const HEAD = 'a'.repeat(40)
  const BASE = 'b'.repeat(40)
  const DIFF = 'diff --git a/x.ts b/x.ts\n+export const x = 1\n'

  interface World {
    ciStates: string[]
    heads?: string[]
    diff?: string
    /** Body of GET actions/runs; defaults to a Gitea-shaped list keyed by head_sha. */
    runs?: unknown
    calls: string[]
    authHeaders: string[]
  }

  function mockFetch(w: World): FetchFn {
    let ciCall = 0
    let pullCall = 0
    return async (url, init) => {
      const u = new URL(url)
      w.calls.push(u.pathname + u.search)
      w.authHeaders.push(init.headers.Authorization)
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
      const p = u.pathname.replace('/api/v1/', '')
      if (p === 'repos/o/r/pulls/7') {
        const heads = w.heads ?? [HEAD]
        const head = heads[Math.min(pullCall++, heads.length - 1)]
        return json({ state: 'open', title: 'T', body: 'B', base: { sha: BASE, ref: 'main' }, head: { sha: head } })
      }
      if (p === 'repos/o/r/pulls/7.diff') return { ok: true, status: 200, json: async () => ({}), text: async () => w.diff ?? DIFF }
      if ((w.heads ?? [HEAD]).some(head => p === `repos/o/r/commits/${head}/status`)) {
        const state = w.ciStates[Math.min(ciCall++, w.ciStates.length - 1)]
        return json({ state, statuses: [{ context: 'ci/test', status: state, target_url: 'https://forge.example/run/1' }] })
      }
      if (p === 'repos/o/r/actions/runs') return json(w.runs ?? { workflow_runs: [{ id: 11, head_sha: HEAD }, { id: 12, head_sha: 'c'.repeat(40) }] })
      if (p === 'repos/o/r/actions/runs/11/jobs') return json({ jobs: [{ id: 21, name: 'test', conclusion: 'failure' }, { id: 22, name: 'lint', conclusion: 'success' }] })
      if (p === 'repos/o/r/actions/jobs/21/logs') return { ok: true, status: 200, json: async () => ({}), text: async () => 'line1\nFAILED: test_x\n' }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
    }
  }

  function setup(answers: Record<string, ProcessOutcome>, w: Partial<World> = {}) {
    const world: World = { ciStates: ['success'], calls: [], authHeaders: [], ...w }
    const printed: string[] = []
    const invoked: ReviewerInvocation[] = []
    let t = 0
    const stateDir = tempDir()
    const { config } = parsePrReviewSettings({
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: '/unused',
      prReviewCodexCommand: 'codex',
      prReviewClaudeCommand: 'claude',
      prReviewGoogleCommand: 'agy'
    })
    const deps: RunDeps = {
      config,
      readToken: () => TOKEN,
      fetch: mockFetch(world),
      now: () => t,
      sleep: async (ms) => { t += ms },
      print: (l) => printed.push(l),
      stateDir,
      acquireSlot: async () => () => {},
      runReviewer: async (inv) => {
        invoked.push(inv)
        return answers[inv.command] ?? { code: 1, stdout: '', stderr: '', timedOut: false }
      }
    }
    return { deps, world, printed, invoked, stateDir }
  }

  const args = { repo: 'o/r', number: 7, ciOnly: false }
  const allClean = { codex: codexOut({ type: 'agent_message', text: 'No findings.' }), claude: claudeOut('# Review\nNo findings.'), agy: googleOut('No findings.') }

  it('exits 0 and writes every answer when all reviewers are clean', async () => {
    const s = setup(allClean, { ciStates: ['pending', 'success'] })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.equal(s.invoked.length, 3)
    assert.ok(s.invoked[0].stdin.includes(DIFF) && s.invoked[0].stdin.includes('No findings.'))
    for (const n of ['codex', 'claude', 'google']) {
      const f = path.join(r.outDir!, `${n}.md`)
      assert.equal(fs.statSync(f).mode & 0o777, 0o600)
    }
    assert.ok(r.outDir!.startsWith(path.join(s.stateDir, 'pr-review', 'o__r-7-')))
    assert.match(s.printed.at(-1)!, /^\nVERDICT CLEAN o\/r#7/)
    assert.ok(s.world.authHeaders.every((h) => h === `token ${TOKEN}`))
    assert.ok(!s.printed.join('\n').includes(TOKEN))
  })

  it('names the commit before the first reviewer starts, and reviews nothing when that fails', async () => {
    const s = setup(allClean)
    const seen: Array<[string, number]> = []
    const r = await runPrReview(args, { ...s.deps, onReview: (head) => seen.push([head, s.invoked.length]) })
    assert.deepEqual(seen, [[r.reviewed!.head, 0]])
    const t = setup(allClean)
    const stopped = await runPrReview(args, { ...t.deps, onReview: () => { throw new Error('disk full') } })
    assert.equal(stopped.exitCode, EXIT.cannotRun)
    assert.equal(t.invoked.length, 0)
  })

  it('exits 3 on the #353 pattern instead of reporting findings', async () => {
    const s = setup({ ...allClean, claude: claudeOut('') })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.reviewerError)
    assert.match(s.printed.join('\n'), /claude: ERROR: claude returned an empty answer/)
    assert.match(fs.readFileSync(path.join(r.outDir!, 'claude.md'), 'utf8'), /review error/)
  })

  it('saves a failed reviewer\'s exit code and stderr, redacted, and names the cause in the detail', async () => {
    const failing = { code: 3, stdout: '', stderr: `limit reached, token ${TOKEN}\nsecond line`, timedOut: false }
    const s = setup({ ...allClean, agy: failing })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.reviewerError)
    const saved = fs.readFileSync(path.join(r.outDir!, 'google.stderr.txt'), 'utf8')
    assert.match(saved, /exit code: 3/)
    assert.match(saved, /limit reached/)
    assert.ok(!saved.includes(TOKEN))
    assert.equal(fs.statSync(path.join(r.outDir!, 'google.stderr.txt')).mode & 0o777, 0o600)
    assert.match(r.detail ?? '', /exit code 3, stderr: limit reached/)
    assert.ok(!(r.detail ?? '').includes(TOKEN))
    assert.ok(!fs.existsSync(path.join(r.outDir!, 'codex.stderr.txt')))
  })

  describe('a reviewer that is out of quota', () => {
    const MIN = 60_000
    const usageAt = (ms: number, left = '0%') => `Gemini Models\tFive Hour Limit Remaining\t${left}\t${new Date(ms).toISOString()}\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t`
    const failing = { code: 3, stdout: '', stderr: '', timedOut: false }
    function sequenced(agy: ProcessOutcome[]) {
      const s = setup(allClean)
      const calls: Record<string, number> = {}
      const notes: unknown[] = []
      let slept = 0
      s.deps.sleep = async (ms) => { slept += ms }
      s.deps.runReviewer = async (inv) => {
        calls[inv.command] = (calls[inv.command] ?? 0) + 1
        if (inv.command === 'agy') return agy[Math.min(calls.agy - 1, agy.length - 1)]
        return (allClean as Record<string, ProcessOutcome>)[inv.command]
      }
      s.deps.onWaiting = (n) => notes.push(n)
      return { s, calls, notes, slept: () => slept }
    }

    it('waits for the reset, finishes that reviewer alone and keeps the other answers', async () => {
      const t = sequenced([failing, failing, allClean.agy])
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN)
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.clean)
      assert.deepEqual([t.calls.codex, t.calls.claude, t.calls.agy], [1, 1, 3])
      assert.ok(t.slept() >= 10 * MIN)
      assert.equal(t.notes.length, 2)
      assert.equal((t.notes[0] as { reviewer: string }).reviewer, 'google')
      assert.equal(t.notes[1], null)
    })

    it('does not wait past the bound: it ends as an error that names the reviewer and the time, with the other answers kept', async () => {
      const t = sequenced([failing])
      t.s.deps.reviewerUsage = async () => usageAt(3 * 60 * MIN)
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.equal(t.slept(), 0)
      assert.match(r.detail ?? '', /waiting for reviewer google, expected back 1970-01-01T03:00:00\.000Z/)
      assert.deepEqual((r.answers ?? []).map((a) => [a.reviewer, a.verdict]).sort(), [['claude', 'clean'], ['codex', 'clean'], ['google', 'error']])
    })

    it('does not wait for a failure the usage data does not explain', async () => {
      const t = sequenced([failing])
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN, '95%')
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.equal(t.slept(), 0)
      assert.equal(t.calls.agy, 2)
      assert.doesNotMatch(r.detail ?? '', /waiting for reviewer/)
    })

    it('gives up after a few rounds when the reviewer stays out', async () => {
      const t = sequenced([failing])
      let n = 0
      t.s.deps.reviewerUsage = async () => usageAt(++n * 10 * MIN)
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.ok(t.calls.agy <= 8)
      assert.equal(t.notes.at(-1), null)
      assert.match(r.detail ?? '', /waiting for reviewer google, expected back 1970-01-01T/)
    })

    it('does not wait when another reviewer failed for a reason that will not clear', async () => {
      const t = sequenced([failing])
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN)
      const base = t.s.deps.runReviewer!
      t.s.deps.runReviewer = async (inv, cwd, ms) => (inv.command === 'codex' ? { code: 1, stdout: '', stderr: 'auth failed', timedOut: false } : base(inv, cwd, ms))
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.equal(t.slept(), 0)
      assert.deepEqual(t.notes, [])
    })

    it('takes no reset that is already past from the usage table, and uses the reviewer\'s own words then', async () => {
      const t = sequenced([{ code: 1, stdout: '', stderr: '429 RESOURCE_EXHAUSTED. retry after 20 minutes', timedOut: false }, { code: 1, stdout: '', stderr: '429 RESOURCE_EXHAUSTED. retry after 20 minutes', timedOut: false }, allClean.agy])
      t.s.deps.now = () => 100 * MIN
      t.s.deps.reviewerUsage = async () => usageAt(5 * MIN)
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.clean)
      assert.ok(t.slept() >= 20 * MIN)
    })

    it('does not take an authentication failure for a quota wait, whatever the usage table says', async () => {
      const t = sequenced([{ code: 3, stdout: '', stderr: 'Error: unauthorized, please log in', timedOut: false }])
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN)
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.equal(t.slept(), 0)
      assert.doesNotMatch(r.detail ?? '', /waiting for reviewer/)
    })

    it('counts only the time spent waiting against the bound, and keeps the answers on disk before it waits', async () => {
      const t = sequenced([failing, failing, allClean.agy])
      const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-out-'))
      let sawFiles: string[] = []
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN)
      t.s.deps.onWaiting = (n) => { if (n) sawFiles = fs.readdirSync(out).sort() }
      const r = await runPrReview({ ...args, outDir: out }, t.s.deps)
      assert.equal(r.exitCode, EXIT.clean)
      assert.ok(sawFiles.includes('codex.md') && sawFiles.includes('claude.md'), sawFiles.join(','))
      fs.rmSync(out, { recursive: true, force: true })
    })

    it('goes on when a status note cannot be written', async () => {
      const t = sequenced([failing, failing, allClean.agy])
      t.s.deps.reviewerUsage = async () => usageAt(10 * MIN)
      t.s.deps.onWaiting = () => { throw new Error('disk full') }
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.clean)
    })

    it('waits for a quota refusal that names its own time, with no usage data', async () => {
      const t = sequenced([{ code: 1, stdout: '', stderr: '429 RESOURCE_EXHAUSTED. Please try again in 20 minutes.', timedOut: false }, { code: 1, stdout: '', stderr: '429 RESOURCE_EXHAUSTED. Please try again in 20 minutes.', timedOut: false }, allClean.agy])
      t.s.deps.reviewerUsage = async () => { throw new Error('agy usage failed') }
      const r = await runPrReview(args, t.s.deps)
      assert.equal(r.exitCode, EXIT.clean)
      assert.ok(t.slept() >= 20 * MIN)
    })
  })

  it('returns no raw stderr, and leaves no old stderr file beside a later success', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'stderr-out-'))
    const failing = { code: 3, stdout: '', stderr: `token ${TOKEN}`, timedOut: false }
    const r = await runPrReview({ ...args, outDir: out }, setup({ ...allClean, agy: failing }).deps)
    assert.ok(!JSON.stringify(r).includes(TOKEN))
    assert.ok(fs.existsSync(path.join(out, 'google.stderr.txt')))
    const again = await runPrReview({ ...args, outDir: out }, setup(allClean).deps)
    assert.equal(again.exitCode, EXIT.clean)
    assert.ok(!fs.existsSync(path.join(out, 'google.stderr.txt')))
    fs.rmSync(out, { recursive: true, force: true })
  })

  it('exits 3, not 1, when Claude answers only with pseudo tool calls (#353 live run)', async () => {
    const s = setup({ ...allClean, claude: claudeOut(PSEUDO_TOOL_FIXTURE) })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.reviewerError)
    assert.match(s.printed.join('\n'), /claude: ERROR: claude attempted tool use/)
  })

  it('names the underlying network error, such as an untrusted CA', async () => {
    const s = setup(allClean)
    const err = new TypeError('fetch failed', { cause: Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }) })
    const r = await runPrReview(args, { ...s.deps, fetch: async () => { throw err } })
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.match(s.printed.at(-1)!, /fetch failed \(SELF_SIGNED_CERT_IN_CHAIN: self-signed certificate in certificate chain\)/)
    assert.ok(!s.printed.join('\n').includes(TOKEN))
  })

  it('tells reviewers the diff is all they get, before and after the diff', () => {
    const p = buildPrompt({ repo: 'o/r', number: 7, title: 'T', base: BASE, head: HEAD, ciNote: '', context: '', diff: DIFF })
    const [before, after] = p.split(DIFF)
    for (const part of [before, after]) {
      assert.match(part, /no tools/i)
      assert.match(part, /only the diff/i)
    }
    assert.match(before, /no repository/i)
    assert.match(after, /No findings\./)
  })

  it('exits 1 on findings', async () => {
    const s = setup({ ...allClean, agy: googleOut('HIGH src/x.ts: bug') })
    assert.equal((await runPrReview(args, s.deps)).exitCode, EXIT.findings)
  })

  it('exits 2 with failing job log tails and runs no reviewer when CI fails', async () => {
    const s = setup(allClean, { ciStates: ['pending', 'failure'] })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.ci)
    assert.equal(s.invoked.length, 0)
    const out = s.printed.join('\n')
    assert.match(out, /CI: failure/)
    assert.match(out, /status ci\/test: failure/)
    assert.match(out, /===== job test \(failure\)\nline1\nFAILED: test_x/)
    assert.ok(!out.includes('job lint'))
  })

  it('finds the failing run in a Forgejo runs payload, which names the head commit_sha', async () => {
    // Shape of Forgejo's GET /repos/{owner}/{repo}/actions/runs: commit_sha, no head_sha.
    const runs = {
      total_count: 2,
      workflow_runs: [
        { id: 12, index_in_repo: 4, title: 'older', commit_sha: 'c'.repeat(40), status: 'success', event: 'pull_request', prettyref: 'refs/pull/7/head', trigger_event: 'pull_request' },
        { id: 11, index_in_repo: 5, title: 'T', commit_sha: HEAD, status: 'failure', event: 'pull_request', prettyref: 'refs/pull/7/head', trigger_event: 'pull_request', html_url: 'https://forge.example/o/r/actions/runs/5' }
      ]
    }
    const s = setup(allClean, { ciStates: ['failure'], runs })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.ci)
    assert.ok(s.world.calls.includes('/api/v1/repos/o/r/actions/runs/11/jobs'))
    assert.ok(!s.world.calls.includes('/api/v1/repos/o/r/actions/runs/12/jobs'))
    assert.match(s.printed.join('\n'), /===== job test \(failure\)\nline1\nFAILED: test_x/)
  })

  it('prefers commit_sha over head_sha when a run carries both', async () => {
    const runs = { workflow_runs: [{ id: 12, commit_sha: 'c'.repeat(40), head_sha: HEAD }, { id: 11, commit_sha: HEAD, head_sha: 'd'.repeat(40) }] }
    const s = setup(allClean, { ciStates: ['failure'], runs })
    await runPrReview(args, s.deps)
    assert.ok(s.world.calls.includes('/api/v1/repos/o/r/actions/runs/11/jobs'))
    assert.ok(!s.world.calls.includes('/api/v1/repos/o/r/actions/runs/12/jobs'))
  })

  it('retries a reviewer once after an empty answer and counts it on success', async () => {
    const s = setup(allClean)
    const answers = [claudeOut(''), claudeOut('No findings.')]
    const run = s.deps.runReviewer!
    s.deps.runReviewer = async (inv, cwd, ms) => (inv.command === 'claude' ? (s.invoked.push(inv), answers.shift()!) : run(inv, cwd, ms))
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.equal(s.invoked.filter((i) => i.command === 'claude').length, 2)
    assert.match(s.printed.join('\n'), /claude returned an empty answer; retrying once/)
  })

  it('reports an empty or unparseable answer as incomplete (exit 3) after one retry, never clean or findings', async () => {
    for (const bad of [claudeOut(''), claudeOut('   \n'), ok('not json at all')]) {
      const s = setup({ ...allClean, claude: bad })
      const r = await runPrReview(args, s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      assert.equal(r.verdict, 'error')
      assert.equal(s.invoked.filter((i) => i.command === 'claude').length, 2)
    }
  })

  it('does not retry a reviewer that timed out', async () => {
    const s = setup({ ...allClean, claude: { code: null, stdout: '', stderr: '', timedOut: true } })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.reviewerError)
    assert.equal(s.invoked.filter((i) => i.command === 'claude').length, 1)
  })

  describe('under a review process', () => {
    const withProcess = (s: ReturnType<typeof setup>, over: Partial<ReviewProcess> = {}): RunDeps => ({ ...s.deps, config: applyReviewProcess(s.deps.config, { ...defaultReviewProcess(), fastRounds: 0, ...over }) })
    it('screens with fast models, then starts phase two at whole round one on the same head', async () => {
      const s = setup({ ...allClean, claude: claudeOut('No findings.') })
      const deps = withProcess(s, { fastRounds: 10 })
      const r = await runPrReview(args, deps)
      assert.equal(r.verdict, 'clean', s.printed.join('\n'))
      assert.equal(r.round, 1)
      for (const inv of s.invoked) {
        const prompt = inv.stdin || inv.files.map(file => file.content).join('')
        assert.ok(prompt.startsWith(stanceSection(defaultReviewProcess())))
      }
      const models = () => s.invoked.map(i => i.args.includes('--model') ? i.args[i.args.indexOf('--model') + 1] : '')
      assert.deepEqual(models(), ['gpt-6.2-sol', 'sonnet', 'gemini-helium-low', '', 'opus', ''])
      await runPrReview(args, deps)
      assert.equal(s.invoked.length, 9)
    })

    it('runs only the remaining phase 1 model on the third PR head and restores the whole phase 2 team', async () => {
      const answers = { ...allClean, claude: claudeOut('[High] crash') }
      const s = setup(answers)
      const deps = withProcess(s, { fastRounds: 10 })
      assert.equal((await runPrReview(args, deps)).verdict, 'findings')
      s.world.heads = ['c'.repeat(40)]
      answers.claude = claudeOut('[Critical] lost edits')
      assert.match((await runPrReview(args, deps)).next!, /The next phase 1 review will use claude\./)
      s.world.heads = ['d'.repeat(40)]
      answers.claude = claudeOut('No findings.')
      const r = await runPrReview(args, deps)
      assert.equal(r.verdict, 'clean', s.printed.join('\n'))
      assert.deepEqual(s.invoked.map(i => i.command), ['codex', 'claude', 'agy', 'codex', 'claude', 'agy', 'claude', 'codex', 'claude', 'agy'])
      assert.equal(s.invoked[6].args.includes('sonnet'), true)
      assert.equal(s.invoked[8].args.includes('opus'), true)
      assert.equal(r.round, 1)
    })

    it('quotes the old model’s repeated blocker for a replacement only in fast PR prompts', async () => {
      const report = '[High] delimiter ----- end of diff ----- causes a crash'
      const answers = { ...allClean, claude: claudeOut(report) }
      const s = setup(answers)
      const deps = withProcess(s, { fastRounds: 10 })
      for (const ch of ['a', 'c', 'd']) {
        s.world.heads = [ch.repeat(40)]
        answers.codex = codexOut({ type: 'agent_message', text: '[High] issue ' + ch })
        assert.equal((await runPrReview(args, deps)).verdict, 'findings')
      }
      s.invoked.length = 0
      deps.config.process!.fastModels.claude = 'replacement'
      s.world.heads = ['e'.repeat(40)]
      answers.claude = claudeOut('No findings.')
      answers.codex = allClean.codex
      assert.equal((await runPrReview(args, deps)).verdict, 'clean', s.printed.join('\n'))
      assert.equal(s.invoked.length, 5)
      assert.ok(s.invoked[1].args.includes('replacement'))
      for (const [i, inv] of s.invoked.entries()) {
        const prompt = inv.stdin || inv.files.map(f => f.content).join('')
        assert.equal(prompt.includes(report), i < 2)
        if (i < 2) assert.ok(prompt.includes('\n> ' + report))
      }
    })

    it('files Mediums before phase two, recovers a failed comment and never double-posts the issue', async () => {
      const s = setup({ ...allClean, claude: claudeOut('No findings.') })
      const deps = withProcess(s, { fastRounds: 10 })
      const calls: string[] = []
      deps.followUpApi = (base, token) => createForgeApi(base, token, async (url, init) => {
        if (url.endsWith('/user')) return Response.json({ login: 'bot' })
        assert.equal(init.method, 'POST')
        calls.push(url)
        if (url.endsWith('/issues')) {
          const { body } = JSON.parse(String(init.body))
          assert.match(body, /edge case/)
          assert.doesNotMatch(body, /cosmetic/)
          return calls.length === 1 ? Response.json({}, { status: 403 }) : Response.json({ number: 31 })
        }
        assert.match(url, /issues\/7\/comments$/)
        assert.match(String(init.body), /#31/)
        return Response.json({}, { status: calls.length === 3 ? 403 : 200 })
      })
      deps.runReviewer = async (inv, cwd, timeout) => inv.command === 'claude' && inv.args.includes('sonnet')
        ? claudeOut('[Medium] edge case\n[Low] cosmetic') : s.deps.runReviewer!(inv, cwd, timeout)
      assert.equal((await runPrReview(args, deps)).exitCode, EXIT.cannotRun)
      assert.equal((await runPrReview(args, deps)).exitCode, EXIT.cannotRun)
      assert.equal(s.invoked.length, 2)
      const r = await runPrReview(args, deps)
      assert.equal(r.verdict, 'clean', s.printed.join('\n'))
      assert.equal(r.round, 1)
      assert.equal(calls.length, 4)
      assert.equal(s.invoked.length, 5)
    })

    it('without a publishing API it queues the Mediums as a grouped follow-up, tells the caller, and goes on to the whole round', async () => {
      const s = setup({ ...allClean, claude: claudeOut('No findings.') })
      const deps = withProcess(s, { fastRounds: 10 })
      assert.equal(deps.followUpApi, undefined)
      deps.runReviewer = async (inv, cwd, timeout) => inv.command === 'claude' && inv.args.includes('sonnet')
        ? claudeOut('[Medium] edge case\n[Low] cosmetic') : s.deps.runReviewer!(inv, cwd, timeout)
      const r = await runPrReview(args, deps)
      assert.equal(r.verdict, 'clean', s.printed.join('\n'))
      assert.equal(s.invoked.length, 5)
      const note = s.printed.find((l) => /follow-up issue/i.test(l))
      assert.ok(note, s.printed.join('\n'))
      assert.doesNotMatch(s.printed.join('\n'), /MENTAT_REVIEW_PUBLISH/)
      assert.match(r.next ?? '', /follow-up issue/i)
      const file = /: (\S+follow-up-issue\.md)/.exec(note!)?.[1]
      assert.ok(file, note)
      const text = fs.readFileSync(file!, 'utf8')
      assert.match(text, /- \[ \] Medium/)
      assert.match(text, /edge case/)
      assert.doesNotMatch(text, /cosmetic/)
      assert.equal(fs.statSync(file!).mode & 0o777, 0o600)
      assert.deepEqual(fs.readdirSync(path.dirname(file!)).filter((n) => n.includes('.tmp-')), [])
    })

    it('names the follow-up text again in a later round that skips phase 1', async () => {
      const s = setup({ ...allClean, claude: claudeOut('No findings.') })
      const first = withProcess(s, { fastRounds: 10 })
      first.runReviewer = async (inv, cwd, timeout) => inv.command === 'claude' && inv.args.includes('sonnet')
        ? claudeOut('[Medium] edge case') : s.deps.runReviewer!(inv, cwd, timeout)
      await runPrReview(args, first)
      const again = await runPrReview(args, withProcess(s, { fastRounds: 10 }))
      assert.match(again.next ?? '', /follow-up-issue\.md/, s.printed.join('\n'))
    })

    it('writes no follow-up text when no Medium is queued', async () => {
      const s = setup({ ...allClean, claude: claudeOut('No findings.') })
      const r = await runPrReview(args, withProcess(s, { fastRounds: 10 }))
      assert.equal(r.verdict, 'clean')
      assert.equal(s.printed.some((l) => /follow-up issue/i.test(l)), false)
      assert.doesNotMatch(r.next ?? '', /follow-up issue/i)
      const found: string[] = []
      const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : e.name === 'follow-up-issue.md' && found.push(path.join(d, e.name)) }
      walk(s.stateDir)
      assert.deepEqual(found, [])
    })

    const earlier = (s: ReturnType<typeof setup>, head: string, finishedAt: string) =>
      prReview.writeVerdictFile(path.join(s.stateDir, 'pr-review', `o__r-7-${head.slice(0, 12)}`), {
        schema: prReview.VERDICT_SCHEMA, kind: 'whole', repo: 'o/r', number: 7, head, base: BASE, diffHash: 'd'.repeat(64), round: 1, ci: 'success',
        verdict: 'findings', errorKind: null, providers: [{ name: 'codex', verdict: 'findings', errorKind: null }], startedAt: finishedAt, finishedAt
      })

    it('sends the stance in front of the same prompt, and says what to do next', async () => {
      const plain = setup(allClean)
      await runPrReview(args, plain.deps)
      const s = setup(allClean)
      const r = await runPrReview(args, withProcess(s))
      assert.equal(r.exitCode, EXIT.clean)
      const stance = stanceSection(defaultReviewProcess())
      assert.equal(s.invoked[0].stdin, `${stance}\n${plain.invoked[0].stdin}`)
      assert.equal(plain.printed.some((l) => l.startsWith('NEXT: ')), false)
      assert.match(s.printed.at(-1)!, /^NEXT: The review is clean for head a{12} only/)
      assert.equal(r.next, s.printed.at(-1)!.slice('NEXT: '.length))
    })

    it('leaves a switched-off reviewer out', async () => {
      const s = setup(allClean)
      const r = await runPrReview(args, withProcess(s, { reviewers: { codex: true, claude: false, google: true } }))
      assert.equal(r.exitCode, EXIT.clean)
      assert.deepEqual(s.invoked.map((i) => i.command).sort(), ['agy', 'codex'])
    })

    it('does not run with fewer reviewers than the process needs, before any forge call', async () => {
      const s = setup(allClean)
      const r = await runPrReview(args, withProcess(s, { minReviewers: 3, reviewers: { codex: true, claude: true, google: false } }))
      assert.equal(r.exitCode, EXIT.cannotRun)
      assert.match(s.printed.at(-1)!, /needs 3 reviewers and only 2 are/)
      assert.equal(s.world.calls.length, 0)
      assert.equal(s.invoked.length, 0)
    })

    it('counts the rounds and, at the cap, asks for a delta review from this head', async () => {
      const s = setup({ ...allClean, agy: googleOut('[High] src/x.ts: bug') })
      earlier(s, '1'.repeat(40), '2026-01-01T00:00:00.000Z')
      earlier(s, '2'.repeat(40), '2026-01-02T00:00:00.000Z')
      const r = await runPrReview(args, withProcess(s))
      assert.equal(r.exitCode, EXIT.findings)
      assert.match(r.next!, /last whole-PR round \(3 of 3\)/)
      assert.ok(r.next!.includes(`--delta-from ${HEAD.slice(0, 12)}`))
    })

    it('refuses a whole-PR review past the cap, before the CI wait and the reviewers, and names the last reviewed head', async () => {
      const s = setup(allClean, { ciStates: ['pending', 'success'] })
      earlier(s, '1'.repeat(40), '2026-01-01T00:00:00.000Z')
      earlier(s, '3'.repeat(40), '2026-01-03T00:00:00.000Z')
      earlier(s, '2'.repeat(40), '2026-01-02T00:00:00.000Z')
      const r = await runPrReview(args, withProcess(s))
      assert.equal(r.exitCode, EXIT.cannotRun)
      assert.match(s.printed.at(-1)!, /whole-PR rounds stop at round 3, and this would be round 4/)
      assert.ok(s.printed.at(-1)!.includes(`--delta-from ${'3'.repeat(40)} --repo-dir DIR`))
      assert.equal(s.invoked.length, 0)
      assert.equal(s.world.calls.some((c) => c.includes('/status')), false)
    })

    it('reviews the whole pull request past the cap with --whole-after-cap, and without a process', async () => {
      for (const run of [(s: ReturnType<typeof setup>) => runPrReview({ ...args, wholeAfterCap: true }, withProcess(s)), (s: ReturnType<typeof setup>) => runPrReview(args, s.deps)]) {
        const s = setup(allClean)
        for (const n of ['1', '2', '3']) earlier(s, n.repeat(40), `2026-01-0${n}T00:00:00.000Z`)
        const r = await run(s)
        assert.equal(r.exitCode, EXIT.clean)
        assert.equal(s.invoked.length, 3)
      }
    })

    it('does not count a run whose reviewers all failed, nor a delta review, as a whole-PR round', async () => {
      const s = setup(allClean)
      for (const n of ['1', '2']) earlier(s, n.repeat(40), `2026-01-0${n}T00:00:00.000Z`)
      const failedHead = '3'.repeat(40)
      prReview.writeVerdictFile(path.join(s.stateDir, 'pr-review', `o__r-7-${failedHead.slice(0, 12)}`), {
        schema: prReview.VERDICT_SCHEMA, kind: 'whole', repo: 'o/r', number: 7, head: failedHead, base: BASE, diffHash: 'd'.repeat(64), round: 3, ci: 'success',
        verdict: 'error', errorKind: 'timeout', providers: [{ name: 'codex', verdict: 'error', errorKind: 'timeout' }], startedAt: '2026-01-03T00:00:00.000Z', finishedAt: '2026-01-03T00:00:00.000Z'
      })
      const r = await runPrReview(args, withProcess(s))
      assert.equal(r.exitCode, EXIT.clean, 'this is the third whole-PR round, not the fourth')
      assert.equal(s.invoked.length, 3)
    })

    it('a refused run leaves the verdict this head already has', async () => {
      const s = setup(allClean)
      for (const n of ['1', '2']) earlier(s, n.repeat(40), `2026-01-0${n}T00:00:00.000Z`)
      const first = await runPrReview(args, withProcess(s))
      assert.equal(first.exitCode, EXIT.clean)
      const verdictFile = path.join(first.outDir!, prReview.VERDICT_FILE)
      const before = fs.readFileSync(verdictFile, 'utf8')
      const refused = await runPrReview(args, withProcess(s, { wholeRoundCap: 2 }))
      assert.equal(refused.exitCode, EXIT.cannotRun)
      assert.match(s.printed.at(-1)!, /stop at round 2, and this would be round 3/)
      assert.equal(fs.readFileSync(verdictFile, 'utf8'), before)
    })

    it('a rerun on a head already counted is not a new round', async () => {
      const s = setup(allClean)
      for (const n of ['1', '2']) earlier(s, n.repeat(40), `2026-01-0${n}T00:00:00.000Z`)
      assert.equal((await runPrReview(args, withProcess(s))).exitCode, EXIT.clean)
      assert.equal((await runPrReview(args, withProcess(s))).exitCode, EXIT.clean)
    })

    it('still checks CI alone past the cap and with too few reviewers', async () => {
      const s = setup(allClean)
      for (const n of ['1', '2', '3']) earlier(s, n.repeat(40), `2026-01-0${n}T00:00:00.000Z`)
      const r = await runPrReview({ ...args, ciOnly: true }, withProcess(s, { minReviewers: 3, reviewers: { codex: true, claude: false, google: false } }))
      assert.equal(r.exitCode, EXIT.clean)
    })
  })

  it('stops after CI with --ci-only', async () => {
    const s = setup(allClean)
    assert.equal((await runPrReview({ ...args, ciOnly: true }, s.deps)).exitCode, EXIT.clean)
    assert.equal(s.invoked.length, 0)
  })

  it('refuses to send a diff holding a secret or the token, or one over the cap', async () => {
    for (const diff of [`${DIFF}+k = "${FAKE.github}"\n`, `${DIFF}+t = ${TOKEN}\n`, DIFF + '+'.repeat(400 * 1024)]) {
      const s = setup(allClean, { diff })
      const r = await runPrReview(args, s.deps)
      assert.equal(r.exitCode, EXIT.cannotRun)
      assert.equal(s.invoked.length, 0)
      assert.match(s.printed.at(-1)!, /not sending this PR to reviewers/)
      assert.ok(!s.printed.join('\n').includes(TOKEN))
    }
  })

  it('refuses when the head moves during the CI wait', async () => {
    const s = setup(allClean, { heads: [HEAD, 'd'.repeat(40)] })
    assert.equal((await runPrReview(args, s.deps)).exitCode, EXIT.cannotRun)
    assert.match(s.printed.at(-1)!, /head moved/)
  })

  it('refuses to run until it is configured', async () => {
    const s = setup(allClean)
    const r = await runPrReview(args, { ...s.deps, config: parsePrReviewSettings({}).config })
    assert.equal(r.exitCode, EXIT.cannotRun)
    assert.match(s.printed[0], /not configured/)
    assert.equal(s.world.calls.length, 0)
  })

  it('parses command-line arguments strictly', () => {
    assert.deepEqual(parseRunArgs(['o/r', '7', '--ci-only', '--context', 'c.md']), { repo: 'o/r', number: 7, ciOnly: true, contextFile: 'c.md' })
    assert.equal(parseRunArgs(['o/r', '7', '--whole-after-cap']).wholeAfterCap, true)
    assert.equal(parseRunArgs(['o/r', '7']).wholeAfterCap, undefined)
    assert.throws(() => parseRunArgs(['o/r']))
    assert.throws(() => parseRunArgs(['o/r', '0']))
    assert.throws(() => parseRunArgs(['../r', '1']))
    assert.throws(() => parseRunArgs(['o/r', '1', '--context']))
    assert.throws(() => parseRunArgs(['o/r', '1', '--bogus']))
  })
})

describe('pr-review verdict.json', () => {
  const TOKEN = 'forge-token-abcdef123456'
  const HEAD = 'a'.repeat(40)
  const BASE = 'b'.repeat(40)
  const DIFF = 'diff --git a/x.ts b/x.ts\n+export const x = 1\n'
  const sha = (t: string) => createHash('sha256').update(t).digest('hex')
  const args = { repo: 'o/r', number: 7, ciOnly: false }

  function setup(answers: Record<string, ProcessOutcome>, opts: { ci?: string; diff?: string } = {}) {
    const printed: string[] = []
    let t = 1_700_000_000_000
    const stateDir = tempDir()
    const { config } = parsePrReviewSettings({
      prReviewForgeApiUrl: 'https://forge.example/api/v1',
      prReviewTokenFile: '/unused',
      prReviewCodexCommand: 'codex',
      prReviewClaudeCommand: 'claude',
      prReviewGoogleCommand: 'agy'
    })
    const fetch: FetchFn = async (url) => {
      const p = new URL(url).pathname.replace('/api/v1/', '')
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
      if (p === 'repos/o/r/pulls/7') return json({ state: 'open', title: 'T', body: 'B', base: { sha: BASE, ref: 'main' }, head: { sha: HEAD } })
      if (p === 'repos/o/r/pulls/7.diff') return { ok: true, status: 200, json: async () => ({}), text: async () => opts.diff ?? DIFF }
      if (p === `repos/o/r/commits/${HEAD}/status`) {
        const state = opts.ci ?? 'success'
        return json({ state, statuses: [{ context: 'ci/test', status: state }] })
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' }
    }
    const deps: RunDeps = {
      config,
      readToken: () => TOKEN,
      fetch,
      now: () => (t += 1000),
      sleep: async () => {},
      print: (l) => printed.push(l),
      stateDir,
      acquireSlot: async () => () => {},
      runReviewer: async (inv) => answers[inv.command] ?? { code: 1, stdout: '', stderr: '', timedOut: false }
    }
    return { deps, printed, stateDir }
  }

  const allClean = { codex: codexOut({ type: 'agent_message', text: 'No findings.' }), claude: claudeOut('No findings.'), agy: googleOut('No findings.') }
  const verdictOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'))

  it('writes a clean verdict.json with the identity, per-provider results and times', async () => {
    const s = setup(allClean)
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    const file = path.join(r.outDir!, 'verdict.json')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(r.outDir!).filter((f) => f.endsWith('.tmp')), [])
    const v = verdictOf(r.outDir!)
    assert.equal(v.schema, 1)
    assert.equal(v.kind, 'whole')
    assert.equal(v.repo, 'o/r')
    assert.equal(v.number, 7)
    assert.equal(v.head, HEAD)
    assert.equal(v.base, BASE)
    assert.equal(v.diffHash, sha(DIFF))
    assert.equal(v.verdict, 'clean')
    assert.equal(v.errorKind, null)
    assert.equal(v.ci, 'success')
    assert.equal(v.round, 1)
    assert.deepEqual(v.providers.map((p: any) => [p.name, p.verdict, p.errorKind]), [['codex', 'clean', null], ['claude', 'clean', null], ['google', 'clean', null]])
    assert.ok(Date.parse(v.startedAt) < Date.parse(v.finishedAt))
    assert.ok(!fs.readFileSync(file, 'utf8').includes(TOKEN))
    const read = prReview.readVerdictFile(file)
    assert.equal(read.ok, true)
  })

  it('records findings, and a provider error beside them without an overall error kind', async () => {
    const s = setup({ ...allClean, claude: claudeOut('HIGH src/x.ts: bug'), agy: { code: 1, stdout: '', stderr: 'Error 429: RESOURCE_EXHAUSTED quota exceeded', timedOut: false } })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.findings)
    const v = verdictOf(r.outDir!)
    assert.equal(v.verdict, 'findings')
    assert.equal(v.errorKind, null)
    const google = v.providers.find((p: any) => p.name === 'google')
    assert.equal(google.verdict, 'error')
    assert.equal(google.errorKind, 'quota')
  })

  it('gives an error verdict the error kind of its failed providers', async () => {
    const cases: [Record<string, ProcessOutcome>, string][] = [
      [{ ...allClean, claude: claudeOut('') }, 'empty'],
      [{ ...allClean, claude: { code: null, stdout: '', stderr: '', timedOut: true } }, 'timeout'],
      [{ ...allClean, claude: { code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' } }, 'spawn'],
      [{ ...allClean, agy: { code: 1, stdout: '', stderr: 'quota exceeded for this model (429)', timedOut: false } }, 'quota'],
      [{ ...allClean, claude: { code: 2, stdout: '', stderr: 'boom', timedOut: false } }, 'reviewer-error'],
      [{ ...allClean, claude: { code: 2, stdout: '', stderr: 'boom', timedOut: false }, agy: { code: null, stdout: '', stderr: '', timedOut: true } }, 'reviewer-error']
    ]
    for (const [answers, kind] of cases) {
      const s = setup(answers)
      const r = await runPrReview(args, s.deps)
      assert.equal(r.exitCode, EXIT.reviewerError)
      const v = verdictOf(r.outDir!)
      assert.equal(v.verdict, 'error')
      assert.equal(v.errorKind, kind)
      assert.ok(v.providers.some((p: any) => p.verdict === 'error' && p.errorKind))
    }
  })

  it('writes an error verdict with kind ci, no diffHash and no round when CI fails', async () => {
    const s = setup(allClean, { ci: 'failure' })
    const r = await runPrReview(args, s.deps)
    assert.equal(r.exitCode, EXIT.ci)
    const v = verdictOf(r.outDir!)
    assert.equal(v.verdict, 'error')
    assert.equal(v.errorKind, 'ci')
    assert.equal(v.ci, 'failure')
    assert.equal(v.diffHash, null)
    assert.equal(v.round, null)
    assert.deepEqual(v.providers, [])
    assert.equal(prReview.readVerdictFile(path.join(r.outDir!, 'verdict.json')).ok, true)
  })

  it('writes an error verdict with kind secrets or too-large and the diff hash when the diff is refused', async () => {
    const secret = `${DIFF}+k = "${'gh' + 'p_' + 'A'.repeat(36)}"\n`
    const big = DIFF + '+'.repeat(400 * 1024)
    for (const [diff, kind] of [[secret, 'secrets'], [big, 'too-large']] as const) {
      const s = setup(allClean, { diff })
      const r = await runPrReview(args, s.deps)
      assert.equal(r.exitCode, EXIT.cannotRun)
      assert.match(s.printed.at(-1)!, /not sending this PR to reviewers/)
      const runDir = path.join(s.stateDir, 'pr-review', `o__r-7-${HEAD.slice(0, 12)}`)
      const v = verdictOf(runDir)
      assert.equal(v.errorKind, kind)
      assert.equal(v.diffHash, sha(diff))
      assert.equal(v.round, null)
      assert.ok(!fs.readFileSync(path.join(runDir, 'verdict.json'), 'utf8').includes('p_AAAA'))
    }
  })

  it('writes no verdict.json for --ci-only or when the review cannot run before a head is known', async () => {
    const s = setup(allClean)
    const r = await runPrReview({ ...args, ciOnly: true }, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.equal(fs.existsSync(path.join(s.stateDir, 'pr-review')), false)
  })

  it('counts rounds as distinct heads with a verdict file, and a re-review of one head is not a new round', async () => {
    const s = setup(allClean)
    const runs = path.join(s.stateDir, 'pr-review')
    const other = prReview.sha256Hex('x')
    const baseVerdict = (): any => ({
      schema: 1, kind: 'whole', repo: 'o/r', number: 7, head: HEAD, base: BASE, diffHash: other, round: 1, ci: 'success',
      verdict: 'findings', errorKind: null,
      providers: [{ name: 'codex', verdict: 'findings', errorKind: null }],
      startedAt: '2026-12-25T00:00:00.000Z', finishedAt: '2026-12-25T00:01:00.000Z'
    })
    const seed = (head: string, mutate: (v: any) => void = () => {}) => {
      const v = { ...baseVerdict(), head }
      mutate(v)
      prReview.writeVerdictFile(path.join(runs, `o__r-7-${head.slice(0, 12)}`), v)
    }
    seed('c'.repeat(40))
    seed('d'.repeat(40))
    // Another PR, and a run that never reached a reviewer, do not count.
    prReview.writeVerdictFile(path.join(runs, `o__r-70-${'e'.repeat(12)}`), { ...baseVerdict(), number: 70, head: 'e'.repeat(40) })
    seed('f'.repeat(40), (v) => { v.verdict = 'error'; v.errorKind = 'ci'; v.diffHash = null; v.round = null; v.providers = [] })
    const r1 = await runPrReview(args, s.deps)
    assert.equal(verdictOf(r1.outDir!).round, 3)
    const r2 = await runPrReview(args, s.deps)
    assert.equal(r2.outDir, r1.outDir)
    assert.equal(verdictOf(r2.outDir!).round, 3)
  })

  it('keeps the exit code and warns when verdict.json cannot be written', async () => {
    const s = setup(allClean)
    const out = path.join(s.stateDir, 'custom-out')
    fs.mkdirSync(path.join(out, 'verdict.json'), { recursive: true })
    const r = await runPrReview({ ...args, outDir: out }, s.deps)
    assert.equal(r.exitCode, EXIT.clean)
    assert.match(s.printed.join('\n'), /warning: could not write verdict\.json/)
    assert.match(s.printed.at(-1)!, /^\nVERDICT CLEAN o\/r#7/)
  })

  it('removes the previous verdict.json when a run starts, so an early failure cannot leave the old one standing', async () => {
    const failures: [string, (s: ReturnType<typeof setup>, outDir: string) => Promise<void> | void, string?][] = [
      ['CI stops the rerun', async () => {}, 'failure'],
      ['a forge call fails after the head is known', (s) => {
        const real = s.deps.fetch
        s.deps.fetch = async (url, init) => {
          if (new URL(url).pathname.endsWith('/status')) throw new TypeError('fetch failed')
          return real(url, init)
        }
      }],
      ['writing the new verdict fails', (s, outDir) => {
        const real = s.deps.runReviewer!
        s.deps.runReviewer = async (inv, cwd, ms) => {
          // The old file is gone by now; a directory in its place makes the new write fail.
          fs.mkdirSync(path.join(outDir, 'verdict.json'), { recursive: true })
          return real(inv, cwd, ms)
        }
      }]
    ]
    for (const [label, breakRun, ci] of failures) {
      const s = setup(allClean)
      const first = await runPrReview(args, s.deps)
      assert.equal(first.exitCode, EXIT.clean, label)
      const file = path.join(first.outDir!, 'verdict.json')
      assert.equal(prReview.readVerdictFile(file).ok, true, label)
      await breakRun(s, first.outDir!)
      if (ci) {
        const real = s.deps.fetch
        s.deps.fetch = async (url, init) => {
          const res = await real(url, init)
          if (!new URL(url).pathname.endsWith('/status')) return res
          const body = { state: ci, statuses: [{ context: 'ci/test', status: ci }] }
          return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }
        }
      }
      await runPrReview(args, s.deps)
      const read = prReview.readVerdictFile(file)
      assert.equal(read.ok && read.verdict.verdict === 'clean', false, `${label}: the first run's clean verdict must not survive`)
    }
  })

  it('removes the previous verdict.json of an explicit --out folder before the first forge call', async () => {
    const s = setup(allClean)
    const out = path.join(s.stateDir, 'custom-out')
    assert.equal((await runPrReview({ ...args, outDir: out }, s.deps)).exitCode, EXIT.clean)
    const file = path.join(out, 'verdict.json')
    assert.equal(prReview.readVerdictFile(file).ok, true)
    s.deps.fetch = async () => { throw new TypeError('fetch failed') }
    assert.equal((await runPrReview({ ...args, outDir: out }, s.deps)).exitCode, EXIT.cannotRun)
    assert.equal(fs.existsSync(file), false)
  })

  it('leaves an earlier verdict.json alone on a --ci-only run, which reviews nothing', async () => {
    const s = setup(allClean)
    const first = await runPrReview(args, s.deps)
    assert.equal((await runPrReview({ ...args, ciOnly: true }, s.deps)).exitCode, EXIT.clean)
    assert.equal(prReview.readVerdictFile(path.join(first.outDir!, 'verdict.json')).ok, true)
  })

  it('redacts the token before cutting a provider detail, so no prefix of it survives the cut', () => {
    const detail = 'x'.repeat(480) + TOKEN + ' trailing text'
    const [p] = prReview.providerVerdicts([{ name: 'claude', verdict: 'error', text: '', detail, errorKind: 'reviewer-error' }], [TOKEN])
    assert.ok(p.detail!.length <= 500)
    assert.ok(!p.detail!.includes('forge'))
    assert.ok(p.detail!.includes('[redacted]'))
  })

  describe('quota detection', () => {
    const fail = (stdout: string, stderr = '') => ({ code: 1, stdout, stderr, timedOut: false })

    it('does not read quota from stdout prose on a failed exit', () => {
      assert.equal(prReview.parseReviewerOutput('claude', fail('The code has a rate limit bug: it returns 429 too early.')).errorKind, 'reviewer-error')
      assert.equal(prReview.parseReviewerOutput('google', fail(JSON.stringify({ response: 'Findings: the client ignores a rate limit (429).' }))).errorKind, 'reviewer-error')
    })

    it('reads quota from stderr and from the error a provider reports on stdout', () => {
      assert.equal(prReview.parseReviewerOutput('google', fail('', 'Error 429: RESOURCE_EXHAUSTED')).errorKind, 'quota')
      assert.equal(prReview.parseReviewerOutput('google', fail(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }))).errorKind, 'quota')
      assert.equal(prReview.parseReviewerOutput('google', ok(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }))).errorKind, 'quota')
      assert.equal(prReview.parseReviewerOutput('codex', ok(JSON.stringify({ type: 'error', message: '429 Too Many Requests' }))).errorKind, 'quota')
      assert.equal(prReview.parseReviewerOutput('claude', fail(JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 429 rate limit' }))).errorKind, 'quota')
    })
  })

  describe('reader and validator', () => {
    const valid = () => ({
      schema: 1, kind: 'whole', repo: 'o/r', number: 7, head: HEAD, base: BASE, diffHash: sha(DIFF), round: 2, ci: 'success',
      verdict: 'clean', errorKind: null,
      providers: [{ name: 'codex', verdict: 'clean', errorKind: null }, { name: 'claude', verdict: 'clean', errorKind: null }],
      startedAt: '2026-12-25T00:00:00.000Z', finishedAt: '2026-12-25T00:01:00.000Z'
    })
    const check = (mutate: (v: any) => void) => {
      const v: any = valid()
      mutate(v)
      return prReview.parseVerdictFile(JSON.stringify(v))
    }

    it('accepts a valid verdict and returns it', () => {
      const r = prReview.parseVerdictFile(JSON.stringify(valid()))
      assert.ok(r.ok)
      if (r.ok && r.verdict.kind === 'whole') assert.equal(r.verdict.diffHash, sha(DIFF))
    })

    it('rejects anything that is not a well-formed verdict, with a reason', () => {
      const bad: [string, (v: any) => void][] = [
        ['schema', (v) => { v.schema = 2 }],
        ['kind', (v) => { v.kind = 'bogus' }],
        ['repo', (v) => { v.repo = '../x' }],
        ['number', (v) => { v.number = 0 }],
        ['head', (v) => { v.head = 'zz' }],
        ['diffHash', (v) => { v.diffHash = 'abc' }],
        ['diffHash', (v) => { v.diffHash = null }],
        ['verdict', (v) => { v.verdict = 'maybe' }],
        ['errorKind', (v) => { v.verdict = 'error' }],
        ['errorKind', (v) => { v.errorKind = 'quota' }],
        ['providers', (v) => { v.providers = [] }],
        ['providers', (v) => { v.providers[0] = { name: 'codex', verdict: 'error', errorKind: 'timeout' } }],
        ['providers', (v) => { v.providers[0].errorKind = 'timeout' }],
        ['round', (v) => { v.round = 0 }],
        ['startedAt', (v) => { v.startedAt = 'yesterday' }],
        ['finishedAt', (v) => { delete v.finishedAt }]
      ]
      for (const [field, mutate] of bad) {
        const r = check(mutate)
        assert.equal(r.ok, false, `${field} should be rejected`)
        if (!r.ok) assert.match(r.error, new RegExp(field))
      }
      for (const text of ['', 'not json', '[]', 'null']) assert.equal(prReview.parseVerdictFile(text).ok, false)
    })

    it('accepts a null diffHash only for an error of kind ci, and an error with no providers only for a run that never reached them', () => {
      assert.equal(check((v) => { v.verdict = 'error'; v.errorKind = 'ci'; v.diffHash = null; v.providers = []; v.round = null }).ok, true)
      assert.equal(check((v) => { v.verdict = 'error'; v.errorKind = 'secrets'; v.providers = []; v.round = null }).ok, true)
      assert.equal(check((v) => { v.verdict = 'error'; v.errorKind = 'secrets'; v.diffHash = null; v.providers = [] }).ok, false)
    })

    it('reports a missing or unreadable file as not ok', () => {
      const r = prReview.readVerdictFile(path.join(tempDir(), 'verdict.json'))
      assert.equal(r.ok, false)
    })
  })
})

describe('the path of the token file', () => {
  const HOMES = { win32: 'C:\\Users\\example', linux: '/home/example' } as const
  /** The file each system reads; null: refused. */
  const rows: Array<[text: string, onWindows: string | null, elsewhere: string | null]> = [
    ['C:\\Users\\a\\token', 'C:\\Users\\a\\token', null],
    ['c:/Users/a/token', 'c:/Users/a/token', null],
    ['\\\\server\\share\\token', '\\\\server\\share\\token', null],
    ['~\\.mentat\\token', 'C:\\Users\\example\\.mentat\\token', null],
    ['~/.mentat/token', 'C:\\Users\\example\\.mentat\\token', '/home/example/.mentat/token'],
    ['/work/token', '/work/token', '/work/token'],
    ['C:token', null, null],
    ['\\work\\token', null, null],
    ['\\\\.\\pipe\\token', null, null],
    ['\\\\?\\C:\\token', null, null],
    ['token', null, null],
    ['.\\token', null, null]
  ]
  for (const [text, onWindows, elsewhere] of rows) {
    for (const [platform, file] of [['win32', onWindows], ['linux', elsewhere]] as const) {
      it(`${text} on ${platform}: ${file ?? 'refused'}`, () => {
        const { config, errors } = parsePrReviewSettings({ prReviewTokenFile: text }, platform)
        assert.deepEqual([config.tokenFile, errors.length], [file === null ? '' : text, file === null ? 1 : 0])
        if (file !== null) assert.equal(expandHome(config.tokenFile, HOMES[platform], platform), file)
      })
    }
  }
})

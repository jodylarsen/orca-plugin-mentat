/**
 * The `mentat` MCP server end to end, with real processes: Node runs the server's entry, the
 * test speaks MCP over its standard streams, the server starts the real review tool, which reads
 * a real temporary git repository and runs a reviewer command. That command is a stub script
 * written here, taking the arguments and printing the JSON the Claude reviewer is run with and
 * read from (`reviewerInvocation` and `parseReviewerOutput` in pr-review.ts).
 *
 * Skipped on Windows: the stub is started through its `#!` line, which Windows does not have.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import { createServer } from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import readline from 'node:readline'
import { after, describe, it } from 'node:test'
import { readVerdictFile } from './pr-review'
import { reviewOfHead } from './review-of-head'

const STUB = `#!/usr/bin/env node
// Stands in for the claude CLI: the prompt on standard input, one JSON object on standard output.
const wanted = ['-p', '--tools', '--no-session-persistence', '--output-format', 'json']
const missing = wanted.filter((a) => !process.argv.includes(a))
let prompt = ''
process.stdin.on('data', (chunk) => (prompt += chunk))
process.stdin.on('end', () => {
  const marked = /^\\+.*BUG_MARKER/m.test(prompt) && !prompt.includes('EVIDENCE_MARKER')
  const result = missing.length
    ? ''
    : marked
      ? '[High] src/a.ts: the line with BUG_MARKER is a defect. Reproducer: read it. Fix: remove it.'
      : prompt.includes('Phase 1 format') ? 'No findings.' : 'No findings.\\nReviewed head as asked.'
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }))
})
`

const dirs: string[] = []
const servers: ChildProcessWithoutNullStreams[] = []
after(() => {
  for (const s of servers) s.kill('SIGKILL')
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})

function tempDir(): string {
  // The reviewer command of the settings may hold letters, digits and "_.+-/" only: no temp folder with other characters.
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-mcp-e2e-')))
  dirs.push(d)
  return d
}

interface Client {
  request: (method: string, params?: unknown) => Promise<any>
  notify: (method: string) => void
  /** Write these bytes to the server's input as they are. */
  raw: (text: string) => void
  lines: string[]
  stderr: () => string
  close: () => Promise<number | null>
}

function startServer(configPath: string): Client {
  const entry = path.join(import.meta.dirname, 'pr-review-mcp-cli.ts')
  const child = spawn(process.execPath, ['--use-system-ca', entry, '--config', configPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  servers.push(child)
  const waiting = new Map<number, (message: any) => void>()
  const lines: string[] = []
  let stderr = ''
  child.stderr.on('data', (c) => (stderr += c))
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line)
    const message = JSON.parse(line) // anything that is not a protocol message fails the test here
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  let nextId = 1
  return {
    lines,
    stderr: () => stderr,
    notify: (method) => void child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'),
    raw: (text) => void child.stdin.write(text),
    request: (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        const timer = setTimeout(() => reject(new Error(`no answer to ${method} within 90 s; stderr: ${stderr}`)), 90_000)
        waiting.set(id, (message) => {
          clearTimeout(timer)
          resolve(message)
        })
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n')
      }),
    close: () =>
      new Promise((resolve) => {
        child.on('exit', (code) => resolve(code))
        child.stdin.end()
      })
  }
}

async function callTool(client: Client, name: string, args: unknown): Promise<any> {
  const res = await client.request('tools/call', { name, arguments: args })
  assert.equal(res.error, undefined, JSON.stringify(res.error))
  assert.notEqual(res.result.isError, true, res.result.content[0].text)
  return JSON.parse(res.result.content[0].text)
}

async function review(client: Client, repoDir: string, context: string, more: Record<string, unknown> = {}): Promise<any> {
  const started = await callTool(client, 'review_work', { repo_dir: repoDir, context, ...more })
  assert.equal(started.status, 'started')
  for (let i = 0; i < 30; i++) {
    const result = await callTool(client, 'review_result', { run_id: started.run_id, wait_seconds: 5 })
    if (result.status === 'done') return { ...result, runId: started.run_id }
    assert.deepEqual(result, { status: 'running' })
  }
  return assert.fail(`the review did not finish; stderr: ${client.stderr()}`)
}

describe('mentat MCP server: end to end with real processes', { skip: process.platform === 'win32' ? 'the reviewer stub needs a #! line' : false }, () => {
  it('reviews committed work clean, then finds the defect of the next commit', { timeout: 240_000 }, async () => {
    const root = tempDir()
    const stateDir = path.join(root, 'state')
    const repoDir = path.join(root, 'repo')
    fs.mkdirSync(stateDir)
    fs.mkdirSync(repoDir)
    const stub = path.join(root, 'claude-stub')
    fs.writeFileSync(stub, STUB, { mode: 0o755 })
    const configPath = path.join(stateDir, 'pr-review.json')
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, cli: null, settings: { prReviewClaudeCommand: stub, prReviewReviewerTimeoutMinutes: 2 } }))

    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, env, encoding: 'utf8' }).trim()
    const commit = (file: string, text: string, message: string) => {
      fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true })
      fs.writeFileSync(path.join(repoDir, file), text)
      git('add', '--all')
      git('commit', '-q', '-m', message)
      return git('rev-parse', 'HEAD')
    }
    git('init', '-q', '-b', 'main')
    commit('src/a.ts', 'export const a = 1\n', 'base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', '-b', 'feat/x')
    const head1 = commit('src/a.ts', 'export const a = 2\n', 'change a')

    const client = startServer(configPath)
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.deepEqual(init.result.capabilities, { tools: {} })
    assert.equal(init.result.serverInfo.name, 'mentat')
    client.notify('notifications/initialized')
    const listed = await client.request('tools/list', {})
    assert.deepEqual(listed.result.tools.map((t: { name: string }) => t.name), ['review_work', 'review_result'])

    const first = await review(client, repoDir, 'Sets a to 2. Ran the tests: all passed.')
    assert.equal(first.verdict, 'clean', JSON.stringify(first))
    assert.equal(first.round, 1)
    assert.equal(first.detail, null)
    const base = git('rev-parse', 'origin/main')
    assert.equal(first.next, `The review is clean for head ${head1.slice(0, 12)} only, measured against origin/main (merge base ${base.slice(0, 12)}). A new commit needs a new review.`)
    assert.deepEqual([first.head, first.base, first.base_ref, first.from_head, first.scope], [head1, base, 'origin/main', null, 'whole'], 'the result names the commit it is for')
    assert.deepEqual(first.answers, [{ reviewer: 'claude', verdict: 'clean', text: 'No findings.\nReviewed head as asked.' }])

    const head2 = commit('src/a.ts', 'export const a = 2\nexport const b = 0 // BUG_MARKER\n', 'add b')
    const second = await review(client, repoDir, 'Adds b.')
    assert.equal(second.verdict, 'findings', JSON.stringify(second))
    assert.equal(second.round, 2)
    assert.equal(second.next, 'Fix every Critical, High, Medium or Low finding (this was round 2 of 3). Then commit, and start the review again on the new head.')
    assert.equal(second.answers.length, 1)
    assert.equal(second.answers[0].verdict, 'findings')
    assert.match(second.answers[0].text, /^\[High\] src\/a\.ts: the line with BUG_MARKER is a defect\./)
    assert.equal(second.head, head2)

    // The same head again, with evidence in the context, as the skill says: the new run has its own answer, and the earlier run keeps its own.
    const third = await review(client, repoDir, 'The marked line is no defect: EVIDENCE_MARKER, the test of b passes.')
    assert.equal(third.verdict, 'clean', JSON.stringify(third))
    assert.equal(third.head, head2)
    assert.equal(third.round, 2, 'a head reviewed again is the same round')
    const earlier = await callTool(client, 'review_result', { run_id: second.runId })
    assert.equal(earlier.verdict, 'findings')
    assert.match(earlier.answers[0].text, /BUG_MARKER is a defect/, 'the earlier run still returns what its own reviewer said')
    assert.deepEqual(third.answers, [{ reviewer: 'claude', verdict: 'clean', text: 'No findings.\nReviewed head as asked.' }])

    // A pull request is reviewed only from a folder whose origin names its repository.
    const foreign = await client.request('tools/call', { name: 'review_work', arguments: { repo_dir: repoDir, pr: { repo: 'someone/else', number: 1 } } })
    assert.equal(foreign.result.isError, true)
    assert.match(foreign.result.content[0].text, /pr needs a repo_dir whose origin names the repository/)

    // A line of input without an end is dropped at 1 MiB, answered with an error, and the server reads on.
    const answered = client.lines.length
    client.raw('{"jsonrpc":"2.0","id":999999,"method":"ping","params":{"pad":"' + 'x'.repeat(1024 * 1024 + 10) + '"}}\n')
    assert.deepEqual((await client.request('ping', {})).result, {})
    const dropped = client.lines.slice(answered).map((l) => JSON.parse(l)).find((m) => m.error)
    assert.deepEqual([dropped?.id, dropped?.error.code], [null, -32600], client.lines.slice(answered).join('\n'))
    assert.equal(client.lines.slice(answered).some((l) => JSON.parse(l).id === 999999), false, 'the long line was not handled')

    // What the runs left on disk: a verdict of kind work for each head, and a run folder that holds the review's own output.
    const workDir = path.join(stateDir, 'pr-review', 'work')
    const verdicts = fs.readdirSync(workDir).map((f) => readVerdictFile(path.join(workDir, f, 'verdict.json')))
    const heads = verdicts.map((v) => (v.ok && v.verdict.kind === 'work' ? `${v.verdict.head} ${v.verdict.verdict} ${v.verdict.branch} ${v.verdict.baseRef}` : 'invalid')).sort()
    // One folder per head: the newest run on the second head, the clean one, is what it holds now.
    assert.deepEqual(heads, [`${head1} clean feat/x origin/main`, `${head2} clean feat/x origin/main`].sort())
    const runDir = path.join(stateDir, 'pr-review', 'mcp-runs', second.runId)
    assert.deepEqual(fs.readdirSync(runDir).sort(), ['context.txt', 'output.log', 'result.json', 'result.json.alive', 'result.json.done', 'result.json.head', 'run.json'])
    assert.equal(fs.readFileSync(path.join(runDir, 'result.json.head'), 'utf8'), `${head2}\n`, 'the commit is on record beside the result')
    assert.match(fs.readFileSync(path.join(runDir, 'output.log'), 'utf8'), /VERDICT FINDINGS local\/repo branch feat\/x /)
    assert.equal(fs.statSync(runDir).mode & 0o777, 0o700)

    // Standard output carried protocol messages only, and the server ends when its input ends.
    for (const line of client.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0')
    assert.equal(await client.close(), 0)
  })

  it('finishes a review whose server went away, and a new server reads its result', { timeout: 240_000 }, async () => {
    const root = tempDir()
    const stateDir = path.join(root, 'state')
    const repoDir = path.join(root, 'repo')
    fs.mkdirSync(stateDir)
    fs.mkdirSync(repoDir)
    // A reviewer that takes a while, so that the server is gone before the review is done.
    const stub = path.join(root, 'claude-stub')
    fs.writeFileSync(stub, STUB.replace("process.stdin.on('end', () => {", "process.stdin.on('end', async () => {\n  await new Promise((r) => setTimeout(r, 3000))"), { mode: 0o755 })
    const configPath = path.join(stateDir, 'pr-review.json')
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, cli: null, settings: { prReviewClaudeCommand: stub } }))
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, env, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1\n')
    git('add', '--all')
    git('commit', '-q', '-m', 'base')
    git('checkout', '-q', '-b', 'feat/y')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 2\n')
    git('commit', '-q', '-am', 'change')

    const first = startServer(configPath)
    const started = await callTool(first, 'review_work', { repo_dir: repoDir, base: 'main' })
    assert.deepEqual(await callTool(first, 'review_result', { run_id: started.run_id }), { status: 'running' })
    assert.equal(await first.close(), 0)

    const second = startServer(configPath)
    const busy = await second.request('tools/call', { name: 'review_work', arguments: { repo_dir: repoDir, base: 'main' } })
    assert.equal(busy.result.isError, true, 'the review of the first server still holds the folder')
    assert.match(busy.result.content[0].text, new RegExp(`already running \\(run_id ${started.run_id}\\)`))
    // A folder inside the work tree is the same work tree.
    fs.mkdirSync(path.join(repoDir, 'sub', 'deep'), { recursive: true })
    const inside = await second.request('tools/call', { name: 'review_work', arguments: { repo_dir: path.join(repoDir, 'sub', 'deep'), base: 'main' } })
    assert.equal(inside.result.isError, true, JSON.stringify(inside.result))
    assert.match(inside.result.content[0].text, new RegExp(`a review of this work tree is already running \\(run_id ${started.run_id}\\)`))
    let result: any = { status: 'running' }
    for (let i = 0; i < 30 && result.status === 'running'; i++) result = await callTool(second, 'review_result', { run_id: started.run_id, wait_seconds: 5 })
    assert.equal(result.verdict, 'clean', JSON.stringify(result))
    assert.equal(result.answers[0].reviewer, 'claude')
    assert.equal(await second.close(), 0)
  })

  it('counts the review of a pull request for the forge it was read from, not for a repository of the same name and commits that origin names', { timeout: 240_000 }, async () => {
    const root = tempDir()
    const stateDir = path.join(root, 'state')
    const repoDir = path.join(root, 'repo')
    fs.mkdirSync(stateDir)
    fs.mkdirSync(repoDir)
    const stub = path.join(root, 'claude-stub')
    fs.writeFileSync(stub, STUB, { mode: 0o755 })
    const tokenFile = path.join(root, 'token')
    fs.writeFileSync(tokenFile, 'forge-token-abcdef123456', { mode: 0o600 })
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, env, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'git@github.com:Acme/app.git')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1\n')
    git('add', '--all')
    git('commit', '-q', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 2\n')
    git('commit', '-q', '-am', 'change')
    const head = git('rev-parse', 'HEAD')
    // Another forge on this machine, with the same repository name, pull request and commits.
    const answers: Record<string, unknown> = {
      '/api/v1/repos/Acme/app/pulls/7': { state: 'open', title: 'Change a', body: '', base: { sha: base, ref: 'main' }, head: { sha: head } },
      '/api/v1/repos/Acme/app/pulls/7.diff': `${git('diff', base, head)}\n`,
      [`/api/v1/repos/Acme/app/commits/${head}/status`]: { state: 'success', statuses: [{ context: 'ci/test', status: 'success' }] },
      '/api/v1/repos/Acme/app/actions/runs': { workflow_runs: [] }
    }
    const forge = createServer((req, res) => {
      const answer = answers[(req.url ?? '').split('?')[0]]
      res.statusCode = answer === undefined ? 404 : 200
      res.end(typeof answer === 'string' ? answer : JSON.stringify(answer ?? {}))
    })
    await new Promise<void>((resolve) => forge.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = forge.address() as { port: number }
      const configPath = path.join(stateDir, 'pr-review.json')
      fs.writeFileSync(configPath, JSON.stringify({ version: 1, cli: null, settings: { prReviewClaudeCommand: stub, prReviewForgeApiUrl: `http://127.0.0.1:${port}/api/v1`, prReviewTokenFile: tokenFile } }))
      const client = startServer(configPath)
      const done = await review(client, repoDir, 'Sets a to 2.', { pr: { repo: 'Acme/app', number: 7 } })
      assert.deepEqual([done.verdict, done.head], ['clean', head], JSON.stringify(done))
      const factFor = (repository: string) => reviewOfHead(stateDir, repository, head, { covers: async () => true, isAncestor: async () => true }, Date.now())
      const fact = await factFor('github.com/acme/app')
      assert.equal(fact.state, 'owed', JSON.stringify(fact))
      assert.match((fact as { reason: string }).reason, /was made for 127\.0\.0\.1:\d+\/acme\/app, and origin is github\.com\/acme\/app now/)
      assert.equal((await factFor(`127.0.0.1:${port}/acme/app`)).state, 'clean')
      assert.equal(await client.close(), 0)
    } finally {
      forge.closeAllConnections()
      forge.close()
    }
  })

  it('lets no clean review that ended before it stand for a finished review whose result is lost', { timeout: 240_000 }, async () => {
    const root = tempDir()
    const stateDir = path.join(root, 'state')
    const repoDir = path.join(root, 'repo')
    fs.mkdirSync(stateDir)
    fs.mkdirSync(repoDir)
    // A reviewer that takes a while, so that another review can end while this one runs.
    const stub = path.join(root, 'claude-stub')
    fs.writeFileSync(stub, STUB.replace("process.stdin.on('end', () => {", "process.stdin.on('end', async () => {\n  await new Promise((r) => setTimeout(r, 2000))"), { mode: 0o755 })
    const configPath = path.join(stateDir, 'pr-review.json')
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, cli: null, settings: { prReviewClaudeCommand: stub } }))
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repoDir, env, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'git@github.com:Acme/app.git')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1\n')
    git('add', '--all')
    git('commit', '-q', '-m', 'base')
    git('checkout', '-q', '-b', 'feat/z')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 0 // BUG_MARKER\n')
    git('commit', '-q', '-am', 'change')

    const client = startServer(configPath)
    const done = await review(client, repoDir, 'Sets a to 0.', { base: 'main' })
    assert.equal(done.verdict, 'findings', JSON.stringify(done))
    assert.equal(await client.close(), 0)

    const runsDir = path.join(stateDir, 'pr-review', 'mcp-runs')
    const file = path.join(runsDir, done.runId, 'result.json')
    const lost = JSON.parse(fs.readFileSync(file, 'utf8'))
    const began = fs.statSync(`${file}.head`).mtimeMs
    const between = Math.round((began + lost.finishedAt) / 2)
    /** Another review of the same commit, clean, that ended at this time. */
    const cleanAt = (runId: string, finishedAt: number): void => {
      fs.mkdirSync(path.join(runsDir, runId))
      fs.copyFileSync(path.join(runsDir, done.runId, 'run.json'), path.join(runsDir, runId, 'run.json'))
      fs.writeFileSync(path.join(runsDir, runId, 'result.json'), JSON.stringify({ ...lost, exitCode: 0, verdict: 'clean', answers: [], finishedAt }))
    }
    const later = lost.finishedAt + 20 * 60_000
    const fact = () => reviewOfHead(stateDir, 'github.com/acme/app', done.head, { covers: async () => true, isAncestor: async () => true }, later)
    cleanAt('1'.repeat(32), between)
    assert.match(((await fact()) as { reason: string }).reason, /ended with findings/)
    fs.rmSync(file)
    assert.match(((await fact()) as { reason?: string }).reason ?? 'clean', new RegExp(`run ${done.runId}\\) has left no result`))
    cleanAt('2'.repeat(32), lost.finishedAt + 60_000)
    assert.equal((await fact()).state, 'clean', 'one that ended after it counts')
    fs.rmSync(`${file}.done`)
    assert.match(((await fact()) as { reason?: string }).reason ?? 'clean', /nothing says when it ended/, 'its last sign of life is no end')
  })
})

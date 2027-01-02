/**
 * The `mentat` MCP server: the JSON-RPC handling, and the two tools with a faked process start,
 * a faked liveness test and a faked clock. No process is started here (see pr-review-mcp-e2e.test.ts).
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  HANDSHAKE_VERSIONS,
  MAX_ACTIVE_RUNS,
  MAX_ANSWER_CHARS,
  MAX_LINE_BYTES,
  MCP_RUNS_FOLDER,
  RPC,
  RUN_KEEP_MS,
  STALE_MS,
  SUPPORTED_VERSIONS,
  TOOLS,
  createLineReader,
  createMcpServer,
  inspectRepo,
  readRun,
  randomRunId,
  type McpIo
} from './pr-review-mcp'
import { execFileSync } from 'node:child_process'
import { writeQueueNote } from './pr-review-queue'
import { writeWaitNote } from './pr-review-wait'
import { HEARTBEAT_SUFFIX, cannotRunResult, resultOf, writeResultFile, type RunResultFile } from './pr-review-result'

const tempDirs: string[] = []
function tempDir(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-mcp-test-')))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const START = 1_800_000_000_000

interface Fake {
  io: McpIo
  stateDir: string
  runs: string
  started: { args: string[]; logFile: string; pid: number }[]
  alive: Set<number>
  logged: string[]
  slept: number[]
  clock: { now: number }
  /** Called at every sleep, after the clock has moved. */
  onSleep: { fn: () => void }
  runDir: (id: string) => string
  /** What `inspectRepo` answers: the top folder of the work tree a folder lies in (itself when not listed), and the repository of origin. */
  repo: { tops: Map<string, string | null>; origin: string | null }
  finish: (id: string, result: RunResultFile) => void
}

function fake(stateDir: string = tempDir()): Fake {
  const clock = { now: START }
  const alive = new Set<number>()
  const started: Fake['started'] = []
  const logged: string[] = []
  const slept: number[] = []
  const onSleep = { fn: () => {} }
  let nextPid = 4000
  const repo: Fake['repo'] = { tops: new Map(), origin: null }
  const runs = path.join(stateDir, 'pr-review', MCP_RUNS_FOLDER)
  const io: McpIo = {
    stateDir,
    configPath: path.join(stateDir, 'pr-review.json'),
    now: () => clock.now,
    sleep: async (ms) => {
      slept.push(ms)
      clock.now += ms
      onSleep.fn()
    },
    newRunId: randomRunId,
    startReview: (args, logFile) => {
      const pid = nextPid++
      started.push({ args, logFile, pid })
      alive.add(pid)
      return pid
    },
    isProcessAlive: (pid) => alive.has(pid),
    inspectRepo: async (dir) => {
      const top = repo.tops.has(dir) ? repo.tops.get(dir)! : dir
      return top === null ? null : { top, origin: repo.origin }
    },
    log: (line) => logged.push(line)
  }
  const runDir = (id: string) => path.join(runs, id)
  return { io, stateDir, runs, started, alive, logged, slept, clock, onSleep, runDir, repo, finish: (id, result) => writeResultFile(path.join(runDir(id), 'result.json'), result) }
}

type Server = ReturnType<typeof createMcpServer>
let nextId = 1

async function rpc(server: Server, method: string, params?: unknown): Promise<any> {
  const line = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) }))
  assert.ok(line !== null, 'a request is answered')
  assert.equal(line.includes('\n'), false, 'one message is one line')
  return JSON.parse(line)
}

/** Call a tool. `value` is the parsed JSON of a result, or the plain reason of a refusal. */
async function tool(server: Server, name: string, args: unknown): Promise<{ isError: boolean; value: any }> {
  const res = await rpc(server, 'tools/call', { name, arguments: args })
  assert.equal(res.error, undefined, JSON.stringify(res.error))
  assert.deepEqual(Object.keys(res.result).sort(), res.result.isError ? ['content', 'isError'] : ['content'])
  assert.equal(res.result.content.length, 1)
  assert.equal(res.result.content[0].type, 'text')
  const text: string = res.result.content[0].text
  return res.result.isError ? { isError: true, value: text } : { isError: false, value: JSON.parse(text) }
}

async function startWork(f: Fake, server: Server, more: Record<string, unknown> = {}, repoDir: string = tempDir()): Promise<string> {
  const r = await tool(server, 'review_work', { repo_dir: repoDir, ...more })
  assert.equal(r.isError, false, String(r.value))
  assert.deepEqual(Object.keys(r.value), ['run_id', 'status'])
  assert.equal(r.value.status, 'started')
  assert.match(r.value.run_id, /^[0-9a-f]{32}$/)
  return r.value.run_id
}

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const RANGE = { head: HEAD, base: BASE, baseRef: 'origin/main', fromHead: null, scope: 'whole' as const, mode: 'work' as const }
const NO_RANGE = { head: null, base: null, base_ref: null, from_head: null, scope: null }
const clean: RunResultFile = resultOf({ exitCode: 0, verdict: 'clean', round: 1, next: 'A new commit needs a new review.', reviewed: RANGE })
/** The result of a run in which these reviewers answered; the first one found something. */
const found = (answers: Record<string, string>, more: Partial<RunResultFile> = {}): RunResultFile => ({
  ...resultOf({ exitCode: 1, verdict: 'findings', outDir: '/shared/run/folder', round: 2, reviewed: RANGE, answers: Object.entries(answers).map(([reviewer, text], i) => ({ reviewer, verdict: i === 0 ? 'findings' : 'clean', text, withheld: null })) }),
  ...more
})

describe('mentat MCP server: JSON-RPC', () => {
  it('answers initialize with the client\'s protocol version when it has it, else with its newest', async () => {
    const server = createMcpServer(fake().io)
    for (const version of HANDSHAKE_VERSIONS) {
      const res = await rpc(server, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'client', version: '1' } })
      assert.equal(res.result.protocolVersion, version)
      assert.deepEqual(res.result.capabilities, { tools: {} })
      assert.equal(res.result.serverInfo.name, 'mentat')
      assert.equal(typeof res.result.serverInfo.version, 'string')
      assert.equal('resultType' in res.result, false)
    }
    for (const version of ['2099-01-01', '2026-07-28', undefined, 7]) {
      assert.equal((await rpc(server, 'initialize', { protocolVersion: version })).result.protocolVersion, '2025-11-25', String(version))
    }
    assert.equal(HANDSHAKE_VERSIONS[0], '2025-11-25')
  })

  it('answers no notification, and no response', async () => {
    const server = createMcpServer(fake().io)
    for (const method of ['notifications/initialized', 'notifications/cancelled', 'notifications/whatever', 'tools/list']) {
      assert.equal(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method })), null, method)
    }
    assert.equal(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })), null)
    assert.equal(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } })), null)
  })

  it('answers ping, and lists the two tools with their schemas', async () => {
    const server = createMcpServer(fake().io)
    assert.deepEqual((await rpc(server, 'ping')).result, {})
    const { tools } = (await rpc(server, 'tools/list', {})).result
    assert.deepEqual(tools.map((t: { name: string }) => t.name), ['review_work', 'review_result'])
    for (const t of tools) {
      assert.equal(t.inputSchema.type, 'object')
      assert.equal(typeof t.description, 'string')
      assert.equal(t.inputSchema.additionalProperties, false)
      for (const required of t.inputSchema.required) assert.ok(required in t.inputSchema.properties)
    }
    assert.deepEqual(tools[0].inputSchema.required, ['repo_dir'])
    assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['repo_dir', 'base', 'pr', 'context', 'delta_after_cap'])
    assert.equal(tools[0].inputSchema.properties.delta_after_cap.type, 'boolean')
    assert.deepEqual(tools[1].inputSchema.required, ['run_id'])
    assert.deepEqual(Object.keys(tools[1].inputSchema.properties), ['run_id', 'wait_seconds'])
    assert.equal(tools[1].inputSchema.properties.wait_seconds.maximum, 50)
    assert.equal(tools[0].inputSchema.properties.context.maxLength, 4000)
  })

  it('answers an unknown method with -32601 and a line that is not JSON with -32700', async () => {
    const server = createMcpServer(fake().io)
    const unknown = await rpc(server, 'resources/list')
    assert.equal(unknown.error.code, -32601)
    assert.equal(unknown.result, undefined)
    for (const line of ['not json', '{"jsonrpc":"2.0","id":1,"method":', '']) {
      assert.deepEqual(JSON.parse((await server.handleLine(line))!), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: the line is not JSON' } })
    }
    assert.equal(RPC.methodNotFound, -32601)
  })

  it('answers what is no request with -32600', async () => {
    const server = createMcpServer(fake().io)
    for (const message of [[{ jsonrpc: '2.0', id: 1, method: 'ping' }], 'ping', 7, null, { id: 1, method: 'ping' }, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }, { jsonrpc: '2.0', id: null, method: 'ping' }]) {
      const res = JSON.parse((await server.handleLine(JSON.stringify(message)))!)
      assert.equal(res.error.code, -32600, JSON.stringify(message))
      assert.equal(res.id, null)
    }
    assert.equal(JSON.parse((await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 7 })))!).error.code, -32600)
    assert.equal((await rpc(server, 'ping', [1])).error.code, -32602)
  })

  it('answers a call of an unknown tool, or with arguments that are no object, with -32602', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    for (const params of [{ name: 'review_everything', arguments: {} }, { arguments: {} }, { name: 7 }, { name: 'review_work', arguments: 'repo' }, { name: 'review_work', arguments: [] }]) {
      const res = await rpc(server, 'tools/call', params)
      assert.equal(res.error?.code, -32602, JSON.stringify(params))
    }
    assert.match((await rpc(server, 'tools/call', { name: 'nope' })).error.message, /^Unknown tool: nope$/)
    assert.deepEqual(f.started, [])
  })

  it('serves the revision without a handshake: server/discover, a version in every request, and its own error for one it lacks', async () => {
    const server = createMcpServer(fake().io)
    const meta = (version: unknown) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} } })
    const discover = (await rpc(server, 'server/discover', meta('2026-07-28'))).result
    assert.equal(discover.resultType, 'complete')
    assert.deepEqual(discover.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])
    assert.deepEqual(discover.capabilities, { tools: {} })
    assert.equal(discover._meta['io.modelcontextprotocol/serverInfo'].name, 'mentat')
    // The revision requires both on a result a client may cache; Codex refuses to start a server whose discover result lacks them.
    assert.deepEqual([discover.ttlMs, discover.cacheScope], [0, 'private'])
    const list = (await rpc(server, 'tools/list', meta('2026-07-28'))).result
    assert.equal(list.resultType, 'complete')
    assert.equal(list.tools.length, 2)
    assert.deepEqual([list.ttlMs, list.cacheScope], [0, 'private'])
    // A client decides from these whether to ask its user before a call: reading a result changes nothing.
    assert.deepEqual(
      list.tools.map((tool: any) => [tool.name, tool.annotations]),
      [
        ['review_work', { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }],
        ['review_result', { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }]
      ]
    )
    const refused = await rpc(server, 'tools/call', { name: 'review_result', arguments: { run_id: 'x' }, ...meta('2026-07-28') })
    assert.equal(refused.result.resultType, 'complete')
    assert.equal(refused.result.isError, true)
    assert.equal('resultType' in (await rpc(server, 'tools/list', {})).result, false, 'a handshake client gets the result it knows')
    assert.equal('ttlMs' in (await rpc(server, 'tools/list', {})).result, false)

    for (const version of ['1900-01-01', 7]) {
      const res = await rpc(server, 'tools/list', meta(version))
      assert.deepEqual(res.error, { code: -32022, message: 'Unsupported protocol version', data: { supported: SUPPORTED_VERSIONS, requested: version } })
    }
  })

  it('cuts its input into lines, and drops a line over the limit without holding it', () => {
    const lines: string[] = []
    let tooLong = 0
    const reader = createLineReader(16, (l) => lines.push(l), () => tooLong++)
    const push = (text: string) => reader.push(Buffer.from(text, 'utf8'))
    push('{"a":1}\n{"b"')
    push(':2}\r\n\n')
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}', ''])
    // A line that never ends: fed in pieces, reported once, and nothing of it is kept or handed on.
    for (let i = 0; i < 1000; i++) push('x'.repeat(10))
    assert.equal(tooLong, 1)
    push('tail of it\n{"c":3}\n')
    assert.deepEqual(lines.slice(3), ['{"c":3}'], 'the server reads on after it')
    // Exactly the limit passes, one byte more does not; bytes are counted, not characters.
    push('y'.repeat(16) + '\n' + 'z'.repeat(17) + '\n' + 'ä'.repeat(8) + '\n' + 'ä'.repeat(9) + '\n')
    assert.deepEqual(lines.slice(4), ['y'.repeat(16), 'ä'.repeat(8)])
    assert.equal(tooLong, 3)
    // A character split over two chunks is put together again, and a last line without an end is read at the end of input.
    const bytes = Buffer.from('é!', 'utf8')
    reader.push(bytes.subarray(0, 1))
    reader.push(bytes.subarray(1))
    reader.end()
    assert.equal(lines[lines.length - 1], 'é!')
  })

  it('answers a dropped line with -32600 and names the limit', () => {
    const answer = JSON.parse(createMcpServer(fake().io).tooLongLine())
    assert.deepEqual([answer.jsonrpc, answer.id, answer.error.code], ['2.0', null, RPC.invalidRequest])
    assert.ok(answer.error.message.includes(String(MAX_LINE_BYTES)))
    assert.equal(MAX_LINE_BYTES, 1024 * 1024)
  })

  it('reports a failure of its own as -32603, with the cause on standard error only', async () => {
    const f = fake()
    f.io.newRunId = () => 'not-an-id'
    const server = createMcpServer(f.io)
    const res = await rpc(server, 'tools/call', { name: 'review_work', arguments: { repo_dir: tempDir() } })
    assert.equal(res.error.code, -32603)
    assert.equal(res.error.message.includes('not-an-id'), false)
    assert.equal(f.logged.length, 1)
    assert.match(f.logged[0], /^tools\/call failed: /)
  })
})

describe('mentat MCP server: review_work', () => {
  it('refuses arguments it cannot use, in plain words, and starts nothing', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const file = path.join(dir, 'file')
    fs.writeFileSync(file, '')
    const bad: [Record<string, unknown>, RegExp][] = [
      [{}, /repo_dir is required/],
      [{ repo_dir: '' }, /repo_dir is required/],
      [{ repo_dir: 7 }, /repo_dir is required/],
      [{ repo_dir: 'relative/path' }, /must be an absolute path/],
      [{ repo_dir: '.' }, /must be an absolute path/],
      [{ repo_dir: dir + '\0/x' }, /not a usable path/],
      [{ repo_dir: '/' + 'x'.repeat(5000) }, /not a usable path/],
      [{ repo_dir: path.join(dir, 'missing') }, /is not a folder/],
      [{ repo_dir: file }, /is not a folder/],
      [{ repo_dir: dir, base: '--output=/tmp/x' }, /^base: the base must be a branch, tag or commit id/],
      [{ repo_dir: dir, base: '-c' }, /^base: /],
      [{ repo_dir: dir, base: 'main\nmain' }, /^base: /],
      [{ repo_dir: dir, base: 'main --upload-pack=x' }, /^base: /],
      [{ repo_dir: dir, base: '' }, /^base: the base is empty/],
      [{ repo_dir: dir, base: ['main'] }, /base must be text/],
      [{ repo_dir: dir, pr: 'o/r#7' }, /pr must be an object/],
      [{ repo_dir: dir, pr: { repo: 'o/r' } }, /pr\.number must be/],
      [{ repo_dir: dir, pr: { repo: 'o/r', number: 0 } }, /pr\.number must be/],
      [{ repo_dir: dir, pr: { repo: 'o/r', number: 1.5 } }, /pr\.number must be/],
      [{ repo_dir: dir, pr: { repo: 'o/r', number: '7' } }, /pr\.number must be/],
      [{ repo_dir: dir, pr: { repo: '--work', number: 7 } }, /pr\.repo must look like OWNER\/REPO/],
      [{ repo_dir: dir, pr: { repo: 'o/r/x', number: 7 } }, /pr\.repo must look like/],
      [{ repo_dir: dir, pr: { repo: '--work/x', number: 7 } }, /pr\.repo must look like/],
      [{ repo_dir: dir, pr: { repo: 7, number: 7 } }, /pr\.repo must look like/],
      [{ repo_dir: dir, pr: { repo: 'o/r', number: 7, head: 'x' } }, /has no argument "head"/],
      [{ repo_dir: dir, pr: { repo: 'o/r', number: 7 }, base: 'main' }, /base does not apply with pr/],
      [{ repo_dir: dir, context: 'x'.repeat(4001) }, /context is 4001 characters; at most 4000/],
      [{ repo_dir: dir, context: { text: 'x' } }, /context must be text/],
      [{ repo_dir: dir, delta_after_cap: 'yes' }, /delta_after_cap must be true or false/],
      [{ repo_dir: dir, delta_after_cap: 1 }, /delta_after_cap must be true or false/],
      [{ repo_dir: dir, delta_from: 'a'.repeat(40) }, /review_work has no argument "delta_from"/],
      [{ repo_dir: dir, out: '/tmp/x' }, /has no argument "out"/]
    ]
    for (const [args, reason] of bad) {
      const r = await tool(server, 'review_work', args)
      assert.equal(r.isError, true, JSON.stringify(args))
      assert.match(r.value, reason, JSON.stringify(args))
    }
    assert.deepEqual(f.started, [])
    assert.equal(fs.existsSync(f.runs) && fs.readdirSync(f.runs).length > 0, false)
  })

  it('starts the review of the work with an argument list, and returns at once', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const context = 'Ticket 12.\nRan `npm test`: 3 passed. \u001b[32mok\u001b[0m'
    const id = await startWork(f, server, { base: 'origin/develop', context }, dir)
    const run = f.runDir(id)
    assert.deepEqual(f.started, [{ args: ['--work', '--repo-dir', dir, '--base', 'origin/develop', '--context', path.join(run, 'context.txt'), '--config', f.io.configPath, '--result-file', path.join(run, 'result.json')], logFile: path.join(run, 'output.log'), pid: 4000 }])
    assert.equal(fs.readFileSync(path.join(run, 'context.txt'), 'utf8'), context)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run, 'run.json'), 'utf8')), { runId: id, repoDir: dir, pid: 4000, startedAt: START, mode: 'work' })
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(run).mode & 0o777, 0o700)
      assert.equal(fs.statSync(f.runs).mode & 0o777, 0o700)
      assert.equal(fs.statSync(path.join(run, 'context.txt')).mode & 0o777, 0o600)
      assert.equal(fs.statSync(path.join(run, 'run.json')).mode & 0o777, 0o600)
    }
    assert.deepEqual(f.slept, [], 'it does not wait for the review')
  })

  it('leaves out what was not given, and takes a context of exactly 4000 characters', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const id = await startWork(f, server, { context: '   ' }, dir)
    assert.deepEqual(f.started[0].args, ['--work', '--repo-dir', dir, '--config', f.io.configPath, '--result-file', path.join(f.runDir(id), 'result.json')])
    assert.equal(fs.existsSync(path.join(f.runDir(id), 'context.txt')), false)
    await startWork(f, server, { context: 'x'.repeat(4000) })
  })

  it('runs the pull-request flow for pr, with the folder for the delta the tool may pick', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    f.repo.origin = 'owner/repo'
    const id = await startWork(f, server, { pr: { repo: 'owner/repo', number: 7 } }, dir)
    assert.deepEqual(f.started[0].args, ['owner/repo', '7', '--auto-delta', '--repo-dir', dir, '--config', f.io.configPath, '--result-file', path.join(f.runDir(id), 'result.json')])
  })

  it('passes on that the owner allowed one more delta review past the cap, and only when it is said', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const id = await startWork(f, server, { delta_after_cap: true }, dir)
    assert.deepEqual(f.started[0].args, ['--work', '--repo-dir', dir, '--delta-after-cap', '--config', f.io.configPath, '--result-file', path.join(f.runDir(id), 'result.json')])
    const g = fake()
    const other = tempDir()
    g.repo.origin = 'owner/repo'
    const pr = await startWork(g, createMcpServer(g.io), { pr: { repo: 'owner/repo', number: 7 }, delta_after_cap: true }, other)
    assert.deepEqual(g.started[0].args, ['owner/repo', '7', '--auto-delta', '--repo-dir', other, '--delta-after-cap', '--config', g.io.configPath, '--result-file', path.join(g.runDir(pr), 'result.json')])
    const h = fake()
    const third = tempDir()
    await startWork(h, createMcpServer(h.io), { delta_after_cap: false }, third)
    assert.equal(h.started[0].args.includes('--delta-after-cap'), false)
  })

  it('only enables issue publication for a PR in the session worktree after outward checks', async () => {
    const f = fake()
    const own = tempDir()
    const allowed: boolean[] = []
    const start = f.io.startReview
    f.io.startReview = (args, log, publish) => {
      allowed.push(publish)
      return start(args, log, publish)
    }
    f.io.mayPublish = async root => root === fs.realpathSync(own)
    f.repo.origin = 'Owner/Repo'
    const server = createMcpServer(f.io)
    const pr = { repo: f.repo.origin, number: 7 }
    await startWork(f, server, { pr }, own)
    await startWork(f, server, { pr }, tempDir())
    await startWork(f, server)
    assert.deepEqual(allowed, [true, false, false])
  })

  it('reviews a pull request only of the repository that origin of the folder names', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    f.repo.origin = 'Owner/Repo'
    const other = await tool(server, 'review_work', { repo_dir: dir, pr: { repo: 'owner/other', number: 7 } })
    assert.equal(other.isError, true)
    assert.match(other.value, /pr\.repo must be the repository of repo_dir, which is Owner\/Repo by its origin/)
    f.repo.origin = null
    const local = await tool(server, 'review_work', { repo_dir: dir, pr: { repo: 'local/' + path.basename(dir), number: 7 } })
    assert.equal(local.isError, true)
    assert.match(local.value, /pr needs a repo_dir whose origin names the repository as OWNER\/REPO/)
    assert.deepEqual(f.started, [], 'neither started a review')
    assert.deepEqual(fs.existsSync(f.runs) ? fs.readdirSync(f.runs) : [], [])
    // The forge does not tell names apart by case.
    f.repo.origin = 'Owner/Repo'
    await startWork(f, server, { pr: { repo: 'owner/repo', number: 7 } }, dir)
    assert.equal((f.started as Fake['started'])[0].args[0], 'owner/repo')
    // Without pr the origin does not matter.
    f.repo.origin = null
    await startWork(f, server)
  })

  it('records whether it reviews committed work or a pull request, and what origin named when it was started', async () => {
    const f = fake()
    f.io.inspectRepo = async (dir) => ({ top: dir, origin: 'Acme/app', repository: 'github.com/acme/app' })
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    assert.equal(readRun(f.runDir(id))?.repository, 'github.com/acme/app')
    assert.equal(readRun(f.runDir(id))?.mode, 'work')
    // A pull request is read from the forge of the settings, which origin does not name: the run itself says which it was.
    const pr = await startWork(f, server, { pr: { repo: 'Acme/app', number: 7 } })
    assert.equal(readRun(f.runDir(pr))?.repository, undefined)
    assert.equal(readRun(f.runDir(pr))?.mode, 'pr')
  })

  it('reads the repository of a real folder with no program of the repository run', { skip: process.platform === 'win32' }, async () => {
    const dir = tempDir()
    const marker = path.join(tempDir(), 'ran')
    const script = path.join(tempDir(), 'run.sh')
    fs.writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://forge.example/Some-Owner/some.repo.git')
    git('config', 'core.fsmonitor', script)
    git('config', 'core.pager', script)
    git('config', 'include.path', path.join(tempDir(), 'missing'))
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true })
    assert.deepEqual(await inspectRepo(path.join(dir, 'src', 'deep')), { top: dir, origin: 'Some-Owner/some.repo', repository: 'forge.example:443/some-owner/some.repo' })
    assert.deepEqual(await inspectRepo(dir), { top: dir, origin: 'Some-Owner/some.repo', repository: 'forge.example:443/some-owner/some.repo' })
    git('remote', 'set-url', 'origin', 'git@forge.example:Some-Owner/some.repo.git')
    assert.equal((await inspectRepo(dir, () => 'http://forge.example:3000/api/v1/'))?.repository, 'forge.example:3000/some-owner/some.repo')
    assert.equal((await inspectRepo(dir))?.repository, 'forge.example/some-owner/some.repo')
    assert.equal(await inspectRepo(tempDir()), null, 'a folder in no work tree')
    assert.equal(fs.existsSync(marker), false)
  })

  it('refuses a second review of a work tree while one is running, whichever folder of it is named', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const sub = path.join(dir, 'src')
    const deep = path.join(sub, 'deep')
    fs.mkdirSync(deep, { recursive: true })
    for (const d of [sub, deep]) f.repo.tops.set(d, dir)
    const id = await startWork(f, server, {}, sub)
    for (const d of [dir, sub, deep]) {
      const again = await tool(server, 'review_work', { repo_dir: d })
      assert.equal(again.isError, true, d)
      assert.match(again.value, new RegExp(`a review of this work tree is already running \\(run_id ${id}\\)`))
    }
    assert.equal(f.started.length, 1)
    assert.equal(f.started[0].args[2], sub, 'the review is started in the folder that was named')
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.runDir(id), 'run.json'), 'utf8')).repoDir, dir, 'the record names the work tree')
    // Another work tree is not held.
    await startWork(f, server)
  })

  it('starts nothing when it cannot tell which work tree the folder is in', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    f.repo.tops.set(dir, null)
    const none = await tool(server, 'review_work', { repo_dir: dir })
    assert.equal(none.isError, true)
    assert.match(none.value, /is not inside a git work tree, or git could not say which one/)
    f.io.inspectRepo = async () => {
      throw new Error('git broke')
    }
    const broke = await tool(createMcpServer(f.io), 'review_work', { repo_dir: dir })
    assert.equal(broke.isError, true)
    assert.match(broke.value, /is not inside a git work tree, or git could not say which one/)
    assert.deepEqual(f.started, [])
    assert.ok(f.logged.some((l) => l.includes('git broke')))
  })

  it('refuses a second review of a folder while one is running, also under another name of it and from another server', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const dir = tempDir()
    const id = await startWork(f, server, {}, dir)
    const again = await tool(server, 'review_work', { repo_dir: dir })
    assert.equal(again.isError, true)
    assert.match(again.value, new RegExp(`already running \\(run_id ${id}\\)`))
    if (process.platform !== 'win32') {
      const link = path.join(tempDir(), 'link')
      fs.symlinkSync(dir, link)
      f.repo.tops.set(link, link)
      assert.equal((await tool(server, 'review_work', { repo_dir: link })).isError, true)
    }
    const other = createMcpServer({ ...f.io })
    assert.equal((await tool(other, 'review_work', { repo_dir: dir })).isError, true, 'the run folder says so, not the server\'s memory')
    assert.equal(f.started.length, 1)

    f.finish(id, clean)
    await startWork(f, server, {}, dir)
    f.alive.delete(f.started[1].pid)
    await startWork(f, server, {}, dir)
    assert.equal(f.started.length, 3, 'a finished run and a run whose process is gone do not hold the folder')
  })

  it(`starts at most ${MAX_ACTIVE_RUNS} reviews at once from one server`, async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const ids: string[] = []
    for (let i = 0; i < MAX_ACTIVE_RUNS; i++) ids.push(await startWork(f, server))
    const over = await tool(server, 'review_work', { repo_dir: tempDir() })
    assert.equal(over.isError, true)
    assert.match(over.value, /4 reviews started from this session are still running/)
    assert.equal(f.started.length, MAX_ACTIVE_RUNS)
    f.finish(ids[0], clean)
    await startWork(f, server)
    f.alive.delete(f.started[1].pid)
    await startWork(f, server)
  })

  it('says so when the review cannot be started, and leaves no run behind', async () => {
    const f = fake()
    f.io.startReview = () => {
      throw new Error('spawn ENOENT')
    }
    const server = createMcpServer(f.io)
    const r = await tool(server, 'review_work', { repo_dir: tempDir() })
    assert.equal(r.isError, true)
    assert.match(r.value, /^the review could not be started: spawn ENOENT$/)
    assert.deepEqual(fs.readdirSync(f.runs), [])
  })

  it('removes run folders older than 7 days, and nothing else', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const old = await startWork(f, server)
    f.finish(old, clean)
    fs.mkdirSync(path.join(f.runs, 'keep-me'))
    fs.writeFileSync(path.join(f.runs, 'note.txt'), 'x')
    f.clock.now += RUN_KEEP_MS - 1000
    const young = await startWork(f, server)
    assert.ok(fs.existsSync(f.runDir(old)), 'not yet 7 days')
    f.clock.now += 2000
    await startWork(f, server)
    assert.equal(fs.existsSync(f.runDir(old)), false)
    assert.ok(fs.existsSync(f.runDir(young)))
    assert.ok(fs.existsSync(path.join(f.runs, 'keep-me')) && fs.existsSync(path.join(f.runs, 'note.txt')))

    f.clock.now += RUN_KEEP_MS + 1
    createMcpServer(f.io)
    assert.deepEqual(fs.readdirSync(f.runs).sort(), ['keep-me', 'note.txt'], 'a starting server clears them too')
  })
})

describe('mentat MCP server: review_result', () => {
  it('refuses a run_id of any other shape before it builds a path from it', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const outside = path.join(f.stateDir, 'outside')
    fs.mkdirSync(outside)
    writeResultFile(path.join(outside, 'result.json'), clean)
    for (const runId of ['../../outside', '..', `${id}/../${id}`, `${id}/`, `/${id}`, `${id}\0`, `${id.slice(0, 31)}\0`, id.toUpperCase(), id.slice(1), id + 'a', '', 7, null, undefined, [id], path.join(f.runs, id)]) {
      const r = await tool(server, 'review_result', { run_id: runId })
      assert.equal(r.isError, true, JSON.stringify(runId))
      assert.match(r.value, /^run_id must be the 32 hexadecimal characters review_work returned$/)
    }
    for (const wait of [-1, 51, 1.5, '5', true, 500]) {
      const r = await tool(server, 'review_result', { run_id: id, wait_seconds: wait })
      assert.equal(r.isError, true, String(wait))
      assert.match(r.value, /wait_seconds must be a whole number from 0 to 50/)
    }
    assert.match((await tool(server, 'review_result', { run_id: id, verbose: true })).value, /has no argument "verbose"/)
    const unknown = await tool(server, 'review_result', { run_id: 'a'.repeat(32) })
    assert.equal(unknown.isError, true)
    assert.match(unknown.value, /no review with run_id a{32} is on record/)
  })

  it('says running at once without a wait, and waits no longer than asked', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' })
    assert.deepEqual(f.slept, [])
    assert.deepEqual((await tool(server, 'review_result', { run_id: id, wait_seconds: 50 })).value, { status: 'running' })
    assert.equal(f.clock.now - START, 50_000)
    assert.equal(f.slept.every((ms) => ms <= 1000), true)
  })

  it('says waiting-for-reviewer, with the reviewer and the time, while the run waits', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const note = { reviewer: 'google', expectedBack: '2027-01-02T08:43:28.000Z', since: '2027-01-02T05:30:00.000Z', reason: 'its usage limit is used up' }
    writeWaitNote(path.join(f.runDir(id), 'result.json'), note)
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'waiting-for-reviewer', reviewer: 'google', expected_back: note.expectedBack, since: note.since, reason: note.reason })
    fs.writeFileSync(path.join(f.runDir(id), 'result.json.waiting'), '{"reviewer": 3}')
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' })
  })

  it('says running with the place in line and the time waited while the run waits for a slot', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    writeQueueNote(path.join(f.runDir(id), 'result.json'), { position: 4, waitedMs: 125_900 })
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running', queue: { position: 4, waited_seconds: 125 } })
    fs.writeFileSync(path.join(f.runDir(id), 'result.json.queued'), '{"position":0}')
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' })
  })

  it('returns as soon as the result is there', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.onSleep.fn = () => {
      if (f.clock.now - START >= 3000 && !fs.existsSync(path.join(f.runDir(id), 'result.json'))) f.finish(id, clean)
    }
    const r = await tool(server, 'review_result', { run_id: id, wait_seconds: 50 })
    assert.deepEqual(r.value, { status: 'done', verdict: 'clean', round: 1, next: 'A new commit needs a new review.', head: HEAD, base: BASE, base_ref: 'origin/main', from_head: null, scope: 'whole', answers: [], detail: null })
    assert.equal(f.clock.now - START, 3000)
  })

  it('returns the verdict, the round, the next step, what was reviewed and every reviewer\'s answer', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.finish(id, found({ codex: '[High] src/a.ts: wrong.', claude: 'No findings.' }, { next: 'Fix every Critical or High finding.' }))
    f.alive.clear()
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, {
      status: 'done',
      verdict: 'findings',
      round: 2,
      next: 'Fix every Critical or High finding.',
      head: HEAD,
      base: BASE,
      base_ref: 'origin/main',
      from_head: null,
      scope: 'whole',
      answers: [
        { reviewer: 'codex', verdict: 'findings', text: '[High] src/a.ts: wrong.' },
        { reviewer: 'claude', verdict: 'clean', text: 'No findings.' }
      ],
      detail: null
    })
  })

  it('says for a delta review which earlier head the changes are counted from', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.finish(id, resultOf({ exitCode: 0, verdict: 'clean', round: 4, reviewed: { ...RANGE, baseRef: null, fromHead: 'c'.repeat(40), scope: 'delta' } }))
    const r = (await tool(server, 'review_result', { run_id: id })).value
    assert.deepEqual([r.head, r.base, r.base_ref, r.from_head, r.scope], [HEAD, BASE, null, 'c'.repeat(40), 'delta'])
  })

  it('returns the answers of the run that was asked for, whatever a later run on the same head wrote', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    // Both runs reviewed the same head, so the tool wrote both into one folder: the second run's answer replaced the first one's there.
    const shared = path.join(f.stateDir, 'pr-review', 'work', 'owner_repo--feat_x-0123456789ab-aaaaaaaaaaaa')
    fs.mkdirSync(shared, { recursive: true })
    const first = await startWork(f, server)
    fs.writeFileSync(path.join(shared, 'claude.md'), 'No findings.')
    f.finish(first, resultOf({ exitCode: 0, verdict: 'clean', outDir: shared, round: 1, reviewed: RANGE, answers: [{ reviewer: 'claude', verdict: 'clean', text: 'No findings.', withheld: null }] }))
    const before = (await tool(server, 'review_result', { run_id: first })).value
    const second = await startWork(f, server)
    fs.writeFileSync(path.join(shared, 'claude.md'), '[High] src/a.ts: wrong.')
    f.finish(second, found({ claude: '[High] src/a.ts: wrong.' }, { outDir: shared }))
    assert.deepEqual((await tool(server, 'review_result', { run_id: first })).value, before)
    assert.deepEqual(before.answers, [{ reviewer: 'claude', verdict: 'clean', text: 'No findings.' }])
    assert.deepEqual((await tool(server, 'review_result', { run_id: second })).value.answers, [{ reviewer: 'claude', verdict: 'findings', text: '[High] src/a.ts: wrong.' }])
  })

  it('withholds an answer that holds what looks like a secret, says so, and leaves the verdict as it was', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    // The review tool did not catch this one (it reads as an older result would): the server scans what it is about to return.
    f.finish(id, found({ codex: `[High] src/a.ts: the key ${key} is used.`, claude: 'No findings.' }))
    const r = (await tool(server, 'review_result', { run_id: id })).value
    assert.equal(r.verdict, 'findings')
    assert.deepEqual(r.answers, [
      { reviewer: 'codex', verdict: 'findings', text: '(withheld: see detail)' },
      { reviewer: 'claude', verdict: 'clean', text: 'No findings.' }
    ])
    assert.match(r.detail, /^The answer of codex is withheld: it contains a .*-shaped string\. Its verdict \(findings\) stands as it was classified/)
    assert.equal(JSON.stringify(r).includes(key), false)

    // What the tool withheld itself (it knows the forge token) stays withheld, and a clean answer that is withheld makes nothing cleaner or worse.
    const other = await startWork(f, server)
    f.finish(other, resultOf({ exitCode: 0, verdict: 'clean', round: 1, reviewed: RANGE, answers: [{ reviewer: 'claude', verdict: 'clean', text: '', withheld: 'it contains the forge token' }] }))
    const o = (await tool(server, 'review_result', { run_id: other })).value
    assert.equal(o.verdict, 'clean')
    assert.deepEqual(o.answers, [{ reviewer: 'claude', verdict: 'clean', text: '(withheld: see detail)' }])
    assert.match(o.detail, /The answer of claude is withheld: it contains the forge token\. Its verdict \(clean\)/)
  })

  it('works from the run folder alone, for a server that did not start the run', async () => {
    const f = fake()
    const id = await startWork(f, createMcpServer(f.io))
    const later = fake(f.stateDir)
    later.alive.add(4000)
    const server = createMcpServer(later.io)
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' })
    f.finish(id, clean)
    later.alive.clear()
    assert.equal((await tool(server, 'review_result', { run_id: id })).value.verdict, 'clean')
  })

  it('cuts a long answer and says that it did, and where the rest is', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.finish(id, found({ claude: 'F'.repeat(MAX_ANSWER_CHARS + 123) }))
    const [answer] = (await tool(server, 'review_result', { run_id: id })).value.answers
    assert.ok(answer.text.startsWith('F'.repeat(MAX_ANSWER_CHARS) + '\n[cut here by review_result: 123 more characters are not shown. The whole answer is in '))
    assert.ok(answer.text.endsWith(`${path.join(f.runDir(id), 'result.json')}]`))
  })

  it('reads no file that the result names', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const elsewhere = tempDir()
    fs.writeFileSync(path.join(elsewhere, 'claude.md'), 'secret notes')
    fs.writeFileSync(path.join(elsewhere, 'verdict.json'), '{}')
    f.finish(id, found({ claude: 'own answer' }, { outDir: elsewhere }))
    const r = (await tool(server, 'review_result', { run_id: id })).value
    assert.deepEqual(r.answers, [{ reviewer: 'claude', verdict: 'findings', text: 'own answer' }])
    assert.equal(JSON.stringify(r).includes('secret notes'), false)
  })

  it('passes on the reason of a run that gave no review', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.finish(id, cannotRunResult('HEAD has no commit that origin/main lacks'))
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'done', verdict: 'cannot-run', round: null, next: null, ...NO_RANGE, answers: [], detail: 'HEAD has no commit that origin/main lacks' })
    f.finish(id, resultOf({ exitCode: 2, verdict: 'ci-failed', detail: 'CI failed: ci/test' }))
    assert.equal((await tool(server, 'review_result', { run_id: id })).value.verdict, 'ci-failed')
  })

  it('reports a run whose process is gone without a result as cannot-run, with the end of its output', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    fs.writeFileSync(f.started[0].logFile, 'starting\nfatal: out of memory\n')
    f.alive.clear()
    const r = await tool(server, 'review_result', { run_id: id, wait_seconds: 50 })
    assert.equal(r.isError, false)
    assert.deepEqual({ ...r.value, detail: '' }, { status: 'done', verdict: 'cannot-run', round: null, next: null, ...NO_RANGE, answers: [], detail: '' })
    assert.match(r.value.detail, /^the review process ended without a result \(it was stopped or it broke\), so nothing was reviewed\. Start the review again\. The end of its output: starting\nfatal: out of memory$/)
    assert.deepEqual(f.slept, [], 'it does not wait for a process that is gone')

    // The output of a run that broke holds what its reviewers printed: none of it is passed on when it holds what looks like a secret.
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    fs.writeFileSync(f.started[0].logFile, `===== claude: FINDINGS\nthe key ${key} is used\n${'later output\n'.repeat(400)}`)
    const kept = (await tool(server, 'review_result', { run_id: id })).value
    assert.match(kept.detail, /The end of its output is withheld: it contains a .*-shaped string\.$/)
    assert.equal(JSON.stringify(kept).includes('later output'), false)
  })

  it('takes the result of a process that ended just as it was looked at', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    let looks = 0
    f.io.isProcessAlive = () => {
      if (++looks === 1) f.finish(id, clean) // it wrote its result and ended between the two looks
      return false
    }
    assert.equal((await tool(server, 'review_result', { run_id: id })).value.verdict, 'clean')
  })

  it('does not take another program with the same process id for the review', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const alive = path.join(f.runDir(id), 'result.json' + HEARTBEAT_SUFFIX)
    const beat = () => fs.writeFileSync(alive, `4000 ${f.clock.now}\n`)
    beat()
    f.clock.now += STALE_MS
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' }, 'silent for no longer than the limit')

    // Silent for longer, the process id still in use: it is given one more moment, then it is gone.
    f.clock.now += 1000
    const gone = await tool(server, 'review_result', { run_id: id })
    assert.equal(gone.value.verdict, 'cannot-run')
    assert.match(gone.value.detail, /ended without a result/)
    assert.deepEqual(f.slept, [10_000])
    assert.equal((await tool(server, 'review_work', { repo_dir: JSON.parse(fs.readFileSync(path.join(f.runDir(id), 'run.json'), 'utf8')).repoDir })).isError, false, 'and it no longer holds its folder')
  })

  it('goes on waiting for a review that says it is alive again, as after the machine slept', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    const alive = path.join(f.runDir(id), 'result.json' + HEARTBEAT_SUFFIX)
    fs.writeFileSync(alive, `4000 ${f.clock.now}\n`)
    f.clock.now += STALE_MS + 60_000
    f.onSleep.fn = () => fs.writeFileSync(alive, `4000 ${f.clock.now}\n`)
    assert.deepEqual((await tool(server, 'review_result', { run_id: id })).value, { status: 'running' })
  })

  it('reports a result it cannot use as cannot-run, never as a review', async () => {
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    fs.writeFileSync(path.join(f.runDir(id), 'result.json'), JSON.stringify({ ...clean, exitCode: 4 }))
    const r = await tool(server, 'review_result', { run_id: id })
    assert.equal(r.value.verdict, 'cannot-run')
    assert.match(r.value.detail, /its result cannot be used: the result file is invalid: verdict clean does not go with exit code 4/)
    fs.rmSync(path.join(f.runDir(id), 'run.json'))
    fs.rmSync(path.join(f.runDir(id), 'result.json'))
    assert.match((await tool(server, 'review_result', { run_id: id })).value.detail, /ended without a result: its run folder holds no record/)
  })
})

describe('mentat MCP server: the skill that tells agents how to use it', () => {
  const skill = fs.readFileSync(path.join(import.meta.dirname, '..', 'agent-plugin', 'mentat', 'skills', 'review-work', 'SKILL.md'), 'utf8')
  const byName = new Map(TOOLS.map((t) => [t.name, Object.keys(t.inputSchema.properties as Record<string, unknown>)]))

  it('names tools the server has, on a server of the name it gives', () => {
    const named = [...new Set([...skill.matchAll(/`(review_[a-z_]+)`/g)].map((m) => m[1]))]
    assert.deepEqual(named.sort(), ['review_result', 'review_work'])
    for (const name of named) assert.ok(byName.has(name), name)
    assert.ok(skill.includes('`mentat` MCP server'))
  })

  it('names only arguments the tools take', () => {
    const start = skill.slice(skill.indexOf('## 2. Start the review'), skill.indexOf('## 3. Wait for the result'))
    const listed = [...start.matchAll(/^- `([a-z_]+)` \(/gm)].map((m) => m[1])
    assert.deepEqual(listed, ['repo_dir', 'base', 'pr', 'context', 'delta_after_cap'], 'the argument list of review_work in the skill')
    assert.deepEqual(byName.get('review_work'), listed)
    assert.ok(start.includes('`repo_dir` (required)'))
    assert.deepEqual((TOOLS[0].inputSchema as { required: string[] }).required, ['repo_dir'])
    assert.ok(start.includes('up to 4000 characters') && start.includes('{ "repo": "OWNER/REPO", "number": N }'))

    const wait = skill.slice(skill.indexOf('## 3. Wait for the result'), skill.indexOf('## 4. Follow'))
    const snake = [...new Set([...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]))].filter((n) => !byName.has(n))
    // Every such name in the skill is an argument of a tool or a field of the result it shows.
    assert.deepEqual(snake.sort(), ['base_ref', 'delta_after_cap', 'from_head', 'repo_dir', 'run_id', 'wait_seconds'])
    const example = JSON.parse(/```json\n([^]*?)\n```/.exec(skill)![1])
    const all = new Set([...[...byName.values()].flat(), ...Object.keys(example)])
    for (const name of snake) assert.ok(all.has(name), name)
    assert.ok(wait.includes('`run_id`') && wait.includes('`wait_seconds` (0 to 50)'))
    assert.deepEqual(byName.get('review_result'), ['run_id', 'wait_seconds'])
  })

  it('shows the answers the tools give', async () => {
    assert.ok(skill.includes('{ "run_id": "...", "status": "started" }'))
    assert.ok(skill.includes('{ "status": "running" }'))
    const example = JSON.parse(/```json\n([^]*?)\n```/.exec(skill)![1])
    const f = fake()
    const server = createMcpServer(f.io)
    const id = await startWork(f, server)
    f.finish(id, clean)
    const done = (await tool(server, 'review_result', { run_id: id })).value
    assert.deepEqual(Object.keys(done), Object.keys(example))
    assert.deepEqual(Object.keys(example.answers[0]), ['reviewer', 'verdict', 'text'])
    assert.match(skill, /compare `head` with `git rev-parse HEAD`/)
    assert.match(skill, /For a `pr` run,? `head` is the head the forge had/)
    assert.deepEqual(example.verdict.split(' | '), ['clean', 'findings', 'error', 'ci-failed', 'cannot-run'])
  })
})

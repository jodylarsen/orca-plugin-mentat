/**
 * The ticket and pull request tools with real processes: Node runs the entry of the `mentat` server without
 * Orca's loader, git is real and `gh` is a stub that writes down how it was called. No network.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tools-e2e-')))
after(() => fs.rmSync(root, { recursive: true, force: true }))

const STUB = `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const log = ${JSON.stringify(path.join(root, 'gh.log'))}
const body = args.find((a) => a.startsWith('--body-file='))
fs.appendFileSync(log, JSON.stringify({ args, body: body && fs.readFileSync(body.slice(12), 'utf8') }) + '\\n')
if (args[1] === 'create') console.log('https://github.com/Acme/app/issues/1')
else console.log(JSON.stringify({ full_name: 'Acme/app', has_issues: true, archived: false }))
`

describe('ticket and pull request tools: end to end', { skip: process.platform === 'win32' ? 'the gh stub needs a #! line' : false }, () => {
  const repo = path.join(root, 'repo')
  const bin = path.join(root, 'bin')

  /** Sends the calls to a new server and returns the answers by their order. */
  function serve(requests: { method: string; params?: unknown }[], inOrca = true): any[] {
    const env = { ...process.env, PATH: [bin, process.env.PATH].join(path.delimiter), ...(inOrca ? { ORCA_CLI_COMMAND: 'orca', ORCA_USER_DATA_PATH: root } : { ORCA_CLI_COMMAND: '', ORCA_USER_DATA_PATH: '' }), ORCA_WORKTREE_ID: '' }
    return requests.map((request) => {
      // The server ends with its input, so its input stays open until the answer is there.
      const driver = `
        const { spawn } = require('node:child_process')
        const child = spawn(process.execPath, ${JSON.stringify(['--use-system-ca', path.join(import.meta.dirname, 'pr-review-mcp-cli.ts'), '--config', path.join(root, 'state', 'pr-review.json')])}, { stdio: ['pipe', 'pipe', 'inherit'] })
        let text = ''
        child.stdout.on('data', (c) => { text += c; if (text.includes('\\n')) { process.stdout.write(text); child.stdin.end() } })
        child.stdin.write(${JSON.stringify(`${JSON.stringify({ jsonrpc: '2.0', id: 1, ...request })}\n`)})`
      const run = spawnSync(process.execPath, ['-e', driver], { cwd: repo, env, encoding: 'utf8', timeout: 60_000 })
      assert.equal(run.status, 0, run.stderr)
      return JSON.parse(run.stdout).result
    })
  }
  const call = (name: string, args: unknown): any => {
    const [result] = serve([{ method: 'tools/call', params: { name, arguments: args } }])
    return { isError: result.isError === true, text: result.content[0].text }
  }

  it('lists the tools inside Orca only, publishes a ticket and builds a body', () => {
    fs.mkdirSync(repo)
    fs.mkdirSync(bin)
    fs.mkdirSync(path.join(root, 'state'))
    fs.writeFileSync(path.join(bin, 'gh'), STUB, { mode: 0o755 })
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'https://github.com/Acme/app.git')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    git('update-ref', 'refs/remotes/origin/main', 'HEAD')
    git('checkout', '-q', '-b', 'feat/x')
    fs.writeFileSync(path.join(repo, 'a.ts'), '1\n')
    git('add', 'a.ts')
    git('commit', '-q', '-m', 'a')

    const names = (result: any): string[] => result.tools.map((t: { name: string }) => t.name).filter((n: string) => /^(tickets|pr)_/.test(n))
    assert.deepEqual(names(serve([{ method: 'tools/list' }])[0]), ['tickets_check', 'tickets_publish', 'pr_body', 'pr_open'])
    assert.deepEqual(names(serve([{ method: 'tools/list' }], false)[0]), [])

    const published = call('tickets_publish', { target: 'github', slug: 'export', tickets: [{ key: 'a', title: 'First', whatToBuild: 'It works', acceptance: ['npm test'], blockedBy: [] }] })
    assert.equal(published.isError, false, published.text)
    assert.deepEqual(JSON.parse(published.text).issues, [{ key: 'a', number: 1, url: 'https://github.com/Acme/app/issues/1', blocked_by: [], native_edges: false }])
    const log = fs.readFileSync(path.join(root, 'gh.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.match(log.at(-1).body, /## What to build\n\nIt works/)

    const sections = { summary: '```text\na\n```', criteria: [{ criterion: 'x', output: 'ok' }], decisions: [], mergeDanger: { door: 'two-way', blastRadius: 'none' } }
    const built = call('pr_body', sections)
    assert.equal(built.isError, false, built.text)
    assert.match(JSON.parse(built.text).body, /A a\.ts[^]*review owed/)
    const refused = call('pr_open', { title: 'x' })
    assert.equal(refused.isError, true)
    assert.match(refused.text, /is owed/)
  })
})

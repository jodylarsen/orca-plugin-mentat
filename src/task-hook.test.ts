import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HOOK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-plugin', 'mentat', 'hooks')
const SCRIPT = path.join(HOOK_DIR, 'block-builtin-tasks.mjs')
const ORCA = { ORCA_CLI_COMMAND: '/x/orca', ORCA_USER_DATA_PATH: '/x' }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pr-review-mcp-cli.ts')

/** A copy of the plugin root whose MCP entry starts the real server of this repository, unless told otherwise. */
function pluginWith(entry: { command?: string; server?: string } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hook-'))
  dirs.push(root)
  fs.mkdirSync(path.join(root, 'hooks'))
  fs.copyFileSync(SCRIPT, path.join(root, 'hooks', 'block-builtin-tasks.mjs'))
  const args = ['--use-system-ca', entry.server ?? SERVER, '--config', path.join(root, 'state', 'pr-review.json')]
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { mentat: { command: entry.command ?? process.execPath, args } } }))
  return root
}

const run = (root: string, tool: string, env: Record<string, string>, more: Record<string, unknown> = {}) =>
  spawnSync(process.execPath, [path.join(root, 'hooks', 'block-builtin-tasks.mjs')], {
    input: JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {}, ...more }),
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8'
  })

describe('the hook that switches off the built-in task tools', () => {
  it('refuses each built-in task tool inside Orca and names the Mentat tool, as the hook protocol asks', () => {
    const root = pluginWith()
    const expected: Record<string, string> = { TaskCreate: 'task_create', TaskGet: 'task_get', TaskList: 'task_list', TaskUpdate: 'task_update', TodoWrite: 'task_plan' }
    for (const [tool, replacement] of Object.entries(expected)) {
      const result = run(root, tool, ORCA)
      assert.equal(result.status, 0)
      const answer = JSON.parse(result.stdout)
      assert.equal(answer.hookSpecificOutput.hookEventName, 'PreToolUse')
      assert.equal(answer.hookSpecificOutput.permissionDecision, 'deny')
      assert.match(answer.hookSpecificOutput.permissionDecisionReason, new RegExp(`Mentat tool ${replacement}`))
    }
  })

  it('is tested with an MCP entry whose server does list the task tools', () => {
    const root = pluginWith()
    const { command, args } = JSON.parse(fs.readFileSync(path.join(root, '.mcp.json'), 'utf8')).mcpServers.mentat
    // The server ends with its input, so its input stays open until the answer is there.
    const driver = `
      const child = require('node:child_process').spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, { stdio: ['pipe', 'pipe', 'inherit'] })
      let text = ''
      child.stdout.on('data', (c) => { text += c; if (text.includes('\\n')) { process.stdout.write(text); child.stdin.end() } })
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\\n')`
    const result = spawnSync(process.execPath, ['-e', driver], { env: { PATH: process.env.PATH ?? '', ...ORCA }, encoding: 'utf8', timeout: 60_000 })
    const names = JSON.parse(result.stdout).result.tools.map((t: { name: string }) => t.name)
    for (const name of ['task_create', 'task_get', 'task_list', 'task_update', 'task_plan']) assert.ok(names.includes(name), name)
  })

  it('works when the plugin is reached through a link', { skip: process.platform === 'win32' }, () => {
    const root = pluginWith()
    const link = `${root}-link`
    fs.symlinkSync(root, link)
    dirs.push(link)
    assert.match(run(link, 'TaskCreate', ORCA).stdout, /"deny"/)
  })

  it('says what to do when the Mentat tools are missing, and lets exactly that repeated call through, once', () => {
    const root = pluginWith()
    const call = { tool_input: { subject: 'a' } }
    const first = run(root, 'TaskCreate', ORCA, call)
    assert.match(JSON.parse(first.stdout).hookSpecificOutput.permissionDecisionReason, /not listed.*say in your answer.*same TaskCreate call again with the same arguments/)
    for (const other of [{ tool_input: { subject: 'b' } }, { ...call, session_id: 's2' }, { ...call, agent_id: 'sub' }]) assert.match(run(root, 'TaskCreate', ORCA, other).stdout, /"deny"/, JSON.stringify(other))
    assert.equal(run(root, 'TaskCreate', ORCA, call).stdout, '', 'the repeat')
    assert.match(run(root, 'TaskCreate', ORCA, call).stdout, /"deny"/, 'and refused again after it')
  })

  it('takes a call made again much later for a new one, and clears old notes', () => {
    const root = pluginWith()
    run(root, 'TaskList', ORCA)
    const dir = path.join(root, 'state', 'builtin-task-refusals')
    const [note] = fs.readdirSync(dir)
    const then = new Date(Date.now() - 11 * 60_000)
    fs.utimesSync(path.join(dir, note), then, then)
    assert.match(run(root, 'TaskCreate', ORCA).stdout, /"deny"/)
    assert.equal(fs.existsSync(path.join(dir, note)), false)
    assert.match(run(root, 'TaskList', ORCA).stdout, /"deny"/)
  })

  it('refuses nothing outside Orca, so a session started by hand keeps its own task tools', () => {
    const root = pluginWith()
    assert.equal(run(root, 'TaskCreate', {}).stdout, '')
    assert.equal(run(root, 'TaskCreate', { ORCA_CLI_COMMAND: '/x/orca' }).stdout, '')
  })

  it('refuses nothing when the Mentat task tools are not there to be used', () => {
    const missing = path.join(os.tmpdir(), 'no-such-folder')
    for (const entry of [{ command: path.join(missing, 'node') }, { command: 'no-such-program' }, { command: '' }, { server: path.join(missing, 'pr-review-mcp-cli.ts') }]) {
      assert.equal(run(pluginWith(entry), 'TaskCreate', ORCA).stdout, '', JSON.stringify(entry))
    }
    assert.match(run(pluginWith({ command: path.basename(process.execPath) }), 'TaskCreate', { ...ORCA, PATH: path.dirname(process.execPath) }).stdout, /"deny"/, 'a name on the PATH')
    const older = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hook-'))
    dirs.push(older)
    fs.copyFileSync(SERVER, path.join(older, 'pr-review-mcp-cli.ts'))
    assert.equal(run(pluginWith({ server: path.join(older, 'pr-review-mcp-cli.ts') }), 'TaskCreate', ORCA).stdout, '', 'a server without the task module')
    const readOnly = pluginWith()
    fs.writeFileSync(path.join(readOnly, 'state'), 'not a folder')
    assert.equal(run(readOnly, 'TaskCreate', ORCA).stdout, '', 'a state folder that cannot be written: no way out could be kept open')
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hook-'))
    dirs.push(bare)
    fs.mkdirSync(path.join(bare, 'hooks'))
    fs.copyFileSync(SCRIPT, path.join(bare, 'hooks', 'block-builtin-tasks.mjs'))
    assert.equal(run(bare, 'TaskCreate', ORCA).stdout, '', 'no MCP entry at all')
  })

  it('leaves every other tool alone, TaskStop included', () => {
    const root = pluginWith()
    for (const tool of ['TaskStop', 'Bash', 'Read', 'mcp__plugin_mentat_mentat__task_create']) assert.equal(run(root, tool, ORCA).stdout, '', tool)
  })

  it('never stops the agent on input it cannot read', () => {
    const root = pluginWith()
    const result = spawnSync(process.execPath, [path.join(root, 'hooks', 'block-builtin-tasks.mjs')], { input: 'not json', env: { PATH: process.env.PATH ?? '', ...ORCA }, encoding: 'utf8' })
    assert.equal(result.status, 0)
    assert.equal(result.stdout, '')
  })

  it('is registered for exactly the tools it refuses', () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, 'hooks.json'), 'utf8'))
    const entry = hooks.hooks.PreToolUse[0]
    assert.equal(entry.matcher, 'TaskCreate|TaskGet|TaskList|TaskUpdate|TodoWrite')
    assert.match(entry.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/block-builtin-tasks\.mjs/)
  })
})

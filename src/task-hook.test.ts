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

/** A copy of the plugin root with an MCP entry that points at a server folder with or without the task module. */
function pluginWith(options: { cli: boolean; tasks: boolean }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hook-'))
  dirs.push(root)
  const src = path.join(root, 'worker-src')
  fs.mkdirSync(src)
  if (options.cli) fs.writeFileSync(path.join(src, 'pr-review-mcp-cli.ts'), '')
  if (options.tasks) fs.writeFileSync(path.join(src, 'task-mcp.ts'), '')
  fs.mkdirSync(path.join(root, 'hooks'))
  fs.copyFileSync(SCRIPT, path.join(root, 'hooks', 'block-builtin-tasks.mjs'))
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { mentat: { command: 'node', args: ['--use-system-ca', path.join(src, 'pr-review-mcp-cli.ts'), '--config', '/x/pr-review.json'] } } }))
  return root
}

const run = (root: string, tool: string, env: Record<string, string>) =>
  spawnSync(process.execPath, [path.join(root, 'hooks', 'block-builtin-tasks.mjs')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {} }),
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8'
  })

describe('the hook that switches off the built-in task tools', () => {
  it('refuses each built-in task tool inside Orca and names the Mentat tool, as the hook protocol asks', () => {
    const root = pluginWith({ cli: true, tasks: true })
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

  it('refuses nothing outside Orca, so a session started by hand keeps its own task tools', () => {
    const root = pluginWith({ cli: true, tasks: true })
    assert.equal(run(root, 'TaskCreate', {}).stdout, '')
    assert.equal(run(root, 'TaskCreate', { ORCA_CLI_COMMAND: '/x/orca' }).stdout, '')
  })

  it('refuses nothing when the Mentat task tools are not there to be used', () => {
    for (const options of [{ cli: false, tasks: false }, { cli: true, tasks: false }]) {
      assert.equal(run(pluginWith(options), 'TaskCreate', ORCA).stdout, '', JSON.stringify(options))
    }
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hook-'))
    dirs.push(bare)
    fs.mkdirSync(path.join(bare, 'hooks'))
    fs.copyFileSync(SCRIPT, path.join(bare, 'hooks', 'block-builtin-tasks.mjs'))
    assert.equal(run(bare, 'TaskCreate', ORCA).stdout, '', 'no MCP entry at all')
  })

  it('leaves every other tool alone, TaskStop included', () => {
    const root = pluginWith({ cli: true, tasks: true })
    for (const tool of ['TaskStop', 'Bash', 'Read', 'mcp__plugin_mentat_mentat__task_create']) assert.equal(run(root, tool, ORCA).stdout, '', tool)
  })

  it('never stops the agent on input it cannot read', () => {
    const root = pluginWith({ cli: true, tasks: true })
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

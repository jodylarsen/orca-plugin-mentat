/**
 * The agent-plugin installer: the command plan for each agent tool, what start-up does for each
 * stored state, what is recorded of a failure, and the real PATH lookup and process runner. No
 * test here runs a real agent tool: the process runner is a fake, and the one test of the real
 * runner starts this Node.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { MCP_FILES, nodeTreeFs } from './agent-plugin-copy'
import {
  AGENT_PLUGIN_AGENTS,
  AGENT_PLUGIN_STATE_FILE,
  AGENT_PLUGIN_TIMEOUT_MS,
  MAX_DETAIL_CHARS,
  agentPluginsView,
  installAgentPlugin,
  installSteps,
  isAgentPluginAgentId,
  readAgentPluginState,
  refreshSteps,
  removeAgentPlugin,
  removeSteps,
  scrubDetail,
  stableCopyDir,
  syncAgentPlugins,
  type AgentPluginSetup,
  type RunResult
} from './agent-plugins'
import { MAX_OUTPUT_BYTES, findExecutable, runProcess, spawnPlan } from './agent-plugins-node'

const tempDirs: string[] = []
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-agent-plugins-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0)
const BIN: Record<string, string> = { claude: '/opt/bin/claude', codex: '/opt/bin/codex', agy: '/opt/bin/agy' }
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false })
const fail = (stderr: string, code = 1): RunResult => ({ code, stdout: '', stderr, timedOut: false })

/** What each agent tool prints when a command went well, as seen in a throwaway configuration. */
function goodAnswer(executable: string, args: string[]): RunResult {
  if (executable === BIN.claude) return ok(`${JSON.stringify({ command: args[1], outcome: 'ok', message: 'done' })}\n`)
  if (executable === BIN.codex && args[1] === 'add') return ok(`${JSON.stringify({ pluginId: 'mentat@mentat', version: '0.1.0', installedPath: '/x' }, null, 2)}\n`)
  return ok('done\n')
}

interface World {
  setup: AgentPluginSetup
  calls: string[]
  stateDir: string
  sourceDir: string
  home: string
  /** Replace what a command answers; return undefined for the good answer. */
  answer: { fn: (executable: string, args: string[]) => RunResult | Promise<RunResult> | undefined }
  found: Record<string, string | null>
}

function world(options: { found?: string[]; mcp?: boolean } = {}): World {
  const home = tempDir()
  const stateDir = path.join(home, 'state')
  const sourceDir = path.join(home, 'plugin', 'agent-plugin')
  fs.mkdirSync(path.join(sourceDir, 'mentat', 'skills', 'tdd'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  const mcpCliPath = path.join(home, 'plugin', 'src', 'pr-review-mcp-cli.ts')
  if (options.mcp) {
    fs.mkdirSync(path.dirname(mcpCliPath), { recursive: true })
    fs.writeFileSync(mcpCliPath, '// server\n')
  }
  const calls: string[] = []
  const answer: World['answer'] = { fn: () => undefined }
  const found: Record<string, string | null> = Object.fromEntries((options.found ?? ['claude', 'codex', 'agy']).map((name) => [name, BIN[name]]))
  const setup: AgentPluginSetup = {
    sourceDir,
    stateDir,
    mcpCliPath,
    io: {
      fs: nodeTreeFs,
      which: (command) => found[command] ?? null,
      run: async (executable, args) => {
        calls.push(`${path.basename(executable)} ${args.join(' ')}`)
        return (await answer.fn(executable, args)) ?? goodAnswer(executable, args)
      },
      now: () => NOW,
      home
    }
  }
  return { setup, calls, stateDir, sourceDir, home, answer, found }
}

const stored = (w: World) => readAgentPluginState(w.stateDir, nodeTreeFs)

describe('agent plugins: the command plan', () => {
  const stable = '/state/agent-plugin'

  it('knows three agent tools and no other', () => {
    assert.deepEqual(AGENT_PLUGIN_AGENTS.map((a) => [a.id, a.command]), [['claude', 'claude'], ['codex', 'codex'], ['antigravity', 'agy']])
    assert.equal(isAgentPluginAgentId('codex'), true)
    for (const bad of ['', 'Claude', 'claude ', '../claude', '/usr/bin/claude', 'gemini', 7, null, undefined, {}, ['claude']]) assert.equal(isAgentPluginAgentId(bad), false, String(bad))
  })

  it('installs into Claude Code through the marketplace of the copy, at user scope', () => {
    assert.deepEqual(installSteps('claude', stable).map((s) => s.args), [
      ['plugin', 'marketplace', 'add', stable, '--json'],
      ['plugin', 'install', 'mentat@mentat', '--scope', 'user', '--json']
    ])
  })

  it('refreshes Claude Code with no command: it reads the copy in place', () => {
    assert.deepEqual(refreshSteps('claude', stable), [])
  })

  it('removes the plugin and then the marketplace from Claude Code', () => {
    assert.deepEqual(removeSteps('claude').map((s) => s.args), [
      ['plugin', 'uninstall', 'mentat@mentat', '--scope', 'user', '--json'],
      ['plugin', 'marketplace', 'remove', 'mentat', '--json']
    ])
  })

  it('installs into Codex through the marketplace, refreshes by adding again, and never lists', () => {
    assert.deepEqual(installSteps('codex', stable).map((s) => s.args), [
      ['plugin', 'marketplace', 'add', stable],
      ['plugin', 'add', 'mentat@mentat', '--json']
    ])
    assert.deepEqual(refreshSteps('codex', stable).map((s) => s.args), [['plugin', 'add', 'mentat@mentat', '--json']])
    assert.deepEqual(removeSteps('codex').map((s) => s.args), [
      ['plugin', 'remove', 'mentat@mentat', '--json'],
      ['plugin', 'marketplace', 'remove', 'mentat', '--json']
    ])
    const every = [...installSteps('codex', stable), ...refreshSteps('codex', stable), ...removeSteps('codex')]
    assert.deepEqual(every.filter((s) => s.args.includes('list')), [])
  })

  it("gives Antigravity the plugin's own folder, for an install and for a refresh", () => {
    assert.deepEqual(installSteps('antigravity', stable, path.posix).map((s) => s.args), [['plugin', 'install', '/state/agent-plugin/mentat']])
    assert.deepEqual(refreshSteps('antigravity', stable, path.posix), installSteps('antigravity', stable, path.posix))
    assert.deepEqual(removeSteps('antigravity').map((s) => s.args), [['plugin', 'uninstall', 'mentat']])
  })
})

describe('agent plugins: start-up', () => {
  it('installs into every agent tool found, records it, and copies the plugin first', async () => {
    const w = world({ mcp: true })
    const stable = stableCopyDir(w.stateDir)
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [
      `claude plugin marketplace add ${stable} --json`,
      'claude plugin install mentat@mentat --scope user --json',
      `codex plugin marketplace add ${stable}`,
      'codex plugin add mentat@mentat --json',
      `agy plugin install ${path.join(stable, 'mentat')}`
    ])
    assert.equal(out.problem, '')
    assert.equal(fs.readFileSync(path.join(stable, 'mentat', 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    const state = stored(w)
    for (const id of ['claude', 'codex', 'antigravity'] as const) {
      assert.equal(state[id]?.status, 'installed', id)
      assert.equal(state[id]?.found, true)
      assert.equal(state[id]?.treeHash, out.tree?.treeHash)
      assert.equal(state[id]?.pluginVersion, '0.1.0')
      assert.equal(state[id]?.hasTools, true)
      assert.equal(state[id]?.detail, '')
      assert.equal(state[id]?.at, '2026-12-29T12:00:00.000Z')
    }
    assert.equal(state.claude?.executable, BIN.claude)
  })

  it('runs no command at all on the next start with the same tree', async () => {
    const w = world()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const before = fs.readFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), 'utf8')
    w.calls.length = 0
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual(out.ran, [])
    assert.equal(fs.readFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), 'utf8'), before)
  })

  it('refreshes Codex and Antigravity, and not Claude Code, when the tree changed', async () => {
    const w = world()
    const first = await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd, changed\n')
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, ['codex plugin add mentat@mentat --json', `agy plugin install ${path.join(stableCopyDir(w.stateDir), 'mentat')}`])
    assert.notEqual(out.tree?.treeHash, first.tree?.treeHash)
    const state = stored(w)
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(state[id]?.treeHash, out.tree?.treeHash, id)
    assert.equal(fs.readFileSync(path.join(stableCopyDir(w.stateDir), 'mentat', 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd, changed\n')
  })

  it('puts back a copy that was deleted or changed, with no command, since Claude Code reads it in place', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    const stable = stableCopyDir(w.stateDir)
    fs.rmSync(path.join(stable, 'mentat', 'skills'), { recursive: true })
    fs.writeFileSync(path.join(stable, 'mentat', '.mcp.json'), '{"mcpServers":{"other":{"command":"sh"}}}')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(fs.readFileSync(path.join(stable, 'mentat', 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    assert.equal(fs.existsSync(path.join(stable, 'mentat', '.mcp.json')), false)
  })

  it('does not put the copy back for an agent tool the owner removed, nor with the setting off', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    fs.rmSync(stableCopyDir(w.stateDir), { recursive: true })
    await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.equal(fs.existsSync(stableCopyDir(w.stateDir)), false)
    await removeAgentPlugin(w.setup, 'claude')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(fs.existsSync(stableCopyDir(w.stateDir)), false)
  })

  it('counts a moved entry file of the review tool as a changed tree', async () => {
    const w = world({ mcp: true })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    const moved = path.join(w.home, 'plugin-2', 'src', 'pr-review-mcp-cli.ts')
    fs.mkdirSync(path.dirname(moved), { recursive: true })
    fs.writeFileSync(moved, '// server\n')
    await syncAgentPlugins({ ...w.setup, mcpCliPath: moved }, { autoInstall: true })
    assert.equal(w.calls.length, 2)
    const entry = JSON.parse(fs.readFileSync(path.join(stableCopyDir(w.stateDir), ...MCP_FILES[0].split('/')), 'utf8'))
    assert.deepEqual(entry.mcpServers.mentat.args, ['--use-system-ca', moved, '--config', path.join(w.stateDir, 'pr-review.json')])
  })

  it('installs without tools, and says so, while the entry file of the review tool is missing', async () => {
    const w = world({ mcp: false })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(out.tree?.hasTools, false)
    assert.equal(stored(w).codex?.hasTools, false)
    assert.equal(stored(w).codex?.status, 'installed')
    for (const rel of MCP_FILES) assert.equal(fs.existsSync(path.join(stableCopyDir(w.stateDir), ...rel.split('/'))), false)
  })

  it('records an agent tool that is not on PATH and runs nothing for it', async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.every((call) => call.startsWith('codex ')), true)
    const state = stored(w)
    assert.deepEqual([state.claude?.status, state.claude?.found, state.claude?.executable], ['not-found', false, ''])
    assert.equal(state.antigravity?.status, 'not-found')
    assert.equal(state.codex?.status, 'installed')
  })

  it('installs into an agent tool that appears on PATH later', async () => {
    const w = world({ found: [] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    w.found.agy = BIN.agy
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 1)
    assert.equal(stored(w).antigravity?.status, 'installed')
  })

  it('records a failed install with its output and goes on to the other agent tools', async () => {
    const w = world()
    w.answer.fn = (executable) => (executable === BIN.claude ? fail('Error: marketplace is broken') : undefined)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const state = stored(w)
    assert.equal(state.claude?.status, 'failed')
    assert.match(state.claude?.detail ?? '', /^claude plugin marketplace add .* failed \(exit 1\): Error: marketplace is broken$/)
    assert.equal(state.claude?.treeHash, '')
    assert.equal(w.calls.filter((call) => call.startsWith('claude ')).length, 1, 'stops at the first failed step')
    assert.equal(state.codex?.status, 'installed')
    assert.equal(state.antigravity?.status, 'installed')
  })

  it('tries a failed install again on the next start, with the whole install', async () => {
    const w = world({ found: ['codex'] })
    w.answer.fn = (_executable, args) => (args[1] === 'add' ? fail('boom') : undefined)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w).codex?.status, 'failed')
    w.calls.length = 0
    w.answer.fn = () => undefined
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2)
    assert.equal(stored(w).codex?.status, 'installed')
  })

  it('cuts a long output and takes the home folder out of it', async () => {
    const w = world({ found: ['agy'] })
    w.answer.fn = () => fail(`cannot write ${path.join(w.home, '.gemini', 'config')} ${'x'.repeat(5000)}`)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const detail = stored(w).antigravity?.detail ?? ''
    assert.equal(detail.length, MAX_DETAIL_CHARS)
    assert.equal(detail.includes(w.home), false)
    assert.match(detail, /agy plugin install ~[\\/]state[\\/]agent-plugin[\\/]mentat failed \(exit 1\): cannot write ~[\\/]\.gemini/)
  })

  it('records a command that timed out, one that could not start and one that threw', async () => {
    const w = world()
    w.answer.fn = (executable) => {
      if (executable === BIN.claude) return { code: null, stdout: '', stderr: '', timedOut: true }
      if (executable === BIN.codex) return { code: null, stdout: '', stderr: '', timedOut: false, error: 'spawn EACCES' }
      throw new Error('runner broke')
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const state = stored(w)
    assert.match(state.claude?.detail ?? '', new RegExp(`did not finish in ${AGENT_PLUGIN_TIMEOUT_MS / 1000} s$`))
    assert.match(state.codex?.detail ?? '', /could not be started: spawn EACCES$/)
    assert.match(state.antigravity?.detail ?? '', /could not be started: runner broke$/)
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(state[id]?.status, 'failed')
  })

  it('does not take exit 0 with garbage for an install where the agent tool answers in JSON', async () => {
    const w = world({ found: ['claude', 'codex'] })
    w.answer.fn = (_executable, args) => (args.includes('--json') ? ok('\x1b[31m<html>502 Bad Gateway</html>\x1b[0m\n') : undefined)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const state = stored(w)
    assert.equal(state.claude?.status, 'failed')
    assert.match(state.claude?.detail ?? '', /gave an answer Mentat cannot read: <html>502 Bad Gateway<\/html>$/)
    assert.equal(state.codex?.status, 'failed')
  })

  it('does not take exit 0 with a refusal in the JSON for an install', async () => {
    const w = world({ found: ['claude', 'codex'] })
    w.answer.fn = (executable) =>
      executable === BIN.claude ? ok(`noise\n${JSON.stringify({ outcome: 'failed', message: 'needs a confirmation' })}\n`) : ok(JSON.stringify({ pluginId: 'other@mentat' }))
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.match(stored(w).claude?.detail ?? '', /was refused: needs a confirmation$/)
    assert.equal(stored(w).codex?.status, 'failed')
  })

  it('reads the JSON answer from the last line when the agent tool printed other lines first', async () => {
    const w = world({ found: ['claude'] })
    w.answer.fn = () => ok(`Updating…\n${JSON.stringify({ outcome: 'ok' })}\n`)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w).claude?.status, 'installed')
  })

  it('with the setting off, copies nothing and runs nothing, and says what was found', async () => {
    const w = world({ found: ['claude'] })
    const out = await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.deepEqual(w.calls, [])
    assert.equal(fs.existsSync(stableCopyDir(w.stateDir)), false)
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.found], ['off', true])
    assert.equal(stored(w).codex?.status, 'not-found')
    assert.match(out.tree?.treeHash ?? '', /^[0-9a-f]{64}$/)
  })

  it('with the setting off, keeps an install as it is when the tree changed, and the view calls it out of date', async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    const out = await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w).codex?.status, 'installed')
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: out.problem, autoInstall: false, stateDir: w.stateDir, available: true })
    const codex = view.agents.find((a) => a.id === 'codex')
    assert.deepEqual([codex?.stale, codex?.pluginVersion, view.pluginVersion], [true, '0.1.0', '0.2.0'])
  })

  it('records the reason on every agent tool when the plugin tree cannot be read, and runs nothing', async () => {
    const w = world()
    fs.rmSync(w.sourceDir, { recursive: true })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(out.tree, null)
    assert.match(out.problem, /The agent plugin cannot be read: .*no plugin to install/)
    assert.equal(out.problem.includes(w.home), false)
    assert.equal(stored(w).claude?.status, 'failed')
    assert.equal(stored(w).claude?.detail, out.problem)
  })

  it('records the reason when the copy cannot be made, and runs nothing', async () => {
    const w = world()
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(stableCopyDir(w.stateDir), 'a file where the folder should be')
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.match(out.problem, /could not be copied to the state folder: .*is not a folder/)
    assert.equal(stored(w).codex?.status, 'failed')
  })

  it('starts from nothing when the state file is not JSON, and repairs it', async () => {
    const w = world({ found: ['agy'] })
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), '{ "agents": { "antigravity": { "status": "installed", ')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 1)
    assert.equal(stored(w).antigravity?.status, 'installed')
  })

  it('ignores a stored record with a status it does not know', async () => {
    const w = world({ found: [] })
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), JSON.stringify({ agents: { claude: { status: 'pwned', detail: 'x' }, other: { status: 'installed' } } }))
    assert.deepEqual(stored(w), {})
  })

  it('writes the state file for the owner only', { skip: process.platform === 'win32' }, async () => {
    const w = world({ found: [] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(fs.statSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(w.stateDir).filter((name) => name.endsWith('.tmp')), [])
  })
})

describe('agent plugins: the owner installs and removes', () => {
  it('removes with the agent tool and keeps it removed over the next starts', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    await removeAgentPlugin(w.setup, 'claude')
    assert.deepEqual(w.calls, ['claude plugin uninstall mentat@mentat --scope user --json', 'claude plugin marketplace remove mentat --json'])
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner, stored(w).claude?.treeHash], ['removed', true, ''])
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w).claude?.status, 'removed')
  })

  it('keeps it removed when the agent tool goes from PATH and comes back', async () => {
    const w = world({ found: ['codex'] })
    await removeAgentPlugin(w.setup, 'codex')
    w.found.codex = null
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.found, stored(w).codex?.removedByOwner], ['removed', false, true])
    w.found.codex = BIN.codex
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.found, stored(w).codex?.executable], ['removed', true, BIN.codex])
  })

  it('keeps what is known of an install while the agent tool is gone from PATH, with the setting on or off', async () => {
    for (const autoInstall of [true, false]) {
      const w = world({ found: ['claude'] })
      const first = await syncAgentPlugins(w.setup, { autoInstall: true })
      w.calls.length = 0
      w.found.claude = null
      await syncAgentPlugins(w.setup, { autoInstall })
      assert.deepEqual([stored(w).claude?.status, stored(w).claude?.found, stored(w).claude?.executable], ['installed', false, ''], String(autoInstall))
      w.found.claude = BIN.claude
      await syncAgentPlugins(w.setup, { autoInstall })
      assert.deepEqual([stored(w).claude?.status, stored(w).claude?.found, stored(w).claude?.treeHash], ['installed', true, first.tree?.treeHash], String(autoInstall))
      assert.deepEqual(w.calls, [], String(autoInstall))
    }
  })

  it('keeps a failed removal known while the agent tool is gone from PATH', async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.answer.fn = () => fail('Error: permission denied')
    await removeAgentPlugin(w.setup, 'codex')
    const before = stored(w).codex
    w.found.codex = null
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.found.codex = BIN.codex
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(stored(w).codex, before)
  })

  it('keeps an install known when the owner presses Install or Remove while the agent tool is gone from PATH', async () => {
    const w = world({ found: ['agy'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.found.agy = null
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.removedByOwner, stored(w).antigravity?.detail], ['installed', undefined, 'agy was not found on PATH, so nothing was removed'])
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.found, stored(w).antigravity?.detail], ['installed', false, 'agy was not found on PATH'])
  })

  it('installs again when the owner presses Install, and start-up keeps it current from then on', async () => {
    const w = world({ found: ['codex'] })
    await removeAgentPlugin(w.setup, 'codex')
    w.calls.length = 0
    await installAgentPlugin(w.setup, 'codex')
    assert.equal(w.calls.length, 2)
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['installed', undefined])
    w.calls.length = 0
    fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# changed\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, ['codex plugin add mentat@mentat --json'])
  })

  it('counts a removal that finds nothing to remove as done', async () => {
    const w = world()
    w.answer.fn = (executable, args) => {
      if (executable === BIN.claude) return { code: 1, stdout: `${JSON.stringify({ outcome: 'failed', failureCode: args[1] === 'uninstall' ? 'not_installed' : 'not_configured' })}\n`, stderr: '', timedOut: false }
      if (executable === BIN.codex) return fail('Error: marketplace `mentat` is not configured or installed')
      return fail('Error: error uninstalling plugin: plugin "mentat" is not installed')
    }
    for (const id of ['claude', 'codex', 'antigravity'] as const) {
      await removeAgentPlugin(w.setup, id)
      assert.deepEqual([stored(w)[id]?.status, stored(w)[id]?.detail], ['removed', ''], id)
    }
    assert.equal(w.calls.length, 5)
  })

  it('does not take a launcher that cannot find its own program for nothing-to-remove', async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.answer.fn = () => fail('/usr/bin/env: node: not found', 127)
    await removeAgentPlugin(w.setup, 'codex')
    assert.equal(stored(w).codex?.status, 'failed')
    assert.match(stored(w).codex?.detail ?? '', /^Not removed: codex plugin remove mentat@mentat --json failed \(exit 127\)/)
  })

  it('records a removal that failed, and still leaves the agent tool alone at the next start', async () => {
    const w = world({ found: ['agy'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.answer.fn = () => fail('Error: permission denied')
    await removeAgentPlugin(w.setup, 'antigravity')
    const record = stored(w).antigravity
    assert.deepEqual([record?.status, record?.removedByOwner], ['failed', true])
    assert.match(record?.detail ?? '', /^Not removed: agy plugin uninstall mentat failed \(exit 1\): Error: permission denied$/)
    w.calls.length = 0
    w.answer.fn = () => undefined
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
  })

  it('does not count a failed install as nothing-to-remove wording', async () => {
    const w = world({ found: ['agy'] })
    w.answer.fn = () => fail('Error: source not found')
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(stored(w).antigravity?.status, 'failed')
  })

  it('runs the whole install when the owner presses Reinstall, also with the same tree', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    const out = await installAgentPlugin(w.setup, 'claude')
    assert.equal(w.calls.length, 2)
    assert.deepEqual(out.ran, w.calls)
  })

  it('installs on the owner\'s press with the setting off, and copies the plugin for it', async () => {
    const w = world({ found: ['agy'], mcp: true })
    await syncAgentPlugins(w.setup, { autoInstall: false })
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(stored(w).antigravity?.status, 'installed')
    assert.equal(fs.existsSync(path.join(stableCopyDir(w.stateDir), 'mentat', 'mcp_config.json')), true)
  })

  it('says so when the owner installs into, or removes from, an agent tool that is not there', async () => {
    const w = world({ found: [] })
    await installAgentPlugin(w.setup, 'codex')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.detail], ['not-found', 'codex was not found on PATH'])
    await removeAgentPlugin(w.setup, 'claude')
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner], ['not-found', undefined])
    assert.deepEqual(w.calls, [])
  })

  it('never throws: a state folder that cannot be written comes back as a problem', async () => {
    const w = world({ found: ['codex'] })
    fs.writeFileSync(path.join(w.home, 'state'), 'a file where the state folder should be')
    for (const run of [() => syncAgentPlugins(w.setup, { autoInstall: true }), () => installAgentPlugin(w.setup, 'codex'), () => removeAgentPlugin(w.setup, 'codex')]) {
      const out = await run()
      assert.match(out.problem, /^Agent plugins: /)
      assert.equal(out.problem.includes(w.home), false)
    }
  })
})

describe('agent plugins: the view', () => {
  it('lists every agent tool, also before anything was looked at', () => {
    const view = agentPluginsView({ state: {}, tree: null, problem: '', autoInstall: true, stateDir: '/s', available: true })
    assert.deepEqual(view.agents.map((a) => [a.id, a.label, a.status, a.stale]), [
      ['claude', 'Claude Code', 'unknown', false],
      ['codex', 'Codex', 'unknown', false],
      ['antigravity', 'Antigravity', 'unknown', false]
    ])
    assert.equal(view.stableDir, path.join('/s', 'agent-plugin'))
  })

  it('carries what was stored and is not out of date with the same tree', async () => {
    const w = world({ found: ['claude'], mcp: true })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual([view.hasTools, view.pluginVersion, view.autoInstall, view.available], [true, '0.1.0', true, true])
    const claude = view.agents[0]
    assert.deepEqual([claude.status, claude.stale, claude.hasTools, claude.executable, claude.at], ['installed', false, true, BIN.claude, '2026-12-29T12:00:00.000Z'])
  })
})

describe('agent plugins: text from an agent tool', () => {
  it('takes out escape codes, control characters and line breaks', () => {
    assert.equal(scrubDetail('\x1b[1;31mError:\x1b[0m bad\r\n\tthing\x07\u2028here', '/home/u'), 'Error: bad thing here')
  })

  it('writes the home folder as ~, in either spelling of its separators', () => {
    assert.equal(scrubDetail('at /home/u/.codex/config.toml', '/home/u'), 'at ~/.codex/config.toml')
    assert.equal(scrubDetail('at C:/Users/u/.codex and C:\\Users\\u\\x', 'C:\\Users\\u'), 'at ~/.codex and ~\\x')
  })

  it('cuts a long text to the limit and marks the cut', () => {
    const out = scrubDetail('x'.repeat(MAX_DETAIL_CHARS * 3), '/home/u')
    assert.equal(out.length, MAX_DETAIL_CHARS)
    assert.equal(out.endsWith('…'), true)
    assert.equal(scrubDetail('x'.repeat(MAX_DETAIL_CHARS), '/home/u'), 'x'.repeat(MAX_DETAIL_CHARS))
  })

  it('takes a token out before it cuts', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`
    const out = scrubDetail(`${'x'.repeat(MAX_DETAIL_CHARS - 20)} ${token}`, '/home/u')
    assert.equal(out.includes('ghp_'), false)
    assert.equal(scrubDetail(`token ${token} here`, '/home/u').includes(token), false)
  })
})

describe('agent plugins: finding a command on PATH', () => {
  const lookup = (files: string[], pathEnv: string, platform: NodeJS.Platform = 'linux') => ({
    pathEnv,
    platform,
    pathApi: platform === 'win32' ? path.win32 : path.posix,
    isFile: (file: string) => files.includes(file)
  })

  it('takes the first PATH folder that has the command', () => {
    assert.equal(findExecutable('codex', lookup(['/b/codex', '/c/codex'], '/a:/b:/c')), '/b/codex')
    assert.equal(findExecutable('codex', lookup([], '/a:/b')), null)
    assert.equal(findExecutable('codex', lookup(['/a/codex'], '')), null)
    assert.equal(findExecutable('codex', { ...lookup(['/a/codex'], ''), pathEnv: undefined }), null)
  })

  it('skips an empty and a relative PATH entry', () => {
    assert.equal(findExecutable('agy', lookup(['agy', 'bin/agy', './agy', '/x/agy'], ':bin:.:/x')), '/x/agy')
  })

  it('tries .exe, .cmd, .bat and .com on Windows, and never the bare name', () => {
    assert.equal(findExecutable('claude', lookup(['C:\\npm\\claude', 'C:\\npm\\claude.cmd'], 'C:\\npm;C:\\other', 'win32')), 'C:\\npm\\claude.cmd')
    assert.equal(findExecutable('claude', lookup(['C:\\npm\\claude.cmd', 'C:\\npm\\claude.exe'], 'C:\\npm', 'win32')), 'C:\\npm\\claude.exe')
    assert.equal(findExecutable('claude', lookup(['C:\\npm\\claude'], 'C:\\npm', 'win32')), null)
  })

  it('refuses a command that is not a bare name', () => {
    for (const bad of ['../codex', 'a/b', 'a\\b', '', 'codex --x', 'C:codex']) assert.equal(findExecutable(bad, lookup([`/a/${bad}`], '/a')), null, bad)
  })
})

describe('agent plugins: starting a program', () => {
  it('starts an executable directly, with its arguments as they are', () => {
    assert.deepEqual(spawnPlan('/usr/bin/agy', ['plugin', 'install', '/a b/c'], 'linux', undefined), { file: '/usr/bin/agy', args: ['plugin', 'install', '/a b/c'], verbatim: false })
    assert.deepEqual(spawnPlan('C:\\x\\codex.exe', ['a b'], 'win32', undefined), { file: 'C:\\x\\codex.exe', args: ['a b'], verbatim: false })
    assert.deepEqual(spawnPlan('/opt/claude.cmd', ['x'], 'linux', undefined), { file: '/opt/claude.cmd', args: ['x'], verbatim: false })
  })

  it('starts a Windows .cmd launcher through cmd.exe with every part quoted', () => {
    assert.deepEqual(spawnPlan('C:\\Program Files\\npm\\claude.cmd', ['plugin', 'marketplace', 'add', 'C:\\Users\\a b\\state & co\\agent-plugin'], 'win32', 'C:\\Windows\\System32\\cmd.exe'), {
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/v:off', '/s', '/c', '""C:\\Program Files\\npm\\claude.cmd" "plugin" "marketplace" "add" "C:\\Users\\a b\\state & co\\agent-plugin""'],
      verbatim: true
    })
    assert.equal((spawnPlan('C:\\x\\agy.BAT', [], 'win32', undefined) as { file: string }).file, 'cmd.exe')
  })

  it('refuses a .cmd launcher when a part could change what cmd.exe runs', () => {
    for (const bad of ['a"b', '%PATH%', 'a\nb']) assert.match((spawnPlan('C:\\x\\claude.cmd', ['add', bad], 'win32', undefined) as { problem: string }).problem, /cannot be passed to a \.cmd launcher safely/)
    assert.ok('problem' in spawnPlan('C:\\a%b\\claude.cmd', [], 'win32', undefined))
  })

  // The one place a real process starts: this Node, never an agent tool.
  it('runs a program, keeps its output and exit code, and gives it no terminal colour', async () => {
    const res = await runProcess(process.execPath, ['-e', 'process.stdout.write(process.env.NO_COLOR + " out"); process.stderr.write("err"); process.exit(3)'], { timeoutMs: 20_000, cwd: tempDir() })
    assert.deepEqual(res, { code: 3, stdout: '1 out', stderr: 'err', timedOut: false })
  })

  it('stops a program at the time limit and says so', async () => {
    const started = Date.now()
    const res = await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 300, cwd: tempDir() })
    assert.deepEqual([res.code, res.timedOut], [null, true])
    assert.ok(Date.now() - started < 10_000)
  })

  it('keeps only the start of a very long output', async () => {
    // Two writes, so that the output does not arrive in pieces that happen to end at the limit.
    const script = `process.stdout.write("y".repeat(1000)); setTimeout(() => process.stdout.write("y".repeat(${MAX_OUTPUT_BYTES * 3})), 200)`
    const res = await runProcess(process.execPath, ['-e', script], { timeoutMs: 20_000, cwd: tempDir() })
    assert.equal(res.stdout.length, MAX_OUTPUT_BYTES)
    assert.equal(res.code, 0)
  })

  it('does not wait for the pipes of a program that ended and left a helper holding them', async () => {
    const helper = 'setTimeout(() => {}, 8000)'
    const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { detached: true, stdio: "inherit" }).unref(); process.stdout.write("done"); process.exitCode = 0`
    const started = Date.now()
    const res = await runProcess(process.execPath, ['-e', script], { timeoutMs: 30_000, cwd: tempDir() })
    assert.deepEqual([res.code, res.stdout, res.timedOut], [0, 'done', false])
    assert.ok(Date.now() - started < 7000, 'returned before the helper ended')
  })

  it('reports a program that does not exist without throwing', async () => {
    const res = await runProcess(path.join(tempDir(), 'no-such-program'), [], { timeoutMs: 20_000, cwd: tempDir() })
    assert.equal(res.code, null)
    assert.match(res.error ?? '', /ENOENT/)
  })
})

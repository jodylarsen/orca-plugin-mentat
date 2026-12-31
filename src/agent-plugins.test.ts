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
  installAgentPlugin,
  installSteps,
  isAgentPluginAgentId,
  loadAgentPluginState,
  noteRemoveWish,
  readAgentPluginState,
  refreshSteps,
  removeAgentPlugin,
  removeSteps,
  scrubDetail,
  stableCopyDir,
  syncAgentPlugins,
  type AgentPluginAgentId,
  type AgentPluginSetup,
  type RunResult
} from './agent-plugins'
import { ANTIGRAVITY_RULE, CODEX_RULE_LINE, CODEX_RULE_TABLE, SettingsReplaceError, nodeSettingsFiles } from './agent-plugin-allow-rule'
import type { ToolRecord } from './agent-plugin-records'
import { agentPluginsView } from './agent-plugins-view'
import { MAX_OUTPUT_BYTES, findExecutable, nodeAgentPluginIo, runProcess, spawnPlan } from './agent-plugins-node'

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
  answer: { fn: (executable: string, args: string[]) => RunResult | undefined | Promise<RunResult | undefined> }
  found: Record<string, string | null>
  /** What each tool's own record says of the plugin. Present unless a test says otherwise. */
  records: Partial<Record<AgentPluginAgentId, ToolRecord>>
  /** How often each tool's record was read. */
  recordReads: string[]
  stop: { now: boolean }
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
  const records: World['records'] = {}
  const recordReads: string[] = []
  const stop = { now: false }
  const setup: AgentPluginSetup = {
    sourceDir,
    stateDir,
    mcpCliPath,
    stopped: () => stop.now,
    io: {
      pluginRecord: (id) => {
        recordReads.push(id)
        return records[id] ?? { state: 'present', path: recordPath(home, id) }
      },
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
  return { setup, calls, stateDir, sourceDir, home, answer, found, records, recordReads, stop }
}

const recordPath = (home: string, id: string): string => path.join(home, 'tool-config', id)
const put = (root: string, rel: string, text: string): void => fs.writeFileSync(path.join(root, ...rel.split('/')), text)

const stored = (w: World) => readAgentPluginState(w.stateDir, nodeTreeFs)

describe('agent plugins: the command plan', () => {
  const stable = '/state/agent-plugin'

  it('knows seven agent tools and no other', () => {
    assert.deepEqual(AGENT_PLUGIN_AGENTS.map((a) => [a.id, a.command]), [['claude', 'claude'], ['codex', 'codex'], ['antigravity', 'agy'], ['qwen-code', 'qwen'], ['hermes', 'hermes'], ['cursor', 'cursor-agent'], ['opencode', 'opencode']])
    assert.equal(isAgentPluginAgentId('codex'), true)
    for (const bad of ['', 'Claude', 'claude ', '../claude', '/usr/bin/claude', 'gemini', 7, null, undefined, {}, ['claude']]) assert.equal(isAgentPluginAgentId(bad), false, String(bad))
  })

  it('installs into Claude Code through the marketplace of the copy, at user scope', () => {
    assert.deepEqual(installSteps('claude', stable).map((s) => s.args), [
      ['plugin', 'marketplace', 'add', stable, '--json'],
      ['plugin', 'marketplace', 'update', 'mentat', '--json'],
      ['plugin', 'install', 'mentat@mentat', '--scope', 'user', '--json'],
      ['plugin', 'update', 'mentat@mentat', '--scope', 'user']
    ])
  })

  it('refreshes Claude Code by updating the marketplace and then the plugin, which has its own cached copy', () => {
    assert.deepEqual(refreshSteps('claude', stable).map((s) => s.args), [
      ['plugin', 'marketplace', 'add', stable, '--json'],
      ['plugin', 'marketplace', 'update', 'mentat', '--json'],
      ['plugin', 'update', 'mentat@mentat', '--scope', 'user']
    ])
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
      'claude plugin marketplace update mentat --json',
      'claude plugin install mentat@mentat --scope user --json',
      'claude plugin update mentat@mentat --scope user',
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
      assert.match(state[id]?.pluginVersion ?? '', /^0\.1\.0-t[0-9a-f]{12}$/)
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

  it('refreshes all three agent tools when the tree changed', async () => {
    const w = world()
    const first = await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    fs.writeFileSync(path.join(w.sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd, changed\n')
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [`claude plugin marketplace add ${stableCopyDir(w.stateDir)} --json`, 'claude plugin marketplace update mentat --json', 'claude plugin update mentat@mentat --scope user', 'codex plugin add mentat@mentat --json', `agy plugin install ${path.join(stableCopyDir(w.stateDir), 'mentat')}`])
    assert.notEqual(out.tree?.treeHash, first.tree?.treeHash)
    const state = stored(w)
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(state[id]?.treeHash, out.tree?.treeHash, id)
    assert.equal(fs.readFileSync(path.join(stableCopyDir(w.stateDir), 'mentat', 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd, changed\n')
  })

  it('puts back a copy that was deleted or changed, with no command, since the tree has not changed', async () => {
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
    assert.equal(w.calls.length, 5)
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

  it('after a failed Claude refresh, the next start runs the whole install and then holds the new tree', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const before = stored(w).claude?.treeHash
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    w.answer.fn = (_executable, args) => (args[1] === 'update' ? fail('lock held') : undefined)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w).claude?.status, 'failed')
    assert.equal(stored(w).claude?.treeHash, '', 'a failed run keeps no hash, so the next start tries again')
    w.calls.length = 0
    w.answer.fn = () => undefined
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 4, 'the whole install, which also updates')
    assert.equal(stored(w).claude?.status, 'installed')
    assert.notEqual(stored(w).claude?.treeHash, before)
    assert.equal(stored(w).claude?.treeHash, out.tree?.treeHash)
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
    assert.equal(codex?.stale, true)
    assert.match(codex?.pluginVersion ?? '', /^0\.1\.0-t[0-9a-f]{12}$/)
    assert.match(view.pluginVersion, /^0\.2\.0-t[0-9a-f]{12}$/)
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

  it('installs from a state folder that a umask of 0002 left group-writable, and takes that write off', { skip: process.platform === 'win32' }, async () => {
    const w = world({ found: ['codex'] })
    fs.mkdirSync(w.stateDir)
    fs.chmodSync(w.stateDir, 0o775)
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([out.problem, w.calls.length, stored(w).codex?.status], ['', 2, 'installed'])
    assert.equal(fs.statSync(w.stateDir).mode & 0o777, 0o755)
    fs.chmodSync(w.stateDir, 0o777)
    const pressed = await installAgentPlugin(w.setup, 'codex')
    assert.deepEqual([pressed.problem, stored(w).codex?.status, fs.statSync(w.stateDir).mode & 0o777], ['', 'installed', 0o755])
  })

  it('takes a missing state file for a first run, with no problem', () => {
    const w = world()
    assert.deepEqual(loadAgentPluginState(w.stateDir, nodeTreeFs, w.home), { state: {}, problem: '' })
  })

  // A state file that is there and cannot be read may have said that the owner removed a plugin.
  const BROKEN: Array<[string, (file: string) => void, RegExp]> = [
    ['cut off', (file) => fs.writeFileSync(file, '{ "agents": { "antigravity": { "status": "removed", "removedByOwner": true, '), /cannot be read/],
    ['empty', (file) => fs.writeFileSync(file, ''), /cannot be read/],
    ['too large', (file) => fs.writeFileSync(file, JSON.stringify({ schema: 1, agents: {}, pad: 'x'.repeat(70 * 1024) })), /is too large/],
    ['a folder', (file) => fs.mkdirSync(file), /is not a regular file/],
    ['not a record', (file) => fs.writeFileSync(file, '[]'), /is not a record Mentat wrote/],
    ['without agents', (file) => fs.writeFileSync(file, '{"schema":1}'), /is not a record Mentat wrote/],
    ['a record with a status it does not know', (file) => fs.writeFileSync(file, JSON.stringify({ agents: { claude: { status: 'pwned', detail: 'x' } } })), /has a record for Claude Code that Mentat cannot read/],
    ['a record that is no object', (file) => fs.writeFileSync(file, JSON.stringify({ agents: { codex: null } })), /has a record for Codex that Mentat cannot read/]
  ]
  for (const [name, make, why] of BROKEN) {
    it(`runs nothing and writes nothing at start-up when the state file is ${name}`, async () => {
      const w = world()
      fs.mkdirSync(w.stateDir, { recursive: true })
      const file = path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)
      make(file)
      const before = fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : 'a folder'
      for (const autoInstall of [true, false]) {
        const out = await syncAgentPlugins(w.setup, { autoInstall })
        assert.deepEqual(w.calls, [])
        assert.match(out.stateProblem, why)
        assert.match(out.stateProblem, /Nothing is installed or refreshed when Mentat starts/)
        assert.equal(out.stateProblem.includes(w.home), false, 'the home folder is not shown')
        assert.deepEqual(out.state, {})
      }
      assert.equal(fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : 'a folder', before, 'the file is left as it is')
      assert.deepEqual(fs.readdirSync(w.stateDir), [AGENT_PLUGIN_STATE_FILE], 'nothing was copied either')
    })
  }

  it('leaves an unknown agent in the state file alone and reads the others', () => {
    const w = world({ found: [] })
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), JSON.stringify({ agents: { other: { status: 'installed' }, codex: { status: 'removed', removedByOwner: true } } }))
    const read = loadAgentPluginState(w.stateDir, nodeTreeFs, w.home)
    assert.equal(read.problem, '')
    assert.deepEqual(Object.keys(read.state), ['codex'])
  })

  it('starts the record again when the owner presses Install, and leaves the other agent tools alone from then on', async () => {
    const w = world()
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), 'not json')
    const out = await installAgentPlugin(w.setup, 'codex')
    assert.equal(out.stateProblem, '')
    assert.equal(w.calls.length, 2)
    const state = stored(w)
    assert.equal(state.codex?.status, 'installed')
    assert.equal(state.codex?.recordLost, undefined)
    const shown = agentPluginsView({ state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual(shown.agents.map((a) => a.recordLost), [true, false, true, true, true, true, true])
    assert.equal(shown.stateUnreadable, false)
    assert.equal(agentPluginsView({ state: {}, tree: null, problem: 'x', stateUnreadable: true, autoInstall: true, stateDir: w.stateDir, available: true }).stateUnreadable, true)
    for (const id of ['claude', 'antigravity'] as const) {
      assert.equal(state[id]?.recordLost, true, id)
      assert.deepEqual([state[id]?.status, state[id]?.removedByOwner, state[id]?.found], ['removed', true, true], id)
      assert.match(state[id]?.detail ?? '', /record of this plugin was lost/)
    }
    w.calls.length = 0
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    const next = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(next.stateProblem, '')
    assert.deepEqual(w.calls, ['codex plugin add mentat@mentat --json'], 'only the tool the owner installed into is refreshed')
    // Remove for a tool whose record was lost runs the removal and makes it an ordinary Remove.
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([w.calls.at(-1), stored(w).antigravity?.status, stored(w).antigravity?.recordLost], ['agy plugin uninstall mentat', 'removed', undefined])
  })

  for (const press of ['Install', 'Remove'] as const) {
    it(`moves a state path that is a folder aside when the owner presses ${press}, before any command, and starts the record again`, async () => {
      const w = world({ found: ['codex'] })
      const file = path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)
      fs.mkdirSync(path.join(file, 'kept'), { recursive: true })
      w.answer.fn = () => {
        assert.equal(fs.existsSync(file) && fs.statSync(file).isDirectory(), false, 'moved aside before the first command')
        return undefined
      }
      const out = press === 'Install' ? await installAgentPlugin(w.setup, 'codex') : await removeAgentPlugin(w.setup, 'codex')
      assert.equal(out.stateProblem, '')
      assert.equal(w.calls.length, 2)
      assert.equal(stored(w).codex?.status, press === 'Install' ? 'installed' : 'removed')
      const aside = fs.readdirSync(w.stateDir).filter((name) => name.startsWith(`${AGENT_PLUGIN_STATE_FILE}.corrupt-`))
      assert.deepEqual(aside, [`${AGENT_PLUGIN_STATE_FILE}.corrupt-2026-12-29T12-00-00-000Z`])
      assert.deepEqual(fs.readdirSync(path.join(w.stateDir, aside[0])), ['kept'], 'what was in it is kept')
      // A second press finds a file and moves nothing.
      await installAgentPlugin(w.setup, 'codex')
      assert.equal(fs.readdirSync(w.stateDir).filter((name) => name.includes('.corrupt-')).length, 1)
    })
  }

  it('runs no command and names the path to remove by hand when a state path that is a folder cannot be moved aside', async () => {
    const w = world({ found: ['codex'] })
    const file = path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)
    fs.mkdirSync(file, { recursive: true })
    w.setup.io.fs = {
      ...nodeTreeFs,
      rename: () => {
        throw new Error(`EACCES: permission denied, rename '${file}'`)
      }
    }
    for (const run of [() => installAgentPlugin(w.setup, 'codex'), () => removeAgentPlugin(w.setup, 'codex')]) {
      const out = await run()
      assert.deepEqual(w.calls, [])
      assert.match(out.stateProblem, /is not a regular file and could not be moved aside \(EACCES: permission denied.*\)\. No command was run\. Remove it by hand: ~.state.agent-plugins\.json$/)
      assert.equal(out.stateProblem.includes(w.home), false)
    }
    assert.equal(noteRemoveWish(w.setup, 'codex').problem.includes('Remove it by hand'), true)
    assert.equal(fs.statSync(file).isDirectory(), true)
    assert.equal(fs.existsSync(stableCopyDir(w.stateDir)), false, 'nothing was copied either')
  })

  it('starts the record again when the owner presses Remove', async () => {
    const w = world({ found: ['agy'] })
    fs.mkdirSync(w.stateDir, { recursive: true })
    fs.writeFileSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE), '{}')
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual(w.calls, ['agy plugin uninstall mentat'])
    assert.deepEqual([stored(w).antigravity?.status, stored(w).claude?.removedByOwner, stored(w).claude?.found], ['removed', true, false])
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
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.detail], ['installed', 'agy was not found on PATH, so nothing was removed'])
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.found, stored(w).antigravity?.detail], ['installed', false, 'agy was not found on PATH'])
  })

  it('remembers a Remove pressed while the agent tool is gone from PATH: start-up leaves the tool alone when it is back', async () => {
    const w = world({ found: ['agy'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.found.agy = null
    w.calls.length = 0
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.removedByOwner], ['installed', true], 'nothing was removed, and the wish is kept')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.found.agy = BIN.agy
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [], 'no refresh, no install')
    assert.deepEqual([stored(w).antigravity?.found, stored(w).antigravity?.removedByOwner], [true, true])
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([w.calls.length, stored(w).antigravity?.status, stored(w).antigravity?.removedByOwner], [1, 'installed', undefined], 'Install takes it back')
  })

  it('remembers a Remove for an agent tool that was never found: it is not installed when the tool appears', async () => {
    const w = world({ found: [] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    await removeAgentPlugin(w.setup, 'claude')
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner, stored(w).claude?.detail], ['not-found', true, 'claude was not found on PATH, so nothing was removed'])
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner], ['not-found', true], 'a start without the tool keeps it')
    w.found.claude = BIN.claude
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner, stored(w).claude?.found], ['removed', true, true])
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
      // The whole answers of Claude Code 2.1.358.
      if (executable === BIN.claude && args[1] === 'uninstall') return { code: 1, stdout: '{"command":"uninstall","outcome":"failed","plugin":"mentat@mentat","scope":"user","message":"Plugin \\"mentat@mentat\\" not found in installed plugins","failureCode":"not_installed"}\n', stderr: '✘ Failed to uninstall plugin "mentat@mentat": Plugin "mentat@mentat" not found in installed plugins\n', timedOut: false }
      if (executable === BIN.claude) return { code: 1, stdout: '{"command":"marketplace-remove","marketplace":"mentat","outcome":"failed","message":"Marketplace \'mentat\' not found","failureCode":"not_configured"}\n', stderr: "✘ Failed to remove marketplace: Marketplace 'mentat' not found\n", timedOut: false }
      // Codex 0.180.0 exits 0 for a plugin that is not there, and 1 for the marketplace.
      if (executable === BIN.codex) return args[1] === 'marketplace' ? fail('Error: marketplace `mentat` is not configured or installed') : undefined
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
    assert.equal(w.calls.length, 4)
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
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.detail], ['not-found', 'claude was not found on PATH, so nothing was removed'])
    assert.deepEqual(w.calls, [])
  })

  it('never throws: a state folder that cannot be written comes back as a problem', async () => {
    const w = world({ found: ['codex'] })
    fs.writeFileSync(path.join(w.home, 'state'), 'a file where the state folder should be')
    for (const run of [() => syncAgentPlugins(w.setup, { autoInstall: true }), () => installAgentPlugin(w.setup, 'codex'), () => removeAgentPlugin(w.setup, 'codex')]) {
      const out = await run()
      const said = out.problem || out.stateProblem
      assert.match(said, /^(Agent plugins: |Mentat's record of the agent plugins )/)
      assert.equal(said.includes(w.home), false)
    }
    assert.deepEqual(w.calls.filter((call) => !call.includes('remove')), [], 'nothing was installed')
  })
})

describe("agent plugins: the plugin in the tool's own record", () => {
  /** Installed everywhere, then a changed tree: the next start has a refresh due for every tool. */
  async function installedThenChanged(found?: string[]): Promise<World> {
    const w = world({ found })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    w.calls.length = 0
    w.recordReads.length = 0
    return w
  }

  it('remembers after an install where the tool keeps its record of the plugin', async () => {
    const w = world()
    w.records.antigravity = { state: 'absent', path: recordPath(w.home, 'antigravity') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).claude?.toolRecord, stored(w).codex?.toolRecord, stored(w).antigravity?.toolRecord], [recordPath(w.home, 'claude'), recordPath(w.home, 'codex'), undefined])
    assert.equal(stored(w).antigravity?.status, 'installed', 'an install the record does not show is still an install: the tool said so')
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(stored(w).antigravity?.toolRecord, undefined)
    delete w.records.antigravity
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(stored(w).antigravity?.toolRecord, recordPath(w.home, 'antigravity'))
  })

  it('refreshes when the plugin is still in the tool, and reads the record before it', async () => {
    const w = await installedThenChanged()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [`claude plugin marketplace add ${stableCopyDir(w.stateDir)} --json`, 'claude plugin marketplace update mentat --json', 'claude plugin update mentat@mentat --scope user', 'codex plugin add mentat@mentat --json', `agy plugin install ${path.join(stableCopyDir(w.stateDir), 'mentat')}`])
    assert.deepEqual(w.recordReads, ['claude', 'claude', 'codex', 'codex', 'antigravity', 'antigravity'], 'asked before each refresh, and seen again after it')
  })

  for (const id of ['claude', 'codex', 'antigravity'] as const) {
    it(`does not bring back a plugin the owner took out of ${id} with the tool's own command`, async () => {
      const w = await installedThenChanged()
      w.records[id] = { state: 'absent', path: recordPath(w.home, id) }
      await syncAgentPlugins(w.setup, { autoInstall: true })
      const command = AGENT_PLUGIN_AGENTS.find((agent) => agent.id === id)!.command
      assert.deepEqual(w.calls.filter((call) => call.startsWith(`${command} `)), [], 'no command for this tool')
      const record = stored(w)[id]
      assert.deepEqual([record?.status, record?.removedByOwner, record?.treeHash], ['removed', true, ''])
      assert.match(record?.detail ?? '', /is no longer in .* own record \(~.*\): it was removed there/)
      // And it stays out: a later start, and a later tree, install nothing.
      delete w.records[id]
      put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed again\n')
      w.calls.length = 0
      await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.deepEqual(w.calls.filter((call) => call.startsWith(`${command} `)), [])
      assert.equal(stored(w)[id]?.status, 'removed')
    })
  }

  it('does not call a plugin removed when it is missing from a record it was never seen in', async () => {
    // An account wrapper may keep the tool's configuration where Mentat does not look.
    const w = world({ found: ['codex'] })
    w.records.codex = { state: 'absent', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const installed = stored(w).codex
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [], 'no refresh either: it may have been removed')
    const record = stored(w).codex
    assert.deepEqual([record?.status, record?.removedByOwner, record?.treeHash], ['installed', undefined, installed?.treeHash])
    assert.match(record?.detail ?? '', /^Not brought up to date: Mentat does not find the plugin in Codex's record .* cannot tell whether you removed it\. Press Reinstall/)
  })

  it('runs nothing and says why when the record cannot be read', async () => {
    const w = await installedThenChanged(['agy'])
    const before = stored(w).antigravity
    w.records.antigravity = { state: 'unreadable', path: recordPath(w.home, 'antigravity'), reason: 'EACCES: permission denied' }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    const record = stored(w).antigravity
    assert.deepEqual([record?.status, record?.treeHash, record?.removedByOwner], ['installed', before?.treeHash, undefined])
    assert.match(record?.detail ?? '', /^Not brought up to date: Antigravity's record of its plugins \(~.*\) cannot be read \(EACCES: permission denied\)/)
    // Readable again: the refresh happens and the note goes.
    delete w.records.antigravity
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([w.calls.length, stored(w).antigravity?.detail], [1, ''])
  })

  it('runs nothing when the reader of the record throws', async () => {
    const w = await installedThenChanged(['codex'])
    w.setup.io.pluginRecord = () => {
      throw new Error('boom')
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.match(stored(w).codex?.detail ?? '', /cannot be read \(boom\)/)
  })

  it('does not switch a plugin on again that the owner switched off in Codex', async () => {
    const w = await installedThenChanged(['codex'])
    w.records.codex = { state: 'disabled', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['installed', undefined])
    assert.match(stored(w).codex?.detail ?? '', /switched off in Codex .* would switch it on again\. Press Reinstall to do both/)
  })

  /** Codex installed, then a refresh that fails: the record is `failed`, and the next start would run the whole install. */
  async function refreshFailed(): Promise<World> {
    const w = await installedThenChanged(['codex'])
    w.answer.fn = () => fail('Error: network down')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).codex?.status, w.calls], ['failed', ['codex plugin add mentat@mentat --json']])
    w.answer.fn = () => undefined
    w.calls.length = 0
    return w
  }

  it('remembers where the plugin was seen through a failed refresh', async () => {
    const w = await refreshFailed()
    assert.equal(stored(w).codex?.toolRecord, recordPath(w.home, 'codex'))
  })

  it("does not install again after a failed refresh when the owner then removed the plugin with the tool's own command", async () => {
    const w = await refreshFailed()
    w.records.codex = { state: 'absent', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['removed', true])
  })

  it('does not install again after a failed refresh when the owner then switched the plugin off in Codex', async () => {
    const w = await refreshFailed()
    w.records.codex = { state: 'disabled', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.toolRecord], ['failed', recordPath(w.home, 'codex')])
    assert.match(stored(w).codex?.detail ?? '', /switched off in Codex/)
    // Switched on again: the install that failed is tried again.
    delete w.records.codex
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([w.calls.length, stored(w).codex?.status], [2, 'installed'])
  })

  it('asks the record before it gives up on a copy that cannot be made, and after one', async () => {
    const w = await installedThenChanged(['codex', 'agy'])
    const stable = stableCopyDir(w.stateDir)
    fs.rmSync(stable, { recursive: true })
    fs.writeFileSync(stable, 'a file where the folder should be')
    w.records.antigravity = { state: 'absent', path: recordPath(w.home, 'antigravity') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.removedByOwner], ['removed', true], 'removed in the tool: that is said, not the copy')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.toolRecord], ['failed', recordPath(w.home, 'codex')], 'the copy failed, and where the plugin was seen is kept')
    // The copy can be made again, and meanwhile the owner took the plugin out of Codex.
    fs.rmSync(stable)
    w.records.codex = { state: 'absent', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['removed', true])
  })

  it('remembers where the plugin was seen when the tree cannot be read', async () => {
    const w = await installedThenChanged(['codex'])
    fs.rmSync(w.sourceDir, { recursive: true })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.toolRecord], ['failed', recordPath(w.home, 'codex')])
  })

  it("remembers where the plugin was seen through the owner's Reinstall that fails", async () => {
    const w = world({ found: ['agy'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.answer.fn = () => fail('Error: disk full')
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual([stored(w).antigravity?.status, stored(w).antigravity?.toolRecord], ['failed', recordPath(w.home, 'antigravity')])
    w.answer.fn = () => undefined
    w.calls.length = 0
    w.records.antigravity = { state: 'absent', path: recordPath(w.home, 'antigravity') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([w.calls, stored(w).antigravity?.status], [[], 'removed'])
  })

  it('forgets where the plugin was seen when a later install is not seen there', async () => {
    const w = await refreshFailed()
    w.records.codex = { state: 'present', path: recordPath(w.home, 'codex') }
    w.setup.io.pluginRecord = (() => {
      let reads = 0
      return (id) => (reads++ === 0 ? { state: 'present', path: recordPath(w.home, id) } : { state: 'absent', path: recordPath(w.home, id) })
    })()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.toolRecord], ['installed', undefined])
  })

  // Claude Code is refreshed like the others: with a record that cannot say the plugin is there, nothing runs and a note says so.
  for (const [name, record] of [
    ['cannot be read', { state: 'unreadable', reason: 'EACCES: permission denied' }],
    ['never showed the plugin', { state: 'absent' }]
  ] as const) {
    it(`runs no refresh for Claude Code, and says so, when its record ${name}`, async () => {
      const w = world({ found: ['claude'] })
      if (record.state === 'absent') w.records.claude = { ...record, path: recordPath(w.home, 'claude') }
      await syncAgentPlugins(w.setup, { autoInstall: true })
      const first = stored(w).claude
      put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
      w.calls.length = 0
      w.records.claude = { ...record, path: recordPath(w.home, 'claude') }
      const out = await syncAgentPlugins(w.setup, { autoInstall: true })
      const now = stored(w).claude
      assert.deepEqual(w.calls, [])
      assert.deepEqual([now?.status, now?.removedByOwner], ['installed', undefined])
      assert.match(now?.detail ?? '', /^Not brought up to date: /)
      assert.equal(now?.treeHash, first?.treeHash, 'the stored tree stays the old one, so the next start tries again')
      assert.equal(agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true }).agents[0].stale, true)
    })
  }

  it('remembers where Claude Code had the plugin through a refresh with an unreadable record, and sees the removal after it', async () => {
    const w = world({ found: ['claude'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const seenAt = recordPath(w.home, 'claude')
    assert.equal(stored(w).claude?.toolRecord, seenAt)
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    w.records.claude = { state: 'unreadable', path: seenAt, reason: 'EACCES: permission denied' }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.toolRecord], ['installed', seenAt])
    // The record can be read again, and the owner has taken the plugin out with Claude Code's own command.
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed again\n')
    w.records.claude = { state: 'absent', path: seenAt }
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([w.calls, stored(w).claude?.status, stored(w).claude?.removedByOwner], [[], 'removed', true])
  })

  it("remembers where the plugin was seen through the owner's Reinstall with an unreadable record", async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const seenAt = recordPath(w.home, 'codex')
    w.records.codex = { state: 'unreadable', path: seenAt, reason: 'EACCES: permission denied' }
    await installAgentPlugin(w.setup, 'codex')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.toolRecord], ['installed', seenAt])
  })

  it('does not ask the record when no refresh is due', async () => {
    const w = world()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.recordReads.length = 0
    w.records.codex = { state: 'absent', path: recordPath(w.home, 'codex') }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([w.recordReads, w.calls.length > 0, stored(w).codex?.status], [[], true, 'installed'])
  })
})

describe('agent plugins: a run that is overtaken', () => {
  it('starts no further command and writes nothing once the worker stops', async () => {
    const w = world()
    w.answer.fn = (executable) => {
      if (executable === BIN.claude) w.stop.now = true
      return undefined
    }
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [`claude plugin marketplace add ${stableCopyDir(w.stateDir)} --json`], 'the command that was running ended; none followed')
    assert.equal(fs.existsSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
    assert.deepEqual(out.state, {})
    assert.deepEqual(out.ran.filter((line) => !line.startsWith('claude ')), [], 'no command of another tool is reported as run')
  })

  it('does not write over a state file that became unreadable while its commands ran', async () => {
    const w = world({ found: ['agy'] })
    const file = path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)
    w.answer.fn = () => {
      fs.writeFileSync(file, '{"agents":{"codex":{"status":"removed","removedByOwner":tr')
      return undefined
    }
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 1)
    assert.match(out.stateProblem, /cannot be read/)
    assert.equal(fs.readFileSync(file, 'utf8'), '{"agents":{"codex":{"status":"removed","removedByOwner":tr')
  })

  it('does not run an owner action after the worker stopped', async () => {
    const w = world({ found: ['codex'] })
    w.stop.now = true
    await installAgentPlugin(w.setup, 'codex')
    await removeAgentPlugin(w.setup, 'codex')
    assert.deepEqual(w.calls, [])
    assert.equal(fs.existsSync(path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
  })

  it("stores the owner's Remove before its commands, so that a worker stopping half way does not lose it", async () => {
    const w = world({ found: ['codex'] })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.calls.length = 0
    w.answer.fn = () => {
      assert.equal(stored(w).codex?.removedByOwner, true, 'stored before the first command ran')
      w.stop.now = true
      return undefined
    }
    await removeAgentPlugin(w.setup, 'codex')
    assert.deepEqual(w.calls, ['codex plugin remove mentat@mentat --json'], 'half done')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['installed', true])
    assert.match(stored(w).codex?.detail ?? '', /^You pressed Remove, and it has not finished\. Press Remove again/)
    // The next worker: nothing for that tool, whatever changed.
    w.stop.now = false
    w.answer.fn = () => undefined
    w.calls.length = 0
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    // Remove again finishes it.
    await removeAgentPlugin(w.setup, 'codex')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner, stored(w).codex?.detail], ['removed', true, ''])
  })

  it("stores the owner's Remove at once with noteRemoveWish, for a tool with and without a record", () => {
    const w = world({ found: ['codex'] })
    noteRemoveWish(w.setup, 'codex')
    noteRemoveWish(w.setup, 'claude')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner, stored(w).codex?.found], ['removed', true, true])
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner, stored(w).claude?.found], ['not-found', true, false])
    assert.deepEqual(w.calls, [])
  })

  it('does not undo a Remove that was stored while its commands ran', async () => {
    // An older run (a worker being replaced) is in the middle of its commands when the owner presses Remove in the new one.
    const w = world()
    let removed = false
    w.answer.fn = async (executable, args) => {
      if (executable === BIN.claude && args[1] === 'install' && !removed) {
        removed = true
        await removeAgentPlugin(w.setup, 'codex')
        await removeAgentPlugin(w.setup, 'claude')
      }
      return undefined
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls.filter((call) => call.startsWith('codex plugin') && !call.includes('remove')), [], 'Codex was not installed after its Remove')
    assert.deepEqual([stored(w).codex?.status, stored(w).codex?.removedByOwner], ['removed', true])
    assert.deepEqual([stored(w).claude?.status, stored(w).claude?.removedByOwner], ['removed', true], "the run's own record does not go over the Remove")
    assert.equal(stored(w).antigravity?.status, 'installed', 'the other tools go on')
  })
})

describe('agent plugins: the view', () => {
  it('lists every agent tool, also before anything was looked at', () => {
    const view = agentPluginsView({ state: {}, tree: null, problem: '', autoInstall: true, stateDir: '/s', available: true })
    assert.deepEqual(view.agents.map((a) => [a.id, a.label, a.status, a.stale]), [
      ['claude', 'Claude Code', 'unknown', false],
      ['codex', 'Codex', 'unknown', false],
      ['antigravity', 'Antigravity', 'unknown', false],
      ['qwen-code', 'Qwen Code', 'unknown', false],
      ['hermes', 'Hermes', 'unknown', false],
      ['cursor', 'Cursor', 'unknown', false],
      ['opencode', 'opencode', 'unknown', false]
    ])
    assert.equal(view.stableDir, path.join('/s', 'agent-plugin'))
  })

  it('carries what was stored and is not out of date with the same tree', async () => {
    const w = world({ found: ['claude'], mcp: true })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual([view.hasTools, view.autoInstall, view.available], [true, true, true])
    assert.match(view.pluginVersion, /^0\.1\.0-t[0-9a-f]{12}$/)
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

  it('ends everything the program started at the time limit, not only the program', { skip: process.platform === 'win32' }, async () => {
    const dir = tempDir()
    const pidFile = path.join(dir, 'helper.pid')
    const helper = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "ignore" }); setInterval(() => {}, 1000)`
    const res = await runProcess(process.execPath, ['-e', script], { timeoutMs: 1500, cwd: dir })
    assert.equal(res.timedOut, true)
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    assert.ok(pid > 1)
    const alive = (): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    for (let i = 0; i < 50 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 100))
    const left = alive()
    if (left) process.kill(pid, 'SIGKILL')
    assert.equal(left, false, 'the helper is gone too')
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

describe('agent plugins: the PATH the agent tools are found on and run with', () => {
  const fakeTool = (dir: string, name: string): string => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    return file
  }

  it('looks only in absolute folders that exist, and gives the program no other', { skip: process.platform === 'win32' }, async () => {
    const bin = fs.realpathSync(tempDir())
    const cwd = fs.realpathSync(tempDir())
    const tool = fakeTool(bin, 'codex')
    fakeTool(cwd, 'agy')
    const gone = path.join(bin, 'gone')
    const io = nodeAgentPluginIo({ PATH: ['', '.', 'relative/bin', gone, bin, ''].join(path.delimiter), HOME: cwd })
    assert.equal(io.which('codex'), tool)
    assert.equal(io.which('agy'), null, 'the current folder is not on the PATH')
    const res = await io.run(process.execPath, ['-e', 'process.stdout.write(process.env.PATH)'], { timeoutMs: 20_000, cwd })
    assert.deepEqual([res.code, res.stdout], [0, bin])
  })

  it('finds nothing and runs nothing when PATH has no folder to trust', { skip: process.platform === 'win32' }, async () => {
    const cwd = tempDir()
    fakeTool(cwd, 'agy')
    const marker = path.join(cwd, 'ran')
    const io = nodeAgentPluginIo({ PATH: ['.', '', 'bin'].join(path.delimiter) })
    assert.equal(io.which('agy'), null)
    const res = await io.run(process.execPath, ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`], { timeoutMs: 20_000, cwd })
    assert.equal(res.code, null)
    assert.match(res.error ?? '', /^PATH has no folder an agent tool may take programs from/)
    assert.equal(fs.existsSync(marker), false)
  })

  it("reads each tool's record under the folders its environment names", () => {
    const home = tempDir()
    const codexHome = path.join(home, 'codex-home')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[plugins."mentat@mentat"]\nenabled = true\n')
    const io = nodeAgentPluginIo({ PATH: home, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: path.join(home, 'none') })
    assert.deepEqual(io.pluginRecord('codex'), { state: 'present', path: path.join(codexHome, 'config.toml') })
    // The allow rule is looked for in the same configuration the tools will read.
    assert.deepEqual(io.allowRule?.place, { env: { PATH: home, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: path.join(home, 'none') }, home })
    assert.equal(io.allowRule?.files, nodeSettingsFiles)
    assert.deepEqual(io.pluginRecord('claude'), { state: 'absent', path: path.join(home, 'none', 'plugins', 'installed_plugins.json') })
    // Antigravity has no variable of its own: it follows the home folder of the environment it runs in.
    assert.deepEqual(io.pluginRecord('antigravity'), { state: 'absent', path: path.join(home, '.gemini', 'config', 'plugins', 'mentat') })
  })
})

describe('agent plugins: the allow rule for headless reviews', () => {
  const CODEX_CONFIG = '[marketplaces.mentat]\nsource_type = "local"\n\n[plugins."mentat@mentat"]\nenabled = true\n'
  const CODEX_RULE = `\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n`
  const AGY_SETTINGS = '{\n  "model": "Gemini (Medium)"\n}\n'
  const codexFile = (w: World): string => path.join(w.home, '.codex', 'config.toml')
  const agyFile = (w: World): string => path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json')
  const claudeFile = (w: World): string => path.join(w.home, '.claude', 'settings.json')
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const readText = (file: string): string => fs.readFileSync(file, 'utf8')
  /** A world whose tools have settings files, as after their own install commands, and a real file view on them. */
  const ruleWorld = (options: { mcp?: boolean } = {}): World => {
    const w = world({ mcp: options.mcp ?? true })
    write(codexFile(w), CODEX_CONFIG)
    write(agyFile(w), AGY_SETTINGS)
    write(claudeFile(w), '{}\n')
    w.setup.io.allowRule = { files: nodeSettingsFiles, place: { env: {}, home: w.home } }
    return w
  }
  const agyAllows = (w: World): boolean => (JSON.parse(readText(agyFile(w))).permissions?.allow ?? []).includes(ANTIGRAVITY_RULE)

  it('is written for Codex and Antigravity after their install, and never for Claude Code', async () => {
    const w = ruleWorld()
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    assert.equal(agyAllows(w), true)
    assert.equal(readText(claudeFile(w)), '{}\n')
    assert.deepEqual(out.state.codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
    assert.deepEqual(out.state.antigravity?.headless, { allowed: true, detail: '', wrote: [{ file: agyFile(w), made: ['permissions', 'allow'] }] })
    assert.equal(out.state.claude?.headless, undefined)
    assert.deepEqual(stored(w).codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual(view.agents.map((a) => [a.id, a.headless, a.headlessDetail]), [['claude', '', ''], ['codex', 'allowed', ''], ['antigravity', 'allowed', ''], ['qwen-code', '', ''], ['hermes', '', ''], ['cursor', '', ''], ['opencode', '', '']])
  })

  it('is written by the owner\'s Install, and not when the install failed', async () => {
    const w = ruleWorld()
    w.answer.fn = (executable) => (executable === BIN.codex ? fail('no') : undefined)
    assert.equal((await installAgentPlugin(w.setup, 'codex')).state.codex?.status, 'failed')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    w.answer.fn = () => undefined
    const out = await installAgentPlugin(w.setup, 'codex')
    assert.deepEqual(out.state.codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    assert.equal(agyAllows(w), false)
  })

  it('a start that has no command to run writes nothing while the rule is there, and puts it back when it was deleted', async () => {
    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const before = fs.statSync(codexFile(w)).ino
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(fs.statSync(codexFile(w)).ino, before)
    write(codexFile(w), CODEX_CONFIG)
    write(agyFile(w), AGY_SETTINGS)
    // With the setting off nothing is kept current, the rule included.
    await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    assert.equal(agyAllows(w), true)
    assert.deepEqual(out.state.codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
  })

  it('is taken out by the owner\'s Remove, and stays out', async () => {
    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const codex = await removeAgentPlugin(w.setup, 'codex')
    const agy = await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    assert.deepEqual(codex.state.codex?.headless, { allowed: false, detail: '' })
    assert.deepEqual(agy.state.antigravity?.headless, { allowed: false, detail: '' })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    assert.equal(agyAllows(w), false)
  })

  it('a settings file that cannot be understood is left as it is, is a problem on that tool only, and stops no other', async () => {
    const w = ruleWorld()
    write(agyFile(w), '{ not json')
    write(codexFile(w), `${CODEX_CONFIG}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`)
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(readText(agyFile(w)), '{ not json')
    assert.equal(readText(codexFile(w)), `${CODEX_CONFIG}\n${CODEX_RULE_TABLE}\napproval_mode = "prompt"\n`)
    for (const id of ['claude', 'codex', 'antigravity'] as const) assert.equal(out.state[id]?.status, 'installed', id)
    assert.equal(out.state.antigravity?.headless?.allowed, 'unknown')
    assert.match(out.state.antigravity?.headless?.detail ?? '', /^Mentat cannot tell whether headless Antigravity sessions may start a review: ~\/\.gemini\/antigravity-cli\/settings\.json is not JSON/)
    assert.ok(!out.state.antigravity?.headless?.detail.includes(w.home))
    assert.match(out.state.codex?.headless?.detail ?? '', /another setting for review_work/)
    assert.equal(out.state.antigravity?.detail, '')
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.equal(view.agents[2].headless, 'unknown')
    assert.match(view.agents[2].headlessDetail, /is not JSON/)
  })

  it('is not written for a plugin without the review tools, for a tool whose record does not show the plugin, or by a worker that is stopping', async () => {
    const skills = ruleWorld({ mcp: false })
    const out = await syncAgentPlugins(skills.setup, { autoInstall: true })
    assert.equal(readText(codexFile(skills)), CODEX_CONFIG)
    assert.equal(out.state.codex?.headless, undefined)

    const gone = ruleWorld()
    gone.records.antigravity = { state: 'absent', path: recordPath(gone.home, 'antigravity') }
    const seen = await syncAgentPlugins(gone.setup, { autoInstall: true })
    assert.equal(readText(agyFile(gone)), AGY_SETTINGS)
    assert.deepEqual(seen.state.antigravity?.headless, { allowed: false, detail: '' })

    const stopping = ruleWorld()
    await syncAgentPlugins(stopping.setup, { autoInstall: true })
    write(codexFile(stopping), CODEX_CONFIG)
    stopping.stop.now = true
    await syncAgentPlugins(stopping.setup, { autoInstall: true })
    await removeAgentPlugin(stopping.setup, 'antigravity')
    assert.equal(readText(codexFile(stopping)), CODEX_CONFIG)
    assert.equal(agyAllows(stopping), true)
  })

  it('is not put back for a tool the owner removed while the run was under way', async () => {
    const w = ruleWorld()
    // Claude Code's install fails, so it is due again at the next start; the other two have this tree and no command due.
    w.answer.fn = (executable) => (executable === BIN.claude ? fail('no') : undefined)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(agyAllows(w), true)
    write(agyFile(w), AGY_SETTINGS)
    // While Claude Code's commands run, the owner presses Remove for Antigravity.
    w.answer.fn = () => {
      noteRemoveWish(w.setup, 'antigravity')
      return undefined
    }
    w.calls.length = 0
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.ok(w.calls.length > 0 && w.calls.every((call) => call.startsWith('claude ')), w.calls.join('; '))
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    assert.equal(stored(w).antigravity?.removedByOwner, true)
  })

  it('keeps what it recorded through the state file', async () => {
    const w = ruleWorld()
    write(agyFile(w), 'nope')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    const read = loadAgentPluginState(w.stateDir, nodeTreeFs)
    assert.equal(read.problem, '')
    assert.deepEqual(read.state.codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
    assert.equal(read.state.antigravity?.headless?.allowed, 'unknown')
    assert.match(read.state.antigravity?.headless?.detail ?? '', /is not JSON/)
    assert.equal(read.state.claude?.headless, undefined)
  })
})

describe('agent plugins, review round 1: the allow rule and who removed what', () => {
  const CODEX_CONFIG = '[marketplaces.mentat]\nsource_type = "local"\n\n[plugins."mentat@mentat"]\nenabled = true\n'
  const CODEX_RULE = `\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n`
  const AGY_SETTINGS = '{\n  "model": "Gemini (Medium)"\n}\n'
  const codexFile = (w: World): string => path.join(w.home, '.codex', 'config.toml')
  const agyFile = (w: World): string => path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json')
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const readText = (file: string): string => fs.readFileSync(file, 'utf8')
  const ruleWorld = (): World => {
    const w = world({ mcp: true })
    write(codexFile(w), CODEX_CONFIG)
    write(agyFile(w), AGY_SETTINGS)
    w.setup.io.allowRule = { files: nodeSettingsFiles, place: { env: {}, home: w.home } }
    return w
  }
  const agyAllows = (w: World): boolean => (JSON.parse(readText(agyFile(w))).permissions?.allow ?? []).includes(ANTIGRAVITY_RULE)

  it("the owner's Install after a Remove writes the rule, with the setting off too", async () => {
    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: false })
    await installAgentPlugin(w.setup, 'codex')
    await removeAgentPlugin(w.setup, 'codex')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    assert.equal(stored(w).codex?.removedByOwner, true)
    const out = await installAgentPlugin(w.setup, 'codex')
    assert.equal(out.state.codex?.status, 'installed')
    assert.equal(out.state.codex?.removedByOwner, undefined)
    assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    assert.deepEqual(out.state.codex?.headless, { allowed: true, detail: '', wrote: [{ file: codexFile(w) }] })
  })

  it('a Remove pressed while that Install runs still wins: no rule is written', async () => {
    const w = ruleWorld()
    await installAgentPlugin(w.setup, 'antigravity')
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    w.answer.fn = () => {
      noteRemoveWish(w.setup, 'antigravity')
      return undefined
    }
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
  })

  it('a plugin taken out in the tool itself takes the rule with it, when a refresh is due and when none is', async () => {
    for (const refreshDue of [true, false]) {
      const w = ruleWorld()
      await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.equal(agyAllows(w), true)
      // agy plugin uninstall: the plugin is gone from the record it was seen in, the settings are as they were.
      w.records.antigravity = { state: 'absent', path: recordPath(w.home, 'antigravity') }
      if (refreshDue) put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
      const out = await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.equal(readText(agyFile(w)), AGY_SETTINGS, `refresh due: ${refreshDue}`)
      assert.deepEqual(out.state.antigravity?.headless, { allowed: false, detail: '' })
      if (refreshDue) assert.equal(out.state.antigravity?.removedByOwner, true)
      // Codex still has the plugin and keeps its rule.
      assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    }
  })

  it('Remove takes the rule out when the tool is gone from PATH', async () => {
    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    w.found.agy = null
    w.calls.length = 0
    const out = await removeAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual(w.calls, [])
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    assert.deepEqual(out.state.antigravity?.headless, { allowed: false, detail: '' })
    assert.equal(out.state.antigravity?.removedByOwner, true)
  })

  it("a rule the owner had before Mentat stays through Remove, and Mentat's goes although an install failed in between", async () => {
    // Antigravity's uninstall leaves its settings alone, so here the guarantee is Mentat's to keep.
    const own = ruleWorld()
    const ownSettings = `{\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    write(agyFile(own), ownSettings)
    const installed = await installAgentPlugin(own.setup, 'antigravity')
    assert.deepEqual(installed.state.antigravity?.headless, { allowed: true, detail: '' })
    await removeAgentPlugin(own.setup, 'antigravity')
    assert.equal(readText(agyFile(own)), ownSettings)

    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: true })
    put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    w.answer.fn = (executable) => (executable === BIN.codex ? fail('no') : undefined)
    const failedRun = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(failedRun.state.codex?.status, 'failed')
    // What Mentat wrote is still known as Mentat's.
    assert.deepEqual(stored(w).codex?.headless?.wrote, [{ file: codexFile(w) }])
    w.answer.fn = () => undefined
    await removeAgentPlugin(w.setup, 'codex')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
  })

  it("a tool's record that cannot be read is said, scrubbed, and nothing is written or called allowed", async () => {
    const w = ruleWorld()
    w.records.codex = { state: 'unreadable', path: path.join(w.home, 'tool-config', 'codex'), reason: `EACCES: ${w.home}/secret` }
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
    assert.equal(out.state.codex?.headless?.allowed, 'unknown')
    assert.match(out.state.codex?.headless?.detail ?? '', /Mentat cannot tell whether headless Codex sessions may start a review/)
    assert.ok(!out.state.codex?.headless?.detail.includes(w.home))
  })
})

describe('agent plugins, review round 2: Mentat does not lose track of the rule it wrote', () => {
  const CODEX_CONFIG = '[marketplaces.mentat]\nsource_type = "local"\n\n[plugins."mentat@mentat"]\nenabled = true\n'
  const CODEX_RULE = `\n${CODEX_RULE_TABLE}\n${CODEX_RULE_LINE}\n`
  const AGY_SETTINGS = '{\n  "model": "Gemini (Medium)"\n}\n'
  const codexFile = (w: World): string => path.join(w.home, '.codex', 'config.toml')
  const agyFile = (w: World): string => path.join(w.home, '.gemini', 'antigravity-cli', 'settings.json')
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const readText = (file: string): string => fs.readFileSync(file, 'utf8')
  const ruleWorld = (): World => {
    const w = world({ mcp: true })
    write(codexFile(w), CODEX_CONFIG)
    write(agyFile(w), AGY_SETTINGS)
    w.setup.io.allowRule = { files: { ...nodeSettingsFiles }, place: { env: {}, home: w.home } }
    return w
  }
  const agyAllows = (w: World): boolean => (JSON.parse(readText(agyFile(w))).permissions?.allow ?? []).includes(ANTIGRAVITY_RULE)
  const AGY_MADE = ['permissions', 'allow']
  /** What `codex plugin remove` does to config.toml (Codex 0.180.0): the plugin's table goes, with every table under it. */
  const codexRemovesPlugin = (w: World) => (executable: string, args: string[]): undefined => {
    if (executable !== BIN.codex || args[0] !== 'plugin' || args[1] !== 'remove') return undefined
    const kept: string[] = []
    let inPlugin = false
    for (const line of readText(codexFile(w)).split('\n')) {
      if (line.startsWith('[')) inPlugin = line.startsWith('[plugins."mentat@mentat"')
      if (!inPlugin) kept.push(line)
    }
    write(codexFile(w), kept.join('\n').replace(/\n+$/, '\n'))
    return undefined
  }

  it('a stop before the settings file is written leaves an intent, which the next start drops', async () => {
    const w = ruleWorld()
    const realWrite = w.setup.io.fs.write
    w.setup.io.fs = { ...w.setup.io.fs }
    w.setup.io.allowRule!.files.replace = () => {
      // The worker dies here: nothing after this is read or stored.
      w.stop.now = true
      w.setup.io.fs.write = w.setup.io.allowRule!.files.read = () => {
        throw new Error('killed')
      }
      throw new Error('killed')
    }
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE, pending: true }])
    // The next start, with nothing to keep current: the intent is settled against the file and goes.
    w.stop.now = false
    w.setup.io.fs.write = realWrite
    w.setup.io.allowRule!.files = { ...nodeSettingsFiles }
    await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.equal(stored(w).antigravity?.headless?.wrote, undefined)
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
  })

  it('a write that failed is no intent: the rule the owner then adds by hand stays through a restart and Remove', async () => {
    const w = ruleWorld()
    w.setup.io.allowRule!.files.replace = () => {
      throw new Error('EACCES: permission denied, open the temporary file')
    }
    const failed = await installAgentPlugin(w.setup, 'antigravity')
    assert.match(failed.state.antigravity?.headless?.detail ?? '', /EACCES/)
    assert.equal(stored(w).antigravity?.headless?.wrote, undefined)
    // The owner adds the rule as the row says.
    const byHand = `{\n  "model": "Gemini (Medium)",\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    write(agyFile(w), byHand)
    w.setup.io.allowRule!.files.replace = nodeSettingsFiles.replace
    const seen = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(seen.state.antigravity?.headless, { allowed: true, detail: '' })
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), byHand)
  })

  it('an intent that could not be taken back is stored as unsure: the rule the owner adds stays through a restart and Remove', async () => {
    const w = ruleWorld()
    const realWrite = w.setup.io.fs.write
    w.setup.io.fs = { ...w.setup.io.fs }
    w.setup.io.allowRule!.files.replace = () => {
      // The settings write fails, and so does the next write of Mentat's record: the one that takes the intent back.
      w.setup.io.fs.write = () => {
        w.setup.io.fs.write = realWrite
        throw new Error('ENOSPC: no space left on device')
      }
      throw new Error('EACCES: permission denied')
    }
    const failed = await installAgentPlugin(w.setup, 'antigravity')
    assert.doesNotMatch(failed.state.antigravity?.headless?.detail ?? '', /To allow it yourself/)
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE, pending: true, unsure: true }])
    const byHand = `{\n  "model": "Gemini (Medium)",\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    write(agyFile(w), byHand)
    w.setup.io.allowRule = { files: { ...nodeSettingsFiles }, place: { env: {}, home: w.home } }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), byHand)
  })

  it('an intent neither taken back nor stored as unsure is stored so by the next settle of the same worker, and holds through a restart', async () => {
    const w = ruleWorld()
    const realWrite = w.setup.io.fs.write
    w.setup.io.fs = { ...w.setup.io.fs }
    w.setup.io.allowRule!.files.replace = () => {
      // The settings write fails, and from here no write of Mentat's record goes through: not the take-back, not the last one.
      w.setup.io.fs.write = () => {
        throw new Error('ENOSPC: no space left on device')
      }
      throw new Error('EACCES: permission denied')
    }
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE, pending: true }])
    // Writes work again, and the owner adds the rule by hand.
    w.setup.io.fs.write = realWrite
    w.setup.io.allowRule!.files.replace = nodeSettingsFiles.replace
    const byHand = `{\n  "model": "Gemini (Medium)",\n  "permissions": {\n    "allow": [\n      "${ANTIGRAVITY_RULE}"\n    ]\n  }\n}\n`
    write(agyFile(w), byHand)
    await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE, pending: true, unsure: true }])
    // A new worker knows only what is stored.
    w.setup.io.allowRule = { files: { ...nodeSettingsFiles }, place: { env: {}, home: w.home } }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), byHand)
  })

  it('the row names a file kept beside the settings so that it can be found', async () => {
    const w = ruleWorld()
    const kept = path.join(path.dirname(agyFile(w)), '.settings.json.mentat-0b1c2d3e-0000-4000-8000-123456789abc.bak')
    w.setup.io.allowRule!.files.replace = (file, data, how) => {
      nodeSettingsFiles.replace(file, data, how)
      throw new SettingsReplaceError(`the look at what was replaced failed (${'EIO '.repeat(200)})`, kept)
    }
    const out = await installAgentPlugin(w.setup, 'antigravity')
    const headless = stored(w).antigravity?.headless
    assert.equal(headless?.allowed, true)
    assert.deepEqual(headless?.wrote, [{ file: agyFile(w), made: AGY_MADE }])
    assert.ok(headless?.detail.includes('~/.gemini/antigravity-cli/.settings.json.mentat-0b1c2d3e-0000-4000-8000-123456789abc.bak'), headless?.detail)
    assert.equal(out.state.antigravity?.headless?.detail, headless?.detail)
  })

  it('a stop between the settings write and the state write still leaves the rule known as Mentat\'s', async () => {
    const w = ruleWorld()
    const realWrite = w.setup.io.fs.write
    w.setup.io.fs = { ...w.setup.io.fs }
    w.setup.io.allowRule!.files.replace = (file, data, how) => {
      nodeSettingsFiles.replace(file, data, how)
      // The worker dies here: no state write succeeds any more.
      w.stop.now = true
      w.setup.io.fs.write = () => {
        throw new Error('killed')
      }
    }
    await installAgentPlugin(w.setup, 'antigravity')
    assert.equal(agyAllows(w), true)
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE, pending: true }])
    // The next start: the rule is in the file, so it is Mentat's, and Remove takes it out.
    w.stop.now = false
    w.setup.io.fs.write = realWrite
    w.setup.io.allowRule!.files.replace = nodeSettingsFiles.replace
    await syncAgentPlugins(w.setup, { autoInstall: false })
    assert.deepEqual(stored(w).antigravity?.headless?.wrote, [{ file: agyFile(w), made: AGY_MADE }])
    await removeAgentPlugin(w.setup, 'antigravity')
    assert.equal(readText(agyFile(w)), AGY_SETTINGS)
    assert.equal(stored(w).antigravity?.headless?.wrote, undefined)
  })

  it('a run that is not interrupted confirms what it wrote', async () => {
    const w = ruleWorld()
    await installAgentPlugin(w.setup, 'antigravity')
    assert.deepEqual(stored(w).antigravity?.headless, { allowed: true, detail: '', wrote: [{ file: agyFile(w), made: AGY_MADE }] })
  })

  it('a Remove pressed later in the run that wrote the rule does not make the rule the owner\'s', async () => {
    const w = ruleWorld()
    // Codex gets the plugin and the rule; while Antigravity's command runs, the owner presses Remove for Codex.
    w.answer.fn = (executable) => {
      if (executable === BIN.agy) noteRemoveWish(w.setup, 'codex')
      return undefined
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
    assert.equal(stored(w).codex?.removedByOwner, true)
    assert.deepEqual(stored(w).codex?.headless?.wrote, [{ file: codexFile(w) }])
    w.answer.fn = () => undefined
    await removeAgentPlugin(w.setup, 'codex')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
  })

  it('with another configuration folder, Remove leaves that account\'s own rule and says where Mentat\'s may remain', async () => {
    const w = ruleWorld()
    await installAgentPlugin(w.setup, 'codex')
    const first = codexFile(w)
    assert.equal(readText(first), CODEX_CONFIG + CODEX_RULE)
    // The same state folder, another account: its config.toml has the same rule, written by its owner.
    const other = path.join(w.home, 'accounts', 'b')
    write(path.join(other, 'config.toml'), CODEX_CONFIG + CODEX_RULE)
    w.setup.io.allowRule!.place = { env: { CODEX_HOME: other }, home: w.home }
    const seen = await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(seen.state.codex?.headless?.wrote, [{ file: first }])
    w.found.codex = null
    const out = await removeAgentPlugin(w.setup, 'codex')
    assert.equal(readText(path.join(other, 'config.toml')), CODEX_CONFIG + CODEX_RULE)
    assert.equal(readText(first), CODEX_CONFIG + CODEX_RULE)
    assert.deepEqual(out.state.codex?.headless?.wrote, [{ file: first }])
    assert.match(out.state.codex?.headless?.detail ?? '', /A rule Mentat wrote may remain in ~\/\.codex\/config\.toml/)
  })

  it('a Remove pressed during the owner\'s Install is still stored when the Install ends, and the next start honours it', async () => {
    for (const fails of [false, true]) {
      const w = ruleWorld()
      w.answer.fn = (executable) => {
        noteRemoveWish(w.setup, 'antigravity')
        return fails && executable === BIN.agy ? fail('no') : undefined
      }
      const out = await installAgentPlugin(w.setup, 'antigravity')
      assert.equal(out.state.antigravity?.removedByOwner, true, `install failed: ${fails}`)
      assert.equal(stored(w).antigravity?.removedByOwner, true)
      // The worker ends before the queued Remove runs. The next start leaves the tool alone and writes no rule.
      w.answer.fn = () => undefined
      w.calls.length = 0
      await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.deepEqual(w.calls.filter((call) => call.startsWith('agy ')), [])
      assert.equal(readText(agyFile(w)), AGY_SETTINGS)
      assert.equal(stored(w).antigravity?.removedByOwner, true)
    }
  })

  it('writes no rule when Mentat\'s own record cannot be read at that moment', async () => {
    const w = ruleWorld()
    await syncAgentPlugins(w.setup, { autoInstall: false })
    const stateFile = path.join(w.stateDir, AGENT_PLUGIN_STATE_FILE)
    w.answer.fn = () => {
      fs.writeFileSync(stateFile, '{ not the record')
      return undefined
    }
    await installAgentPlugin(w.setup, 'codex')
    assert.equal(readText(codexFile(w)), CODEX_CONFIG)
  })

  it('a refresh held back for a switched-off or unreadable plugin no longer says headless sessions may start a review', async () => {
    const cases: Array<[ToolRecord, boolean | 'unknown']> = [
      [{ state: 'disabled', path: 'x' }, false],
      [{ state: 'unreadable', path: 'x', reason: 'EACCES' }, 'unknown']
    ]
    for (const [record, allowed] of cases) {
      const w = ruleWorld()
      await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.equal(stored(w).codex?.headless?.allowed, true)
      w.records.codex = { ...record, path: recordPath(w.home, 'codex') }
      put(w.sourceDir, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
      w.calls.length = 0
      const out = await syncAgentPlugins(w.setup, { autoInstall: true })
      assert.deepEqual(w.calls.filter((call) => call.startsWith('codex ')), [])
      assert.equal(out.state.codex?.headless?.allowed, allowed, record.state)
      assert.deepEqual(out.state.codex?.headless?.wrote, [{ file: codexFile(w) }])
      assert.equal(readText(codexFile(w)), CODEX_CONFIG + CODEX_RULE)
      const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
      assert.equal(view.agents[1].headless, allowed === 'unknown' ? 'unknown' : 'not-allowed')
    }
  })

  it('Codex takes its plugin\'s whole table out on Remove: Mentat\'s rule and an approval the owner set go with it', async () => {
    const mine = ruleWorld()
    await installAgentPlugin(mine.setup, 'codex')
    mine.answer.fn = codexRemovesPlugin(mine)
    const out = await removeAgentPlugin(mine.setup, 'codex')
    assert.equal(readText(codexFile(mine)), '[marketplaces.mentat]\nsource_type = "local"\n')
    assert.deepEqual(out.state.codex?.headless, { allowed: false, detail: '' })

    const own = ruleWorld()
    write(codexFile(own), CODEX_CONFIG + CODEX_RULE)
    await installAgentPlugin(own.setup, 'codex')
    assert.equal(stored(own).codex?.headless?.wrote, undefined)
    own.answer.fn = codexRemovesPlugin(own)
    await removeAgentPlugin(own.setup, 'codex')
    // Codex's own doing, not Mentat's: the card says so before the second press.
    assert.equal(readText(codexFile(own)), '[marketplaces.mentat]\nsource_type = "local"\n')

    // With Codex gone from PATH no command runs, and the owner's rule stays.
    const offPath = ruleWorld()
    write(codexFile(offPath), CODEX_CONFIG + CODEX_RULE)
    await installAgentPlugin(offPath.setup, 'codex')
    offPath.found.codex = null
    await removeAgentPlugin(offPath.setup, 'codex')
    assert.equal(readText(codexFile(offPath)), CODEX_CONFIG + CODEX_RULE)
  })
})

describe('agent plugins: one configuration folder for every part', { skip: process.platform === 'win32' }, () => {
  it('gives the commands, the record, the allow rule and the link the same QWEN_HOME and HERMES_HOME', async () => {
    const home = tempDir()
    const env = { PATH: path.dirname(process.execPath), HOME: home, QWEN_HOME: path.join(home, 'q'), HERMES_HOME: path.join(home, 'h') }
    const io = nodeAgentPluginIo(env, process.platform)
    // What a tool started by Mentat sees: `trustedEnvironment` changes PATH and nothing else.
    const seen = await io.run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify([process.env.QWEN_HOME, process.env.HERMES_HOME, process.env.HOME]))'], { timeoutMs: 20_000, cwd: home })
    assert.deepEqual(JSON.parse(seen.stdout), [env.QWEN_HOME, env.HERMES_HOME, home])
    assert.equal(io.pluginRecord('qwen-code').path, path.join(env.QWEN_HOME, 'extensions', 'mentat', '.qwen-extension-install.json'))
    assert.equal(io.pluginRecord('hermes').path, path.join(env.HERMES_HOME, 'config.yaml'))
    assert.equal(io.allowRule?.place.env.QWEN_HOME, env.QWEN_HOME)
    assert.equal(io.links?.place.env.HERMES_HOME, env.HERMES_HOME)
    assert.equal(io.links?.place.home, home)
  })
})

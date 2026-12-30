/**
 * The installer for Qwen Code and Hermes: what start-up, Install and Remove run for each, what is
 * recorded, and what is left alone. No test here starts an agent tool: the process runner is a
 * fake that answers in the words Qwen Code 0.35.0 and Hermes Agent 0.22.5 printed in throwaway
 * configurations (`docs/agent-plugins.md`). Files are real ones in a temporary folder.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { nodeTreeFs } from './agent-plugin-copy'
import { installAgentPlugin, readAgentPluginState, removeAgentPlugin, stableCopyDir, syncAgentPlugins, type AgentPluginAgentId, type AgentPluginSetup, type RunResult } from './agent-plugins'
import { QWEN_RULE, nodeSettingsFiles } from './agent-plugin-allow-rule'
import { readToolRecord, type ToolRecord } from './agent-plugin-records'
import { nodeLinkFs } from './agent-plugin-skill-link'
import { agentPluginsView } from './agent-plugins-view'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0)
const BIN: Record<string, string> = { qwen: '/opt/bin/qwen', hermes: '/opt/bin/hermes' }
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false })
const fail = (stderr: string, code = 1): RunResult => ({ code, stdout: '', stderr, timedOut: false })

function goodAnswer(executable: string, args: string[]): RunResult {
  if (executable === BIN.qwen) return args[1] === 'install' ? ok('Extension "mentat" installed successfully and enabled.\n') : ok('Extension "mentat" successfully uninstalled.\n')
  if (args[0] === 'config') return ok(`✓ Set ${args[2]} = ${args[3]} in /h/config.yaml\n`)
  return ok("  ✓ Removed 'mentat' from config\n")
}

interface World {
  setup: AgentPluginSetup
  calls: string[]
  stateDir: string
  home: string
  qwenHome: string
  hermesHome: string
  mcpCliPath: string
  answer: { fn: (executable: string, args: string[]) => RunResult | undefined }
  records: Partial<Record<AgentPluginAgentId, ToolRecord>>
  stop: { now: boolean }
}

function world(options: { found?: string[]; mcp?: boolean; links?: boolean; realRecords?: boolean } = {}): World {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-more-tools-'))
  tempDirs.push(home)
  const stateDir = path.join(home, 'state')
  const sourceDir = path.join(home, 'plugin', 'agent-plugin')
  const qwenHome = path.join(home, 'qwen-home')
  const hermesHome = path.join(home, 'hermes-home')
  fs.mkdirSync(path.join(sourceDir, 'mentat', 'skills', 'tdd'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  // Hermes makes its skills folder at its first command; here it is there from the start.
  fs.mkdirSync(path.join(hermesHome, 'skills'), { recursive: true })
  fs.mkdirSync(qwenHome, { recursive: true })
  const mcpCliPath = path.join(home, 'plugin', 'src', 'pr-review-mcp-cli.ts')
  if (options.mcp !== false) {
    fs.mkdirSync(path.dirname(mcpCliPath), { recursive: true })
    fs.writeFileSync(mcpCliPath, '// server\n')
  }
  const calls: string[] = []
  const answer: World['answer'] = { fn: () => undefined }
  const found: Record<string, string | null> = Object.fromEntries((options.found ?? ['qwen', 'hermes']).map((name) => [name, BIN[name]]))
  const records: World['records'] = {}
  const stop = { now: false }
  const place = { env: { QWEN_HOME: qwenHome, HERMES_HOME: hermesHome }, home }
  const setup: AgentPluginSetup = {
    sourceDir,
    stateDir,
    mcpCliPath,
    stopped: () => stop.now,
    io: {
      pluginRecord: (id) => records[id] ?? (options.realRecords ? readToolRecord(id, place) : { state: 'present', path: path.join(home, 'tool-config', id) }),
      fs: nodeTreeFs,
      which: (command) => found[command] ?? null,
      run: async (executable, args) => {
        calls.push(`${path.basename(executable)} ${args.join(' ')}`)
        return answer.fn(executable, args) ?? goodAnswer(executable, args)
      },
      allowRule: { files: nodeSettingsFiles, place },
      ...(options.links === false ? {} : { links: { fs: nodeLinkFs, place } }),
      now: () => NOW,
      home
    }
  }
  return { setup, calls, stateDir, home, qwenHome, hermesHome, mcpCliPath, answer, records, stop }
}

const stored = (w: World) => readAgentPluginState(w.stateDir, nodeTreeFs)
const linkOf = (w: World): string => path.join(w.hermesHome, 'skills', 'mentat')
const linked = (w: World): string | null => (fs.lstatSync(linkOf(w), { throwIfNoEntry: false })?.isSymbolicLink() ? fs.readlinkSync(linkOf(w)) : null)
const skillsOfCopy = (w: World): string => path.join(stableCopyDir(w.stateDir), 'mentat', 'skills')
const QWEN_SETTINGS = '{\n  "$version": 3\n}'

describe('agent plugins: Qwen Code', () => {
  it('gets the plugin at start-up as an extension of the copy, with consent', async () => {
    const w = world({ found: ['qwen'] })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    const copy = path.join(stableCopyDir(w.stateDir), 'mentat')
    assert.deepEqual(w.calls, ['qwen extensions uninstall mentat', `qwen extensions install ${copy} --consent`])
    assert.deepEqual(out.ran, w.calls)
    const record = stored(w)['qwen-code']!
    assert.deepEqual([record.status, record.found, record.hasTools, record.detail], ['installed', true, true, ''])
    assert.equal(record.toolRecord, path.join(w.home, 'tool-config', 'qwen-code'))
    assert.equal(stored(w).hermes?.status, 'not-found')
    // The same tree again: no command at all.
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2)
  })

  it('counts a first install where nothing is to take out, and no install that only asked', async () => {
    const w = world({ found: ['qwen'] })
    w.answer.fn = (_exe, args) => (args[1] === 'uninstall' ? fail('Extension not found. Use uninstall --slot to target another installed version.') : undefined)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(stored(w)['qwen-code']?.status, 'installed')
    w.answer.fn = (_exe, args) => (args[1] === 'install' ? ok('Do you want to continue? [Y/n]: \n') : undefined)
    await installAgentPlugin(w.setup, 'qwen-code')
    const record = stored(w)['qwen-code']!
    assert.equal(record.status, 'failed')
    assert.match(record.detail, /qwen extensions install .* --consent gave an answer Mentat cannot read/)
    assert.equal(record.toolRecord, path.join(w.home, 'tool-config', 'qwen-code'), 'where the extension was seen stays known')
  })

  it('writes the allow rule for review_work into settings.json and takes it out with the extension', async () => {
    const w = world({ found: ['qwen'] })
    const settings = path.join(w.qwenHome, 'settings.json')
    fs.writeFileSync(settings, QWEN_SETTINGS)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).permissions, { allow: [QWEN_RULE] })
    assert.deepEqual(stored(w)['qwen-code']?.headless, { allowed: true, detail: '', wrote: [{ file: settings, made: ['permissions', 'allow'] }] })
    w.calls.length = 0
    const out = await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(w.calls, ['qwen extensions uninstall mentat'])
    assert.deepEqual(out.ran, w.calls)
    assert.equal(fs.readFileSync(settings, 'utf8'), QWEN_SETTINGS)
    const record = stored(w)['qwen-code']!
    assert.deepEqual([record.status, record.removedByOwner, record.detail], ['removed', true, ''])
    // It stays out at the next start.
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 1)
  })

  it('is not brought up to date while it is switched off, removed in Qwen Code or not readable there', async () => {
    const w = world({ found: ['qwen'], realRecords: true })
    const record = path.join(w.qwenHome, 'extensions', 'mentat', '.qwen-extension-install.json')
    fs.mkdirSync(path.dirname(record), { recursive: true })
    fs.writeFileSync(record, '{"source":"/x","type":"local"}')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w)['qwen-code']?.toolRecord, record)
    w.calls.length = 0
    // A new tree is due, and the owner switched the extension off: uninstall and install would switch it on again.
    fs.writeFileSync(path.join(w.home, 'plugin', 'agent-plugin', 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd 2\n')
    fs.writeFileSync(path.join(w.qwenHome, 'extensions', 'extension-enablement.json'), '{"mentat":{"overrides":["!/home/u/*"]}}')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.match(stored(w)['qwen-code']!.detail, /switched off in Qwen Code/)
    fs.writeFileSync(path.join(w.qwenHome, 'extensions', 'extension-enablement.json'), '{ cut')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.match(stored(w)['qwen-code']!.detail, /cannot be read/)
    // Uninstalled with Qwen Code's own command: it stays out.
    fs.rmSync(path.join(w.qwenHome, 'extensions'), { recursive: true })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w)['qwen-code']!.status, stored(w)['qwen-code']!.removedByOwner], ['removed', true])
  })
})

describe('agent plugins: Qwen Code, a refresh that failed half way', () => {
  it('does not take its own uninstall for the owner\'s removal: the next start installs again', async () => {
    const w = world({ found: ['qwen'], realRecords: true })
    const record = path.join(w.qwenHome, 'extensions', 'mentat', '.qwen-extension-install.json')
    const qwenDoes = (args: string[]): void => {
      if (args[1] === 'uninstall') fs.rmSync(path.dirname(record), { recursive: true, force: true })
      else {
        fs.mkdirSync(path.dirname(record), { recursive: true })
        fs.writeFileSync(record, '{"source":"/x","type":"local"}')
      }
    }
    w.answer.fn = (_exe, args) => {
      qwenDoes(args)
      return undefined
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w)['qwen-code']?.toolRecord, record)
    // A new tree: the uninstall goes through, the install after it fails.
    fs.writeFileSync(path.join(w.home, 'plugin', 'agent-plugin', 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd 2\n')
    w.answer.fn = (_exe, args) => {
      if (args[1] === 'install') return fail('ENOSPC: no space left on device')
      qwenDoes(args)
      return undefined
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.toolRecord], ['failed', undefined])
    w.calls.length = 0
    w.answer.fn = (_exe, args) => {
      qwenDoes(args)
      return undefined
    }
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2)
    const now = stored(w)['qwen-code']!
    assert.deepEqual([now.status, now.removedByOwner, now.toolRecord], ['installed', undefined, record])
  })

  it('keeps where the extension was seen when the failed run took nothing out', async () => {
    const w = world({ found: ['qwen'], realRecords: true })
    const record = path.join(w.qwenHome, 'extensions', 'mentat', '.qwen-extension-install.json')
    fs.mkdirSync(path.dirname(record), { recursive: true })
    fs.writeFileSync(record, '{"source":"/x","type":"local"}')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    fs.writeFileSync(path.join(w.home, 'plugin', 'agent-plugin', 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd 2\n')
    w.answer.fn = () => fail('node: not found', 127)
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.toolRecord], ['failed', record])
  })
})

describe('agent plugins: Hermes', () => {
  it('gets the MCP server by config set with the node arguments of the MCP entry, and the skills by a link', async () => {
    const w = world({ found: ['hermes'] })
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    const args = JSON.stringify(['--use-system-ca', w.mcpCliPath, '--config', path.join(w.stateDir, 'pr-review.json')])
    assert.deepEqual(w.calls, ['hermes config set mcp_servers.mentat.command node', `hermes config set mcp_servers.mentat.args ${args}`])
    assert.deepEqual(out.ran, ['hermes: link skills/mentat to the copy', ...w.calls])
    assert.equal(linked(w), skillsOfCopy(w))
    assert.equal(fs.readFileSync(path.join(linkOf(w), 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    const record = stored(w).hermes!
    assert.deepEqual([record.status, record.hasTools, record.detail, record.headless], ['installed', true, '', undefined])
    for (const call of w.calls) assert.doesNotMatch(call, /mcp add/)
  })

  it('without the review tools takes the server out and links the skills', async () => {
    const w = world({ found: ['hermes'], mcp: false })
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, ['hermes mcp remove mentat'])
    assert.equal(linked(w), skillsOfCopy(w))
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.hasTools], ['installed', false])
  })

  it('records a link that cannot be made as a failed install with the reason, and leaves what is in the way', async () => {
    const w = world({ found: ['hermes'] })
    fs.mkdirSync(linkOf(w))
    fs.writeFileSync(path.join(linkOf(w), 'mine.md'), 'mine')
    const out = await installAgentPlugin(w.setup, 'hermes')
    const record = stored(w).hermes!
    assert.equal(record.status, 'failed')
    assert.match(record.detail, /hermes: link skills\/mentat to the copy failed: .*is not a link Mentat made/)
    assert.doesNotMatch(record.detail, new RegExp(w.home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the home folder is taken out')
    assert.equal(out.problem, '')
    assert.equal(fs.readFileSync(path.join(linkOf(w), 'mine.md'), 'utf8'), 'mine')
    assert.deepEqual(w.calls, [], 'no command after a link that could not be made')
  })

  it('runs no command of a Hermes that never ran: it has no skills folder yet, and Mentat makes none', async () => {
    const w = world({ found: ['hermes'] })
    fs.rmSync(path.join(w.hermesHome, 'skills'), { recursive: true })
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /Hermes has no skills folder .* Start Hermes once/)
    assert.equal(fs.existsSync(path.join(w.hermesHome, 'skills')), false)
  })

  it('fails with a reason, and without a throw, where no link can be made at all', async () => {
    const w = world({ found: ['hermes'], links: false })
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /this Mentat cannot make links/)
    const thrower = world({ found: ['hermes'] })
    thrower.setup.io.links = { fs: { ...nodeLinkFs, isFolder: () => { throw new Error('EIO') } }, place: thrower.setup.io.links!.place }
    await installAgentPlugin(thrower.setup, 'hermes')
    assert.equal(stored(thrower).hermes?.status, 'failed')
    assert.match(stored(thrower).hermes!.detail, /EIO/)
  })

  it('does not take a config set that set nothing for an install', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (_exe, args) => (args[0] === 'config' ? ok('  Did you mean: mcp_servers?\n  (Use --force to skip this notice.)\n') : undefined)
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /hermes config set mcp_servers\.mentat\.command node gave an answer Mentat cannot read/)
    assert.equal(w.calls.length, 1)
  })

  it('removes the server with mcp remove and the link, and never a folder of the owner\'s', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    w.calls.length = 0
    const out = await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, ['hermes mcp remove mentat'])
    assert.deepEqual(out.ran, ['hermes mcp remove mentat', 'hermes: remove the link skills/mentat'])
    assert.equal(fs.lstatSync(linkOf(w), { throwIfNoEntry: false }), undefined)
    assert.equal(fs.existsSync(path.join(skillsOfCopy(w), 'tdd', 'SKILL.md')), true, 'the copy stays')
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.removedByOwner], ['removed', true])
    // The owner's own folder, and a link of the owner's that leads elsewhere, stay through a Remove.
    fs.mkdirSync(linkOf(w))
    await removeAgentPlugin(w.setup, 'hermes')
    assert.equal(fs.lstatSync(linkOf(w)).isDirectory(), true)
    fs.rmdirSync(linkOf(w))
    fs.symlinkSync(w.home, linkOf(w))
    await removeAgentPlugin(w.setup, 'hermes')
    assert.equal(linked(w), w.home)
    assert.equal(stored(w).hermes?.status, 'removed')
  })

  it('takes "not found" for removed, and a cancelled removal for a failure that keeps the link', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    w.answer.fn = () => ok("  Remove server 'mentat'? [Y/n]: \n  Cancelled.\n")
    await removeAgentPlugin(w.setup, 'hermes')
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /^Not removed: hermes mcp remove mentat gave an answer/)
    assert.equal(linked(w), skillsOfCopy(w))
    w.answer.fn = () => ok("  ✗ Server 'mentat' not found in config.\n")
    await removeAgentPlugin(w.setup, 'hermes')
    assert.equal(stored(w).hermes?.status, 'removed')
    assert.equal(linked(w), null)
  })

  it('sets the server again for a changed tree only while config.yaml still has it', async () => {
    const w = world({ found: ['hermes'], realRecords: true })
    const config = path.join(w.hermesHome, 'config.yaml')
    fs.writeFileSync(config, 'mcp_servers:\n  mentat:\n    command: node\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(stored(w).hermes?.toolRecord, config)
    w.calls.length = 0
    fs.writeFileSync(path.join(w.home, 'plugin', 'agent-plugin', 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd 2\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2, 'refreshed')
    // A form Mentat does not follow: nothing runs, and it is not taken for removed.
    fs.writeFileSync(path.join(w.home, 'plugin', 'agent-plugin', 'mentat', 'skills', 'tdd', 'SKILL.md'), '# tdd 3\n')
    fs.writeFileSync(config, 'mcp_servers: {mentat: {command: node}}\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2)
    assert.equal(stored(w).hermes?.status, 'installed')
    assert.match(stored(w).hermes!.detail, /cannot be read/)
    // Taken out with Hermes' own command: it stays out.
    fs.writeFileSync(config, '_config_version: 52\n')
    await syncAgentPlugins(w.setup, { autoInstall: true })
    assert.equal(w.calls.length, 2)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.removedByOwner], ['removed', true])
  })

  it('makes and removes no link once Mentat is stopping', async () => {
    const w = world({ found: ['hermes'] })
    w.stop.now = true
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(linked(w), null)
    assert.deepEqual(w.calls, [])
    w.stop.now = false
    await installAgentPlugin(w.setup, 'hermes')
    w.answer.fn = () => {
      w.stop.now = true
      return undefined
    }
    await removeAgentPlugin(w.setup, 'hermes')
    assert.equal(linked(w), skillsOfCopy(w))
  })

  it('is shown as allowing headless reviews without a rule, when it has the review tools', async () => {
    const w = world()
    const out = await syncAgentPlugins(w.setup, { autoInstall: true })
    const view = agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
    assert.deepEqual(view.agents.map((a) => a.id), ['claude', 'codex', 'antigravity', 'qwen-code', 'hermes'])
    const hermes = view.agents.find((a) => a.id === 'hermes')!
    assert.deepEqual([hermes.label, hermes.status, hermes.headless, hermes.headlessByDefault, hermes.headlessDetail], ['Hermes', 'installed', 'allowed', true, ''])
    const qwen = view.agents.find((a) => a.id === 'qwen-code')!
    assert.deepEqual([qwen.label, qwen.status, qwen.headlessByDefault], ['Qwen Code', 'installed', false])
    const bare = world({ found: ['hermes'], mcp: false })
    const skillsOnly = await syncAgentPlugins(bare.setup, { autoInstall: true })
    const row = agentPluginsView({ state: skillsOnly.state, tree: skillsOnly.tree, problem: '', autoInstall: true, stateDir: bare.stateDir, available: true }).agents.find((a) => a.id === 'hermes')!
    assert.deepEqual([row.headless, row.headlessByDefault], ['', true])
  })
})

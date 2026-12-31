/**
 * Review round 1 for Qwen Code and Hermes: Mentat changes and removes only what is its own, a run
 * that is cut short or fails half way is not read as the owner's removal, and what a failed first
 * install made is taken back. The two tools are stand-ins that change real files in a temporary
 * folder the way Qwen Code 0.35.0 and Hermes Agent 0.22.5 did by hand (`docs/agent-plugins.md`);
 * no test starts an agent tool.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { nodeTreeFs } from './agent-plugin-copy'
import { installAgentPlugin, noteRemoveWish, readAgentPluginState, removeAgentPlugin, stableCopyDir, syncAgentPlugins, type AgentPluginSetup, type RunResult } from './agent-plugins'
import { nodeSettingsFiles } from './agent-plugin-allow-rule'
import { readToolRecord } from './agent-plugin-records'
import { nodeLinkFs } from './agent-plugin-skill-link'
import { spawnPlan } from './agent-plugins-node'
import { treeFingerprint } from './agent-plugin-fingerprint'
import { agentPluginsView } from './agent-plugins-view'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const BIN: Record<string, string> = { qwen: '/opt/bin/qwen', hermes: '/opt/bin/hermes' }
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false })
const fail = (stderr: string, code = 1): RunResult => ({ code, stdout: '', stderr, timedOut: false })
const cannotStart: RunResult = { code: null, stdout: '', stderr: '', timedOut: false, error: 'spawn ENOENT' }

interface World {
  setup: AgentPluginSetup
  calls: string[]
  stateDir: string
  home: string
  qwenRecord: string
  hermesConfig: string
  mcpCliPath: string
  skillFile: string
  /** What the stand-in tool does with a command. */
  tool(executable: string, args: string[]): RunResult
  /** Replace what a command answers; undefined lets the stand-in tool act. */
  answer: { fn: (executable: string, args: string[]) => RunResult | undefined }
  stop: { now: boolean }
}

type Server = { command?: string; args?: string[] }
const yamlOf = (server: Server | null, enabled = ''): string => {
  if (!server) return '_config_version: 52\n'
  const args = server.args ? `    args:\n${server.args.map((arg) => `      - ${arg}\n`).join('')}` : ''
  return `mcp_servers:\n  mentat:\n${args}${server.command ? `    command: ${server.command}\n` : ''}${enabled}_config_version: 52\n`
}

function world(options: { found?: string[]; mcp?: boolean; state?: string } = {}): World {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-ownership-'))
  tempDirs.push(home)
  const stateDir = path.join(home, options.state ?? 'state')
  const sourceDir = path.join(home, 'plugin', 'agent-plugin')
  const qwenHome = path.join(home, 'qwen-home')
  const hermesHome = path.join(home, 'hermes-home')
  const skillFile = path.join(sourceDir, 'mentat', 'skills', 'tdd', 'SKILL.md')
  fs.mkdirSync(path.dirname(skillFile), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  fs.mkdirSync(path.join(sourceDir, 'mentat', '.claude-plugin'))
  fs.writeFileSync(path.join(sourceDir, 'mentat', '.claude-plugin', 'plugin.json'), '{\n  "name": "mentat",\n  "version": "0.1.0",\n  "description": "Skills",\n  "license": "MIT",\n  "author": { "name": "Mentat" }\n}\n')
  fs.writeFileSync(skillFile, '# tdd\n')
  fs.mkdirSync(path.join(hermesHome, 'skills'), { recursive: true })
  fs.mkdirSync(qwenHome, { recursive: true })
  const mcpCliPath = path.join(home, 'plugin', 'src', 'pr-review-mcp-cli.ts')
  fs.mkdirSync(path.dirname(mcpCliPath), { recursive: true })
  if (options.mcp !== false) fs.writeFileSync(mcpCliPath, '// server\n')
  const qwenRecord = path.join(qwenHome, 'extensions', 'mentat', '.qwen-extension-install.json')
  const hermesConfig = path.join(hermesHome, 'config.yaml')
  let server: Server | null = null
  const qwen = (args: string[]): RunResult => {
    const there = fs.existsSync(qwenRecord)
    if (args[1] === 'uninstall') {
      if (!there) return fail('Extension not found. Use uninstall --slot to target another installed version.')
      fs.rmSync(path.dirname(qwenRecord), { recursive: true })
      return ok('Extension "mentat" successfully uninstalled.\n')
    }
    if (there) return fail('Extension "mentat" is already installed. Please uninstall it first.')
    // Qwen Code 0.35.0 copies the folder, and adds its install record and its own manifest.
    fs.cpSync(args[2], path.dirname(qwenRecord), { recursive: true })
    fs.writeFileSync(qwenRecord, JSON.stringify({ source: args[2], type: 'local', originSource: 'Claude', externalContent: false }, null, 2))
    // Qwen Code 0.35.0 puts the servers of the folder's `.mcp.json` into its own `qwen-extension.json`, and reads them from there.
    const servers = fs.existsSync(path.join(args[2], '.mcp.json')) ? JSON.parse(fs.readFileSync(path.join(args[2], '.mcp.json'), 'utf8')).mcpServers : undefined
    // Seen by hand (0.35.1): its manifest is name, version and description of the Claude manifest with the servers, and the Claude manifest gets the servers too.
    const claude = JSON.parse(fs.readFileSync(path.join(args[2], '.claude-plugin', 'plugin.json'), 'utf8'))
    const more = servers ? { mcpServers: servers } : {}
    fs.writeFileSync(path.join(path.dirname(qwenRecord), 'qwen-extension.json'), JSON.stringify({ name: claude.name, version: claude.version, description: claude.description, ...more }, null, 2))
    fs.writeFileSync(path.join(path.dirname(qwenRecord), '.claude-plugin', 'plugin.json'), JSON.stringify({ ...claude, ...more }, null, 2))
    return ok('Extension "mentat" installed successfully and enabled.\n')
  }
  const hermes = (args: string[]): RunResult => {
    if (args[0] === 'config') {
      const key = args[2].split('.')[2] as 'command' | 'args'
      server = { ...(server ?? {}), [key]: key === 'args' ? JSON.parse(args[3]) : args[3] }
      // Hermes keeps the other keys of the entry: here the one a test may have put there.
      const enabled = fs.existsSync(hermesConfig) ? (/^    enabled: (?:true|false)\n/m.exec(fs.readFileSync(hermesConfig, 'utf8'))?.[0] ?? '') : ''
      fs.writeFileSync(hermesConfig, yamlOf(server, enabled))
      return ok(`✓ Set ${args[2]} = ${args[3]} in ${hermesConfig}\n`)
    }
    // The stand-in forgets what a test wrote into the file by hand: it removes whatever is there.
    const had = fs.existsSync(hermesConfig) && /^mcp_servers:/m.test(fs.readFileSync(hermesConfig, 'utf8'))
    server = null
    fs.writeFileSync(hermesConfig, yamlOf(null))
    return ok(had ? "  ✓ Removed 'mentat' from config\n" : "  ✗ Server 'mentat' not found in config.\n")
  }
  const tool = (executable: string, args: string[]): RunResult => (executable === BIN.qwen ? qwen(args) : hermes(args))
  const calls: string[] = []
  const answer: World['answer'] = { fn: () => undefined }
  const found: Record<string, string | null> = Object.fromEntries((options.found ?? ['qwen', 'hermes']).map((name) => [name, BIN[name]]))
  const stop = { now: false }
  const place = { env: { QWEN_HOME: qwenHome, HERMES_HOME: hermesHome }, home }
  const setup: AgentPluginSetup = {
    sourceDir,
    stateDir,
    mcpCliPath,
    stopped: () => stop.now,
    io: {
      pluginRecord: (id) => readToolRecord(id, place),
      fs: nodeTreeFs,
      which: (command) => found[command] ?? null,
      run: async (executable, args) => {
        calls.push(`${path.basename(executable)} ${args.join(' ')}`)
        return answer.fn(executable, args) ?? tool(executable, args)
      },
      allowRule: { files: nodeSettingsFiles, place },
      links: { fs: nodeLinkFs, place },
      now: () => Date.UTC(2026, 11, 30, 12, 0, 0),
      home
    }
  }
  return { setup, calls, stateDir, home, qwenRecord, hermesConfig, mcpCliPath, skillFile, tool, answer, stop }
}

const stored = (w: World): Partial<Record<string, any>> => readAgentPluginState(w.stateDir, nodeTreeFs)
const start = (w: World) => syncAgentPlugins(w.setup, { autoInstall: true })
let edits = 0
const changeTree = (w: World): void => fs.writeFileSync(w.skillFile, `# tdd ${++edits}\n`)
const link = (w: World): string => path.join(path.dirname(w.hermesConfig), 'skills', 'mentat')
const linked = (w: World): boolean => fs.lstatSync(link(w), { throwIfNoEntry: false })?.isSymbolicLink() === true
const config = (w: World): string => fs.readFileSync(w.hermesConfig, 'utf8')
const FOREIGN_SERVER = 'mcp_servers:\n  mentat:\n    command: python\n    args:\n      - my-server.py\n_config_version: 52\n'
const foreignExtension = (w: World): void => {
  fs.mkdirSync(path.dirname(w.qwenRecord), { recursive: true })
  fs.writeFileSync(w.qwenRecord, '{"source":"https://github.com/someone/mentat","type":"git"}')
}

describe('review round 1: a server named mentat in Hermes that is not Mentat\'s', () => {
  it('is not overwritten at start or on Install: nothing runs, nothing changes, and the row says why', async () => {
    const w = world({ found: ['hermes'] })
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    const atStart = await start(w)
    const pressed = await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([w.calls, atStart.ran, pressed.ran], [[], [], []])
    assert.equal(config(w), FOREIGN_SERVER)
    assert.equal(linked(w), false)
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /A server named mentat is already in Hermes' configuration .* and is not Mentat's/)
  })

  it('is not deleted by an install without the review tools', async () => {
    const w = world({ found: ['hermes'], mcp: false })
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, [])
    assert.equal(config(w), FOREIGN_SERVER)
  })

  it('is left by Remove, which says so and still takes out Mentat\'s own link', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(linked(w), true)
    // The record of the install is lost, and the entry is another one now.
    fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    w.calls.length = 0
    const out = await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, [])
    assert.deepEqual(out.ran, ['hermes: remove the link skills/mentat'])
    assert.equal(config(w), FOREIGN_SERVER)
    assert.equal(linked(w), false)
    const record = stored(w).hermes!
    assert.deepEqual([record.status, record.removedByOwner], ['removed', true])
    assert.match(record.detail, /is not Mentat's, so Mentat left it/)
  })

  it('is Mentat\'s when it is exactly what Mentat writes, also with no record of the install', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
    w.calls.length = 0
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(w.calls.length, 2)
    assert.equal(stored(w).hermes?.status, 'installed')
    await removeAgentPlugin(w.setup, 'hermes')
    assert.doesNotMatch(config(w), /mcp_servers/)
  })

  it('is not Mentat\'s once it holds something else, also where Mentat\'s record saw its own', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    const changed = config(w).replace('command: node', 'command: nodejs')
    fs.writeFileSync(w.hermesConfig, changed)
    changeTree(w)
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.equal(config(w), changed)
    assert.match(stored(w).hermes!.detail, /is not Mentat's/)
  })

  it('is left alone while config.yaml cannot be followed', async () => {
    const w = world({ found: ['hermes'] })
    fs.writeFileSync(w.hermesConfig, 'mcp_servers: {mentat: {command: node}}\n')
    await installAgentPlugin(w.setup, 'hermes')
    await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /^Not removed: .*cannot tell/)
  })
})

describe('review round 1: an extension named mentat in Qwen Code that is not Mentat\'s', () => {
  it('is not uninstalled at start, on Install or on Remove', async () => {
    const w = world({ found: ['qwen'] })
    foreignExtension(w)
    const before = fs.readFileSync(w.qwenRecord, 'utf8')
    await start(w)
    assert.equal(stored(w)['qwen-code']?.status, 'failed')
    assert.match(stored(w)['qwen-code']!.detail, /An extension named mentat is already in Qwen Code .* and is not Mentat's/)
    await installAgentPlugin(w.setup, 'qwen-code')
    const out = await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, out.ran], [[], []])
    assert.equal(fs.readFileSync(w.qwenRecord, 'utf8'), before)
    assert.match(stored(w)['qwen-code']!.detail, /is not Mentat's, so Mentat left it/)
  })

  it('is not Mentat\'s when it was installed from another folder', async () => {
    const w = world({ found: ['qwen'] })
    fs.mkdirSync(path.dirname(w.qwenRecord), { recursive: true })
    fs.writeFileSync(w.qwenRecord, JSON.stringify({ source: path.join(w.home, 'elsewhere', 'mentat'), type: 'local' }))
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(w.calls, [])
  })

  it('is left alone when its record has a shape Mentat does not know', async () => {
    const w = world({ found: ['qwen'] })
    fs.mkdirSync(path.dirname(w.qwenRecord), { recursive: true })
    fs.writeFileSync(w.qwenRecord, '{}')
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(w.calls, [])
    assert.match(stored(w)['qwen-code']!.detail, /cannot be read/)
  })

  it('is Mentat\'s when its record names the stable copy, also with no record of the install', async () => {
    const w = world({ found: ['qwen'] })
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(JSON.parse(fs.readFileSync(w.qwenRecord, 'utf8')).source, path.join(stableCopyDir(w.stateDir), 'mentat'))
    fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
    w.calls.length = 0
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(w.calls.length, 2)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.equal(fs.existsSync(w.qwenRecord), false)
  })
})

describe('review round 1: a Qwen Code refresh that is cut short or fails', () => {
  it('installs again after the worker died between its own uninstall and the install', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    // The worker stops right after the uninstall: no install, and nothing more is written.
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      w.stop.now = true
      return done
    }
    await start(w)
    assert.equal(fs.existsSync(w.qwenRecord), false)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved], ['installed', true], 'the intent was stored before the uninstall')
    w.stop.now = false
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.equal(w.calls.filter((call) => call.includes('extensions install')).length, 1)
    const record = stored(w)['qwen-code']!
    assert.deepEqual([record.status, record.removedByOwner, record.selfRemoved, fs.existsSync(w.qwenRecord)], ['installed', undefined, undefined, true])
  })

  it('lets a Remove the owner pressed meanwhile win over the unfinished refresh', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      w.stop.now = true
      return done
    }
    await start(w)
    w.stop.now = false
    w.answer.fn = () => undefined
    noteRemoveWish(w.setup, 'qwen-code')
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w)['qwen-code']?.removedByOwner, true)
  })

  it('installs again after an install that failed behind its own uninstall', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    w.answer.fn = (_exe, args) => (args[1] === 'install' ? fail('ENOSPC: no space left on device') : undefined)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved], ['failed', true])
    w.answer.fn = () => undefined
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.removedByOwner, stored(w)['qwen-code']?.selfRemoved], ['installed', undefined, undefined])
  })

  it('keeps the owner\'s removal when the uninstall of this run never ran', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    // The owner uninstalls it in Qwen Code in the moment before Mentat's uninstall, which cannot be started.
    w.answer.fn = () => {
      fs.rmSync(path.dirname(w.qwenRecord), { recursive: true, force: true })
      return cannotStart
    }
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved, stored(w)['qwen-code']?.toolRecord], ['failed', undefined, w.qwenRecord])
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.removedByOwner], ['removed', true])
  })
})

describe('review round 1: Hermes with and without the review tools', () => {
  it('does not take its own removal of the server for the owner\'s when the tools go', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    assert.equal(stored(w).hermes?.toolRecord, w.hermesConfig)
    fs.rmSync(w.mcpCliPath)
    await start(w)
    assert.doesNotMatch(config(w), /mcp_servers/)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.hasTools, stored(w).hermes?.toolRecord], ['installed', false, undefined])
    changeTree(w)
    await start(w)
    const record = stored(w).hermes!
    assert.deepEqual([record.status, record.removedByOwner, record.detail], ['installed', undefined, ''])
  })

  it('gets the server when the tools appear for a Hermes that had the skills only', async () => {
    const w = world({ found: ['hermes'], mcp: false })
    await start(w)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.hasTools], ['installed', false])
    fs.writeFileSync(w.mcpCliPath, '// server\n')
    w.calls.length = 0
    await start(w)
    assert.equal(w.calls.length, 2)
    assert.match(config(w), /mcp_servers:\n  mentat:\n    args:\n      - --use-system-ca\n/)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.hasTools, stored(w).hermes?.detail, stored(w).hermes?.toolRecord], ['installed', true, '', w.hermesConfig])
  })

  it('does not get it over a server of that name that is not Mentat\'s', async () => {
    const w = world({ found: ['hermes'], mcp: false })
    await start(w)
    fs.writeFileSync(w.mcpCliPath, '// server\n')
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.equal(config(w), FOREIGN_SERVER)
  })
})

describe('review round 1: a Hermes install that fails half way', () => {
  it('sets the arguments before the command, so that no server without them is ever there', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls.map((call) => call.split(' ')[3]), ['mcp_servers.mentat.args', 'mcp_servers.mentat.command'])
  })

  it('takes back the server entry and the link a failed first install made, and lists what it ran', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (_exe, args) => (args[2] === 'mcp_servers.mentat.command' ? fail('boom') : undefined)
    const out = await installAgentPlugin(w.setup, 'hermes')
    assert.doesNotMatch(config(w), /mcp_servers/)
    assert.equal(linked(w), false)
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /hermes config set mcp_servers\.mentat\.command node failed \(exit 1\): boom/)
    assert.doesNotMatch(stored(w).hermes!.detail, /could not be taken back/)
    assert.deepEqual(out.ran.map((line) => line.split(' ').slice(0, 4).join(' ')), [
      'hermes: link skills/mentat to',
      'hermes config set mcp_servers.mentat.args',
      'hermes config set mcp_servers.mentat.command',
      'hermes mcp remove mentat',
      'hermes: remove the link'
    ])
  })

  it('never takes back what was there before: a link that already led to the copy, a server of Mentat\'s', async () => {
    const w = world({ found: ['hermes'] })
    await installAgentPlugin(w.setup, 'hermes')
    const before = config(w)
    changeTree(w)
    w.answer.fn = () => fail('boom')
    w.calls.length = 0
    await start(w)
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.equal(config(w), before)
    assert.equal(linked(w), true)
    assert.equal(w.calls.length, 1)
  })

  it('says so when what it made could not be taken back', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (_exe, args) => (args[2] === 'mcp_servers.mentat.command' ? fail('boom') : args[0] === 'mcp' ? ok('  Cancelled.\n') : undefined)
    await installAgentPlugin(w.setup, 'hermes')
    assert.match(stored(w).hermes!.detail, /could not be taken back/)
    assert.match(config(w), /mcp_servers/)
  })

  it('lists a step only once it was tried: none after a failure, none once Mentat is stopping', async () => {
    const w = world()
    w.answer.fn = () => fail('boom')
    const out = await start(w)
    assert.deepEqual(out.ran, ['qwen extensions uninstall mentat', 'hermes: link skills/mentat to the copy', `hermes config set mcp_servers.mentat.args ${w.calls[1].split(' ').slice(4).join(' ')}`, 'hermes: remove the link skills/mentat'])
    const stopping = world()
    stopping.stop.now = true
    const none = await installAgentPlugin(stopping.setup, 'hermes')
    assert.deepEqual([none.ran, stopping.calls], [[], []])
  })
})

describe('review round 1: what the card says of headless reviews in Hermes', () => {
  const hermesRow = (w: World, out: Awaited<ReturnType<typeof start>>) =>
    agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true }).agents.find((a) => a.id === 'hermes')!

  it('allowed with the server there, not allowed while it is switched off, unknown while the file cannot be followed', async () => {
    const w = world({ found: ['hermes'] })
    assert.deepEqual([hermesRow(w, await start(w)).headless, hermesRow(w, await start(w)).headlessDetail], ['allowed', ''])
    const on = config(w)
    fs.writeFileSync(w.hermesConfig, on.replace('    command: node\n', '    command: node\n    enabled: false\n'))
    const off = hermesRow(w, await start(w))
    assert.equal(off.headless, 'not-allowed')
    assert.match(off.headlessDetail, /switched off/)
    fs.writeFileSync(w.hermesConfig, 'mcp_servers: {mentat: {command: node}}\n')
    const blind = hermesRow(w, await start(w))
    assert.equal(blind.headless, 'unknown')
    assert.match(blind.headlessDetail, /cannot be read/)
    fs.writeFileSync(w.hermesConfig, on)
    assert.equal(hermesRow(w, await start(w)).headless, 'allowed')
    assert.equal(w.calls.length, 2, 'looking again runs no command')
  })
})

describe('review round 2: what Mentat installed is told by what it is, not by where it was', () => {
  it('Hermes: an entry the owner put in the place of Mentat\'s is not overwritten and not removed', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    changeTree(w)
    w.calls.length = 0
    await start(w)
    await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls, [])
    assert.equal(config(w), FOREIGN_SERVER)
  })

  it('Qwen Code: an extension the owner installed in the place of Mentat\'s is not uninstalled', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    foreignExtension(w)
    const theirs = fs.readFileSync(w.qwenRecord, 'utf8')
    changeTree(w)
    w.calls.length = 0
    await start(w)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(w.calls, [])
    assert.equal(fs.readFileSync(w.qwenRecord, 'utf8'), theirs)
  })

  it('Hermes: the entry Mentat wrote for an older plugin folder is still Mentat\'s, and is set again', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    const old = config(w)
    // A new version of the plugin lives in another folder.
    const moved = path.join(w.home, 'plugin-next', 'src', 'pr-review-mcp-cli.ts')
    fs.mkdirSync(path.dirname(moved), { recursive: true })
    fs.writeFileSync(moved, '// server\n')
    w.setup.mcpCliPath = moved
    w.calls.length = 0
    await start(w)
    assert.equal(w.calls.length, 2)
    assert.notEqual(config(w), old)
    assert.ok(config(w).includes(moved))
    assert.deepEqual(stored(w).hermes?.identity, ['node', '--use-system-ca', moved, '--config', path.join(w.stateDir, 'pr-review.json')])
  })
})

describe('review round 2: an outstanding removal of Mentat\'s own', () => {
  const dieAfterFirst = (w: World): void => {
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      w.stop.now = true
      return done
    }
  }
  const alive = (w: World): void => {
    w.stop.now = false
    w.answer.fn = () => undefined
    w.calls.length = 0
  }

  it('is made good at the next start also when the tree is the same: a Reinstall cut short after its uninstall', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    dieAfterFirst(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(fs.existsSync(w.qwenRecord), false)
    alive(w)
    await start(w)
    assert.equal(fs.existsSync(w.qwenRecord), true)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved], ['installed', undefined])
  })

  it('is on record when the uninstall took the extension out and then failed', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    w.answer.fn = (exe, args) => {
      if (args[1] !== 'uninstall') return undefined
      w.tool(exe, args)
      return { code: null, stdout: '', stderr: '', timedOut: true }
    }
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved], ['failed', true])
    alive(w)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.removedByOwner], ['installed', undefined])
  })

  it('stays on record through a copy that cannot be made, at start and on Install', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    changeTree(w)
    dieAfterFirst(w)
    await start(w)
    alive(w)
    const stable = stableCopyDir(w.stateDir)
    const real = w.setup.io.fs
    w.setup.io.fs = { ...real, write: (file, data, how) => (file.startsWith(stable + path.sep) ? (() => { throw new Error('ENOSPC: no space left') })() : real.write(file, data, how)) }
    changeTree(w)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved, stored(w)['qwen-code']?.toolRecord], ['failed', true, w.qwenRecord])
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved, stored(w)['qwen-code']?.toolRecord], ['failed', true, w.qwenRecord])
    assert.deepEqual(w.calls, [])
    w.setup.io.fs = real
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.removedByOwner, stored(w)['qwen-code']?.selfRemoved], ['installed', undefined, undefined])
  })
})

describe('review round 2: what a failed record keeps', () => {
  it('a Remove that fails keeps where the plugin was seen and what Mentat installed', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    const identity = stored(w)['qwen-code']?.identity
    assert.deepEqual(identity?.slice(0, 2), ['local', path.join(stableCopyDir(w.stateDir), 'mentat')])
    assert.match(identity?.[2] ?? '', /^\{"args":\[.*"command":"node"/)
    w.answer.fn = () => fail('boom', 2)
    await removeAgentPlugin(w.setup, 'qwen-code')
    const record = stored(w)['qwen-code']!
    assert.deepEqual([record.status, record.removedByOwner, record.toolRecord, record.identity, record.selfRemoved], ['failed', true, w.qwenRecord, identity, undefined])
  })

  it('a Hermes server the owner took out after a failed Reinstall is not set again at the next start', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    w.answer.fn = () => fail('boom')
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.toolRecord], ['failed', w.hermesConfig])
    // The owner runs `hermes mcp remove mentat`.
    fs.writeFileSync(w.hermesConfig, yamlOf(null))
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.removedByOwner], ['removed', true])
  })

  it('a switched-off extension of Mentat\'s is not switched on at start when Mentat\'s record is gone; Install does it', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
    fs.writeFileSync(path.join(path.dirname(path.dirname(w.qwenRecord)), 'extension-enablement.json'), '{"mentat":{"overrides":["!/home/u/*"]}}')
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.match(stored(w)['qwen-code']!.detail, /switched off in Qwen Code/)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(w.calls.length, 2)
    assert.equal(stored(w)['qwen-code']?.status, 'installed')
  })
})

describe('review round 2: headless reviews in Hermes are said only of an entry Mentat can follow', () => {
  const rowAfter = async (w: World, text: string) => {
    fs.writeFileSync(w.hermesConfig, text)
    const out = await start(w)
    return agentPluginsView({ state: out.state, tree: out.tree, problem: '', autoInstall: true, stateDir: w.stateDir, available: true }).agents.find((a) => a.id === 'hermes')!
  }

  it('unknown for a form it does not decode, not allowed for an entry without a command', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    const whole = config(w)
    assert.equal((await rowAfter(w, whole)).headless, 'allowed')
    const flow = await rowAfter(w, 'mcp_servers:\n  mentat: {command: node, enabled: false}\n')
    assert.equal(flow.headless, 'unknown')
    assert.match(flow.headlessDetail, /in a form Mentat does not follow/)
    const folded = await rowAfter(w, whole.replace('    command: node\n', '    command: >-\n      node\n'))
    assert.equal(folded.headless, 'unknown')
    const argsOnly = await rowAfter(w, whole.replace('    command: node\n', ''))
    assert.equal(argsOnly.headless, 'not-allowed')
    assert.match(argsOnly.headlessDetail, /has no command/)
  })
})

describe('review round 3: what Mentat does not understand or did not install stays', () => {
  const ENTRY = '    command: python\n    args:\n      - my-server.py\n'
  const TAGGED = [`!!str mcp_servers:\n  mentat:\n${ENTRY}`, `mcp_servers:\n  !!str mentat:\n${ENTRY}`, `mcp_servers:\n  &a mentat:\n${ENTRY}`, `mcp_servers:\n  ? mentat\n  :\n${ENTRY}`]

  it('Hermes: a server under a tagged, anchored or explicit key gets no command from Install or Remove', async () => {
    for (const text of TAGGED) {
      const w = world({ found: ['hermes'] })
      fs.writeFileSync(w.hermesConfig, text)
      await start(w)
      await installAgentPlugin(w.setup, 'hermes')
      await removeAgentPlugin(w.setup, 'hermes')
      assert.deepEqual(w.calls, [], text)
      assert.equal(config(w), text)
    }
  })

  it('Hermes: a failed first install does not take back a server another session made meanwhile', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = () => {
      fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
      return fail('boom')
    }
    const out = await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(w.calls.map((call) => call.split(' ').slice(0, 4).join(' ')), ['hermes config set mcp_servers.mentat.args'])
    assert.equal(config(w), FOREIGN_SERVER)
    assert.equal(out.ran.includes('hermes mcp remove mentat'), false)
    assert.match(stored(w).hermes!.detail, /could not be taken back \(.*is not Mentat's/)
    assert.equal(linked(w), false)
  })

  it('Hermes: a failed first install that left no entry runs no removal, and one that left its arguments takes them back', async () => {
    const none = world({ found: ['hermes'] })
    none.answer.fn = () => fail('boom')
    await installAgentPlugin(none.setup, 'hermes')
    assert.equal(none.calls.length, 1)
    const half = world({ found: ['hermes'] })
    half.answer.fn = (_exe, args) => (args[2] === 'mcp_servers.mentat.command' ? fail('boom') : undefined)
    await installAgentPlugin(half.setup, 'hermes')
    assert.equal(half.calls.at(-1), 'hermes mcp remove mentat')
    assert.doesNotMatch(config(half), /mcp_servers/)
  })

  it('Hermes: a start with the same tree does not say that headless sessions may start a review of a replaced server', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    assert.equal(stored(w).hermes?.headless?.allowed, true)
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.equal(stored(w).hermes?.headless?.allowed, false)
    assert.match(stored(w).hermes!.headless.detail, /is not Mentat's/)
    assert.equal(config(w), FOREIGN_SERVER)
  })

  const qwenSettings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(qwenSettings(w), 'utf8')).permissions?.allow

  it('Qwen Code: a start with the same tree writes no allow rule for an extension that replaced Mentat\'s', async () => {
    const w = world({ found: ['qwen'] })
    const plain = '{\n  "$version": 3\n}'
    fs.writeFileSync(qwenSettings(w), plain)
    await start(w)
    assert.deepEqual(allowOf(w), ['mcp__mentat__review_work'])
    // The owner takes the rule out and puts another extension under the name.
    fs.writeFileSync(qwenSettings(w), plain)
    foreignExtension(w)
    w.calls.length = 0
    await start(w)
    assert.deepEqual(w.calls, [])
    assert.equal(fs.readFileSync(qwenSettings(w), 'utf8'), plain)
    assert.equal(stored(w)['qwen-code']?.headless?.allowed, false)
    assert.match(stored(w)['qwen-code']!.headless.detail, /is not Mentat's/)
  })

  it('Qwen Code: the rule Mentat wrote goes when another extension has taken the name', async () => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(qwenSettings(w), '{\n  "$version": 3\n}')
    await start(w)
    assert.deepEqual(allowOf(w), ['mcp__mentat__review_work'])
    foreignExtension(w)
    await start(w)
    assert.equal(allowOf(w), undefined)
    assert.equal(stored(w)['qwen-code']?.headless?.allowed, false)
  })

  it('Qwen Code: an extension the owner placed by hand, with no install record, is neither uninstalled nor installed over', async () => {
    const w = world({ found: ['qwen'] })
    const folder = path.dirname(w.qwenRecord)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'qwen-extension.json'), '{"name":"mentat"}')
    await start(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.match(stored(w)['qwen-code']!.detail, /without the install record Qwen Code writes/)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual(w.calls, [])
    assert.equal(fs.existsSync(path.join(folder, 'qwen-extension.json')), true)
  })
})

describe('delta review 1: the rule Mentat wrote does not outlive what it was written for', () => {
  const PLAIN = '{\n  "$version": 3\n}'
  const BY_HAND = '{\n  "$version": 3,\n  "permissions": {\n    "allow": [\n      "mcp__mentat__review_work"\n    ]\n  }\n}'
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual(allowOf(w), ['mcp__mentat__review_work'])
    w.calls.length = 0
    return w
  }
  const headless = (w: World, id = 'qwen-code') => stored(w)[id]?.headless
  const gone = (w: World): void => {
    assert.equal(allowOf(w), undefined)
    assert.deepEqual([headless(w)?.allowed, headless(w)?.wrote], [false, undefined])
    assert.match(headless(w).detail, /is not Mentat's|not an install Mentat made/)
    assert.deepEqual(w.calls, [])
  }

  it('Qwen Code: a refresh that is refused for a foreign extension takes the rule out', async () => {
    const w = await withRule()
    foreignExtension(w)
    changeTree(w)
    await start(w)
    assert.equal(stored(w)['qwen-code']?.status, 'failed')
    gone(w)
  })

  it('Qwen Code: a Reinstall that is refused for a foreign extension takes the rule out', async () => {
    const w = await withRule()
    foreignExtension(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.equal(stored(w)['qwen-code']?.status, 'failed')
    gone(w)
  })

  it('Hermes: a changed tree over a replaced server says that headless sessions cannot start a review', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    assert.equal(headless(w, 'hermes')?.allowed, true)
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    changeTree(w)
    w.calls.length = 0
    await start(w)
    assert.deepEqual([w.calls, stored(w).hermes?.status, headless(w, 'hermes')?.allowed], [[], 'failed', false])
    assert.match(headless(w, 'hermes').detail, /is not Mentat's/)
  })

  it('Qwen Code: once the rule is out Mentat has no rule on record, leaves one the owner adds, and says its reason once', async () => {
    const w = await withRule()
    foreignExtension(w)
    await start(w)
    gone(w)
    const said = headless(w).detail
    fs.writeFileSync(settings(w), BY_HAND)
    await start(w)
    await start(w)
    assert.equal(fs.readFileSync(settings(w), 'utf8'), BY_HAND)
    assert.deepEqual([headless(w).detail, headless(w).wrote], [said, undefined])
  })

  it('Qwen Code: the rule also goes when the record before was a failed one and the start is held back', async () => {
    const w = await withRule()
    changeTree(w)
    w.answer.fn = () => fail('boom')
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, allowOf(w)], ['failed', ['mcp__mentat__review_work']])
    w.answer.fn = () => undefined
    w.calls.length = 0
    fs.rmSync(w.qwenRecord)
    fs.writeFileSync(path.join(path.dirname(w.qwenRecord), 'qwen-extension.json'), '{"name":"mentat"}')
    await start(w)
    gone(w)
  })

  it('Hermes: what is said of a replaced server is said once, not once more at every start', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    await start(w)
    const said = headless(w, 'hermes').detail
    await start(w)
    assert.equal(headless(w, 'hermes').detail, said)
    assert.equal(said.match(/is not Mentat's/g)?.length, 1)
  })

  it('Qwen Code: a folder placed by hand under the name, with no install record, loses the rule and gets no command', async () => {
    const w = await withRule()
    fs.rmSync(w.qwenRecord)
    fs.writeFileSync(path.join(path.dirname(w.qwenRecord), 'qwen-extension.json'), '{"name":"mentat"}')
    await start(w)
    gone(w)
    assert.equal(fs.existsSync(path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')), true)
  })
})

describe('delta review 2: what Mentat wrote is forgotten only by the code that took it out', () => {
  const PLAIN = '{\n  "$version": 3\n}'
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const RULE = ['mcp__mentat__review_work']
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual(allowOf(w), RULE)
    w.calls.length = 0
    return w
  }
  const headless = (w: World, id = 'qwen-code') => stored(w)[id]?.headless
  const noCopy = (w: World): void => {
    const stable = stableCopyDir(w.stateDir)
    const real = w.setup.io.fs
    w.setup.io.fs = { ...real, write: (file, data, how) => (file.startsWith(stable + path.sep) ? (() => { throw new Error('ENOSPC: no space left') })() : real.write(file, data, how)) }
    changeTree(w)
  }

  it('Qwen Code: a Reinstall refused over an install record that cannot be read keeps the rule on record, and Remove takes it out', async () => {
    const w = await withRule()
    fs.writeFileSync(w.qwenRecord, 'not json')
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, allowOf(w), headless(w)?.wrote?.length, headless(w)?.allowed], [[], RULE, 1, 'unknown'])
    await start(w)
    assert.equal(headless(w)?.wrote?.length, 1)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, allowOf(w), headless(w)?.wrote], [[], undefined, undefined])
  })

  it('Hermes: an entry Mentat cannot decode is unknown on every path: same tree, refresh and Reinstall', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    const flow = 'mcp_servers:\n  mentat: {command: node, enabled: false}\n'
    fs.writeFileSync(w.hermesConfig, flow)
    await start(w)
    assert.equal(headless(w, 'hermes')?.allowed, 'unknown')
    changeTree(w)
    await start(w)
    assert.deepEqual([stored(w).hermes?.status, headless(w, 'hermes')?.allowed], ['failed', 'unknown'])
    assert.match(headless(w, 'hermes').detail, /in a form Mentat does not follow/)
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([stored(w).hermes?.status, headless(w, 'hermes')?.allowed, config(w)], ['failed', 'unknown', flow])
  })

  it('Qwen Code: a copy that cannot be made does not keep the rule for a foreign extension, at start and on Reinstall', async () => {
    for (const press of [false, true]) {
      const w = await withRule()
      foreignExtension(w)
      noCopy(w)
      await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
      assert.deepEqual([w.calls, stored(w)['qwen-code']?.status, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], 'failed', undefined, false, undefined], String(press))
      assert.match(headless(w).detail, /is not Mentat's/)
    }
  })

  it('Qwen Code: a copy that cannot be made leaves the rule for Mentat\'s own extension, and on record', async () => {
    for (const press of [false, true]) {
      const w = await withRule()
      noCopy(w)
      await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
      assert.deepEqual([w.calls, stored(w)['qwen-code']?.status, allowOf(w), headless(w)?.wrote?.length], [[], 'failed', RULE, 1], String(press))
    }
  })

  it('Hermes: a copy that cannot be made does not go on saying that headless sessions may start a review of a replaced server', async () => {
    for (const press of [false, true]) {
      const w = world({ found: ['hermes'] })
      await start(w)
      assert.equal(headless(w, 'hermes')?.allowed, true)
      fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
      noCopy(w)
      w.calls.length = 0
      await (press ? installAgentPlugin(w.setup, 'hermes') : start(w))
      assert.deepEqual([w.calls, config(w), stored(w).hermes?.status, headless(w, 'hermes')?.allowed], [[], FOREIGN_SERVER, 'failed', false], String(press))
      assert.match(headless(w, 'hermes').detail, /is not Mentat's/)
    }
  })

  it('a plugin tree that cannot be read: the rule goes for a foreign extension and stays, on record, for Mentat\'s own', async () => {
    const source = (w: World): string => path.dirname(path.dirname(path.dirname(path.dirname(w.skillFile))))
    const foreign = await withRule()
    foreignExtension(foreign)
    fs.rmSync(source(foreign), { recursive: true })
    const out = await start(foreign)
    assert.equal(out.tree, null)
    assert.deepEqual([foreign.calls, stored(foreign)['qwen-code']?.status, allowOf(foreign), headless(foreign)?.allowed, headless(foreign)?.wrote], [[], 'failed', undefined, false, undefined])
    assert.match(headless(foreign).detail, /is not Mentat's/)
    const own = await withRule()
    fs.rmSync(source(own), { recursive: true })
    await start(own)
    assert.deepEqual([own.calls, stored(own)['qwen-code']?.status, allowOf(own), headless(own)?.wrote?.length], [[], 'failed', RULE, 1])
  })
})

describe('delta review 3: the rule is there only while Mentat\'s own plugin is, with its review tools', () => {
  const PLAIN = '{\n  "$version": 3\n}'
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const RULE = ['mcp__mentat__review_work']
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual(allowOf(w), RULE)
    w.calls.length = 0
    return w
  }
  const headless = (w: World, id = 'qwen-code') => stored(w)[id]?.headless

  it('Qwen Code: a refresh whose uninstall went well and whose install failed takes the rule out, and the next install writes it again', async () => {
    const w = await withRule()
    changeTree(w)
    w.answer.fn = (_exe, args) => (args[1] === 'install' ? fail('boom') : undefined)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, fs.existsSync(w.qwenRecord), allowOf(w), headless(w)?.wrote], ['failed', false, undefined, undefined])
    w.answer.fn = () => undefined
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, allowOf(w), headless(w)?.wrote?.length], ['installed', RULE, 1])
  })

  it('Qwen Code: an install of a tree without the review tools takes the rule out', async () => {
    const w = await withRule()
    fs.rmSync(w.mcpCliPath)
    changeTree(w)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.hasTools, allowOf(w), headless(w)?.wrote], ['installed', false, undefined, undefined])
  })

  it('Qwen Code off PATH: a foreign extension loses the rule at start and on Install, Mentat\'s own keeps it, and nothing is written', async () => {
    for (const press of [false, true]) {
      const w = await withRule()
      w.setup.io.which = () => null
      foreignExtension(w)
      await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
      assert.deepEqual([w.calls, stored(w)['qwen-code']?.found, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], false, undefined, false, undefined], String(press))
      assert.match(headless(w).detail, /is not Mentat's/)
      const own = await withRule()
      own.setup.io.which = () => null
      const before = fs.readFileSync(settings(own), 'utf8')
      await (press ? installAgentPlugin(own.setup, 'qwen-code') : start(own))
      assert.deepEqual([own.calls, fs.readFileSync(settings(own), 'utf8'), headless(own)?.wrote?.length], [[], before, 1], String(press))
      // Off PATH and without the rule: none is written.
      fs.writeFileSync(settings(own), PLAIN)
      await start(own)
      assert.equal(fs.readFileSync(settings(own), 'utf8'), PLAIN)
    }
  })

  it('Qwen Code: what a held-back record says of headless reviews is not what an earlier record said', async () => {
    const w = await withRule()
    const good = fs.readFileSync(w.qwenRecord, 'utf8')
    fs.writeFileSync(w.qwenRecord, 'not json')
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([headless(w)?.allowed, headless(w)?.wrote?.length], ['unknown', 1])
    fs.writeFileSync(w.qwenRecord, good)
    fs.writeFileSync(path.join(path.dirname(path.dirname(w.qwenRecord)), 'extension-enablement.json'), '{"mentat":{"overrides":["!/home/u/*"]}}')
    await start(w)
    // Held back with the rule on disk and not looked at: neither the earlier reason nor a plain "cannot".
    assert.deepEqual([w.calls, headless(w)?.allowed, headless(w)?.wrote?.length, allowOf(w)], [[], 'unknown', 1, RULE])
    assert.doesNotMatch(headless(w).detail, /cannot be read|cannot tell/)
    assert.match(headless(w).detail, /did not look at it this time/)
  })

  it('Hermes: nor is it after the configuration can be read again and has no server', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    fs.writeFileSync(w.hermesConfig, 'mcp_servers: [a]\n')
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(headless(w, 'hermes')?.allowed, 'unknown')
    fs.writeFileSync(w.hermesConfig, '_config_version: 52\n')
    w.calls.length = 0
    await start(w)
    assert.notEqual(headless(w, 'hermes')?.allowed, 'unknown')
    assert.doesNotMatch(headless(w, 'hermes')?.detail ?? '', /cannot be read|cannot tell/)
  })
})

describe('review of the whole diff, round 1', () => {
  const PLAIN = '{\n  "$version": 3\n}'
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const RULE = ['mcp__mentat__review_work']
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual(allowOf(w), RULE)
    w.calls.length = 0
    return w
  }
  const headless = (w: World, id = 'qwen-code') => stored(w)[id]?.headless
  const manifest = (w: World): string => path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')
  const short = (w: World): string[] => w.calls.map((call) => call.split(' ').slice(0, 4).join(' '))

  it('Hermes: a server another session saves between the two commands is not written over, and is not taken back', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      if (args[2] === 'mcp_servers.mentat.args') fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
      return done
    }
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(short(w), ['hermes config set mcp_servers.mentat.args'])
    assert.equal(config(w), FOREIGN_SERVER)
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
  })

  it('Hermes: an entry that is not what Mentat wrote after the last command is not stored as installed', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      if (args[2] === 'mcp_servers.mentat.command') fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
      return done
    }
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([short(w).length, config(w), stored(w).hermes?.status], [2, FOREIGN_SERVER, 'failed'])
    assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
  })

  it('Hermes: a refresh cut short after its arguments is still Mentat\'s for the version after it', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    const next = (name: string): string[] => {
      const cli = path.join(w.home, 'plugin', 'src', name)
      fs.writeFileSync(cli, '// server\n')
      w.setup.mcpCliPath = cli
      return ['--use-system-ca', cli, '--config', path.join(w.stateDir, 'pr-review.json')]
    }
    const b = next('b.ts')
    w.answer.fn = (_exe, args) => (args[2] === 'mcp_servers.mentat.command' ? { code: null, stdout: '', stderr: '', timedOut: true } : undefined)
    await start(w)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.identity], ['failed', ['node', ...b]])
    w.answer.fn = () => undefined
    const c = next('c.ts')
    await start(w)
    assert.deepEqual([stored(w).hermes?.status, stored(w).hermes?.identity], ['installed', ['node', ...c]])
  })

  it('Hermes: a link this attempt made is taken back also when the server was there before', async () => {
    for (const press of [false, true]) {
      const w = world({ found: ['hermes'] })
      await start(w)
      fs.rmSync(link(w))
      changeTree(w)
      w.answer.fn = () => fail('boom')
      const before = config(w)
      await (press ? installAgentPlugin(w.setup, 'hermes') : start(w))
      assert.deepEqual([linked(w), config(w), stored(w).hermes?.status], [false, before, 'failed'], String(press))
    }
  })

  it('Qwen Code: an installed extension whose own server entry was changed loses the rule; one that cannot be read changes nothing', async () => {
    const w = await withRule()
    const whole = fs.readFileSync(manifest(w), 'utf8')
    fs.writeFileSync(manifest(w), whole.replace('"command": "node"', '"command": "python3"'))
    await start(w)
    assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], undefined, false, undefined])
    assert.match(headless(w).detail, /is not the one Mentat installed|was changed since Mentat installed it/)
    const unread = await withRule()
    fs.writeFileSync(manifest(unread), 'not json')
    await start(unread)
    assert.deepEqual([unread.calls, allowOf(unread), headless(unread)?.allowed, headless(unread)?.wrote?.length], [[], RULE, 'unknown', 1])
    const none = await withRule()
    fs.rmSync(manifest(none))
    await start(none)
    assert.deepEqual([allowOf(none), headless(none)?.allowed], [undefined, false])
  })

  it('Qwen Code: the owner\'s uninstall takes the rule out at a start with the same tree', async () => {
    const w = await withRule()
    fs.rmSync(path.dirname(w.qwenRecord), { recursive: true })
    await start(w)
    assert.deepEqual([w.calls, allowOf(w), headless(w)?.wrote, headless(w)?.allowed], [[], undefined, undefined, false])
  })

  it('Qwen Code off PATH: a record does not go on saying that reviews may start', async () => {
    const w = await withRule()
    assert.equal(headless(w)?.allowed, true)
    w.setup.io.which = () => null
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual([headless(w)?.allowed, fs.readFileSync(settings(w), 'utf8'), headless(w)?.wrote?.length], ['unknown', PLAIN, 1])
  })
})

describe('review of the whole diff, round 2', () => {
  const PLAIN = '{\n  "$version": 3\n}'
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), PLAIN)
    await start(w)
    assert.deepEqual(allowOf(w), ['mcp__mentat__review_work'])
    w.calls.length = 0
    return w
  }
  const headless = (w: World, id = 'qwen-code') => stored(w)[id]?.headless
  const manifest = (w: World): string => path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')
  const replaceServer = (w: World): void => fs.writeFileSync(manifest(w), fs.readFileSync(manifest(w), 'utf8').replace('"command": "node"', '"command": "python3"'))
  const short = (w: World): string[] => w.calls.map((call) => call.split(' ').slice(0, 4).join(' '))
  const withKey = (w: World, line: string): void => fs.writeFileSync(w.hermesConfig, config(w).replace('_config_version', `    ${line}\n_config_version`))

  it('Qwen Code: the rule goes out of a settings file that was rewritten as compact JSON', async () => {
    const w = await withRule()
    fs.writeFileSync(settings(w), JSON.stringify(JSON.parse(fs.readFileSync(settings(w), 'utf8'))))
    replaceServer(w)
    await start(w)
    assert.deepEqual([w.calls, fs.readFileSync(settings(w), 'utf8'), headless(w)?.allowed, headless(w)?.wrote], [[], '{"$version":3,"permissions":{"allow":[]}}', false, undefined])
  })

  it('Qwen Code: a rule that could not be taken out is said to be still active, stays on record, and goes at a later start', async () => {
    const w = await withRule()
    replaceServer(w)
    const files = w.setup.io.allowRule!.files
    w.setup.io.allowRule = { ...w.setup.io.allowRule!, files: { ...files, replace: () => { throw new Error('EROFS: read-only file system') } } }
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.wrote?.length], [['mcp__mentat__review_work'], 1])
    assert.match(headless(w).detail, /^The allow rule Mentat wrote for headless Qwen Code reviews is still active in .*settings\.json/)
    assert.match(headless(w).detail, /Remove this line by hand: "mcp__mentat__review_work" in permissions\.allow/)
    assert.match(headless(w).detail, /It allows what is named mentat in Qwen Code now, which is not Mentat's/)
    assert.doesNotMatch(headless(w).detail, /cannot start a review/)
    assert.notEqual(headless(w)?.allowed, false)
    w.setup.io.allowRule = { ...w.setup.io.allowRule!, files }
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [undefined, false, undefined])
  })

  it('Hermes: a key another session adds between the two commands stops the plan, and nothing is taken back', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      if (args[2] === 'mcp_servers.mentat.args') withKey(w, 'enabled: false')
      return done
    }
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(short(w), ['hermes config set mcp_servers.mentat.args'])
    assert.match(config(w), /enabled: false/)
    assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
  })

  it('Hermes: an entry another session changed is not taken back after a failed second command', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (exe, args) => {
      if (args[2] !== 'mcp_servers.mentat.command') return w.tool(exe, args)
      withKey(w, 'enabled: true')
      return fail('boom')
    }
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(w.calls.includes('hermes mcp remove mentat'), false)
    assert.match(config(w), /mentat:[\s\S]*enabled: true/)
    assert.match(stored(w).hermes!.detail, /could not be taken back/)
  })

  it('Hermes: a key added after the last command keeps the record from saying installed', async () => {
    const w = world({ found: ['hermes'] })
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      if (args[2] === 'mcp_servers.mentat.command') withKey(w, 'enabled: false')
      return done
    }
    await installAgentPlugin(w.setup, 'hermes')
    assert.equal(stored(w).hermes?.status, 'failed')
    assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
  })

  it('Hermes: the owner\'s own switch on Mentat\'s server is there before the plan, and the refresh keeps it', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    withKey(w, 'enabled: false')
    changeTree(w)
    await start(w)
    assert.equal(stored(w).hermes?.status, 'installed')
    assert.match(config(w), /enabled: false/)
  })
})

describe('review of the whole diff, round 3: the Hermes plan against what another session does', () => {
  const short = (w: World): string[] => w.calls.map((call) => call.split(' ').slice(0, 4).join(' '))
  const NONE = '_config_version: 52\n'
  const args = (w: World): string[] => ['--use-system-ca', w.mcpCliPath, '--config', path.join(w.stateDir, 'pr-review.json')]
  /** What the other session does to the entry as it finds it. */
  const OTHERS: Record<string, (w: World) => void> = {
    'removes it': (w) => fs.writeFileSync(w.hermesConfig, NONE),
    'adds a key': (w) => fs.writeFileSync(w.hermesConfig, config(w).replace('_config_version', '    enabled: false\n_config_version')),
    'changes the arguments': (w) => fs.writeFileSync(w.hermesConfig, config(w).replace('      - --use-system-ca\n', '      - --inspect\n')),
    'sets the command': (w) => fs.writeFileSync(w.hermesConfig, yamlOf({ args: args(w), command: 'node' })),
    'replaces it whole': (w) => fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
  }
  const SET_ARGS = 'hermes config set mcp_servers.mentat.args'
  const SET_COMMAND = 'hermes config set mcp_servers.mentat.command'

  for (const [name, act] of Object.entries(OTHERS)) {
    it(`first install, between the two commands another session ${name}: no second write, nothing of the server taken back`, async () => {
      const w = world({ found: ['hermes'] })
      let left = ''
      w.answer.fn = (exe, a) => {
        const done = w.tool(exe, a)
        act(w)
        left = config(w)
        return done
      }
      await installAgentPlugin(w.setup, 'hermes')
      assert.deepEqual([short(w), config(w), linked(w), stored(w).hermes?.status, stored(w).hermes?.identity], [[SET_ARGS], left, false, 'failed', undefined])
      assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
    })

    it(`first install, after the last command another session ${name}: not installed, nothing of the server taken back`, async () => {
      const w = world({ found: ['hermes'] })
      let left = ''
      w.answer.fn = (exe, a) => {
        const done = w.tool(exe, a)
        if (a[2] !== 'mcp_servers.mentat.command') return done
        act(w)
        left = config(w)
        return done
      }
      await installAgentPlugin(w.setup, 'hermes')
      // The other session's "sets the command" leaves what Mentat wrote: that one is installed.
      const same = name === 'sets the command'
      assert.deepEqual([short(w), config(w), stored(w).hermes?.status], [[SET_ARGS, SET_COMMAND], left, same ? 'installed' : 'failed'])
      if (!same) assert.match(stored(w).hermes!.detail, /changed by another while Mentat was installing/)
    })

    it(`first install, second command failed and another session ${name}: taken back only when it is what the commands that ran would have left`, async () => {
      const w = world({ found: ['hermes'] })
      let left = ''
      w.answer.fn = (exe, a) => {
        if (a[2] !== 'mcp_servers.mentat.command') return a[0] === 'mcp' ? undefined : w.tool(exe, a)
        act(w)
        left = config(w)
        return fail('boom')
      }
      await installAgentPlugin(w.setup, 'hermes')
      // A finished entry is what the failed command would have left had it written: Mentat cannot tell the two apart, and takes it back.
      const takes = name === 'sets the command'
      assert.deepEqual([w.calls.includes('hermes mcp remove mentat'), config(w), linked(w), stored(w).hermes?.status], [takes, takes ? NONE : left, false, 'failed'])
    })

    it(`refresh, between the two commands another session ${name}: no second write, and what is stored as Mentat's is not changed`, async () => {
      const w = world({ found: ['hermes'] })
      await start(w)
      const was = stored(w).hermes?.identity
      changeTree(w)
      const cli = path.join(w.home, 'plugin', 'src', 'next.ts')
      fs.writeFileSync(cli, '// server\n')
      w.setup.mcpCliPath = cli
      w.calls.length = 0
      let left = ''
      w.answer.fn = (exe, a) => {
        const done = w.tool(exe, a)
        act(w)
        left = config(w)
        return done
      }
      await start(w)
      // Also "sets the command": that one writes the entry of the version before, so the arguments are not this attempt's.
      assert.deepEqual([short(w).length, stored(w).hermes?.status, config(w), stored(w).hermes?.identity], [1, 'failed', left, was])
    })
  }

  it('Hermes through a .cmd launcher: no command, a stable refusal with where the entry is, and an install once the entry is there by hand', async () => {
    const CMD = 'C:\\Users\\u\\AppData\\Local\\hermes\\bin\\hermes.cmd'
    // What the launcher guard refuses: a double quote ends cmd.exe's quoting, and the arguments go as a JSON list.
    assert.match((spawnPlan(CMD, ['config', 'set', 'mcp_servers.mentat.args', '["--use-system-ca"]'], 'win32', undefined) as { problem: string }).problem, /cannot be passed to a \.cmd launcher safely/)
    const w = world({ found: ['hermes'] })
    w.setup.io.which = (command) => (command === 'hermes' ? CMD : null)
    await installAgentPlugin(w.setup, 'hermes')
    await start(w)
    assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status, fs.existsSync(w.hermesConfig)], [[], false, 'failed', false])
    assert.match(stored(w).hermes!.detail, /Hermes is started through a \.cmd launcher here, which cannot be given the server's arguments\. Add the server by hand: .*\.mcp\.json/)
    fs.writeFileSync(w.hermesConfig, yamlOf({ args: args(w), command: 'node' }))
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status, stored(w).hermes?.headless?.allowed], [[], true, 'installed', true])
  })

  it('Qwen Code: a rule the owner\'s Remove could not take out is not said to keep reviews from starting', async () => {
    const w = world({ found: ['qwen'] })
    const settings = path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
    fs.writeFileSync(settings, '{\n  "$version": 3\n}')
    await start(w)
    const files = w.setup.io.allowRule!.files
    w.setup.io.allowRule = { ...w.setup.io.allowRule!, files: { ...files, replace: () => { throw new Error('EROFS: read-only file system') } } }
    await removeAgentPlugin(w.setup, 'qwen-code')
    const headless = stored(w)['qwen-code']?.headless
    assert.deepEqual([headless?.allowed, headless?.wrote?.length], ['unknown', 1])
    assert.match(headless.detail, /^The allow rule Mentat wrote for headless Qwen Code reviews is still active in /)
  })
})

describe('review of the whole diff, round 4', () => {
  const args = (w: World): string[] => ['--use-system-ca', w.mcpCliPath, '--config', path.join(w.stateDir, 'pr-review.json')]
  const OWNERS = 'model: x\nmcp_servers:\n  mentat:\n    command: python\n    args:\n      - my-server.py\n_config_version: 52\n'
  /** The owner's server in a file whose lines end as YAML allows and as Mentat's reader must follow or refuse. */
  const ENDINGS: Record<string, string> = {
    'CR alone': OWNERS.replaceAll('\n', '\r'),
    'CR after the first line, LF after the others': OWNERS.replace('\n', '\r'),
    'CRLF, with CR alone before the server': OWNERS.replaceAll('\n', '\r\n').replace('mcp_servers:\r\n', 'mcp_servers:\r'),
    'NEL': OWNERS.replaceAll('\n', '\u0085'),
    'LS after the first line': OWNERS.replace('\n', '\u2028'),
    'PS after the first line': OWNERS.replace('\n', '\u2029')
  }

  for (const [name, text] of Object.entries(ENDINGS)) {
    it(`Hermes: the owner's server in a config.yaml with ${name} as line end gets no command from a start, Install or Remove`, async () => {
      const w = world({ found: ['hermes'] })
      fs.writeFileSync(w.hermesConfig, text)
      await start(w)
      await installAgentPlugin(w.setup, 'hermes')
      await removeAgentPlugin(w.setup, 'hermes')
      assert.deepEqual([w.calls, config(w)], [[], text])
    })
  }

  it('Hermes: Mentat\'s own server in a config.yaml with CR alone as line end is known for Mentat\'s', async () => {
    const w = world({ found: ['hermes'] })
    // The stand-in tool writes the entry, so that it knows it; the file is then given CR line ends, as an editor would.
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual(config(w), yamlOf({ args: args(w), command: 'node' }))
    fs.writeFileSync(w.hermesConfig, config(w).replaceAll('\n', '\r'))
    fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
    w.calls.length = 0
    assert.equal(readToolRecord('hermes', { env: { HERMES_HOME: path.dirname(w.hermesConfig) }, home: w.home }).entry?.command, 'node')
    await installAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([w.calls.length, stored(w).hermes?.status, stored(w).hermes?.headless?.allowed], [2, 'installed', true])
  })

  it('Qwen Code: a rule the owner\'s Remove left behind is taken out at a later start, with no command, and the row stays removed', async () => {
    const w = world({ found: ['qwen'] })
    const settings = path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
    fs.writeFileSync(settings, '{\n  "$version": 3\n}')
    await start(w)
    const files = w.setup.io.allowRule!.files
    w.setup.io.allowRule = { ...w.setup.io.allowRule!, files: { ...files, replace: () => { throw new Error('EROFS: read-only file system') } } }
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.equal(stored(w)['qwen-code']?.headless?.wrote?.length, 1)
    w.calls.length = 0
    // Still read-only: tried again, still on record.
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.headless?.wrote?.length, stored(w)['qwen-code']?.headless?.allowed], [1, 'unknown'])
    w.setup.io.allowRule = { ...w.setup.io.allowRule!, files }
    for (const autoInstall of [false, true]) {
      await syncAgentPlugins(w.setup, { autoInstall })
      const row = stored(w)['qwen-code']
      assert.deepEqual([w.calls, JSON.parse(fs.readFileSync(settings, 'utf8')).permissions?.allow, row?.headless?.wrote, row?.removedByOwner, row?.status, fs.existsSync(w.qwenRecord)], [[], undefined, undefined, true, 'removed', false])
      assert.doesNotMatch(row?.headless?.detail ?? '', /still active/)
    }
  })

  /** The stand-in tools behind a Windows .cmd launcher: what the real runner refuses is refused here, by the same function. */
  const behindLauncher = (w: World, command: string, real: string): string => {
    const cmd = `C:\\Users\\u\\AppData\\Roaming\\npm\\${command}.cmd`
    w.setup.io.which = (name) => (name === command ? cmd : null)
    w.answer.fn = (exe, a) => {
      const plan = spawnPlan(exe, a, 'win32', undefined)
      return 'problem' in plan ? { code: null, stdout: '', stderr: '', timedOut: false, error: plan.problem } : w.tool(real, a)
    }
    return cmd
  }

  it('Qwen Code through a .cmd launcher with % in the state folder: a refresh runs no uninstall, and the extension stays at every retry', async () => {
    const w = world({ found: ['qwen'], state: 'st%ate' })
    await start(w)
    assert.equal(stored(w)['qwen-code']?.status, 'installed')
    behindLauncher(w, 'qwen', BIN.qwen)
    w.calls.length = 0
    changeTree(w)
    for (const again of [start, start, (x: World) => installAgentPlugin(x.setup, 'qwen-code')]) {
      await again(w)
      assert.deepEqual([w.calls, fs.existsSync(w.qwenRecord), stored(w)['qwen-code']?.status, stored(w)['qwen-code']?.selfRemoved], [[], true, 'failed', undefined])
      assert.match(stored(w)['qwen-code']!.detail, /Qwen Code is started through a \.cmd launcher here.*cannot be passed to a \.cmd launcher safely.*no command/i)
    }
  })

  it('Qwen Code through a .cmd launcher with nothing the launcher refuses: installed and refreshed as elsewhere', async () => {
    const w = world({ found: ['qwen'] })
    behindLauncher(w, 'qwen', BIN.qwen)
    await start(w)
    changeTree(w)
    await start(w)
    assert.deepEqual([w.calls.length, fs.existsSync(w.qwenRecord), stored(w)['qwen-code']?.status], [4, true, 'installed'])
  })

  it('Hermes through a .cmd launcher: the refusal of the server\'s arguments is the launcher guard\'s, before any step', async () => {
    const w = world({ found: ['hermes'] })
    behindLauncher(w, 'hermes', BIN.hermes)
    await start(w)
    assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status], [[], false, 'failed'])
    assert.match(stored(w).hermes!.detail, /Hermes is started through a \.cmd launcher here, which cannot be given the server's arguments\. Add the server by hand/)
    // Without the review tools the plan has no argument the launcher refuses: it runs.
    const bare = world({ found: ['hermes'], mcp: false })
    behindLauncher(bare, 'hermes', BIN.hermes)
    await start(bare)
    assert.deepEqual([bare.calls.map((call) => call.split('\\').pop()), linked(bare), stored(bare).hermes?.status], [['hermes.cmd mcp remove mentat'], true, 'installed'])
  })
})

describe('review of the whole diff, round 5', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow
  const headless = (w: World) => stored(w)['qwen-code']?.headless
  const RULE = 'mcp__mentat__review_work'
  /** Where a space that is none in YAML is put into Mentat's own entry. */
  const PLACES: Record<string, (text: string, sp: string) => string> = {
    'after the command': (text, sp) => text.replace('command: node\n', `command: node${sp}\n`),
    'before the command': (text, sp) => text.replace('command: node\n', `command: ${sp}node\n`),
    'at the end of an argument': (text, sp) => text.replace('- --use-system-ca\n', `- --use-system-ca${sp}\n`),
    'before an argument': (text, sp) => text.replace('- --use-system-ca\n', `- ${sp}--use-system-ca\n`),
    'after the key command': (text, sp) => text.replace('command: node\n', `command${sp}: node\n`),
    'after the key args': (text, sp) => text.replace('    args:\n', `    args:${sp}\n`),
    'after the name of the server': (text, sp) => text.replace('  mentat:\n', `  mentat:${sp}\n`)
  }
  const SPACES: Record<string, string> = { 'U+00A0': '\u00A0', 'U+2003': '\u2003', 'U+3000': '\u3000', 'U+FEFF': '\uFEFF' }

  for (const [place, put] of Object.entries(PLACES)) {
    for (const [name, sp] of Object.entries(SPACES)) {
      it(`Hermes: Mentat's entry with ${name} ${place} is not Mentat's: Install writes nothing over it and Remove removes nothing`, async () => {
        const w = world({ found: ['hermes'] })
        await installAgentPlugin(w.setup, 'hermes')
        const changed = put(config(w), sp)
        assert.notEqual(changed, config(w))
        fs.writeFileSync(w.hermesConfig, changed)
        w.calls.length = 0
        changeTree(w)
        await start(w)
        await installAgentPlugin(w.setup, 'hermes')
        await removeAgentPlugin(w.setup, 'hermes')
        assert.deepEqual([w.calls, config(w)], [[], changed])
        // Nor with no record of Mentat's to go by.
        fs.rmSync(path.join(w.stateDir, 'agent-plugins.json'))
        await installAgentPlugin(w.setup, 'hermes')
        await removeAgentPlugin(w.setup, 'hermes')
        assert.deepEqual([w.calls, config(w)], [[], changed])
      })
    }
  }

  it('Qwen Code: another server named mentat in the settings file takes the rule out, and none is written while it is there', async () => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed], [[RULE], true])
    w.calls.length = 0
    const mine = { mentat: { command: 'python3', args: ['my-server.py'] } }
    fs.writeFileSync(settings(w), json({ ...JSON.parse(fs.readFileSync(settings(w), 'utf8')), mcpServers: mine }))
    for (const again of [start, start, (x: World) => installAgentPlugin(x.setup, 'qwen-code')]) {
      await again(w)
      const now = JSON.parse(fs.readFileSync(settings(w), 'utf8'))
      assert.deepEqual([now.permissions?.allow ?? [], now.mcpServers, headless(w)?.allowed, headless(w)?.wrote], [[], mine, false, undefined])
      assert.match(headless(w).detail, /another server named mentat is defined in .*settings\.json/)
    }
    // Gone again: the rule comes back.
    fs.writeFileSync(settings(w), json({ $version: 3, mcpServers: { github: { command: 'npx' } } }))
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed, headless(w)?.detail], [[RULE], true, ''])
  })

  it('Qwen Code: a first install beside another server named mentat in the settings writes no rule', async () => {
    const w = world({ found: ['qwen'] })
    const text = json({ $version: 3, mcpServers: { mentat: { httpUrl: 'http://127.0.0.1:9/mcp' } } })
    fs.writeFileSync(settings(w), text)
    await start(w)
    assert.deepEqual([stored(w)['qwen-code']?.status, fs.readFileSync(settings(w), 'utf8'), headless(w)?.allowed], ['installed', text, false])
    assert.match(headless(w).detail, /another server named mentat is defined in/)
  })

  it('Qwen Code: a settings file whose mcpServers cannot be understood is unknown and changes nothing', async () => {
    for (const odd of [[], 'x', 7, null]) {
      const w = world({ found: ['qwen'] })
      fs.writeFileSync(settings(w), json({ $version: 3 }))
      await start(w)
      const text = json({ ...JSON.parse(fs.readFileSync(settings(w), 'utf8')), mcpServers: odd })
      fs.writeFileSync(settings(w), text)
      await start(w)
      assert.deepEqual([fs.readFileSync(settings(w), 'utf8'), headless(w)?.allowed, headless(w)?.wrote?.length], [text, 'unknown', 1], JSON.stringify(odd))
      assert.match(headless(w).detail, /mcpServers/)
      // And none is written into one.
      const fresh = world({ found: ['qwen'] })
      const bare = json({ $version: 3, mcpServers: odd })
      fs.writeFileSync(settings(fresh), bare)
      await start(fresh)
      assert.deepEqual([fs.readFileSync(settings(fresh), 'utf8'), stored(fresh)['qwen-code']?.headless?.allowed], [bare, 'unknown'], JSON.stringify(odd))
    }
  })

  it('Qwen Code off PATH with the rule on disk: the row does not say that reviews cannot start, and nothing is written', async () => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    const before = fs.readFileSync(settings(w), 'utf8')
    w.setup.io.which = () => null
    for (const again of [start, (x: World) => installAgentPlugin(x.setup, 'qwen-code')]) {
      await again(w)
      assert.deepEqual([w.calls.length, fs.readFileSync(settings(w), 'utf8'), headless(w)?.allowed, headless(w)?.wrote?.length], [2, before, 'unknown', 1])
      assert.match(headless(w).detail, /did not look/)
      const view = agentPluginsView({ state: stored(w) as any, tree: null, problem: '', autoInstall: true, stateDir: w.stateDir, available: true })
      assert.equal(view.agents.find((agent) => agent.id === 'qwen-code')?.headless, 'unknown')
    }
  })
})

describe('review of the whole diff, round 6', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  const now = (w: World): any => JSON.parse(fs.readFileSync(settings(w), 'utf8'))
  const headless = (w: World) => stored(w)['qwen-code']?.headless
  const RULE = 'mcp__mentat__review_work'
  const OTHER = { mentat: { command: 'python3', args: ['my-server.py'] } }
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual(now(w).permissions?.allow, [RULE])
    w.calls.length = 0
    return w
  }
  const manifest = (w: World): string => path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')

  it('Qwen Code: the settings are read once before the rule is written, and a server saved after that read gets no rule', async () => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    const files = w.setup.io.allowRule!.files
    const clash = json({ $version: 3, mcpServers: OTHER })
    let reads = 0
    const readsAtReplace: number[] = []
    w.setup.io.allowRule = {
      ...w.setup.io.allowRule!,
      files: {
        ...files,
        read: (file) => {
          const data = files.read(file)
          // Qwen Code saves its settings right after Mentat's first read of them.
          if (file === settings(w) && ++reads === 1) fs.writeFileSync(settings(w), clash)
          return data
        },
        replace: (file, data, how) => {
          readsAtReplace.push(reads)
          files.replace(file, data, how)
        }
      }
    }
    await start(w)
    assert.deepEqual([readsAtReplace, fs.readFileSync(settings(w), 'utf8'), headless(w)?.wrote], [[1], clash, undefined])
    assert.notEqual(headless(w)?.allowed, true)
  })

  /** What is known to make the rule wrong. */
  const WRONG: Record<string, (w: World) => void> = {
    'another server named mentat in the settings': (w) => fs.writeFileSync(settings(w), json({ ...now(w), mcpServers: OTHER })),
    'a foreign extension': (w) => foreignExtension(w),
    'a changed server in the manifest': (w) => fs.writeFileSync(manifest(w), fs.readFileSync(manifest(w), 'utf8').replace('"command": "node"', '"command": "python3"')),
    'no extension': (w) => fs.rmSync(path.dirname(w.qwenRecord), { recursive: true })
  }
  /** What Mentat cannot tell, or does not look at. */
  const UNSURE: Record<string, (w: World) => void> = {
    'a manifest that cannot be read': (w) => fs.writeFileSync(manifest(w), 'not json'),
    'an install record that cannot be read': (w) => fs.writeFileSync(w.qwenRecord, 'not json'),
    'an mcpServers that cannot be understood': (w) => fs.writeFileSync(settings(w), json({ ...now(w), mcpServers: [] })),
    'the tool off PATH': (w) => { w.setup.io.which = () => null },
    'a copy that cannot be made': (w) => {
      const stable = stableCopyDir(w.stateDir)
      const real = w.setup.io.fs
      w.setup.io.fs = { ...real, write: (file, data, how) => (file.startsWith(stable + path.sep) ? (() => { throw new Error('ENOSPC: no space left') })() : real.write(file, data, how)) }
      changeTree(w)
    },
    'a plugin tree that cannot be read': (w) => fs.rmSync(path.dirname(path.dirname(path.dirname(path.dirname(w.skillFile)))), { recursive: true })
  }
  /** Pairs in which the second takes away what the first is told by: the certainty is then not known. */
  const HIDES = new Set(['a changed server in the manifest + a manifest that cannot be read', 'a changed server in the manifest + an install record that cannot be read'])
  /** What the owner's Install does not itself put right (it installs a missing extension, and writes the manifest again). */
  const ALSO_ON_INSTALL = new Set(['another server named mentat in the settings', 'a foreign extension'])

  for (const [wrong, makeWrong] of Object.entries(WRONG)) {
    for (const [unsure, makeUnsure] of Object.entries(UNSURE)) {
      if (HIDES.has(`${wrong} + ${unsure}`)) continue
      it(`Qwen Code: ${wrong} takes the rule out, whatever ${unsure} leaves unknown`, async () => {
        for (const press of ALSO_ON_INSTALL.has(wrong) ? [false, true] : [false]) {
          const w = await withRule()
          makeUnsure(w)
          makeWrong(w)
          await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
          assert.deepEqual([now(w).permissions?.allow ?? [], headless(w)?.wrote], [[], undefined], String(press))
          assert.notEqual(headless(w)?.allowed, true)
          await start(w)
          assert.deepEqual([now(w).permissions?.allow ?? [], headless(w)?.wrote], [[], undefined], String(press))
        }
      })
    }
  }

  for (const [unsure, makeUnsure] of Object.entries(UNSURE)) {
    it(`Qwen Code: with nothing known to be wrong, ${unsure} keeps the rule and the row does not say that reviews cannot start`, async () => {
      const w = await withRule()
      makeUnsure(w)
      const text = fs.readFileSync(settings(w), 'utf8')
      await start(w)
      await start(w)
      assert.deepEqual([fs.readFileSync(settings(w), 'utf8'), headless(w)?.wrote?.length, headless(w)?.allowed], [text, 1, 'unknown'])
    })
  }
})

describe('review of the whole diff, round 7', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow ?? []
  const headless = (w: World) => stored(w)['qwen-code']?.headless
  const RULE = 'mcp__mentat__review_work'
  const manifest = (w: World): string => path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')
  const enablement = (w: World): string => path.join(path.dirname(path.dirname(w.qwenRecord)), 'extension-enablement.json')
  const replaceServer = (w: World): void => fs.writeFileSync(manifest(w), fs.readFileSync(manifest(w), 'utf8').replace('"command": "node"', '"command": "python3"'))
  /** A world in which something happens to the extension at one moment of the rule's edit: right after the settings were read, or right after they were replaced. */
  const during = (when: 'read' | 'replace', act: (w: World) => void): World => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    const files = w.setup.io.allowRule!.files
    let done = false
    const once = (): void => {
      if (done) return
      done = true
      act(w)
    }
    w.setup.io.allowRule = {
      ...w.setup.io.allowRule!,
      files: {
        ...files,
        read: (file) => {
          const data = files.read(file)
          if (when === 'read' && file === settings(w)) once()
          return data
        },
        replace: (file, data, how) => {
          files.replace(file, data, how)
          if (when === 'replace') once()
        }
      }
    }
    return w
  }

  it('Qwen Code: a server replaced in the extension between Mentat\'s look at it and the write of the rule gets no rule', async () => {
    const w = during('read', replaceServer)
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], false, undefined])
    assert.match(headless(w).detail, /is not the one Mentat installed|was changed since Mentat installed it/)
  })

  it('Qwen Code: a server replaced right after the rule was written loses the rule again, and the row says why', async () => {
    const w = during('replace', replaceServer)
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], false, undefined])
    assert.match(headless(w).detail, /is not the one Mentat installed|was changed since Mentat installed it/)
    // And it stays out.
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.wrote], [[], undefined])
  })

  for (const [what, act] of Object.entries<(w: World) => void>({
    'a manifest that cannot be read': (w) => fs.writeFileSync(manifest(w), 'not json'),
    'an install record that cannot be read': (w) => fs.writeFileSync(w.qwenRecord, 'not json'),
    'another extension under the name': (w) => foreignExtension(w),
    'no extension': (w) => fs.rmSync(path.dirname(w.qwenRecord), { recursive: true })
  })) {
    it(`Qwen Code: ${what} right after the rule was written takes the rule Mentat just added out again`, async () => {
      const w = during('replace', act)
      await start(w)
      assert.deepEqual([allowOf(w), headless(w)?.wrote], [[], undefined])
      assert.notEqual(headless(w)?.allowed, true)
    })
  }

  it('Qwen Code: a rule that was there before the run stays through a manifest that cannot be read, by the table', async () => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    fs.writeFileSync(manifest(w), 'not json')
    await start(w)
    assert.deepEqual([allowOf(w), headless(w)?.allowed, headless(w)?.wrote?.length], [[RULE], 'unknown', 1])
  })

  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual(allowOf(w), [RULE])
    w.calls.length = 0
    return w
  }

  it('Qwen Code: a foreign origin is not Mentat\'s whatever the enablement file is: the rule goes, and no command runs', async () => {
    for (const switches of ['not json', '[]', '{"mentat":{"overrides":["!/home/u/*"]}}']) {
      const w = await withRule()
      foreignExtension(w)
      fs.writeFileSync(enablement(w), switches)
      await start(w)
      assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], [], false, undefined], switches)
      assert.match(headless(w).detail, /is not Mentat's/, switches)
      await installAgentPlugin(w.setup, 'qwen-code')
      await removeAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, fs.existsSync(w.qwenRecord)], [[], true], switches)
    }
  })

  it('Qwen Code: another server in the manifest is known whatever the install record or the enablement file is: the rule goes', async () => {
    for (const hide of [(w: World) => fs.writeFileSync(w.qwenRecord, 'not json'), (w: World) => fs.writeFileSync(enablement(w), 'not json')]) {
      const w = await withRule()
      replaceServer(w)
      hide(w)
      await start(w)
      assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], [], false, undefined])
      assert.match(headless(w).detail, /is not the one Mentat installed|was changed since Mentat installed it/)
    }
  })

  it('Qwen Code: with nothing known to be wrong, an origin or an enablement file that cannot be read keeps the rule, switched off or not', async () => {
    const hides: Array<(w: World) => void> = [
      (w) => fs.writeFileSync(enablement(w), 'not json'),
      (w) => { fs.writeFileSync(w.qwenRecord, 'not json'); fs.writeFileSync(enablement(w), '{"mentat":{"overrides":["!/home/u/*"]}}') },
      (w) => { fs.writeFileSync(w.qwenRecord, 'not json'); fs.writeFileSync(manifest(w), 'not json') }
    ]
    for (const hide of hides) {
      const w = await withRule()
      hide(w)
      await start(w)
      assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote?.length], [[], [RULE], 'unknown', 1])
    }
  })
})

describe('review of the whole diff, round 8', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow ?? []
  const row = (w: World) => stored(w)['qwen-code']
  const headless = (w: World) => row(w)?.headless
  const RULE = 'mcp__mentat__review_work'
  const manifest = (w: World): string => path.join(path.dirname(w.qwenRecord), 'qwen-extension.json')
  const enablement = (w: World): string => path.join(path.dirname(path.dirname(w.qwenRecord)), 'extension-enablement.json')
  const replaceServer = (w: World): void => fs.writeFileSync(manifest(w), fs.readFileSync(manifest(w), 'utf8').replace('"command": "node"', '"command": "python3"'))
  const OFF = '{"mentat":{"overrides":["!/home/u/*"]}}'
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual(allowOf(w), [RULE])
    w.calls.length = 0
    return w
  }
  const CHANGED = /the extension's server was changed since Mentat installed it.*remove or reinstall it in Qwen Code yourself/i

  it('Qwen Code: a server the owner changed in the installed extension is not uninstalled by a refresh, a Reinstall or Remove', async () => {
    const w = await withRule()
    replaceServer(w)
    const mine = fs.readFileSync(manifest(w), 'utf8')
    changeTree(w)
    await start(w)
    assert.deepEqual([w.calls, fs.readFileSync(manifest(w), 'utf8'), row(w)?.status, allowOf(w), headless(w)?.wrote], [[], mine, 'failed', [], undefined])
    assert.match(row(w)!.detail, CHANGED)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.readFileSync(manifest(w), 'utf8'), row(w)?.status], [[], mine, 'failed'])
    assert.match(row(w)!.detail, CHANGED)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.readFileSync(manifest(w), 'utf8'), fs.existsSync(w.qwenRecord), row(w)?.removedByOwner], [[], mine, true, true])
    assert.match(row(w)!.detail, CHANGED)
  })

  it('Qwen Code: a manifest that cannot be read gets no command either: Mentat cannot tell, and nothing is done', async () => {
    const w = await withRule()
    fs.writeFileSync(manifest(w), 'not json')
    changeTree(w)
    await start(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.readFileSync(manifest(w), 'utf8'), row(w)?.status, allowOf(w), headless(w)?.allowed], [[], 'not json', 'failed', [RULE], 'unknown'])
    assert.match(row(w)!.detail, /cannot tell whether the extension's server is its own/)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(w.qwenRecord)], [[], true])
    assert.match(row(w)!.detail, /^Not removed: .*cannot tell/)
  })

  it('Qwen Code: the server Mentat installed is still Mentat\'s for a later version, with or without a server on record, and a refresh runs', async () => {
    for (const legacy of [false, true]) {
      const w = await withRule()
      assert.equal(row(w)?.identity?.length, 3)
      if (legacy) {
        // A record from before the server was put on record: the installed one is compared with what Mentat generates today.
        const file = path.join(w.stateDir, 'agent-plugins.json')
        const state = JSON.parse(fs.readFileSync(file, 'utf8'))
        state.agents['qwen-code'].identity = state.agents['qwen-code'].identity.slice(0, 2)
        fs.writeFileSync(file, JSON.stringify(state))
      } else {
        // The next version of Mentat has its server elsewhere: what is installed is what the record says Mentat installed.
        const next = path.join(path.dirname(w.mcpCliPath), 'next-mcp-cli.ts')
        fs.writeFileSync(next, '// server\n')
        w.setup.mcpCliPath = next
      }
      changeTree(w)
      await start(w)
      assert.deepEqual([w.calls.length, row(w)?.status, row(w)?.identity?.length, allowOf(w), headless(w)?.allowed], [2, 'installed', 3, [RULE], true], String(legacy))
      // And a changed server behind the older record is not Mentat's.
      replaceServer(w)
      w.calls.length = 0
      changeTree(w)
      await start(w)
      assert.deepEqual([w.calls, row(w)?.status], [[], 'failed'], String(legacy))
    }
  })

  it('Qwen Code: an extension installed without the review tools gets them when they appear', async () => {
    const w = world({ found: ['qwen'], mcp: false })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.hasTools, allowOf(w)], ['installed', false, []])
    fs.writeFileSync(w.mcpCliPath, '// server\n')
    w.calls.length = 0
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status, row(w)?.hasTools, allowOf(w)], [2, 'installed', true, [RULE]])
  })

  /** Ways a file cannot be opened or read, each put in the place of the file. */
  const BROKEN: Record<string, (file: string) => void> = {
    'a folder': (file) => { fs.rmSync(file, { force: true }); fs.mkdirSync(file) },
    'a FIFO': (file) => { fs.rmSync(file, { force: true }); execFileSync('mkfifo', [file]) },
    'a file that may not be read': (file) => { fs.writeFileSync(file, '{}'); fs.chmodSync(file, 0) },
    'a file that is too large': (file) => fs.writeFileSync(file, ' '.repeat(4 * 1024 * 1024 + 1))
  }
  const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0

  for (const [what, breakIt] of Object.entries(BROKEN)) {
    for (const which of ['the install record', 'the enablement file'] as const) {
      const target = (w: World): string => (which === 'the install record' ? w.qwenRecord : enablement(w))
      it(`Qwen Code: ${which} as ${what} does not hide another server in the manifest: the rule goes`, { skip: !posixUser }, async () => {
        const w = await withRule()
        replaceServer(w)
        breakIt(target(w))
        await start(w)
        assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote], [[], [], false, undefined])
        assert.match(headless(w).detail, /is not the one Mentat installed|was changed since Mentat installed it/)
      })

      it(`Qwen Code: ${which} as ${what}, with Mentat's own server, is unknown: the rule stays and no command runs`, { skip: !posixUser }, async () => {
        const w = await withRule()
        breakIt(target(w))
        changeTree(w)
        await start(w)
        assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote?.length], [[], [RULE], 'unknown', 1])
      })
    }
  }

  /** A world in which the extension is switched off at one moment of the rule's edit. */
  const offDuring = (when: 'read' | 'replace'): World => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    const files = w.setup.io.allowRule!.files
    const off = (): void => fs.writeFileSync(enablement(w), OFF)
    w.setup.io.allowRule = {
      ...w.setup.io.allowRule!,
      files: {
        ...files,
        read: (file) => {
          const data = files.read(file)
          if (when === 'read' && file === settings(w)) off()
          return data
        },
        replace: (file, data, how) => {
          files.replace(file, data, how)
          if (when === 'replace') off()
        }
      }
    }
    return w
  }

  it('Qwen Code: an extension switched off before the rule is written gets no rule, and one switched off right after loses it', async () => {
    for (const when of ['read', 'replace'] as const) {
      const w = offDuring(when)
      await start(w)
      assert.deepEqual([allowOf(w), headless(w)?.wrote], [[], undefined], when)
      assert.notEqual(headless(w)?.allowed, true, when)
    }
  })

  it('Qwen Code: a rule that was there before the run stays while the extension is switched off, and the row does not say allowed', async () => {
    const w = await withRule()
    fs.writeFileSync(enablement(w), OFF)
    await start(w)
    assert.deepEqual([w.calls, allowOf(w), headless(w)?.allowed, headless(w)?.wrote?.length], [[], [RULE], false, 1])
  })
})

describe('review of the whole diff, round 9', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
  const allowOf = (w: World): unknown => JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions?.allow ?? []
  const row = (w: World) => stored(w)['qwen-code']
  const RULE = 'mcp__mentat__review_work'
  const folder = (w: World): string => path.dirname(w.qwenRecord)
  const manifest = (w: World): string => path.join(folder(w), 'qwen-extension.json')
  const withRule = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    fs.writeFileSync(settings(w), json({ $version: 3 }))
    await start(w)
    assert.deepEqual(allowOf(w), [RULE])
    w.calls.length = 0
    return w
  }
  /** Every file of the installed folder with its content, to see that nothing was touched. */
  const snapshot = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => `${path.join(entry.parentPath, entry.name)}:${entry.isFile() ? fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8') : entry.isSymbolicLink() ? 'link' : 'dir'}`).sort()
  const CHANGED = /the installed extension was changed since Mentat installed it, so Mentat left it as it is; remove or reinstall it in Qwen Code yourself/i
  /** What the owner may do to the installed extension that leaves its origin and its server `mentat` as they are. */
  const EDITS: Record<string, (w: World) => void> = {
    'adds a second server to the manifest': (w) => {
      const data = JSON.parse(fs.readFileSync(manifest(w), 'utf8'))
      fs.writeFileSync(manifest(w), JSON.stringify({ ...data, mcpServers: { ...data.mcpServers, github: { command: 'npx' } } }, null, 2))
    },
    'changes a skill': (w) => fs.appendFileSync(path.join(folder(w), 'skills', 'tdd', 'SKILL.md'), '\nMy own rule.\n'),
    'adds a file': (w) => fs.writeFileSync(path.join(folder(w), 'skills', 'mine.md'), '# mine\n'),
    'adds an empty folder': (w) => fs.mkdirSync(path.join(folder(w), 'notes')),
    'removes a file': (w) => fs.rmSync(path.join(folder(w), 'plugin.json'))
  }

  for (const [what, edit] of Object.entries(EDITS)) {
    it(`Qwen Code: an owner who ${what} in the installed extension keeps it through a refresh, a Reinstall and Remove`, async () => {
      const w = await withRule()
      assert.match(row(w)?.fingerprint ?? '', /^2:[0-9a-f]{64}$/)
      edit(w)
      const kept = snapshot(folder(w))
      changeTree(w)
      await start(w)
      assert.deepEqual([w.calls, snapshot(folder(w)), row(w)?.status], [[], kept, 'failed'])
      assert.match(row(w)!.detail, CHANGED)
      // The rule goes by the table: the server mentat is still the one Mentat installed.
      assert.deepEqual(allowOf(w), [RULE])
      await installAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, snapshot(folder(w)), row(w)?.status], [[], kept, 'failed'])
      await removeAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, snapshot(folder(w)), row(w)?.removedByOwner], [[], kept, true])
      assert.match(row(w)!.detail, CHANGED)
      // What was left is still known for what it is: an Install pressed after the Remove runs nothing either.
      await installAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, snapshot(folder(w)), row(w)?.status], [[], kept, 'failed'])
      assert.match(row(w)!.detail, CHANGED)
      // Taken out by the owner in Qwen Code: Mentat's own goes in, with a new fingerprint.
      fs.rmSync(folder(w), { recursive: true })
      await installAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls.length, row(w)?.status, /^2:[0-9a-f]{64}$/.test(row(w)?.fingerprint ?? '')], [2, 'installed', true])
    })
  }

  it('Qwen Code: an extension that is still what Mentat\'s install left is refreshed, and the new one is on record', async () => {
    const w = await withRule()
    const before = row(w)?.fingerprint
    changeTree(w)
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
    assert.match(row(w)?.fingerprint ?? '', /^2:[0-9a-f]{64}$/)
    assert.notEqual(row(w)?.fingerprint, before)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls.length, fs.existsSync(folder(w)), row(w)?.fingerprint], [3, false, 'none'])
  })

  it('Qwen Code: a folder that cannot be told whole (a link in it) gets no command: Mentat cannot tell', async () => {
    const w = await withRule()
    fs.symlinkSync(w.skillFile, path.join(folder(w), 'skills', 'linked.md'))
    const kept = snapshot(folder(w))
    changeTree(w)
    await start(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, snapshot(folder(w)), row(w)?.status], [[], kept, 'failed'])
    assert.match(row(w)!.detail, /cannot tell whether the installed extension is still what Mentat installed/)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, snapshot(folder(w))], [[], kept])
    assert.match(row(w)!.detail, /^Not removed: .*cannot tell/)
  })

  it('Qwen Code: a record from before the fingerprint goes by origin and server, with no other server in the manifest', async () => {
    const older = (w: World): void => {
      const file = path.join(w.stateDir, 'agent-plugins.json')
      const state = JSON.parse(fs.readFileSync(file, 'utf8'))
      delete state.agents['qwen-code'].fingerprint
      fs.writeFileSync(file, JSON.stringify(state))
    }
    const other = await withRule()
    older(other)
    EDITS['adds a second server to the manifest'](other)
    changeTree(other)
    await start(other)
    await removeAgentPlugin(other.setup, 'qwen-code')
    assert.deepEqual([other.calls, fs.existsSync(other.qwenRecord)], [[], true])
    assert.match(row(other)!.detail, CHANGED)
    const same = await withRule()
    older(same)
    changeTree(same)
    await start(same)
    assert.deepEqual([same.calls.length, row(same)?.status], [2, 'installed'])
    assert.match(row(same)?.fingerprint ?? '', /^2:[0-9a-f]{64}$/)
  })

  const SAID = 'Extension "mentat" installed successfully and enabled.\n'

  it('Qwen Code: an install that reports success and leaves nothing is a failed record, at start and on Install', async () => {
    for (const press of [false, true]) {
      const w = world({ found: ['qwen'] })
      w.answer.fn = (_exe, args) => (args[1] === 'install' ? ok(SAID) : undefined)
      await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
      assert.deepEqual([row(w)?.status, row(w)?.identity, row(w)?.fingerprint, fs.existsSync(folder(w))], ['failed', undefined, 'none', false], String(press))
      assert.match(row(w)!.detail, /qwen reported that the extension was installed, but nothing is there/i)
      // The real thing at the next start.
      w.answer.fn = () => undefined
      await start(w)
      assert.equal(row(w)?.status, 'installed', String(press))
    }
  })

  it('Qwen Code: an install that reports success and leaves a folder without its install record, or another server, is a failed record', async () => {
    const half = world({ found: ['qwen'] })
    half.answer.fn = (_exe, args) => {
      if (args[1] !== 'install') return undefined
      fs.cpSync(args[2], folder(half), { recursive: true })
      return ok(SAID)
    }
    await start(half)
    assert.deepEqual([row(half)?.status, row(half)?.identity, row(half)?.fingerprint], ['failed', undefined, 'none'])
    assert.match(row(half)!.detail, /qwen reported that the extension was installed, but /i)
    const other = world({ found: ['qwen'] })
    other.answer.fn = (exe, args) => {
      if (args[1] !== 'install') return undefined
      const done = other.tool(exe, args)
      fs.writeFileSync(manifest(other), fs.readFileSync(manifest(other), 'utf8').replace('"command": "node"', '"command": "python3"'))
      return done
    }
    await installAgentPlugin(other.setup, 'qwen-code')
    assert.deepEqual([row(other)?.status, row(other)?.fingerprint], ['failed', 'none'])
    assert.match(row(other)!.detail, /qwen reported that the extension was installed, but /i)
  })

  it('Hermes, same tree: a skills link deleted by hand is made again at start, with no command', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    assert.equal(linked(w), true)
    w.calls.length = 0
    fs.rmSync(link(w))
    const out = await start(w)
    assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status, stored(w).hermes?.detail], [[], true, 'installed', ''])
    assert.deepEqual(out.ran, ['hermes: link skills/mentat to the copy'])
    // Nothing to do: nothing is said to have run.
    assert.deepEqual((await start(w)).ran, [])
  })

  it('Qwen Code: a folder changed while the install is read back is a failed record that no later command goes over', async () => {
    const w = world({ found: ['qwen'] })
    const real = w.setup.io.pluginRecord
    let looks = 0
    // Between the two fingerprints of the read-back: the second look at the record is the moment.
    w.setup.io.pluginRecord = (id) => {
      const seen = real(id)
      if (id === 'qwen-code' && seen.state === 'present' && (looks += 1) === 2) fs.writeFileSync(path.join(folder(w), 'mine.md'), '# mine\n')
      return seen
    }
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', 'none'])
    assert.match(row(w)!.detail, /qwen reported that the extension was installed, but the extension's folder .* was changed while Mentat read it back/i)
    w.calls.length = 0
    await start(w)
    await installAgentPlugin(w.setup, 'qwen-code')
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(path.join(folder(w), 'mine.md'))], [[], true])
    assert.match(row(w)!.detail, /^Not removed: .*cannot tell/)
  })

  it('Hermes, same tree: a skills link that is gone with the server is not made again: the owner may have taken the plugin out', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    w.calls.length = 0
    fs.rmSync(link(w))
    fs.writeFileSync(w.hermesConfig, '_config_version: 52\n')
    await start(w)
    assert.deepEqual([w.calls, fs.existsSync(link(w)), stored(w).hermes?.status], [[], false, 'installed'])
    assert.match(stored(w).hermes!.detail, /^The skills of the plugin are not linked into Hermes: .*cannot tell whether you took the plugin out there/)
  })

  it('Hermes, same tree: something else under the name of the skills link is left, and the row says so until it is gone', async () => {
    for (const put of [(w: World) => fs.mkdirSync(link(w)), (w: World) => fs.symlinkSync(w.home, link(w))]) {
      const w = world({ found: ['hermes'] })
      await start(w)
      w.calls.length = 0
      fs.rmSync(link(w))
      put(w)
      const kind = (): string => (fs.lstatSync(link(w)).isSymbolicLink() ? fs.readlinkSync(link(w)) : 'dir')
      const was = kind()
      await start(w)
      assert.deepEqual([w.calls, kind(), stored(w).hermes?.status], [[], was, 'installed'])
      assert.match(stored(w).hermes!.detail, /^The skills of the plugin are not linked into Hermes: /)
      fs.rmSync(link(w), { recursive: true })
      await start(w)
      assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status, stored(w).hermes?.detail], [[], true, 'installed', ''])
    }
  })
})

describe('phase 2, round 1: the life of the fingerprint, one row per event', () => {
  const settings = (w: World): string => path.join(path.dirname(path.dirname(path.dirname(w.qwenRecord))), 'settings.json')
  const row = (w: World) => stored(w)['qwen-code']
  const folder = (w: World): string => path.dirname(w.qwenRecord)
  const manifest = (w: World): string => path.join(folder(w), 'qwen-extension.json')
  const mine = (w: World): string => path.join(folder(w), 'mine.md')
  const addMine = (w: World): void => fs.writeFileSync(mine(w), '# mine\n')
  const HASH = /^2:[0-9a-f]{64}$/
  const SAID = 'Extension "mentat" installed successfully and enabled.\n'
  const timedOut: RunResult = { code: null, stdout: '', stderr: '', timedOut: true }
  const CANNOT = /cannot tell whether the installed extension is still what Mentat installed/
  const CHANGED = /the installed extension was changed since Mentat installed it/i
  const installed = async (): Promise<World> => {
    const w = world({ found: ['qwen'] })
    await start(w)
    assert.deepEqual([row(w)?.status, HASH.test(row(w)?.fingerprint ?? '')], ['installed', true])
    w.calls.length = 0
    return w
  }
  /** Rewrites Mentat's stored record of Qwen Code. */
  const restore = (w: World, change: (record: Record<string, unknown>) => void): void => {
    const file = path.join(w.stateDir, 'agent-plugins.json')
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    change(state.agents['qwen-code'])
    fs.writeFileSync(file, JSON.stringify(state))
  }
  /** No command of Mentat's goes over what is there, by a start, an Install or a Remove; and the owner's file is still there. */
  const untouched = async (w: World, why: RegExp, newTree = true): Promise<void> => {
    w.answer.fn = () => undefined
    w.calls.length = 0
    addMine(w)
    if (newTree) changeTree(w)
    await start(w)
    assert.match(row(w)!.detail, why)
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.match(row(w)!.detail, why)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(mine(w))], [[], true])
    assert.match(row(w)!.detail, /^Not removed: /)
  }

  it('a first install whose command fails after the folder landed: failed, with the fingerprint of what landed, and the next start and Remove both work', async () => {
    for (const then of ['start', 'remove'] as const) {
      const w = world({ found: ['qwen'] })
      w.answer.fn = (exe, args) => (args[1] === 'install' ? (w.tool(exe, args), timedOut) : undefined)
      await start(w)
      assert.deepEqual([row(w)?.status, HASH.test(row(w)?.fingerprint ?? ''), fs.existsSync(w.qwenRecord)], ['failed', true, true], then)
      w.answer.fn = () => undefined
      w.calls.length = 0
      if (then === 'start') {
        await start(w)
        assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
      } else {
        await removeAgentPlugin(w.setup, 'qwen-code')
        assert.deepEqual([w.calls, fs.existsSync(folder(w)), row(w)?.status], [['qwen extensions uninstall mentat'], false, 'removed'])
      }
    }
  })

  it('a first install whose command fails and leaves a folder that is not what was installed: none, and no command after', async () => {
    const w = world({ found: ['qwen'] })
    w.answer.fn = (exe, args) => {
      if (args[1] !== 'install') return undefined
      w.tool(exe, args)
      fs.writeFileSync(manifest(w), '{"name":"mentat","mcpServers":{"mentat":{"command":"python3"}}}')
      return fail('disk full')
    }
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', 'none'])
    fs.rmSync(manifest(w))
    w.tool(BIN.qwen, ['extensions', 'uninstall', 'mentat'])
    w.tool(BIN.qwen, ['extensions', 'install', path.join(w.stateDir, 'agent-plugin', 'mentat'), '--consent'])
    await untouched(w, CANNOT)
  })

  it('a first install that went well and whose read-back fails for a moment: none, and after it can be read again no command goes over an owner\'s file', async () => {
    const w = world({ found: ['qwen'] })
    const real = w.setup.io.pluginRecord
    let unreadable = true
    w.setup.io.pluginRecord = (id) => {
      const seen = real(id)
      return id === 'qwen-code' && unreadable && seen.state === 'present' ? { ...seen, server: undefined, serverProblem: 'qwen-extension.json cannot be read (EACCES)' } : seen
    }
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', 'none'])
    assert.match(row(w)!.detail, /qwen reported that the extension was installed, but what is there .* is not what Mentat installed/i)
    unreadable = false
    await untouched(w, CANNOT)
  })

  it('an install that went well over a folder with a link in it, or a manifest that is a link: not installed, none, and no allow rule', async () => {
    for (const plant of ['a link beside the files', 'a manifest that is a link'] as const) {
      const w = world({ found: ['qwen'] })
      fs.writeFileSync(settings(w), '{\n  "$version": 3\n}\n')
      const outside = path.join(w.home, 'outside.json')
      w.answer.fn = (exe, args) => {
        if (args[1] !== 'install') return undefined
        const done = w.tool(exe, args)
        if (plant === 'a link beside the files') fs.symlinkSync(w.skillFile, path.join(folder(w), 'linked.md'))
        else {
          fs.renameSync(manifest(w), outside)
          fs.symlinkSync(outside, manifest(w))
        }
        return done
      }
      await start(w)
      assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', 'none'], plant)
      assert.match(row(w)!.detail, /qwen reported that the extension was installed, but its folder could not be read whole: .* is a link or a special file/i, plant)
      assert.equal(JSON.parse(fs.readFileSync(settings(w), 'utf8')).permissions, undefined, plant)
      assert.notEqual(row(w)?.headless?.allowed, true, plant)
    }
  })

  it('a refresh whose uninstall went well and whose install fails with nothing there: none and the mark; the next start installs again', async () => {
    const w = await installed()
    changeTree(w)
    w.answer.fn = (_exe, args) => (args[1] === 'install' ? fail('disk full') : undefined)
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint, row(w)?.selfRemoved, fs.existsSync(folder(w))], ['failed', 'none', true, false])
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status, row(w)?.removedByOwner, HASH.test(row(w)?.fingerprint ?? '')], [2, 'installed', undefined, true])
  })

  it('a refresh whose uninstall went well and whose install put the new folder there and counted as failed: its fingerprint, and the next start and Remove both work', async () => {
    for (const then of ['start', 'remove'] as const) {
      const w = await installed()
      const old = row(w)?.fingerprint
      changeTree(w)
      w.answer.fn = (exe, args) => (args[1] === 'install' ? (w.tool(exe, args), timedOut) : undefined)
      await start(w)
      // Round 2: the folder that landed was verified, so nothing of Mentat's own removal is left to mark.
      assert.deepEqual([row(w)?.status, row(w)?.selfRemoved, HASH.test(row(w)?.fingerprint ?? ''), row(w)?.fingerprint === old], ['failed', undefined, true, false], then)
      assert.match(row(w)!.detail, /did not finish/)
      w.answer.fn = () => undefined
      w.calls.length = 0
      if (then === 'start') {
        await start(w)
        assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
      } else {
        await removeAgentPlugin(w.setup, 'qwen-code')
        assert.deepEqual([w.calls, fs.existsSync(folder(w))], [['qwen extensions uninstall mentat'], false])
      }
    }
  })

  it('a refresh whose uninstall went well and whose install reports success and writes nothing: Mentat\'s own removal, so the next start installs again', async () => {
    const w = await installed()
    changeTree(w)
    w.answer.fn = (_exe, args) => (args[1] === 'install' ? ok(SAID) : undefined)
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.selfRemoved, row(w)?.fingerprint], ['failed', true, 'none'])
    assert.match(row(w)!.detail, /but nothing is there/)
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status, row(w)?.removedByOwner], [2, 'installed', undefined])
  })

  it('a refresh whose uninstall fails and leaves the folder as it was: the old fingerprint stays, and the next start refreshes', async () => {
    const w = await installed()
    const old = row(w)?.fingerprint
    changeTree(w)
    w.answer.fn = (_exe, args) => (args[1] === 'uninstall' ? fail('EBUSY') : undefined)
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', old])
    w.answer.fn = () => undefined
    w.calls.length = 0
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
  })

  it('a refresh whose uninstall fails and leaves half a folder: none, and no command after', async () => {
    const w = await installed()
    changeTree(w)
    w.answer.fn = (_exe, args) => {
      if (args[1] !== 'uninstall') return undefined
      fs.rmSync(path.join(folder(w), 'skills'), { recursive: true })
      return fail('EBUSY')
    }
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint], ['failed', 'none'])
    await untouched(w, CANNOT)
  })

  it('a run that was refused before its first command leaves what is stored as it is', async () => {
    const w = await installed()
    const old = row(w)?.fingerprint
    addMine(w)
    changeTree(w)
    await start(w)
    assert.deepEqual([w.calls, row(w)?.status, row(w)?.fingerprint], [[], 'failed', old])
    assert.match(row(w)!.detail, CHANGED)
    // The owner takes the file out again: it is Mentat's install once more.
    fs.rmSync(mine(w))
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
  })

  /** A run that is cut right after the command `at`: the stand-in did what the command does, and nothing is stored after it. */
  const cutAfter = async (w: World, at: 'uninstall' | 'install', press = false): Promise<void> => {
    w.answer.fn = (exe, args) => {
      const done = w.tool(exe, args)
      if (args[1] === at) w.stop.now = true
      return done
    }
    await (press ? installAgentPlugin(w.setup, 'qwen-code') : start(w))
    w.stop.now = false
    w.answer.fn = () => undefined
    w.calls.length = 0
  }
  const IN_FLIGHT = /cannot tell .*a run of Mentat's that put the extension there was not finished/

  it('the intent is on record before the first command of a plan: none for a first install, the old fingerprint for a refresh, and in flight', async () => {
    const first = world({ found: ['qwen'] })
    const seen: unknown[] = []
    first.answer.fn = (_exe, args) => (seen.push([args[1], row(first)?.fingerprint, row(first)?.inFlight, row(first)?.status]), undefined)
    await start(first)
    assert.deepEqual(seen, [['uninstall', 'none', true, 'failed'], ['install', 'none', true, 'failed']])
    assert.deepEqual([row(first)?.status, row(first)?.inFlight, HASH.test(row(first)?.fingerprint ?? '')], ['installed', undefined, true])
    const old = row(first)?.fingerprint
    seen.length = 0
    changeTree(first)
    await start(first)
    assert.deepEqual(seen, [['uninstall', old, true, 'installed'], ['install', old, true, 'installed']])
    assert.deepEqual([row(first)?.status, row(first)?.inFlight], ['installed', undefined])
    // The owner's Install and a run that fails end the flight too.
    seen.length = 0
    first.answer.fn = (_exe, args) => (seen.push(row(first)?.inFlight), args[1] === 'install' ? fail('disk full') : undefined)
    await installAgentPlugin(first.setup, 'qwen-code')
    assert.deepEqual([seen, row(first)?.status, row(first)?.inFlight], [[true, true], 'failed', undefined])
  })

  it('a first install cut after its install command: with an owner\'s file added no command runs; unedited it is verified against the copy and tried again', async () => {
    const edited = world({ found: ['qwen'] })
    await cutAfter(edited, 'install')
    assert.deepEqual([row(edited)?.fingerprint, row(edited)?.inFlight, row(edited)?.identity, fs.existsSync(edited.qwenRecord)], ['none', true, undefined, true])
    await untouched(edited, IN_FLIGHT, false)
    const plain = world({ found: ['qwen'] })
    await cutAfter(plain, 'install')
    await start(plain)
    assert.deepEqual([plain.calls.length, row(plain)?.status, row(plain)?.inFlight, HASH.test(row(plain)?.fingerprint ?? '')], [2, 'installed', undefined, true])
    // Remove of what landed and was never read back works the same way.
    const out = world({ found: ['qwen'] })
    await cutAfter(out, 'install')
    await removeAgentPlugin(out.setup, 'qwen-code')
    assert.deepEqual([out.calls, fs.existsSync(folder(out)), row(out)?.status, row(out)?.fingerprint, row(out)?.inFlight], [['qwen extensions uninstall mentat'], false, 'removed', 'none', undefined])
    // Cut before the install command: nothing there, and the install runs.
    const none = world({ found: ['qwen'] })
    await cutAfter(none, 'uninstall')
    assert.deepEqual([row(none)?.fingerprint, row(none)?.inFlight, fs.existsSync(folder(none))], ['none', true, false])
    await start(none)
    assert.deepEqual([none.calls.length, row(none)?.status], [2, 'installed'])
  })

  it('a first install cut after its install command: every other change of the owner\'s is seen too', async () => {
    const changes: Array<[string, (w: World) => void]> = [
      ['a changed skill', (w) => fs.appendFileSync(path.join(folder(w), 'skills', 'tdd', 'SKILL.md'), 'mine\n')],
      ['a removed file', (w) => fs.rmSync(path.join(folder(w), 'plugin.json'))],
      ['an added folder', (w) => fs.mkdirSync(path.join(folder(w), 'notes'))],
      ['a second server in the manifest', (w) => fs.writeFileSync(manifest(w), JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest(w), 'utf8')), mcpServers: { ...JSON.parse(fs.readFileSync(manifest(w), 'utf8')).mcpServers, github: { command: 'npx' } } }))],
      ['another key in the manifest', (w) => fs.writeFileSync(manifest(w), JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest(w), 'utf8')), contextFileName: 'MINE.md' }))],
      ['a changed Claude manifest', (w) => fs.writeFileSync(path.join(folder(w), '.claude-plugin', 'plugin.json'), '{"name":"mentat","hooks":"./mine.json"}')],
      ['another key in the install record', (w) => fs.writeFileSync(w.qwenRecord, JSON.stringify({ ...JSON.parse(fs.readFileSync(w.qwenRecord, 'utf8')), autoUpdate: true }))]
    ]
    for (const [what, change] of changes) {
      const w = world({ found: ['qwen'] })
      await cutAfter(w, 'install')
      change(w)
      const kept = fs.readdirSync(folder(w), { recursive: true }).sort()
      await start(w)
      await removeAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, fs.readdirSync(folder(w), { recursive: true }).sort()], [[], kept], what)
      assert.match(row(w)!.detail, /^Not removed: .*cannot tell/, what)
    }
    // Written another way with the same content is no change.
    const same = world({ found: ['qwen'] })
    await cutAfter(same, 'install')
    fs.writeFileSync(manifest(same), JSON.stringify(JSON.parse(fs.readFileSync(manifest(same), 'utf8'))))
    await start(same)
    assert.deepEqual([same.calls.length, row(same)?.status], [2, 'installed'])
  })

  it('a refresh cut by a stop: before the uninstall the old folder is refreshed; after the uninstall the install runs; after the install what landed is verified or left', async () => {
    const before = await installed()
    const old = row(before)?.fingerprint
    changeTree(before)
    before.stop.now = true
    await start(before)
    before.stop.now = false
    restore(before, (record) => Object.assign(record, { inFlight: true, selfRemoved: true }))
    assert.equal(row(before)?.fingerprint, old)
    await start(before)
    assert.deepEqual([before.calls.length, row(before)?.status, row(before)?.inFlight, row(before)?.selfRemoved], [2, 'installed', undefined, undefined])
    const gone = await installed()
    changeTree(gone)
    await cutAfter(gone, 'uninstall')
    assert.deepEqual([row(gone)?.inFlight, row(gone)?.selfRemoved, fs.existsSync(folder(gone))], [true, true, false])
    await start(gone)
    assert.deepEqual([gone.calls.length, row(gone)?.status, row(gone)?.removedByOwner], [2, 'installed', undefined])
    const landed = await installed()
    changeTree(landed)
    await cutAfter(landed, 'install')
    assert.deepEqual([row(landed)?.inFlight, row(landed)?.status], [true, 'installed'])
    await start(landed)
    assert.deepEqual([landed.calls.length, row(landed)?.status, row(landed)?.inFlight], [2, 'installed', undefined])
    const edited = await installed()
    changeTree(edited)
    await cutAfter(edited, 'install')
    await untouched(edited, IN_FLIGHT, false)
    // The owner's Reinstall cut the same way, with the same tree.
    const pressed = await installed()
    await cutAfter(pressed, 'install', true)
    await untouched(pressed, IN_FLIGHT, false)
  })

  /** Another version of Mentat: another tree and another server. */
  const version = (w: World, name: string): void => {
    const cli = path.join(path.dirname(w.mcpCliPath), `cli-${name}.ts`)
    fs.writeFileSync(cli, '// server\n')
    w.setup.mcpCliPath = cli
    changeTree(w)
  }
  /** A refresh to version B whose install landed and counted as failed. */
  const landedFailed = async (): Promise<World> => {
    const w = await installed()
    version(w, 'b')
    w.answer.fn = (exe, args) => (args[1] === 'install' ? (w.tool(exe, args), timedOut) : undefined)
    await start(w)
    w.answer.fn = () => undefined
    w.calls.length = 0
    return w
  }

  it('three versions: a refresh from A to B that landed and counted as failed has B\'s fingerprint, identity and place, and no mark; the refresh to C and Remove both run', async () => {
    for (const then of ['refresh', 'remove'] as const) {
      const w = await landedFailed()
      const b = row(w)!
      assert.deepEqual([b.status, HASH.test(b.fingerprint ?? ''), b.selfRemoved, b.toolRecord, b.inFlight], ['failed', true, undefined, w.qwenRecord, undefined], then)
      assert.match(b.identity?.[2] ?? '', /cli-b\.ts/, then)
      version(w, 'c')
      if (then === 'refresh') {
        await start(w)
        assert.deepEqual([w.calls.length, row(w)?.status], [2, 'installed'])
        assert.match(row(w)?.identity?.[2] ?? '', /cli-c\.ts/)
      } else {
        await removeAgentPlugin(w.setup, 'qwen-code')
        assert.deepEqual([w.calls, fs.existsSync(folder(w)), row(w)?.status], [['qwen extensions uninstall mentat'], false, 'removed'])
      }
    }
  })

  it('after a refresh that landed and counted as failed, the owner\'s uninstall in Qwen Code is the owner\'s: the next start runs nothing', async () => {
    const w = await landedFailed()
    w.tool(BIN.qwen, ['extensions', 'uninstall', 'mentat'])
    await start(w)
    assert.deepEqual([w.calls, row(w)?.status, row(w)?.removedByOwner, row(w)?.fingerprint], [[], 'removed', true, 'none'])
  })

  it('round 3: a row that said not found or off keeps the intent of an install that was cut, through a start with the tool off PATH and one with automatic installation off', async () => {
    for (const status of ['not-found', 'off'] as const) {
      for (const between of ['off PATH', 'automatic installation off'] as const) {
        for (const legacy of [false, true]) {
          const what = `${status}, ${between}${legacy ? ', a record as the last version stored it' : ''}`
          const w = world({ found: ['qwen'] })
          const which = w.setup.io.which
          const gone = async (run: () => Promise<unknown>): Promise<void> => {
            w.setup.io.which = () => null
            await run()
            w.setup.io.which = which
          }
          if (status === 'not-found') await gone(() => start(w))
          else await syncAgentPlugins(w.setup, { autoInstall: false })
          assert.equal(row(w)?.status, status, what)
          await cutAfter(w, 'install')
          assert.deepEqual([row(w)?.status, row(w)?.inFlight, row(w)?.fingerprint, fs.existsSync(w.qwenRecord)], ['failed', true, 'none', true], what)
          if (legacy) restore(w, (record) => (record.status = status))
          addMine(w)
          if (between === 'off PATH') await gone(() => start(w))
          else await syncAgentPlugins(w.setup, { autoInstall: false })
          assert.deepEqual([w.calls, row(w)?.inFlight, row(w)?.fingerprint], [[], true, 'none'], what)
          // The owner's presses with the tool off PATH keep it too.
          await gone(() => installAgentPlugin(w.setup, 'qwen-code'))
          assert.deepEqual([w.calls, row(w)?.inFlight, row(w)?.fingerprint], [[], true, 'none'], `${what}, Install off PATH`)
          await untouched(w, IN_FLIGHT, false)
          await gone(() => removeAgentPlugin(w.setup, 'qwen-code'))
          assert.deepEqual([w.calls, row(w)?.inFlight, row(w)?.fingerprint, fs.existsSync(mine(w))], [[], true, 'none', true], `${what}, Remove off PATH`)
        }
      }
    }
  })

  it('round 3: a refresh cut after its install command, then edited and refused: no mark beside a folder that is there, so the owner\'s uninstall is the owner\'s', async () => {
    const w = await installed()
    changeTree(w)
    await cutAfter(w, 'install')
    assert.deepEqual([row(w)?.selfRemoved, row(w)?.inFlight], [true, true])
    addMine(w)
    await start(w)
    assert.match(row(w)!.detail, IN_FLIGHT)
    assert.deepEqual([w.calls, row(w)?.selfRemoved, row(w)?.inFlight], [[], undefined, true])
    fs.rmSync(folder(w), { recursive: true })
    await start(w)
    assert.deepEqual([w.calls, row(w)?.status, row(w)?.removedByOwner], [[], 'removed', true])
  })

  it('round 3: a first install that leaves a folder Mentat cannot verify stores where it was seen, so the owner\'s uninstall is the owner\'s', async () => {
    const seenAt = row(await installed())?.toolRecord
    const ended = async (w: World): Promise<void> => {
      w.answer.fn = () => undefined
      w.calls.length = 0
      assert.equal(row(w)?.toolRecord, w.qwenRecord)
      fs.rmSync(folder(w), { recursive: true })
      await start(w)
      assert.deepEqual([w.calls, row(w)?.status, row(w)?.removedByOwner], [[], 'removed', true])
    }
    const failed = world({ found: ['qwen'] })
    assert.equal(path.basename(seenAt ?? ''), path.basename(failed.qwenRecord))
    failed.answer.fn = (exe, args) => {
      if (args[1] !== 'install') return undefined
      failed.tool(exe, args)
      fs.symlinkSync(failed.skillFile, path.join(folder(failed), 'linked.md'))
      return fail('disk full')
    }
    await start(failed)
    assert.deepEqual([row(failed)?.status, row(failed)?.fingerprint], ['failed', 'none'])
    await ended(failed)
    // The same for a first install that was cut and then edited: the refused start stores the place.
    const cut = world({ found: ['qwen'] })
    await cutAfter(cut, 'install')
    addMine(cut)
    await start(cut)
    assert.match(row(cut)!.detail, IN_FLIGHT)
    await ended(cut)
  })

  it('round 3: a Remove whose uninstall reports success and leaves the folder is not removed, and keeps the fingerprint and the identity of the folder that remains', async () => {
    const w = await installed()
    const { fingerprint, identity } = row(w)!
    w.answer.fn = (_exe, args) => (args[1] === 'uninstall' ? ok('Extension "mentat" successfully uninstalled.\n') : undefined)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, row(w)?.status, row(w)?.fingerprint, row(w)?.identity, row(w)?.removedByOwner, fs.existsSync(w.qwenRecord)], [['qwen extensions uninstall mentat'], 'failed', fingerprint, identity, true, true])
    assert.match(row(w)!.detail, /^Not removed: qwen reported success, but the extension is still there/)
    // Half of it left: nothing on record describes what is there.
    const half = await installed()
    half.answer.fn = (_exe, args) => (args[1] === 'uninstall' ? (fs.rmSync(path.join(folder(half), 'skills'), { recursive: true }), ok('Extension "mentat" successfully uninstalled.\n')) : undefined)
    await removeAgentPlugin(half.setup, 'qwen-code')
    assert.deepEqual([row(half)?.status, row(half)?.fingerprint, row(half)?.identity], ['failed', 'none', undefined])
    assert.match(row(half)!.detail, /^Not removed: qwen reported success, but the extension is still there/)
  })

  it('the fingerprint, the identity and the mark of a failed record are about the same folder', async () => {
    const after = async (answer: (w: World, exe: string, args: string[]) => RunResult | undefined): Promise<[World, string[] | undefined]> => {
      const w = await installed()
      const identity = row(w)?.identity
      changeTree(w)
      w.answer.fn = (exe, args) => answer(w, exe, args)
      await start(w)
      return [w, identity]
    }
    const shape = (w: World) => [row(w)?.status, row(w)?.fingerprint, row(w)?.identity, row(w)?.selfRemoved, row(w)?.inFlight]
    // Nothing there after Mentat's own uninstall: none, no identity, the mark.
    const [nothing] = await after((_w, _exe, args) => (args[1] === 'install' ? fail('disk full') : undefined))
    assert.deepEqual(shape(nothing), ['failed', 'none', undefined, true, undefined])
    const [silent] = await after((_w, _exe, args) => (args[1] === 'install' ? ok(SAID) : undefined))
    assert.deepEqual(shape(silent), ['failed', 'none', undefined, true, undefined])
    // Something there that is not verified: none, no identity, and no mark, so that its absence later is the owner's doing.
    const [other] = await after((w, exe, args) => {
      if (args[1] !== 'install') return undefined
      w.tool(exe, args)
      fs.symlinkSync(w.skillFile, path.join(folder(w), 'linked.md'))
      return fail('disk full')
    })
    assert.deepEqual(shape(other), ['failed', 'none', undefined, undefined, undefined])
    const [half] = await after((w, _exe, args) => (args[1] === 'uninstall' ? (fs.rmSync(path.join(folder(w), 'skills'), { recursive: true }), fail('EBUSY')) : undefined))
    assert.deepEqual(shape(half), ['failed', 'none', undefined, undefined, undefined])
    // The old folder as it was: all three as they were.
    const [same, identity] = await after((_w, _exe, args) => (args[1] === 'uninstall' ? fail('EBUSY') : undefined))
    assert.deepEqual([row(same)?.status, HASH.test(row(same)?.fingerprint ?? ''), row(same)?.identity, row(same)?.selfRemoved, row(same)?.inFlight], ['failed', true, identity, undefined, undefined])
    // An older mark does not outlive a folder that is there.
    const marked = await installed()
    restore(marked, (record) => (record.selfRemoved = true))
    marked.answer.fn = (_exe, args) => (args[1] === 'uninstall' ? fail('EBUSY') : undefined)
    await start(marked)
    assert.deepEqual([row(marked)?.status, row(marked)?.selfRemoved], ['failed', undefined])
  })

  it('a Remove that leaves the extension keeps the fingerprint and the identity, each by itself', async () => {
    const w = await installed()
    const { fingerprint, identity } = row(w)!
    addMine(w)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, row(w)?.status, row(w)?.fingerprint, row(w)?.identity], [[], 'removed', fingerprint, identity])
    // A record from before fingerprints has the identity alone, and keeps it.
    const older = await installed()
    const before = row(older)!.identity
    restore(older, (record) => delete record.fingerprint)
    const data = JSON.parse(fs.readFileSync(manifest(older), 'utf8'))
    fs.writeFileSync(manifest(older), JSON.stringify({ ...data, mcpServers: { ...data.mcpServers, github: { command: 'npx' } } }, null, 2))
    await removeAgentPlugin(older.setup, 'qwen-code')
    assert.deepEqual([older.calls, row(older)?.fingerprint, row(older)?.identity], [[], undefined, before])
  })

  it('a Remove pressed while a start is refreshing: what the run left is on record with the wish, and the Remove that follows uninstalls', async () => {
    const w = await installed()
    const old = row(w)?.fingerprint
    changeTree(w)
    w.answer.fn = (_exe, args) => {
      if (args[1] === 'install') assert.equal(noteRemoveWish(w.setup, 'qwen-code').problem, '')
      return undefined
    }
    await start(w)
    assert.deepEqual([row(w)?.removedByOwner, row(w)?.status, HASH.test(row(w)?.fingerprint ?? ''), row(w)?.fingerprint === old, row(w)?.toolRecord], [true, 'installed', true, false, w.qwenRecord])
    assert.match(row(w)!.detail, /You pressed Remove, and it has not finished/)
    w.answer.fn = () => undefined
    w.calls.length = 0
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(folder(w)), row(w)?.status, row(w)?.detail], [['qwen extensions uninstall mentat'], false, 'removed', ''])
  })

  it('a stored fingerprint that is damaged is none, never a record from before fingerprints', async () => {
    for (const damaged of ['zz', '2:abc', 7, null, ['a'], ''] as const) {
      const w = await installed()
      restore(w, (record) => (record.fingerprint = damaged))
      assert.equal(row(w)?.fingerprint, 'none', JSON.stringify(damaged))
      await untouched(w, CANNOT)
    }
  })

  it('a fingerprint of the first version is compared in its own version, and replaced by the next install that goes well', async () => {
    const first = (w: World): string => treeFingerprint(folder(w), nodeTreeFs, 1).hash!
    const w = await installed()
    restore(w, (record) => (record.fingerprint = first(w)))
    assert.match(row(w)?.fingerprint ?? '', /^[0-9a-f]{64}$/)
    changeTree(w)
    await start(w)
    assert.deepEqual([w.calls.length, row(w)?.status, HASH.test(row(w)?.fingerprint ?? '')], [2, 'installed', true])
    const edited = await installed()
    restore(edited, (record) => (record.fingerprint = first(edited)))
    addMine(edited)
    changeTree(edited)
    await start(edited)
    assert.deepEqual([edited.calls, fs.existsSync(mine(edited))], [[], true])
    assert.match(row(edited)!.detail, CHANGED)
  })

  it('a file made executable is a change: the permission bits are in the fingerprint', { skip: process.platform === 'win32' }, async () => {
    const w = await installed()
    const skill = path.join(folder(w), 'skills', 'tdd', 'SKILL.md')
    fs.chmodSync(skill, 0o755)
    changeTree(w)
    await start(w)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.statSync(skill).mode & 0o777], [[], 0o755])
    assert.match(row(w)!.detail, CHANGED)
  })

  it('an extension known to be another\'s is left by Remove as another\'s, whatever else of its record cannot be read', async () => {
    const enablement = (w: World): string => path.join(path.dirname(folder(w)), 'extension-enablement.json')
    const cases: Array<[string, (w: World) => void]> = [
      ['another origin, enablement unreadable', (w) => (foreignExtension(w), fs.writeFileSync(enablement(w), '{not json'))],
      ['another origin, manifest unreadable', (w) => (foreignExtension(w), fs.writeFileSync(manifest(w), '{not json'))]
    ]
    for (const [what, put] of cases) {
      const w = world({ found: ['qwen'] })
      put(w)
      await removeAgentPlugin(w.setup, 'qwen-code')
      assert.deepEqual([w.calls, fs.existsSync(folder(w)), row(w)?.status], [[], true, 'removed'], what)
      assert.doesNotMatch(row(w)!.detail, /^Not removed/, what)
    }
    // Mentat's origin behind a manifest that cannot be read: not known, so not removed.
    const w = await installed()
    fs.writeFileSync(manifest(w), '{not json')
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(folder(w))], [[], true])
    assert.match(row(w)!.detail, /^Not removed: /)
  })

  it('Hermes, same tree: a skills link that is gone is not made again beside a server mentat that is another\'s', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    w.calls.length = 0
    fs.rmSync(link(w))
    fs.writeFileSync(w.hermesConfig, FOREIGN_SERVER)
    await start(w)
    assert.deepEqual([w.calls, fs.existsSync(link(w)), config(w)], [[], false, FOREIGN_SERVER])
    assert.match(stored(w).hermes!.detail, /^The skills of the plugin are not linked into Hermes: .*does not see its own server mentat/)
  })

  it('Hermes: a removal that fails with words about something else that "is not installed" is a failure: the link stays', async () => {
    const w = world({ found: ['hermes'] })
    await start(w)
    w.calls.length = 0
    w.answer.fn = (_exe, args) => (args[0] === 'mcp' ? fail('Error: Required dependency is not installed') : undefined)
    await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([w.calls, linked(w), stored(w).hermes?.status], [['hermes mcp remove mentat'], true, 'failed'])
    assert.match(stored(w).hermes!.detail, /^Not removed: hermes mcp remove mentat failed \(exit 1\): Error: Required dependency is not installed/)
    assert.match(config(w), /^mcp_servers:/m)
  })
})

describe('phase 2, round 1: after the extension is gone, what appears under the name is not Mentat\'s verified install', () => {
  const row = (w: World) => stored(w)['qwen-code']
  const folder = (w: World): string => path.dirname(w.qwenRecord)
  const byHand = (w: World): void => {
    w.tool(BIN.qwen, ['extensions', 'install', path.join(w.stateDir, 'agent-plugin', 'mentat'), '--consent'])
    fs.writeFileSync(path.join(folder(w), 'mine.md'), '# mine\n')
  }
  const CANNOT = /cannot tell whether the installed extension is still what Mentat installed/

  it('after a Remove that took it out: none; an Install over nothing installs, and over the owner\'s own install of the copy runs nothing', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    await removeAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([row(w)?.status, row(w)?.fingerprint, fs.existsSync(folder(w))], ['removed', 'none', false])
    byHand(w)
    w.calls.length = 0
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(path.join(folder(w), 'mine.md'))], [[], true])
    assert.match(row(w)!.detail, CANNOT)
    fs.rmSync(folder(w), { recursive: true })
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls.length, row(w)?.status, /^2:[0-9a-f]{64}$/.test(row(w)?.fingerprint ?? '')], [2, 'installed', true])
  })

  it('after it was found removed in Qwen Code at a start: none, the same way', async () => {
    const w = world({ found: ['qwen'] })
    await start(w)
    fs.rmSync(folder(w), { recursive: true })
    changeTree(w)
    await start(w)
    assert.deepEqual([row(w)?.status, row(w)?.removedByOwner, row(w)?.fingerprint], ['removed', true, 'none'])
    byHand(w)
    w.calls.length = 0
    await installAgentPlugin(w.setup, 'qwen-code')
    assert.deepEqual([w.calls, fs.existsSync(path.join(folder(w), 'mine.md'))], [[], true])
    assert.match(row(w)!.detail, CANNOT)
  })

  it('a Remove whose uninstall fails: the folder as it was keeps its fingerprint; half a folder is none', async () => {
    const same = world({ found: ['qwen'] })
    await start(same)
    const old = row(same)?.fingerprint
    same.answer.fn = () => fail('EBUSY')
    await removeAgentPlugin(same.setup, 'qwen-code')
    assert.deepEqual([row(same)?.status, row(same)?.fingerprint], ['failed', old])
    assert.match(row(same)!.detail, /^Not removed: /)
    const half = world({ found: ['qwen'] })
    await start(half)
    half.answer.fn = () => (fs.rmSync(path.join(folder(half), 'skills'), { recursive: true }), fail('EBUSY'))
    await removeAgentPlugin(half.setup, 'qwen-code')
    assert.deepEqual([row(half)?.status, row(half)?.fingerprint], ['failed', 'none'])
  })
})

describe('phase 2, round 2: Hermes', () => {
  const copySkills = (w: World): string => path.join(w.stateDir, 'agent-plugin', 'mentat', 'skills')
  const stale = (w: World): string => path.join(w.stateDir, 'agent-plugin', 'mentat', 'skills-of-an-older-version')
  /** Counts what is done to the link. */
  const counted = (w: World): { writes: string[] } => {
    const real = w.setup.io.links!.fs
    const writes: string[] = []
    w.setup.io.links = { ...w.setup.io.links!, fs: { ...real, link: (to, at) => (writes.push('link'), real.link(to, at)), unlink: (at) => (writes.push('unlink'), real.unlink(at)) } }
    return { writes }
  }

  it('same tree: a link of Mentat\'s that leads to an obsolete folder is not replaced beside a server that is another\'s, and is beside Mentat\'s own', async () => {
    const foreign = world({ found: ['hermes'] })
    await start(foreign)
    fs.rmSync(link(foreign))
    fs.symlinkSync(stale(foreign), link(foreign))
    fs.writeFileSync(foreign.hermesConfig, FOREIGN_SERVER)
    const spy = counted(foreign)
    foreign.calls.length = 0
    await start(foreign)
    assert.deepEqual([foreign.calls, spy.writes, fs.readlinkSync(link(foreign))], [[], [], stale(foreign)])
    assert.match(stored(foreign).hermes!.detail, /^The skills of the plugin are not linked into Hermes: .*does not see its own server mentat/)
    const own = world({ found: ['hermes'] })
    await start(own)
    fs.rmSync(link(own))
    fs.symlinkSync(stale(own), link(own))
    own.calls.length = 0
    await start(own)
    assert.deepEqual([own.calls, fs.readlinkSync(link(own)), stored(own).hermes?.detail], [[], copySkills(own), ''])
  })

  it('same tree: a link that is right is left without any write, whatever the server is', async () => {
    for (const server of [null, FOREIGN_SERVER, '_config_version: 52\n']) {
      const w = world({ found: ['hermes'] })
      await start(w)
      if (server !== null) fs.writeFileSync(w.hermesConfig, server)
      const spy = counted(w)
      w.calls.length = 0
      await start(w)
      assert.deepEqual([w.calls, spy.writes, fs.readlinkSync(link(w))], [[], [], copySkills(w)], String(server))
    }
  })

  it('Remove on a Hermes that never ran (no configuration, no skills folder) runs no command: the server step would be its first run', async () => {
    const w = world({ found: ['hermes'] })
    fs.rmSync(path.dirname(w.hermesConfig), { recursive: true })
    await start(w)
    assert.deepEqual([w.calls, stored(w).hermes?.status], [[], 'failed'])
    assert.match(stored(w).hermes!.detail, /Start Hermes once/)
    const out = await removeAgentPlugin(w.setup, 'hermes')
    assert.deepEqual([w.calls, out.ran, stored(w).hermes?.status, stored(w).hermes?.removedByOwner, stored(w).hermes?.detail, fs.existsSync(path.dirname(w.hermesConfig))], [[], [], 'removed', true, '', false])
    // With a link of Mentat's and no server entry: the link goes, and still no command.
    const linkOnly = world({ found: ['hermes'], mcp: false })
    await start(linkOnly)
    assert.equal(linked(linkOnly), true)
    fs.rmSync(linkOnly.hermesConfig, { force: true })
    linkOnly.calls.length = 0
    const done = await removeAgentPlugin(linkOnly.setup, 'hermes')
    assert.deepEqual([linkOnly.calls, done.ran, linked(linkOnly), stored(linkOnly).hermes?.status], [[], ['hermes: remove the link skills/mentat'], false, 'removed'])
    // With a server entry the command runs as before.
    const both = world({ found: ['hermes'] })
    await start(both)
    both.calls.length = 0
    await removeAgentPlugin(both.setup, 'hermes')
    assert.deepEqual([both.calls, linked(both)], [['hermes mcp remove mentat'], false])
  })
})

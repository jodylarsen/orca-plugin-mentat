/**
 * The agent-plugin installer in the worker: start-up installs once, the snapshot carries the view,
 * the handlers take an agent tool only by its id from the fixed list, and a worker mounted the way
 * every other test mounts it starts nothing. The process runner is always a fake.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import { nodeTreeFs } from './agent-plugin-copy'
import { AGENT_PLUGIN_STATE_FILE, readAgentPluginState, stableCopyDir, type RunResult } from './agent-plugins'
import { createAgentPluginsService, realAgentPluginDeps, type AgentPluginDeps } from './agent-plugins-service'
import { ERROR_LOG_FILE } from './error-log'
import { defaultPaths, type SupervisorPaths } from './supervisor-state'
import activate, { deactivate } from './worker'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function freshPaths(): SupervisorPaths {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-agent-plugins-w-'))
  tempDirs.push(home)
  const paths = defaultPaths(home)
  fs.mkdirSync(paths.briefingsDir, { recursive: true })
  return paths
}

const cli = async (args: string[]) => {
  if (args[0] === 'terminal' && args[1] === 'list') return { terminals: [] }
  if (args[0] === 'agent' && args[1] === 'list') return { agents: [] }
  return { projects: [], messages: [], runs: [], workers: [], gates: [], automations: [], worktrees: [], repos: [], ok: true }
}

const BIN: Record<string, string> = { claude: '/opt/bin/claude', codex: '/opt/bin/codex', agy: '/opt/bin/agy' }

/** Fake agent tools on a fake PATH, over a small plugin tree in the temp home. */
function fakeDeps(paths: SupervisorPaths, found: string[] = ['claude', 'codex', 'agy']): { deps: AgentPluginDeps; calls: string[]; answer: { fn: (executable: string) => RunResult | undefined } } {
  const sourceDir = path.join(paths.home, 'mentat-plugin', 'agent-plugin')
  fs.mkdirSync(path.join(sourceDir, 'mentat'), { recursive: true })
  fs.writeFileSync(path.join(sourceDir, 'mentat', 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  const calls: string[] = []
  const answer: { fn: (executable: string) => RunResult | undefined } = { fn: () => undefined }
  const deps: AgentPluginDeps = {
    sourceDir,
    mcpCliPath: path.join(paths.home, 'mentat-plugin', 'src', 'pr-review-mcp-cli.ts'),
    io: {
      fs: nodeTreeFs,
      which: (command) => (found.includes(command) ? BIN[command] : null),
      run: async (executable, args) => {
        calls.push(`${path.basename(executable)} ${args.join(' ')}`)
        const custom = answer.fn(executable)
        if (custom) return custom
        const json = executable === BIN.claude ? { outcome: 'ok' } : { pluginId: 'mentat@mentat' }
        return { code: 0, stdout: `${JSON.stringify(json)}\n`, stderr: '', timedOut: false }
      },
      pluginRecord: (id) => ({ state: 'present', path: path.join(paths.home, 'tool-config', id) }),
      now: () => Date.UTC(2026, 11, 29),
      home: paths.home
    }
  }
  return { deps, calls, answer }
}

async function mount(paths: SupervisorPaths, agentPlugins: AgentPluginDeps | false | undefined, settings: Record<string, unknown> = {}, disableTimers = true) {
  const host = mockHost({ settings: { supervisorTerminal: '', clockEnabled: false, ...settings } as any })
  const w = await mountWorker(
    {
      default: (orca) =>
        activate(orca, {
          paths,
          cli,
          probeLock: async () => false,
          acquireLock: async () => null as any,
          releaseLock: () => {},
          disableTimers,
          supervisorHome: false,
          ...(agentPlugins === undefined ? {} : { agentPlugins })
        }),
      deactivate
    },
    { host }
  )
  return { w, host }
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}

const stored = (paths: SupervisorPaths) => readAgentPluginState(paths.stateDir, nodeTreeFs)
const settled = (paths: SupervisorPaths) => waitFor(() => fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), 'the agent plugin start-up')
const errorLog = (paths: SupervisorPaths): string => {
  try {
    return fs.readFileSync(path.join(paths.stateDir, ERROR_LOG_FILE), 'utf8')
  } catch {
    return ''
  }
}

describe('worker: agent plugins at start-up', () => {
  it('installs into the agent tools found, once, and not again on the next start with the same tree', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    const first = await mount(paths, fake.deps)
    await settled(paths)
    assert.equal(fake.calls.length, 7)
    assert.deepEqual([stored(paths).claude?.status, stored(paths).codex?.status, stored(paths).antigravity?.status], ['installed', 'installed', 'installed'])
    assert.ok(first.w.logs.some((l: string) => l.includes('Agent plugins: ran claude plugin install mentat@mentat --scope user --json')), first.w.logs.join('\n'))
    await first.w.deactivate()

    fake.calls.length = 0
    const second = await mount(paths, fake.deps)
    const snap: any = await second.w.request('supervisor.snapshot')
    // The second start has nothing to write, so wait on what it reads instead: a few turns of the loop.
    await new Promise((r) => setTimeout(r, 150))
    assert.deepEqual(fake.calls, [])
    assert.equal(snap.agentPlugins.agents[0].status, 'installed')
    await second.w.deactivate()
  })

  it('runs nothing at start when the stored state cannot be read, leaves the file, and says so on the card', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    fs.mkdirSync(paths.stateDir, { recursive: true })
    const file = path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)
    fs.writeFileSync(file, '{"schema":1,"agents":{"codex":{"status":"removed","removedByOwner":tr')
    const { w } = await mount(paths, fake.deps)
    await waitFor(() => errorLog(paths).includes('record of the agent plugins'), 'the problem in the error log')
    assert.deepEqual(fake.calls, [])
    assert.equal(fs.readFileSync(file, 'utf8'), '{"schema":1,"agents":{"codex":{"status":"removed","removedByOwner":tr')
    assert.equal(fs.existsSync(stableCopyDir(paths.stateDir)), false)
    const snap: any = await w.request('supervisor.snapshot')
    assert.match(snap.agentPlugins.problem, /record of the agent plugins .* cannot be read, so it does not know what you removed/)
    assert.equal(snap.agentPlugins.stateUnreadable, true)
    assert.deepEqual(snap.agentPlugins.agents.map((a: any) => a.status), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    // The owner's press starts the record again; the problem goes.
    const after: any = await w.request('agentPlugins.install', { agent: 'codex' })
    assert.equal(after.agentPlugins.problem, '')
    assert.deepEqual([after.agentPlugins.stateUnreadable, after.agentPlugins.agents.map((a: any) => a.recordLost)], [false, [true, false, true, true, true, true, true]])
    assert.deepEqual(after.agentPlugins.agents.map((a: any) => [a.status, a.removedByOwner]), [['removed', true], ['installed', false], ['removed', true], ['removed', true], ['removed', true], ['removed', true], ['removed', true]])
    await w.deactivate()
  })

  it('says on the card which path to remove by hand when a state path that is a folder cannot be moved aside', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['codex'])
    const file = path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)
    fs.mkdirSync(file, { recursive: true })
    fake.deps.io.fs = {
      ...nodeTreeFs,
      rename: () => {
        throw new Error('EBUSY: resource busy')
      }
    }
    const { w } = await mount(paths, fake.deps)
    const snap: any = await w.request('agentPlugins.install', { agent: 'codex' })
    assert.deepEqual(fake.calls, [])
    assert.match(snap.agentPlugins.problem, /could not be moved aside \(EBUSY: resource busy\)\. No command was run\. Remove it by hand: /)
    await w.deactivate()
  })

  it('starts no further command and writes no state once the worker is deactivated', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const run = fake.deps.io.run
    fake.deps.io.run = async (executable, args, options) => {
      const res = await run(executable, args, options)
      await gate
      return res
    }
    const { w } = await mount(paths, fake.deps)
    await waitFor(() => fake.calls.length === 1, 'the first command')
    await w.deactivate()
    release!()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(fake.calls.length, 1, fake.calls.join('\n'))
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
  })

  it('starts nothing in a service that was stopped before its start-up run', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    const errors: string[] = []
    const service = createAgentPluginsService({ deps: fake.deps, stateDir: paths.stateDir, autoInstall: () => true, log: () => {}, logError: (_source, err) => errors.push(String(err)) })
    service.stop()
    await service.start()
    await service.settingChanged()
    await service.install('codex')
    await service.remove('codex')
    assert.deepEqual([fake.calls, errors], [[], []])
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
  })

  it("keeps the owner's Remove that was still queued when the worker stopped: the next start leaves the tool alone", async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['codex', 'agy'])
    const make = () => createAgentPluginsService({ deps: fake.deps, stateDir: paths.stateDir, autoInstall: () => true, log: () => {}, logError: () => {} })
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const run = fake.deps.io.run
    fake.deps.io.run = async (executable, args, options) => {
      const res = await run(executable, args, options)
      await gate
      return res
    }
    const first = make()
    const starting = first.start()
    await waitFor(() => fake.calls.length === 1, 'the first command of the start-up run')
    const removing = first.remove('antigravity') // queued behind the start-up run
    assert.equal(stored(paths).antigravity?.removedByOwner, true, 'stored when it was pressed')
    first.stop()
    release!()
    await Promise.all([starting, removing])
    assert.deepEqual(fake.calls.filter((call) => call.startsWith('agy ')), [], 'neither installed nor removed by the stopped worker')
    fake.deps.io.run = run
    fake.calls.length = 0
    const second = make()
    await second.start()
    assert.deepEqual(fake.calls.filter((call) => call.startsWith('agy ')), [], fake.calls.join('\n'))
    assert.equal(stored(paths).antigravity?.removedByOwner, true)
    assert.equal(second.view().agents[2].removedByOwner, true)
  })

  it('installs nothing at start with the setting off, and says what it found', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['codex'])
    const { w } = await mount(paths, fake.deps, { agentPluginsAutoInstall: false })
    await settled(paths)
    assert.deepEqual(fake.calls, [])
    assert.equal(fs.existsSync(stableCopyDir(paths.stateDir)), false)
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.agentPlugins.autoInstall, false)
    assert.deepEqual(snap.agentPlugins.agents.map((a: any) => a.status), ['not-found', 'off', 'not-found', 'not-found', 'not-found', 'not-found', 'not-found'])
    await w.deactivate()
  })

  it('logs a failed install and still starts, with the failure in the snapshot', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['agy'])
    fake.answer.fn = () => ({ code: 1, stdout: '', stderr: `Error: cannot write ${paths.home}/.gemini`, timedOut: false })
    const { w } = await mount(paths, fake.deps)
    await settled(paths)
    await waitFor(() => errorLog(paths).includes('Antigravity: agy plugin install'), 'the failure in the error log')
    assert.equal(errorLog(paths).includes(`${paths.home}/.gemini`), false, 'the home folder is not in the log line')
    const snap: any = await w.request('supervisor.snapshot')
    const agy = snap.agentPlugins.agents.find((a: any) => a.id === 'antigravity')
    assert.equal(agy.status, 'failed')
    assert.match(agy.detail, /failed \(exit 1\): Error: cannot write ~\/\.gemini$/)
    await w.deactivate()
  })

  it('installs nothing at start when the settings cannot be read: the default would install', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    const host = mockHost({
      settings: { supervisorTerminal: '', clockEnabled: false } as any,
      results: {
        'settings.get': () => {
          throw new Error('settings are not ready')
        }
      }
    })
    const w = await mountWorker(
      { default: (orca) => activate(orca, { paths, cli, probeLock: async () => false, acquireLock: async () => null as any, releaseLock: () => {}, disableTimers: true, supervisorHome: false, agentPlugins: fake.deps }), deactivate },
      { host }
    )
    await waitFor(() => errorLog(paths).includes('The settings could not be read, so the agent plugin is not installed'), 'the reason in the error log')
    assert.deepEqual(fake.calls, [])
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
    await w.deactivate()
  })

  it('starts nothing and looks nothing up when mounted without the installer, as every other test is', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, undefined)
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.agentPlugins.available, false)
    assert.deepEqual(snap.agentPlugins.agents.map((a: any) => a.status), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'unknown'])
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
    await assert.rejects(w.request('agentPlugins.install', { agent: 'claude' } as any), /not available in this Mentat/)
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
    await w.deactivate()
  })

  it('has no installer with timers on either: injected dependencies never reach the real agent tools', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, undefined, {}, false)
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.agentPlugins.available, false)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(fs.existsSync(path.join(paths.stateDir, AGENT_PLUGIN_STATE_FILE)), false)
    assert.equal(fs.existsSync(stableCopyDir(paths.stateDir)), false)
    await w.deactivate()
  })

  it('gives no real installer inside a test run, and one outside it', () => {
    assert.equal(realAgentPluginDeps(), null)
    assert.equal(realAgentPluginDeps({ NODE_TEST_CONTEXT: 'child-v8' }), null)
    const real = realAgentPluginDeps({})
    assert.ok(real, 'outside a test run the worker finds its own plugin tree')
    assert.equal(fs.existsSync(path.join(real.sourceDir, 'mentat', 'plugin.json')), true)
    assert.equal(path.basename(real.mcpCliPath ?? ''), 'pr-review-mcp-cli.ts')
  })

  it('is off with agentPlugins: false', async () => {
    const paths = freshPaths()
    const { w } = await mount(paths, false)
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.agentPlugins.available, false)
    await w.deactivate()
  })
})

describe('worker: the Agent plugins card', () => {
  it('carries the view in the snapshot: the copy, the version, each agent tool', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['claude'])
    const { w } = await mount(paths, fake.deps)
    await settled(paths)
    const snap: any = await w.request('supervisor.snapshot')
    assert.equal(snap.agentPlugins.stableDir, stableCopyDir(paths.stateDir))
    assert.deepEqual([snap.agentPlugins.autoInstall, snap.agentPlugins.available, snap.agentPlugins.hasTools, snap.agentPlugins.problem], [true, true, false, ''])
    assert.match(snap.agentPlugins.pluginVersion, /^0\.1\.0-t[0-9a-f]{12}$/)
    assert.deepEqual(
      snap.agentPlugins.agents.map((a: any) => [a.id, a.label, a.status, a.found]),
      [['claude', 'Claude Code', 'installed', true], ['codex', 'Codex', 'not-found', false], ['antigravity', 'Antigravity', 'not-found', false], ['qwen-code', 'Qwen Code', 'not-found', false], ['hermes', 'Hermes', 'not-found', false], ['cursor', 'Cursor', 'not-found', false], ['opencode', 'opencode', 'not-found', false]]
    )
    await w.deactivate()
  })

  it('refuses an agent tool that is not in the fixed list, and runs nothing', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    const { w } = await mount(paths, fake.deps, { agentPluginsAutoInstall: false })
    await settled(paths)
    for (const handler of ['agentPlugins.install', 'agentPlugins.remove']) {
      for (const agent of ['gemini', '/usr/bin/claude', 'claude --dangerously-skip-permissions', '../codex', '', 7, null, ['claude'], { id: 'claude' }]) {
        await assert.rejects(w.request(handler, { agent } as any), /not an agent tool Mentat installs its plugin into/, `${handler} ${JSON.stringify(agent)}`)
      }
      await assert.rejects(w.request(handler, { path: '/usr/bin/claude', command: 'claude' } as any), /not an agent tool/)
      await assert.rejects(w.request(handler), /needs an object input/)
    }
    assert.deepEqual(fake.calls, [])
    await w.deactivate()
  })

  it('installs and removes one agent tool on the owner\'s press and returns the new snapshot', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths)
    const { w } = await mount(paths, fake.deps, { agentPluginsAutoInstall: false })
    await settled(paths)
    const installed: any = await w.request('agentPlugins.install', { agent: 'codex' } as any)
    assert.deepEqual(fake.calls, [`codex plugin marketplace add ${stableCopyDir(paths.stateDir)}`, 'codex plugin add mentat@mentat --json'])
    assert.deepEqual(installed.agentPlugins.agents.map((a: any) => a.status), ['off', 'installed', 'off', 'not-found', 'not-found', 'not-found', 'not-found'])
    fake.calls.length = 0
    const removed: any = await w.request('agentPlugins.remove', { agent: 'codex' } as any)
    assert.deepEqual(fake.calls, ['codex plugin remove mentat@mentat --json', 'codex plugin marketplace remove mentat --json'])
    const codex = removed.agentPlugins.agents.find((a: any) => a.id === 'codex')
    assert.deepEqual([codex.status, codex.removedByOwner], ['removed', true])
    await w.deactivate()
  })

  it('keeps a removed agent tool removed over a restart with the setting on', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['agy'])
    const first = await mount(paths, fake.deps)
    await settled(paths)
    await first.w.request('agentPlugins.remove', { agent: 'antigravity' } as any)
    await first.w.deactivate()
    fake.calls.length = 0
    const second = await mount(paths, fake.deps)
    await new Promise((r) => setTimeout(r, 150))
    const snap: any = await second.w.request('supervisor.snapshot')
    assert.deepEqual(fake.calls, [])
    assert.equal(snap.agentPlugins.agents[2].status, 'removed')
    await second.w.deactivate()
  })

  it('stores the setting from the tick box, and switching it on installs now', async () => {
    const paths = freshPaths()
    const fake = fakeDeps(paths, ['claude'])
    const { w } = await mount(paths, fake.deps, { agentPluginsAutoInstall: false })
    await settled(paths)
    assert.deepEqual(fake.calls, [])
    // Every snapshot reads the settings again from the host, so what it shows is what was stored.
    const on: any = await w.request('agentPlugins.setAutoInstall', { enabled: true } as any)
    assert.equal(on.agentPlugins.autoInstall, true)
    assert.equal(fake.calls.length, 4)
    assert.equal(on.agentPlugins.agents[0].status, 'installed')
    fake.calls.length = 0
    const off: any = await w.request('agentPlugins.setAutoInstall', { enabled: false } as any)
    assert.equal(off.agentPlugins.autoInstall, false)
    assert.deepEqual(fake.calls, [])
    assert.equal(off.agentPlugins.agents[0].status, 'installed', 'switching it off removes nothing')
    await assert.rejects(w.request('agentPlugins.setAutoInstall', { enabled: 'yes' } as any), /needs enabled: true or false/)
    await w.deactivate()
  })
})

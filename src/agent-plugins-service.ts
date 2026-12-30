/**
 * Joins the agent-plugin installer (`agent-plugins.ts`) to the worker: where this Mentat's plugin
 * tree and the review tool's MCP entry file are, the one queue every run goes through (start-up
 * and the owner's presses never overlap), what goes to the log, and the view for the snapshot.
 * Nothing here throws, and nothing here holds a lock while an agent tool runs.
 */
import { fileURLToPath } from 'node:url'
import { nodeTreeFs } from './agent-plugin-copy'
import {
  AGENT_PLUGIN_AGENTS,
  currentTree,
  installAgentPlugin,
  isAgentPluginAgentId,
  loadAgentPluginState,
  noteRemoveWish,
  removeAgentPlugin,
  syncAgentPlugins,
  type AgentPluginAgentId,
  type AgentPluginIo,
  type AgentPluginOutcome,
  type AgentPluginSetup,
  type CurrentTree
} from './agent-plugins'
import { nodeAgentPluginIo } from './agent-plugins-node'
import { agentPluginsView, type AgentPluginsView } from './agent-plugins-view'
import { createSerialQueue } from './supervisor-home'

/** What the installer runs with. Tests give their own; the worker's real ones come from `realAgentPluginDeps`. */
export interface AgentPluginDeps {
  io: AgentPluginIo
  /** The `agent-plugin/` folder of this Mentat. */
  sourceDir: string
  /** The review tool's MCP entry file, whether it exists or not; null when its place is unknown. */
  mcpCliPath: string | null
}

/** Absolute path of a file or folder beside this plugin's `src/`, or null when Orca loads the worker from a non-file URL. */
function pluginPath(relative: string): string | null {
  try {
    const url = new URL(relative, import.meta.url)
    return url.protocol === 'file:' ? fileURLToPath(url) : null
  } catch {
    return null
  }
}

/**
 * The real files, PATH and processes; null when the plugin's own folder is unknown, and then
 * nothing is installed. Null too inside Node's test runner, which marks its processes with
 * `NODE_TEST_CONTEXT`: a test must never reach the user's real agent tools, whatever it mounts.
 */
export function realAgentPluginDeps(env: NodeJS.ProcessEnv = process.env): AgentPluginDeps | null {
  if (env.NODE_TEST_CONTEXT) return null
  const sourceDir = pluginPath('../agent-plugin/')
  return sourceDir ? { io: nodeAgentPluginIo(), sourceDir, mcpCliPath: pluginPath('./pr-review-mcp-cli.ts') } : null
}

export interface AgentPluginsService {
  /** False when the installer is switched off in this worker. */
  readonly available: boolean
  /** The start-up run. Once per activation; a second call returns the first run. */
  start(): Promise<void>
  /** The run after the owner switched the setting on or off. */
  settingChanged(): Promise<void>
  /** The owner's Install or Reinstall. `agent` is checked against the fixed list here. */
  install(agent: unknown): Promise<void>
  /** The owner's Remove. */
  remove(agent: unknown): Promise<void>
  /** The worker is being disposed: no run starts, a run under way starts no further command, and nothing more is written. */
  stop(): void
  view(): AgentPluginsView
}

export function createAgentPluginsService(options: {
  deps: AgentPluginDeps | null
  stateDir: string
  autoInstall: () => boolean
  log: (line: string) => void
  logError: (source: string, err: unknown) => void
}): AgentPluginsService {
  const { deps, stateDir, log, logError } = options
  let stopped = false
  const setup: AgentPluginSetup | null = deps ? { ...deps, stateDir, stopped: () => stopped } : null
  const queue = createSerialQueue()
  let tree: CurrentTree | null = null
  let problem = ''
  /** What the owner's last press said of a stored state it could not start again; shown while the state still cannot be read. */
  let stateProblem = ''
  let started: Promise<void> | null = null

  /** Keeps what a run found out and writes its commands and failures to the log. */
  const take = (out: AgentPluginOutcome, only?: AgentPluginAgentId): void => {
    if (out.tree) tree = out.tree
    problem = out.problem
    // Only the owner's press says more than the read does: why the record could not be started again.
    if (only) stateProblem = out.stateProblem
    for (const line of out.ran) log(`Agent plugins: ran ${line}`)
    if (out.problem) logError('agent-plugins', out.problem)
    if (out.stateProblem) logError('agent-plugins', out.stateProblem)
    for (const agent of AGENT_PLUGIN_AGENTS) {
      const record = out.state[agent.id]
      if ((only && agent.id !== only) || !out.ran.length) continue
      if (record?.status === 'failed' && record.detail !== out.problem) logError('agent-plugins', `${agent.label}: ${record.detail}`)
    }
  }

  const run = async (what: string, work: (setup: AgentPluginSetup) => Promise<AgentPluginOutcome>, only?: AgentPluginAgentId): Promise<void> => {
    if (!setup) throw new Error('The agent plugin installer is not available in this Mentat.')
    if (stopped) return
    try {
      const out = await queue(() => work(setup))
      // What a run found after the worker stopped is no longer anyone's news.
      if (!stopped) take(out, only)
    } catch (err: unknown) {
      // The runner does not throw; this is for what was not foreseen.
      logError('agent-plugins', `${what} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const agentId = (agent: unknown, handler: string): AgentPluginAgentId => {
    if (!isAgentPluginAgentId(agent)) throw new Error(`${handler}: that is not an agent tool Mentat installs its plugin into.`)
    return agent
  }

  const sync = (what: string) => run(what, (s) => syncAgentPlugins(s, { autoInstall: options.autoInstall() }))

  return {
    available: Boolean(setup),
    start: () => (started ??= setup ? sync('Agent plugin start-up') : Promise.resolve()),
    settingChanged: () => sync('Agent plugin run after the setting changed'),
    install: (agent) => {
      const id = agentId(agent, 'agentPlugins.install')
      return run('Agent plugin install', (s) => installAgentPlugin(s, id), id)
    },
    remove: (agent) => {
      const id = agentId(agent, 'agentPlugins.remove')
      // The wish is stored now, before the removal waits its turn: a worker that stops first does not lose it.
      if (setup && !stopped) {
        try {
          noteRemoveWish(setup, id)
        } catch (err: unknown) {
          logError('agent-plugins', `The Remove could not be stored: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return run('Agent plugin removal', (s) => removeAgentPlugin(s, id), id)
    },
    stop: () => {
      stopped = true
    },
    view: () => {
      // Before the first run of this activation the tree is not known yet: read it, which writes nothing.
      if (setup && !tree && !problem) {
        const read = currentTree(setup)
        tree = read.tree
        problem = read.problem
      }
      // Read at every view: the problem goes away when the file can be read again.
      const stored = loadAgentPluginState(stateDir, setup?.io.fs ?? nodeTreeFs, setup?.io.home)
      return agentPluginsView({ state: stored.state, tree, problem: stored.problem ? stateProblem || stored.problem : problem, stateUnreadable: Boolean(stored.problem), autoInstall: options.autoInstall(), stateDir, available: Boolean(setup) })
    }
  }
}

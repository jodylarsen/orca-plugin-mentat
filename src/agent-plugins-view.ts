/**
 * The Review tab's Agent plugins card, as the snapshot carries it: what is stored of the Mentat
 * plugin in each agent tool (`agent-plugins.ts`), in the card's terms. Pure.
 */
import { HEADLESS_BY_DEFAULT, isPlaced } from './agent-plugin-commands'
import { opencodeByHand } from './agent-plugin-opencode'
import { AGENT_PLUGIN_AGENTS, stableCopyDir, type AgentPluginAgentId, type AgentPluginState, type AgentPluginStatus, type CurrentTree } from './agent-plugins'

export interface AgentPluginAgentView {
  id: AgentPluginAgentId
  label: string
  /** `unknown`: not looked at yet since Mentat started for the first time. */
  status: AgentPluginStatus | 'unknown'
  found: boolean
  executable: string
  pluginVersion: string
  hasTools: boolean
  /** Installed, but from another tree than this Mentat's: Reinstall brings it up to date. */
  stale: boolean
  /** The owner removed it, so start-up leaves it alone. */
  removedByOwner: boolean
  /** Its record was lost with the stored state: nothing is known of the plugin in this tool, and both buttons are offered. */
  recordLost: boolean
  detail: string
  at: string
  /**
   * Codex, Antigravity and Qwen Code: whether headless sessions may start a review, `unknown` when
   * Mentat cannot tell; '' where Mentat writes no rule or has not looked. Hermes gets no rule
   * (`headlessByDefault`): `allowed` while its server is there and switched on, as last looked at.
   * Cursor and opencode get no rule either, and are `unknown` while the plugin is there with the
   * review tools: what their headless sessions do without one could not be established.
   */
  headless: 'allowed' | 'not-allowed' | 'unknown' | ''
  /** The tool's headless sessions ask for no approval, so Mentat writes no allow rule for it. */
  headlessByDefault: boolean
  /** Why Mentat could not write the rule, or could not take it out; for a tool of `placed`, why it writes none. */
  headlessDetail: string
  /** Mentat runs no command of this tool (Cursor, opencode): it puts the plugin where the tool reads it. */
  placed: boolean
  /** opencode, while the install failed: what the owner adds to its configuration by hand (`opencodeByHand`); else ''. */
  byHand: string
}

export interface AgentPluginsView {
  autoInstall: boolean
  /** Where the copy the agent tools are pointed at lives. */
  stableDir: string
  /** The plugin version of this Mentat; '' when the tree was not read. */
  pluginVersion: string
  /** This Mentat has the review tool's MCP server, so the plugin carries tools. */
  hasTools: boolean
  /** A problem with the tree, the copy or the state, for the owner. */
  problem: string
  /** The stored state cannot be read: every tool is unknown, and Install or Remove starts the record again. */
  stateUnreadable: boolean
  /** False when the installer is switched off in this worker: the buttons then do nothing. */
  available: boolean
  agents: AgentPluginAgentView[]
}

const headlessOf = (headless: { allowed: boolean | 'unknown' } | undefined): AgentPluginAgentView['headless'] =>
  headless ? (headless.allowed === 'unknown' ? 'unknown' : headless.allowed ? 'allowed' : 'not-allowed') : ''

/** The card's contents, from the stored state. Pure. */
export function agentPluginsView(input: { state: AgentPluginState; tree: CurrentTree | null; problem: string; stateUnreadable?: boolean; autoInstall: boolean; stateDir: string; available: boolean }): AgentPluginsView {
  const { state, tree } = input
  return {
    autoInstall: input.autoInstall,
    stableDir: stableCopyDir(input.stateDir),
    pluginVersion: tree?.version ?? '',
    hasTools: tree?.hasTools ?? false,
    problem: input.problem,
    stateUnreadable: input.stateUnreadable === true,
    available: input.available,
    agents: AGENT_PLUGIN_AGENTS.map((agent) => {
      const record = state[agent.id]
      const byDefault = HEADLESS_BY_DEFAULT.includes(agent.id)
      return {
        id: agent.id,
        label: agent.label,
        status: record?.status ?? 'unknown',
        found: record?.found ?? false,
        executable: record?.executable ?? '',
        pluginVersion: record?.pluginVersion ?? '',
        hasTools: record?.hasTools ?? false,
        stale: Boolean(record && tree && record.status === 'installed' && record.treeHash !== tree.treeHash),
        removedByOwner: record?.removedByOwner === true,
        recordLost: record?.recordLost === true,
        detail: record?.detail ?? '',
        at: record?.at ?? '',
        headless: headlessOf(record?.headless),
        headlessByDefault: byDefault,
        headlessDetail: record?.headless?.detail ?? '',
        placed: isPlaced(agent.id),
        // What to add by hand belongs to an install that failed: after a Remove that failed, the owner asked for the entries to go.
        byHand: agent.id === 'opencode' && record?.status === 'failed' && !record.removedByOwner ? opencodeByHand(stableCopyDir(input.stateDir), tree?.hasTools ?? record.hasTools) : ''
      }
    })
  }
}

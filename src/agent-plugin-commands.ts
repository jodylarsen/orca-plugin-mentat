/**
 * The agent tools Mentat installs its plugin into, and the command plan of each: what is run for an
 * install, a refresh and a removal, and what a good answer of each command is. Pure. The list and
 * every command line are fixed here; nothing from the panel or from a settings value becomes a
 * path or a command. `agent-plugins.ts` runs the plan.
 *
 * What each tool does with each command was found out by running it in a throwaway configuration
 * folder; `docs/agent-plugins.md` has the record.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'

/** The agent tools Mentat installs its plugin into. The panel names one by `id`, never by path or command. */
export const AGENT_PLUGIN_AGENTS = [
  { id: 'claude', label: 'Claude Code', command: 'claude' },
  { id: 'codex', label: 'Codex', command: 'codex' },
  { id: 'antigravity', label: 'Antigravity', command: 'agy' }
] as const

export type AgentPluginAgentId = (typeof AGENT_PLUGIN_AGENTS)[number]['id']
export type AgentDef = (typeof AGENT_PLUGIN_AGENTS)[number]

export const isAgentPluginAgentId = (value: unknown): value is AgentPluginAgentId =>
  typeof value === 'string' && AGENT_PLUGIN_AGENTS.some((agent) => agent.id === value)

export const agentDef = (id: AgentPluginAgentId): AgentDef => AGENT_PLUGIN_AGENTS.find((agent) => agent.id === id)!

/** The marketplace of the plugin tree, and the plugin's id in it. */
const MARKETPLACE = 'mentat'
const PLUGIN_ID = `${AGENT_PLUGIN_NAME}@${MARKETPLACE}`

/** How long one command of an agent tool may take. */
export const AGENT_PLUGIN_TIMEOUT_MS = 60_000

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface CommandStep {
  /** The arguments after the agent tool's command. */
  args: string[]
  /** What a good answer is besides exit 0: a JSON result of Claude Code (`outcome: ok`) or of Codex (`pluginId`). */
  answer?: 'claude-json' | 'codex-plugin-json'
  /** A removal step: a failure that says the thing is not there counts as done. */
  removal?: boolean
}

/**
 * A failed removal that only says there was nothing to remove, in the words each agent tool uses:
 * Claude Code's `failureCode` (`not_installed`, `not_configured`) and messages, Codex's "is not
 * configured or installed", Antigravity's "is not installed". Narrow on purpose: a launcher that
 * fails with "node: not found" has removed nothing.
 */
const ALREADY_GONE = /not_installed|not_configured|is not installed|is not configured or installed|not found in installed plugins|marketplace '[^']*' not found/i

/**
 * The commands of a first install, and of the owner's Install or Reinstall. Every one may be run
 * again over an existing install: each tool answers exit 0 and leaves or replaces what is there.
 */
export function installSteps(id: AgentPluginAgentId, stableDir: string, pathApi: Pick<typeof path, 'join'> = path): CommandStep[] {
  if (id === 'claude') {
    return [
      { args: ['plugin', 'marketplace', 'add', stableDir, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'marketplace', 'update', MARKETPLACE, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'install', PLUGIN_ID, '--scope', 'user', '--json'], answer: 'claude-json' },
      // An install over an install that is older changes nothing; the update takes the new version.
      { args: ['plugin', 'update', PLUGIN_ID, '--scope', 'user'] }
    ]
  }
  if (id === 'codex') {
    return [{ args: ['plugin', 'marketplace', 'add', stableDir] }, { args: ['plugin', 'add', PLUGIN_ID, '--json'], answer: 'codex-plugin-json' }]
  }
  // Antigravity takes the plugin's own folder, not a marketplace.
  return [{ args: ['plugin', 'install', pathApi.join(stableDir, AGENT_PLUGIN_NAME)] }]
}

/**
 * The commands that make an installed plugin current after the tree changed. Claude Code keeps a
 * versioned copy in its own cache, so it is pointed at the copy again, told to read the marketplace and then to update
 * the plugin (the copy's version carries a stamp of the tree, so every changed tree is a new version, see `stampVersions`). Codex and Antigravity keep their own copy:
 * installing again replaces it.
 */
export function refreshSteps(id: AgentPluginAgentId, stableDir: string, pathApi: Pick<typeof path, 'join'> = path): CommandStep[] {
  if (id === 'claude') {
    return [
      // Adding again points a marketplace of this name at the copy, whatever it pointed at before.
      { args: ['plugin', 'marketplace', 'add', stableDir, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'marketplace', 'update', MARKETPLACE, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'update', PLUGIN_ID, '--scope', 'user'] }
    ]
  }
  if (id === 'codex') return [{ args: ['plugin', 'add', PLUGIN_ID, '--json'], answer: 'codex-plugin-json' }]
  return installSteps(id, stableDir, pathApi)
}

export function removeSteps(id: AgentPluginAgentId): CommandStep[] {
  if (id === 'claude') {
    return [
      { args: ['plugin', 'uninstall', PLUGIN_ID, '--scope', 'user', '--json'], answer: 'claude-json', removal: true },
      { args: ['plugin', 'marketplace', 'remove', MARKETPLACE, '--json'], answer: 'claude-json', removal: true }
    ]
  }
  if (id === 'codex') {
    return [
      { args: ['plugin', 'remove', PLUGIN_ID, '--json'], removal: true },
      { args: ['plugin', 'marketplace', 'remove', MARKETPLACE, '--json'], removal: true }
    ]
  }
  return [{ args: ['plugin', 'uninstall', AGENT_PLUGIN_NAME], removal: true }]
}

export interface RunResult {
  /** The exit code; null when the process did not end by itself. */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** Why the process could not be started. */
  error?: string
}

/** The last JSON object an agent tool printed: the whole output, or its last line that is one. */
function jsonAnswer(stdout: string): Record<string, unknown> | null {
  const candidates = [stdout.trim(), ...stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{')).reverse()]
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      // not this one
    }
  }
  return null
}

/** Why a step failed, or '' when it did what it was run for. */
export function stepProblem(step: CommandStep, res: RunResult): string {
  const said = (res.stderr.trim() || res.stdout.trim() || 'no output').slice(0, 4096)
  if (res.error) return `could not be started: ${res.error}`
  if (res.timedOut) return `did not finish in ${Math.round(AGENT_PLUGIN_TIMEOUT_MS / 1000)} s`
  if (res.code !== 0) {
    if (step.removal && ALREADY_GONE.test(`${res.stdout}\n${res.stderr}`)) return ''
    return `failed (exit ${res.code ?? 'none'}): ${said}`
  }
  if (!step.answer) return ''
  const answer = jsonAnswer(res.stdout)
  const good = step.answer === 'claude-json' ? answer?.outcome === 'ok' : answer?.pluginId === PLUGIN_ID
  if (good) return ''
  return answer ? `was refused: ${typeof answer.message === 'string' ? answer.message : said}` : `gave an answer Mentat cannot read: ${said}`
}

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
  { id: 'antigravity', label: 'Antigravity', command: 'agy' },
  { id: 'qwen-code', label: 'Qwen Code', command: 'qwen' },
  { id: 'hermes', label: 'Hermes', command: 'hermes' },
  { id: 'cursor', label: 'Cursor', command: 'cursor-agent' },
  { id: 'opencode', label: 'opencode', command: 'opencode' }
] as const

/**
 * The tools whose headless sessions call an MCP tool without asking: Mentat writes no allow rule
 * for them, and the card says so (Hermes 0.22.5, `docs/agent-plugins.md`).
 */
export const HEADLESS_BY_DEFAULT: readonly AgentPluginAgentId[] = ['hermes']

export type AgentPluginAgentId = (typeof AGENT_PLUGIN_AGENTS)[number]['id']

/**
 * The tools Mentat runs no command of (`docs/agent-plugins.md` says why for each): it puts its own
 * folder or its own entries where the tool reads them, and takes them out again. Cursor has no
 * command that installs a local plugin; opencode's commands start a background service.
 */
export type PlacedAgentId = 'cursor' | 'opencode'
export const isPlaced = (id: AgentPluginAgentId): id is PlacedAgentId => id === 'cursor' || id === 'opencode'
/**
 * The tools in which what is named `mentat` is a whole folder that a removal deletes: Mentat
 * stands behind it by a fingerprint (`agent-plugin-fingerprint.ts`) and removes or replaces it only
 * while it still has that. Qwen Code's installed extension, and the folder Mentat places for Cursor.
 */
export const FOLDER_PRINT: readonly AgentPluginAgentId[] = ['qwen-code', 'cursor']
export type AgentDef = (typeof AGENT_PLUGIN_AGENTS)[number]

export const isAgentPluginAgentId = (value: unknown): value is AgentPluginAgentId =>
  typeof value === 'string' && AGENT_PLUGIN_AGENTS.some((agent) => agent.id === value)

export const agentDef = (id: AgentPluginAgentId): AgentDef => AGENT_PLUGIN_AGENTS.find((agent) => agent.id === id)!

/** The marketplace of the plugin tree, and the plugin's id in it. */
const MARKETPLACE = 'mentat'
const PLUGIN_ID = `${AGENT_PLUGIN_NAME}@${MARKETPLACE}`
/** The key of the MCP server in Hermes' `config.yaml`. */
const HERMES_SERVER = `mcp_servers.${AGENT_PLUGIN_NAME}`

/** How long one command of an agent tool may take. */
export const AGENT_PLUGIN_TIMEOUT_MS = 60_000

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface CommandStep {
  /** The arguments after the agent tool's command. */
  args: string[]
  /**
   * What a good answer is besides exit 0: a JSON result of Claude Code (`outcome: ok`) or of Codex
   * (`pluginId`), or the words of a tool that exits 0 without having done it: Qwen Code's
   * "installed successfully" (without consent it asks, installs nothing and exits 0), Hermes'
   * "Set <key>" (an unknown key exits 0) and "Removed 'mentat'" or "'mentat' not found".
   */
  answer?: 'claude-json' | 'codex-plugin-json' | 'qwen-installed' | 'hermes-set' | 'hermes-removed'
  /** A removal: the answer of a failed run that only says there was nothing to remove. Without one, every failure is a failure. */
  gone?: AlreadyGone
  /** A removal step: a failure that says the thing is not there counts as done. */
  removal?: boolean
  /**
   * No command: the link from the tool's skills folder to the copy's `skills` folder is made or
   * removed (`agent-plugin-skill-link.ts`). `args` is empty.
   */
  link?: 'make' | 'remove'
  /**
   * No command, for a tool of `isPlaced`: Mentat's folder or entries are put where the tool reads
   * them, or taken out (`agent-plugins-placed.ts`). `args` is empty.
   */
  place?: 'put' | 'remove'
}

/** The node arguments of the review tool's MCP server (`mcpServerEntry`), or null when this Mentat has none. */
export type McpArgs = { readonly args: readonly string[] } | null

/** A step as the log and a problem name it: the command line, or what a link step does. */
export function stepLine(command: string, step: CommandStep): string {
  if (step.link) return step.link === 'make' ? `${command}: link skills/${AGENT_PLUGIN_NAME} to the copy` : `${command}: remove the link skills/${AGENT_PLUGIN_NAME}`
  if (step.place) return step.place === 'put' ? `${command}: put Mentat's plugin where the tool reads it (no command)` : `${command}: take Mentat's plugin out (no command)`
  return `${command} ${step.args.join(' ')}`
}

/**
 * A failed removal that only says there was nothing to remove, for one tool and one operation: the
 * whole answer that tool gave, on both streams, and nothing beside it. Each was seen by hand in a
 * throwaway configuration, in one version of each tool (`docs/agent-plugins.md` has them stream by
 * stream): Claude Code 2.1.358 prints one JSON object with a `failureCode` and one line on its
 * error stream, Codex 0.180.0, Antigravity 1.6.7 and Qwen Code 0.35.1 one line on the error stream
 * and nothing else. Only blanks and line ends around a line are taken off; no prefix, suffix or
 * further line is allowed, since none was seen. Another version that words it otherwise is
 * therefore a failed removal: the step stops, the record is failed with the tool's words, and
 * nothing counts as removed (fail closed). Codex's `plugin remove` exits 0 when there is nothing,
 * and so does Hermes' `mcp remove` (its `cmd_mcp_remove` in `hermes_cli/mcp_config.py` returns
 * after printing; read, since Hermes cannot be run here): neither has a failure that means
 * "already gone".
 */
export interface AlreadyGone {
  /** The exit code the answer came with. */
  code: number
  /** The whole of what the tool prints on its error stream: this one line. */
  stderr: string
  /** Claude Code: its output is one JSON object that says it failed, with this `failureCode`. Without it the output is empty. */
  failureCode?: string
}
const GONE = {
  claudePlugin: { code: 1, failureCode: 'not_installed', stderr: `✘ Failed to uninstall plugin "${PLUGIN_ID}": Plugin "${PLUGIN_ID}" not found in installed plugins` },
  claudeMarketplace: { code: 1, failureCode: 'not_configured', stderr: `✘ Failed to remove marketplace: Marketplace '${MARKETPLACE}' not found` },
  codexMarketplace: { code: 1, stderr: `Error: marketplace \`${MARKETPLACE}\` is not configured or installed` },
  antigravity: { code: 1, stderr: `Error: error uninstalling plugin: plugin "${AGENT_PLUGIN_NAME}" is not installed` },
  qwen: { code: 1, stderr: 'Extension not found. Use uninstall --slot to target another installed version.' }
} as const satisfies Record<string, AlreadyGone>

/** The lines of a tool's output that hold anything, without the blanks and line ends around them. */
const linesOf = (text: string): string[] => text.split('\n').map((line) => line.replace(/^[ \t\r]+/, '').replace(/[ \t\r]+$/, '')).filter(Boolean)

/**
 * Whether a removal that failed gave the step's own "nothing to remove" answer, and nothing else:
 * the whole of both streams is compared, so that the sentence inside a larger failure, or beside
 * another line, is a failure.
 */
function alreadyGone(step: CommandStep, res: RunResult): boolean {
  const gone = step.gone
  if (!step.removal || !gone) return false
  if (res.code !== gone.code || res.timedOut || res.error !== undefined) return false
  const [said, ...more] = linesOf(res.stderr)
  if (said !== gone.stderr || more.length) return false
  const printed = linesOf(res.stdout)
  if (gone.failureCode === undefined) return printed.length === 0
  if (printed.length !== 1) return false
  try {
    const answer: unknown = JSON.parse(printed[0])
    return Boolean(answer) && typeof answer === 'object' && (answer as Record<string, unknown>).outcome === 'failed' && (answer as Record<string, unknown>).failureCode === gone.failureCode
  } catch {
    return false
  }
}

/**
 * The commands of a first install, and of the owner's Install or Reinstall. Every one may be run
 * again over an existing install: each tool answers exit 0 and leaves or replaces what is there.
 * Qwen Code refuses an install over an install, so the extension that is there is taken out first.
 * Hermes has no plugin of this kind: its MCP server is set key by key with `config set` (`mcp add`
 * asks and cancels without a terminal) from `mcp`, or taken out when this Mentat has no review
 * tools, and its skills are a link. The link comes first: it needs the skills folder Hermes makes
 * when it first runs, so a Hermes that never ran, or whose `HERMES_HOME` cannot be used, gets no
 * command at all (its first command would set up its whole runtime, past the time limit).
 */
export function installSteps(id: AgentPluginAgentId, stableDir: string, pathApi: Pick<typeof path, 'join'> = path, mcp: McpArgs = null): CommandStep[] {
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
  if (id === 'qwen-code') {
    return [
      { args: ['extensions', 'uninstall', AGENT_PLUGIN_NAME], removal: true, gone: GONE.qwen },
      { args: ['extensions', 'install', pathApi.join(stableDir, AGENT_PLUGIN_NAME), '--consent'], answer: 'qwen-installed' }
    ]
  }
  if (id === 'hermes') {
    // The arguments before the command: an entry with a command and no arguments is a server Hermes would start.
    const server: CommandStep[] = mcp
      ? [
          { args: ['config', 'set', `${HERMES_SERVER}.args`, JSON.stringify(mcp.args)], answer: 'hermes-set' },
          { args: ['config', 'set', `${HERMES_SERVER}.command`, 'node'], answer: 'hermes-set' }
        ]
      : [{ args: ['mcp', 'remove', AGENT_PLUGIN_NAME], answer: 'hermes-removed', removal: true }]
    return [{ args: [], link: 'make' }, ...server]
  }
  // No command of these tools is run, whatever the list below says for a tool it does not name.
  if (isPlaced(id)) return [{ args: [], place: 'put' }]
  // Antigravity takes the plugin's own folder, not a marketplace.
  return [{ args: ['plugin', 'install', pathApi.join(stableDir, AGENT_PLUGIN_NAME)] }]
}

/**
 * The commands that make an installed plugin current after the tree changed. Claude Code keeps a
 * versioned copy in its own cache, so it is pointed at the copy again, told to read the marketplace and then to update
 * the plugin (the copy's version carries a stamp of the tree, so every changed tree is a new version, see `stampVersions`). Codex and Antigravity keep their own copy:
 * installing again replaces it. Qwen Code keeps its own copy too, and its `extensions update` does
 * not refresh an extension installed from a folder ("already up to date"): it is taken out and
 * installed again. Hermes reads the skills through the link; its server entry is set again.
 */
export function refreshSteps(id: AgentPluginAgentId, stableDir: string, pathApi: Pick<typeof path, 'join'> = path, mcp: McpArgs = null): CommandStep[] {
  if (id === 'claude') {
    return [
      // Adding again points a marketplace of this name at the copy, whatever it pointed at before.
      { args: ['plugin', 'marketplace', 'add', stableDir, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'marketplace', 'update', MARKETPLACE, '--json'], answer: 'claude-json' },
      { args: ['plugin', 'update', PLUGIN_ID, '--scope', 'user'] }
    ]
  }
  if (id === 'codex') return [{ args: ['plugin', 'add', PLUGIN_ID, '--json'], answer: 'codex-plugin-json' }]
  return installSteps(id, stableDir, pathApi, mcp)
}

export function removeSteps(id: AgentPluginAgentId): CommandStep[] {
  if (id === 'claude') {
    return [
      { args: ['plugin', 'uninstall', PLUGIN_ID, '--scope', 'user', '--json'], answer: 'claude-json', removal: true, gone: GONE.claudePlugin },
      { args: ['plugin', 'marketplace', 'remove', MARKETPLACE, '--json'], answer: 'claude-json', removal: true, gone: GONE.claudeMarketplace }
    ]
  }
  if (id === 'codex') {
    return [
      { args: ['plugin', 'remove', PLUGIN_ID, '--json'], removal: true },
      { args: ['plugin', 'marketplace', 'remove', MARKETPLACE, '--json'], removal: true, gone: GONE.codexMarketplace }
    ]
  }
  if (id === 'qwen-code') return [{ args: ['extensions', 'uninstall', AGENT_PLUGIN_NAME], removal: true, gone: GONE.qwen }]
  if (id === 'hermes') return [hermesServerRemoval(), { args: [], link: 'remove' }]
  if (isPlaced(id)) return [{ args: [], place: 'remove' }]
  return [{ args: ['plugin', 'uninstall', AGENT_PLUGIN_NAME], removal: true, gone: GONE.antigravity }]
}

/** Takes Hermes' server out; also what takes back a server entry a failed first install made. */
export const hermesServerRemoval = (): CommandStep => ({ args: ['mcp', 'remove', AGENT_PLUGIN_NAME], answer: 'hermes-removed', removal: true })

/**
 * The tools whose commands would replace or delete whatever is named `mentat` in them, whoever put
 * it there: before any command, Mentat makes sure the thing is its own (`agent-plugin-ownership.ts`).
 * The other tools name the plugin by its marketplace, `mentat@mentat`.
 */
export const NAMED_MENTAT_ONLY: readonly AgentPluginAgentId[] = ['qwen-code', 'hermes']

/**
 * The tools whose record of the plugin is there only with the review tools: Hermes' record is its
 * server entry, and a Hermes with the skills only has none. Its absence then says nothing.
 */
export const RECORD_ONLY_WITH_TOOLS: readonly AgentPluginAgentId[] = ['hermes']
/** The tools that read the plugin's skills through a link into the stable copy (`agent-plugin-skill-link.ts`). */
export const LINKS_SKILLS: readonly AgentPluginAgentId[] = ['hermes']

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

/** Whether a tool that exits 0 either way printed that it did what the step is for. */
function saysDone(step: CommandStep, stdout: string): boolean {
  if (step.answer === 'qwen-installed') return stdout.includes(`Extension "${AGENT_PLUGIN_NAME}" installed successfully`)
  if (step.answer === 'hermes-set') return stdout.includes(`Set ${step.args[2]} = `)
  return stdout.includes(`Removed '${AGENT_PLUGIN_NAME}'`) || stdout.includes(`Server '${AGENT_PLUGIN_NAME}' not found`)
}

/**
 * Whether a removal step that went well took something out of the tool, as opposed to finding
 * nothing there: exit 0 (a tool that fails with "not there" took nothing out), and for Hermes,
 * which exits 0 either way, its word "Removed".
 */
export function tookOut(step: CommandStep, res: RunResult): boolean {
  if (!step.removal || res.code !== 0 || res.error || res.timedOut) return false
  return step.answer === 'hermes-removed' ? res.stdout.includes(`Removed '${AGENT_PLUGIN_NAME}'`) : true
}

/** Why a step failed, or '' when it did what it was run for. */
export function stepProblem(step: CommandStep, res: RunResult): string {
  const said = (res.stderr.trim() || res.stdout.trim() || 'no output').slice(0, 4096)
  if (res.error) return `could not be started: ${res.error}`
  if (res.timedOut) return `did not finish in ${Math.round(AGENT_PLUGIN_TIMEOUT_MS / 1000)} s`
  if (res.code !== 0) {
    if (alreadyGone(step, res)) return ''
    return `failed (exit ${res.code ?? 'none'}): ${said}`
  }
  if (!step.answer) return ''
  if (step.answer === 'qwen-installed' || step.answer === 'hermes-set' || step.answer === 'hermes-removed') {
    return saysDone(step, res.stdout) ? '' : `gave an answer Mentat cannot read: ${said}`
  }
  const answer = jsonAnswer(res.stdout)
  const good = step.answer === 'claude-json' ? answer?.outcome === 'ok' : answer?.pluginId === PLUGIN_ID
  if (good) return ''
  return answer ? `was refused: ${typeof answer.message === 'string' ? answer.message : said}` : `gave an answer Mentat cannot read: ${said}`
}

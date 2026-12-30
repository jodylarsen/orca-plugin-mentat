/**
 * Whose the thing named `mentat` in an agent tool is, for the two tools whose commands would
 * replace or delete whatever has that name: Qwen Code's extension and Hermes' MCP server. Pure.
 *
 * Mentat changes or removes it only when it is Mentat's own:
 *   - Mentat's stored record says it installed it: the tool's record is the one the plugin was
 *     seen in after an install of Mentat's (`toolRecord`), or
 *   - it is exactly what Mentat writes: an extension installed from the plugin's folder in the
 *     stable copy; a server whose `command` and `args` are those of this Mentat's MCP entry.
 * Anything else of that name is the owner's: no command runs and nothing changes. A record that
 * cannot be read says neither, so nothing runs then either.
 *
 * Also here: what is said of headless reviews for a tool that asks for no approval (Hermes), which
 * depends on the same reading of its record.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'
import type { HeadlessReview } from './agent-plugin-allow-rule'
import { NAMED_MENTAT_ONLY, type AgentPluginAgentId, type McpArgs } from './agent-plugin-commands'
import type { ToolRecord } from './agent-plugin-records'

export interface OwnershipFacts {
  stableDir: string
  /** The node arguments of this Mentat's MCP entry; null when it has no review tools. */
  mcp: McpArgs
  /** `toolRecord` of Mentat's stored record for the tool: where the plugin was seen after Mentat installed it. */
  sawAt?: string
  pathApi?: Pick<typeof path, 'join' | 'resolve'>
}

const LEFT = 'so Mentat left it as it is'

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, index) => value === b[index])

/** Whether Hermes' entry is what Mentat writes: its arguments, and `node` or no command yet (a run that was cut short after the first key). */
function serverIsMentats(seen: ToolRecord, mcp: McpArgs): boolean {
  const entry = seen.entry
  if (!entry?.plain || !mcp || !entry.args) return false
  return sameList(entry.args, mcp.args) && (entry.command === undefined || entry.command === 'node')
}

/**
 * Why Mentat may not change or remove what is named `mentat` in the tool; '' when nothing is there,
 * when it is Mentat's own, and for a tool whose commands touch nothing else (Claude Code, Codex,
 * Antigravity: their plugin is named by its marketplace).
 */
export function notMentatsProblem(id: AgentPluginAgentId, seen: ToolRecord, facts: OwnershipFacts): string {
  if (!NAMED_MENTAT_ONLY.includes(id)) return ''
  const tool = id === 'hermes' ? 'Hermes' : 'Qwen Code'
  const where = seen.path ? ` (${seen.path})` : ''
  if (seen.state === 'absent') return ''
  if (seen.state === 'unreadable') {
    const what = id === 'hermes' ? 'a server named mentat there' : 'an extension named mentat there'
    return `${tool}'s own record${where} cannot be read (${seen.reason ?? 'unknown reason'}), so Mentat cannot tell whether ${what} is its own, and left it as it is`
  }
  if (facts.sawAt && facts.sawAt === seen.path) return ''
  const p = facts.pathApi ?? path
  if (id === 'qwen-code') {
    if (seen.source && p.resolve(seen.source) === p.resolve(p.join(facts.stableDir, AGENT_PLUGIN_NAME))) return ''
    return `an extension named mentat is already in Qwen Code${where} and is not Mentat's, ${LEFT}. Uninstall it in Qwen Code to have Mentat's plugin there`
  }
  if (serverIsMentats(seen, facts.mcp)) return ''
  return `a server named mentat is already in Hermes' configuration${where} and is not Mentat's, ${LEFT}. Take it out in Hermes to have Mentat's review tools there`
}

/**
 * What is said of headless reviews in a tool that asks for no approval, from its own record: they
 * may start while the server is there and switched on. Mentat writes no rule for such a tool.
 */
export function headlessWithoutRule(label: string, seen: ToolRecord): HeadlessReview {
  const where = seen.path ? ` (${seen.path})` : ''
  if (seen.state === 'unreadable') {
    return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${label} sessions may start a review: ${label}'s configuration${where} cannot be read (${seen.reason ?? 'unknown reason'}).` }
  }
  if (seen.state === 'absent') return { allowed: false, detail: `Headless ${label} sessions cannot start a review: the server mentat is not in ${label}'s configuration${where}. Press Reinstall to set it again.` }
  if (seen.entry?.off) return { allowed: false, detail: `Headless ${label} sessions cannot start a review: the server mentat is switched off in ${label}'s configuration${where} (enabled: false).` }
  return { allowed: true, detail: '' }
}

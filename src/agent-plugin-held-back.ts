/**
 * What a start does about a tool that had the plugin before any command runs for it. Pure: the
 * tool's record is read by the caller (`agent-plugins.ts`).
 */
import { FOLDER_PRINT, RECORD_ONLY_WITH_TOOLS, type AgentDef } from './agent-plugin-commands'
import { NO_FINGERPRINT } from './agent-plugin-fingerprint'
import type { ToolRecord } from './agent-plugin-records'
import type { AgentPluginRecord } from './agent-plugin-state'

/**
 * Before any start-up command for a tool that had the plugin: is it still in the agent tool? A
 * refresh is an install for Codex and Antigravity, and what follows a failed run is the whole
 * install, so either would bring back what the owner took out with the tool's own command. Returns
 * null to go on, or the record to keep with no command run. Only the absence from the record the
 * plugin was seen in (`seen`: the tool's record as read now) says the owner removed it: a tool whose account wrapper keeps its
 * configuration elsewhere has no plugin in the folder Mentat can see, and that says nothing.
 */
export function heldBack(agent: AgentDef, prev: AgentPluginRecord, seen: ToolRecord, how: { executable: string; at: string; commandsDue: boolean; scrub: (text: string) => string }): AgentPluginRecord | null {
  const { executable, at, commandsDue } = how
  if (seen.state === 'present') return null
  // Gone where it was seen by Mentat's own removal that was never made good, or never there: a tool whose record is its server entry has none without the review tools.
  const ownRemoval = prev.selfRemoved === true && Boolean(prev.toolRecord) && prev.toolRecord === seen.path
  // A stored place means a server was seen: its absence then says something, whatever a failed record says of the tools.
  const neverThere = RECORD_ONLY_WITH_TOOLS.includes(agent.id) && !prev.hasTools && !prev.toolRecord
  if (seen.state === 'absent' && (ownRemoval || neverThere)) return null
  const removedWhereSeen = seen.state === 'absent' && Boolean(prev.toolRecord) && prev.toolRecord === seen.path
  // No command is due (the tool has this tree): there is
  // nothing to hold back, so nothing to warn of. Only a plain removal is still recorded.
  if (!commandsDue && !removedWhereSeen) return null
  const where = seen.path ? ` (${seen.path})` : ''
  const say = how.scrub
  if (removedWhereSeen) {
    const detail = say(`The plugin is no longer in ${agent.label}'s own record${where}: it was removed there. Mentat leaves it out until you press Install.`)
    // A tool whose thing is a folder: whatever is under the name later is not an install Mentat verified.
    const print = FOLDER_PRINT.includes(agent.id) ? { fingerprint: NO_FINGERPRINT } : {}
    return { found: true, executable, status: 'removed', treeHash: '', pluginVersion: '', hasTools: false, detail, at, removedByOwner: true, ...print }
  }
  const why =
    seen.state === 'absent'
      ? `Mentat does not find the plugin in ${agent.label}'s record${where} and cannot tell whether you removed it. Press Reinstall to have this Mentat's plugin, or Remove to leave it out.`
      : seen.state === 'disabled'
        ? `the plugin is switched off in ${agent.label}${where}, and bringing it up to date would switch it on again. Press Reinstall to do both.`
        : `${agent.label}'s record of its plugins${where} cannot be read (${seen.reason ?? 'unknown reason'}), so Mentat cannot tell whether you removed the plugin.`
  return { ...prev, found: true, executable, detail: say(`Not brought up to date: ${why}`) }
}

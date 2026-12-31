/**
 * The steps of the tools Mentat runs no command of (`isPlaced`): Cursor gets a copy of the
 * plugin's folder in its local plugins (`agent-plugin-cursor.ts`), opencode Mentat's two entries
 * in its configuration file (`agent-plugin-opencode.ts`). The runner (`agent-plugins.ts`) reaches
 * them as the place step of a plan, behind the same gate and with the same record as a command.
 * Never throws.
 */
import * as path from 'node:path'
import { MCP_FILES } from './agent-plugin-copy'
import { agentDef, type PlacedAgentId } from './agent-plugin-commands'
import { cursorPut, cursorRemove, type CursorHow } from './agent-plugin-cursor'
import { cursorLedger } from './agent-plugin-cursor-staging'
import { opencodeOwn, opencodePut, opencodeRemove } from './agent-plugin-opencode'
import type { PlaceResult } from './agent-plugin-run'
import { stableCopyDir, type AgentPluginRecord } from './agent-plugin-state'
import { cursorOwns, cursorWants, noteIdentity } from './agent-plugins-gate'
import { errorText, load, opencodeIoOf, opencodeWantOf, toolRecordOf, type AgentPluginSetup } from './agent-plugins-setup'

/** What the owner is told when Mentat does not edit opencode's file: where the entries are, and where they go. */
function byHand(setup: AgentPluginSetup): string {
  const want = opencodeWantOf(setup)
  const entry = path.join(stableCopyDir(setup.stateDir), ...MCP_FILES[0].split('/'))
  const server = want.server ? `"mcp.servers.mentat": { "type": "local", "command": ["node", then the args of "mentat" in ${entry}] } and ` : ''
  return `To add Mentat's entries by hand: ${server}${want.skills} in the list "skills"`
}

function cursorStep(setup: AgentPluginSetup, what: 'put' | 'remove', prev: AgentPluginRecord | undefined): PlaceResult {
  // Where the folder is, as the gate saw it: the same read.
  const dir = toolRecordOf(setup, 'cursor').path
  const how: CursorHow = { owns: cursorOwns(setup, prev), ledger: cursorLedger(setup.stateDir, setup.io.fs) }
  if (what === 'remove') return cursorRemove(dir, setup.io.fs, how)
  let wanted: ReadonlyMap<string, Buffer>
  try {
    wanted = cursorWants(setup)()
  } catch (err: unknown) {
    return { problem: `the copy of the plugin cannot be read whole (${errorText(err)}), so nothing was placed for Cursor`, acted: false }
  }
  return cursorPut(dir, wanted, setup.io.fs, how)
}

function opencodeStep(setup: AgentPluginSetup, what: 'put' | 'remove', executable: string): PlaceResult {
  const io = opencodeIoOf(setup)
  if (typeof io === 'string') return { problem: io, acted: false }
  const want = opencodeWantOf(setup)
  const own = opencodeOwn(load(setup).state.opencode?.identity, want)
  if (what === 'remove') return opencodeRemove(io, own)
  return opencodePut(io, want, own, { intent: (identity) => noteIdentity(setup, 'opencode', executable, identity), byHand: byHand(setup) })
}

/**
 * One place step. `prev`: the record the gate judges by, once more right before anything of the
 * tool is removed or replaced, and for Cursor's folder again once it is moved out of its place.
 * What the step did before it threw is not known, so that counts as tried.
 */
export function placeAct(setup: AgentPluginSetup, id: PlacedAgentId, what: 'put' | 'remove', executable: string, prev: AgentPluginRecord | undefined): PlaceResult {
  try {
    return id === 'cursor' ? cursorStep(setup, what, prev) : opencodeStep(setup, what, executable)
  } catch (err: unknown) {
    return { problem: `${agentDef(id).label}: ${errorText(err)}`, acted: true }
  }
}

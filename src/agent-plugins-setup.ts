/**
 * What the installer of the agent plugin works on (`AgentPluginSetup`, with its injectable I/O) and
 * the reads every part of it shares: Mentat's stored state, the tool's own record, the MCP entry,
 * and whose the thing named `mentat` in a tool is. The runner is `agent-plugins.ts`, what a record
 * says of headless reviews `agent-plugins-headless.ts`.
 */
import { mcpFileEntry, mcpServerEntry, type TreeFs } from './agent-plugin-copy'
import type { AllowRuleIo } from './agent-plugin-allow-rule'
import { canonicalJson, type ToolRecord, type ToolRecordPlace } from './agent-plugin-records'
import { NAMED_MENTAT_ONLY, isPlaced, type AgentPluginAgentId, type PlacedAgentId, type RunResult } from './agent-plugin-commands'
import { cursorRecord } from './agent-plugin-cursor'
import { opencodeOwn, opencodeRecord, opencodeWant, type OpencodeIo } from './agent-plugin-opencode'
import type { OpencodeWant } from './agent-plugin-opencode-edit'
import { notMentatsProblem, type OwnershipFacts } from './agent-plugin-ownership'
import type { SkillLinkIo } from './agent-plugin-skill-link'
import { STATE_FILE_MODE, loadAgentPluginState, scrubDetail, stableCopyDir, stateFile, type AgentPluginState, type StoredAgentPluginState } from './agent-plugin-state'

export interface AgentPluginIo {
  fs: TreeFs
  /** The absolute path of a command on PATH, or null. */
  which(command: string): string | null
  /** Runs a program with an argument array and no shell. Never throws. */
  run(executable: string, args: string[], options: { timeoutMs: number; cwd: string }): Promise<RunResult>
  /** Whether the plugin is in the agent tool, read from the tool's own local record and never by running the tool. The tools Mentat runs no command of are not asked here: what it placed for them is read through `fs` and `allowRule.files` (`toolRecordOf`). */
  pluginRecord(id: Exclude<AgentPluginAgentId, PlacedAgentId>): ToolRecord
  /** The settings files of Codex, Antigravity and Qwen Code, for the allow rule of `review_work` (`agent-plugin-allow-rule.ts`). Without it no settings file is read or written. */
  allowRule?: AllowRuleIo
  /** Hermes' skills folder, for the link to the copy's skills (`agent-plugin-skill-link.ts`). Without it no link is made or removed, and an install that needs one fails. */
  links?: SkillLinkIo
  /** The environment and home folder the agent tools run with, for the tools Mentat runs no command of (Cursor's plugin folder, opencode's configuration). Without it, that of `allowRule` or `links`. */
  place?: ToolRecordPlace
  /** Milliseconds since the epoch. */
  now(): number
  /** The user's home folder, taken out of every problem text that is stored or shown. */
  home: string
}

/** What the installer works on. `mcpCliPath`: the review tool's MCP entry file, or null when its place is unknown. */
export interface AgentPluginSetup {
  io: AgentPluginIo
  /** The `agent-plugin/` folder of this Mentat. */
  sourceDir: string
  stateDir: string
  mcpCliPath: string | null
  /** True once the worker is being disposed: no further command is started and nothing more is written. */
  stopped?: () => boolean
}

export const halted = (setup: AgentPluginSetup): boolean => setup.stopped?.() === true

export const load = (setup: AgentPluginSetup): StoredAgentPluginState => loadAgentPluginState(setup.stateDir, setup.io.fs, setup.io.home)

export function writeAgentPluginState(stateDir: string, state: AgentPluginState, tfs: TreeFs): void {
  const data = Buffer.from(`${JSON.stringify({ schema: 1, agents: state }, null, 2)}\n`)
  tfs.write(stateFile(stateDir), data, { tmpDir: stateDir, mode: STATE_FILE_MODE })
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export const stamp = (io: AgentPluginIo): string => new Date(io.now()).toISOString()

/** The MCP entry for the copy: only when the server's entry file is there. */
export function mcpFor(setup: AgentPluginSetup) {
  const cli = setup.mcpCliPath
  return cli && setup.io.fs.kind(cli) === 'file' ? mcpServerEntry(cli, setup.stateDir) : null
}

export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

export const say = (setup: AgentPluginSetup, text: string): string => scrubDetail(sentence(text), setup.io.home)

/** The tool's record for the ownership check; a tool that needs none is not asked. */
export const NOT_ASKED: ToolRecord = { state: 'present', path: '' }

export const ownedRecord = (setup: AgentPluginSetup, id: AgentPluginAgentId): ToolRecord => (NAMED_MENTAT_ONLY.includes(id) || isPlaced(id) ? toolRecordOf(setup, id) : NOT_ASKED)

/** The stable copy, this Mentat's MCP entry and the server entry it generates for an agent tool to copy: what Mentat writes today. */
export function ownershipFacts(setup: AgentPluginSetup): Pick<OwnershipFacts, 'stableDir' | 'mcp' | 'server'> {
  const stableDir = stableCopyDir(setup.stateDir)
  try {
    const mcp = mcpFor(setup)
    return { stableDir, mcp, server: mcp ? canonicalJson(mcpFileEntry(mcp)) : null }
  } catch {
    // Without the entry nothing is Mentat's by what it writes today; what it stored still says what it installed.
    return { stableDir, mcp: null, server: null }
  }
}

/** Why Mentat may not change what is named `mentat` in the tool (`notMentatsProblem`); '' when it may. `stored`: the `identity` of Mentat's record for the tool. */
export function foreignProblem(setup: AgentPluginSetup, id: AgentPluginAgentId, seen: ToolRecord, stored: readonly string[] | undefined): string {
  if (!NAMED_MENTAT_ONLY.includes(id)) return ''
  return notMentatsProblem(id, seen, { ...ownershipFacts(setup), stored })
}

/** Where the tools Mentat runs no command of keep what it places; null when this Mentat was not told. */
export const placeOf = (io: AgentPluginIo): ToolRecordPlace | null => io.place ?? io.allowRule?.place ?? io.links?.place ?? null

/** What Mentat writes into opencode's configuration today: the server only with the review tools. */
export const opencodeWantOf = (setup: AgentPluginSetup): OpencodeWant => opencodeWant(stableCopyDir(setup.stateDir), ownershipFacts(setup).mcp)

/** opencode's configuration file as the installer reaches it, or why it cannot. */
export function opencodeIoOf(setup: AgentPluginSetup): OpencodeIo | string {
  const place = placeOf(setup.io)
  const files = setup.io.allowRule?.files
  if (!place) return NO_PLACE
  return files ? { files, place } : 'this Mentat cannot read or write settings files'
}
const NO_PLACE = 'this Mentat does not know where the tool keeps its configuration'

/** What Mentat placed for a tool it runs no command of, read now: Cursor's folder, or Mentat's own entries in opencode's configuration (by what its record says is its own, and what it writes today). */
function placedRecord(setup: AgentPluginSetup, id: PlacedAgentId): ToolRecord {
  if (id === 'cursor') {
    const place = placeOf(setup.io)
    return place ? cursorRecord(place, setup.io.fs) : { state: 'unreadable', path: '', reason: NO_PLACE }
  }
  const io = opencodeIoOf(setup)
  if (typeof io === 'string') return { state: 'unreadable', path: '', reason: io }
  return opencodeRecord(io, opencodeOwn(load(setup).state[id]?.identity, opencodeWantOf(setup)))
}

export function toolRecordOf(setup: AgentPluginSetup, id: AgentPluginAgentId): ToolRecord {
  try {
    return isPlaced(id) ? placedRecord(setup, id) : setup.io.pluginRecord(id)
  } catch (err: unknown) {
    return { state: 'unreadable', path: '', reason: errorText(err) }
  }
}

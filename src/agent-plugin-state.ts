/**
 * What Mentat stores of its plugin in each agent tool: the record of one tool, the state file
 * `<stateDir>/agent-plugins.json` (read whole or not at all, written atomically), and `scrubDetail`,
 * which makes text from an agent tool or an error fit to store and show. `agent-plugins.ts` runs
 * the installer on it.
 */
import * as path from 'node:path'
import { headlessFrom, type HeadlessReview } from './agent-plugin-allow-rule'
import { AGENT_PLUGIN_AGENTS, type AgentPluginAgentId } from './agent-plugin-commands'
import type { TreeFs } from './agent-plugin-copy'
import { fingerprintFrom } from './agent-plugin-fingerprint'
import { cleanText } from './driver-scrub'

export const AGENT_PLUGIN_STATE_FILE = 'agent-plugins.json'
export const AGENT_PLUGIN_COPY_DIR = 'agent-plugin'
/** The longest problem text kept for one agent tool. */
export const MAX_DETAIL_CHARS = 400
export const STATE_FILE_MODE = 0o600
const MAX_STATE_BYTES = 64 * 1024


export type AgentPluginStatus = 'installed' | 'failed' | 'not-found' | 'removed' | 'off'

export interface AgentPluginRecord {
  /**
   * The agent tool's command was on PATH when it was last looked for. A tool that is gone from
   * PATH keeps what is known of its plugin (`installed`, `failed`, `removed`): only one nothing
   * is known of becomes `not-found`.
   */
  found: boolean
  executable: string
  status: AgentPluginStatus
  /** The hash of the tree that was installed; '' when none is. */
  treeHash: string
  pluginVersion: string
  /** The installed tree carries the review tools (the MCP entry). */
  hasTools: boolean
  /** The last problem, scrubbed and cut; '' when there is none. */
  detail: string
  /** When this record was written, ISO 8601. */
  at: string
  /** The owner pressed Remove, or took the plugin out in the tool itself: nothing is installed again until the owner presses Install. */
  removedByOwner?: boolean
  /** The tool's own record in which the plugin was seen after an install. Only its absence there says the owner removed it. */
  toolRecord?: string
  /**
   * Qwen Code and Hermes: what Mentat's last install that went well put under the name `mentat`
   * (`agent-plugin-ownership.ts`). Mentat changes or removes only what still is that, or what it
   * writes today; where the plugin was seen proves nothing.
   */
  identity?: string[]
  /** Qwen Code: the hash of the installed extension's folder as Mentat's last install that went well left it, or `none` when it could not be read whole (`agent-plugin-fingerprint.ts`). A removing command runs only while the folder still has it. */
  fingerprint?: string
  /**
   * Qwen Code: a plan that can put the extension there or take it out was started and is not
   * settled. Stored before its first command, with the fingerprint of the folder as it was (`none`
   * when there is none); gone with what the run settles. Still there at a start, the worker was
   * stopped in between, and what is there is Mentat's only when it is the folder on record or, file
   * for file, what an install of the copy leaves (`agent-plugin-qwen-landed.ts`).
   */
  inFlight?: boolean
  /** Written when the stored state was lost and the owner started it again for another tool: nothing is known of the plugin here. */
  recordLost?: boolean
  /**
   * Mentat is taking the plugin out of the tool itself, to put it in again (Qwen Code's refresh;
   * Hermes' server when the review tools go). Stored before the removal: when the worker dies, or
   * the install fails, behind it, the next start finds the plugin gone and installs again, and does
   * not take that for the owner's removal. Gone with the next install that goes well.
   */
  selfRemoved?: boolean
  /** Codex, Antigravity and Qwen Code: whether headless sessions may start a review, as last looked at, why not when Mentat could not write the rule, and which rules Mentat wrote, by file (`wrote`). What it wrote is kept through every change (`keepHeadless`). */
  headless?: HeadlessReview
}

export type AgentPluginState = Partial<Record<AgentPluginAgentId, AgentPluginRecord>>


export const stableCopyDir = (stateDir: string): string => path.join(stateDir, AGENT_PLUGIN_COPY_DIR)
export const stateFile = (stateDir: string): string => path.join(stateDir, AGENT_PLUGIN_STATE_FILE)

const STATUSES: readonly AgentPluginStatus[] = ['installed', 'failed', 'not-found', 'removed', 'off']
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '')

const MAX_IDENTITY_PARTS = 32
const MAX_IDENTITY_CHARS = 4096

/** `identity` of a stored record: a short list of text, or nothing. */
function identityFrom(raw: unknown): { identity?: string[] } {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_IDENTITY_PARTS) return {}
  return raw.every((part) => typeof part === 'string' && part.length <= MAX_IDENTITY_CHARS) ? { identity: raw as string[] } : {}
}

function recordFrom(raw: unknown): AgentPluginRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (!STATUSES.includes(r.status as AgentPluginStatus)) return null
  return {
    found: r.found === true,
    executable: text(r.executable, 1024),
    status: r.status as AgentPluginStatus,
    treeHash: /^[0-9a-f]{64}$/.test(String(r.treeHash)) ? String(r.treeHash) : '',
    pluginVersion: text(r.pluginVersion, 40),
    hasTools: r.hasTools === true,
    detail: text(r.detail, MAX_DETAIL_CHARS),
    at: text(r.at, 40),
    ...(r.removedByOwner === true ? { removedByOwner: true } : {}),
    ...(text(r.toolRecord, 1024) ? { toolRecord: text(r.toolRecord, 1024) } : {}),
    ...identityFrom(r.identity),
    ...fingerprintFrom(r.fingerprint),
    ...(r.inFlight === true ? { inFlight: true } : {}),
    ...(r.recordLost === true ? { recordLost: true } : {}),
    ...(r.selfRemoved === true ? { selfRemoved: true } : {}),
    ...headlessFrom(r.headless)
  }
}

/** The stored state, and why it could not be read. With a problem the state is empty and nothing is known. */
export interface StoredAgentPluginState {
  state: AgentPluginState
  problem: string
}

/**
 * Reads the stored state. A missing file is a first run: an empty state and no problem. A file
 * that is there and is not the state Mentat wrote (not a regular file, too large, unreadable, not
 * JSON, a record that is not one) is a problem: it may have said that the owner removed a plugin,
 * so start-up then runs nothing and writes nothing.
 */
export function loadAgentPluginState(stateDir: string, tfs: TreeFs, home = ''): StoredAgentPluginState {
  const file = stateFile(stateDir)
  const bad = (why: string): StoredAgentPluginState => ({
    state: {},
    problem: scrubDetail(`Mentat's record of the agent plugins (${file}) ${why}, so it does not know what you removed. Nothing is installed or refreshed when Mentat starts. Press Install or Remove for an agent tool to start the record again.`, home)
  })
  try {
    const kind = tfs.kind(file)
    if (kind === 'missing') return { state: {}, problem: '' }
    if (kind !== 'file') return bad('is not a regular file')
    const data = tfs.read(file)
    if (data.length > MAX_STATE_BYTES) return bad('is too large')
    const parsed: unknown = JSON.parse(data.toString('utf8'))
    const agents = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).agents : undefined
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return bad('is not a record Mentat wrote')
    const state: AgentPluginState = {}
    for (const agent of AGENT_PLUGIN_AGENTS) {
      const raw = (agents as Record<string, unknown>)[agent.id]
      if (raw === undefined) continue
      const record = recordFrom(raw)
      if (!record) return bad(`has a record for ${agent.label} that Mentat cannot read`)
      state[agent.id] = record
    }
    return { state, problem: '' }
  } catch {
    return bad('cannot be read')
  }
}

/** The stored state alone; empty when it is missing or cannot be read (`loadAgentPluginState` says which). */
export const readAgentPluginState = (stateDir: string, tfs: TreeFs): AgentPluginState => loadAgentPluginState(stateDir, tfs).state

// ---------------------------------------------------------------------------
// Text from an agent tool
// ---------------------------------------------------------------------------

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g

/**
 * Text from an agent tool or an error, fit to store and show: no escape codes, one line, no secret
 * (`cleanText`), the home folder written as `~`, and cut to length last so that nothing is cut in
 * the middle of what was to be taken out.
 */
export function scrubDetail(raw: string, home: string): string {
  let out = cleanText(String(raw).slice(0, 16 * 1024).replace(ANSI, '').replace(CONTROL, ' '))
  for (const spelling of new Set([home, home.replaceAll('\\', '/')])) {
    if (spelling.length > 1) out = out.replaceAll(spelling, '~')
  }
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > MAX_DETAIL_CHARS ? `${out.slice(0, MAX_DETAIL_CHARS - 1)}…` : out
}

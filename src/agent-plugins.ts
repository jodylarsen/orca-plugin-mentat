/**
 * Installs the Mentat agent plugin (`agent-plugin/`) into the agent tools found on this machine:
 * Claude Code, Codex and Antigravity. The list of agent tools and every command line is fixed
 * here; nothing from the panel or from a settings value becomes a path or a command.
 *
 * Pure planning (`installSteps`, `refreshSteps`, `removeSteps`, `scrubDetail`, `agentPluginsView`)
 * and the runner (`syncAgentPlugins`, `installAgentPlugin`, `removeAgentPlugin`) with injectable
 * I/O (`AgentPluginIo`): files, PATH lookup, process runner and clock. The real ones are in
 * `agent-plugins-node.ts`. The runner never throws: a failure is recorded in
 * `<stateDir>/agent-plugins.json` and shown, and never stops the other agent tools.
 *
 * What each tool does with the plugin was found out by running it in a throwaway configuration
 * folder; `docs/agent-plugins.md` has the record.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME, mcpServerEntry, prepareStableCopy, wantedTree, type StableCopy, type TreeFs, type WantedTree } from './agent-plugin-copy'
import { cleanText } from './driver-scrub'

/** The agent tools Mentat installs its plugin into. The panel names one by `id`, never by path or command. */
export const AGENT_PLUGIN_AGENTS = [
  { id: 'claude', label: 'Claude Code', command: 'claude' },
  { id: 'codex', label: 'Codex', command: 'codex' },
  { id: 'antigravity', label: 'Antigravity', command: 'agy' }
] as const

export type AgentPluginAgentId = (typeof AGENT_PLUGIN_AGENTS)[number]['id']
type AgentDef = (typeof AGENT_PLUGIN_AGENTS)[number]

export const isAgentPluginAgentId = (value: unknown): value is AgentPluginAgentId =>
  typeof value === 'string' && AGENT_PLUGIN_AGENTS.some((agent) => agent.id === value)

const agentDef = (id: AgentPluginAgentId): AgentDef => AGENT_PLUGIN_AGENTS.find((agent) => agent.id === id)!

/** The marketplace of the plugin tree, and the plugin's id in it. */
const MARKETPLACE = 'mentat'
const PLUGIN_ID = `${AGENT_PLUGIN_NAME}@${MARKETPLACE}`

export const AGENT_PLUGIN_STATE_FILE = 'agent-plugins.json'
export const AGENT_PLUGIN_COPY_DIR = 'agent-plugin'
/** How long one command of an agent tool may take. */
export const AGENT_PLUGIN_TIMEOUT_MS = 60_000
/** The longest problem text kept for one agent tool. */
export const MAX_DETAIL_CHARS = 400
const STATE_FILE_MODE = 0o600
const MAX_STATE_BYTES = 64 * 1024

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
      { args: ['plugin', 'install', PLUGIN_ID, '--scope', 'user', '--json'], answer: 'claude-json' }
    ]
  }
  if (id === 'codex') {
    return [{ args: ['plugin', 'marketplace', 'add', stableDir] }, { args: ['plugin', 'add', PLUGIN_ID, '--json'], answer: 'codex-plugin-json' }]
  }
  // Antigravity takes the plugin's own folder, not a marketplace.
  return [{ args: ['plugin', 'install', pathApi.join(stableDir, AGENT_PLUGIN_NAME)] }]
}

/**
 * The commands that make an installed plugin current after the tree changed. Claude Code reads a
 * local marketplace's plugin in place, so it needs none. Codex and Antigravity keep their own copy:
 * installing again replaces it.
 */
export function refreshSteps(id: AgentPluginAgentId, stableDir: string, pathApi: Pick<typeof path, 'join'> = path): CommandStep[] {
  if (id === 'claude') return []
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

// ---------------------------------------------------------------------------
// I/O and state
// ---------------------------------------------------------------------------

export interface RunResult {
  /** The exit code; null when the process did not end by itself. */
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  /** Why the process could not be started. */
  error?: string
}

export interface AgentPluginIo {
  fs: TreeFs
  /** The absolute path of a command on PATH, or null. */
  which(command: string): string | null
  /** Runs a program with an argument array and no shell. Never throws. */
  run(executable: string, args: string[], options: { timeoutMs: number; cwd: string }): Promise<RunResult>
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
}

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
  /** The owner pressed Remove: nothing is installed again until the owner presses Install. */
  removedByOwner?: boolean
}

export type AgentPluginState = Partial<Record<AgentPluginAgentId, AgentPluginRecord>>

/** What the tree of this Mentat is, as last worked out. */
export type CurrentTree = Pick<WantedTree, 'treeHash' | 'version' | 'hasTools'>

export const stableCopyDir = (stateDir: string): string => path.join(stateDir, AGENT_PLUGIN_COPY_DIR)
const stateFile = (stateDir: string): string => path.join(stateDir, AGENT_PLUGIN_STATE_FILE)

const STATUSES: readonly AgentPluginStatus[] = ['installed', 'failed', 'not-found', 'removed', 'off']
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '')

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
    ...(r.removedByOwner === true ? { removedByOwner: true } : {})
  }
}

/** The stored state. A file that is missing, too large or not readable as state is an empty state: every agent tool is then looked at again. */
export function readAgentPluginState(stateDir: string, tfs: TreeFs): AgentPluginState {
  const state: AgentPluginState = {}
  try {
    const file = stateFile(stateDir)
    if (tfs.kind(file) !== 'file') return state
    const data = tfs.read(file)
    if (data.length > MAX_STATE_BYTES) return state
    const agents = JSON.parse(data.toString('utf8'))?.agents
    for (const agent of AGENT_PLUGIN_AGENTS) {
      const record = recordFrom(agents?.[agent.id])
      if (record) state[agent.id] = record
    }
  } catch {
    // Unreadable state is no state: the next start installs again, which every agent tool allows.
  }
  return state
}

function writeAgentPluginState(stateDir: string, state: AgentPluginState, tfs: TreeFs): void {
  const data = Buffer.from(`${JSON.stringify({ schema: 1, agents: state }, null, 2)}\n`)
  tfs.write(stateFile(stateDir), data, { tmpDir: stateDir, mode: STATE_FILE_MODE })
}

/** One read, one change, one write, with nothing awaited in between. */
function changeState(setup: AgentPluginSetup, change: (state: AgentPluginState) => AgentPluginState): AgentPluginState {
  const next = change(readAgentPluginState(setup.stateDir, setup.io.fs))
  writeAgentPluginState(setup.stateDir, next, setup.io.fs)
  return next
}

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
function stepProblem(step: CommandStep, res: RunResult): string {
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

/** Runs the steps in order and stops at the first that fails. Returns '' or the problem, scrubbed. */
async function runSteps(setup: AgentPluginSetup, agent: AgentDef, executable: string, steps: CommandStep[]): Promise<string> {
  for (const step of steps) {
    let res: RunResult
    try {
      res = await setup.io.run(executable, step.args, { timeoutMs: AGENT_PLUGIN_TIMEOUT_MS, cwd: setup.stateDir })
    } catch (err: unknown) {
      res = { code: null, stdout: '', stderr: '', timedOut: false, error: err instanceof Error ? err.message : String(err) }
    }
    const problem = stepProblem(step, res)
    if (problem) return scrubDetail(`${agent.command} ${step.args.join(' ')} ${problem}`, setup.io.home)
  }
  return ''
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const stamp = (io: AgentPluginIo): string => new Date(io.now()).toISOString()

/** The MCP entry for the copy: only when the server's entry file is there. */
function mcpFor(setup: AgentPluginSetup) {
  const cli = setup.mcpCliPath
  return cli && setup.io.fs.kind(cli) === 'file' ? mcpServerEntry(cli, setup.stateDir) : null
}

/** What the tree of this Mentat is, without writing anything; null with the reason when it cannot be read. */
export function currentTree(setup: AgentPluginSetup): { tree: CurrentTree | null; problem: string } {
  try {
    const { treeHash, version, hasTools } = wantedTree(setup.sourceDir, mcpFor(setup), setup.io.fs)
    return { tree: { treeHash, version, hasTools }, problem: '' }
  } catch (err: unknown) {
    return { tree: null, problem: scrubDetail(`The agent plugin cannot be read: ${errorText(err)}`, setup.io.home) }
  }
}

function copyTree(setup: AgentPluginSetup): { copy: StableCopy | null; problem: string } {
  try {
    return { copy: prepareStableCopy({ sourceDir: setup.sourceDir, stableDir: stableCopyDir(setup.stateDir), mcp: mcpFor(setup) }, setup.io.fs), problem: '' }
  } catch (err: unknown) {
    return { copy: null, problem: scrubDetail(`The agent plugin could not be copied to the state folder: ${errorText(err)}`, setup.io.home) }
  }
}

function lookUp(setup: AgentPluginSetup, agent: AgentDef): string | null {
  try {
    return setup.io.which(agent.command)
  } catch {
    return null // a PATH that cannot be read finds nothing
  }
}

export interface AgentPluginOutcome {
  state: AgentPluginState
  /** The tree of this Mentat; null when it could not be read. */
  tree: CurrentTree | null
  /** A problem with the tree or the state file, for the owner; '' when there is none. */
  problem: string
  /** The command lines that were run, for the log: `claude plugin install …`. */
  ran: string[]
}

type Decision = { record: AgentPluginRecord; steps?: CommandStep[]; executable?: string }

/** What start-up does about one agent tool, before any command runs. */
function decideAtStart(prev: AgentPluginRecord | undefined, executable: string | null, tree: CurrentTree, autoInstall: boolean, stableDir: string, at: string, id: AgentPluginAgentId): Decision {
  const none = { treeHash: '', pluginVersion: '', hasTools: false, detail: '' }
  /** What is known of the plugin in this tool, which a tool gone from PATH for a while does not lose. */
  const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
  if (!executable) return { record: known ? { ...known, found: false, executable: '' } : { ...none, found: false, executable: '', status: 'not-found', at } }
  // The owner removed it: it stays as it is, whatever the setting says.
  if (known?.removedByOwner) return { record: { ...known, found: true, executable } }
  if (!autoInstall) return { record: known ? { ...known, found: true, executable } : { ...none, found: true, executable, status: 'off', at } }
  if (prev?.status === 'installed' && prev.treeHash === tree.treeHash) return { record: { ...prev, found: true, executable } }
  const steps = prev?.status === 'installed' ? refreshSteps(id, stableDir) : installSteps(id, stableDir)
  return { record: { found: true, executable, status: 'installed', treeHash: tree.treeHash, pluginVersion: tree.version, hasTools: tree.hasTools, detail: '', at }, steps, executable }
}

const failed = (record: AgentPluginRecord, detail: string): AgentPluginRecord => ({ ...record, status: 'failed', treeHash: '', detail })

/**
 * Start-up. With `autoInstall`, every agent tool found gets the plugin, or the changed tree, unless
 * its record says it has this tree already (then no command runs at all) or the owner removed it.
 * Without, nothing is copied, installed or refreshed; the records only say what was found.
 */
export async function syncAgentPlugins(setup: AgentPluginSetup, options: { autoInstall: boolean }): Promise<AgentPluginOutcome> {
  const ran: string[] = []
  try {
    const { io, stateDir } = setup
    const stableDir = stableCopyDir(stateDir)
    const before = readAgentPluginState(stateDir, io.fs)
    const found = new Map(AGENT_PLUGIN_AGENTS.map((agent) => [agent.id, lookUp(setup, agent)]))
    const read = currentTree(setup)
    const at = stamp(io)
    if (!read.tree) {
      // Without a tree nothing can be installed: say so on every agent tool that would have been.
      const state = changeState(setup, (state) => {
        const next: AgentPluginState = { ...state }
        for (const agent of AGENT_PLUGIN_AGENTS) {
          const executable = found.get(agent.id) ?? null
          const decision = decideAtStart(state[agent.id], executable, { treeHash: '', version: '', hasTools: false }, options.autoInstall, stableDir, at, agent.id)
          next[agent.id] = decision.steps ? failed(decision.record, read.problem) : decision.record
        }
        return next
      })
      return { state, tree: null, problem: read.problem, ran }
    }
    const tree = read.tree
    const decisions = new Map(AGENT_PLUGIN_AGENTS.map((agent) => [agent.id, decideAtStart(before[agent.id], found.get(agent.id) ?? null, tree, options.autoInstall, stableDir, at, agent.id)]))
    // The copy is checked at every start for every tool that has the plugin, also when no command is
    // due: Claude Code reads it in place, so a copy that was deleted or changed must come back. An
    // intact copy costs only reads.
    const wantsCopy = options.autoInstall && [...decisions.values()].some((decision) => decision.steps || (decision.record.status === 'installed' && !decision.record.removedByOwner))
    const copied = wantsCopy ? copyTree(setup) : { copy: null, problem: '' }
    const results = new Map<AgentPluginAgentId, AgentPluginRecord>()
    for (const agent of AGENT_PLUGIN_AGENTS) {
      const decision = decisions.get(agent.id)!
      if (!decision.steps || !decision.executable) results.set(agent.id, decision.record)
      else if (copied.problem) results.set(agent.id, failed(decision.record, copied.problem))
      else {
        for (const step of decision.steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
        const problem = await runSteps(setup, agent, decision.executable, decision.steps)
        results.set(agent.id, problem ? failed(decision.record, problem) : decision.record)
      }
    }
    // The commands took time: write only the agent tools this run looked at, over whatever is stored now.
    const state = changeState(setup, (state) => ({ ...state, ...Object.fromEntries(results) }))
    return { state, tree, problem: copied.problem, ran }
  } catch (err: unknown) {
    return { state: safeState(setup), tree: null, problem: scrubDetail(`Agent plugins: ${errorText(err)}`, setup.io.home), ran }
  }
}

function safeState(setup: AgentPluginSetup): AgentPluginState {
  try {
    return readAgentPluginState(setup.stateDir, setup.io.fs)
  } catch {
    return {}
  }
}

/** The owner's Install or Reinstall: brings the copy up to date and runs the whole install, also over an existing one. */
export async function installAgentPlugin(setup: AgentPluginSetup, id: AgentPluginAgentId): Promise<AgentPluginOutcome> {
  const ran: string[] = []
  try {
    const agent = agentDef(id)
    const executable = lookUp(setup, agent)
    const at = stamp(setup.io)
    const blank = { treeHash: '', pluginVersion: '', hasTools: false }
    if (!executable) {
      // Nothing was done, so what is known of the plugin in this tool stays.
      const detail = `${agent.command} was not found on PATH`
      const state = changeState(setup, (state) => {
        const prev = state[id]
        const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
        return { ...state, [id]: known ? { ...known, found: false, executable: '', detail, at } : { ...blank, found: false, executable: '', status: 'not-found', detail, at } }
      })
      return { state, tree: currentTree(setup).tree, problem: '', ran }
    }
    const { copy, problem: copyProblem } = copyTree(setup)
    let record: AgentPluginRecord
    if (!copy) record = { ...blank, found: true, executable, status: 'failed', detail: copyProblem, at }
    else {
      const steps = installSteps(id, stableCopyDir(setup.stateDir))
      for (const step of steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
      const problem = await runSteps(setup, agent, executable, steps)
      record = problem
        ? { ...blank, found: true, executable, status: 'failed', detail: problem, at }
        : { found: true, executable, status: 'installed', treeHash: copy.treeHash, pluginVersion: copy.version, hasTools: copy.hasTools, detail: '', at }
    }
    // Pressing Install takes back an earlier Remove, also when the install failed: the next start tries again.
    const state = changeState(setup, (state) => ({ ...state, [id]: record }))
    return { state, tree: copy ? { treeHash: copy.treeHash, version: copy.version, hasTools: copy.hasTools } : null, problem: copyProblem, ran }
  } catch (err: unknown) {
    return { state: safeState(setup), tree: null, problem: scrubDetail(`Agent plugins: ${errorText(err)}`, setup.io.home), ran }
  }
}

/** The owner's Remove: takes the plugin and its marketplace out of the agent tool. It stays out until the owner installs it again. */
export async function removeAgentPlugin(setup: AgentPluginSetup, id: AgentPluginAgentId): Promise<AgentPluginOutcome> {
  const ran: string[] = []
  try {
    const agent = agentDef(id)
    const executable = lookUp(setup, agent)
    const at = stamp(setup.io)
    const blank = { treeHash: '', pluginVersion: '', hasTools: false, removedByOwner: true as const }
    if (!executable) {
      // Nothing was removed, so what is known of the plugin in this tool stays, and so does who installs it.
      const detail = `${agent.command} was not found on PATH, so nothing was removed`
      const state = changeState(setup, (state) => {
        const prev = state[id]
        const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
        return { ...state, [id]: known ? { ...known, found: false, executable: '', detail, at } : { treeHash: '', pluginVersion: '', hasTools: false, found: false, executable: '', status: 'not-found', detail, at } }
      })
      return { state, tree: currentTree(setup).tree, problem: '', ran }
    }
    const steps = removeSteps(id)
    for (const step of steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
    const problem = await runSteps(setup, agent, executable, steps)
    const record: AgentPluginRecord = { ...blank, found: true, executable, status: problem ? 'failed' : 'removed', detail: problem ? `Not removed: ${problem}`.slice(0, MAX_DETAIL_CHARS) : '', at }
    const state = changeState(setup, (state) => ({ ...state, [id]: record }))
    return { state, tree: currentTree(setup).tree, problem: '', ran }
  } catch (err: unknown) {
    return { state: safeState(setup), tree: null, problem: scrubDetail(`Agent plugins: ${errorText(err)}`, setup.io.home), ran }
  }
}

// ---------------------------------------------------------------------------
// The panel's view
// ---------------------------------------------------------------------------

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
  detail: string
  at: string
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
  /** False when the installer is switched off in this worker: the buttons then do nothing. */
  available: boolean
  agents: AgentPluginAgentView[]
}

/** The card's contents, from the stored state. Pure. */
export function agentPluginsView(input: { state: AgentPluginState; tree: CurrentTree | null; problem: string; autoInstall: boolean; stateDir: string; available: boolean }): AgentPluginsView {
  const { state, tree } = input
  return {
    autoInstall: input.autoInstall,
    stableDir: stableCopyDir(input.stateDir),
    pluginVersion: tree?.version ?? '',
    hasTools: tree?.hasTools ?? false,
    problem: input.problem,
    available: input.available,
    agents: AGENT_PLUGIN_AGENTS.map((agent) => {
      const record = state[agent.id]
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
        detail: record?.detail ?? '',
        at: record?.at ?? ''
      }
    })
  }
}

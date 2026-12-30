/**
 * Installs the Mentat agent plugin (`agent-plugin/`) into the agent tools found on this machine:
 * Claude Code, Codex and Antigravity. The list of agent tools and every command line is fixed
 * here; nothing from the panel or from a settings value becomes a path or a command.
 *
 * Pure planning (`installSteps`, `refreshSteps`, `removeSteps`, `scrubDetail`; the card's view is in
 * `agent-plugins-view.ts`)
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
import { headlessAfterInstall, headlessAfterRemove, headlessFrom, headlessSettled, keepHeadless, type AllowRuleIo, type HeadlessReview, type RuleLedger } from './agent-plugin-allow-rule'
import type { ToolRecord } from './agent-plugin-records'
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
  /** Whether the plugin is in the agent tool, read from the tool's own local record and never by running the tool. */
  pluginRecord(id: AgentPluginAgentId): ToolRecord
  /** The settings files of Codex and Antigravity, for the allow rule of `review_work` (`agent-plugin-allow-rule.ts`). Without it no settings file is read or written. */
  allowRule?: AllowRuleIo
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

const halted = (setup: AgentPluginSetup): boolean => setup.stopped?.() === true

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
  /** Written when the stored state was lost and the owner started it again for another tool: nothing is known of the plugin here. */
  recordLost?: boolean
  /** Codex and Antigravity: whether headless sessions may start a review, as last looked at, why not when Mentat could not write the rule, and which rules Mentat wrote, by file (`wrote`). What it wrote is kept through every change (`keepHeadless`). */
  headless?: HeadlessReview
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
    ...(r.removedByOwner === true ? { removedByOwner: true } : {}),
    ...(text(r.toolRecord, 1024) ? { toolRecord: text(r.toolRecord, 1024) } : {}),
    ...(r.recordLost === true ? { recordLost: true } : {}),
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

const load = (setup: AgentPluginSetup): StoredAgentPluginState => loadAgentPluginState(setup.stateDir, setup.io.fs, setup.io.home)

function writeAgentPluginState(stateDir: string, state: AgentPluginState, tfs: TreeFs): void {
  const data = Buffer.from(`${JSON.stringify({ schema: 1, agents: state }, null, 2)}\n`)
  tfs.write(stateFile(stateDir), data, { tmpDir: stateDir, mode: STATE_FILE_MODE })
}

/**
 * What stands for the agent tools whose records were lost when the owner starts the record again
 * for one of them: left alone at start-up, as if removed, because that is what may have been stored.
 */
function heldState(setup: AgentPluginSetup, owner: AgentPluginAgentId): AgentPluginState {
  const held: AgentPluginState = {}
  for (const agent of AGENT_PLUGIN_AGENTS) {
    if (agent.id === owner) continue
    const executable = lookUp(setup, agent)
    held[agent.id] = {
      found: Boolean(executable),
      executable: executable ?? '',
      status: 'removed',
      treeHash: '',
      pluginVersion: '',
      hasTools: false,
      detail: `Mentat's record of this plugin was lost, so it does not know whether the plugin is in ${agent.label} or whether you removed it, and leaves it as it is. Press Install to have it here, or Remove to take it out.`,
      at: stamp(setup.io),
      removedByOwner: true,
      recordLost: true
    }
  }
  return held
}

/**
 * One read, one change, one write, with nothing awaited in between. A stored state that cannot be
 * read is never written over, except for the owner's own press (`owner`), which starts it again.
 * Nothing is written once the worker is stopping.
 */
function changeState(setup: AgentPluginSetup, change: (state: AgentPluginState) => AgentPluginState, owner?: AgentPluginAgentId): StoredAgentPluginState {
  const stored = load(setup)
  if (halted(setup) || (stored.problem && !owner)) return stored
  const from = stored.problem && owner ? heldState(setup, owner) : stored.state
  // Whether Mentat wrote a tool's allow rule stays known through records written without it.
  const next = keepHeadless(from, change(from))
  writeAgentPluginState(setup.stateDir, next, setup.io.fs)
  return { state: next, problem: '' }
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
    if (halted(setup)) return 'Mentat is stopping, so the command was not run'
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
  /** A problem with the tree or the copy, for the owner; '' when there is none. */
  problem: string
  /** The stored state could not be read: nothing was run or written at start-up. '' when it could. */
  stateProblem: string
  /** The command lines that were run, for the log: `claude plugin install …`. */
  ran: string[]
}

type Decision = { record: AgentPluginRecord; steps?: CommandStep[]; executable?: string; refresh?: boolean }

/** What start-up does about one agent tool, before any command runs. */
function decideAtStart(prev: AgentPluginRecord | undefined, executable: string | null, tree: CurrentTree, autoInstall: boolean, stableDir: string, at: string, id: AgentPluginAgentId): Decision {
  const none = { treeHash: '', pluginVersion: '', hasTools: false, detail: '' }
  /** What is known of the plugin in this tool, which a tool gone from PATH for a while does not lose. */
  const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
  // The owner removed it, also while the tool was not on PATH: it stays out, whatever the setting says.
  if (prev?.removedByOwner) {
    if (!executable) return { record: { ...prev, found: false, executable: '' } }
    return { record: { ...prev, found: true, executable, status: known ? prev.status : 'removed' } }
  }
  if (!executable) return { record: known ? { ...known, found: false, executable: '' } : { ...none, found: false, executable: '', status: 'not-found', at } }
  if (!autoInstall) return { record: known ? { ...known, found: true, executable } : { ...none, found: true, executable, status: 'off', at } }
  if (prev?.status === 'installed' && prev.treeHash === tree.treeHash) return { record: { ...prev, found: true, executable } }
  const refresh = prev?.status === 'installed'
  const steps = refresh ? refreshSteps(id, stableDir) : installSteps(id, stableDir)
  // Where the plugin was seen stays known through a run that fails: the next start asks there before it installs.
  const seen = prev?.toolRecord ? { toolRecord: prev.toolRecord } : {}
  const record: AgentPluginRecord = { found: true, executable, status: 'installed', treeHash: tree.treeHash, pluginVersion: tree.version, hasTools: tree.hasTools, detail: '', at, ...seen }
  return { record, steps, executable, refresh }
}

/** A record after commands that went well, with where the plugin is seen now (`seenIn`). */
function withSeen(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  const { toolRecord: before, ...rest } = record
  return { ...rest, ...seenIn(setup, id, before) }
}

/**
 * Where the rule's editor stores what Mentat wrote before it changes a settings file: the tool's
 * stored record, at once, also while the worker is stopping and into a record with the owner's
 * Remove wish (so not `changeState`). `inFlight`: for a tool with no stored record yet. Throws when
 * it cannot be stored; then no settings file is changed.
 */
function ruleLedger(setup: AgentPluginSetup, id: AgentPluginAgentId, inFlight: AgentPluginRecord): RuleLedger {
  return {
    note: (wrote, allowed) => {
      const stored = load(setup)
      if (stored.problem) throw new Error(`Mentat's record of the agent plugins cannot be read (${stored.problem})`)
      const live = stored.state[id] ?? inFlight
      const headless: HeadlessReview = { allowed, detail: '', ...(wrote.length ? { wrote } : {}) }
      writeAgentPluginState(setup.stateDir, { ...stored.state, [id]: { ...live, headless } }, setup.io.fs)
    }
  }
}

/**
 * The allow rule for headless reviews, for a tool that has the plugin with its review tools: looked
 * at, written when it is missing, and what was found put into the record. A problem with it is the
 * record's `headless.detail` and never a failed install. Nothing for a tool the owner removed, also
 * while this run was under way, nothing once the worker is stopping, and nothing while Mentat's own
 * record cannot be read: it may say what the owner removed and what Mentat wrote.
 */
function withHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  if (record.status !== 'installed' || !record.hasTools || record.removedByOwner || halted(setup)) return record
  const stored = load(setup)
  const live = stored.state[id]
  if (stored.problem || live?.removedByOwner) return record
  return { ...record, ...headlessAfterInstall(setup.io, id, scrubDetail, live?.headless, ruleLedger(setup, id, record)) }
}

/** A tool whose plugin is out, by the owner's Remove or in the tool itself: a rule Mentat wrote goes too. Nothing once the worker is stopping, or while Mentat's own record cannot be read. */
function withoutHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  const stored = halted(setup) ? null : load(setup)
  if (!stored || stored.problem) return record
  return { ...record, ...headlessAfterRemove(setup.io, id, scrubDetail, stored.state[id]?.headless, ruleLedger(setup, id, record)) }
}

/**
 * The stored state at a start, with every unconfirmed intent to write a rule (the worker stopped in
 * between) settled against the settings file: the rule is there, so it is Mentat's; else it goes.
 */
function loadSettled(setup: AgentPluginSetup): StoredAgentPluginState {
  const first = load(setup)
  if (first.problem) return first
  const settled = AGENT_PLUGIN_AGENTS.flatMap((agent): Array<[AgentPluginAgentId, HeadlessReview]> => {
    const was = first.state[agent.id]?.headless
    const now = headlessSettled(setup.io, agent.id, was)
    return now && now !== was ? [[agent.id, now]] : []
  })
  if (!settled.length) return first
  return changeState(setup, (state) => {
    const next: AgentPluginState = { ...state }
    for (const [id, headless] of settled) if (state[id]) next[id] = { ...state[id], headless }
    return next
  })
}

function toolRecordOf(setup: AgentPluginSetup, id: AgentPluginAgentId): ToolRecord {
  try {
    return setup.io.pluginRecord(id)
  } catch (err: unknown) {
    return { state: 'unreadable', path: '', reason: errorText(err) }
  }
}

/**
 * Where the plugin is seen in the tool's own record after an install, for the next refresh to
 * compare with: nowhere when it is not seen. A record that cannot be read says neither, so where
 * the plugin was seen `before` stays known and a removal there is still noticed once the record can
 * be read again.
 */
function seenIn(setup: AgentPluginSetup, id: AgentPluginAgentId, before: string | undefined): { toolRecord?: string } {
  const seen = toolRecordOf(setup, id)
  if (seen.state === 'unreadable') return before ? { toolRecord: before } : {}
  return seen.path && (seen.state === 'present' || seen.state === 'disabled') ? { toolRecord: seen.path } : {}
}

/**
 * Before any start-up command for a tool that had the plugin: is it still in the agent tool? A
 * refresh is an install for Codex and Antigravity, and what follows a failed run is the whole
 * install, so either would bring back what the owner took out with the tool's own command. Returns
 * null to go on, or the record to keep with no command run. Only the absence from the record the
 * plugin was seen in says the owner removed it: a tool whose account wrapper keeps its
 * configuration elsewhere has no plugin in the folder Mentat can see, and that says nothing.
 */
function heldBack(setup: AgentPluginSetup, agent: AgentDef, prev: AgentPluginRecord, executable: string, at: string, commandsDue: boolean): AgentPluginRecord | null {
  const seen = toolRecordOf(setup, agent.id)
  if (seen.state === 'present') return null
  const removedWhereSeen = seen.state === 'absent' && Boolean(prev.toolRecord) && prev.toolRecord === seen.path
  // No command is due (the tool has this tree): there is
  // nothing to hold back, so nothing to warn of. Only a plain removal is still recorded.
  if (!commandsDue && !removedWhereSeen) return null
  const where = seen.path ? ` (${seen.path})` : ''
  const say = (detail: string): string => scrubDetail(detail, setup.io.home)
  if (removedWhereSeen) {
    const detail = say(`The plugin is no longer in ${agent.label}'s own record${where}: it was removed there. Mentat leaves it out until you press Install.`)
    return { found: true, executable, status: 'removed', treeHash: '', pluginVersion: '', hasTools: false, detail, at, removedByOwner: true }
  }
  const why =
    seen.state === 'absent'
      ? `Mentat does not find the plugin in ${agent.label}'s record${where} and cannot tell whether you removed it. Press Reinstall to have this Mentat's plugin, or Remove to leave it out.`
      : seen.state === 'disabled'
        ? `the plugin is switched off in ${agent.label}${where}, and bringing it up to date would switch it on again. Press Reinstall to do both.`
        : `${agent.label}'s record of its plugins${where} cannot be read (${seen.reason ?? 'unknown reason'}), so Mentat cannot tell whether you removed the plugin.`
  return { ...prev, found: true, executable, detail: say(`Not brought up to date: ${why}`) }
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
    const first = loadSettled(setup)
    const read = currentTree(setup)
    // A record that cannot be read may say what the owner removed: run nothing and leave the file as it is.
    if (first.problem) return { state: {}, tree: read.tree, problem: read.problem, stateProblem: first.problem, ran }
    const before = first.state
    const found = new Map(AGENT_PLUGIN_AGENTS.map((agent) => [agent.id, lookUp(setup, agent)]))
    const at = stamp(io)
    if (!read.tree) {
      // Without a tree nothing can be installed: say so on every agent tool that would have been.
      const stored = changeState(setup, (state) => {
        const next: AgentPluginState = { ...state }
        for (const agent of AGENT_PLUGIN_AGENTS) {
          const executable = found.get(agent.id) ?? null
          const decision = decideAtStart(state[agent.id], executable, { treeHash: '', version: '', hasTools: false }, options.autoInstall, stableDir, at, agent.id)
          next[agent.id] = decision.steps ? failed(decision.record, read.problem) : decision.record
        }
        return next
      })
      return { state: stored.state, tree: null, problem: read.problem, stateProblem: stored.problem, ran }
    }
    const tree = read.tree
    const decisions = new Map(AGENT_PLUGIN_AGENTS.map((agent) => [agent.id, decideAtStart(before[agent.id], found.get(agent.id) ?? null, tree, options.autoInstall, stableDir, at, agent.id)]))
    // The copy is checked at every start for every tool that has the plugin, also when no command is
    // due: the tools read or refresh from it, so a copy that was deleted or changed must come back. An
    // intact copy costs only reads.
    const wantsCopy = options.autoInstall && [...decisions.values()].some((decision) => decision.steps || (decision.record.status === 'installed' && !decision.record.removedByOwner))
    const copied = wantsCopy ? copyTree(setup) : { copy: null, problem: '' }
    const results = new Map<AgentPluginAgentId, AgentPluginRecord>()
    for (const agent of AGENT_PLUGIN_AGENTS) {
      const decision = decisions.get(agent.id)!
      if (!decision.steps || !decision.executable) {
        // No command is due. A tool that is kept current gets the rule back when it was deleted, as it gets the copy back.
        const kept = options.autoInstall && decision.record.found && decision.record.treeHash === tree.treeHash
        results.set(agent.id, kept ? withHeadless(setup, agent.id, decision.record) : decision.record)
        continue
      }
      if (halted(setup)) break
      // The commands before this one took time: what is stored now decides, not what was read at the start.
      const live = load(setup)
      if (live.problem || live.state[agent.id]?.removedByOwner) continue
      // A tool that had the plugin is asked first, whatever is due and whatever went wrong since:
      // a refresh, the install after a failed run, and a copy that cannot be made.
      const prev = before[agent.id]
      const held = prev && (decision.refresh || prev.toolRecord) ? heldBack(setup, agent, prev, decision.executable, at, decision.steps.length > 0) : null
      // Found removed in the tool itself: the rule Mentat wrote for it goes too. Held back otherwise: what the row says of headless reviews is looked at again.
      if (held) results.set(agent.id, held.status === 'removed' ? withoutHeadless(setup, agent.id, held) : withHeadless(setup, agent.id, held))
      else if (copied.problem) results.set(agent.id, failed(decision.record, copied.problem))
      else {
        for (const step of decision.steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
        const problem = await runSteps(setup, agent, decision.executable, decision.steps)
        results.set(agent.id, problem ? failed(decision.record, problem) : withHeadless(setup, agent.id, withSeen(setup, agent.id, decision.record)))
      }
    }
    // The commands took time: write only the agent tools this run looked at, over whatever is stored
    // now, and never over a Remove that was stored meanwhile.
    const stored = changeState(setup, (state) => {
      const next: AgentPluginState = { ...state }
      for (const [id, record] of results) {
        if (!state[id]?.removedByOwner || record.removedByOwner) next[id] = record
      }
      return next
    })
    return { state: stored.state, tree, problem: copied.problem, stateProblem: stored.problem, ran }
  } catch (err: unknown) {
    return unforeseen(setup, err, ran)
  }
}

function unforeseen(setup: AgentPluginSetup, err: unknown, ran: string[]): AgentPluginOutcome {
  return { state: safeState(setup), tree: null, problem: scrubDetail(`Agent plugins: ${errorText(err)}`, setup.io.home), stateProblem: '', ran }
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
    const blocked = clearStatePath(setup)
    if (blocked) return blockedOutcome(setup, blocked)
    const agent = agentDef(id)
    const executable = lookUp(setup, agent)
    const at = stamp(setup.io)
    const blank = { treeHash: '', pluginVersion: '', hasTools: false }
    if (!executable) {
      // Nothing was done, so what is known of the plugin in this tool stays.
      const detail = `${agent.command} was not found on PATH`
      const stored = changeState(setup, (state) => {
        const prev = state[id]
        const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
        return { ...state, [id]: known ? { ...known, found: false, executable: '', detail, at } : { ...blank, found: false, executable: '', status: 'not-found', detail, at } }
      }, id)
      return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
    }
    // Install takes back an earlier Remove now, before its commands: a Remove stored after this is one pressed while they ran, and wins.
    changeState(setup, (state) => {
      const { removedByOwner: _removed, ...kept } = state[id] ?? ({} as Partial<AgentPluginRecord>)
      return state[id]?.removedByOwner ? { ...state, [id]: kept as AgentPluginRecord } : state
    }, id)
    const { copy, problem: copyProblem } = copyTree(setup)
    // Where the plugin was seen before stays known when this install fails.
    const before = load(setup).state[id]?.toolRecord
    const seen = before ? { toolRecord: before } : {}
    let record: AgentPluginRecord
    if (!copy) record = { ...blank, found: true, executable, status: 'failed', detail: copyProblem, at, ...seen }
    else {
      const steps = installSteps(id, stableCopyDir(setup.stateDir))
      for (const step of steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
      const problem = await runSteps(setup, agent, executable, steps)
      record = problem
        ? { ...blank, found: true, executable, status: 'failed', detail: problem, at, ...seen }
        : withHeadless(setup, id, { found: true, executable, status: 'installed', treeHash: copy.treeHash, pluginVersion: copy.version, hasTools: copy.hasTools, detail: '', at, ...seenIn(setup, id, before) })
    }
    // The earlier Remove was taken back above. One stored now was pressed while the commands ran, and stays.
    const stored = changeState(setup, (state) => ({ ...state, [id]: state[id]?.removedByOwner ? { ...record, detail: record.detail || REMOVE_PENDING, removedByOwner: true } : record }), id)
    return { state: stored.state, tree: copy ? { treeHash: copy.treeHash, version: copy.version, hasTools: copy.hasTools } : null, problem: copyProblem, stateProblem: stored.problem, ran }
  } catch (err: unknown) {
    return unforeseen(setup, err, ran)
  }
}

/**
 * On the owner's press, before any command: a state path that is no regular file (a folder, a
 * link) cannot be written over, so every press would run its commands and then fail to store what
 * they did. It is moved aside, with what it holds. Returns '' or, when it could not be moved, what
 * the owner has to do; then no command may run.
 */
function clearStatePath(setup: AgentPluginSetup): string {
  const file = stateFile(setup.stateDir)
  let kind: ReturnType<TreeFs['kind']>
  try {
    kind = setup.io.fs.kind(file)
  } catch {
    return '' // what cannot be looked at is told by the read
  }
  if (kind === 'missing' || kind === 'file' || halted(setup)) return ''
  try {
    setup.io.fs.rename(file, `${file}.corrupt-${stamp(setup.io).replace(/[:.]/g, '-')}`)
    return ''
  } catch (err: unknown) {
    const why = errorText(err).slice(0, 160)
    return scrubDetail(`Mentat's record of the agent plugins is not a regular file and could not be moved aside (${why}). No command was run. Remove it by hand: ${file}`, setup.io.home)
  }
}

const blockedOutcome = (setup: AgentPluginSetup, stateProblem: string): AgentPluginOutcome => ({ state: {}, tree: currentTree(setup).tree, problem: '', stateProblem, ran: [] })

const REMOVE_PENDING = 'You pressed Remove, and it has not finished. Press Remove again to take the plugin out; Mentat leaves this tool alone until you press Install.'

/**
 * Stores the owner's wish to have the plugin out of a tool, at once and before any command: a
 * Remove that is still waiting in the queue, or half done, when the worker stops is then not lost,
 * and the next start leaves the tool alone. Synchronous; what the removal did is stored afterwards.
 */
export function noteRemoveWish(setup: AgentPluginSetup, id: AgentPluginAgentId): StoredAgentPluginState {
  const blocked = clearStatePath(setup)
  if (blocked) return { state: {}, problem: blocked }
  const executable = lookUp(setup, agentDef(id))
  const at = stamp(setup.io)
  return changeState(setup, (state) => {
    const prev = state[id]
    const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
    const fresh: AgentPluginRecord = { found: Boolean(executable), executable: executable ?? '', status: executable ? 'removed' : 'not-found', treeHash: '', pluginVersion: '', hasTools: false, detail: '', at }
    // What is in the tool is still there until the commands have run: only the wish is new.
    const record: AgentPluginRecord = known ? { ...known, detail: known.status === 'removed' ? known.detail : REMOVE_PENDING } : fresh
    return { ...state, [id]: { ...record, removedByOwner: true } }
  }, id)
}

/** The owner's Remove: takes the plugin and its marketplace out of the agent tool. It stays out until the owner installs it again. */
export async function removeAgentPlugin(setup: AgentPluginSetup, id: AgentPluginAgentId): Promise<AgentPluginOutcome> {
  const ran: string[] = []
  try {
    const wish = noteRemoveWish(setup, id)
    if (wish.problem) return blockedOutcome(setup, wish.problem)
    const agent = agentDef(id)
    const executable = lookUp(setup, agent)
    const at = stamp(setup.io)
    const blank = { treeHash: '', pluginVersion: '', hasTools: false, removedByOwner: true as const }
    if (!executable) {
      // Nothing was removed, so what is known of the plugin in this tool stays. The owner's wish is
      // kept all the same: start-up leaves this tool alone when its command is back.
      const detail = `${agent.command} was not found on PATH, so nothing was removed`
      // The rule needs no command to go: with the tool back, the plugin must not find its approval waiting.
      const rule = withoutHeadless(setup, id, { ...blank, found: false, executable: '', status: 'not-found', detail, at })
      const stored = changeState(setup, (state) => {
        const prev = state[id]
        const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
        const record: AgentPluginRecord = known ? { ...known, found: false, executable: '', detail, at, removedByOwner: true } : { ...blank, found: false, executable: '', status: 'not-found', detail, at }
        return { ...state, [id]: { ...record, ...rule.headless ? { headless: rule.headless } : {} } }
      }, id)
      return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
    }
    const steps = removeSteps(id)
    for (const step of steps) ran.push(`${agent.command} ${step.args.join(' ')}`)
    const problem = await runSteps(setup, agent, executable, steps)
    // The rule goes with the plugin, also when a command failed: the owner wants it out.
    const record = withoutHeadless(setup, id, { ...blank, found: true, executable, status: problem ? 'failed' : 'removed', detail: problem ? `Not removed: ${problem}`.slice(0, MAX_DETAIL_CHARS) : '', at })
    const stored = changeState(setup, (state) => ({ ...state, [id]: record }), id)
    return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
  } catch (err: unknown) {
    return unforeseen(setup, err, ran)
  }
}

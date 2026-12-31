/**
 * Installs the Mentat agent plugin (`agent-plugin/`) into the agent tools found on this machine:
 * Claude Code, Codex, Antigravity, Qwen Code and Hermes. The list of agent tools and every command line is fixed
 * in code; nothing from the panel or from a settings value becomes a path or a command.
 *
 * The command plan of each tool (`installSteps`, `refreshSteps`, `removeSteps`, and what a good
 * answer is) is in `agent-plugin-commands.ts`, the card's view in `agent-plugins-view.ts`. Here:
 * the runner (`syncAgentPlugins`, `installAgentPlugin`, `removeAgentPlugin`) with injectable
 * I/O (`AgentPluginIo`): files, PATH lookup, process runner and clock. The real ones are in
 * `agent-plugins-node.ts`. The runner never throws: a failure is recorded in
 * `<stateDir>/agent-plugins.json` and shown, and never stops the other agent tools.
 *
 * What each tool does with the plugin was found out by running it in a throwaway configuration
 * folder; `docs/agent-plugins.md` has the record.
 */
import * as path from 'node:path'
import { MCP_FILES, mcpFileEntry, mcpServerEntry, prepareStableCopy, wantedTree, type StableCopy, type TreeFs, type WantedTree } from './agent-plugin-copy'
import { headlessAfterInstall, headlessAfterRemove, headlessIfForbidden, headlessSettled, keepHeadless, toldWrote, type AllowRuleIo, type HeadlessReview, type RuleLedger } from './agent-plugin-allow-rule'
import { canonicalJson, type ToolRecord } from './agent-plugin-records'
import { AGENT_PLUGIN_AGENTS, HEADLESS_BY_DEFAULT, LINKS_SKILLS, NAMED_MENTAT_ONLY, RECORD_ONLY_WITH_TOOLS, agentDef, installSteps, refreshSteps, removeSteps, stepLine, type AgentDef, type AgentPluginAgentId, type CommandStep, type McpArgs, type RunResult } from './agent-plugin-commands'
import { qwenExtensionDir, qwenFolderBar, qwenReadBack, treeFingerprint, type CommandBar } from './agent-plugin-fingerprint'
import { headlessVerdict, type HeadlessVerdict } from './agent-plugin-headless-order'
import { heldBack } from './agent-plugin-held-back'
import { expectedEntry, headlessWithoutRule, identityThere, identityWritten, knownForeign, notMentatsProblem, qwenServerProblem, showsEntry, type OwnershipFacts } from './agent-plugin-ownership'
import { launcherBlocked, launcherRefusal, leftByWrites, runPlan, takeBack, writesServer, type PlanHost, type Shows } from './agent-plugin-run'
import { SKILLS_NOT_LINKED, keptSkillLink, type SkillLinkIo } from './agent-plugin-skill-link'
import { MAX_DETAIL_CHARS, STATE_FILE_MODE, loadAgentPluginState, readAgentPluginState, scrubDetail, stableCopyDir, stateFile, type AgentPluginRecord, type AgentPluginState, type StoredAgentPluginState } from './agent-plugin-state'

export { AGENT_PLUGIN_COPY_DIR, AGENT_PLUGIN_STATE_FILE, MAX_DETAIL_CHARS, loadAgentPluginState, readAgentPluginState, scrubDetail, stableCopyDir, type AgentPluginRecord, type AgentPluginState, type AgentPluginStatus, type StoredAgentPluginState } from './agent-plugin-state'
export { AGENT_PLUGIN_AGENTS, AGENT_PLUGIN_TIMEOUT_MS, installSteps, isAgentPluginAgentId, refreshSteps, removeSteps, type AgentPluginAgentId, type CommandStep, type RunResult } from './agent-plugin-commands'

// ---------------------------------------------------------------------------
// I/O and state
// ---------------------------------------------------------------------------

export interface AgentPluginIo {
  fs: TreeFs
  /** The absolute path of a command on PATH, or null. */
  which(command: string): string | null
  /** Runs a program with an argument array and no shell. Never throws. */
  run(executable: string, args: string[], options: { timeoutMs: number; cwd: string }): Promise<RunResult>
  /** Whether the plugin is in the agent tool, read from the tool's own local record and never by running the tool. */
  pluginRecord(id: AgentPluginAgentId): ToolRecord
  /** The settings files of Codex, Antigravity and Qwen Code, for the allow rule of `review_work` (`agent-plugin-allow-rule.ts`). Without it no settings file is read or written. */
  allowRule?: AllowRuleIo
  /** Hermes' skills folder, for the link to the copy's skills (`agent-plugin-skill-link.ts`). Without it no link is made or removed, and an install that needs one fails. */
  links?: SkillLinkIo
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

/** What the tree of this Mentat is, as last worked out. */
export type CurrentTree = Pick<WantedTree, 'treeHash' | 'version' | 'hasTools'>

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
function decideAtStart(prev: AgentPluginRecord | undefined, executable: string | null, tree: CurrentTree, autoInstall: boolean, stableDir: string, at: string, id: AgentPluginAgentId, mcp: McpArgs = null): Decision {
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
  // A removal of Mentat's own that was never made good is not covered by an unchanged tree: the install is due.
  if (prev?.status === 'installed' && prev.treeHash === tree.treeHash && !prev.selfRemoved) return { record: { ...prev, found: true, executable } }
  const refresh = prev?.status === 'installed'
  // The server's arguments go to a tool only with a tree that carries the server.
  const server = tree.hasTools ? mcp : null
  const steps = refresh ? refreshSteps(id, stableDir, path, server) : installSteps(id, stableDir, path, server)
  // Where the plugin was seen stays known through a run that fails: the next start asks there before it installs.
  const seen = prev?.toolRecord ? { toolRecord: prev.toolRecord } : {}
  const record: AgentPluginRecord = { found: true, executable, status: 'installed', treeHash: tree.treeHash, pluginVersion: tree.version, hasTools: tree.hasTools, detail: '', at, ...seen }
  return { record, steps, executable, refresh }
}

/**
 * A record after commands that went well, with where the plugin is seen now (`seenIn`). A tool
 * whose record is its server entry has none without the review tools: nothing was seen then, also
 * when its file cannot be read just now.
 */
function withSeen(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord, fingerprint?: string): AgentPluginRecord {
  const { toolRecord: before, identity: _earlier, fingerprint: _older, selfRemoved: _madeGood, ...rest } = record
  if (RECORD_ONLY_WITH_TOOLS.includes(id) && !record.hasTools) return rest
  // What this install put there, for the next run to know its own by.
  // The server only with a tree that carries it: an extension installed without the review tools has none.
  const identity = installedIdentity(setup, id, record.hasTools)
  return { ...rest, ...seenIn(setup, id, before), ...(identity ? { identity: [...identity] } : {}), ...(fingerprint ? { fingerprint } : {}) }
}

/** What an install of this Mentat puts under the name `mentat`. The server only with a tree that carries it. */
function installedIdentity(setup: AgentPluginSetup, id: AgentPluginAgentId, hasTools: boolean): readonly string[] | null {
  const facts = ownershipFacts(setup)
  return identityWritten(id, hasTools ? facts : { ...facts, server: null })
}

/** The record after an install or refresh was run: `installed` only when what the tool has now is what was installed (`qwenReadBack`), read back here; otherwise failed (`bad`), with what must outlive that. */
function afterRun(setup: AgentPluginSetup, id: AgentPluginAgentId, prev: AgentPluginRecord | undefined, good: AgentPluginRecord, bad: (detail: string) => AgentPluginRecord, done: { problem: string; removed: boolean; identity?: readonly string[] }): AgentPluginRecord {
  const back: { problem: string; fingerprint?: string } = done.problem || id !== 'qwen-code' ? { problem: done.problem } : qwenReadBack(agentDef(id).command, () => toolRecordOf(setup, id), (seen) => identityThere(id, seen), installedIdentity(setup, id, good.hasTools) ?? [], (dir) => treeFingerprint(dir, setup.io.fs))
  // A folder that changed under the read-back is on record as one Mentat cannot tell: no command later.
  if (back.problem) return withHeadless(setup, id, { ...failedWith(prev, bad(done.problem || say(setup, back.problem)), done.removed, done.identity), ...(back.fingerprint ? { fingerprint: back.fingerprint } : {}) })
  return withHeadless(setup, id, withSeen(setup, id, good, back.fingerprint))
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const say = (setup: AgentPluginSetup, text: string): string => scrubDetail(sentence(text), setup.io.home)

const hostOf = (setup: AgentPluginSetup): PlanHost => ({
  run: (executable, args, options) => setup.io.run(executable, args, options),
  links: setup.io.links,
  stateDir: setup.stateDir,
  stableDir: stableCopyDir(setup.stateDir),
  stopped: () => halted(setup),
  scrub: (text) => scrubDetail(text, setup.io.home)
})

/** The tool's record for the ownership check; a tool that needs none is not asked. */
const NOT_ASKED: ToolRecord = { state: 'present', path: '' }
const ownedRecord = (setup: AgentPluginSetup, id: AgentPluginAgentId): ToolRecord => (NAMED_MENTAT_ONLY.includes(id) ? toolRecordOf(setup, id) : NOT_ASKED)

/** The stable copy, this Mentat's MCP entry and the server entry it generates for an agent tool to copy: what Mentat writes today. */
function ownershipFacts(setup: AgentPluginSetup): Pick<OwnershipFacts, 'stableDir' | 'mcp' | 'server'> {
  const stableDir = stableCopyDir(setup.stateDir)
  try {
    const mcp = mcpFor(setup)
    return { stableDir, mcp, server: mcp ? canonicalJson(mcpFileEntry(mcp)) : null }
  } catch {
    // Without the entry nothing is Mentat's by what it writes today; what it stored still says what it installed.
    return { stableDir, mcp: null, server: null }
  }
}

/**
 * The one gate before every command that removes or replaces what is named `mentat` in a tool
 * (refresh, Reinstall, Remove): it is not Mentat's by its origin and server (`foreignProblem`), or,
 * for Qwen Code, its folder is no longer what Mentat's install left (`qwenFolderBar`). The allow
 * rule does not go by this: it goes by the server alone (`verdictNow`).
 */
function commandBar(setup: AgentPluginSetup, id: AgentPluginAgentId, seen: ToolRecord, prev: AgentPluginRecord | undefined): CommandBar {
  const foreign = foreignProblem(setup, id, seen, prev?.identity)
  if (foreign) return { problem: foreign, unknown: seen.state === 'unreadable' || Boolean(seen.serverProblem) }
  return id === 'qwen-code' ? qwenFolderBar(prev?.fingerprint, seen, () => treeFingerprint(qwenExtensionDir(seen), setup.io.fs)) : { problem: '', unknown: false }
}

/** Why Mentat may not change what is named `mentat` in the tool (`notMentatsProblem`); '' when it may. `stored`: the `identity` of Mentat's record for the tool. */
function foreignProblem(setup: AgentPluginSetup, id: AgentPluginAgentId, seen: ToolRecord, stored: readonly string[] | undefined): string {
  if (!NAMED_MENTAT_ONLY.includes(id)) return ''
  return notMentatsProblem(id, seen, { ...ownershipFacts(setup), stored })
}

/**
 * Stored before a plan that takes the plugin out to put it in again (`selfRemoved`), at once and
 * into whatever is stored now, the owner's Remove wish included. Only for a tool in whose record
 * the plugin was seen: nothing else could be misread later. Returns '' or why it could not be
 * stored; then no command may run.
 */
function noteSelfRemoval(setup: AgentPluginSetup, id: AgentPluginAgentId): string {
  try {
    const stored = load(setup)
    if (stored.problem) return scrubDetail(stored.problem, setup.io.home)
    const live = stored.state[id]
    if (!live?.toolRecord || live.selfRemoved) return ''
    writeAgentPluginState(setup.stateDir, { ...stored.state, [id]: { ...live, selfRemoved: true } }, setup.io.fs)
    return ''
  } catch (err: unknown) {
    return scrubDetail(`Mentat could not put on record that it is about to take the plugin out itself (${errorText(err)}), so it ran nothing`, setup.io.home)
  }
}

/** What the owner is told when the tool's launcher cannot carry the server's arguments: where the entry is, and where it goes. */
function byHandServer(setup: AgentPluginSetup, agent: AgentDef, seen: ToolRecord): string {
  const entry = path.join(stableCopyDir(setup.stateDir), ...MCP_FILES[0].split('/'))
  return `${agent.label} is started through a .cmd launcher here, which cannot be given the server's arguments. Add the server by hand: copy the entry "mentat" of ${entry} (command and args) to mcp_servers in ${seen.path || `${agent.label}'s configuration`}, then press Install`
}

/**
 * The install or refresh of one tool: nothing over what is not Mentat's, nothing at a start over
 * what the owner switched off, the intent on record before a plan that removes, and after a failed
 * install into a tool that had nothing of Mentat's what this attempt made is taken back.
 * `removed`: this run took the plugin out of the tool and did not put it back.
 */
async function runInstall(setup: AgentPluginSetup, agent: AgentDef, executable: string, steps: readonly CommandStep[], prev: AgentPluginRecord | undefined, atStart: boolean): Promise<{ problem: string; ran: string[]; removed: boolean; identity?: readonly string[] }> {
  const before = ownedRecord(setup, agent.id)
  const refused = (problem: string) => ({ problem, ran: [], removed: false })
  const foreign = commandBar(setup, agent.id, before, prev).problem
  if (foreign) return refused(say(setup, foreign))
  // Installing switches it on again: only the owner's press does that.
  if (atStart && before.state === 'disabled') return refused(say(setup, `the plugin is switched off in ${agent.label}, and installing it would switch it on again. Press Install to do both`))
  // The server's entry is written by more than one command, and the tool has no lock: before every one after the first, and after the last, the entry must be what this attempt wrote. What another saved in between is not written over.
  // The whole entry is compared, every key of it: one that another added (`enabled`) makes it another's.
  const mcp = ownershipFacts(setup).mcp
  const was = before.state === 'present' ? before.entry : undefined
  const shows: Shows<ToolRecord> = (seen, whole) => mcp !== null && showsEntry(seen, expectedEntry(was, mcp.args, whole))
  const written = (whole: boolean): boolean => shows(toolRecordOf(setup, agent.id), whole)
  // A plan with a command the tool's launcher would refuse is not started, before anything is stored or run: half of it would take out what the other half cannot put back.
  const blocked = launcherBlocked(executable, steps)
  // The one plan that goes on without them: the server's arguments (a JSON list, with double quotes) are not sent once the entry is there as Mentat would write it.
  const byHand = blocked.length > 0 && blocked.every(writesServer)
  if (blocked.length && !(byHand && shows(before, true))) return refused(say(setup, byHand ? byHandServer(setup, agent, before) : launcherRefusal(agent, executable, blocked[0])))
  const plan = byHand ? steps.filter((step) => !writesServer(step)) : steps
  if (!halted(setup) && plan.some((step) => step.removal)) {
    const unstored = noteSelfRemoval(setup, agent.id)
    if (unstored) return refused(unstored)
  }
  const CHANGED = `the server mentat in ${agent.label}'s configuration was changed by another while Mentat was installing, so Mentat wrote nothing more`
  const host: PlanHost = { ...hostOf(setup), guard: (step, soFar) => (writesServer(step) && soFar.serverTouched && !written(false) ? sentence(CHANGED) : '') }
  const ran = await runPlan(host, agent, executable, plan)
  // A difference after the last command is one more read-back that refused.
  const done = !ran.problem && ran.serverTouched && !written(true) ? { ...ran, refused: true, problem: say(setup, CHANGED) } : ran
  if (!done.problem) return { problem: '', ran: done.ran, removed: false }
  // A removal that was started and failed may have taken effect: there before, gone now, is this run's doing.
  const wasThere = before.state === 'present' || before.state === 'disabled'
  const removed = done.removed || (done.removalFailed && wasThere && toolRecordOf(setup, agent.id).state === 'absent')
  // Once a read-back refused, the server is not this attempt's any more, whatever it looks like later: it is not read again, not taken back and not put on record.
  const now = done.serverTouched && !done.refused ? toolRecordOf(setup, agent.id) : null
  const mine = now !== null && leftByWrites(done, shows, now)
  // An entry there before stays, half written as it may be: it is on record as what this attempt wrote, so that a later version still knows it for Mentat's.
  const identity = mine && before.state !== 'absent' ? (identityWritten(agent.id, ownershipFacts(setup)) ?? undefined) : undefined
  // Taken back only where none was before, and only an entry that is, key for key, what the commands that ran would have left.
  const takes = mine && before.state === 'absent'
  const changed = `the server mentat in ${agent.label}'s configuration is not what this attempt wrote, so Mentat left it as it is`
  const foreignNow = !now || before.state !== 'absent' || now.state === 'absent' || mine ? '' : foreignProblem(setup, agent.id, now, undefined) || changed
  // The link this attempt put where nothing was goes in either case.
  const undone = await takeBack(host, agent, executable, { ...done, serverTouched: takes })
  const left = [foreignNow, undone.problem].filter(Boolean).join('; ')
  const problem = left ? scrubDetail(`What this attempt made could not be taken back (${left.slice(0, 200)}). ${done.problem}`, setup.io.home) : done.problem
  return { problem, ran: [...done.ran, ...undone.ran], removed, ...(identity ? { identity } : {}) }
}

/**
 * The record of anything that failed, with what must outlive every failure until an install goes
 * well or the owner presses Remove: where the plugin was seen, what Mentat installed there, and a
 * removal of Mentat's own that was not made good (`selfRemoved`: this run's, or one still on `prev`).
 */
function failedWith(prev: AgentPluginRecord | undefined, record: AgentPluginRecord, selfRemoved = false, written?: readonly string[]): AgentPluginRecord {
  // `written`: what a run that failed half way left in the tool's entry, which is then what Mentat installed there.
  const identity = written ?? prev?.identity
  return {
    ...record,
    status: 'failed',
    treeHash: '',
    ...(prev?.toolRecord ? { toolRecord: prev.toolRecord } : {}),
    ...(identity ? { identity: [...identity] } : {}),
    ...(prev?.fingerprint ? { fingerprint: prev.fingerprint } : {}),
    ...(selfRemoved || prev?.selfRemoved ? { selfRemoved: true } : {})
  }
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
 * Headless reviews while what is named `mentat` in the tool is known not to be Mentat's (`why`):
 * a rule Mentat wrote for its own server goes, none is written, and the row says why.
 */
function takenOut(setup: AgentPluginSetup, id: AgentPluginAgentId, bare: AgentPluginRecord, why: string): AgentPluginRecord {
  const label = agentDef(id).label
  // Without Mentat's own record what it wrote is not known: nothing is taken out, and nothing is forgotten.
  const stored = halted(setup) ? null : load(setup)
  if (!stored || stored.problem) return bare
  // Only what the removal itself leaves (a rule it could not take out, and why) is kept.
  const left = toldWrote(headlessAfterRemove(setup.io, id, scrubDetail, stored.state[id]?.headless, ruleLedger(setup, id, bare))).headless
  // The rule could not be taken out: it still allows whatever is named mentat there, and the row says that first.
  if (left?.active) return { ...bare, headless: { ...left, allowed: 'unknown', detail: scrubDetail(`${left.detail} It allows what is named mentat in ${label} now, which is not Mentat's.`, setup.io.home) } }
  const detail = scrubDetail(`Headless ${label} sessions cannot start a review with Mentat's tools: ${why}.${left?.detail ? ` ${left.detail}` : ''}`, setup.io.home)
  return { ...bare, headless: { ...left, allowed: false, detail } }
}

/** The verdict of the ordered list (`headlessVerdict`) on what the tool's own record and the extension's manifest hold now: read here, at every call. */
function verdictNow(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): { verdict: HeadlessVerdict; seen: ToolRecord } {
  // Asked whatever the record is (a failed one, one without the tools) and also at a start that runs no command.
  const seen = ownedRecord(setup, id)
  const facts = { ...ownershipFacts(setup), stored: record.identity }
  // The install record says where the extension came from, not what runs as `mentat` in it now: its own manifest does.
  const altered = id === 'qwen-code' ? qwenServerProblem(seen, facts.server ?? null) : null
  const verdict = headlessVerdict({ id, label: agentDef(id).label, seen, foreign: foreignProblem(setup, id, seen, record.identity), foreignKnown: knownForeign(id, seen, facts), altered, installed: record.status === 'installed', hasTools: record.hasTools, found: record.found })
  return { verdict, seen }
}

/** What a rule is written for, and stands for right after it was written: Mentat's own plugin, there and switched on. The ordered list has no row for a plugin that is switched off; a rule that was there before stays through it. */
const stillOwn = (now: { verdict: HeadlessVerdict; seen: ToolRecord }): boolean => now.verdict.act === 'look' && now.seen.state === 'present'

/**
 * Right after this run wrote the rule: what the rule is for is looked at once more, and when it is
 * no longer exactly Mentat's own, or cannot be read, the rule goes out again at once. Mentat wrote
 * it a moment ago for what it saw then and cannot stand behind it. Null when all is as it was.
 */
function afterAdd(setup: AgentPluginSetup, id: AgentPluginAgentId, bare: AgentPluginRecord, record: AgentPluginRecord): AgentPluginRecord | null {
  const now = verdictNow(setup, id, record)
  const { verdict } = now
  if (stillOwn(now)) return null
  if (verdict.act === 'look') return takenOut(setup, id, bare, `the plugin was switched off in ${agentDef(id).label} right after Mentat wrote its allow rule, so it took the rule out again`)
  if (verdict.act === 'take-out-quiet') return withoutHeadless(setup, id, bare)
  return takenOut(setup, id, bare, verdict.act === 'take-out' ? verdict.why : `right after Mentat wrote its allow rule it could not make sure that what is named mentat in ${agentDef(id).label} is still its own, so it took the rule out again`)
}

/**
 * What a record says of headless reviews, and the allow rule with it, by the one ordered list of
 * `headlessVerdict` (`agent-plugin-headless-order.ts`): what is known to make the rule wrong takes
 * it out, and only then does something unknown leave things as they are. A problem with the rule
 * is the record's `headless.detail` and never a failed install. Nothing for a tool the owner
 * removed, also while this run was under way, nothing once the worker is stopping, and nothing
 * while Mentat's own record cannot be read: it may say what the owner removed and what Mentat wrote.
 * `again`: decided once more after the tool's record changed under the look; not a third time.
 */
function withHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord, again = false): AgentPluginRecord {
  if (record.removedByOwner || halted(setup)) return record
  const stored = load(setup)
  const live = stored.state[id]
  if (stored.problem || live?.removedByOwner) return record
  const { verdict, seen } = verdictNow(setup, id, record)
  // What the record said before came along from an older one: it is said again below, or not at all.
  const { headless: _earlier, ...bare } = record
  if (verdict.act === 'take-out') return takenOut(setup, id, bare, verdict.why)
  if (verdict.act === 'take-out-quiet') return withoutHeadless(setup, id, bare)
  if (verdict.act !== 'look') {
    // Nothing of the plugin is known to be wrong, and the rule stays as it is: unless the settings themselves, read once by the allow-rule code, are known to make it wrong.
    const gone = headlessIfForbidden(setup.io, id, scrubDetail, live?.headless, ruleLedger(setup, id, bare))
    if (gone) return { ...bare, ...toldWrote(gone) }
    // What Mentat only says, with no rule looked at, carries no list of what it wrote: the stored one stands (`keepHeadless`).
    return verdict.act === 'leave' ? { ...bare, headless: { allowed: verdict.said.allowed, detail: scrubDetail(sentence(verdict.said.detail), setup.io.home) } } : bare
  }
  if (HEADLESS_BY_DEFAULT.includes(id)) {
    // No rule to write: what the tool's own record says of the server is all there is to tell.
    const said = headlessWithoutRule(agentDef(id).label, seen)
    return { ...record, headless: { ...said, detail: scrubDetail(said.detail, setup.io.home) } }
  }
  // The tool has no permission bound to what a server is, and no way to check and grant in one step: for a tool whose thing is known by name alone, the record is read again right before the rule is written, and once more right after.
  const watched = NAMED_MENTAT_ONLY.includes(id)
  const lastLook = watched ? (): string => (stillOwn(verdictNow(setup, id, record)) ? '' : `what is named mentat in ${agentDef(id).label} changed while Mentat was looking at it`) : undefined
  // The ledger hears `allowed` only from a look that wrote the rule.
  let added = false
  const base = ruleLedger(setup, id, record)
  const ledger: RuleLedger = { note: (wrote, allowed) => ((added = added || allowed), base.note(wrote, allowed)) }
  const out = toldWrote(headlessAfterInstall(setup.io, id, scrubDetail, live?.headless, ledger, lastLook))
  // Changed before the write: nothing was written, and what is there now is judged from the top.
  if (out.headless?.refused) return again ? { ...bare, ...out } : withHeadless(setup, id, record, true)
  const undone = watched && added ? afterAdd(setup, id, bare, record) : null
  return undone ?? { ...record, ...out }
}

/** A tool whose plugin is out, by the owner's Remove or in the tool itself: a rule Mentat wrote goes too. Nothing once the worker is stopping, or while Mentat's own record cannot be read. */
function withoutHeadless(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  const stored = halted(setup) ? null : load(setup)
  if (!stored || stored.problem) return record
  const out = toldWrote(headlessAfterRemove(setup.io, id, scrubDetail, stored.state[id]?.headless, ruleLedger(setup, id, record)))
  // A rule that was seen and could not be taken out is in force: the record must not say that reviews cannot start.
  return { ...record, ...(out.headless?.active ? { headless: { ...out.headless, allowed: 'unknown' as const } } : out) }
}

/**
 * At a start, a row the owner removed whose rule could not be taken out then (still on record as
 * written): tried again, through the allow-rule code alone and with no command, until it is out.
 */
function ruleRetried(setup: AgentPluginSetup, id: AgentPluginAgentId, record: AgentPluginRecord): AgentPluginRecord {
  if (!record.headless?.wrote?.length || halted(setup) || load(setup).problem) return record
  const { headless: _before, ...bare } = record
  return withoutHeadless(setup, id, bare)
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
    for (const [id, headless] of settled) if (state[id]) next[id] = { ...state[id], ...toldWrote({ headless }) }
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
 * A tool that has this tree and reads the plugin's skills through a link (Hermes): a link deleted
 * by hand is made again, through `makeSkillLink` alone; what else is under its name stays, and the
 * row says so until it is gone. No command, and nothing for a row the owner removed.
 */
function linkKept(setup: AgentPluginSetup, agent: AgentDef, record: AgentPluginRecord, ran: string[]): AgentPluginRecord {
  if (!LINKS_SKILLS.includes(agent.id) || record.removedByOwner || record.status !== 'installed' || halted(setup)) return record
  // With the review tools the server's entry is the tool's record of the plugin: gone or unreadable there, the missing link may be the owner's removal.
  const done = keptSkillLink(setup.io.links, stableCopyDir(setup.stateDir), () => !record.hasTools || toolRecordOf(setup, agent.id).state === 'present')
  if (done.made) ran.push(stepLine(agent.command, { args: [], link: 'make' }))
  const detail = done.note ? say(setup, done.note) : record.detail.startsWith(SKILLS_NOT_LINKED) ? '' : record.detail
  return detail === record.detail ? record : { ...record, detail }
}

/** A start with automatic installation on finds the tool gone from PATH with a plugin known in it: whose the thing there is, and the rule, are still looked at (`withHeadless` runs no tool). */
const offPath = (record: AgentPluginRecord, autoInstall: boolean): boolean => autoInstall && !record.found && !record.removedByOwner && record.status !== 'not-found' && record.status !== 'off'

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
      // Whose the thing in the tool is, and the rule Mentat wrote for it, need no tree (`withHeadless`).
      const records = AGENT_PLUGIN_AGENTS.map((agent): [AgentPluginAgentId, AgentPluginRecord] => {
        const decision = decideAtStart(before[agent.id], found.get(agent.id) ?? null, { treeHash: '', version: '', hasTools: false }, options.autoInstall, stableDir, at, agent.id)
        if (decision.record.removedByOwner) return [agent.id, ruleRetried(setup, agent.id, decision.record)]
        if (!decision.steps) return [agent.id, offPath(decision.record, options.autoInstall) ? withHeadless(setup, agent.id, decision.record) : decision.record]
        return [agent.id, withHeadless(setup, agent.id, failedWith(before[agent.id], { ...decision.record, detail: read.problem }))]
      })
      const stored = changeState(setup, (state) => {
        const next: AgentPluginState = { ...state }
        for (const [id, record] of records) if (!state[id]?.removedByOwner || record.removedByOwner) next[id] = record
        return next
      })
      return { state: stored.state, tree: null, problem: read.problem, stateProblem: stored.problem, ran }
    }
    const tree = read.tree
    const mcp = mcpFor(setup)
    const decisions = new Map(AGENT_PLUGIN_AGENTS.map((agent) => [agent.id, decideAtStart(before[agent.id], found.get(agent.id) ?? null, tree, options.autoInstall, stableDir, at, agent.id, mcp)]))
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
        // The skills link too, with no command (`linkKept`).
        const linked = kept && !copied.problem ? linkKept(setup, agent, decision.record, ran) : decision.record
        const quiet = kept || offPath(decision.record, options.autoInstall) ? withHeadless(setup, agent.id, linked) : decision.record
        results.set(agent.id, decision.record.removedByOwner ? ruleRetried(setup, agent.id, decision.record) : quiet)
        continue
      }
      if (halted(setup)) break
      // The commands before this one took time: what is stored now decides, not what was read at the start.
      const live = load(setup)
      if (live.problem || live.state[agent.id]?.removedByOwner) continue
      // A tool that had the plugin is asked first, whatever is due and whatever went wrong since:
      // a refresh, the install after a failed run, and a copy that cannot be made.
      const prev = before[agent.id]
      const held = prev && (decision.refresh || prev.toolRecord) ? heldBack(agent, prev, toolRecordOf(setup, agent.id), { executable: decision.executable, at, commandsDue: decision.steps.length > 0, scrub: (text) => scrubDetail(text, setup.io.home) }) : null
      // Found removed in the tool itself: the rule Mentat wrote for it goes too. Held back otherwise: what the row says of headless reviews is looked at again.
      if (held) results.set(agent.id, held.status === 'removed' ? withoutHeadless(setup, agent.id, held) : withHeadless(setup, agent.id, held))
      else if (copied.problem) results.set(agent.id, withHeadless(setup, agent.id, failedWith(prev, { ...decision.record, detail: copied.problem })))
      else {
        const done = await runInstall(setup, agent, decision.executable, decision.steps, prev, true)
        ran.push(...done.ran)
        results.set(agent.id, afterRun(setup, agent.id, prev, decision.record, (detail) => ({ ...decision.record, detail }), done))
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
      // Whose the thing in the tool is, and the rule Mentat wrote for it, are looked at all the same.
      const prev = load(setup).state[id]
      const known = prev && prev.status !== 'not-found' && prev.status !== 'off' ? prev : null
      const record: AgentPluginRecord = known ? withHeadless(setup, id, { ...known, found: false, executable: '', detail, at }) : { ...blank, found: false, executable: '', status: 'not-found', detail, at }
      const stored = changeState(setup, (state) => ({ ...state, [id]: record }), id)
      return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
    }
    // Install takes back an earlier Remove now, before its commands: a Remove stored after this is one pressed while they ran, and wins.
    changeState(setup, (state) => {
      const { removedByOwner: _removed, ...kept } = state[id] ?? ({} as Partial<AgentPluginRecord>)
      return state[id]?.removedByOwner ? { ...state, [id]: kept as AgentPluginRecord } : state
    }, id)
    const { copy, problem: copyProblem } = copyTree(setup)
    // Where the plugin was seen before stays known when this install fails.
    const live = load(setup).state[id]
    const seen = live?.toolRecord ? { toolRecord: live.toolRecord } : {}
    const failure = (detail: string): AgentPluginRecord => ({ ...blank, found: true, executable, status: 'failed', detail, at })
    let record: AgentPluginRecord
    if (!copy) record = withHeadless(setup, id, failedWith(live, failure(copyProblem)))
    else {
      const steps = installSteps(id, stableCopyDir(setup.stateDir), path, copy.hasTools ? mcpFor(setup) : null)
      const done = await runInstall(setup, agent, executable, steps, live, false)
      ran.push(...done.ran)
      record = afterRun(setup, id, live, { found: true, executable, status: 'installed', treeHash: copy.treeHash, pluginVersion: copy.version, hasTools: copy.hasTools, detail: '', at, ...seen }, failure, done)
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
    // What is named mentat there and is not Mentat's stays: only what is judged by itself (the skills link) still goes.
    const seen = ownedRecord(setup, id)
    const known = wish.state[id]
    const bar = commandBar(setup, id, seen, known)
    const foreign = bar.problem
    const done = await runPlan(hostOf(setup), agent, executable, foreign ? removeSteps(id).filter((step) => step.link) : removeSteps(id))
    ran.push(...done.ran)
    // Not told whose it is (a record or a manifest that cannot be read): nothing was removed, and the row says that it was not.
    const problem = done.problem || (bar.unknown ? scrubDetail(foreign, setup.io.home) : '')
    const detail = problem ? `Not removed: ${problem}`.slice(0, MAX_DETAIL_CHARS) : foreign ? say(setup, foreign) : ''
    // The rule goes with the plugin, also when a command failed: the owner wants it out.
    // What was left there is still known for what it is: an Install pressed later goes by the same record.
    const left = foreign && known?.fingerprint ? { fingerprint: known.fingerprint, ...(known.identity ? { identity: known.identity } : {}) } : {}
    const outcome: AgentPluginRecord = { ...blank, found: true, executable, status: 'removed', detail, at, ...left }
    // A removal that failed keeps what is known of the plugin, but for a removal of Mentat's own: the owner's Remove settles that.
    const record = withoutHeadless(setup, id, problem ? failedWith(known ? { ...known, selfRemoved: false } : undefined, outcome) : outcome)
    const stored = changeState(setup, (state) => ({ ...state, [id]: record }), id)
    return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
  } catch (err: unknown) {
    return unforeseen(setup, err, ran)
  }
}

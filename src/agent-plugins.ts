/**
 * Installs the Mentat agent plugin (`agent-plugin/`) into the agent tools found on this machine:
 * Claude Code, Codex, Antigravity, Qwen Code and Hermes. The list of agent tools and every command line is fixed
 * in code; nothing from the panel or from a settings value becomes a path or a command.
 *
 * The command plan of each tool (`installSteps`, `refreshSteps`, `removeSteps`, and what a good
 * answer is) is in `agent-plugin-commands.ts`, the card's view in `agent-plugins-view.ts`. Here:
 * the runner (`syncAgentPlugins`, `installAgentPlugin`, `removeAgentPlugin`) with injectable
 * I/O (`AgentPluginIo`, in `agent-plugins-setup.ts` with the reads the parts share): files, PATH
 * lookup, process runner and clock. The real ones are in `agent-plugins-node.ts`. What a record
 * says of headless reviews is in `agent-plugins-headless.ts`. The runner never throws: a failure is recorded in
 * `<stateDir>/agent-plugins.json` and shown, and never stops the other agent tools.
 *
 * What each tool does with the plugin was found out by running it in a throwaway configuration
 * folder; `docs/agent-plugins.md` has the record.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME, MCP_FILES, prepareStableCopy, wantedTree, type StableCopy, type TreeFs, type WantedTree } from './agent-plugin-copy'
import { headlessSettled, keepHeadless, toldWrote, type HeadlessReview } from './agent-plugin-allow-rule'
import type { ToolRecord } from './agent-plugin-records'
import { AGENT_PLUGIN_AGENTS, LINKS_SKILLS, RECORD_ONLY_WITH_TOOLS, agentDef, installSteps, refreshSteps, removeSteps, stepLine, type AgentDef, type AgentPluginAgentId, type CommandStep, type McpArgs } from './agent-plugin-commands'
import { NO_FINGERPRINT, qwenExtensionDir, qwenFolderBar, qwenReadBack, qwenSettled, treeFingerprint, versionOf, type CommandBar } from './agent-plugin-fingerprint'
import { qwenLanded } from './agent-plugin-qwen-landed'
import { heldBack } from './agent-plugin-held-back'
import { expectedEntry, identityThere, identityWritten, knownForeign, showsEntry } from './agent-plugin-ownership'
import { launcherBlocked, launcherRefusal, leftByWrites, runPlan, takeBack, writesServer, type PlanHost, type Shows } from './agent-plugin-run'
import { SKILLS_NOT_LINKED, keptSkillLink, skillLinkThere } from './agent-plugin-skill-link'
import { MAX_DETAIL_CHARS, readAgentPluginState, scrubDetail, stableCopyDir, stateFile, type AgentPluginRecord, type AgentPluginState, type StoredAgentPluginState } from './agent-plugin-state'
import { ruleRetried, withHeadless, withoutHeadless } from './agent-plugins-headless'
import { errorText, foreignProblem, halted, load, mcpFor, ownedRecord, ownershipFacts, say, sentence, stamp, toolRecordOf, writeAgentPluginState, type AgentPluginSetup } from './agent-plugins-setup'

export { AGENT_PLUGIN_COPY_DIR, AGENT_PLUGIN_STATE_FILE, MAX_DETAIL_CHARS, loadAgentPluginState, readAgentPluginState, scrubDetail, stableCopyDir, type AgentPluginRecord, type AgentPluginState, type AgentPluginStatus, type StoredAgentPluginState } from './agent-plugin-state'
export type { AgentPluginIo, AgentPluginSetup } from './agent-plugins-setup'
export { AGENT_PLUGIN_AGENTS, AGENT_PLUGIN_TIMEOUT_MS, installSteps, isAgentPluginAgentId, refreshSteps, removeSteps, type AgentPluginAgentId, type CommandStep, type RunResult } from './agent-plugin-commands'

// ---------------------------------------------------------------------------
// I/O and state
// ---------------------------------------------------------------------------

/** What the tree of this Mentat is, as last worked out. */
export type CurrentTree = Pick<WantedTree, 'treeHash' | 'version' | 'hasTools'>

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

/**
 * What is known of the plugin in a tool, which no start and no press replaces by a blank record:
 * every record but one that only says the tool was not found or installation is off. A record with
 * the intent of a run (`inFlight`) or a fingerprint, also `none`, is known whatever its status says,
 * and is a failed one then: a folder may be there that only that record tells from the owner's.
 */
function knownRecord(prev: AgentPluginRecord | undefined): AgentPluginRecord | null {
  if (!prev) return null
  if (prev.status !== 'not-found' && prev.status !== 'off') return prev
  return prev.inFlight || prev.fingerprint !== undefined ? { ...prev, status: 'failed' } : null
}

type Decision = { record: AgentPluginRecord; steps?: CommandStep[]; executable?: string; refresh?: boolean }

/** What start-up does about one agent tool, before any command runs. */
function decideAtStart(prev: AgentPluginRecord | undefined, executable: string | null, tree: CurrentTree, autoInstall: boolean, stableDir: string, at: string, id: AgentPluginAgentId, mcp: McpArgs = null): Decision {
  const none = { treeHash: '', pluginVersion: '', hasTools: false, detail: '' }
  /** What is known of the plugin in this tool, which a tool gone from PATH for a while does not lose. */
  const known = knownRecord(prev)
  // The owner removed it, also while the tool was not on PATH: it stays out, whatever the setting says.
  if (prev?.removedByOwner) {
    if (!executable) return { record: { ...prev, found: false, executable: '' } }
    return { record: { ...prev, found: true, executable, status: known ? known.status : 'removed' } }
  }
  if (!executable) return { record: known ? { ...known, found: false, executable: '' } : { ...none, found: false, executable: '', status: 'not-found', at } }
  if (!autoInstall) return { record: known ? { ...known, found: true, executable } : { ...none, found: true, executable, status: 'off', at } }
  // A removal of Mentat's own that was never made good, and a run that was started and never settled, are not covered by an unchanged tree: the install is due.
  if (prev?.status === 'installed' && prev.treeHash === tree.treeHash && !prev.selfRemoved && !prev.inFlight) return { record: { ...prev, found: true, executable } }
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
  const { toolRecord: before, identity: _earlier, fingerprint: _older, selfRemoved: _madeGood, inFlight: _settled, ...rest } = record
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

/**
 * The record after an install or refresh was run. For Qwen Code the installed folder is read back
 * (`qwenSettled`, `qwenReadBack`): `installed` only when the commands went well and what the tool
 * has now is what was installed; and whatever the run did, the fingerprint on record afterwards is
 * a folder Mentat verified, the old one when it is untouched, or `none`, with the identity, the
 * place and the mark of the same folder. Otherwise failed (`bad`), with what must outlive that.
 */
function afterRun(setup: AgentPluginSetup, id: AgentPluginAgentId, prev: AgentPluginRecord | undefined, good: AgentPluginRecord, bad: (detail: string) => AgentPluginRecord, done: InstallRun): AgentPluginRecord {
  const failed = (detail: string): AgentPluginRecord => failedWith(prev, bad(detail), done.removed, done.identity)
  if (id !== 'qwen-code') return withHeadless(setup, id, done.problem ? failed(done.problem) : withSeen(setup, id, good))
  const look = (): ToolRecord => toolRecordOf(setup, id)
  const installs = installedIdentity(setup, id, good.hasTools)
  const back = () => qwenReadBack(agentDef(id).command, look, (seen) => identityThere(id, seen), installs ?? [], (dir) => treeFingerprint(dir, setup.io.fs))
  const started = done.ran.length > 0
  const settled = qwenSettled({ started, problem: done.problem, fresh: done.fresh }, prev?.fingerprint, back, stillThere(setup, id))
  if (!settled.problem) return withHeadless(setup, id, withSeen(setup, id, good, settled.fingerprint))
  const record = failed(done.problem || say(setup, settled.problem))
  const now = look()
  const there = now.state !== 'absent'
  // No command ran: what was on record stands, a run that is still in flight included. But the mark says that nothing is there: beside something that is, it goes, and a folder an unfinished first install left is on record by its place.
  if (!started) {
    const { selfRemoved: _stale, ...calm } = record
    const where = prev?.inFlight && !record.toolRecord && now.path ? { toolRecord: now.path } : {}
    return withHeadless(setup, id, there ? { ...calm, ...where } : record)
  }
  // The fingerprint, the identity, the place and the mark are about one folder: the one this run verified, the old one that is untouched, or none of them.
  const { identity: _was, toolRecord: _seen, selfRemoved: _mark, inFlight: _settled, fingerprint: _print, ...rest } = record
  const identity = settled.verified ? installs : settled.untouched ? (prev?.identity ?? null) : null
  // A folder that is there and not verified is on record by its place too, so that its absence later is asked about (`heldBack`).
  const place = settled.verified ? seenIn(setup, id, prev?.toolRecord) : prev?.toolRecord ? { toolRecord: prev.toolRecord } : there && now.path ? { toolRecord: now.path } : {}
  // The mark says that Mentat took the extension out and nothing is there: with something there, its absence later is the owner's doing.
  // A record that cannot be read just now does not show that: the mark goes, and an absence later holds the install back until the owner presses Install.
  const mark = (done.removed || prev?.selfRemoved === true) && !there
  return withHeadless(setup, id, { ...rest, ...place, ...(identity ? { identity: [...identity] } : {}), ...(settled.fingerprint ? { fingerprint: settled.fingerprint } : {}), ...(mark ? { selfRemoved: true } : {}) })
}

/** Whether Qwen Code's installed folder still has a stored fingerprint, in the version it was made in. */
const stillThere = (setup: AgentPluginSetup, id: AgentPluginAgentId) => (stored: string): boolean => treeFingerprint(qwenExtensionDir(toolRecordOf(setup, id)), setup.io.fs, versionOf(stored)).hash === stored

/** What `runInstall` did. `removed`: this run took the plugin out of the tool and did not put it back, as far as the commands say. `fresh`: the place was empty before the install step, by this run's removal or from the start, so that what is there now is this run's. */
interface InstallRun {
  problem: string
  ran: string[]
  removed: boolean
  fresh: boolean
  identity?: readonly string[]
}

const hostOf = (setup: AgentPluginSetup): PlanHost => ({
  run: (executable, args, options) => setup.io.run(executable, args, options),
  links: setup.io.links,
  stateDir: setup.stateDir,
  stableDir: stableCopyDir(setup.stateDir),
  stopped: () => halted(setup),
  scrub: (text) => scrubDetail(text, setup.io.home)
})

/**
 * The one gate before every command that removes or replaces what is named `mentat` in a tool
 * (refresh, Reinstall, Remove): it is not Mentat's by its origin and server (`foreignProblem`), or,
 * for Qwen Code, its folder is no longer what Mentat's install left (`qwenFolderBar`). The allow
 * rule does not go by this: it goes by the server alone (`verdictNow`).
 */
function commandBar(setup: AgentPluginSetup, id: AgentPluginAgentId, seen: ToolRecord, prev: AgentPluginRecord | undefined): CommandBar {
  const foreign = foreignProblem(setup, id, seen, prev?.identity)
  // Known to be another's is no doubt, whatever else of the record cannot be read: only what Mentat cannot place is unknown.
  if (foreign) return { problem: foreign, unknown: !knownForeign(id, seen, { ...ownershipFacts(setup), stored: prev?.identity }) }
  if (id !== 'qwen-code') return { problem: '', unknown: false }
  const dir = qwenExtensionDir(seen)
  // A run that was started and never settled: what is there is compared with what an install of the copy leaves.
  const inFlight = prev?.inFlight ? { landed: () => qwenLanded(dir, path.join(stableCopyDir(setup.stateDir), AGENT_PLUGIN_NAME), setup.io.fs) } : undefined
  return qwenFolderBar(prev?.fingerprint, seen, (version) => treeFingerprint(dir, setup.io.fs, version), inFlight)
}

/**
 * The intent of a plan, stored before its first command, at once and into whatever is stored now,
 * the owner's Remove wish included; replaced by what the run settles (`afterRun`), so that it is
 * still there only when the worker was stopped in between.
 *   - `selfRemoved` (`again`: the plan takes the plugin out to put it in again), only for a tool in
 *     whose record the plugin was seen: nothing else could be misread later.
 *   - Qwen Code, every plan (a first install too): `inFlight`, with the fingerprint of the folder
 *     as it was, or `none`. No record of this version is then without a fingerprint, and a folder
 *     the stopped run left is never taken for one from before fingerprints.
 * Returns '' or why it could not be stored; then no command may run.
 */
function noteIntent(setup: AgentPluginSetup, id: AgentPluginAgentId, executable: string, again: boolean): string {
  try {
    const stored = load(setup)
    if (stored.problem) return scrubDetail(stored.problem, setup.io.home)
    const live = stored.state[id]
    const mark = again && live?.toolRecord && !live.selfRemoved ? { selfRemoved: true } : {}
    const print = live?.fingerprint
    const flight = id === 'qwen-code' && !live?.inFlight ? { inFlight: true, fingerprint: print === undefined ? NO_FINGERPRINT : print } : {}
    if (!Object.keys(mark).length && !Object.keys(flight).length) return ''
    // A row that only said "not found" or "off" says nothing of a plugin, and a start would replace it: the intent goes into a failed record, which every start keeps.
    const base: AgentPluginRecord = live && live.status !== 'not-found' && live.status !== 'off' ? live : { found: true, executable, status: 'failed', treeHash: '', pluginVersion: '', hasTools: false, detail: IN_FLIGHT, at: stamp(setup.io) }
    writeAgentPluginState(setup.stateDir, { ...stored.state, [id]: { ...base, ...mark, ...flight } }, setup.io.fs)
    return ''
  } catch (err: unknown) {
    return scrubDetail(`Mentat could not put on record what it is about to do (${errorText(err)}), so it ran nothing`, setup.io.home)
  }
}
/** What a record says that was written before a first install and never replaced. */
const IN_FLIGHT = 'An install of the plugin was started and has not finished.'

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
async function runInstall(setup: AgentPluginSetup, agent: AgentDef, executable: string, steps: readonly CommandStep[], prev: AgentPluginRecord | undefined, atStart: boolean): Promise<InstallRun> {
  const before = ownedRecord(setup, agent.id)
  const refused = (problem: string): InstallRun => ({ problem, ran: [], removed: false, fresh: false })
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
  if (!halted(setup) && (agent.id === 'qwen-code' || plan.some((step) => step.removal))) {
    const unstored = noteIntent(setup, agent.id, executable, plan.some((step) => step.removal))
    if (unstored) return refused(unstored)
  }
  const CHANGED = `the server mentat in ${agent.label}'s configuration was changed by another while Mentat was installing, so Mentat wrote nothing more`
  const host: PlanHost = { ...hostOf(setup), guard: (step, soFar) => (writesServer(step) && soFar.serverTouched && !written(false) ? sentence(CHANGED) : '') }
  const ran = await runPlan(host, agent, executable, plan)
  // A difference after the last command is one more read-back that refused.
  const done = !ran.problem && ran.serverTouched && !written(true) ? { ...ran, refused: true, problem: say(setup, CHANGED) } : ran
  // What a removal of this run took out stays known when the commands went well: the read-back may still find nothing there.
  if (!done.problem) return { problem: '', ran: done.ran, removed: done.removed, fresh: true }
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
  return { problem, ran: [...done.ran, ...undone.ran], removed, fresh: before.state === 'absent' || removed, ...(identity ? { identity } : {}) }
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
    ...(prev?.inFlight ? { inFlight: true } : {}),
    ...(selfRemoved || prev?.selfRemoved ? { selfRemoved: true } : {})
  }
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
  // And only an entry that is Mentat's own, by the test that stands before every command: another's server under the name is no sign that the plugin is wanted there.
  const own = (seen: ToolRecord): boolean => seen.state === 'present' && foreignProblem(setup, agent.id, seen, record.identity) === ''
  const done = keptSkillLink(setup.io.links, stableCopyDir(setup.stateDir), () => !record.hasTools || own(toolRecordOf(setup, agent.id)))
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
    /** The tools this run ran commands for: what they left is on record whatever was stored meanwhile. */
    const commanded = new Set<AgentPluginAgentId>()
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
        if (done.ran.length) commanded.add(agent.id)
        results.set(agent.id, afterRun(setup, agent.id, prev, decision.record, (detail) => ({ ...decision.record, detail }), done))
      }
    }
    // The commands took time: write only the agent tools this run looked at, over whatever is stored
    // now, and never over a Remove that was stored meanwhile.
    const stored = changeState(setup, (state) => {
      const next: AgentPluginState = { ...state }
      for (const [id, record] of results) {
        if (!state[id]?.removedByOwner || record.removedByOwner) next[id] = record
        // A Remove pressed while this run's commands ran, and still only a wish (`noteRemoveWish`), keeps its wish over what the commands left: the Remove that follows is judged by that, as after an Install. A Remove that has run stands as it is.
        else if (commanded.has(id) && state[id]?.detail === REMOVE_PENDING) next[id] = { ...record, detail: record.detail || REMOVE_PENDING, removedByOwner: true }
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
      const known = knownRecord(prev)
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
    const known = knownRecord(prev)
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
        const known = knownRecord(prev)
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
    // A tool whose record is its server entry and shows none gets no server command (for a Hermes that never ran it would be its first run, which sets up its whole runtime), and a link that is not there no step.
    const noServer = RECORD_ONLY_WITH_TOOLS.includes(id) && seen.state === 'absent'
    const steps = removeSteps(id).filter((step) => (step.link ? skillLinkThere(setup.io.links) : !foreign && !noServer))
    const unstored = id === 'qwen-code' && steps.length ? noteIntent(setup, id, executable, false) : ''
    const done = unstored ? { problem: unstored, ran: [] } : await runPlan(hostOf(setup), agent, executable, steps)
    ran.push(...done.ran)
    // Not told whose it is (a record or a manifest that cannot be read): nothing was removed, and the row says that it was not.
    // Qwen Code: an uninstall that reports success is not taken at its word, as an install is not.
    const stuck = id === 'qwen-code' && done.ran.length > 0 && !done.problem && toolRecordOf(setup, id).state !== 'absent' ? `${agent.command} reported success, but the extension is still there` : ''
    const problem = done.problem || stuck || (bar.unknown ? scrubDetail(foreign, setup.io.home) : '')
    const detail = problem ? `Not removed: ${problem}`.slice(0, MAX_DETAIL_CHARS) : foreign ? say(setup, foreign) : ''
    // The rule goes with the plugin, also when a command failed: the owner wants it out.
    // What was left there is still known for what it is: an Install pressed later goes by the same record.
    const left = (foreign || !done.ran.length) && known ? { ...(known.identity ? { identity: known.identity } : {}), ...(known.fingerprint ? { fingerprint: known.fingerprint } : {}), ...(known.inFlight ? { inFlight: true } : {}) } : {}
    // Qwen Code, after a removal that ran: the folder is gone, or it is the one on record, or it is one Mentat cannot stand behind. Never nothing: only a record from before fingerprints has none.
    const after = id === 'qwen-code' && done.ran.length ? qwenSettled({ started: true, problem: done.problem || stuck || 'gone', fresh: false }, known?.fingerprint, () => ({ problem: 'not installed' }), stillThere(setup, id)).fingerprint : undefined
    const print = after ? { fingerprint: after } : {}
    const outcome: AgentPluginRecord = { ...blank, found: true, executable, status: 'removed', detail, at, ...left, ...print }
    // A removal that failed keeps what is known of the plugin, but for a removal of Mentat's own once a command ran: the owner's Remove settles that.
    const kept = known && done.ran.length ? { ...known, selfRemoved: false, inFlight: false } : known
    // With `none` nothing on record describes what is there: the identity goes too.
    const unsure = after === NO_FINGERPRINT ? { identity: undefined } : {}
    const { identity: stays, ...failedRecord } = { ...failedWith(kept, outcome), ...print, ...unsure }
    const record = withoutHeadless(setup, id, problem ? { ...failedRecord, ...(stays ? { identity: stays } : {}) } : outcome)
    const stored = changeState(setup, (state) => ({ ...state, [id]: record }), id)
    return { state: stored.state, tree: currentTree(setup).tree, problem: '', stateProblem: stored.problem, ran }
  } catch (err: unknown) {
    return unforeseen(setup, err, ran)
  }
}

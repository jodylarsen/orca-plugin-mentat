/**
 * What stands before every act of the installer that removes or replaces something in an agent
 * tool: the one gate (`commandBar`), and the intent that goes on record first (`noteIntent`,
 * `noteIdentity`). Shared by the runner (`agent-plugins.ts`) and by the steps of the tools Mentat
 * runs no command of (`agent-plugins-placed.ts`).
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'
import { FOLDER_PRINT, type AgentPluginAgentId } from './agent-plugin-commands'
import { cursorBar, cursorReadBack, cursorSeenAt, cursorWanted, type Owned } from './agent-plugin-cursor'
import { FREE, NO_FINGERPRINT, qwenExtensionDir, qwenFolderBar, treeFingerprint, versionOf, type CommandBar } from './agent-plugin-fingerprint'
import { knownForeign } from './agent-plugin-ownership'
import { qwenLanded } from './agent-plugin-qwen-landed'
import type { ToolRecord } from './agent-plugin-records'
import { scrubDetail, stableCopyDir, type AgentPluginRecord } from './agent-plugin-state'
import { errorText, foreignProblem, load, ownershipFacts, stamp, toolRecordOf, writeAgentPluginState, type AgentPluginSetup } from './agent-plugins-setup'

/**
 * What is known of the plugin in a tool, which no start and no press replaces by a blank record:
 * every record but one that only says the tool was not found or installation is off. A record with
 * the intent of a run (`inFlight`) or a fingerprint, also `none`, is known whatever its status says,
 * and is a failed one then: a folder may be there that only that record tells from the owner's.
 */
export function knownRecord(prev: AgentPluginRecord | undefined): AgentPluginRecord | null {
  if (!prev) return null
  if (prev.status !== 'not-found' && prev.status !== 'off') return prev
  return prev.inFlight || prev.fingerprint !== undefined ? { ...prev, status: 'failed' } : null
}

/** The plugin's folder in the stable copy: what an install of any tool is made from. */
export const copyOf = (setup: AgentPluginSetup): string => path.join(stableCopyDir(setup.stateDir), AGENT_PLUGIN_NAME)

/** What Mentat places for Cursor, read from the copy now. Throws when the copy cannot be read whole. */
export const cursorWants = (setup: AgentPluginSetup) => (): ReadonlyMap<string, Buffer> => cursorWanted(copyOf(setup), setup.io.fs)

/** The folder a tool of `FOLDER_PRINT` has the plugin in, from its record; '' when that is unknown. */
export const folderOf = (id: AgentPluginAgentId, seen: Pick<ToolRecord, 'path'>): string => (id === 'cursor' ? seen.path : qwenExtensionDir(seen))

/** Whether the folder of a tool of `FOLDER_PRINT` still has a stored fingerprint, in the version it was made in. */
export const stillThere = (setup: AgentPluginSetup, id: AgentPluginAgentId) => (stored: string): boolean => treeFingerprint(folderOf(id, toolRecordOf(setup, id)), setup.io.fs, versionOf(stored)).hash === stored

/**
 * The one gate before every act that removes or replaces what is named `mentat` in a tool
 * (refresh, Reinstall, Remove): it is not Mentat's by its origin and server (`foreignProblem`), or,
 * for a tool whose thing is a whole folder (`FOLDER_PRINT`), the folder is no longer what Mentat's
 * own run left (`qwenFolderBar`, `cursorBar`). The allow rule does not go by this: it goes by the
 * server alone (`verdictNow`). opencode's entries are judged where they are edited, against the
 * very text that is replaced (`agent-plugin-opencode-edit.ts`).
 */
export function commandBar(setup: AgentPluginSetup, id: AgentPluginAgentId, seen: ToolRecord, prev: AgentPluginRecord | undefined): CommandBar {
  const foreign = foreignProblem(setup, id, seen, prev?.identity)
  // Known to be another's is no doubt, whatever else of the record cannot be read: only what Mentat cannot place is unknown.
  if (foreign) return { problem: foreign, unknown: !knownForeign(id, seen, { ...ownershipFacts(setup), stored: prev?.identity }) }
  if (!FOLDER_PRINT.includes(id)) return FREE
  const dir = folderOf(id, seen)
  const now = (version: 1 | 2) => treeFingerprint(dir, setup.io.fs, version)
  // A run that was started and never settled: what is there is compared with what that run leaves.
  if (id === 'cursor') return cursorBar(prev?.fingerprint, seen, now, prev?.inFlight ? { landed: () => cursorReadBack(dir, cursorWants(setup), setup.io.fs).problem } : undefined)
  return qwenFolderBar(prev?.fingerprint, seen, now, prev?.inFlight ? { landed: () => qwenLanded(dir, copyOf(setup), setup.io.fs) } : undefined)
}

/**
 * The gate for Cursor's plugin folder wherever it is now: at its place, or under the name a run
 * moved it to before deleting it (`setAside` in `agent-plugin-cursor.ts`). The same judgement as
 * `commandBar`, by the same record, about the folder at `at`, and with it the fingerprint by
 * which the folder is Mentat's: the one of the install on record while the folder has it, else
 * that of a folder that is, file for file, what an unfinished run places. Never a hash of
 * whatever is there.
 */
export const cursorOwns = (setup: AgentPluginSetup, prev: AgentPluginRecord | undefined) => (at: string): Owned => {
  const seen = cursorSeenAt(at, setup.io.fs)
  const problem = commandBar(setup, 'cursor', seen, prev).problem
  if (problem || seen.state === 'absent') return { problem }
  const stored = prev?.fingerprint
  if (stored !== undefined && stored !== NO_FINGERPRINT && treeFingerprint(at, setup.io.fs, versionOf(stored)).hash === stored) return { problem: '', fingerprint: stored }
  const back = cursorReadBack(at, cursorWants(setup), setup.io.fs)
  return back.fingerprint ? { problem: '', fingerprint: back.fingerprint } : { problem: `Mentat cannot tell whether the folder ${at} is its own (${back.problem})` }
}

/** What a record says that was written before a first install and never replaced. */
export const IN_FLIGHT = 'An install of the plugin was started and has not finished.'

/**
 * Puts an intent into the tool's stored record, at once and into whatever is stored now, the
 * owner's Remove wish included (so not `changeState`). A row that only said "not found" or "off"
 * says nothing of a plugin, and a start would replace it: the intent goes into a failed record,
 * which every start keeps. Returns '' or why it could not be stored; then nothing may be changed.
 */
function storeIntent(setup: AgentPluginSetup, id: AgentPluginAgentId, executable: string, intent: (live: AgentPluginRecord | undefined) => Partial<AgentPluginRecord>): string {
  try {
    const stored = load(setup)
    if (stored.problem) return scrubDetail(stored.problem, setup.io.home)
    const live = stored.state[id]
    const more = intent(live)
    if (!Object.keys(more).length) return ''
    const base: AgentPluginRecord = live && live.status !== 'not-found' && live.status !== 'off' ? live : { found: true, executable, status: 'failed', treeHash: '', pluginVersion: '', hasTools: false, detail: IN_FLIGHT, at: stamp(setup.io) }
    writeAgentPluginState(setup.stateDir, { ...stored.state, [id]: { ...base, ...more } }, setup.io.fs)
    return ''
  } catch (err: unknown) {
    return scrubDetail(`Mentat could not put on record what it is about to do (${errorText(err)}), so it changed nothing`, setup.io.home)
  }
}

/**
 * The intent of a plan, stored before its first act; replaced by what the run settles
 * (`afterRun`), so that it is still there only when the worker was stopped in between.
 *   - `selfRemoved` (`again`: the plan takes the plugin out to put it in again), only for a tool in
 *     whose record the plugin was seen: nothing else could be misread later.
 *   - a tool of `FOLDER_PRINT`, every plan (a first install too): `inFlight`, with the fingerprint
 *     of the folder as it was, or `none`. No record of this version is then without a fingerprint
 *     once a run of Mentat's may have put a folder there, and a folder the stopped run left is
 *     never taken for one from before fingerprints, or for one Mentat never placed.
 */
export function noteIntent(setup: AgentPluginSetup, id: AgentPluginAgentId, executable: string, again: boolean): string {
  return storeIntent(setup, id, executable, (live) => {
    const mark = again && live?.toolRecord && !live.selfRemoved ? { selfRemoved: true } : {}
    const print = live?.fingerprint
    const flight = FOLDER_PRINT.includes(id) && !live?.inFlight ? { inFlight: true, fingerprint: print === undefined ? NO_FINGERPRINT : print } : {}
    return { ...mark, ...flight }
  })
}

/**
 * opencode: what may be Mentat's in the configuration file from now on (`identity`: what was its
 * own before and what it is about to write), stored before the file is written, so that an entry
 * of a run that was stopped behind its write is still known for Mentat's.
 */
export const noteIdentity = (setup: AgentPluginSetup, id: AgentPluginAgentId, executable: string, identity: readonly string[]): string => storeIntent(setup, id, executable, () => ({ identity: [...identity] }))

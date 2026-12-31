/**
 * The steps of the tools Mentat runs no command of (`isPlaced`): Cursor gets a copy of the
 * plugin's folder in its local plugins (`agent-plugin-cursor.ts`), opencode Mentat's two entries
 * in its configuration file (`agent-plugin-opencode.ts`). The runner (`agent-plugins.ts`) reaches
 * them as the place step of a plan, behind the same gate and with the same record as a command.
 * Never throws.
 */
import { agentDef, type PlacedAgentId } from './agent-plugin-commands'
import * as path from 'node:path'
import { cursorLeftText, cursorPut, cursorRemove, cursorTold, type CursorHow } from './agent-plugin-cursor'
import { cursorLedger } from './agent-plugin-cursor-staging'
import { opencodeOwn, opencodePut, opencodeRemove } from './agent-plugin-opencode'
import type { PlaceResult } from './agent-plugin-run'
import { scrubDetail, type AgentPluginRecord } from './agent-plugin-state'
import { cursorOwns, cursorWants, noteIdentity } from './agent-plugins-gate'
import { errorText, load, opencodeIoOf, opencodeWantOf, toolRecordOf, type AgentPluginSetup } from './agent-plugins-setup'

/** What the owner is told when Mentat does not edit opencode's file. What to add is too long for a row's line, and is shown by the row itself (`opencodeByHand`, the view's `byHand`). */
const BY_HAND = "Mentat's entries can be added by hand: the row shows what to add"

function cursorStep(setup: AgentPluginSetup, what: 'put' | 'remove', prev: AgentPluginRecord | undefined): PlaceResult {
  // Where the folder is, as the gate saw it: the same read.
  const dir = toolRecordOf(setup, 'cursor').path
  const how: CursorHow = { owns: cursorOwns(setup, prev), ledger: cursorLedger(setup.stateDir, setup.io.fs) }
  let wanted: ReadonlyMap<string, Buffer> | null = null
  let unread = ''
  try {
    wanted = cursorWants(setup)()
  } catch (err: unknown) {
    unread = errorText(err)
  }
  // A Remove needs no copy: without one, a folder an earlier run was still building is left and named, not deleted.
  if (what === 'remove') return cursorRemove(dir, setup.io.fs, how, wanted)
  if (!wanted) return { problem: `the copy of the plugin cannot be read whole (${unread}), so nothing was placed for Cursor`, acted: false }
  return cursorPut(dir, wanted, setup.io.fs, how)
}

function opencodeStep(setup: AgentPluginSetup, what: 'put' | 'remove', executable: string, atStart: { hadTools: boolean } | undefined): PlaceResult {
  const io = opencodeIoOf(setup)
  if (typeof io === 'string') return { problem: io, acted: false }
  const want = opencodeWantOf(setup)
  const own = opencodeOwn(load(setup).state.opencode?.identity, want)
  if (what === 'remove') return opencodeRemove(io, own)
  return opencodePut(io, want, own, { intent: (identity) => noteIdentity(setup, 'opencode', executable, identity), byHand: BY_HAND, ...(atStart ? { atStart } : {}) })
}

/** The name every folder begins with that Mentat makes beside Cursor's plugin. */
const BESIDE = '.mentat.tmp-'

/**
 * Called once Cursor's row is stored with `detail`: the folders Mentat left to the owner that the
 * row names come off Mentat's record of them (`cursorTold`). Until then every run names them
 * again, so a worker that stops between leaving a folder and storing the row loses no word of
 * it. Never throws.
 */
export function cursorRowStored(setup: AgentPluginSetup, detail: string | undefined): void {
  if (!detail?.includes(BESIDE)) return
  try {
    cursorTold(cursorLedger(setup.stateDir, setup.io.fs), detail)
  } catch {
    // The record of those folders is looked at again by the next run.
  }
}

/**
 * Cursor's record as it is stored, with every folder Mentat left beside the plugin's place that
 * its line does not name yet, in front of what the line says: a run whose step did not get as far
 * as its record of those folders (the gate refused, nothing was due) tells the owner all the
 * same. A record of those folders that cannot be used adds nothing here; the step says so.
 */
export function withCursorLeft(setup: AgentPluginSetup, record: AgentPluginRecord): AgentPluginRecord {
  try {
    const unnamed = cursorLedger(setup.stateDir, setup.io.fs).read().filter((one) => one.kind === 'left' && !record.detail.includes(one.name))
    if (!unnamed.length) return record
    const text = cursorLeftText(unnamed.map((one) => path.join(one.dir, one.name)))
    return { ...record, detail: scrubDetail(record.detail ? `${text} ${record.detail}` : text, setup.io.home) }
  } catch {
    return record
  }
}

/**
 * One place step. `prev`: the record the gate judges by, once more right before anything of the
 * tool is removed or replaced, and for Cursor's folder again once it is moved out of its place.
 * What the step did before it threw is not known, so that counts as tried. `atStart`: the run is
 * a start of Mentat's and no press of the owner's, which opencode's step goes by (`OpencodePutHow`).
 */
export function placeAct(setup: AgentPluginSetup, id: PlacedAgentId, what: 'put' | 'remove', executable: string, prev: AgentPluginRecord | undefined, atStart = false): PlaceResult {
  try {
    return id === 'cursor' ? cursorStep(setup, what, prev) : opencodeStep(setup, what, executable, atStart ? { hadTools: prev?.hasTools === true } : undefined)
  } catch (err: unknown) {
    return { problem: `${agentDef(id).label}: ${errorText(err)}`, acted: true }
  }
}

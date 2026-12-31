/**
 * The plugin in Cursor (the `cursor-agent` CLI). Cursor has no command that installs a plugin from
 * a folder: it loads every folder under `~/.cursor/plugins/local`, and takes a link there only
 * when it leads to a place inside that folder, so a link to Mentat's stable copy is not loaded
 * (cursor-agent 2026.12.29, `docs/agent-plugins.md`). Mentat therefore places a copy by content:
 * `~/.cursor/plugins/local/mentat`, the plugin's folder of the stable copy without its `hooks`
 * (written for Claude Code's hook input, and Cursor would run them).
 *
 * That folder is among the owner's own plugins, so Mentat stands behind it as behind Qwen Code's
 * installed extension, by a fingerprint of the whole of it (`agent-plugin-fingerprint.ts`): it is
 * replaced or removed only while it still is what Mentat's own run left, and a folder of that name
 * Mentat never placed, a link or a file is the owner's and stays.
 *
 * A new folder is built whole beside the place under a name Cursor does not load (it skips names
 * that start with a dot) and takes the place by a rename, so Cursor never reads half a plugin and a
 * run that stops leaves the old folder, the new one, or nothing. No Cursor command is run.
 */
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME, type TreeFs } from './agent-plugin-copy'
import { folderBar, treeEntries, treeFingerprint, type CommandBar, type Fingerprint, type FingerprintFs, type FingerprintVersion, type FolderWords, type ReadBack } from './agent-plugin-fingerprint'
import type { ToolRecord, ToolRecordPlace } from './agent-plugin-records'
import type { PlaceResult } from './agent-plugin-run'

/** The folder of the plugin Cursor would run as hooks, left out of what is placed. */
const LEFT_OUT = 'hooks'
const FILE_MODE = 0o600
/** What a run of Mentat's builds or sets aside beside the place: a name of its own with a random part, which Cursor does not load. */
const OWN_TMP = /^\.mentat\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.old|\.w)?$/
/** Such a folder older than this belongs to a run that is over. */
const STALE_TMP_MS = 60 * 60 * 1000

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Where Mentat places the plugin for Cursor; '' when the home folder is no absolute path. */
export function cursorPluginDir(place: ToolRecordPlace): string {
  const p = place.pathApi ?? path
  return place.home && p.isAbsolute(place.home) ? p.join(place.home, '.cursor', 'plugins', 'local', AGENT_PLUGIN_NAME) : ''
}

/**
 * What is at the plugin's place: nothing (`absent`), a folder (`present`; whose it is the gate
 * says), or something that is no folder, which is known not to be Mentat's (`noRecord`).
 */
export function cursorRecord(place: ToolRecordPlace, tfs: Pick<TreeFs, 'kind'>): ToolRecord {
  const dir = cursorPluginDir(place)
  if (!dir) return { state: 'unreadable', path: '', reason: 'the home folder is not an absolute path' }
  try {
    const kind = tfs.kind(dir)
    if (kind === 'missing') return { state: 'absent', path: dir }
    return kind === 'dir' ? { state: 'present', path: dir } : { state: 'unreadable', path: dir, reason: 'it is a link or a file, not a folder', noRecord: true }
  } catch (err: unknown) {
    return { state: 'unreadable', path: dir, reason: errorText(err) }
  }
}

/**
 * What Mentat places: every folder (`d:<name>`) and file (`f:<name>`, with its bytes) of the
 * plugin's folder in the stable copy, without `hooks`. Throws when the copy cannot be read whole.
 */
export function cursorWanted(copyDir: string, tfs: FingerprintFs): Map<string, Buffer> {
  const inHooks = (key: string): boolean => key.slice(2) === LEFT_OUT || key.slice(2).startsWith(`${LEFT_OUT}/`)
  return new Map([...treeEntries(copyDir, tfs)].filter(([key]) => !inHooks(key)))
}

/** '' when `there` holds exactly the names and bytes of `wanted`, else the first difference. Permission bits are not compared. */
function differs(there: ReadonlyMap<string, Buffer>, wanted: ReadonlyMap<string, Buffer>): string {
  for (const key of wanted.keys()) if (!there.has(key)) return `${key.slice(2)} is missing`
  for (const [key, data] of there) {
    const own = wanted.get(key)
    if (own === undefined) return `${key.slice(2)} is not in what Mentat places`
    if (!own.equals(data)) return `${key.slice(2)} is not as Mentat places it`
  }
  return ''
}

/**
 * Whether the folder is, file for file, what Mentat places (`wanted`, read when asked), looked at
 * between two fingerprints of it that both exist and agree: its fingerprint then, else why not.
 * Used after a run placed it, and for the folder of a run that was stopped. Never throws.
 */
export function cursorReadBack(dir: string, wanted: () => ReadonlyMap<string, Buffer>, tfs: FingerprintFs): ReadBack {
  try {
    const before = treeFingerprint(dir, tfs)
    if (before.hash === undefined) return { problem: before.problem }
    const why = differs(treeEntries(dir, tfs), wanted())
    if (why) return { problem: why }
    const after = treeFingerprint(dir, tfs)
    if (after.hash !== before.hash) return { problem: after.problem ?? 'it changed while Mentat compared it' }
    return { problem: '', fingerprint: after.hash }
  } catch (err: unknown) {
    return { problem: `it cannot be compared with what Mentat places (${errorText(err)})` }
  }
}

const YOURSELF = 'delete or keep it yourself, then press Install to have this Mentat\'s plugin there'
const NOT_MENTATS = `a folder named mentat is in Cursor's local plugins that is not Mentat's, so Mentat left it as it is; ${YOURSELF}`
const CURSOR_WORDS: FolderWords = {
  changed: `the plugin folder in Cursor's local plugins was changed since Mentat placed it, so Mentat left it as it is; ${YOURSELF}`,
  cannotTell: (why) => `Mentat cannot tell whether the plugin folder in Cursor's local plugins is still what Mentat placed (${why}), so it left it as it is; ${YOURSELF}`,
  unfinished: "a run of Mentat's that placed the folder",
  // No fingerprint on record: Mentat never placed a folder there.
  noPrint: () => ({ problem: NOT_MENTATS, unknown: false })
}

/**
 * Whether Mentat may replace or remove what is at the plugin's place (`folderBar`, in Cursor's
 * words): nothing there, or the folder its own run left. A link or a file under the name is known
 * not to be Mentat's, whatever is on record; a place that cannot be looked at is not known.
 */
export function cursorBar(stored: string | undefined, seen: ToolRecord, now: (version: FingerprintVersion) => Fingerprint, inFlight?: { landed: () => string }): CommandBar {
  if (seen.state === 'unreadable') {
    if (seen.noRecord) return { problem: `what is named mentat in Cursor's local plugins is not a folder (a link or a file) and not Mentat's, so Mentat left it as it is; ${YOURSELF}`, unknown: false }
    return { problem: CURSOR_WORDS.cannotTell(seen.reason ?? 'it cannot be looked at'), unknown: true }
  }
  return folderBar(CURSOR_WORDS, stored, seen, now, inFlight)
}

/** Removes what earlier runs of Mentat's left beside the place, once it is old. Nothing else there is touched. */
function clearOldTmp(local: string, tfs: TreeFs): void {
  if (tfs.kind(local) !== 'dir') return
  for (const entry of tfs.list(local)) {
    const target = path.join(local, entry.name)
    if (OWN_TMP.test(entry.name) && (tfs.ageMs(target) ?? 0) > STALE_TMP_MS) tfs.remove(target)
  }
}

const gone = (tfs: TreeFs, target: string): void => {
  try {
    if (tfs.kind(target) !== 'missing') tfs.remove(target)
  } catch {
    // What is left has a name of Mentat's own and is cleared by a later run.
  }
}

/** The new folder takes the place: what is there is set aside first, and put back when the new one cannot be moved in. */
function swapIn(dir: string, built: string, aside: string, tfs: TreeFs): PlaceResult {
  const wasThere = tfs.kind(dir) !== 'missing'
  try {
    if (wasThere) tfs.rename(dir, aside)
  } catch (err: unknown) {
    return { problem: `the plugin folder ${dir} could not be replaced (${errorText(err)})`, acted: true }
  }
  try {
    tfs.rename(built, dir)
  } catch (err: unknown) {
    const why = `the new plugin folder could not be moved to ${dir} (${errorText(err)})`
    if (!wasThere) return { problem: why, acted: true }
    try {
      tfs.rename(aside, dir)
      return { problem: `${why}; the folder that was there is back`, acted: true }
    } catch (back: unknown) {
      return { problem: `${why}, and the folder that was there could not be put back (${errorText(back)}): it is ${aside}`, acted: true, removed: true }
    }
  }
  gone(tfs, aside)
  return { problem: '', acted: true }
}

/**
 * Puts a folder with exactly `wanted` at `dir`. `check`: the gate, asked once more right before
 * what is there is touched ('' to go on); with an answer nothing is changed. Never throws.
 */
export function cursorPut(dir: string, wanted: ReadonlyMap<string, Buffer>, tfs: TreeFs, check: () => string): PlaceResult {
  if (!dir) return { problem: 'where Cursor keeps its local plugins is unknown', acted: false }
  const names = [...wanted.keys()].filter((key) => key.startsWith('f:')).sort()
  if (!names.length) return { problem: 'the copy of the plugin holds no file, so nothing was placed for Cursor', acted: false }
  const local = path.dirname(dir)
  const built = path.join(local, `.mentat.tmp-${randomUUID()}`)
  const work = `${built}.w`
  try {
    try {
      clearOldTmp(local, tfs)
      for (const key of names) tfs.write(path.join(built, ...key.slice(2).split('/')), wanted.get(key)!, { tmpDir: work, mode: FILE_MODE })
      gone(tfs, work)
      const whole = cursorReadBack(built, () => wanted, tfs)
      if (whole.problem) return { problem: `the new plugin folder for Cursor could not be built (${whole.problem})`, acted: false }
    } catch (err: unknown) {
      return { problem: `the new plugin folder for Cursor could not be built (${errorText(err)})`, acted: false }
    }
    let why: string
    try {
      why = check()
    } catch (err: unknown) {
      why = `Mentat could not make sure that what is at ${dir} is its own (${errorText(err)})`
    }
    if (why) return { problem: why, acted: false }
    try {
      return swapIn(dir, built, `${built}.old`, tfs)
    } catch (err: unknown) {
      return { problem: `the plugin folder ${dir} could not be replaced (${errorText(err)})`, acted: true }
    }
  } finally {
    gone(tfs, work)
    gone(tfs, built)
  }
}

/** Removes the folder at `dir`. `check`: the gate, asked right before ('' to go on). Never throws. */
export function cursorRemove(dir: string, tfs: TreeFs, check: () => string): PlaceResult {
  if (!dir) return { problem: 'where Cursor keeps its local plugins is unknown', acted: false }
  try {
    const why = check()
    if (why) return { problem: why, acted: false }
    if (tfs.kind(dir) === 'missing') return { problem: '', acted: true }
  } catch (err: unknown) {
    return { problem: `Mentat could not make sure that what is at ${dir} is its own (${errorText(err)})`, acted: false }
  }
  try {
    tfs.remove(dir)
    if (tfs.kind(dir) !== 'missing') return { problem: `the plugin folder ${dir} is still there`, acted: true }
    return { problem: '', acted: true, removed: true }
  } catch (err: unknown) {
    return { problem: `the plugin folder ${dir} could not be removed (${errorText(err)})`, acted: true }
  }
}

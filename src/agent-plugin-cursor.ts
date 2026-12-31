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
 *
 * Nothing is deleted where the owner's programs can reach it by the name they know. What is at the
 * place is first moved, in one step, to a name of this run's own (`setAside`), judged there by
 * the gate, against what Mentat's record says is its own, and deleted only then: a file saved
 * into the folder up to the move is seen, and the folder goes back to its place, or stays under
 * the name it was moved to when the place is taken, and the owner is told where it is. A folder
 * that was moved and not yet judged is on the record as that, and no run ever deletes it. The folders Mentat makes beside the place are its own by its record of them
 * (`agent-plugin-cursor-staging.ts`) and by what is in them, never by their name or their age.
 * What is left: between the last comparison of a folder under a name of this run's own and its
 * deletion nothing is compared again; a program that holds the folder open, or reads the
 * directory to find the new name, could still save into it there.
 */
import * as path from 'node:path'
import { AGENT_PLUGIN_NAME, type TreeFs } from './agent-plugin-copy'
import { asideNameOf, newStagingName, type CursorLedger, type StagedFolder } from './agent-plugin-cursor-staging'
import { folderBar, treeEntries, treeFingerprint, versionOf, type CommandBar, type Fingerprint, type FingerprintFs, type FingerprintVersion, type FolderWords, type ReadBack } from './agent-plugin-fingerprint'
import type { ToolRecord, ToolRecordPlace } from './agent-plugin-records'
import type { PlaceResult } from './agent-plugin-run'

/** The folder of the plugin Cursor would run as hooks, left out of what is placed. */
const LEFT_OUT = 'hooks'
const FILE_MODE = 0o600

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
/**
 * An error in a word where it has one: its code (`EPERM`), else its text. The text of a failed
 * move names both paths in full, and the row's line is cut at a length: what the owner must read
 * there is where a folder is, not the error's wording.
 */
function shortError(err: unknown): string {
  const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : errorText(err)
}
/** Where the folder is that was in the plugin's place and could not go back. It begins the problem, so that no cut of the row's line takes it. */
const stranded = (at: string): string => `what was in the plugin's place is now ${at}, where Mentat leaves it`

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
  return cursorSeenAt(dir, tfs)
}

/** The same look at any path: the plugin's place, or the name a run moved the folder to. */
export function cursorSeenAt(dir: string, tfs: Pick<TreeFs, 'kind'>): ToolRecord {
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

/** What the gate says of a folder. */
export interface Owned {
  /** '' when the folder is Mentat's own to replace or remove (or nothing is there), else why not. */
  problem: string
  /** The fingerprint by which it is Mentat's: the one of the install on record, or of what an unfinished run places. None when nothing is there. */
  fingerprint?: string
}

/** How a put or a Remove stands behind what it deletes. */
export interface CursorHow {
  /** The gate for the folder at `at`: the plugin's place, or the name a run moved it to. */
  owns(at: string): Owned
  /** Mentat's record of the folders it makes beside the place. */
  ledger: CursorLedger
}

/** One run's view of Cursor's local plugins folder. */
interface Local {
  dir: string
  tfs: TreeFs
  ledger: CursorLedger
}
const NOT_FORGOTTEN = '; Mentat could not take it off its record'
const NOT_NOTED = '; Mentat could not put that on its record'

const sameFolder = (a: StagedFolder, b: Pick<StagedFolder, 'dir' | 'name'>): boolean => a.dir === b.dir && a.name === b.name

/** Puts a folder on Mentat's record, before it is made or moved to, or again with what is known of it now. Throws when the record cannot be used. */
function remember(local: Local, entry: Omit<StagedFolder, 'dir'>): void {
  const whole = { ...entry, dir: local.dir }
  local.ledger.write([...local.ledger.read().filter((one) => !sameFolder(one, whole)), whole])
}

/** Takes a folder off Mentat's record: it is gone, or it is the owner's from now on. '' or what to add to what the owner is told. */
function forget(local: Local, name: string): string {
  try {
    const all = local.ledger.read()
    const rest = all.filter((one) => !sameFolder(one, { dir: local.dir, name }))
    if (rest.length !== all.length) local.ledger.write(rest)
    return ''
  } catch {
    return NOT_FORGOTTEN
  }
}

/**
 * Puts on the record that a folder stays where it is and is the owner's from now on (`left`): no
 * run deletes it, and every run names it, until the row that names it is stored (`cursorTold`).
 * The words of the run that left it may never be stored: the worker can stop first. '' or what
 * to add to what the owner is told; then the folder is on the record as it was, which a later
 * run goes by.
 */
function leave(local: Local, name: string): string {
  try {
    remember(local, { name, kind: 'left' })
    return ''
  } catch {
    return NOT_NOTED
  }
}

/**
 * Takes off the record the folders that were left to the owner and that `text` names: `text` is
 * the line of the owner's row as it is stored now. A folder the line does not name (the line is
 * cut at a length) stays on the record, and the next run names it. Never throws.
 */
export function cursorTold(ledger: CursorLedger, text: string): void {
  try {
    const all = ledger.read()
    const rest = all.filter((one) => one.kind !== 'left' || !text.includes(one.name))
    if (rest.length !== all.length) ledger.write(rest)
  } catch {
    // The record cannot be used: nothing is placed or removed by it either, and the row says so.
  }
}

/**
 * Whether a folder on Mentat's record may be deleted, by the state of its record
 * (`docs/agent-plugins.md`, "The record of folders beside Cursor's plugin"):
 *   - with a fingerprint (a folder that was built and compared, or one that was moved and then
 *     found to be Mentat's by the gate): while it still has that fingerprint;
 *   - a folder a copy was being built in, without one: while it holds nothing but files Mentat
 *     places (`wanted`), each with its bytes;
 *   - a folder that was moved out of the plugin's place and never verified: never. What the gate
 *     saw before the move says nothing of what was moved;
 *   - a folder that was left to the owner (`left`): never, whatever it holds.
 */
function isAsRecorded(entry: Omit<StagedFolder, 'dir'>, at: string, tfs: TreeFs, wanted: ReadonlyMap<string, Buffer> | null): boolean {
  if (entry.kind === 'left') return false
  if (entry.fingerprint) return treeFingerprint(at, tfs, versionOf(entry.fingerprint)).hash === entry.fingerprint
  if (entry.kind !== 'staging' || !wanted) return false
  try {
    for (const [key, data] of treeEntries(at, tfs)) if (!wanted.get(key)?.equals(data)) return false
    return true
  } catch {
    return false
  }
}

/**
 * Deletes a folder on Mentat's record when its record allows that (`isAsRecorded`), and takes it
 * off the record. A folder that stays is the owner's from then on, and is on the record as left
 * (`leave`). Returns '' when no folder is left, else why it was kept. Never throws.
 */
function discard(local: Local, entry: Omit<StagedFolder, 'dir'>, wanted: ReadonlyMap<string, Buffer> | null): string {
  const at = path.join(local.dir, entry.name)
  let kept: string
  try {
    if (local.tfs.kind(at) === 'missing') kept = ''
    else if (local.tfs.kind(at) !== 'dir' || !isAsRecorded(entry, at, local.tfs, wanted)) kept = 'it is not known to be as Mentat left it'
    else {
      local.tfs.remove(at)
      kept = local.tfs.kind(at) === 'missing' ? '' : 'it could not be deleted'
    }
  } catch (err: unknown) {
    kept = shortError(err)
  }
  if (!kept) {
    forget(local, entry.name)
    return ''
  }
  // One that is on the record as left already stays as it is there.
  return entry.kind === 'left' ? kept : `${kept}${leave(local, entry.name)}`
}

/**
 * Clears what earlier runs left beside the place: only folders Mentat's record names, each only
 * as the state of its record allows. Returns the folders that were left where they are, for the
 * owner to be told. `wanted`: what Mentat places now, by which a folder that was being built is
 * known; null when that cannot be read, and such a folder is then left. Throws when the record
 * cannot be used.
 */
function clearStaged(local: Local, wanted: ReadonlyMap<string, Buffer> | null): string[] {
  return local.ledger.read().flatMap((entry) => (entry.dir === local.dir && discard(local, entry, wanted) ? [path.join(local.dir, entry.name)] : []))
}

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * A result that also says `text`, a whole sentence about a folder that was left: as its note when
 * it went well, else with its problem. Where a folder is comes first, since the row's line is cut
 * at a length: in front of the problem, but behind one that itself begins with where the folder
 * is that was in the plugin's place (`removed`), which may hold the owner's files.
 */
function alsoSaying(result: PlaceResult, text: string): PlaceResult {
  if (!result.problem) return { ...result, note: [result.note, text].filter(Boolean).join(' ') }
  return { ...result, problem: result.removed ? `${result.problem}. ${text}` : `${text} ${upperFirst(result.problem)}` }
}

/** What the owner is told of folders earlier runs left beside the plugin's place, each by its whole path. */
export const cursorLeftText = (left: readonly string[]): string =>
  `${left.join(' and ')} in Cursor's local plugins is left from an earlier run of Mentat's, and Mentat cannot tell that nothing but its own is in there, so it did not delete it: look into it and delete it yourself.`

/** What a put or a Remove says when it left folders of earlier runs. */
function withLeft(result: PlaceResult, left: readonly string[]): PlaceResult {
  return left.length ? alsoSaying(result, cursorLeftText(left)) : result
}

const ask = (how: CursorHow, at: string): Owned => {
  try {
    return how.owns(at)
  } catch (err: unknown) {
    return { problem: `Mentat could not make sure that what is at ${at} is its own (${errorText(err)})` }
  }
}

/** A folder that was moved from the plugin's place to a name of this run's own, and is Mentat's there by `fingerprint`. */
interface Aside {
  name: string
  at: string
  fingerprint: string
}

/**
 * Moves the folder at the plugin's place to a name of this run's own, in one step, and asks the
 * gate there whether what was moved is Mentat's own. Its name goes on the record first, as moved
 * and not verified: nothing the gate saw before the move stands for the folder that was moved,
 * so a run that stops here leaves a folder no later run deletes. Only the gate's answer for the
 * moved folder, with the fingerprint by which it is Mentat's, makes it one that may be deleted.
 * When the answer is no, it goes back to its place and its name comes off the record, in that
 * order; when the place is taken by then, it stays under the name it has, and the result says
 * where. Returns the folder set aside, or why there is none.
 */
function setAside(local: Local, dir: string, name: string, how: CursorHow): Aside | PlaceResult {
  const first = ask(how, dir)
  if (first.problem) return { problem: first.problem, acted: false }
  const at = path.join(local.dir, name)
  try {
    remember(local, { name, kind: 'aside' })
  } catch (err: unknown) {
    return { problem: `${errorText(err)}, so Mentat left the plugin folder ${dir} as it is`, acted: false }
  }
  try {
    local.tfs.rename(dir, at)
  } catch (err: unknown) {
    forget(local, name)
    return { problem: `the plugin folder ${dir} could not be moved out of its place (${shortError(err)})`, acted: true }
  }
  const moved = ask(how, at)
  const why = moved.problem || (moved.fingerprint ? '' : CURSOR_WORDS.cannotTell(`nothing is at ${at}, where Mentat moved it`))
  if (!why && moved.fingerprint) {
    try {
      remember(local, { name, kind: 'aside', fingerprint: moved.fingerprint })
    } catch {
      // On the record it stays moved and not verified, which a later run leaves alone. This run knows it.
    }
    return { name, at, fingerprint: moved.fingerprint }
  }
  // Not known to be Mentat's as it was moved: it is never deleted, by this run or a later one.
  // It goes back first and comes off the record after that: a run that stops in between leaves a
  // name on the record, which a later run tells the owner or finds gone, and never a folder that nothing names.
  try {
    local.tfs.rename(at, dir)
  } catch (err: unknown) {
    const left = leave(local, name)
    return { problem: `${stranded(at)}${left}: ${why}; it could not be put back at ${dir} (${shortError(err)})`, acted: true, removed: true }
  }
  forget(local, name)
  return { problem: why, acted: false }
}

/** The new folder takes the place: what is there is set aside first, put back when the new one cannot be moved in, and deleted only as the folder that was set aside. */
function swapIn(local: Local, dir: string, staging: string, how: CursorHow): PlaceResult {
  let aside: Aside | null = null
  if (local.tfs.kind(dir) === 'missing') {
    const free = ask(how, dir)
    if (free.problem) return { problem: free.problem, acted: false }
  } else {
    const out = setAside(local, dir, asideNameOf(staging), how)
    if ('problem' in out) return out
    aside = out
  }
  try {
    local.tfs.rename(path.join(local.dir, staging), dir)
  } catch (err: unknown) {
    const why = `the new plugin folder could not be moved to ${dir} (${shortError(err)})`
    return aside ? putBack(local, dir, aside, why) : { problem: why, acted: true }
  }
  if (!aside) return { problem: '', acted: true }
  const kept = discard(local, { name: aside.name, kind: 'aside', fingerprint: aside.fingerprint }, null)
  return { problem: '', acted: true, ...(kept ? { note: `The plugin folder that was there before is now ${aside.at} and was not deleted (${kept}): delete it yourself.` } : {}) }
}

function putBack(local: Local, dir: string, aside: Aside, why: string): PlaceResult {
  try {
    local.tfs.rename(aside.at, dir)
  } catch (back: unknown) {
    const left = leave(local, aside.name)
    return { problem: `${stranded(aside.at)}${left}: ${why}, and the folder that was there could not be put back (${shortError(back)})`, acted: true, removed: true }
  }
  forget(local, aside.name)
  return { problem: `${why}; the folder that was there is back`, acted: true }
}

/** The folders of `wanted` that hold no file, at any depth: the ones no write of a file makes. */
function bareFolders(wanted: ReadonlyMap<string, Buffer>, names: readonly string[]): string[] {
  const holdsFile = (folder: string): boolean => names.some((key) => key.slice(2).startsWith(`${folder}/`))
  return [...wanted.keys()].filter((key) => key.startsWith('d:') && !holdsFile(key.slice(2))).sort()
}

/** Builds the new folder under `staging`, every folder of `wanted` (one that holds nothing too) and every file, and compares it with `wanted`: its fingerprint, or why there is none. */
function build(local: Local, staging: string, wanted: ReadonlyMap<string, Buffer>, names: readonly string[]): ReadBack {
  const built = path.join(local.dir, staging)
  const under = (key: string): string => path.join(built, ...key.slice(2).split('/'))
  try {
    // The temporary file of each write is made in the folder itself: nothing else is made beside the place.
    for (const key of names) local.tfs.write(under(key), wanted.get(key)!, { tmpDir: built, mode: FILE_MODE })
    for (const key of bareFolders(wanted, names)) {
      if (!local.tfs.makeFolder) return { problem: `this Mentat cannot make the folder ${key.slice(2)}, which holds no file` }
      local.tfs.makeFolder(under(key))
    }
    return cursorReadBack(built, () => wanted, local.tfs)
  } catch (err: unknown) {
    return { problem: errorText(err) }
  }
}

/** Builds the new folder and moves it in. Returns what came of it, and the folder's entry on the record as it is by then. Never throws. */
function placeNew(local: Local, dir: string, entry: Omit<StagedFolder, 'dir'>, wanted: ReadonlyMap<string, Buffer>, names: readonly string[], how: CursorHow): [PlaceResult, Omit<StagedFolder, 'dir'>] {
  const whole = build(local, entry.name, wanted, names)
  if (whole.fingerprint === undefined) return [{ problem: `the new plugin folder for Cursor could not be built (${whole.problem})`, acted: false }, entry]
  const built = { ...entry, fingerprint: whole.fingerprint }
  try {
    remember(local, built)
  } catch (err: unknown) {
    return [{ problem: `${errorText(err)}, so nothing was placed for Cursor`, acted: false }, built]
  }
  try {
    return [swapIn(local, dir, entry.name, how), built]
  } catch (err: unknown) {
    return [{ problem: `the plugin folder ${dir} could not be replaced (${errorText(err)})`, acted: true }, built]
  }
}

/**
 * The new folder: on the record, built, compared, moved in; what is left of its own building is
 * cleared. A folder that cannot be cleared comes off the record all the same, and is the owner's
 * from then on: the result says where it is, since no later run will.
 */
function putNew(local: Local, dir: string, wanted: ReadonlyMap<string, Buffer>, names: readonly string[], how: CursorHow): PlaceResult {
  const staging = newStagingName()
  const first: Omit<StagedFolder, 'dir'> = { name: staging, kind: 'staging' }
  try {
    remember(local, first)
  } catch (err: unknown) {
    return { problem: `${errorText(err)}, so nothing was placed for Cursor`, acted: false }
  }
  const [result, entry] = placeNew(local, dir, first, wanted, names, how)
  // Moved in, it is gone from here; else it is deleted as what this run built, or left.
  const kept = discard(local, entry, wanted)
  return kept ? alsoSaying(result, `Mentat built the new plugin folder in ${path.join(local.dir, staging)} and could not delete it (${kept}): delete it yourself.`) : result
}

/**
 * Puts a folder with exactly `wanted` at `dir`. `how.owns`: the gate, asked right before what is
 * there is moved, and again for the folder as it was moved; with an answer nothing is replaced.
 * `note`: folders beside the place that were left for the owner. Never throws.
 */
export function cursorPut(dir: string, wanted: ReadonlyMap<string, Buffer>, tfs: TreeFs, how: CursorHow): PlaceResult {
  if (!dir) return { problem: 'where Cursor keeps its local plugins is unknown', acted: false }
  const names = [...wanted.keys()].filter((key) => key.startsWith('f:')).sort()
  if (!names.length) return { problem: 'the copy of the plugin holds no file, so nothing was placed for Cursor', acted: false }
  const local: Local = { dir: path.dirname(dir), tfs, ledger: how.ledger }
  let left: string[]
  try {
    left = clearStaged(local, wanted)
  } catch (err: unknown) {
    return { problem: `${errorText(err)}, so nothing was placed for Cursor`, acted: false }
  }
  return withLeft(putNew(local, dir, wanted, names, how), left)
}

/**
 * Removes the folder at `dir`: moved to a name of this run's own first, and deleted there only
 * as Mentat's own (`setAside`). What earlier runs left beside the place is looked at first, as a
 * put does (`clearStaged`), also when the folder itself is gone: a Remove may be the first run
 * after one that stopped. With a record of those folders that cannot be used nothing is removed.
 * `wanted`: what Mentat places now, when it can be read. Never throws.
 */
export function cursorRemove(dir: string, tfs: TreeFs, how: CursorHow, wanted: ReadonlyMap<string, Buffer> | null = null): PlaceResult {
  if (!dir) return { problem: 'where Cursor keeps its local plugins is unknown', acted: false }
  const local: Local = { dir: path.dirname(dir), tfs, ledger: how.ledger }
  let left: string[]
  try {
    left = clearStaged(local, wanted)
  } catch (err: unknown) {
    return { problem: `${errorText(err)}, so nothing was removed for Cursor`, acted: false }
  }
  return withLeft(takeOut(local, dir, how), left)
}

function takeOut(local: Local, dir: string, how: CursorHow): PlaceResult {
  const { tfs } = local
  try {
    if (tfs.kind(dir) === 'missing') {
      const free = ask(how, dir)
      return free.problem ? { problem: free.problem, acted: false } : { problem: '', acted: true }
    }
    const aside = setAside(local, dir, asideNameOf(newStagingName()), how)
    if ('problem' in aside) return aside
    const kept = discard(local, { name: aside.name, kind: 'aside', fingerprint: aside.fingerprint }, null)
    if (kept) return { problem: `the plugin folder is now ${aside.at}: it was moved out of Cursor's local plugins and not deleted (${kept}), delete it yourself`, acted: true, removed: true }
    return { problem: '', acted: true, removed: true }
  } catch (err: unknown) {
    return { problem: `the plugin folder ${dir} could not be removed (${errorText(err)})`, acted: true }
  }
}

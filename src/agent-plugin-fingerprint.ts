/**
 * The fingerprint of Qwen Code's installed extension folder (`extensions/mentat`), which is what
 * authorises a command that removes it. `qwen extensions uninstall mentat` deletes the whole
 * folder, and the owner may have changed anything in it: a second server in its manifest, a skill,
 * a file of their own. So Mentat reads the folder back after its commands ran, stores a hash of
 * the whole of it (every name, what kind it is, its permission bits, and every file's bytes), and
 * runs a removing command only while the folder still has that hash.
 *
 * What is stored (`docs/agent-plugins.md` has the table of every event):
 *   `2:<hash>`  the folder as Mentat's own run left it, and verified it; or, with `inFlight` on
 *               the record, the folder as it was before a run that was started and not settled
 *   `<hash>`    the same from the first version, without the permission bits; compared in its own
 *               version and replaced at the next install that goes well
 *   `none`      a run of Mentat's may have put or left a folder there that it could not verify,
 *               or the stored value is damaged: no command until the owner acts in Qwen Code
 *   (absent)    a record from before fingerprints, and nothing else
 *
 * Fail closed: a link anywhere in the folder, a special file, a tree past the bounds or anything
 * that cannot be read gives no fingerprint, and without one no command runs. Nothing is followed.
 * Qwen Code 0.35.0 changes no file and no mode of the folder with the commands tried by hand
 * (`docs/agent-plugins.md`), so no name is left out.
 */
import * as path from 'node:path'
import { MAX_DEPTH, MAX_FILES, MAX_TREE_BYTES, hashTree, type TreeFs } from './agent-plugin-copy'
import type { ToolRecord } from './agent-plugin-records'

/** The file view a fingerprint is read through: links are `other` and never followed. */
export type FingerprintFs = Pick<TreeFs, 'kind' | 'list' | 'read' | 'readBounded' | 'mode'>
/** 1: names, kinds and bytes. 2: the permission bits of every folder and file too. */
export type FingerprintVersion = 1 | 2

export type Fingerprint = { hash: string; problem?: undefined } | { hash?: undefined; problem: string }

/** Stored for an install whose folder could not be fingerprinted: not "a record from before fingerprints", so no command later. */
export const NO_FINGERPRINT = 'none'
const STORED = /^(?:2:)?[0-9a-f]{64}$/
/** Which version a stored hash is of: the first has no mark. */
export const versionOf = (stored: string): FingerprintVersion => (stored.startsWith('2:') ? 2 : 1)
/**
 * A stored fingerprint. Only a property that is missing is a record from before fingerprints; one
 * that is there and is no fingerprint is damaged state, and reads as `none`: Mentat does not know
 * what it installed, so no command runs.
 */
export function fingerprintFrom(raw: unknown): { fingerprint?: string } {
  if (raw === undefined) return {}
  return { fingerprint: typeof raw === 'string' && STORED.test(raw) ? raw : NO_FINGERPRINT }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const EMPTY = Buffer.alloc(0)
/** The permission part of a mode: who may read, write and run. */
const PERMISSION_BITS = 0o777

function bytesOf(tfs: FingerprintFs, file: string, limit: number): Buffer {
  // The bounded read where the file view has one; else the size is judged after the read.
  const data = tfs.readBounded ? tfs.readBounded(file, limit) : tfs.read(file)
  if (data.length > limit) throw new Error('it is too large')
  return data
}

/**
 * Every folder (`d:<name>`) and file (`f:<name>`, with its bytes) under `dir`, and from version 2
 * the permission bits of each and of `dir` itself (`m:<name>`). Throws for anything it cannot tell whole.
 */
function entriesOf(dir: string, tfs: FingerprintFs, version: FingerprintVersion): Map<string, Buffer> {
  const found = new Map<string, Buffer>()
  let bytes = 0
  let count = 0
  const withMode = (rel: string, target: string): void => {
    if (version === 1) return
    if (!tfs.mode) throw new Error('this file view does not tell permission bits')
    found.set(`m:${rel}`, Buffer.from((tfs.mode(target) & PERMISSION_BITS).toString(8)))
  }
  withMode('', dir)
  const walk = (at: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error(`it is nested deeper than ${MAX_DEPTH} folders`)
    for (const entry of tfs.list(at)) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      const target = path.join(at, entry.name)
      if ((count += 1) > MAX_FILES) throw new Error(`it has more than ${MAX_FILES} files and folders`)
      if (entry.kind === 'other') throw new Error(`${child} is a link or a special file`)
      withMode(child, target)
      if (entry.kind === 'dir') {
        found.set(`d:${child}`, EMPTY)
        walk(target, child, depth + 1)
        continue
      }
      const data = bytesOf(tfs, target, MAX_TREE_BYTES - bytes)
      bytes += data.length
      found.set(`f:${child}`, data)
    }
  }
  walk(dir, '', 0)
  return found
}

/** Every folder (`d:<name>`) and file (`f:<name>`, with its bytes) under a folder, no link followed and within the bounds. Throws for anything it cannot tell whole. */
export const treeEntries = (dir: string, tfs: FingerprintFs): Map<string, Buffer> => entriesOf(dir, tfs, 1)

/** The fingerprint of a folder as it is now, in the form it is stored in, or why there is none. Never throws. */
export function treeFingerprint(dir: string, tfs: FingerprintFs, version: FingerprintVersion = 2): Fingerprint {
  try {
    if (!dir) return { problem: 'its place is unknown' }
    const kind = tfs.kind(dir)
    if (kind !== 'dir') return { problem: kind === 'missing' ? `${dir} is not there` : `${dir} is not a folder` }
    return { hash: `${version === 1 ? '' : `${version}:`}${hashTree(entriesOf(dir, tfs, version))}` }
  } catch (err: unknown) {
    return { problem: `${dir} cannot be read whole (${errorText(err)})` }
  }
}

/** The installed extension's folder, from where its install record is; '' when that is unknown. */
export const qwenExtensionDir = (seen: Pick<ToolRecord, 'path'>): string => (seen.path ? path.dirname(seen.path) : '')

const YOURSELF = 'remove or reinstall it in Qwen Code yourself'
export const QWEN_FOLDER_CHANGED = `the installed extension was changed since Mentat installed it, so Mentat left it as it is; ${YOURSELF}`

/** The words of the gate for one tool's folder. */
export interface FolderWords {
  /** The folder is known to be changed since Mentat's run left it. */
  changed: string
  /** Mentat cannot tell (`why`) whether the folder is still its own. */
  cannotTell(why: string): string
  /** What a run that was not finished did, as the subject of a sentence: "a run of Mentat's that put the extension there". */
  unfinished: string
  /** A record without a fingerprint, with something there. */
  noPrint(seen: ToolRecord): CommandBar
}
const QWEN_WORDS: FolderWords = {
  changed: QWEN_FOLDER_CHANGED,
  cannotTell: (why) => `Mentat cannot tell whether the installed extension is still what Mentat installed (${why}), so it left it as it is; ${YOURSELF}`,
  unfinished: "a run of Mentat's that put the extension there",
  // A record from before fingerprints: the manifest must hold no server but `mentat`.
  noPrint: (seen) => (seen.otherServers ? { problem: QWEN_FOLDER_CHANGED, unknown: false } : FREE)
}

/** Why no removing command may run, and whether that is only for not knowing (`unknown`). */
export interface CommandBar {
  problem: string
  unknown: boolean
}
export const FREE: CommandBar = { problem: '', unknown: false }

/**
 * Whether the installed extension, whose origin and server are Mentat's (`notMentatsProblem` said
 * so before), is still what Mentat's own run left. `stored`: the fingerprint of Mentat's record,
 * compared in the version it was made in (`now`). A record from before fingerprints has none:
 * then the manifest must hold no server but `mentat`, and what else was changed in the folder is
 * not seen. `inFlight`: Mentat's record says a run that could put the extension there was started
 * and never settled (the worker stopped). What is there then, when it is not the folder on record,
 * is Mentat's only when it is file for file what an install of the copy leaves (`landed`: '' or why not).
 */
export const qwenFolderBar = (stored: string | undefined, seen: ToolRecord, now: (version: FingerprintVersion) => Fingerprint, inFlight?: { landed: () => string }): CommandBar =>
  folderBar(QWEN_WORDS, stored, seen, now, inFlight)

/**
 * The same gate for any tool whose thing is a folder Mentat stands behind by a fingerprint
 * (`FOLDER_PRINT`), in that tool's words. What a record without a fingerprint means is the tool's
 * own (`words.noPrint`): for Qwen Code a record from before fingerprints, for a folder Mentat
 * places itself a folder Mentat never placed.
 */
export function folderBar(words: FolderWords, stored: string | undefined, seen: ToolRecord, now: (version: FingerprintVersion) => Fingerprint, inFlight?: { landed: () => string }): CommandBar {
  const unknown = (why: string): CommandBar => ({ problem: words.cannotTell(why), unknown: true })
  if (seen.state === 'absent') return FREE
  if (stored === undefined) return words.noPrint(seen)
  if (stored !== NO_FINGERPRINT) {
    const print = now(versionOf(stored))
    if (print.hash === undefined) return unknown(print.problem)
    if (print.hash === stored) return FREE
    if (!inFlight) return { problem: words.changed, unknown: false }
  } else if (!inFlight) return unknown('Mentat has no verified install of its own on record for what is there')
  const why = inFlight.landed()
  return why ? unknown(`${words.unfinished} was not finished, and ${why}: this may be its own unfinished install or your change`) : FREE
}

export interface ReadBack {
  /** '' when what is there is what was installed. */
  problem: string
  /** The fingerprint of the folder that was checked; only without a problem. */
  fingerprint?: string
}

/**
 * After commands of Mentat's that may have installed Qwen Code's extension: what is there must be
 * what Mentat installs (`expected`: the origin and the server), read between two fingerprints of
 * the folder that both exist and agree, so that the folder on record is the one that was checked
 * and holds nothing a record follows and the hash refuses (a manifest that is a link).
 */
export function qwenReadBack(command: string, look: () => ToolRecord, identityOf: (seen: ToolRecord) => readonly string[] | null, expected: readonly string[], now: (dir: string) => Fingerprint): ReadBack {
  const said = `${command} reported that the extension was installed, but`
  const seen = look()
  const where = seen.path ? ` (${seen.path})` : ''
  if (seen.state === 'absent') return { problem: `${said} nothing is there${where}` }
  const before = now(qwenExtensionDir(seen))
  if (before.hash === undefined) return { problem: `${said} its folder could not be read whole: ${before.problem}` }
  const checked = look()
  const there = identityOf(checked)
  const not = `${said} what is there${where} is not what Mentat installed`
  if (checked.state === 'absent' || checked.noRecord || there === null) return { problem: `${not}: ${checked.reason ?? 'it has no install record Mentat can read'}` }
  if (checked.serverProblem) return { problem: `${not}: its ${checked.serverProblem}` }
  if (there.length !== expected.length || there.some((part, index) => part !== expected[index])) return { problem: `${not}: where it came from or its server mentat is another` }
  const after = now(qwenExtensionDir(checked))
  if (after.hash === undefined) return { problem: `${said} its folder could not be read whole: ${after.problem}` }
  if (before.hash !== after.hash) return { problem: `${said} the extension's folder${where} was changed while Mentat read it back` }
  return { problem: '', fingerprint: after.hash }
}

/** What a run of Mentat's commands for Qwen Code was: `started` with the first command; `fresh`: the place was empty before the install step, by this run's removal or from the start. */
export interface QwenRun {
  started: boolean
  /** '' or why the commands failed. */
  problem: string
  fresh: boolean
}

/** `verified`: the read-back showed what this run installs, so the identity and the place on record are this run's too. `untouched`: the old folder is exactly there, and what was on record still describes it. With neither after a run that started, nothing on record describes what is there. */
export interface Settled {
  problem: string
  fingerprint?: string
  verified?: true
  untouched?: true
}

/**
 * The fingerprint to store after a run, and why the record is a failed one ('' for `installed`).
 *   no command was started         what was stored stays, also nothing
 *   the read-back verified          its fingerprint: `installed` after commands that went well; after
 *                                   commands that failed behind an empty place the install landed all
 *                                   the same, and the record stays failed with this fingerprint
 *   not verified, still `stored`    the old folder is untouched: its fingerprint stays
 *   anything else                   `none`: what is there, if anything, is not verified
 */
export function qwenSettled(run: QwenRun, stored: string | undefined, back: () => ReadBack, still: (stored: string) => boolean): Settled {
  if (!run.started) return { problem: run.problem, ...(stored === undefined ? {} : { fingerprint: stored }) }
  // Commands that failed over a folder that was there before prove nothing about it by its origin and server.
  const read = !run.problem || run.fresh ? back() : { problem: 'not read back' }
  if (!read.problem) return { problem: run.problem, fingerprint: read.fingerprint, verified: true }
  const untouched = stored !== undefined && stored !== NO_FINGERPRINT && still(stored)
  return { problem: run.problem || read.problem, fingerprint: untouched ? stored : NO_FINGERPRINT, ...(untouched ? { untouched: true as const } : {}) }
}

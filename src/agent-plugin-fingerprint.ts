/**
 * The fingerprint of Qwen Code's installed extension folder (`extensions/mentat`), which is what
 * authorises a command that removes it. `qwen extensions uninstall mentat` deletes the whole
 * folder, and the owner may have changed anything in it: a second server in its manifest, a skill,
 * a file of their own. So Mentat reads the folder back after an install that went well, stores a
 * hash of the whole of it (every name, what kind it is, and every file's bytes), and runs a
 * removing command only while the folder still has that hash.
 *
 * Fail closed: a link anywhere in the folder, a special file, a tree past the bounds or anything
 * that cannot be read gives no fingerprint, and without one no command runs. Nothing is followed.
 * Qwen Code 0.35.0 changes no file of the folder with the commands tried by hand
 * (`docs/agent-plugins.md`), so no name is left out.
 */
import * as path from 'node:path'
import { MAX_DEPTH, MAX_FILES, MAX_TREE_BYTES, hashTree, type TreeFs } from './agent-plugin-copy'
import type { ToolRecord } from './agent-plugin-records'

/** The file view a fingerprint is read through: links are `other` and never followed. */
export type FingerprintFs = Pick<TreeFs, 'kind' | 'list' | 'read' | 'readBounded'>

export type Fingerprint = { hash: string; problem?: undefined } | { hash?: undefined; problem: string }

/** Stored for an install whose folder could not be fingerprinted: not "a record from before fingerprints", so no command later. */
export const NO_FINGERPRINT = 'none'
const HASH = /^[0-9a-f]{64}$/
/** A stored fingerprint: a hash, the mark for none, or nothing for anything else. */
export const fingerprintFrom = (raw: unknown): { fingerprint?: string } => (typeof raw === 'string' && (HASH.test(raw) || raw === NO_FINGERPRINT) ? { fingerprint: raw } : {})

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const EMPTY = Buffer.alloc(0)

function bytesOf(tfs: FingerprintFs, file: string, limit: number): Buffer {
  // The bounded read where the file view has one; else the size is judged after the read.
  const data = tfs.readBounded ? tfs.readBounded(file, limit) : tfs.read(file)
  if (data.length > limit) throw new Error('it is too large')
  return data
}

/** Every folder (`d:<name>`) and file (`f:<name>`, with its bytes) under `dir`. Throws for anything it cannot tell whole. */
function entriesOf(dir: string, tfs: FingerprintFs): Map<string, Buffer> {
  const found = new Map<string, Buffer>()
  let bytes = 0
  const walk = (at: string, rel: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new Error(`it is nested deeper than ${MAX_DEPTH} folders`)
    for (const entry of tfs.list(at)) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      const target = path.join(at, entry.name)
      if (found.size >= MAX_FILES) throw new Error(`it has more than ${MAX_FILES} files and folders`)
      if (entry.kind === 'other') throw new Error(`${child} is a link or a special file`)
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

/** The hash of a folder as it is now, or why there is none. Never throws. */
export function treeFingerprint(dir: string, tfs: FingerprintFs): Fingerprint {
  try {
    if (!dir) return { problem: 'its place is unknown' }
    const kind = tfs.kind(dir)
    if (kind !== 'dir') return { problem: kind === 'missing' ? `${dir} is not there` : `${dir} is not a folder` }
    return { hash: hashTree(entriesOf(dir, tfs)) }
  } catch (err: unknown) {
    return { problem: `${dir} cannot be read whole (${errorText(err)})` }
  }
}

/** The installed extension's folder, from where its install record is; '' when that is unknown. */
export const qwenExtensionDir = (seen: Pick<ToolRecord, 'path'>): string => (seen.path ? path.dirname(seen.path) : '')

const YOURSELF = 'remove or reinstall it in Qwen Code yourself'
export const QWEN_FOLDER_CHANGED = `the installed extension was changed since Mentat installed it, so Mentat left it as it is; ${YOURSELF}`
const cannotTell = (why: string): string => `Mentat cannot tell whether the installed extension is still what Mentat installed (${why}), so it left it as it is; ${YOURSELF}`

/** Why no removing command may run, and whether that is only for not knowing (`unknown`). */
export interface CommandBar {
  problem: string
  unknown: boolean
}
const FREE: CommandBar = { problem: '', unknown: false }

/**
 * Whether the installed extension, whose origin and server are Mentat's (`notMentatsProblem` said
 * so before), is still what Mentat's install left. `stored`: the fingerprint of Mentat's record.
 * A record from before fingerprints has none: then the manifest must hold no server but `mentat`,
 * and what else was changed in the folder is not seen.
 */
export function qwenFolderBar(stored: string | undefined, seen: ToolRecord, now: () => Fingerprint): CommandBar {
  if (seen.state === 'absent') return FREE
  if (stored === undefined) return seen.otherServers ? { problem: QWEN_FOLDER_CHANGED, unknown: false } : FREE
  if (stored === NO_FINGERPRINT) return { problem: cannotTell('the folder could not be read whole when Mentat installed it'), unknown: true }
  const print = now()
  if (print.hash === undefined) return { problem: cannotTell(print.problem), unknown: true }
  return print.hash === stored ? FREE : { problem: QWEN_FOLDER_CHANGED, unknown: false }
}

/**
 * After an install of Qwen Code's that reported success: what is there must be what Mentat
 * installed (`expected`: the origin and the server), read between two fingerprints of the folder
 * that agree, so that the folder on record is the one that was checked. Returns the problem for a
 * failed record, or the fingerprint to store (`NO_FINGERPRINT` when none could be made, and with
 * the problem of a folder that changed between the two).
 */
export function qwenReadBack(command: string, look: () => ToolRecord, identityOf: (seen: ToolRecord) => readonly string[] | null, expected: readonly string[], now: (dir: string) => Fingerprint): { problem: string; fingerprint?: string } {
  const said = `${command} reported that the extension was installed, but`
  const seen = look()
  const where = seen.path ? ` (${seen.path})` : ''
  if (seen.state === 'absent') return { problem: `${said} nothing is there${where}` }
  const before = now(qwenExtensionDir(seen))
  const checked = look()
  const there = identityOf(checked)
  const not = `${said} what is there${where} is not what Mentat installed`
  if (checked.state === 'absent' || checked.noRecord || there === null) return { problem: `${not}: ${checked.reason ?? 'it has no install record Mentat can read'}` }
  if (checked.serverProblem) return { problem: `${not}: its ${checked.serverProblem}` }
  if (there.length !== expected.length || there.some((part, index) => part !== expected[index])) return { problem: `${not}: where it came from or its server mentat is another` }
  const after = now(qwenExtensionDir(checked))
  if (before.hash === undefined || after.hash === undefined) return { problem: '', fingerprint: NO_FINGERPRINT }
  if (before.hash === after.hash) return { problem: '', fingerprint: after.hash }
  // Changed by another in that moment: what is there is nothing Mentat can stand behind later.
  return { problem: `${said} the extension's folder${where} was changed while Mentat read it back`, fingerprint: NO_FINGERPRINT }
}

/**
 * Mentat's record of the folders it makes beside the plugin's place in Cursor's local plugins: the
 * folder a new copy is built in (`staging`) and the folder what was there is moved to before it
 * is deleted (`aside`). Their names (`.mentat.tmp-<uuid>`, with `.old` for an aside) say nothing
 * of whose they are: another program, or the owner, can make a folder of such a name. So a name
 * goes on this record before its folder is made or moved to and comes off once the folder is
 * gone, and Mentat deletes only a folder this record names, and only as the state of its record
 * allows (`isAsRecorded` in `agent-plugin-cursor.ts`). A folder of such a name that is not on the record is never touched.
 * A folder Mentat could not clear, or must not, stays on the record as `left`: every run names
 * it to the owner and none deletes it, until the row that names it is stored.
 *
 * The record is a file of its own in Mentat's state folder, so that nothing that builds or
 * replaces the record of an agent tool can lose it. A record that cannot be read whole, or that
 * names anything but such a folder, is no record: the read throws, and nothing is placed or
 * deleted by it.
 */
import { randomUUID } from 'node:crypto'
import * as path from 'node:path'
import type { TreeFs } from './agent-plugin-copy'

export const CURSOR_STAGING_FILE = 'agent-plugin-cursor-staging.json'
const SCHEMA = 1
const MAX_RECORD_BYTES = 64 * 1024
/** More than a few stopped runs leave; a longer list is not Mentat's writing. */
const MAX_ENTRIES = 64
const FILE_MODE = 0o600
const TOO_MANY = `it names more than ${MAX_ENTRIES} folders`
const TOO_LARGE = 'it is too large'
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const NAMES = { staging: new RegExp(`^\\.mentat\\.tmp-${UUID}$`), aside: new RegExp(`^\\.mentat\\.tmp-${UUID}\\.old$`), left: new RegExp(`^\\.mentat\\.tmp-${UUID}(?:\\.old)?$`) } as const
/** A fingerprint of a whole folder in a form Mentat stores (`treeFingerprint`). */
const PRINT = /^(?:2:)?[0-9a-f]{64}$/

export interface StagedFolder {
  /** Cursor's local plugins folder the folder is in. */
  dir: string
  /** Its name there. */
  name: string
  /** `left`: a folder of either name that Mentat left to the owner. It is never deleted, only named, until the owner's row is known to name it (`cursorTold`). */
  kind: 'staging' | 'aside' | 'left'
  /**
   * What makes the folder one Mentat may delete. A staging folder: its fingerprint once it was
   * built and compared. An aside: the fingerprint by which the gate found the moved folder to be
   * Mentat's own; without one it was moved and never verified, and is never deleted.
   */
  fingerprint?: string
}

export interface CursorLedger {
  /** Every folder on record. Throws when the record cannot be used. */
  read(): StagedFolder[]
  /** Replaces the record. Throws when it cannot be written, and before anything is written when the new record would be one `read` refuses (too many folders, too large). */
  write(entries: readonly StagedFolder[]): void
}

/** A new name for a folder a copy is built in, and the name of the folder set aside by the same run. */
export const newStagingName = (): string => `.mentat.tmp-${randomUUID()}`
export const asideNameOf = (staging: string): string => `${staging}.old`

function entryFrom(raw: unknown): StagedFolder {
  const value = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const { dir, name, kind, fingerprint } = value
  if (kind !== 'staging' && kind !== 'aside' && kind !== 'left') throw new Error('an entry is of no kind Mentat writes')
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('an entry names no folder of local plugins')
  if (typeof name !== 'string' || !NAMES[kind].test(name)) throw new Error('an entry names a folder Mentat does not make')
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !PRINT.test(fingerprint))) throw new Error('an entry has no fingerprint Mentat writes')
  return { dir, name, kind, ...(fingerprint === undefined ? {} : { fingerprint }) }
}

function parse(text: string): StagedFolder[] {
  const value = JSON.parse(text) as { schema?: unknown; entries?: unknown } | null
  if (value === null || typeof value !== 'object' || value.schema !== SCHEMA || !Array.isArray(value.entries)) throw new Error('it is not in the form Mentat writes')
  if (value.entries.length > MAX_ENTRIES) throw new Error(TOO_MANY)
  return value.entries.map(entryFrom)
}

/** The record in `stateDir`, read and written through `tfs`. */
export function cursorLedger(stateDir: string, tfs: Pick<TreeFs, 'kind' | 'read' | 'readBounded' | 'write'>): CursorLedger {
  const file = path.join(stateDir, CURSOR_STAGING_FILE)
  const unusable = (why: string): Error => new Error(`Mentat's record of the folders it made in Cursor's local plugins (${file}) cannot be used: ${why}`)
  return {
    read: () => {
      try {
        const kind = tfs.kind(file)
        if (kind === 'missing') return []
        if (kind !== 'file') throw new Error('it is not a file')
        const data = tfs.readBounded ? tfs.readBounded(file, MAX_RECORD_BYTES) : tfs.read(file)
        if (data.length > MAX_RECORD_BYTES) throw new Error(TOO_LARGE)
        return parse(data.toString('utf8'))
      } catch (err: unknown) {
        throw unusable(err instanceof Error ? err.message : String(err))
      }
    },
    write: (entries) => {
      // Nothing is written that the read would refuse: the record that is there stays readable.
      if (entries.length > MAX_ENTRIES) throw unusable(`${TOO_MANY}, and no more go on it`)
      const data = Buffer.from(`${JSON.stringify({ schema: SCHEMA, entries: entries.map(entryFrom) }, null, 2)}\n`)
      if (data.length > MAX_RECORD_BYTES) throw unusable(`${TOO_LARGE}, and no more goes on it`)
      tfs.write(file, data, { tmpDir: stateDir, mode: FILE_MODE })
    }
  }
}

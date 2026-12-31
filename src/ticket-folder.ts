/**
 * The folder of one breakdown in a work tree, `.scratch/<slug>/`: its lock, its record and its ticket files.
 * The work tree is written by an agent, so no part of the way there may be a link.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import { lockHolderText, tryLock, type HeldLock } from './lock-file.ts'
import { renameWithRetry } from './pr-review.ts'
import { TaskRefused } from './task-store.ts'
import type { TicketFile } from './ticket-text.ts'

export const SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{0,59}$'
export const RECORD_FILE = 'published.json'
const ISSUES_FOLDER = 'issues'
const LOCK_FILE = 'publish.lock'
/** The most a record may have: what `readRecord` refuses to read, `writeRecord` refuses to write. */
export const MAX_RECORD_BYTES = 1024 * 1024

const statOf = (file: string): fs.Stats | null => fs.lstatSync(file, { throwIfNoEntry: false }) ?? null

/** `.scratch/<slug>` below the work tree, made when it is missing. */
export function ticketFolder(root: string, slug: unknown): string {
  if (typeof slug !== 'string' || !new RegExp(SLUG_PATTERN).test(slug)) throw new TaskRefused('slug must be 1 to 60 small letters, digits or hyphens, starting with a letter or digit: the short name of the feature')
  return ['.scratch', slug].reduce((parent, name) => {
    const dir = path.join(parent, name)
    if (!statOf(dir)) fs.mkdirSync(dir)
    if (!statOf(dir)?.isDirectory()) throw new TaskRefused(`${name} in the work tree is not a plain folder (a link or a file), so nothing is written there`)
    return dir
  }, root)
}

/**
 * Runs `use` while no other call publishes this breakdown, here or in another session. Refuses at once when
 * one does. A publisher that is alive keeps the lock however long it takes; `use` asks `isMine` before each
 * step it cannot take back, in case somebody removed the file.
 */
export async function withFolderLock<T>(folder: string, use: (lock: HeldLock) => Promise<T>): Promise<T> {
  const file = path.join(folder, LOCK_FILE)
  const lock = tryLock(file)
  if (!lock) throw new TaskRefused(`these tickets are being published by another call right now. Wait for it to end, then call again with the same arguments: nothing is published twice. (${lockHolderText(file)}.)`)
  try {
    return await use(lock)
  } finally {
    lock.release()
  }
}

/** The parsed record, or undefined when there is no file: a file that holds `null` is a damaged record, not a missing one. One that cannot be read is refused: starting over would publish twice. */
export function readRecord(folder: string): unknown {
  const file = path.join(folder, RECORD_FILE)
  const stat = statOf(file)
  if (!stat) return undefined
  try {
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error('not a plain file of the expected size')
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    throw new TaskRefused(recordProblem(folder))
  }
}

export const recordProblem = (folder: string): string =>
  `${path.join(folder, RECORD_FILE)} says which tickets are published already, and it cannot be read. Nothing was published, because a second issue could be made of each. Look at the repository's issues and restore the file.`

/** Replaces the record. One that `readRecord` would refuse for its size is refused here, before anything is written: the one that is there stays. */
export function writeRecord(folder: string, record: unknown): void {
  const file = path.join(folder, RECORD_FILE)
  const text = `${JSON.stringify(record, null, 2)}\n`
  const bytes = Buffer.byteLength(text)
  if (bytes > MAX_RECORD_BYTES) throw new TaskRefused(`${file} would be larger than it may be (${bytes} bytes, and at most ${MAX_RECORD_BYTES} are read), so it was not written and stays as it was. Publish the tickets in smaller breakdowns, each under a slug of its own.`)
  const tmp = `${file}.${process.pid}.tmp`
  fs.rmSync(tmp, { force: true })
  fs.writeFileSync(tmp, text, { flag: 'wx' })
  renameWithRetry(tmp, file)
}

/** Writes the ticket files, all or none, and returns their paths. Refuses when the folder has tickets already. */
export function writeTicketFiles(folder: string, files: readonly TicketFile[]): string[] {
  const target = path.join(folder, ISSUES_FOLDER)
  if (statOf(target)) throw new TaskRefused(`${target} exists already and is not written over. Use another slug, or change those files yourself.`)
  const draft = fs.mkdtempSync(path.join(folder, `${ISSUES_FOLDER}.tmp-`))
  try {
    for (const file of files) fs.writeFileSync(path.join(draft, file.name), file.text, { flag: 'wx' })
    if (process.platform !== 'win32') fs.chmodSync(draft, 0o755)
    renameWithRetry(draft, target)
  } catch (err) {
    fs.rmSync(draft, { recursive: true, force: true })
    throw err
  }
  return files.map((file) => path.join(target, file.name))
}

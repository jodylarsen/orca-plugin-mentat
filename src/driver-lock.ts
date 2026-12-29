/**
 * One driver loop per machine (docs/session-driver.md §6): a lock file made with exclusive create,
 * holding the owner and refreshed by it. Node only, so it works on Windows, macOS and Linux.
 *
 * Races closed:
 * - two processes creating the lock: exclusive create lets one through;
 * - two processes judging the same lock stale: only one can rename it, and a contender that renamed
 *   a newer lock instead sees that its content changed and puts it back;
 * - a holder refreshing after it was taken over: it writes through the file it opened and checked,
 *   never through the path, so it cannot overwrite the new owner's file.
 *
 * Races accepted (each needs a process to stall for a long time at one instruction, or three
 * contenders within microseconds):
 * - a process paused between create and write leaves an empty file, which looks unusable. That is why
 *   an unusable file is stale only once it is old;
 * - while a wrongly renamed lock is being put back, a third process can create the path. The renamed
 *   owner then sees at its next refresh that it no longer holds the lock;
 * - `release` reads the token and then removes the file; a takeover between the two needs a lock that
 *   was already stale.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ensurePrivateDir } from './driver-private-dir'

export interface LockOwner {
  pid: number
  startedAt: number
  refreshedAt: number
  token: string
}

export interface LockDeps {
  now: () => number
  pid: number
  /** True when a process with that ID exists. Default: `process.kill(pid, 0)` succeeding, or failing with EPERM. */
  isAlive: (pid: number) => boolean
  /** A random token per acquisition. Default: `crypto.randomUUID()`. */
  token: () => string
  /** Told when others could write in the lock's folder and it was closed. Default: nobody is. */
  folderClosed: () => void
}

export interface DriverLock {
  /** Rewrites `refreshedAt`. Returns false (and holds nothing) when the file no longer carries this lock's token. */
  refresh(): boolean
  /** Removes the file only when it still carries this lock's token. Safe to call twice. */
  release(): void
  readonly owner: LockOwner
}

type LockResult = { ok: true; lock: DriverLock } | { ok: false; holder: LockOwner | null; reason: string }

interface LockFile {
  text: string
  owner: LockOwner | null
  /** A JSON object without two finite times: not a half-written file, and it can never age. */
  badTimes: boolean
  mtimeMs: number
}

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : ''
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: unknown) {
    return errorCode(err) === 'EPERM'
  }
}

/** The lock file as an object; null for anything else, a half-written file included. */
function parseFields(text: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(text)
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  } catch {
    // An unusable file is reported as having no known owner.
    return null
  }
}

function hasBadTimes(text: string): boolean {
  const fields = parseFields(text)
  return fields !== null && !(Number.isFinite(fields.startedAt) && Number.isFinite(fields.refreshedAt))
}

function parseOwner(text: string): LockOwner | null {
  const fields = parseFields(text)
  if (!fields) return null
  const { pid, startedAt, refreshedAt, token } = fields
  // A pid of 0 or below would address a process group.
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
  if (typeof startedAt !== 'number' || typeof refreshedAt !== 'number') return null
  if (!Number.isFinite(startedAt) || !Number.isFinite(refreshedAt)) return null
  return typeof token === 'string' && token ? { pid, startedAt, refreshedAt, token } : null
}

function readLockFile(file: string): LockFile {
  const text = fs.readFileSync(file, 'utf8')
  return { text, owner: parseOwner(text), badTimes: hasBadTimes(text), mtimeMs: fs.statSync(file).mtimeMs }
}

/** Creates the file only when it does not exist. False when it does. */
function createExclusive(file: string, text: string): boolean {
  let fd: number
  try {
    fd = fs.openSync(file, 'wx', 0o600)
  } catch (err: unknown) {
    if (errorCode(err) === 'EEXIST') return false
    throw err
  }
  try {
    fs.writeFileSync(fd, text, 'utf8')
  } catch (err: unknown) {
    fs.rmSync(file, { force: true })
    throw err
  } finally {
    fs.closeSync(fd)
  }
  return true
}

/**
 * A time further than `staleMs` ahead of the clock is as stale as an old one: a planted value, or a
 * clock set back after a crash, would otherwise hold the lock for good.
 */
function isStale(found: LockFile, staleMs: number, deps: LockDeps): boolean {
  if (found.badTimes) return true
  const outOfDate = (at: number): boolean => Math.abs(deps.now() - at) > staleMs
  if (!found.owner) return outOfDate(found.mtimeMs)
  return !deps.isAlive(found.owner.pid) || outOfDate(found.owner.refreshedAt)
}

/** Removes the lock that was judged stale. False when another process got there first. */
function removeStale(file: string, judged: string, token: string): boolean {
  const aside = `${file}.stale-${token}`
  fs.renameSync(file, aside)
  const moved = fs.readFileSync(aside, 'utf8')
  // A newer lock than the one judged: restore it, never over a file that appeared meanwhile.
  if (moved !== judged) createExclusive(file, moved)
  fs.unlinkSync(aside)
  return moved === judged
}

function overwrite(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8')
  fs.writeSync(fd, bytes, 0, bytes.length, 0)
  fs.ftruncateSync(fd, bytes.length)
}

/** The token in the lock file; null when there is no file or no usable owner. Other failures are thrown. */
function tokenOnDisk(file: string): string | null {
  try {
    return readLockFile(file).owner?.token ?? null
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return null
    throw err
  }
}

/** Rewrites the lock through one open file, so a takeover in between is not overwritten. */
function refreshFile(file: string, next: LockOwner): boolean {
  let fd: number
  try {
    fd = fs.openSync(file, 'r+')
  } catch (err: unknown) {
    if (errorCode(err) === 'ENOENT') return false
    throw err
  }
  try {
    if (parseOwner(fs.readFileSync(fd, 'utf8'))?.token !== next.token) return false
    overwrite(fd, JSON.stringify(next))
  } finally {
    fs.closeSync(fd)
  }
  return tokenOnDisk(file) === next.token
}

function holdLock(file: string, first: LockOwner, now: () => number): DriverLock {
  let owner = first
  let held = true
  return {
    get owner(): LockOwner {
      return { ...owner }
    },
    refresh(): boolean {
      if (!held) return false
      const next = { ...owner, refreshedAt: now() }
      held = refreshFile(file, next)
      if (held) owner = next
      return held
    },
    release(): void {
      if (!held) return
      if (tokenOnDisk(file) === owner.token) fs.rmSync(file, { force: true })
      held = false
    }
  }
}

function refused(holder: LockOwner | null, reason: string): LockResult {
  return { ok: false, holder, reason }
}

function tryAcquire(file: string, staleMs: number, deps: LockDeps): LockResult {
  const at = deps.now()
  const owner: LockOwner = { pid: deps.pid, startedAt: at, refreshedAt: at, token: deps.token() }
  const text = JSON.stringify(owner)
  const taken = (): LockResult => ({ ok: true, lock: holdLock(file, owner, deps.now) })
  // Each pass asks itself whether the folder is private and acts on the answer; that it was open is seen only here.
  if (ensurePrivateDir(path.dirname(file)).closed) deps.folderClosed()
  if (createExclusive(file, text)) return taken()
  let found: LockFile
  try {
    found = readLockFile(file)
  } catch (err: unknown) {
    if (errorCode(err) !== 'ENOENT') throw err
    // Released between the create and the read.
    return createExclusive(file, text) ? taken() : refused(null, 'another process took the lock')
  }
  if (!isStale(found, staleMs, deps)) {
    return refused(found.owner, found.owner ? 'the lock is held' : 'the lock file is new and not yet readable')
  }
  if (removeStale(file, found.text, owner.token) && createExclusive(file, text)) return taken()
  return refused(null, 'another process took over the stale lock')
}

/**
 * Takes the lock, replacing a stale one: its process is gone, its refresh time is more than `staleMs`
 * away from the clock or its times are not numbers, or it is unusable and that far from its mtime. The same pid holding a live lock (a plugin reload in one
 * process) counts as live. A file system failure refuses the lock and says why.
 */
export function acquireDriverLock(lockPath: string, staleMs: number, deps: Partial<LockDeps> = {}): LockResult {
  const all: LockDeps = { now: Date.now, pid: process.pid, isAlive: processExists, token: randomUUID, folderClosed: () => {}, ...deps }
  try {
    return tryAcquire(lockPath, staleMs, all)
  } catch (err: unknown) {
    return refused(null, `the lock could not be taken: ${errorText(err)}`)
  }
}

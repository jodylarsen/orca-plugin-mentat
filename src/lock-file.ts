/**
 * A lock between processes: a file created exclusively that names its holder. A holder that is alive keeps
 * its lock however old it is, because a process that was suspended goes on where it stopped. So that no
 * takeover can lose work, a holder asks `isMine` right before it commits anything.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'

export interface HeldLock {
  /** Whether the file still names this holder. False after somebody removed it or took it over. */
  isMine: () => boolean
  /** Removes the file when it is still this holder's, and nothing else. */
  release: () => void
}

/** How long a lock that names no process is left alone: its holder has created it and not written it yet. */
export const UNNAMED_GRACE_MS = 10_000
/** Room for a clock that was set after the start of the machine. */
const BOOT_MARGIN_MS = 60_000
const FILE_MODE = 0o600

interface Holder {
  text: string
  /** Null when the file names no process. */
  pid: number | null
  changedAt: number
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Who holds the lock, or null when nobody does. Throws when the file is there and cannot be read. */
function holderOf(file: string): Holder | null {
  try {
    const text = fs.readFileSync(file, 'utf8')
    const pid = Number(/^(\d{1,10})\b/.exec(text)?.[1] ?? 0)
    return { text, pid: pid > 0 ? pid : null, changedAt: fs.statSync(file).mtimeMs }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** Whether the holder is certainly gone: its process has ended, or the machine was started after it took the lock. */
function isAbandoned(holder: Holder): boolean {
  if (holder.pid === null) return Date.now() - holder.changedAt > UNNAMED_GRACE_MS
  const bootedAt = Date.now() - os.uptime() * 1000
  return !processAlive(holder.pid) || holder.changedAt < bootedAt - BOOT_MARGIN_MS
}

/** Takes an abandoned lock away. True when the name may be free now. */
function clearAbandoned(file: string): boolean {
  const holder = holderOf(file)
  if (!holder) return true
  if (!isAbandoned(holder)) return false
  // Renamed, not removed: of two that find it abandoned only one can move it, and a lock taken in between is put back.
  const aside = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.stale`
  try {
    fs.renameSync(file, aside)
    if (fs.readFileSync(aside, 'utf8') !== holder.text) fs.linkSync(aside, file)
  } catch {
    // Another process moved it first, or took the lock: whoever lost it learns so from `isMine`.
  }
  fs.rmSync(aside, { force: true })
  return true
}

function create(file: string): HeldLock | null {
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`
  try {
    fs.writeFileSync(file, token, { flag: 'wx', mode: FILE_MODE })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null
    throw err
  }
  const isMine = (): boolean => {
    try {
      return fs.readFileSync(file, 'utf8') === token
    } catch {
      return false
    }
  }
  return {
    isMine,
    release: () => {
      if (isMine()) fs.rmSync(file, { force: true })
    }
  }
}

/** Takes the lock, or returns null when another process holds it. Throws when the file cannot be made or read. */
export function tryLock(file: string): HeldLock | null {
  return create(file) ?? (clearAbandoned(file) ? create(file) : null)
}

/** The holder of a lock as a refusal names it, with what the owner can do when that process is no Mentat server. */
export function lockHolderText(file: string): string {
  let pid: number | null = null
  try {
    pid = holderOf(file)?.pid ?? null
  } catch {
    // named as unknown
  }
  return `${pid === null ? 'an unknown process' : `process ${pid}`} holds ${file}; if that is no Mentat server any more, the owner removes the file`
}

/**
 * A lock between processes. Whoever wants it puts down a claim, a file of its own beside the locked one
 * (`<lock>.<process id>.<random>`), and then looks: it has the lock only when no other claim of a live
 * process is there. Of two that come at once at least one sees the other, and gives way.
 *
 * No name is ever used twice, so clearing the claim of a process that has ended can never hit a claim that
 * was made since: a takeover removes nothing that is live. A holder that is alive keeps the lock however
 * old it is, because a process that was suspended goes on where it stopped. A holder asks `isMine` before
 * it commits anything, for the case that somebody removed its claim by hand.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface HeldLock {
  /** Whether this holder's claim is still there. False after somebody removed it. */
  isMine: () => boolean
  /** Removes this holder's claim, and nothing else. */
  release: () => void
}

/** Room for a clock that was set after the start of the machine. */
const BOOT_MARGIN_MS = 60_000
const FILE_MODE = 0o600
/** How often two that gave way to each other try again before the lock counts as taken. */
const MAX_TRIES = 5
const CLAIM_RE = /^\.([1-9]\d{0,9})\.[0-9a-f]{16}$/

interface Claim {
  file: string
  /** Null when the name is none this module gives: whose it is cannot be told, so it holds the lock. */
  pid: number | null
}

export const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function claimsOn(lock: string): Claim[] {
  const dir = path.dirname(lock)
  const name = path.basename(lock)
  return fs
    .readdirSync(dir)
    .filter((entry) => entry === name || entry.startsWith(`${name}.`))
    .map((entry) => ({ file: path.join(dir, entry), pid: Number(CLAIM_RE.exec(entry.slice(name.length))?.[1] ?? 0) || null }))
}

/** Whether the claim's process is certainly gone: it has ended, or the machine was started after the claim was made. */
function isAbandoned({ file, pid }: Claim): boolean {
  if (pid === null) return false
  if (!processAlive(pid)) return true
  const madeAt = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs
  // A claim that is gone by now was released.
  return madeAt === undefined || madeAt < Date.now() - os.uptime() * 1000 - BOOT_MARGIN_MS
}

/** The claims that hold the lock, without `mine`. Those of processes that are gone are cleared away. */
function liveClaims(lock: string, mine?: string): Claim[] {
  return claimsOn(lock).filter((claim) => {
    if (claim.file === mine) return false
    if (!isAbandoned(claim)) return true
    fs.rmSync(claim.file, { force: true })
    return false
  })
}

/** Takes the lock, or returns null when another process holds it. Throws when the claim cannot be made or the folder not be read. */
export function tryLock(lock: string): HeldLock | null {
  for (let i = 0; i < MAX_TRIES; i++) {
    if (liveClaims(lock).length > 0) return null
    const file = `${lock}.${process.pid}.${randomBytes(8).toString('hex')}`
    const release = (): void => fs.rmSync(file, { force: true })
    fs.writeFileSync(file, '', { flag: 'wx', mode: FILE_MODE })
    let isTaken = true
    try {
      isTaken = liveClaims(lock, file).length > 0
    } finally {
      if (isTaken) release()
    }
    const isMine = (): boolean => fs.existsSync(file)
    if (!isTaken && isMine()) return { isMine, release }
    sleepSync(1 + Math.floor(Math.random() * 10))
  }
  return null
}

/** The holder of a lock as a refusal names it, with what the owner can do when that process is no Mentat server. */
export function lockHolderText(lock: string): string {
  let holder: Claim | undefined
  try {
    holder = claimsOn(lock).find((claim) => !isAbandoned(claim))
  } catch {
    // named as unknown
  }
  return `${holder?.pid ? `process ${holder.pid}` : 'an unknown process'} holds ${holder?.file ?? lock}; if that is no Mentat server any more, the owner removes the file`
}

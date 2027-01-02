/**
 * The line for a review slot. A run takes its place when it first asks for a slot and keeps it for
 * every later ask of the same run (phase 1, then phase 2), so it is never sent behind a run that
 * started after it. Order is by run start, then by a suffix of its own. A run that is gone or
 * has said nothing for `QUEUE_STALE_MS` is not counted and its ticket is taken away. Node
 * builtins only, like every `pr-review*` file.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export const QUEUE_FOLDER = 'queue'
const TICKET_SUFFIX = '.ticket'
/** A waiting run says so at every poll (20 s): a ticket silent for this long belongs to a run that is gone, whatever its process id is now. */
export const QUEUE_STALE_MS = 10 * 60_000
/** Only a ticket this old, or one of a process that is gone, is removed: a run that merely paused may be refreshing its own right now. */
const QUEUE_REMOVE_MS = 60 * 60_000
const ORDER_RE = /^\d{15}-[0-9a-f]{8}$/

/** The place of a run that starts at `now`: sorts by start time, and two runs never share one. */
export const newOrder = (now: number): string => `${String(Math.max(0, Math.floor(now))).padStart(15, '0')}-${randomBytes(4).toString('hex')}`

const folder = (dir: string): string => path.join(dir, QUEUE_FOLDER)
const ticketFile = (dir: string, order: string): string => path.join(folder(dir), order + TICKET_SUFFIX)

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

/** Take a place, or say once more that the run still waits for it. */
export function joinQueue(dir: string, order: string, now: number, pid: number = process.pid): void {
  if (!ORDER_RE.test(order)) throw new Error('not a place in the queue')
  fs.mkdirSync(folder(dir), { recursive: true, mode: 0o700 })
  const file = ticketFile(dir, order)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ pid, beat: now }), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function leaveQueue(dir: string, order: string): void {
  if (ORDER_RE.test(order)) fs.rmSync(ticketFile(dir, order), { force: true })
}

/** How many live runs are in line before `order`. The tickets of runs that are gone or silent are taken away. */
export function waitingAhead(dir: string, order: string, now: number, alive: (pid: number) => boolean = isAlive): number {
  let names: string[]
  try {
    names = fs.readdirSync(folder(dir))
  } catch (err: any) {
    // A line that cannot be listed is not an empty line: wait for it rather than pass every run in it.
    return err?.code === 'ENOENT' ? 0 : 1
  }
  let ahead = 0
  for (const name of names) {
    const other = name.slice(0, -TICKET_SUFFIX.length)
    if (!name.endsWith(TICKET_SUFFIX) || !ORDER_RE.test(other) || other >= order) continue
    let live = false
    let remove = false
    try {
      const ticket = JSON.parse(fs.readFileSync(path.join(folder(dir), name), 'utf8')) as { pid?: unknown; beat?: unknown }
      const good = typeof ticket.pid === 'number' && typeof ticket.beat === 'number'
      const gone = good && !alive(ticket.pid as number)
      live = good && !gone && now - (ticket.beat as number) <= QUEUE_STALE_MS
      remove = !good || gone || now - (ticket.beat as number) > QUEUE_REMOVE_MS
    } catch (err: any) {
      // Only a ticket that is gone or is no ticket is dropped; a read that failed for another reason leaves the waiter in the line.
      if (err instanceof SyntaxError) remove = true
      else if (err?.code !== 'ENOENT') live = true
    }
    if (live) ahead++
    else if (remove) fs.rmSync(path.join(folder(dir), name), { force: true })
  }
  return ahead
}

/** What a run that waits for a slot says of itself. */
export interface QueueNote {
  /** 1 is next in line. */
  position: number
  waitedMs: number
}

export const QUEUE_NOTE_SUFFIX = '.queued'

/** Left beside the result file while the run waits for a slot, so that `review_result` can say where it stands. */
export function writeQueueNote(resultFile: string, note: QueueNote): void {
  const file = resultFile + QUEUE_NOTE_SUFFIX
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(note), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function clearQueueNote(resultFile: string): void {
  fs.rmSync(resultFile + QUEUE_NOTE_SUFFIX, { force: true })
}

const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0

/** The note of a run that waits for a slot, or null when there is none or it is not one. */
export function readQueueNote(resultFile: string): QueueNote | null {
  try {
    const raw = JSON.parse(fs.readFileSync(resultFile + QUEUE_NOTE_SUFFIX, 'utf8')) as Record<string, unknown>
    return isCount(raw.position) && raw.position >= 1 && isCount(raw.waitedMs) ? { position: raw.position, waitedMs: raw.waitedMs } : null
  } catch {
    return null
  }
}

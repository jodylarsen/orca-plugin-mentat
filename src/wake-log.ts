/**
 * The wake log: one JSON line per Mentat wake or forced action, including those that sent
 * nothing, so the owner can see why. `wakes.jsonl` in the state dir, moved to `wakes.jsonl.1`
 * when it is full.
 */
import fs from 'node:fs'
import path from 'node:path'
import type { WakeLogEntry } from './protocol'

export const WAKE_LOG_FILE = 'wakes.jsonl'
export const WAKE_LOG_MAX_BYTES = 1024 * 1024
const MAX_MESSAGE_CHARS = 1000

/** The file's size, or 0 when there is none yet. */
function sizeOf(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/** True when the file's last line has no newline: a write cut short by a crash. */
function endsMidLine(file: string, size: number): boolean {
  if (size === 0) return false
  const fd = fs.openSync(file, 'r')
  try {
    const last = Buffer.alloc(1)
    return fs.readSync(fd, last, 0, 1, size - 1) === 1 && last.toString('latin1') !== '\n'
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Append one entry with a single write; a log of `maxBytes` or more is moved to `<file>.1` first.
 * An entry after a line cut short starts on its own line. Throws when the file cannot be written: the wake reports that and goes on.
 */
export function appendWakeLog(file: string, entry: WakeLogEntry, maxBytes: number = WAKE_LOG_MAX_BYTES): void {
  const message = entry.message.length > MAX_MESSAGE_CHARS ? `${entry.message.slice(0, MAX_MESSAGE_CHARS)}…` : entry.message
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const size = sizeOf(file)
  const full = size >= maxBytes
  const separator = !full && endsMidLine(file, size) ? '\n' : ''
  if (full) fs.renameSync(file, `${file}.1`)
  fs.appendFileSync(file, `${separator}${JSON.stringify({ ...entry, message })}\n`, { encoding: 'utf8', mode: 0o600 })
}

function readLines(file: string): string[] {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw err
  }
}

function parseEntry(line: string): WakeLogEntry | undefined {
  try {
    const raw: unknown = JSON.parse(line)
    if (!raw || typeof raw !== 'object') return undefined
    const entry = raw as WakeLogEntry
    return typeof entry.at === 'string' && typeof entry.action === 'string' && typeof entry.message === 'string' ? entry : undefined
  } catch {
    // A line cut short by a crash; the others are still good.
    return undefined
  }
}

/**
 * The last `count` entries, oldest first, reaching into `<file>.1` just after a move. Lines that
 * are not entries are left out. No log yet gives none; a log that cannot be read throws.
 */
export function readWakeLogTail(file: string, count: number): WakeLogEntry[] {
  if (count <= 0) return []
  const current = readLines(file)
  const lines = current.length >= count ? current : [...readLines(`${file}.1`), ...current]
  return lines
    .slice(-count)
    .map(parseEntry)
    .filter((entry): entry is WakeLogEntry => entry !== undefined)
}

/**
 * The check tool of the `mentat` MCP server: how the supervisor records that a scheduled check is done.
 * The supervisor's profile denies Write, Edit and every command that writes a file, so the supervisor
 * cannot write Mentat's completed counter itself. This tool writes that one file and nothing else: the
 * path is fixed here (`<stateDir>/completed`, read by `readCount` in supervisor-state.ts), never taken
 * from the call, and only the check Mentat sent last (`<stateDir>/requested`) may be recorded, and only
 * by the session Mentat sent it to: the wake records that session's terminal handle and pane
 * (`writeCheckRecipient`), and the server compares them with the `ORCA_TERMINAL_HANDLE` and
 * `ORCA_PANE_KEY` Orca gave the terminal the server runs in, which the calling agent cannot change.
 * Reading and writing the counter happen under `completed.lock` (lock-file.ts), so a late call never puts back an older number.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { tryLock } from './lock-file.ts'
import { TaskRefused } from './task-store.ts'
import type { ToolDefinition, ToolGroup } from './tool-group.ts'

export const CHECK_COMPLETE_TOOL = 'check_complete'
/** The counters Mentat keeps in its state folder; the same names as `completedPath` and `requestedPath`. */
export const COMPLETED_FILE = 'completed'
export const REQUESTED_FILE = 'requested'
/** Which session the open check was sent to: `{ cycle, handle }`, written by the wake. */
export const CHECK_RECIPIENT_FILE = 'check-recipient.json'

export interface CheckToolsIo {
  /** Mentat's state folder, the one that holds the counters. */
  stateDir: string
  /** The session the server serves: `ORCA_TERMINAL_HANDLE` and `ORCA_PANE_KEY` of its terminal, '' when unknown. */
  session: () => CheckRecipient
}

const INSTRUCTIONS = `A Mentat supervisor records the end of a scheduled check with ${CHECK_COMPLETE_TOOL}, never by writing the completed file.`

export const CHECK_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: CHECK_COMPLETE_TOOL,
    title: 'Record a finished supervisor check',
    description:
      'For the Mentat supervisor only: call it once, as the last step of a scheduled backlog check, with the number of that check. ' +
      'Mentat records the check as completed. Only the check Mentat sent last can be recorded; another number is refused.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cycle'],
      properties: { cycle: { type: 'integer', minimum: 1, description: 'The number of the scheduled check, as the check names it.' } }
    }
  }
]

const COUNT_RE = /^\d+$/

/** The bytes of a small regular file, read without blocking (never a FIFO); 'missing', or null when it is something else. */
function readSmallFile(file: string): Buffer | 'missing' | null {
  let fd: number | undefined
  try {
    if (!fs.lstatSync(file).isFile()) return null
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    if (!fs.fstatSync(fd).isFile()) return null
    const buffer = Buffer.alloc(MAX_STATE_BYTES + 1)
    let total = 0
    for (;;) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, null)
      if (read === 0) break
      total += read
      if (total > MAX_STATE_BYTES) return null
    }
    return buffer.subarray(0, total)
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

const MAX_STATE_BYTES = 4096

/** A counter file: 0 when it is missing. Refuses a file that is not a number rather than guessing. */
function readCounter(file: string): number {
  const bytes = readSmallFile(file)
  if (bytes === 'missing') return 0
  const raw = bytes === null ? '' : bytes.toString('utf8').trim()
  const value = Number(raw)
  if (bytes === null || !COUNT_RE.test(raw) || !Number.isSafeInteger(value)) {
    throw new TaskRefused(`Mentat's ${path.basename(file)} counter is not a small file holding a number, so nothing was recorded; tell the owner`)
  }
  return value
}

function cycleOf(args: Record<string, unknown>): number {
  const extra = Object.keys(args).find((k) => k !== 'cycle')
  if (extra !== undefined) throw new TaskRefused(`${CHECK_COMPLETE_TOOL} has no argument ${JSON.stringify(extra.slice(0, 60))}; it takes only cycle`)
  const { cycle } = args
  if (typeof cycle !== 'number' || !Number.isSafeInteger(cycle) || cycle < 1) throw new TaskRefused('cycle must be the number of the check, a whole number from 1 up')
  return cycle
}

let tmpCounter = 0

/** Writes `text` to `file` through a temporary file beside it and a rename, so a reader never sees half of it. */
function writeAtomically(file: string, text: string): void {
  tmpCounter += 1
  const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/** The session a check went to: its Orca terminal handle and its pane (`tabId:leafId`), '' when unknown. */
export interface CheckRecipient {
  handle: string
  pane: string
}

/** Records that check `cycle` went to `recipient`. Throws on a write failure. */
export function writeCheckRecipient(stateDir: string, cycle: number, recipient: CheckRecipient): void {
  fs.mkdirSync(stateDir, { recursive: true })
  writeAtomically(path.join(stateDir, CHECK_RECIPIENT_FILE), `${JSON.stringify({ cycle, handle: recipient.handle, pane: recipient.pane })}\n`)
}

/** The recipient record as it is now, to put back with `restoreCheckRecipient` when a delivery fails. */
export function saveCheckRecipient(stateDir: string): string | null {
  const bytes = readSmallFile(path.join(stateDir, CHECK_RECIPIENT_FILE))
  return bytes === null || bytes === 'missing' ? null : bytes.toString('utf8')
}

/** Puts back what `saveCheckRecipient` returned; null removes the record. */
export function restoreCheckRecipient(stateDir: string, saved: string | null): void {
  const file = path.join(stateDir, CHECK_RECIPIENT_FILE)
  if (saved === null) fs.rmSync(file, { force: true })
  else writeAtomically(file, saved)
}

/** The recorded recipient: which check went to which session; null when there is no readable record. */
function readRecipient(stateDir: string): ({ cycle: number } & CheckRecipient) | null {
  const bytes = readSmallFile(path.join(stateDir, CHECK_RECIPIENT_FILE))
  if (bytes === null || bytes === 'missing') return null
  let record: unknown
  try {
    record = JSON.parse(bytes.toString('utf8'))
  } catch {
    return null
  }
  const { cycle, handle, pane } = (record ?? {}) as { cycle?: unknown; handle?: unknown; pane?: unknown }
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  if (typeof cycle !== 'number' || !Number.isSafeInteger(cycle) || cycle < 1) return null
  return { cycle, handle: text(handle), pane: text(pane) }
}

/**
 * The same session: the same handle, or the same pane. Orca gives a terminal a new handle when it
 * restarts while its pane stays (supervisor-handle.ts), and a server keeps the handle it started with.
 */
const sameSession = (a: CheckRecipient, b: CheckRecipient): boolean => (a.handle !== '' && a.handle === b.handle) || (a.pane !== '' && a.pane === b.pane)

const LOCK_FILE = 'completed.lock'
const BUSY = 'Another call is recording a check right now; call again in a moment.'

/**
 * Runs `fn` holding `<stateDir>/completed.lock` (lock-file.ts: a live holder keeps it however long it is
 * suspended), so two servers cannot both check and write the counter and a late call cannot put back an
 * older number. `fn` gets `isMine` to ask right before it writes. Refuses when another call holds it.
 */
function withCounterLock<T>(stateDir: string, fn: (isMine: () => boolean) => T): T {
  const held = tryLock(path.join(stateDir, LOCK_FILE))
  if (!held) throw new TaskRefused(BUSY)
  try {
    return fn(held.isMine)
  } finally {
    held.release()
  }
}

/** Records `cycle` as completed when it is the open check. Returns what the agent reads. */
function completeCheck(io: CheckToolsIo, args: Record<string, unknown>): Record<string, unknown> {
  const cycle = cycleOf(args)
  if (!fs.existsSync(io.stateDir)) throw new TaskRefused('No check is open: Mentat has not sent one yet. Nothing was recorded.')
  return withCounterLock(io.stateDir, (isMine) => {
    const completedFile = path.join(io.stateDir, COMPLETED_FILE)
    const requested = readCounter(path.join(io.stateDir, REQUESTED_FILE))
    const completed = readCounter(completedFile)
    // The wake records the recipient before it delivers a check and the counter after, so the open
    // check is the later of the two.
    const recipient = readRecipient(io.stateDir)
    const open = Math.max(requested, recipient?.cycle ?? 0)
    if (open <= completed) {
      if (cycle === completed) return { recorded: false, cycle, message: `Check ${cycle} is already recorded as completed.` }
      throw new TaskRefused(`No check is open: the last check Mentat sent, ${open}, is already recorded as completed. Nothing was recorded. If Mentat has just started your session with check ${cycle}, call ${CHECK_COMPLETE_TOOL} again in a minute.`)
    }
    if (cycle !== open) throw new TaskRefused(`Check ${cycle} is not the open check: Mentat sent check ${open}. Nothing was recorded.`)
    if (!recipient || recipient.cycle !== cycle || (!recipient.handle && !recipient.pane)) {
      throw new TaskRefused(`Mentat has no record of the session it sent check ${cycle} to, so nothing was recorded. Call ${CHECK_COMPLETE_TOOL} again in a minute: Mentat may still be recording it; otherwise the check will be sent again`)
    }
    if (!sameSession(recipient, io.session())) {
      throw new TaskRefused(`Check ${cycle} was sent to another session: only the supervisor session that received it records it. Nothing was recorded.`)
    }
    if (!isMine()) throw new TaskRefused(BUSY)
    writeAtomically(completedFile, `${cycle}\n`)
    return { recorded: true, cycle, message: `Check ${cycle} is recorded as completed.` }
  })
}

export function createCheckTools(io: CheckToolsIo): ToolGroup {
  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name !== CHECK_COMPLETE_TOOL) throw new TaskRefused(`there is no check tool ${name.slice(0, 60)}`)
    return completeCheck(io, args)
  }
  return { definitions: CHECK_TOOL_DEFINITIONS, instructions: INSTRUCTIONS, call }
}

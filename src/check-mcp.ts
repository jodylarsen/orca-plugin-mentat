/**
 * The check tool of the `mentat` MCP server: how the supervisor records that a scheduled check is done.
 * The supervisor's profile denies Write, Edit and every command that writes a file, so the supervisor
 * cannot write Mentat's completed counter itself. This tool writes that one file and nothing else: the
 * path is fixed here (`<stateDir>/completed`, read by `readCount` in supervisor-state.ts), never taken
 * from the call, and only the check Mentat sent last (`<stateDir>/requested`) may be recorded, and only
 * by the session Mentat sent it to: the wake records that session's terminal handle and pane
 * (`writeCheckRecipient`), and the server compares them with the `ORCA_TERMINAL_HANDLE` and
 * `ORCA_PANE_KEY` Orca gave the terminal the server runs in, which the calling agent cannot change.
 * Reading and writing the counter happen under `completed.lock`, so a late call never puts back an older number.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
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

/** A counter file: 0 when it is missing. Refuses a file that is not a number rather than guessing. */
function readCounter(file: string): number {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8').trim()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw new TaskRefused(`Mentat's ${path.basename(file)} counter cannot be read (${(err as Error).message}), so nothing was recorded`)
  }
  const value = Number(raw)
  if (!COUNT_RE.test(raw) || !Number.isSafeInteger(value)) {
    throw new TaskRefused(`Mentat's ${path.basename(file)} counter does not hold a number, so nothing was recorded; tell the owner`)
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

const MAX_RECIPIENT_BYTES = 4096

/** The session the open check `cycle` was sent to. Refuses when there is no record of it, rather than guessing. */
function recipientOf(stateDir: string, cycle: number): CheckRecipient {
  const file = path.join(stateDir, CHECK_RECIPIENT_FILE)
  let record: unknown
  try {
    const raw = fs.readFileSync(file, 'utf8')
    record = raw.length <= MAX_RECIPIENT_BYTES ? JSON.parse(raw) : null
  } catch {
    record = null
  }
  const { cycle: recorded, handle, pane } = (record ?? {}) as { cycle?: unknown; handle?: unknown; pane?: unknown }
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')
  if (recorded !== cycle || (!text(handle) && !text(pane))) {
    throw new TaskRefused(`Mentat has no record of the session it sent check ${cycle} to, so nothing was recorded; the check will be sent again`)
  }
  return { handle: text(handle), pane: text(pane) }
}

/**
 * The same session: the same handle, or the same pane. Orca gives a terminal a new handle when it
 * restarts while its pane stays (supervisor-handle.ts), and a server keeps the handle it started with.
 */
const sameSession = (a: CheckRecipient, b: CheckRecipient): boolean => (a.handle !== '' && a.handle === b.handle) || (a.pane !== '' && a.pane === b.pane)

const LOCK_FILE = 'completed.lock'
/** A lock older than this was left by a server that stopped while holding it. */
const LOCK_STALE_MS = 10_000

/**
 * Runs `fn` holding `<stateDir>/completed.lock`, so two servers cannot both check and write the counter
 * and a late call cannot put back an older number. Refuses when another call holds it.
 */
function withCounterLock<T>(stateDir: string, fn: () => T): T {
  const lock = path.join(stateDir, LOCK_FILE)
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number
    try {
      fd = fs.openSync(lock, 'wx')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (attempt === 0 && age > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true })
        continue
      }
      throw new TaskRefused('Another call is recording a check right now; call again in a moment.')
    }
    try {
      fs.writeSync(fd, `${process.pid}\n`)
      return fn()
    } finally {
      fs.closeSync(fd)
      fs.rmSync(lock, { force: true })
    }
  }
  throw new TaskRefused('Another call is recording a check right now; call again in a moment.')
}

/** Records `cycle` as completed when it is the open check. Returns what the agent reads. */
function completeCheck(io: CheckToolsIo, args: Record<string, unknown>): Record<string, unknown> {
  const cycle = cycleOf(args)
  if (!fs.existsSync(io.stateDir)) throw new TaskRefused('No check is open: Mentat has not sent one yet. Nothing was recorded.')
  return withCounterLock(io.stateDir, () => {
    const completedFile = path.join(io.stateDir, COMPLETED_FILE)
    const requested = readCounter(path.join(io.stateDir, REQUESTED_FILE))
    const completed = readCounter(completedFile)
    if (cycle === completed) return { recorded: false, cycle, message: `Check ${cycle} is already recorded as completed.` }
    if (requested <= completed) throw new TaskRefused(`No check is open: the last check Mentat sent, ${requested}, is already recorded as completed. Nothing was recorded.`)
    if (cycle !== requested) throw new TaskRefused(`Check ${cycle} is not the open check: Mentat sent check ${requested}. Nothing was recorded.`)
    if (!sameSession(recipientOf(io.stateDir, cycle), io.session())) {
      throw new TaskRefused(`Check ${cycle} was sent to another session: only the supervisor session that received it records it. Nothing was recorded.`)
    }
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

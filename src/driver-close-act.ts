/**
 * Closing one finished session. Order, fixed: read the session again (still done, same terminal, not
 * active since the plan, no unsent text), write the record that lets the owner find and resume it, read
 * that record back, and only then close the terminal. A step that fails or is unsure stops the close.
 * Never throws.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readOwnerDraft } from './driver-facts'
import { cleanText, errorText } from './driver-scrub'
import { writeJsonAtomic } from './driver-store'
import { OrcaCliError, type CliRunner } from './supervisor-state'

export const CLOSED_DIR = 'closed-sessions'
const LAST_MESSAGE_KEPT = 2_000

export interface CloseActDeps {
  cli: CliRunner
  /** The driver's private folder; records go to `<dir>/closed-sessions/`. */
  dir: string
  now: () => number
  /** Asked right before the close is sent: false when the driver may not close this session any more. */
  stillAllowed?: () => boolean
}

export interface CloseTarget {
  host: string
  sessionId: string
  handle: string
  agent?: string
  label?: string
  project: string
  worktreePath: string
  reason: 'no-work' | 'duplicate'
  /** When the session went idle, as the plan saw it; activity after this stops the close. */
  idleSince?: number
}

/** `unknown`: the close was sent and may have happened; its record stays. */
/** `held`: a state of the session stopped it (text typed, activity, permission withdrawn); nothing went wrong. */
export type CloseResult = { closed: true } | { closed: false; why: string; unknown?: true; held?: true }

const fail = (why: string): CloseResult => ({ closed: false, why })
const held = (why: string): CloseResult => ({ closed: false, why, held: true })

/** The codes of an answer that says Orca did not close the terminal. Any other failure may have got through. */
const REFUSED_CODES: ReadonlySet<string> = new Set(['action_failed', 'terminal_not_found', 'permission_denied'])

/** Nothing was closed: the record that says it would is removed. */
function dropRecord(file: string, why: string, isHeld = false): CloseResult {
  fs.rmSync(file, { force: true })
  return isHeld ? held(why) : fail(why)
}

function row(answer: unknown, sessionId: string): Record<string, unknown> | undefined {
  const agents = (answer as { agents?: unknown } | null)?.agents
  if (!Array.isArray(agents)) return undefined
  return agents.find((a): a is Record<string, unknown> => a !== null && typeof a === 'object' && (a as { orcaSessionId?: unknown }).orcaSessionId === sessionId)
}

/** The session as Orca lists it now, or the reason it may not be closed. */
async function freshRow(deps: CloseActDeps, t: CloseTarget): Promise<Record<string, unknown> | string> {
  const answer = await deps.cli(['agent', 'list', '--environment', 'local'])
  if (!Array.isArray((answer as { agents?: unknown } | null)?.agents)) throw new Error('the session list has no agents in it')
  const found = row(answer, t.sessionId)
  if (!found) return 'Orca no longer lists the session'
  if (found.state !== 'done') return 'the agent is no longer done'
  if (found.terminalHandle !== t.handle) return 'the session is not in the terminal that was planned'
  // A terminal can hold another agent session since a restart in it: closing the terminal would end that one too.
  const agents = (answer as { agents: unknown[] }).agents
  if (agents.some((a) => a !== null && typeof a === 'object' && (a as Record<string, unknown>).terminalHandle === t.handle && (a as Record<string, unknown>).orcaSessionId !== t.sessionId)) return 'another session is listed in the same terminal'
  if (t.idleSince !== undefined && (typeof found.updatedAt !== 'number' || !Number.isFinite(found.updatedAt))) return 'it is not known when the session last did something'
  if (t.idleSince !== undefined && typeof found.updatedAt === 'number' && found.updatedAt > t.idleSince) return 'the session was active again'
  return found
}

/** The record's file. The session ID is a file name here, so anything but a plain name is refused by the caller. */
const recordFile = (deps: CloseActDeps, t: CloseTarget): string => path.join(deps.dir, CLOSED_DIR, `${deps.now()}-${t.sessionId}.json`)
const isPlainName = (id: string): boolean => /^[A-Za-z0-9._-]{1,128}$/.test(id) && !id.includes('..')

function writeRecord(deps: CloseActDeps, t: CloseTarget, found: Record<string, unknown>): { file: string } | string {
  // Scrubbed whole first: a secret cut in two by the length limit would lose the prefix the scrubber knows it by.
  const message = typeof found.lastAssistantMessage === 'string' ? cleanText(found.lastAssistantMessage).slice(-LAST_MESSAGE_KEPT) : null
  const file = recordFile(deps, t)
  const record = {
    closedAt: deps.now(),
    reason: t.reason,
    host: t.host,
    sessionId: t.sessionId,
    handle: t.handle,
    agent: t.agent ?? null,
    label: t.label ? cleanText(t.label) : null,
    project: t.project,
    worktreePath: t.worktreePath,
    lastMessage: message,
    // Orca has no command that resumes a session: this reads what it said. Resume it with the agent tool's own resume, by this ID.
    readWith: `orca agent read orca_session_id:${t.sessionId}`
  }
  try {
    writeJsonAtomic(file, record)
    fs.chmodSync(file, 0o600)
    const back: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if ((back as { sessionId?: unknown }).sessionId === t.sessionId) return { file }
    fs.rmSync(file, { force: true })
    return 'the record did not read back'
  } catch (err: unknown) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // The file may not exist; the reason below is the one that matters.
    }
    return `the record could not be written: ${errorText(err)}`
  }
}

export async function closeFinishedSession(deps: CloseActDeps, t: CloseTarget): Promise<CloseResult> {
  try {
    const found = await freshRow(deps, t)
    if (typeof found === 'string') return held(found)
    const draft = await readOwnerDraft(deps.cli, t.handle)
    if (draft === true) return held('unsent text appeared in the terminal')
    if (draft === null) return fail('unsent text could not be looked for')
    if (!isPlainName(t.sessionId)) return fail('the session ID is not a plain name')
    const written = writeRecord(deps, t, found)
    if (typeof written === 'string') return fail(written)
    // Looked at once more right before the close, so that the window for text typed meanwhile is as short as Orca allows:
    // Orca has no close that checks the draft itself.
    let closeSent = false
    try {
      const last = await freshRow(deps, t)
      if (typeof last === 'string') return dropRecord(written.file, last, true)
      const draftAgain = await readOwnerDraft(deps.cli, t.handle)
      if (draftAgain !== false) return dropRecord(written.file, draftAgain === true ? 'unsent text appeared in the terminal' : 'unsent text could not be looked for', draftAgain === true)
      if (deps.stillAllowed && !deps.stillAllowed()) return dropRecord(written.file, 'the driver may not close this session any more', true)
      closeSent = true
      await deps.cli(['terminal', 'close', '--environment', 'local', '--terminal', t.handle])
      return { closed: true }
    } catch (err: unknown) {
      // Before the close was sent nothing closed, so the record would say otherwise.
      if (!closeSent) return dropRecord(written.file, errorText(err))
      // After it, the call may have got through (a timeout, a lost answer, a queued close): the record stays, unless Orca itself refused it.
      if (err instanceof OrcaCliError && REFUSED_CODES.has(err.code)) return dropRecord(written.file, errorText(err))
      return { closed: false, why: `it is not known whether the terminal closed: ${errorText(err)}`, unknown: true }
    }
  } catch (err: unknown) {
    return fail(errorText(err))
  }
}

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
import type { CliRunner } from './supervisor-state'

export const CLOSED_DIR = 'closed-sessions'
const LAST_MESSAGE_KEPT = 2_000

export interface CloseActDeps {
  cli: CliRunner
  /** The driver's private folder; records go to `<dir>/closed-sessions/`. */
  dir: string
  now: () => number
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

export type CloseResult = { closed: true } | { closed: false; why: string }

const fail = (why: string): CloseResult => ({ closed: false, why })

function row(answer: unknown, sessionId: string): Record<string, unknown> | undefined {
  const agents = (answer as { agents?: unknown } | null)?.agents
  if (!Array.isArray(agents)) return undefined
  return agents.find((a): a is Record<string, unknown> => a !== null && typeof a === 'object' && (a as { orcaSessionId?: unknown }).orcaSessionId === sessionId)
}

/** The session as Orca lists it now, or the reason it may not be closed. */
async function freshRow(deps: CloseActDeps, t: CloseTarget): Promise<Record<string, unknown> | string> {
  const found = row(await deps.cli(['agent', 'list', '--environment', 'local']), t.sessionId)
  if (!found) return 'Orca no longer lists the session'
  if (found.state !== 'done') return 'the agent is no longer done'
  if (found.terminalHandle !== t.handle) return 'the session is not in the terminal that was planned'
  if (t.idleSince !== undefined && typeof found.updatedAt === 'number' && found.updatedAt > t.idleSince) return 'the session was active again'
  return found
}

function writeRecord(deps: CloseActDeps, t: CloseTarget, found: Record<string, unknown>): string | null {
  const message = typeof found.lastAssistantMessage === 'string' ? found.lastAssistantMessage.slice(-LAST_MESSAGE_KEPT) : null
  const file = path.join(deps.dir, CLOSED_DIR, `${deps.now()}-${t.sessionId}.json`)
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
    lastMessage: message === null ? null : cleanText(message),
    resume: `orca agent read orca_session_id:${t.sessionId}`
  }
  try {
    writeJsonAtomic(file, record)
    fs.chmodSync(file, 0o600)
    const back: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    return (back as { sessionId?: unknown }).sessionId === t.sessionId ? null : 'the record did not read back'
  } catch (err: unknown) {
    return `the record could not be written: ${errorText(err)}`
  }
}

export async function closeFinishedSession(deps: CloseActDeps, t: CloseTarget): Promise<CloseResult> {
  try {
    const found = await freshRow(deps, t)
    if (typeof found === 'string') return fail(found)
    const draft = await readOwnerDraft(deps.cli, t.handle)
    if (draft === true) return fail('unsent text appeared in the terminal')
    if (draft === null) return fail('unsent text could not be looked for')
    const problem = writeRecord(deps, t, found)
    if (problem) return fail(problem)
    await deps.cli(['terminal', 'close', '--environment', 'local', '--terminal', t.handle])
    return { closed: true }
  } catch (err: unknown) {
    return fail(errorText(err))
  }
}

/**
 * Follow a picked supervisor session across a restart (docs/session-driver.md section 2). Orca gives a
 * terminal session a new handle at every restart; its `orcaSessionId` and its pane (`tabId:leafId`) stay.
 * Pure: the lists come in, the answer goes out, nothing is guessed.
 */

type Row = Record<string, unknown>

/** What is known of a session that was seen live; kept so that it can be found again under another handle. */
export interface SessionIdentityRecord {
  handle: string
  sessionId?: string
  /** `tabId:leafId` of the terminal. */
  paneKey?: string
  worktreePath?: string
  title?: string
}

export type HandleResolution =
  | { kind: 'live'; handle: string }
  /** Found again under another handle; `by` says which mark matched. */
  | { kind: 'moved'; handle: string; by: 'session' | 'pane' | 'worktree-title' }
  /** Identified, and listed, but not connected and writable now: it is not replaced by a weaker match. */
  | { kind: 'unavailable'; handle: string; /** True when the terminal is the session but has another role. */ reserved?: true }
  | { kind: 'ambiguous'; candidates: number }
  | { kind: 'gone' }

/** What a pass keeps of the picked session: `target` is the handle as picked, `identity` the session as last seen live. */
export interface StoredSupervisorIdentity {
  target: string
  identity: SessionIdentityRecord
}

export interface SupervisorIdentityStore {
  read: () => StoredSupervisorIdentity | undefined
  write: (value: StoredSupervisorIdentity) => void
}

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
const rowsOf = (list: readonly unknown[]): Row[] => list.filter(isRow)
const isUsable = (t: Row): boolean => t.connected === true && t.writable === true
const paneOf = (t: Row): string => `${t.tabId}:${t.leafId}`

/** The identity of a live terminal session; the session ID is absent while it has no agent row. */
export function identityOf(handle: string, agents: readonly unknown[], terminals: readonly unknown[]): SessionIdentityRecord {
  const terminal = rowsOf(terminals).find((t) => t.handle === handle)
  const agent = rowsOf(agents).find((a) => a.terminalHandle === handle)
  return {
    handle,
    ...(typeof agent?.orcaSessionId === 'string' && agent.orcaSessionId !== '' ? { sessionId: agent.orcaSessionId } : {}),
    ...(terminal && terminal.tabId && terminal.leafId ? { paneKey: paneOf(terminal) } : {}),
    ...(typeof terminal?.worktreePath === 'string' && terminal.worktreePath !== '' ? { worktreePath: terminal.worktreePath } : {}),
    ...(typeof terminal?.title === 'string' && terminal.title ? { title: terminal.title } : {})
  }
}

/**
 * Where the recorded session is now. The handle itself first; then the session ID, the pane, and last the
 * worktree with the title. A step answers only with exactly one listed terminal: with two it stops as
 * `ambiguous` and no weaker step may pick one of them, and with none the next step is tried. A terminal that a
 * stronger mark identifies but that is not connected and writable is `unavailable`, never replaced by a
 * lookalike. A terminal whose agent is another session than the recorded one is no candidate of the pane or
 * title step. `taken`: handles with another role, which are never it.
 */
export function resolveSessionHandle(record: SessionIdentityRecord, agents: readonly unknown[], terminals: readonly unknown[], taken: ReadonlySet<string> = new Set()): HandleResolution {
  const everyone = rowsOf(terminals).filter((t) => typeof t.handle === 'string' && t.handle !== '')
  const listed = everyone.filter((t) => !taken.has(String(t.handle)))
  const sessionsOf = new Map<string, Set<string>>()
  for (const a of rowsOf(agents)) {
    const handle = String(a.terminalHandle ?? '')
    if (handle && typeof a.orcaSessionId === 'string' && a.orcaSessionId) sessionsOf.set(handle, (sessionsOf.get(handle) ?? new Set()).add(a.orcaSessionId))
  }
  const hasRecorded = (t: Row): boolean => Boolean(record.sessionId) && Boolean(sessionsOf.get(String(t.handle))?.has(record.sessionId as string))
  const isOther = (t: Row): boolean => Boolean(record.sessionId) && (sessionsOf.get(String(t.handle))?.size ?? 0) > 0 && !hasRecorded(t)
  const bySession = record.sessionId ? listed.filter(hasRecorded) : []
  // The recorded session is listed, but only on a terminal with another role: nothing weaker may stand in for it.
  const reserved = record.sessionId && bySession.length === 0 ? everyone.find(hasRecorded) : undefined
  if (reserved) return { kind: 'unavailable', handle: String(reserved.handle), reserved: true }
  // A handle that now belongs to another session is not the recorded one. Nor is one that shows no session while the
  // recorded session is listed elsewhere. A new agent in the very pane that was recorded, with the recorded session
  // listed nowhere, is the same terminal.
  const own = listed.find((t) => {
    if (t.handle !== record.handle) return false
    if (bySession.length > 0) return bySession.includes(t)
    const samePane = !record.paneKey || paneOf(t) === record.paneKey
    // A handle with no agent row to confirm it must sit in the recorded pane; a new agent in that pane is the same terminal.
    return samePane && (!isOther(t) || Boolean(record.paneKey))
  })
  if (own) return isUsable(own) ? { kind: 'live', handle: record.handle } : { kind: 'unavailable', handle: record.handle }
  const steps: Array<['session' | 'pane' | 'worktree-title', Row[]]> = []
  if (record.sessionId) steps.push(['session', bySession])
  if (record.paneKey) steps.push(['pane', listed.filter((t) => paneOf(t) === record.paneKey && !isOther(t))])
  if (!record.sessionId && record.worktreePath && record.title) steps.push(['worktree-title', listed.filter((t) => t.worktreePath === record.worktreePath && t.title === record.title && !isOther(t))])
  for (const [by, found] of steps) {
    if (found.length > 1) return { kind: 'ambiguous', candidates: found.length }
    if (found.length === 1) return isUsable(found[0]) ? { kind: 'moved', handle: String(found[0].handle), by } : { kind: 'unavailable', handle: String(found[0].handle) }
  }
  return { kind: 'gone' }
}

export interface FollowedSession {
  /** The terminal to send as; '' when none can be. */
  handle: string
  /** Why there is none, for the owner. */
  why?: string
  /** The terminal that is the picked session though it cannot be sent to now; it keeps its role and no other takes it. */
  identified?: string
}

/**
 * The picked session `target` as it is now, with the record of it kept up to date. The picked handle counts
 * first while it is live; what is stored is not replaced by a match made by worktree and title alone, and a
 * mark the listing lacks for a moment (a missing agent row) is kept from the earlier record.
 */
export function followSession(
  target: string,
  store: SupervisorIdentityStore | undefined,
  agents: readonly unknown[],
  terminals: readonly unknown[],
  taken: ReadonlySet<string> = new Set(),
  /** False when a list was cut: only the handle last confirmed counts then, since a lookalike cannot be told from the session. */
  complete = true
): FollowedSession {
  let stored: StoredSupervisorIdentity | undefined
  try {
    stored = store?.read()
  } catch (err: unknown) {
    // A record that is there and cannot be read says who the session is: without it a recycled handle could be taken for it.
    return { handle: '', why: `the record of the picked session ${target} cannot be read (${err instanceof Error ? err.message : String(err)}); remove driver/supervisor-identity.json to start it again` }
  }
  const bound = stored?.target === target ? stored.identity : undefined
  // The last confirmed handle comes first: the picked one may have been given to another terminal since.
  const resolution = resolveSessionHandle(bound ?? { handle: target }, agents, terminals, taken)
  if (!complete && resolution.kind !== 'live') return { handle: '', why: `the terminal or agent list is cut, so the picked session ${target} cannot be told from a lookalike` }
  if (resolution.kind === 'ambiguous') return { handle: '', why: `${resolution.candidates} live sessions match the picked session ${target}, which Orca no longer lists under that handle` }
  if (resolution.kind === 'gone') return { handle: '', why: `the picked session ${target} is not listed any more and nothing identifies it again` }
  if (resolution.kind === 'unavailable' && resolution.reserved) return { handle: '', why: `the picked session ${target} runs in ${resolution.handle}, which has another role (a question or briefing session)` }
  if (resolution.kind === 'unavailable') return { handle: '', identified: resolution.handle, why: `the picked session ${target} is listed as ${resolution.handle} but is not connected and writable` }
  const seen = identityOf(resolution.handle, agents, terminals)
  const merged = bound ? { ...bound, ...seen } : seen
  // Several agent rows for one terminal: the recorded session stays while it is among them.
  const rows = rowsOf(agents).filter((a) => a.terminalHandle === resolution.handle)
  if (bound?.sessionId && rows.some((a) => a.orcaSessionId === bound.sessionId)) merged.sessionId = bound.sessionId
  // A match by worktree and title alone is used, never stored: it is a guess that happens to be unique.
  const isGuess = resolution.kind === 'moved' && resolution.by === 'worktree-title'
  if (complete && !isGuess && (stored?.target !== target || JSON.stringify(merged) !== JSON.stringify(stored.identity))) store?.write({ target, identity: merged })
  return { handle: resolution.handle }
}

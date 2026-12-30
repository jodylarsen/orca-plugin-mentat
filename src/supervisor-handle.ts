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
  | { kind: 'ambiguous'; candidates: number }
  | { kind: 'gone' }

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
const rowsOf = (list: readonly unknown[]): Row[] => list.filter(isRow)
const isUsable = (t: Row): boolean => t.connected === true && t.writable === true && typeof t.handle === 'string' && t.handle !== ''
const paneOf = (t: Row): string => `${t.tabId}:${t.leafId}`

/** The identity of a live terminal session, to keep; undefined while it has no agent row. */
export function identityOf(handle: string, agents: readonly unknown[], terminals: readonly unknown[]): SessionIdentityRecord {
  const terminal = rowsOf(terminals).find((t) => t.handle === handle)
  const agent = rowsOf(agents).find((a) => a.terminalHandle === handle)
  return {
    handle,
    ...(typeof agent?.orcaSessionId === 'string' ? { sessionId: agent.orcaSessionId } : {}),
    ...(terminal && terminal.tabId && terminal.leafId ? { paneKey: paneOf(terminal) } : {}),
    ...(typeof terminal?.worktreePath === 'string' ? { worktreePath: terminal.worktreePath } : {}),
    ...(typeof terminal?.title === 'string' && terminal.title ? { title: terminal.title } : {})
  }
}

/**
 * Where the recorded session is now. The handle itself first; then the session ID, the pane, and last the
 * worktree with the title. Each step answers only with exactly one session: two candidates are never
 * chosen between, and a step that finds none leaves the next one to try.
 */
export function resolveSessionHandle(record: SessionIdentityRecord, agents: readonly unknown[], terminals: readonly unknown[]): HandleResolution {
  const usable = rowsOf(terminals).filter(isUsable)
  if (usable.some((t) => t.handle === record.handle)) return { kind: 'live', handle: record.handle }
  const steps: Array<['session' | 'pane' | 'worktree-title', Row[]]> = []
  if (record.sessionId) {
    const handles = new Set(rowsOf(agents).filter((a) => a.orcaSessionId === record.sessionId).map((a) => String(a.terminalHandle ?? '')))
    steps.push(['session', usable.filter((t) => handles.has(String(t.handle)))])
  }
  if (record.paneKey) steps.push(['pane', usable.filter((t) => paneOf(t) === record.paneKey)])
  if (record.worktreePath && record.title) steps.push(['worktree-title', usable.filter((t) => t.worktreePath === record.worktreePath && t.title === record.title)])
  let ambiguous = 0
  for (const [by, found] of steps) {
    if (found.length === 1) return { kind: 'moved', handle: String(found[0].handle), by }
    ambiguous = Math.max(ambiguous, found.length)
  }
  return ambiguous > 1 ? { kind: 'ambiguous', candidates: ambiguous } : { kind: 'gone' }
}

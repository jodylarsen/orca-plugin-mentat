/**
 * What the owner is told about the driver's own folder (docs/session-driver.md section 6). It is about the
 * driver and no session, so it goes out in both modes. Pure: the runner does the telling and keeps the
 * answer in the heartbeat, so that a reload repeats nothing.
 */
import type { DirState } from './driver-private-dir'

const DAY_MS = 24 * 60 * 60_000
/** A folder that keeps being opened is told of this often; the journal has a line for every time. */
export const TOLD_AGAIN_MS = DAY_MS
/** How long the Driver tab says that the folder was closed. */
export const CLOSED_SHOWN_MS = 7 * DAY_MS

export interface FolderState extends DirState {
  /** When the driver closed the folder, which others could write in, since a pass last asked. */
  closedAt?: number
}

/** Kept in the heartbeat. */
export interface FolderHealth {
  /** Others may write in the folder, and the owner was notified of it. */
  unsafe?: true
  /** When the driver last closed it. */
  closedAt?: number
  /** When the owner was last notified of a closing. */
  toldAt?: number
  /** The line about the closing, for a reader of the file; never read back. */
  text?: string
}

export interface FolderNews {
  health?: FolderHealth
  notify: string[]
  journal: string[]
}

const isTime = (value: unknown): value is number => typeof value === 'number' && !Number.isNaN(new Date(value).getTime())

/** What a stored heartbeat tells. Losing it costs a repeated notification, nothing else. */
export function storedFolder(value: unknown): FolderHealth | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { unsafe, closedAt, toldAt } = value as Record<string, unknown>
  const closed = isTime(closedAt) ? { closedAt, toldAt: isTime(toldAt) ? toldAt : closedAt } : {}
  const health: FolderHealth = { ...(unsafe === true ? { unsafe } : {}), ...closed }
  return Object.keys(health).length > 0 ? health : undefined
}

export function closedText(dir: string, at: number): string {
  const [date, time] = new Date(at).toISOString().split('T')
  return `the driver's folder ${dir} could be changed by other users of this machine. The driver closed it on ${date} at ${time.slice(0, 5)} UTC. Check that the approved project rules are the ones you approved.`
}

/** The line for the Driver tab, or ''. */
export const folderLine = (dir: string, health: FolderHealth | undefined): string => (health?.closedAt === undefined ? '' : closedText(dir, health.closedAt))

/** The last closing after this pass, while it is shown. */
function closing(before: FolderHealth | undefined, closedAt: number | undefined, now: number): { health: FolderHealth; isNews: boolean } {
  if (closedAt !== undefined) {
    const isNews = before?.toldAt === undefined || closedAt - before.toldAt >= TOLD_AGAIN_MS
    return { health: { closedAt, toldAt: isNews ? closedAt : before.toldAt }, isNews }
  }
  const isShown = before?.closedAt !== undefined && now - before.closedAt < CLOSED_SHOWN_MS
  return { health: isShown ? { closedAt: before.closedAt, toldAt: before.toldAt } : {}, isNews: false }
}

export function trackFolder(stored: unknown, { problem, unsafe, closedAt }: FolderState, { dir, now }: { dir: string; now: number }): FolderNews {
  const before = storedFolder(stored)
  const closed = closing(before, closedAt, now)
  const text = folderLine(dir, closed.health)
  const health: FolderHealth = { ...(unsafe ? { unsafe: true } : {}), ...closed.health, ...(text ? { text } : {}) }
  return {
    ...(Object.keys(health).length > 0 ? { health } : {}),
    notify: [
      ...(closed.isNews ? [text] : []),
      ...(unsafe && !before?.unsafe ? [`${problem}. Until only you can write there, the driver sends and runs nothing and tells you nothing about a session.`] : [])
    ],
    journal: closedAt === undefined ? [] : [text]
  }
}

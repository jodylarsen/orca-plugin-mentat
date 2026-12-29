/**
 * What the owner is told about the driver's own folder (docs/session-driver.md section 6). It is about the
 * driver and no session, so it goes out in both modes. Pure: the runner does the telling.
 *
 * What the owner was told is kept in the memory of this process alone: whoever could write in the folder
 * could also write into the heartbeat there that everything was told. So after a restart a folder that is
 * still open is told of once more. The heartbeat only keeps the line about the last closing on the tab.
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

/** Kept in the heartbeat while the closing is shown. */
export interface FolderHealth {
  /** When the driver last closed it. */
  closedAt: number
  /** The line about it, for a reader of the file; never read back. */
  text: string
}

/** What this process told the owner. */
export interface FolderTold {
  /** Others may write in the folder, and the owner was notified of it. */
  unsafe?: true
  /** When the driver last closed it. */
  closedAt?: number
  /** Which closing the owner was last notified of. */
  toldAt?: number
}

export interface FolderNews {
  told: FolderTold
  health?: FolderHealth
  notify: string[]
  journal: string[]
}

export function closedText(dir: string, at: number): string {
  const [date, time] = new Date(at).toISOString().split('T')
  return `the driver's folder ${dir} could be changed by other users of this machine. The driver closed it on ${date} at ${time.slice(0, 5)} UTC. Check that the approved project rules are the ones you approved.`
}

/** The last closing, from memory or else from the stored heartbeat, while it is shown. One that is still to come was not written by the driver. */
export function shownClosing({ closedAt }: FolderTold, stored: unknown, { dir, now }: { dir: string; now: number }): FolderHealth | undefined {
  const at: unknown = closedAt ?? (typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>).closedAt : undefined)
  const isShown = typeof at === 'number' && at <= now && now - at < CLOSED_SHOWN_MS
  return isShown ? { closedAt: at, text: closedText(dir, at) } : undefined
}

export function trackFolder(before: FolderTold, stored: unknown, { problem, unsafe, closedAt }: FolderState, place: { dir: string; now: number }): FolderNews {
  // A time still to come is of a clock that was set back since.
  const toldAt = before.toldAt !== undefined && before.toldAt <= place.now ? before.toldAt : undefined
  const isNews = closedAt !== undefined && (toldAt === undefined || closedAt - toldAt >= TOLD_AGAIN_MS)
  const last = isNews ? closedAt : toldAt
  const shownAt = closedAt ?? before.closedAt
  const told: FolderTold = { ...(unsafe ? { unsafe: true } : {}), ...(shownAt !== undefined ? { closedAt: shownAt } : {}), ...(last !== undefined ? { toldAt: last } : {}) }
  const health = shownClosing(told, stored, place)
  const text = closedAt === undefined ? [] : [closedText(place.dir, closedAt)]
  return {
    told,
    ...(health ? { health } : {}),
    notify: [
      ...(isNews ? text : []),
      ...(unsafe && !before.unsafe ? [`${problem}. Until only you can write there, the driver sends and runs nothing and tells you nothing about a session.`] : [])
    ],
    journal: text
  }
}

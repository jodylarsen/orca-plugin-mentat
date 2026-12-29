/**
 * What the owner is told about the driver's own folder (docs/session-driver.md section 6). It is about the
 * driver and no session, so it goes out in both modes. Pure: the runner does the telling and keeps the
 * answer in the heartbeat, so that a reload repeats nothing.
 */
import type { DirState } from './driver-private-dir'

/** Kept in the heartbeat. */
export interface FolderHealth {
  /** Others may write in the folder, and the owner was notified of it. */
  unsafe?: true
}

export interface FolderNews {
  health?: FolderHealth
  notify: string[]
}

/** What a stored heartbeat tells. Losing it costs a repeated notification, nothing else. */
export function storedFolder(value: unknown): FolderHealth | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  return (value as Record<string, unknown>).unsafe === true ? { unsafe: true } : undefined
}

export function trackFolder(stored: unknown, { problem, unsafe }: DirState): FolderNews {
  if (!unsafe) return { notify: [] }
  const isNews = !storedFolder(stored)?.unsafe
  return { health: { unsafe: true }, notify: isNews ? [`${problem}. Until only you can write there, the driver sends and runs nothing and tells you nothing about a session.`] : [] }
}

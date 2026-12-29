/** Where a session is: its host, and the folder a path means. */
import fs from 'node:fs'
import path from 'node:path'

/** The host name of this machine's own sessions. */
export const LOCAL_HOST = 'local'

/** The folder a path stands for, links resolved, so that two spellings of one worktree are the same. */
export function canonicalPath(folder: string): string {
  try {
    return fs.realpathSync.native(folder)
  } catch {
    // Not there, or not to be read: compared as it is written.
    return path.resolve(folder)
  }
}

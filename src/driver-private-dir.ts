/** A folder of the driver that only its owner may open (docs/session-driver.md section 6). */
import fs from 'node:fs'

const OWNER_ONLY = 0o700
const OTHERS = 0o077

/** Creates the folder for the owner alone, and closes one that was open to others. Windows relies on the folder's own permissions. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: OWNER_ONLY })
  if (process.platform === 'win32' || (fs.statSync(dir).mode & OTHERS) === 0) return
  try {
    fs.chmodSync(dir, OWNER_ONLY)
  } catch {
    // A file system without modes, or somebody else's folder: the driver works all the same.
  }
}

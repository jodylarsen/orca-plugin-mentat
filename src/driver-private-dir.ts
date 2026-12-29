/**
 * A folder of the driver that only its owner may open (docs/session-driver.md section 6). Whoever may
 * write there can replace the approved rules together with their hash, so the answer says whether the
 * driver may act on what the folder holds.
 */
import fs from 'node:fs'
import { errorText } from './driver-scrub'

const OWNER_ONLY = 0o700
const OTHERS = 0o077
const OTHERS_WRITE = 0o022

export interface DirState {
  /** Why the folder is not the owner's alone, for the owner to read; null when it is. */
  problem: string | null
  /** Somebody else may change what is in it: no message and no gate run rests on it. */
  unsafe: boolean
}

export interface DirCalls {
  platform: NodeJS.Platform
  /** This process's user; undefined where there is no such number. */
  uid: number | undefined
  mkdir: (dir: string, mode: number) => void
  stat: (dir: string) => { mode: number; uid: number }
  chmod: (dir: string, mode: number) => void
}

const realCalls = (): DirCalls => ({
  platform: process.platform,
  uid: process.getuid?.(),
  mkdir: (dir, mode) => void fs.mkdirSync(dir, { recursive: true, mode }),
  stat: (dir) => fs.statSync(dir),
  chmod: (dir, mode) => fs.chmodSync(dir, mode)
})

const PRIVATE: DirState = { problem: null, unsafe: false }

/**
 * Creates the folder for the owner alone, closes one that was open to others, and looks whether that
 * worked: some file systems have no modes and say nothing. Windows has none either, so there only the
 * creation is checked, and who may write follows from the folder above. Throws when the folder cannot
 * be made or looked at.
 */
export function ensurePrivateDir(dir: string, calls: DirCalls = realCalls()): DirState {
  calls.mkdir(dir, OWNER_ONLY)
  if (calls.platform === 'win32') return PRIVATE
  const found = calls.stat(dir)
  if (calls.uid !== undefined && found.uid !== calls.uid) return { problem: `the driver's folder ${dir} belongs to another user of this machine (${found.uid})`, unsafe: true }
  if ((found.mode & OTHERS) === 0) return PRIVATE
  let why = 'the file system keeps the mode'
  try {
    calls.chmod(dir, OWNER_ONLY)
  } catch (err: unknown) {
    why = errorText(err)
  }
  const { mode } = calls.stat(dir)
  if ((mode & OTHERS) === 0) return PRIVATE
  const unsafe = (mode & OTHERS_WRITE) !== 0
  return { problem: `the driver's folder ${dir} can be ${unsafe ? 'changed' : 'read'} by other users of this machine and could not be closed (${why})`, unsafe }
}

/** The same without an exception: a folder that cannot be looked at is not safe. */
export function privateDirState(dir: string): DirState {
  try {
    return ensurePrivateDir(dir)
  } catch (err: unknown) {
    return { problem: `the driver's folder ${dir} could not be checked: ${errorText(err)}`, unsafe: true }
  }
}

/** Why nothing may rest on what is in the folder, or null. */
export function unsafeDir(dir: string): string | null {
  const { problem, unsafe } = privateDirState(dir)
  return unsafe ? problem : null
}

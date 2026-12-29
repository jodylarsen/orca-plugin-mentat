/** Removes old gate logs and archived records of the session driver, once a day at most. */
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic, type DriverPaths } from './driver-store'

const DAY_MS = 24 * 60 * 60_000
export const GATE_LOG_DAYS = 14
export const ARCHIVE_DAYS = 30
const STAMP_FILE = 'cleanup.json'

export interface CleanupFs {
  readdir: (dir: string) => string[]
  /** Never follows a link. */
  lstat: (file: string) => { isFile(): boolean; isDirectory(): boolean; mtimeMs: number }
  unlink: (file: string) => void
  /** Removes an empty folder only. */
  rmdir: (dir: string) => void
}

export const nodeCleanupFs: CleanupFs = {
  readdir: (dir) => fs.readdirSync(dir),
  lstat: (file) => fs.lstatSync(file),
  unlink: (file) => fs.unlinkSync(file),
  rmdir: (dir) => fs.rmdirSync(dir)
}

interface Run {
  files: CleanupFs
  onError: (what: string) => void
}

function attempt<T>(run: Run, what: string, task: () => T): T | undefined {
  try {
    return task()
  } catch (err: unknown) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) run.onError(`${what}: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

/** The entries of a real folder. A link in its place is not followed. */
function entriesOf(run: Run, dir: string): string[] {
  return attempt(run, dir, () => (run.files.lstat(dir).isDirectory() ? run.files.readdir(dir) : [])) ?? []
}

/** Remove the plain files in `dir` last written before `before`; links and folders stay. */
function removeOldFiles(run: Run, dir: string, before: number): void {
  for (const name of entriesOf(run, dir)) {
    const file = path.join(dir, name)
    attempt(run, file, () => {
      const stat = run.files.lstat(file)
      if (stat.isFile() && stat.mtimeMs < before) run.files.unlink(file)
    })
  }
}

function lastCleanup(stampFile: string): number {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(stampFile, 'utf8'))
    const at = typeof raw === 'object' && raw !== null && 'at' in raw ? raw.at : 0
    return typeof at === 'number' ? at : 0
  } catch {
    // Never cleaned up, or the note is damaged: a clean-up is due.
    return 0
  }
}

/** Gate logs older than 14 days and archived records older than 30 days. Never throws; true when it ran. */
export function cleanUpDriverFiles(input: { paths: DriverPaths; now: number; files?: CleanupFs; onError: (what: string) => void }): boolean {
  const { paths, now, files = nodeCleanupFs, onError } = input
  const stampFile = path.join(paths.dir, STAMP_FILE)
  if (now - lastCleanup(stampFile) < DAY_MS) return false
  const run: Run = { files, onError }
  // Noted first, so a clean-up that always fails is not tried at every pass.
  attempt(run, stampFile, () => writeJsonAtomic(stampFile, { at: now }))
  for (const name of entriesOf(run, paths.gateLogsDir)) {
    const dir = path.join(paths.gateLogsDir, name)
    if (attempt(run, dir, () => files.lstat(dir).isDirectory()) !== true) continue
    removeOldFiles(run, dir, now - GATE_LOG_DAYS * DAY_MS)
    if (entriesOf(run, dir).length === 0) attempt(run, dir, () => files.rmdir(dir))
  }
  removeOldFiles(run, paths.archiveDir, now - ARCHIVE_DAYS * DAY_MS)
  return true
}

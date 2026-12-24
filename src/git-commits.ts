import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { promisify } from 'node:util'
import { errorMessage } from './supervisor-state'

const execFileAsync = promisify(execFile)

/** At most this many hashes are looked up per document. */
export const MAX_COMMIT_LOOKUPS = 20
/** Whole-batch time budget for the single `git log` call. */
export const COMMIT_LOOKUP_TIMEOUT_MS = 3000
const HEX_RE = /^[0-9a-f]{7,40}$/i

export type CommitLookup = (hashes: string[]) => Promise<Record<string, string>>

/**
 * Describe short commit hashes with one batched, asynchronous `git log --no-walk` call.
 * Never throws: an unknown repo, a bad hash or a timeout just leaves hashes undescribed.
 */
export function gitCommitLookup(repoDir: string, log: (message: string) => void): CommitLookup {
  return async (hashes) => {
    const wanted = [...new Set(hashes.filter((h) => HEX_RE.test(h)))].slice(0, MAX_COMMIT_LOOKUPS)
    if (wanted.length === 0 || !repoDir || !fs.existsSync(repoDir)) return {}
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', repoDir, 'log', '--no-walk=unsorted', '--ignore-missing', '--format=%H%x09%h: %s (%ar)', ...wanted],
        { timeout: COMMIT_LOOKUP_TIMEOUT_MS, maxBuffer: 1024 * 1024 }
      )
      return mapCommitLines(String(stdout), wanted)
    } catch (err: unknown) {
      log(`Commit lookup in ${repoDir} failed: ${errorMessage(err)}`)
      return {}
    }
  }
}

/** Map `<full hash>\t<description>` lines back to the short hashes that were asked for. */
export function mapCommitLines(stdout: string, wanted: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const full = line.slice(0, tab).toLowerCase()
    const desc = line.slice(tab + 1).trim()
    for (const short of wanted) {
      if (full.startsWith(short.toLowerCase()) && desc) out[short] = `Git commit ${desc}`
    }
  }
  return out
}

/**
 * What one publishing has verified on its tracker, `<stateDir>/ticket-issues/<run>.json`, kept for an hour: that the
 * repository takes issues, and which issues carry the marker of their ticket. A call that ran out of time leaves
 * it to the next one, which then has the time for the step after. It lies in the state folder and not in the
 * record, because the record is in the work tree, where nothing is believed about an issue (docs/tickets-and-prs.md).
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry } from './pr-review.ts'
import { isIssueNumber } from './ticket-record.ts'

/** How long an answer of the tracker is relied on. */
export const VERIFIED_MS = 60 * 60 * 1000
const SCHEMA = 1
const FILE_RE = /^[0-9a-f]{16}\.json$/

/** An issue that was read and carried the marker of this ticket and this text. */
export interface VerifiedIssue {
  key: string
  hash: string
  number: number
  /** The tracker's id of the issue. */
  id: number
  at: number
}

export interface Verified {
  /** When the repository was last seen to take issues under this name, or null. */
  repositoryAt: number | null
  /** The full name the tracker gave the repository then, spelled as it spells it; null together with `repositoryAt`. */
  repositoryName: string | null
  issues: readonly VerifiedIssue[]
}

const NOTHING: Verified = { repositoryAt: null, repositoryName: null, issues: [] }

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isFresh = (at: unknown, now: number): at is number => typeof at === 'number' && at <= now && now - at <= VERIFIED_MS
const isIssue = (x: unknown): x is VerifiedIssue => isRecord(x) && typeof x.key === 'string' && typeof x.hash === 'string' && isIssueNumber(x.number) && isIssueNumber(x.id)

const folderOf = (stateDir: string): string => path.join(stateDir, 'ticket-issues')

/** What is still relied on of the publishing `run`. A file that is missing or cannot be used says nothing, and all is read from the tracker again. */
export function readVerified(stateDir: string, repo: string, run: string, now: number): Verified {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(folderOf(stateDir), `${run}.json`), 'utf8'))
    if (!isRecord(raw) || raw.schema !== SCHEMA || raw.repo !== repo.toLowerCase()) return NOTHING
    const issues = Array.isArray(raw.issues) ? raw.issues.filter(isIssue).filter((i) => isFresh(i.at, now)) : []
    const { repositoryAt, repositoryName } = raw
    const isNamed = typeof repositoryName === 'string' && `/${repo}`.toLowerCase().endsWith(`/${repositoryName}`.toLowerCase()) && isFresh(repositoryAt, now)
    return { ...(isNamed ? { repositoryAt, repositoryName } : { repositoryAt: null, repositoryName: null }), issues }
  } catch {
    return NOTHING
  }
}

function removeOld(dir: string): void {
  for (const name of fs.readdirSync(dir).filter((n) => FILE_RE.test(n))) {
    const file = path.join(dir, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat && Date.now() - stat.mtimeMs > VERIFIED_MS) fs.rmSync(file, { force: true })
  }
}

/** Keeps it for the next call. Throws when the state folder cannot be written. */
export function writeVerified(stateDir: string, repo: string, run: string, verified: Verified): void {
  const dir = folderOf(stateDir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  removeOld(dir)
  const file = path.join(dir, `${run}.json`)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify({ schema: SCHEMA, repo: repo.toLowerCase(), ...verified })}\n`, { mode: 0o600 })
  renameWithRetry(tmp, file)
}

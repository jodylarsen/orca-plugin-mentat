/**
 * The pull request bodies `pr_body` has built, one per work tree and commit, in the state folder. `pr_open`
 * takes the body from here, so that what is opened is what was built and not a text sent with the call.
 * Node runs this without Orca's loader.
 */
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry, sha256Hex } from './pr-review.ts'

export interface StoredBody {
  schema: 1
  /** The repository `origin` named when the body was built, as `repositoryIdOf` writes it (one stored without the port of its forge, as before 2026-12-30, fits none); null when it named none that can be told. */
  repository: string | null
  worktree: string
  branch: string
  head: string
  /** The branch the pull request goes into. */
  base: string
  mergeBase: string
  /** The run whose clean verdict the body names, or null when the body says the review is owed. */
  reviewRun: string | null
  body: string
  sha256: string
  createdAt: number
}

const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const NAME_RE = /^[0-9a-f]{16}-[0-9a-f]{40,64}\.(?:json|md)$/

const folderOf = (stateDir: string): string => path.join(stateDir, 'pr-bodies')
const nameOf = (worktree: string, head: string): string => `${sha256Hex(worktree).slice(0, 16)}-${head}`

function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  renameWithRetry(tmp, file)
}

function removeOld(dir: string, now: number): void {
  for (const name of fs.readdirSync(dir).filter((n) => NAME_RE.test(n))) {
    const file = path.join(dir, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat && now - stat.mtimeMs > KEEP_MS) fs.rmSync(file, { force: true })
  }
}

/** Keeps the body, and returns the path of a copy as plain text for whoever updates an open pull request. */
export function storeBody(stateDir: string, given: Omit<StoredBody, 'schema' | 'sha256'>): string {
  const dir = folderOf(stateDir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  removeOld(dir, given.createdAt)
  const base = path.join(dir, nameOf(given.worktree, given.head))
  writePrivate(`${base}.md`, given.body)
  writePrivate(`${base}.json`, `${JSON.stringify({ schema: 1, ...given, sha256: sha256Hex(given.body) })}\n`)
  return `${base}.md`
}

/** The last body built for this commit in this work tree; null when there is none that can be used, or only one kept past its time. */
export function readBody(stateDir: string, worktree: string, head: string, now: number): StoredBody | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(folderOf(stateDir), `${nameOf(worktree, head)}.json`), 'utf8')) as Partial<StoredBody> | null
    const texts = [raw?.branch, raw?.base, raw?.mergeBase, raw?.body]
    const isUsable = raw?.schema === 1 && raw.worktree === worktree && raw.head === head && texts.every((t) => typeof t === 'string' && t !== '') && (raw.repository === null || typeof raw.repository === 'string') && (raw.reviewRun === null || typeof raw.reviewRun === 'string') && typeof raw.createdAt === 'number' && now - raw.createdAt <= KEEP_MS
    return isUsable && raw.sha256 === sha256Hex(raw.body as string) ? (raw as StoredBody) : null
  } catch {
    return null
  }
}

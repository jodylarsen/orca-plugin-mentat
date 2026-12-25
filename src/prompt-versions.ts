/**
 * Stored supervisor prompt versions (`supervisor-prompt-v<N>.txt` in the prompt directory) and the
 * owner actions that make one active. Every function here that changes the active prompt also
 * writes the approved record (see `prompt-approval.ts`).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import {
  approveCurrentPromptFile,
  BUILTIN_PROMPT_LABEL,
  BUILTIN_PROMPT_NAME,
  approvedTextIfChanged,
  diffLines,
  lintPromptText,
  promptMaxChars,
  readPromptProposalBytes,
  recordApprovedBytes,
  sha256Hex,
  removePromptProposal,
  resolveActivePrompt,
  type ApprovalSource
} from './prompt-approval'
import type { PromptDiffLine } from './protocol'
import type { SupervisorPaths } from './supervisor-state'

const MAX_PROMPT_VERSION_ATTEMPTS = 1000

let tmpCounter = 0

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isBuiltinPromptName(raw: string): boolean {
  return raw === BUILTIN_PROMPT_NAME || raw === BUILTIN_PROMPT_LABEL
}

/** Validate a stored prompt version name and return its file name; rejects traversal and current.txt. */
function promptVersionFileName(versionName: string): string {
  const raw = String(versionName || '').trim()
  if (!raw || raw.includes('..') || !/^[A-Za-z0-9_.-]+$/.test(raw)) {
    throw new Error(`Invalid prompt version name: ${versionName}`)
  }
  const fileName = /\.txt$/i.test(raw) ? raw : `${raw}.txt`
  if (fileName.toLowerCase() === 'current.txt') {
    throw new Error('Cannot point current.txt to itself')
  }
  return fileName
}

function promptVersionPath(fileName: string, paths: SupervisorPaths): string {
  const targetPath = path.join(paths.promptDir, fileName)
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    throw new Error(`Prompt version not found: ${fileName}`)
  }
  const realDir = fs.realpathSync(paths.promptDir)
  if (path.dirname(fs.realpathSync(targetPath)) !== realDir) {
    throw new Error(`Prompt version resolves outside the prompt directory: ${fileName}`)
  }
  return targetPath
}

/** A stored version as shown to the owner, with the hash that binds an approval to exactly this text. */
export interface PromptVersionView {
  text: string
  /** sha256 of the file's bytes as read for `text`; `switchPromptVersion` needs it back. */
  sha256: string
  /** Only when this is the approved file and it was changed since: the changes from the approved text. */
  approvedDiff?: PromptDiffLine[]
}

export interface PromptSwitchResult {
  version: string
  /** Something the owner should know that is not an error, e.g. a file that was moved aside. */
  note?: string
}

/** A stored prompt version (or the built-in default) as it is on disk now, never the kept approved copy. */
export function readPromptVersion(versionName: string, paths: SupervisorPaths): PromptVersionView {
  const raw = String(versionName || '').trim()
  if (isBuiltinPromptName(raw)) {
    const text = DEFAULT_SUPERVISOR_PROMPT.trim()
    return { text, sha256: sha256Hex(text) }
  }
  const fileName = promptVersionFileName(raw)
  const bytes = fs.readFileSync(promptVersionPath(fileName, paths))
  const text = bytes.toString('utf8').trim()
  const approved = approvedTextIfChanged(paths, fileName, bytes)
  return { text, sha256: sha256Hex(bytes), ...(approved === null ? {} : { approvedDiff: diffLines(approved, text) }) }
}

/** Full text of a stored prompt version (or the built-in default). */
export function readPromptVersionText(versionName: string, paths: SupervisorPaths): string {
  return readPromptVersion(versionName, paths).text
}

/** Point current.txt at a file in the prompt directory, atomically (temp link, then rename). */
function repointCurrent(fileName: string, paths: SupervisorPaths): void {
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpLink = path.join(paths.promptDir, `.current.txt.tmp.${process.pid}.${tmpCounter}`)
  try {
    fs.symlinkSync(fileName, tmpLink)
    fs.renameSync(tmpLink, paths.promptFile)
  } catch (err) {
    fs.rmSync(tmpLink, { force: true })
    throw err
  }
}

/**
 * Make `fileName` the active prompt with `bytes` as the approved text. The record is written
 * first, from the bytes in memory, so the owner's choice holds even if repointing current.txt
 * then fails, and a file swapped in between is caught by the hash.
 */
function activateVersion(fileName: string, bytes: Buffer, paths: SupervisorPaths, source: ApprovalSource): string {
  recordApprovedBytes(paths, fileName, bytes, source)
  repointCurrent(fileName, paths)
  return fileName.replace(/\.txt$/i, '')
}

/**
 * The owner makes a stored version (or the built-in default) the active prompt. `viewedSha256`
 * is the hash `readPromptVersion` gave with the text the owner was shown: a file that has changed
 * since is refused, and the approved record is built from the bytes verified here.
 */
export function switchPromptVersion(
  versionName: string,
  viewedSha256: string,
  paths: SupervisorPaths,
  source: ApprovalSource = 'switch'
): PromptSwitchResult {
  const raw = String(versionName || '').trim()
  if (isBuiltinPromptName(raw)) {
    recordApprovedBytes(paths, BUILTIN_PROMPT_NAME, null, source)
    try {
      const stat = fs.lstatSync(paths.promptFile)
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(paths.promptFile)
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err
    }
    return { version: BUILTIN_PROMPT_LABEL }
  }
  const fileName = promptVersionFileName(raw)
  const bytes = fs.readFileSync(promptVersionPath(fileName, paths))
  requireViewed(fileName, viewedSha256, bytes)
  return { version: activateVersion(fileName, bytes, paths, source) }
}

/** Refuse an approval that does not carry the hash of what the file holds now. */
function requireViewed(what: string, viewedSha256: unknown, bytes: Buffer): void {
  if (typeof viewedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(viewedSha256)) {
    throw new Error(`${what} has not been viewed: view it before approving it`)
  }
  if (sha256Hex(bytes) !== viewedSha256) {
    throw new Error(`${what} changed since you viewed it; view it again before approving it`)
  }
}

function highestPromptVersion(promptDir: string): number {
  let maxN = 0
  for (const file of fs.readdirSync(promptDir)) {
    const match = file.match(/^(?:supervisor-prompt-)?v(\d+)\.txt$/i)
    const n = match ? Number(match[1]) : 0
    if (Number.isFinite(n) && n > maxN) maxN = n
  }
  return maxN
}

/**
 * Store text as the next supervisor-prompt-v<N>.txt and return the file name and the bytes written. The file is written
 * to a temp name and hard-linked into place, which fails if another creator took N first; then
 * N+1 is tried.
 */
function storePromptVersion(text: string, paths: SupervisorPaths): { fileName: string; bytes: Buffer } {
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpFile = path.join(paths.promptDir, `.custom-prompt.tmp.${process.pid}.${tmpCounter}`)
  const bytes = Buffer.from(`${text.trimEnd()}\n`, 'utf8')
  fs.writeFileSync(tmpFile, bytes)
  try {
    let n = highestPromptVersion(paths.promptDir) + 1
    for (let attempt = 0; attempt < MAX_PROMPT_VERSION_ATTEMPTS; attempt++, n++) {
      const fileName = `supervisor-prompt-v${n}.txt`
      try {
        fs.linkSync(tmpFile, path.join(paths.promptDir, fileName))
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') continue
        throw err
      }
      return { fileName, bytes }
    }
    throw new Error('Could not allocate a new prompt version number')
  } finally {
    fs.rmSync(tmpFile, { force: true })
  }
}

/**
 * Store the prompt the owner pasted as a new version and make it current. An empty prompt or one
 * without the placeholders is refused. The size budget is not enforced here, because the owner is
 * the approver: `customPromptWarnings` returns that problem for the panel to show.
 */
export function createCustomPromptVersion(text: string, paths: SupervisorPaths): string {
  const raw = String(text || '')
  const blocking = lintPromptText(raw, { maxChars: Number.MAX_SAFE_INTEGER, activeChars: 0 })
  if (blocking.length > 0) throw new Error(blocking[0].message)
  const stored = storePromptVersion(raw, paths)
  return activateVersion(stored.fileName, stored.bytes, paths, 'custom')
}

/** Size problems of an owner-pasted prompt, measured against the active prompt as it is now. */
export function customPromptWarnings(text: string, maxChars: number, paths: SupervisorPaths): string[] {
  return lintPromptText(String(text || ''), { maxChars, activeChars: resolveActivePrompt(paths).text.length })
    .filter((p) => p.code === 'size')
    .map((p) => p.message)
}

/**
 * The owner approves a proposal from the supervisor's self-review. `viewedSha256` is the hash
 * `supervisor.promptProposal` gave with the text the owner was shown; a proposal that changed
 * since, or that fails the lint, is refused. The new version and the approved record are made
 * from the bytes verified here, and the proposal file is then removed.
 */
export function approvePromptProposal(
  fileName: string,
  viewedSha256: string,
  paths: SupervisorPaths,
  maxChars = promptMaxChars(undefined)
): { version: string; cleanupError?: string } {
  const bytes = readPromptProposalBytes(paths, fileName)
  requireViewed(`Proposal ${fileName}`, viewedSha256, bytes)
  const text = bytes.toString('utf8').trim()
  const problems = lintPromptText(text, { maxChars, activeChars: resolveActivePrompt(paths).text.length })
  if (problems.length > 0) {
    throw new Error(`Proposal ${fileName} cannot be approved: ${problems.map((p) => p.message).join('; ')}`)
  }
  const stored = storePromptVersion(text, paths)
  const version = activateVersion(stored.fileName, stored.bytes, paths, 'proposal')
  try {
    removePromptProposal(paths, fileName, viewedSha256)
  } catch (err: unknown) {
    // The new version is live; the leftover proposal is reported, not turned into a failed approval.
    return { version, cleanupError: `Approved as ${version}, but the proposal file was not removed: ${errorMessage(err)}` }
  }
  return { version }
}

/** The owner accepts whatever current.txt has now as the approved prompt. */
export function approveCurrentPrompt(paths: SupervisorPaths): string {
  approveCurrentPromptFile(paths, 'adopt')
  return resolveActivePrompt(paths).version
}

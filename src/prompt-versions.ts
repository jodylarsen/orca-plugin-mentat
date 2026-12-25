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
  lintPromptText,
  promptMaxChars,
  readPromptProposal,
  recordApprovedPrompt,
  removePromptProposal,
  resolveActivePrompt,
  type ApprovalSource
} from './prompt-approval'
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

/** Full text of a stored prompt version (or the built-in default). */
export function readPromptVersionText(versionName: string, paths: SupervisorPaths): string {
  const raw = String(versionName || '').trim()
  if (isBuiltinPromptName(raw)) return DEFAULT_SUPERVISOR_PROMPT.trim()
  const fileName = promptVersionFileName(raw)
  return fs.readFileSync(promptVersionPath(fileName, paths), 'utf8').trim()
}

/**
 * Make a stored version (or the built-in default) the active prompt. Only the owner's actions in
 * Mentat call this, so it also records the version as approved; the record is written first, so
 * the owner's choice holds even if repointing current.txt then fails.
 */
export function switchPromptVersion(
  versionName: string,
  paths: SupervisorPaths,
  source: ApprovalSource = 'switch'
): string {
  const raw = String(versionName || '').trim()
  if (isBuiltinPromptName(raw)) {
    recordApprovedPrompt(paths, BUILTIN_PROMPT_NAME, source)
    try {
      const stat = fs.lstatSync(paths.promptFile)
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(paths.promptFile)
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err
    }
    return BUILTIN_PROMPT_LABEL
  }
  const fileName = promptVersionFileName(raw)
  promptVersionPath(fileName, paths)
  fs.mkdirSync(paths.promptDir, { recursive: true })
  recordApprovedPrompt(paths, fileName, source)
  tmpCounter += 1
  const tmpLink = path.join(paths.promptDir, `.current.txt.tmp.${process.pid}.${tmpCounter}`)
  try {
    fs.symlinkSync(fileName, tmpLink)
    fs.renameSync(tmpLink, paths.promptFile)
  } catch (err) {
    fs.rmSync(tmpLink, { force: true })
    throw err
  }
  return fileName.replace(/\.txt$/i, '')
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
 * Store text as the next supervisor-prompt-v<N>.txt and return the file name. The file is written
 * to a temp name and hard-linked into place, which fails if another creator took N first; then
 * N+1 is tried.
 */
function storePromptVersion(text: string, paths: SupervisorPaths): string {
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpFile = path.join(paths.promptDir, `.custom-prompt.tmp.${process.pid}.${tmpCounter}`)
  fs.writeFileSync(tmpFile, `${text.trimEnd()}\n`, 'utf8')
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
      return fileName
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
  return switchPromptVersion(storePromptVersion(raw, paths), paths, 'custom')
}

/** Size problems of an owner-pasted prompt, measured against the active prompt as it is now. */
export function customPromptWarnings(text: string, maxChars: number, paths: SupervisorPaths): string[] {
  return lintPromptText(String(text || ''), { maxChars, activeChars: resolveActivePrompt(paths).text.length })
    .filter((p) => p.code === 'size')
    .map((p) => p.message)
}

/**
 * Approve a proposal from the supervisor's self-review: refused when it fails the lint; otherwise
 * stored as the next version, made current, recorded as approved, and the proposal file removed.
 */
export function approvePromptProposal(
  fileName: string,
  paths: SupervisorPaths,
  maxChars = promptMaxChars(undefined)
): { version: string; cleanupError?: string } {
  const text = readPromptProposal(paths, fileName)
  const problems = lintPromptText(text, { maxChars, activeChars: resolveActivePrompt(paths).text.length })
  if (problems.length > 0) {
    throw new Error(`Proposal ${fileName} cannot be approved: ${problems.map((p) => p.message).join('; ')}`)
  }
  const version = switchPromptVersion(storePromptVersion(text, paths), paths, 'proposal')
  try {
    removePromptProposal(paths, fileName)
  } catch (err: unknown) {
    // The new version is live; the leftover proposal is reported, not turned into a failed approval.
    return { version, cleanupError: `Approved as ${version}, but the proposal file could not be removed: ${errorMessage(err)}` }
  }
  return { version }
}

/** The owner accepts whatever current.txt has now as the approved prompt. */
export function approveCurrentPrompt(paths: SupervisorPaths): string {
  approveCurrentPromptFile(paths, 'adopt')
  return resolveActivePrompt(paths).version
}

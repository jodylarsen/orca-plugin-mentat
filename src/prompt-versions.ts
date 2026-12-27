/**
 * Stored supervisor prompt versions (`supervisor-prompt-v<N>.md` in the prompt directory; versions
 * stored before as `.txt` are still read) and the
 * owner actions that make one active. Every function here that changes the active prompt also
 * writes the approved record (see `prompt-approval.ts`).
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import {
  approvedFileBytes,
  BUILTIN_PROMPT_LABEL,
  BUILTIN_PROMPT_NAME,
  boundedDiff,
  hasPromptExtension,
  lintPromptText,
  MAX_DIFF_LINES,
  NEW_PROMPT_VERSION_EXTENSION,
  PROMPT_EXTENSIONS,
  promptMaxChars,
  promptVersionLabel,
  readCurrentForApproval,
  readPromptBytes,
  readPromptProposalBytes,
  recordApprovedBytes,
  sha256Hex,
  removePromptProposal,
  writeFileAtomic,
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

/**
 * Validate a stored prompt version name and return its file name; rejects traversal and
 * current.txt. A name with `.md` or `.txt` is that file. A name without an extension is the file
 * that exists, `.md` before `.txt`; when neither exists the error names both.
 */
function promptVersionFileName(versionName: string, paths: SupervisorPaths): string {
  const raw = String(versionName || '').trim()
  if (!raw || raw.includes('..') || !/^[A-Za-z0-9_.-]+$/.test(raw)) {
    throw new Error(`Invalid prompt version name: ${versionName}`)
  }
  const pointer = path.basename(paths.promptFile).toLowerCase()
  if (raw.toLowerCase() === pointer || raw.toLowerCase() === promptVersionLabel(pointer)) {
    throw new Error('Cannot point current.txt to itself')
  }
  if (hasPromptExtension(raw)) return raw
  const candidates = PROMPT_EXTENSIONS.map((ext) => `${raw}${ext}`)
  const existing = candidates.find((fileName) => fs.existsSync(path.join(paths.promptDir, fileName)))
  if (!existing) throw new Error(`Prompt version not found: ${raw} (no ${candidates.join(' or ')} in the prompt directory)`)
  return existing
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
  const fileName = promptVersionFileName(raw, paths)
  const bytes = readPromptBytes(promptVersionPath(fileName, paths), fileName)
  return { text: bytes.toString('utf8').trim(), sha256: sha256Hex(bytes) }
}

/** The file of a stored version, validated as `readPromptVersion` does; null for the built-in default, which has none. */
export function promptVersionFile(versionName: string, paths: SupervisorPaths): string | null {
  const raw = String(versionName || '').trim()
  if (isBuiltinPromptName(raw)) return null
  return promptVersionPath(promptVersionFileName(raw, paths), paths)
}

/** Name of the view-only copy of the built-in default prompt, in the state directory. */
export const BUILTIN_PROMPT_COPY_FILE = 'supervisor-prompt-default.READ-ONLY-COPY.md'

/**
 * Write the built-in default prompt, which has no file, to a copy the owner can open in an
 * editor, and return its path. Nothing reads the copy back: its first line says so.
 */
export function writeBuiltinPromptCopy(paths: SupervisorPaths): string {
  const file = path.join(paths.stateDir, BUILTIN_PROMPT_COPY_FILE)
  const notice =
    '> Read-only copy of the built-in default supervisor prompt. Edits to this file have no effect. ' +
    'To change the prompt, press New version in the Mentat panel.'
  writeFileAtomic(file, `${notice}\n\n${DEFAULT_SUPERVISOR_PROMPT.trim()}\n`)
  return file
}

/** What Apply would make active, read now, for the owner to confirm: no prompt text, only its size and changes. */
export interface PromptVersionReview {
  /** The version as the panel named it. */
  version: string
  /** sha256 of the bytes read; `switchPromptVersion` needs it back. */
  sha256: string
  /** Length of the trimmed text. */
  chars: number
  /** Version label of the approved prompt the diff is against. */
  activeVersion: string
  /** Why it cannot be applied (empty, or a placeholder missing); empty when it can. */
  problems: string[]
  /** What the owner should know but may overrule: the size budget. */
  notes: string[]
  /** Changes from the approved text to this text. */
  diff: PromptDiffLine[]
  /** The diff was cut at the line cap; the full text is in the file. */
  truncated: boolean
}

/** A stored version (or the built-in default) as it is on disk now, set against the approved prompt. */
export function reviewPromptVersion(versionName: string, paths: SupervisorPaths, maxChars = promptMaxChars(undefined)): PromptVersionReview {
  const { text, sha256 } = readPromptVersion(versionName, paths)
  const active = resolveActivePrompt(paths)
  const notes = lintPromptText(text, { maxChars, activeChars: active.text.length })
    .filter((p) => p.code === 'size')
    .map((p) => `${p.message}. You can still apply it.`)
  const shown = boundedDiff(active.text, text)
  return {
    version: String(versionName).trim(),
    sha256,
    chars: text.length,
    activeVersion: active.version,
    problems: [
      ...blockingProblems(text),
      ...(shown.truncated ? [`it has too many changes to show in full (over ${MAX_DIFF_LINES} diff lines), so it cannot be applied here`] : [])
    ],
    notes,
    ...shown
  }
}

/** Full text of a stored prompt version (or the built-in default). */
export function readPromptVersionText(versionName: string, paths: SupervisorPaths): string {
  return readPromptVersion(versionName, paths).text
}

/**
 * Point current.txt at a file in the prompt directory, atomically (temp link, then rename). A
 * current.txt that is a file of its own is never overwritten: it is moved aside only once the
 * link exists, just before the rename, and put back if the rename fails. Returns the name it was
 * kept under ('' when nothing was moved). Any error after the move names where the file is.
 */
function repointCurrent(fileName: string, paths: SupervisorPaths): string {
  if (fileName.toLowerCase() === path.basename(paths.promptFile).toLowerCase()) {
    throw new Error('current.txt cannot point to itself')
  }
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpLink = path.join(paths.promptDir, `.current.txt.tmp.${process.pid}.${tmpCounter}`)
  let aside = ''
  try {
    // First the step most likely to fail (no symlink privilege): current.txt is still untouched.
    fs.symlinkSync(fileName, tmpLink)
    aside = moveRegularCurrentAside(paths)
  } catch (err) {
    fs.rmSync(tmpLink, { force: true })
    throw err
  }
  try {
    fs.renameSync(tmpLink, paths.promptFile)
  } catch (err: unknown) {
    fs.rmSync(tmpLink, { force: true })
    if (!aside) throw err
    const backup = path.join(paths.promptDir, aside)
    try {
      fs.renameSync(backup, paths.promptFile)
    } catch (restoreErr: unknown) {
      throw new Error(
        `${errorMessage(err)}. current.txt had been moved to ${backup} and could not be put back ` +
          `(${errorMessage(restoreErr)}); its text is in that file`
      )
    }
    throw new Error(`${errorMessage(err)}. current.txt was put back as it was`)
  }
  return aside
}

/**
 * Make `fileName` the active prompt with `bytes` as the approved text. The record is written
 * first, from the bytes in memory, so the owner's choice holds even if repointing current.txt
 * then fails, and a file swapped in between is caught by the hash.
 */
function activateVersion(fileName: string, bytes: Buffer, paths: SupervisorPaths, source: ApprovalSource): PromptSwitchResult {
  recordApprovedBytes(paths, fileName, bytes, source)
  const aside = repointCurrent(fileName, paths)
  return { version: promptVersionLabel(fileName), ...(aside ? { note: movedAsideNote(aside) } : {}) }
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
    // No current.txt may be left behind, or the warning about it could never be cleared: a link
    // is removed (its target stays), a file of its own is moved aside and kept.
    const aside = moveRegularCurrentAside(paths)
    if (!aside) fs.rmSync(paths.promptFile, { force: true })
    return { version: BUILTIN_PROMPT_LABEL, ...(aside ? { note: movedAsideNote(aside) } : {}) }
  }
  const fileName = promptVersionFileName(raw, paths)
  const bytes = readPromptBytes(promptVersionPath(fileName, paths), fileName)
  requireViewed(fileName, viewedSha256, bytes)
  // A version is now written in an editor, so what the pasted-prompt check refused is refused here.
  const problems = blockingProblems(bytes.toString('utf8').trim())
  if (problems.length > 0) throw new Error(`${fileName} cannot be applied: ${problems.join('; ')}`)
  // The owner confirms what the review showed; a diff that had to be cut was not shown in full.
  requireShowable(fileName, resolveActivePrompt(paths).text, bytes.toString('utf8').trim())
  return activateVersion(fileName, bytes, paths, source)
}

/** Refuse a change whose diff the panel had to cut: the owner was not shown all of it. */
function requireShowable(what: string, approvedText: string, text: string): void {
  if (boundedDiff(approvedText, text).truncated) {
    throw new Error(`${what} has too many changes to show in full (over ${MAX_DIFF_LINES} diff lines), so it cannot be approved here`)
  }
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

/** Numbers already used by a stored version, under either extension. */
function usedPromptVersionNumbers(promptDir: string): Set<number> {
  const used = new Set<number>()
  for (const file of fs.readdirSync(promptDir)) {
    const match = file.match(/^(?:supervisor-prompt-)?v(\d+)\.(?:md|txt)$/i)
    const n = match ? Number(match[1]) : Number.NaN
    if (Number.isSafeInteger(n)) used.add(n)
  }
  return used
}

/**
 * Store text as the next supervisor-prompt-v<N>.md and return the file name and the bytes written.
 * N is one more than the highest number in use under either extension, so a number is never
 * stored as both `.md` and `.txt`. The file is written to a temp name and hard-linked into place,
 * which fails if another creator took N first; then N+1 is tried.
 */
function storePromptVersion(text: string, paths: SupervisorPaths): { fileName: string; bytes: Buffer } {
  fs.mkdirSync(paths.promptDir, { recursive: true })
  tmpCounter += 1
  const tmpFile = path.join(paths.promptDir, `.custom-prompt.tmp.${process.pid}.${tmpCounter}`)
  const bytes = Buffer.from(`${text.trimEnd()}\n`, 'utf8')
  fs.writeFileSync(tmpFile, bytes)
  try {
    let n = Math.max(0, ...usedPromptVersionNumbers(paths.promptDir)) + 1
    for (let attempt = 0; attempt < MAX_PROMPT_VERSION_ATTEMPTS; attempt++, n++) {
      // The link below only catches a taken `.md` name; a `.txt` of this number written meanwhile is caught here.
      if (PROMPT_EXTENSIONS.some((ext) => fs.existsSync(path.join(paths.promptDir, `supervisor-prompt-v${n}${ext}`)))) continue
      const fileName = `supervisor-prompt-v${n}${NEW_PROMPT_VERSION_EXTENSION}`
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
 * Store a copy of the approved prompt as the next version, for the owner to edit. It is not made
 * active and not recorded as approved: that takes `switchPromptVersion` with the hash of what the
 * file holds then.
 */
export function createDraftPromptVersion(paths: SupervisorPaths): string {
  return storePromptVersion(resolveActivePrompt(paths).text, paths).fileName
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
  const active = resolveActivePrompt(paths).text
  const problems = lintPromptText(text, { maxChars, activeChars: active.length })
  if (problems.length > 0) {
    throw new Error(`Proposal ${fileName} cannot be approved: ${problems.map((p) => p.message).join('; ')}`)
  }
  requireShowable(`Proposal ${fileName}`, active, text)
  const stored = storePromptVersion(text, paths)
  const { version } = activateVersion(stored.fileName, stored.bytes, paths, 'proposal')
  try {
    removePromptProposal(paths, fileName, viewedSha256)
  } catch (err: unknown) {
    // The new version is live; the leftover proposal is reported, not turned into a failed approval.
    return { version, cleanupError: `Approved as ${version}, but the proposal file was not removed: ${errorMessage(err)}` }
  }
  return { version }
}

/** What current.txt holds now, as shown to the owner before approving it. */
export interface CurrentPromptView {
  fileName: string
  text: string
  /** sha256 of the bytes read for `text`; `approveCurrentPrompt` needs it back. */
  sha256: string
  /** Version label of the approved prompt the diff is against. */
  approvedVersion: string
  /** Why it cannot be approved (empty, or a placeholder missing); empty when it can. */
  problems: string[]
  /** Changes from the approved text to this text. */
  diff: PromptDiffLine[]
  /** The diff was cut at the line cap; such a change cannot be approved from this view. */
  truncated: boolean
}

/** An empty prompt or one without the placeholders stalls the clock, whoever approves it. */
function blockingProblems(text: string): string[] {
  return lintPromptText(text, { maxChars: Number.MAX_SAFE_INTEGER, activeChars: 0 }).map((p) => p.message)
}

/** What current.txt has now, with its hash and the changes from the approved text. */
export function viewCurrentPrompt(paths: SupervisorPaths): CurrentPromptView {
  const current = readCurrentForApproval(paths)
  const text = current.bytes.toString('utf8').trim()
  const approved = resolveActivePrompt(paths)
  return {
    fileName: current.fileName,
    text,
    sha256: sha256Hex(current.bytes),
    approvedVersion: approved.version,
    problems: blockingProblems(text),
    ...boundedDiff(approved.text, text)
  }
}

/**
 * The owner approves what current.txt has now. `viewedSha256` is the hash `viewCurrentPrompt`
 * gave with the text shown; a file that changed since, an empty prompt, one without the
 * placeholders, and a file outside the prompt directory are refused. A missing current.txt is
 * never approved: that would replace the approved prompt with the built-in default.
 */
export function approveCurrentPrompt(viewedSha256: string, paths: SupervisorPaths): string {
  const current = readCurrentForApproval(paths)
  requireViewed('current.txt', viewedSha256, current.bytes)
  const text = current.bytes.toString('utf8').trim()
  const problems = blockingProblems(text)
  if (problems.length > 0) throw new Error(`current.txt cannot be approved: ${problems.join('; ')}`)
  requireShowable('current.txt', resolveActivePrompt(paths).text, text)
  recordApprovedBytes(paths, current.fileName, current.bytes, 'adopt')
  return promptVersionLabel(current.fileName)
}

/**
 * Move a current.txt that is a regular file (not a link) aside, inside the prompt directory,
 * under a name the version list ignores. Never deletes. Returns the new name, or '' when
 * current.txt is a link or absent.
 */
function moveRegularCurrentAside(paths: SupervisorPaths): string {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(paths.promptFile)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return ''
    throw err
  }
  if (stat.isSymbolicLink()) return ''
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let name = `current.txt.replaced-${stamp}.bak`
  for (let n = 2; fs.existsSync(path.join(paths.promptDir, name)); n++) name = `current.txt.replaced-${stamp}-${n}.bak`
  fs.renameSync(paths.promptFile, path.join(paths.promptDir, name))
  return name
}

function movedAsideNote(name: string): string {
  return `current.txt was a file of its own, not a link to a version; it was kept as ${name} in the prompt directory`
}

/**
 * Point current.txt back at the approved version. Only when that file still holds the approved
 * text; the approved record is left as it is.
 */
export function restoreCurrentPrompt(paths: SupervisorPaths): PromptSwitchResult {
  const approved = approvedFileBytes(paths)
  if (!approved) {
    throw new Error(
      'current.txt cannot be restored: the approved version no longer holds the approved text, is current.txt ' +
        'itself, or is the built-in default. Pick a version, press View, then Apply instead.'
    )
  }
  const aside = repointCurrent(approved.fileName, paths)
  return { version: promptVersionLabel(approved.fileName), ...(aside ? { note: movedAsideNote(aside) } : {}) }
}

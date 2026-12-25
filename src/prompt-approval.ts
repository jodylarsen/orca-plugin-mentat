/**
 * Owner approval of the supervisor prompt.
 *
 * The supervisor's self-review may only propose a new prompt (a file under
 * `<promptDir>/proposals`). A prompt is used for checks only after the owner
 * activated it through Mentat, which writes a record of the approved file and
 * its sha256 to the state dir, with a copy of the approved text. Whatever
 * `current.txt` points to is ignored when it does not match that record.
 */
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import type { PromptDiffLine, PromptProposalSummary, UnapprovedPrompt } from './protocol'

export const BUILTIN_PROMPT_NAME = '__builtin__'
export const BUILTIN_PROMPT_LABEL = 'supervisor-prompt-default (built-in)'
export const APPROVED_RECORD_FILE = 'prompt-approved.json'
export const APPROVED_COPY_FILE = 'prompt-approved.txt'
export const DEFAULT_PROMPT_MAX_CHARS = 12000
export const PROMPT_MAX_CHARS_MIN = 1000
export const PROMPT_MAX_CHARS_MAX = 200000

const PROPOSALS_DIR = 'proposals'
const REJECTED_DIR = 'rejected'
const MAX_PROPOSALS_LISTED = 100
const MAX_PROPOSAL_BYTES = 1024 * 1024
/** Above this many cell comparisons the diff stops aligning lines and lists removed then added. */
const MAX_DIFF_CELLS = 4_000_000

/** The paths this module needs; `SupervisorPaths` satisfies it. */
export interface PromptPaths {
  stateDir: string
  promptDir: string
  promptFile: string
}

/** How a prompt became the approved one. */
export type ApprovalSource = 'bootstrap' | 'switch' | 'custom' | 'proposal' | 'adopt'

export interface ApprovedPromptRecord {
  /** File name inside the prompt directory, or `BUILTIN_PROMPT_NAME` for the built-in default. */
  fileName: string
  /** sha256 of the approved file's bytes; empty for the built-in default. */
  sha256: string
  approvedAt: string
  source: ApprovalSource
}

export interface PromptProblem {
  code: 'empty' | 'placeholders' | 'size'
  message: string
}

export interface ActivePrompt {
  /** The text Mentat uses for checks: always approved text or the built-in default. */
  text: string
  /** Version label of that text (file name without `.txt`, or the built-in label). */
  version: string
  /** Set when `current.txt` does not match the approved record. */
  warning?: UnapprovedPrompt
}

let tmpCounter = 0

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function writeFileAtomic(filePath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  tmpCounter += 1
  const tmp = `${filePath}.tmp.${process.pid}.${tmpCounter}`
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/** Placeholders the clock substitutes; a prompt without them stalls the clock. */
export function missingPromptPlaceholders(text: string): string[] {
  // Same escaping rule as formatPromptTemplate: {{ and }} are literal braces, not placeholders.
  const masked = text.replaceAll('{{', '\x00').replaceAll('}}', '\x00')
  return ['{cycle}', '{completed_path}'].filter((p) => !masked.includes(p))
}

/** A whole number of characters inside the allowed range, or the default. */
export function promptMaxChars(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_PROMPT_MAX_CHARS
  return Math.max(PROMPT_MAX_CHARS_MIN, Math.min(PROMPT_MAX_CHARS_MAX, n))
}

/**
 * Problems that stop a prompt text from becoming the active prompt. Size: it fits the budget, or
 * the active prompt is already over the budget and this text is strictly smaller than it, so an
 * over-budget prompt can only shrink. Lengths are of the trimmed text.
 */
export function lintPromptText(text: string, limits: { maxChars: number; activeChars: number }): PromptProblem[] {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return [{ code: 'empty', message: 'Prompt text cannot be empty' }]
  const problems: PromptProblem[] = []
  const missing = missingPromptPlaceholders(trimmed)
  if (missing.length > 0) {
    problems.push({
      code: 'placeholders',
      message: `Prompt must contain ${missing.join(' and ')} so the clock can fill in the cycle and completion file`
    })
  }
  const { maxChars, activeChars } = limits
  if (trimmed.length > maxChars) {
    if (activeChars <= maxChars) {
      problems.push({
        code: 'size',
        message: `Prompt is ${trimmed.length} characters; the size budget is ${maxChars}`
      })
    } else if (trimmed.length >= activeChars) {
      problems.push({
        code: 'size',
        message:
          `Prompt is ${trimmed.length} characters; the size budget is ${maxChars} and the active prompt is ` +
          `${activeChars}, so a new version must be smaller than the active prompt`
      })
    }
  }
  return problems
}

function recordPath(paths: PromptPaths): string {
  return path.join(paths.stateDir, APPROVED_RECORD_FILE)
}

function copyPath(paths: PromptPaths): string {
  return path.join(paths.stateDir, APPROVED_COPY_FILE)
}

function approvedLabel(fileName: string): string {
  return fileName === BUILTIN_PROMPT_NAME ? BUILTIN_PROMPT_LABEL : fileName
}

/** The approved record; `record: null` without an error means none was written yet. */
export function readApprovedRecord(paths: PromptPaths): { record: ApprovedPromptRecord | null; error?: string } {
  const file = recordPath(paths)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    // ENOTDIR: the state directory itself is missing or not a directory, so no record was ever written.
    if (code === 'ENOENT' || code === 'ENOTDIR') return { record: null }
    return { record: null, error: `${APPROVED_RECORD_FILE} is unreadable: ${errorMessage(err)}` }
  }
  try {
    const parsed = JSON.parse(raw)
    const valid =
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.fileName === 'string' &&
      parsed.fileName.length > 0 &&
      path.basename(parsed.fileName) === parsed.fileName &&
      typeof parsed.sha256 === 'string' &&
      (parsed.fileName === BUILTIN_PROMPT_NAME || /^[0-9a-f]{64}$/.test(parsed.sha256))
    if (!valid) return { record: null, error: `${APPROVED_RECORD_FILE} does not name an approved prompt` }
    return {
      record: {
        fileName: parsed.fileName,
        sha256: parsed.sha256,
        approvedAt: typeof parsed.approvedAt === 'string' ? parsed.approvedAt : '',
        source: parsed.source as ApprovalSource
      }
    }
  } catch (err: unknown) {
    return { record: null, error: `${APPROVED_RECORD_FILE} is not valid JSON: ${errorMessage(err)}` }
  }
}

function writeRecord(paths: PromptPaths, fileName: string, bytes: Buffer | null, source: ApprovalSource): ApprovedPromptRecord {
  const record: ApprovedPromptRecord = {
    fileName,
    sha256: bytes ? sha256Hex(bytes) : '',
    approvedAt: new Date().toISOString(),
    source
  }
  // The copy first: a record whose copy is missing still verifies against the approved file itself.
  if (bytes) writeFileAtomic(copyPath(paths), bytes)
  writeFileAtomic(recordPath(paths), `${JSON.stringify(record, null, 2)}\n`)
  if (!bytes) fs.rmSync(copyPath(paths), { force: true })
  return record
}

/**
 * Record a prompt as approved by the owner. `bytes` are the exact bytes the owner was shown and
 * approved (null for the built-in default): the caller verified them in memory, and they are
 * never read from the file again here. A copy is kept so the approved text survives an edit of the file.
 */
export function recordApprovedBytes(
  paths: PromptPaths,
  fileName: string,
  bytes: Buffer | null,
  source: ApprovalSource
): ApprovedPromptRecord {
  if (fileName === BUILTIN_PROMPT_NAME) return writeRecord(paths, fileName, null, source)
  if (!bytes || path.basename(fileName) !== fileName) throw new Error(`Invalid approved prompt: ${fileName}`)
  return writeRecord(paths, fileName, bytes, source)
}

/** The approved text when it differs from what `fileName` holds now (`bytes`): only for the approved file itself. */
export function approvedTextIfChanged(paths: PromptPaths, fileName: string, bytes: Buffer): string | null {
  const { record } = readApprovedRecord(paths)
  if (!record || record.fileName !== fileName || record.sha256 === sha256Hex(bytes)) return null
  const copy = readIfHash(copyPath(paths), record.sha256)
  return copy ? copy.toString('utf8').trim() : null
}

interface CurrentPrompt {
  fileName: string
  bytes: Buffer
  /** True when the real file is directly inside the prompt directory. */
  inside: boolean
}

/** What `current.txt` resolves to now; null when there is none (a dangling link counts as none). */
function readCurrent(paths: PromptPaths): CurrentPrompt | null {
  if (!fs.existsSync(paths.promptFile)) return null
  const real = fs.realpathSync(paths.promptFile)
  return {
    fileName: path.basename(real),
    bytes: fs.readFileSync(paths.promptFile),
    inside: path.dirname(real) === fs.realpathSync(paths.promptDir)
  }
}

/**
 * What `current.txt` holds now, for the owner to review and approve. Refused when there is no
 * `current.txt` (a missing or dangling one is restored, not approved) and when it resolves to a
 * file that is not directly inside the prompt directory.
 */
export function readCurrentForApproval(paths: PromptPaths): { fileName: string; bytes: Buffer } {
  const current = readCurrent(paths)
  if (!current) throw new Error('current.txt is missing; there is nothing to approve')
  if (!current.inside) {
    throw new Error(`current.txt resolves outside the prompt directory (${current.fileName}); it cannot be approved`)
  }
  return { fileName: current.fileName, bytes: current.bytes }
}

/** The approved file's bytes when it still holds the approved text; null for the built-in or a changed file. */
export function approvedFileBytes(paths: PromptPaths): { fileName: string; bytes: Buffer } | null {
  const { record } = readApprovedRecord(paths)
  if (!record || record.fileName === BUILTIN_PROMPT_NAME) return null
  const bytes = readIfHash(path.join(paths.promptDir, record.fileName), record.sha256)
  return bytes ? { fileName: record.fileName, bytes } : null
}

const builtin = (warning?: UnapprovedPrompt): ActivePrompt => ({
  text: DEFAULT_SUPERVISOR_PROMPT.trim(),
  version: BUILTIN_PROMPT_LABEL,
  ...(warning ? { warning } : {})
})

const HOW_TO_APPROVE = 'To approve a prompt, view a version in the Mentat panel and press Apply.'

function readIfHash(file: string, sha256: string): Buffer | null {
  try {
    const bytes = fs.readFileSync(file)
    return sha256Hex(bytes) === sha256 ? bytes : null
  } catch {
    // Missing or unreadable is the same answer here: this is not the approved text.
    return null
  }
}

/**
 * The prompt Mentat uses for checks. Never throws and never returns text the owner did not
 * approve: with a record, `current.txt` is used only when it resolves to the recorded file with
 * the recorded hash. Otherwise the approved text comes from the recorded file, then from the copy
 * kept in the state dir, and last from the built-in default, each with a warning.
 *
 * The first resolve, when there is no record at all, sets the baseline (source `bootstrap`): what
 * `current.txt` points to then, or the built-in default when there is no `current.txt`. Nothing
 * that appears in the prompt directory afterwards is adopted.
 */
export function resolveActivePrompt(paths: PromptPaths): ActivePrompt {
  let current: CurrentPrompt | null = null
  let currentError = ''
  try {
    current = readCurrent(paths)
  } catch (err: unknown) {
    currentError = errorMessage(err)
  }
  const found = currentError ? '(unreadable)' : current ? current.fileName : '(none)'
  // The owner can review and approve what current.txt has now only when it is a file in the prompt directory.
  const review: Array<'review' | 'restore'> = current?.inside ? ['review'] : []
  const { record, error: recordError } = readApprovedRecord(paths)

  if (recordError) {
    return builtin({
      found,
      approved: '(unknown)',
      using: 'built-in default',
      remedies: review,
      message:
        `The approved-prompt record cannot be read (${recordError}), so Mentat cannot tell which prompt the owner ` +
        `approved and is using the built-in default prompt. ${HOW_TO_APPROVE}`
    })
  }

  if (!record) {
    if (currentError) {
      return builtin({
        found,
        approved: '(none)',
        using: 'built-in default',
        message: `current.txt cannot be read (${currentError}); Mentat is using the built-in default prompt.`
      })
    }
    if (!current) {
      // Record the built-in default as the baseline, so a current.txt that appears later is not adopted.
      try {
        writeRecord(paths, BUILTIN_PROMPT_NAME, null, 'bootstrap')
      } catch (err: unknown) {
        return builtin({
          found,
          approved: BUILTIN_PROMPT_LABEL,
          using: 'built-in default',
          message:
            `Mentat could not record the built-in default as the approved prompt (${errorMessage(err)}). ` +
            'Until the record can be written, a current.txt created later would be taken as approved.'
        })
      }
      return builtin()
    }
    const adopted: ActivePrompt = {
      text: current.bytes.toString('utf8').trim(),
      version: current.fileName.replace(/\.txt$/i, '')
    }
    try {
      writeRecord(paths, current.fileName, current.bytes, 'bootstrap')
    } catch (err: unknown) {
      adopted.warning = {
        found,
        approved: '(none)',
        using: 'current.txt',
        message:
          `Mentat could not record ${current.fileName} as the approved prompt (${errorMessage(err)}). ` +
          'It is used as it is, and a later change to it cannot be detected until the record can be written.'
      }
    }
    return adopted
  }

  const approved = approvedLabel(record.fileName)

  if (record.fileName === BUILTIN_PROMPT_NAME) {
    if (!current && !currentError) return builtin()
    return builtin({
      found,
      approved,
      using: 'built-in default',
      remedies: review,
      message:
        `current.txt points to ${found}, but the built-in default is the approved prompt. ` +
        `Mentat is using the built-in default. ${HOW_TO_APPROVE}`
    })
  }

  if (current && current.fileName === record.fileName && sha256Hex(current.bytes) === record.sha256) {
    return { text: current.bytes.toString('utf8').trim(), version: record.fileName.replace(/\.txt$/i, '') }
  }

  const what = currentError
    ? `current.txt cannot be read (${currentError})`
    : !current
      ? `current.txt is missing; the approved prompt is ${approved}`
      : current.fileName === record.fileName
        ? `${approved} was changed after it was approved`
        : `current.txt points to ${found}, which the owner has not approved (approved: ${approved})`

  const version = record.fileName.replace(/\.txt$/i, '')
  const fromFile = readIfHash(path.join(paths.promptDir, record.fileName), record.sha256)
  if (fromFile) {
    return {
      text: fromFile.toString('utf8').trim(),
      version,
      warning: { found, approved, using: 'approved file', remedies: [...review, 'restore'], message: `${what}. Mentat is using the approved ${approved}. ${HOW_TO_APPROVE}` }
    }
  }
  const fromCopy = readIfHash(copyPath(paths), record.sha256)
  if (fromCopy) {
    return {
      text: fromCopy.toString('utf8').trim(),
      version,
      warning: {
        found,
        approved,
        using: 'approved copy',
        remedies: review,
        message: `${what}. Mentat is using the copy it kept of the approved text. ${HOW_TO_APPROVE}`
      }
    }
  }
  return builtin({
    found,
    approved,
    using: 'built-in default',
    remedies: review,
    message:
      `${what}, and neither ${approved} nor Mentat's copy of it still holds the approved text. ` +
      `Mentat is using the built-in default prompt. ${HOW_TO_APPROVE}`
  })
}

export function proposalsDir(paths: PromptPaths): string {
  return path.join(paths.promptDir, PROPOSALS_DIR)
}

export function rejectedProposalsDir(paths: PromptPaths): string {
  return path.join(proposalsDir(paths), REJECTED_DIR)
}

/** Create the proposals folder and return the file the self-review after `completed` should write. */
export function prepareProposalTarget(paths: PromptPaths, completed: number): string {
  fs.mkdirSync(proposalsDir(paths), { recursive: true })
  return path.join(proposalsDir(paths), `supervisor-prompt-proposal-${completed}.txt`)
}

function isProposalName(name: string): boolean {
  return /^[A-Za-z0-9_.-]+\.txt$/i.test(name) && !name.includes('..') && !name.includes('.tmp')
}

/** Validate a proposal file name and return its path; it must be a file directly inside the proposals folder. */
function proposalPath(paths: PromptPaths, fileName: unknown): string {
  const name = typeof fileName === 'string' ? fileName : ''
  if (!isProposalName(name)) throw new Error(`Invalid proposal file name: ${String(fileName)}`)
  const target = path.join(proposalsDir(paths), name)
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`Proposal not found: ${name}`)
  if (path.dirname(fs.realpathSync(target)) !== fs.realpathSync(proposalsDir(paths))) {
    throw new Error(`Proposal resolves outside the proposals folder: ${name}`)
  }
  return target
}

/** The bytes of a pending proposal, read once: hash, show and store these, never a second read. */
export function readPromptProposalBytes(paths: PromptPaths, fileName: unknown): Buffer {
  const file = proposalPath(paths, fileName)
  const size = fs.statSync(file).size
  if (size > MAX_PROPOSAL_BYTES) throw new Error(`Proposal is too large to read (${size} bytes): ${String(fileName)}`)
  return fs.readFileSync(file)
}

/** Full text of a pending proposal. */
export function readPromptProposal(paths: PromptPaths, fileName: unknown): string {
  return readPromptProposalBytes(paths, fileName).toString('utf8').trim()
}

/** Pending proposals, highest number first, each linted against the budget and the active prompt's size. */
export function listPromptProposals(paths: PromptPaths, limits: { maxChars: number; activeChars: number }): PromptProposalSummary[] {
  const dir = proposalsDir(paths)
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
    throw err
  }
  const out: PromptProposalSummary[] = []
  const sorted = names.filter(isProposalName).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
  for (const fileName of sorted.slice(0, MAX_PROPOSALS_LISTED)) {
    let summary: PromptProposalSummary
    try {
      const file = path.join(dir, fileName)
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      const base = { fileName, activeChars: limits.activeChars, modifiedAt: Math.round(stat.mtimeMs) }
      if (stat.size > MAX_PROPOSAL_BYTES) {
        summary = { ...base, chars: stat.size, delta: stat.size - limits.activeChars, problems: [`File is too large to read (${stat.size} bytes)`] }
      } else {
        const text = readPromptProposal(paths, fileName)
        summary = {
          ...base,
          chars: text.length,
          delta: text.length - limits.activeChars,
          problems: lintPromptText(text, limits).map((p) => p.message)
        }
      }
    } catch (err: unknown) {
      summary = { fileName, chars: 0, activeChars: limits.activeChars, delta: 0, modifiedAt: 0, problems: [errorMessage(err)] }
    }
    out.push(summary)
  }
  return out
}

/** Move a proposal to `proposals/rejected` (kept, never deleted) and return the name it has there. */
export function rejectPromptProposal(paths: PromptPaths, fileName: unknown): string {
  const source = proposalPath(paths, fileName)
  const name = path.basename(source)
  const rejected = rejectedProposalsDir(paths)
  fs.mkdirSync(rejected, { recursive: true })
  let kept = name
  for (let n = 2; fs.existsSync(path.join(rejected, kept)); n++) {
    kept = name.replace(/\.txt$/i, `.${n}.txt`)
  }
  fs.renameSync(source, path.join(rejected, kept))
  return kept
}

/**
 * Remove a proposal after it was approved and stored as a version. Only the file that was
 * approved is removed: one that changed meanwhile is a new proposal and stays.
 */
export function removePromptProposal(paths: PromptPaths, fileName: unknown, approvedSha256: string): void {
  const file = proposalPath(paths, fileName)
  if (sha256Hex(fs.readFileSync(file)) !== approvedSha256) {
    throw new Error('the proposal file changed after it was approved; it was left in place as a new proposal')
  }
  fs.rmSync(file)
}

/**
 * Line diff from `before` to `after`: kept (' '), removed ('-') and added ('+') lines in order.
 * Lines common to both ends are matched first; a middle too large to align is listed as all of
 * its removed lines followed by all of its added lines.
 */
export function diffLines(before: string, after: string): PromptDiffLine[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const keep = (text: string): PromptDiffLine => ({ op: ' ', text })
  const out: PromptDiffLine[] = a.slice(0, start).map(keep)
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    for (const text of midA) out.push({ op: '-', text })
    for (const text of midB) out.push({ op: '+', text })
  } else {
    // lcs[i][j]: length of the longest common subsequence of midA[i..] and midB[j..].
    const width = midB.length + 1
    const lcs = new Uint32Array((midA.length + 1) * width)
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        lcs[i * width + j] =
          midA[i] === midB[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
      }
    }
    let i = 0
    let j = 0
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        out.push(keep(midA[i]))
        i++
        j++
      } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
        out.push({ op: '-', text: midA[i++] })
      } else {
        out.push({ op: '+', text: midB[j++] })
      }
    }
    while (i < midA.length) out.push({ op: '-', text: midA[i++] })
    while (j < midB.length) out.push({ op: '+', text: midB[j++] })
  }
  for (const text of a.slice(endA)) out.push(keep(text))
  return out
}

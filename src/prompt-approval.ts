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
export const DEFAULT_PROMPT_MAX_CHARS = 16384
export const PROMPT_MAX_CHARS_MIN = 1000
export const PROMPT_MAX_CHARS_MAX = 200000

const PROPOSALS_DIR = 'proposals'
const REJECTED_DIR = 'rejected'
const MAX_PROPOSALS_LISTED = 100
/** No prompt file larger than this is read: twice the largest budget, to leave room for multi-byte text. */
export const MAX_PROMPT_BYTES = 2 * PROMPT_MAX_CHARS_MAX
/** Bytes of proposals one listing reads; files it has read before and that did not change cost nothing. */
export const LISTING_READ_BUDGET_BYTES = 3 * MAX_PROMPT_BYTES
/** A diff longer than this is cut, and a change that cannot be shown in full cannot be approved. */
export const MAX_DIFF_LINES = 5000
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
  /** Version label of that text (file name without `.md` or `.txt`, or the built-in label). */
  version: string
  /** File name of that text when it is a stored version; two versions can share a label (`.md` and `.txt`). */
  fileName?: string
  /** Set when `current.txt` does not match the approved record. */
  warning?: UnapprovedPrompt
}

let tmpCounter = 0

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Read a prompt file, refusing one over the size limit before reading it. */
export function readPromptBytes(file: string, label: string): Buffer {
  const size = fs.statSync(file).size
  if (size > MAX_PROMPT_BYTES) throw new Error(`${label} is too large to read (${size} bytes; the limit is ${MAX_PROMPT_BYTES})`)
  return fs.readFileSync(file)
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function writeFileAtomic(filePath: string, data: string | Buffer): void {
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

/** What the lint needs to know about a text; kept per proposal file so an unchanged file is not read again. */
interface PromptFacts {
  chars: number
  missing: string[]
}

function promptFacts(text: string): PromptFacts {
  const trimmed = String(text ?? '').trim()
  return { chars: trimmed.length, missing: trimmed.length === 0 ? [] : missingPromptPlaceholders(trimmed) }
}

function problemsFromFacts(facts: PromptFacts, limits: { maxChars: number; activeChars: number }): PromptProblem[] {
  if (facts.chars === 0) return [{ code: 'empty', message: 'Prompt text cannot be empty' }]
  const problems: PromptProblem[] = []
  if (facts.missing.length > 0) {
    problems.push({
      code: 'placeholders',
      message: `Prompt must contain ${facts.missing.join(' and ')} so each wake can fill in the check number and completion file`
    })
  }
  const { maxChars, activeChars } = limits
  if (facts.chars > maxChars) {
    if (activeChars <= maxChars) {
      problems.push({ code: 'size', message: `Prompt is ${facts.chars} characters; the size budget is ${maxChars}` })
    } else if (facts.chars >= activeChars) {
      problems.push({
        code: 'size',
        message:
          `Prompt is ${facts.chars} characters; the size budget is ${maxChars} and the active prompt is ` +
          `${activeChars}, so a new version must be smaller than the active prompt`
      })
    }
  }
  return problems
}

/**
 * Problems that stop a prompt text from becoming the active prompt. Size: it fits the budget, or
 * the active prompt is already over the budget and this text is strictly smaller than it, so an
 * over-budget prompt can only shrink. Lengths are of the trimmed text.
 */
export function lintPromptText(text: string, limits: { maxChars: number; activeChars: number }): PromptProblem[] {
  return problemsFromFacts(promptFacts(text), limits)
}

function recordPath(paths: PromptPaths): string {
  return path.join(paths.stateDir, APPROVED_RECORD_FILE)
}

function copyPath(paths: PromptPaths): string {
  return path.join(paths.stateDir, APPROVED_COPY_FILE)
}

const PROMPT_EXTENSION = /\.(?:md|txt)$/i

/** Extension of a version Mentat writes. Orca picks the editor by extension, so a version opens as markdown. */
export const NEW_PROMPT_VERSION_EXTENSION = '.md'

/** Extensions a stored version or a proposal may have, in the order a name without one is resolved. */
export const PROMPT_EXTENSIONS: readonly string[] = [NEW_PROMPT_VERSION_EXTENSION, '.txt']

/** True when the name ends in an extension a prompt version or proposal may have (`.md` or `.txt`). */
export function hasPromptExtension(name: string): boolean {
  return PROMPT_EXTENSION.test(name)
}

/** A version's label: its file name without `.md` or `.txt`. */
export function promptVersionLabel(fileName: string): string {
  return fileName.replace(PROMPT_EXTENSION, '')
}

/** A markdown file is a version only under a prompt name, so notes kept beside the prompts are not listed. */
const MARKDOWN_VERSION_NAME = /^(?:supervisor-prompt-.+|v\d+)\.md$/i

/**
 * True for a file the version list shows: any `.txt`, or a `.md` named `supervisor-prompt-<name>.md` or
 * `v<N>.md`; never the `current.txt` pointer or a temp file.
 */
export function isPromptVersionFile(name: string): boolean {
  if (!hasPromptExtension(name) || name.toLowerCase() === 'current.txt' || name.includes('.tmp')) return false
  return !/\.md$/i.test(name) || MARKDOWN_VERSION_NAME.test(name)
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
    bytes: readPromptBytes(paths.promptFile, 'current.txt'),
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

/** True when `fileName` is current.txt itself: it cannot be a link target, or current.txt would point to itself. */
function isCurrentName(paths: PromptPaths, fileName: string): boolean {
  return fileName.toLowerCase() === path.basename(paths.promptFile).toLowerCase()
}

/**
 * The approved file's bytes when current.txt can be pointed back at it: it still holds the
 * approved text. Null for the built-in, a changed file, and a record that names current.txt itself.
 */
export function approvedFileBytes(paths: PromptPaths): { fileName: string; bytes: Buffer } | null {
  const { record } = readApprovedRecord(paths)
  if (!record || record.fileName === BUILTIN_PROMPT_NAME || isCurrentName(paths, record.fileName)) return null
  const bytes = readIfHash(path.join(paths.promptDir, record.fileName), record.sha256)
  return bytes ? { fileName: record.fileName, bytes } : null
}

const builtin = (warning?: UnapprovedPrompt): ActivePrompt => ({
  text: DEFAULT_SUPERVISOR_PROMPT.trim(),
  version: BUILTIN_PROMPT_LABEL,
  ...(warning ? { warning } : {})
})

const HOW_TO_APPROVE =
  'To approve a prompt in the Mentat panel: pick a version, press View, then Apply; or press New version, edit the copy it opens, and apply it.'

function readIfHash(file: string, sha256: string): Buffer | null {
  try {
    const bytes = readPromptBytes(file, path.basename(file))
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
      // Unreadable on the very first resolve: the baseline is the built-in default, so whatever
      // current.txt holds once it can be read is reviewed by the owner, not adopted.
      let recorded = ''
      try {
        writeRecord(paths, BUILTIN_PROMPT_NAME, null, 'bootstrap')
      } catch (err: unknown) {
        recorded = ` Mentat could not record the built-in default as the approved prompt (${errorMessage(err)}).`
      }
      return builtin({
        found,
        approved: BUILTIN_PROMPT_LABEL,
        using: 'built-in default',
        message: `current.txt cannot be read (${currentError}); Mentat is using the built-in default prompt.${recorded} ${HOW_TO_APPROVE}`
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
      version: promptVersionLabel(current.fileName),
      fileName: current.fileName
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
    return { text: current.bytes.toString('utf8').trim(), version: promptVersionLabel(record.fileName), fileName: record.fileName }
  }

  const what = currentError
    ? `current.txt cannot be read (${currentError})`
    : !current
      ? `current.txt is missing; the approved prompt is ${approved}`
      : current.fileName === record.fileName
        ? `${approved} was changed after it was approved`
        : `current.txt points to ${found}, which the owner has not approved (approved: ${approved})`

  const version = promptVersionLabel(record.fileName)
  const fromFile = readIfHash(path.join(paths.promptDir, record.fileName), record.sha256)
  if (fromFile) {
    return {
      text: fromFile.toString('utf8').trim(),
      version,
      warning: { found, approved, using: 'approved file', remedies: isCurrentName(paths, record.fileName) ? review : [...review, 'restore'], message: `${what}. Mentat is using the approved ${approved}. ${HOW_TO_APPROVE}` }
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

/** Highest numbered suffix tried before giving up on a free proposal name. */
const MAX_PROPOSAL_SUFFIX = 1000

/**
 * Create the proposals folder and return the file the self-review after `completed` should write.
 * A pending proposal from an earlier review at the same check keeps its file: the new one gets
 * `-2`, `-3` and so on, so a second review never overwrites a proposal the owner has not seen.
 */
export function prepareProposalTarget(paths: PromptPaths, completed: number): string {
  const dir = proposalsDir(paths)
  fs.mkdirSync(dir, { recursive: true })
  for (let n = 1; n <= MAX_PROPOSAL_SUFFIX; n++) {
    const target = path.join(dir, `supervisor-prompt-proposal-${completed}${n === 1 ? '' : `-${n}`}.txt`)
    if (!fs.existsSync(target)) return target
  }
  throw new Error(`No free proposal file name for check ${completed} in ${dir}`)
}

/** A markdown file is a proposal only under a proposal name, so notes kept beside the proposals are not listed. */
const MARKDOWN_PROPOSAL_NAME = /^supervisor-prompt-proposal-.+\.md$/i

function isProposalName(name: string): boolean {
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || !hasPromptExtension(name) || name.includes('..') || name.includes('.tmp')) return false
  return !/\.md$/i.test(name) || MARKDOWN_PROPOSAL_NAME.test(name)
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
  return readPromptBytes(proposalPath(paths, fileName), `Proposal ${String(fileName)}`)
}

/** Full text of a pending proposal. */
export function readPromptProposal(paths: PromptPaths, fileName: unknown): string {
  return readPromptProposalBytes(paths, fileName).toString('utf8').trim()
}

/** Facts of proposal files already read, by path; valid while the file's size and modified time are the same. */
const proposalFactsCache = new Map<string, { size: number; mtimeMs: number; facts: PromptFacts }>()

/**
 * Pending proposals, highest number first, each linted against the budget and the active prompt's
 * size. Bounded: at most `MAX_PROPOSALS_LISTED` files, none over `MAX_PROMPT_BYTES`, and at most
 * `LISTING_READ_BUDGET_BYTES` read per call. A file left unread says so and is read by a later call.
 */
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
  const listed = new Set<string>()
  let bytesRead = 0
  for (const fileName of sorted.slice(0, MAX_PROPOSALS_LISTED)) {
    const file = path.join(dir, fileName)
    listed.add(file)
    let summary: PromptProposalSummary
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      const base = { fileName, activeChars: limits.activeChars, modifiedAt: Math.round(stat.mtimeMs) }
      const unread = (problem: string): PromptProposalSummary => ({
        ...base,
        chars: stat.size,
        delta: stat.size - limits.activeChars,
        problems: [problem]
      })
      const cached = proposalFactsCache.get(file)
      let facts: PromptFacts | null = cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs ? cached.facts : null
      if (!facts) {
        if (stat.size > MAX_PROMPT_BYTES) {
          summary = unread(`File is too large to read (${stat.size} bytes; the limit is ${MAX_PROMPT_BYTES})`)
          out.push(summary)
          continue
        }
        if (bytesRead > 0 && bytesRead + stat.size > LISTING_READ_BUDGET_BYTES) {
          summary = unread('Not read yet: there are many large proposals. It is checked on a later refresh.')
          out.push(summary)
          continue
        }
        bytesRead += stat.size
        facts = promptFacts(readPromptProposal(paths, fileName))
        proposalFactsCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, facts })
      }
      summary = {
        ...base,
        chars: facts.chars,
        delta: facts.chars - limits.activeChars,
        problems: problemsFromFacts(facts, limits).map((p) => p.message)
      }
    } catch (err: unknown) {
      summary = { fileName, chars: 0, activeChars: limits.activeChars, delta: 0, modifiedAt: 0, problems: [errorMessage(err)] }
    }
    out.push(summary)
  }
  // Forget files of this folder that are gone, so the cache cannot grow without bound.
  for (const key of proposalFactsCache.keys()) {
    if (path.dirname(key) === dir && !listed.has(key)) proposalFactsCache.delete(key)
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
    kept = `${promptVersionLabel(name)}.${n}${path.extname(name)}`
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
  if (sha256Hex(readPromptBytes(file, 'The proposal')) !== approvedSha256) {
    throw new Error('the proposal file changed after it was approved; it was left in place as a new proposal')
  }
  fs.rmSync(file)
}

const diffLinesOf = (text: string): string[] => (text === '' ? [] : text.replace(/\r\n?/g, '\n').split('\n'))

/**
 * Line diff from `before` to `after`: kept (' '), removed ('-') and added ('+') lines in order,
 * at most `maxLines` of them (`truncated` says the rest was cut). CRLF and LF line ends are the
 * same line. Lines common to both ends are matched first; a middle too large to align is listed
 * as all of its removed lines followed by all of its added lines.
 */
export function boundedDiff(before: string, after: string, maxLines = MAX_DIFF_LINES): { diff: PromptDiffLine[]; truncated: boolean } {
  const a = diffLinesOf(before)
  const b = diffLinesOf(after)
  const diff: PromptDiffLine[] = []
  let truncated = false
  const push = (op: PromptDiffLine['op'], text: string): void => {
    if (diff.length < maxLines) diff.push({ op, text })
    else truncated = true
  }
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  for (let k = 0; k < start && !truncated; k++) push(' ', a[k])
  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  if (truncated) {
    // Already past the cap: nothing more is kept, so there is nothing to align.
  } else if (midA.length * midB.length > MAX_DIFF_CELLS) {
    for (let k = 0; k < midA.length && !truncated; k++) push('-', midA[k])
    for (let k = 0; k < midB.length && !truncated; k++) push('+', midB[k])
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
    while (i < midA.length && j < midB.length && !truncated) {
      if (midA[i] === midB[j]) {
        push(' ', midA[i])
        i++
        j++
      } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
        push('-', midA[i++])
      } else {
        push('+', midB[j++])
      }
    }
    while (i < midA.length && !truncated) push('-', midA[i++])
    while (j < midB.length && !truncated) push('+', midB[j++])
  }
  for (let k = endA; k < a.length && !truncated; k++) push(' ', a[k])
  return { diff, truncated }
}

/** The whole line diff, uncut: for texts known to be small. */
export function diffLines(before: string, after: string): PromptDiffLine[] {
  return boundedDiff(before, after, Number.MAX_SAFE_INTEGER).diff
}

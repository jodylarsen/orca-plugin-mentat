/**
 * The approved copy of the project rules (docs/session-driver.md section 5.1).
 *
 * Gates run code, so the driver reads its rules only from the copy made when the owner pressed
 * Approve, never from the rules file. An approval names the sha256 the owner was shown; one read of
 * the file is hashed, checked and stored, so nothing can change between the check and the copy.
 */
import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic, type DriverPaths } from './driver-store'
import type { DriverGatesView, DriverPolicyConfig } from './driver-types'
import { gatesView, parseApprovedPolicy, parsePolicy, policySha256 } from './quality-gates'

export interface ApprovedPolicy {
  sha256: string
  text: string
  approvedAt: number
}

/** Throws when the file cannot be read. */
export type PolicyReader = (file: string) => string

export const APPROVED_POLICY_FILE = 'policy-approved.json'
export const MAX_POLICY_BYTES = 256 * 1024
const OWNER_ONLY = 0o600
const EMPTY_CONFIG: DriverPolicyConfig = { projects: {} }

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function isMissing(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
}

/** What stands at the path is not read at all. */
class RefusedFileError extends Error {}

const notRegular = (file: string): Error => new RefusedFileError(`${file} is not a regular file, so it is not read`)
/** Opening a pipe would wait for a writer, and a terminal could become this process's own. Windows has neither flag. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOCTTY ?? 0)

/** At most one byte more than the limit, whatever size the file said it has. */
function readBytes(fd: number): Buffer {
  const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1)
  let length = 0
  while (length < buffer.length) {
    const read = fs.readSync(fd, buffer, length, buffer.length - length, null)
    if (read === 0) break
    length += read
  }
  return buffer.subarray(0, length)
}

/**
 * The file as text. Only a regular file is read, because a read from a pipe or a device may never
 * return, and the whole worker would wait with it. The path is looked at first, since opening a device
 * can have an effect; what counts is the look at the opened file. Bytes that are not UTF-8 are refused:
 * the text would not be the bytes the hash stands for.
 */
export function readRulesFile(file: string, look: (file: string) => Pick<fs.Stats, 'isFile'> = fs.statSync): string {
  if (!look(file).isFile()) throw notRegular(file)
  const fd = fs.openSync(file, OPEN_FLAGS)
  try {
    if (!fs.fstatSync(fd).isFile()) throw notRegular(file)
    const bytes = readBytes(fd)
    if (bytes.length > MAX_POLICY_BYTES) throw new RefusedFileError(tooLarge())
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } finally {
    fs.closeSync(fd)
  }
}

function tooLarge(): string {
  return `the rules file is larger than ${MAX_POLICY_BYTES / 1024} KiB`
}

function readLimited(file: string, readFile: PolicyReader): string {
  const text = readFile(file)
  if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) throw new RefusedFileError(tooLarge())
  return text
}

function approvedPath(paths: DriverPaths): string {
  return path.join(paths.dir, APPROVED_POLICY_FILE)
}

function isApprovedPolicy(raw: unknown): raw is ApprovedPolicy {
  if (typeof raw !== 'object' || raw === null) return false
  const { sha256, text, approvedAt } = raw as Record<string, unknown>
  return typeof sha256 === 'string' && typeof text === 'string' && typeof approvedAt === 'number'
}

/** The copy the owner approved; null when nothing was approved yet. A damaged copy is an error, never "nothing approved". */
export function readApprovedPolicy(paths: DriverPaths): { approved: ApprovedPolicy | null; error?: string } {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(approvedPath(paths), 'utf8'))
    if (!isApprovedPolicy(raw)) return { approved: null, error: 'the approved copy of the project rules is damaged' }
    if (policySha256(raw.text) !== raw.sha256) return { approved: null, error: 'the approved copy of the project rules does not have the hash it was approved with' }
    return { approved: { sha256: raw.sha256, text: raw.text, approvedAt: raw.approvedAt } }
  } catch (err: unknown) {
    return isMissing(err) ? { approved: null } : { approved: null, error: `the approved copy of the project rules could not be read: ${errorText(err)}` }
  }
}

/** Store the rules file as approved, when it still is what the owner was shown and has no problem. */
export function approvePolicy(input: {
  paths: DriverPaths
  policyFile: string
  shownSha256: string
  now: number
  readFile?: PolicyReader
}): { ok: true; approved: ApprovedPolicy } | { ok: false; error: string } {
  const { paths, policyFile, shownSha256, now, readFile = readRulesFile } = input
  let text: string
  try {
    text = readLimited(policyFile, readFile)
  } catch (err: unknown) {
    return { ok: false, error: `The project rules were not approved: ${errorText(err)}` }
  }
  const sha256 = policySha256(text)
  if (sha256 !== shownSha256) return { ok: false, error: 'The project rules file changed since it was shown. Nothing was approved: read the rules again.' }
  const { problems } = parsePolicy(text)
  if (problems.length > 0) return { ok: false, error: `The project rules have problems and cannot be approved: ${problems.join('; ')}` }
  const approved: ApprovedPolicy = { sha256, text, approvedAt: now }
  try {
    writeJsonAtomic(approvedPath(paths), approved)
    fs.chmodSync(approvedPath(paths), OWNER_ONLY)
  } catch (err: unknown) {
    return { ok: false, error: `The approved copy could not be stored: ${errorText(err)}` }
  }
  return { ok: true, approved }
}

export interface PolicyState {
  /** The rules in use: those of the approved copy. */
  config: DriverPolicyConfig
  /** Empty when there is no usable approved copy. */
  approvedSha256: string
  /** The rules the file holds now, approved or not: only to be shown. Absent when it cannot be read. */
  fileConfig?: DriverPolicyConfig
  /** The rules file as it is now, for the panel. */
  view: DriverGatesView
  /** The file is gone or is no longer the approved one; the approved copy stays in use. */
  changed: boolean
  /** There is something at the path that is not read: no regular file, or too large. No gate starts until that is put right. */
  refused?: string
  /** The approved copy cannot be used: `config` is empty because nothing is known, not because there are no rules. */
  error?: string
}

/** The rules file for the panel. A file that cannot be read has a problem and nothing to approve. */
function fileView(file: string, approvedSha256: string, readFile: PolicyReader): Pick<PolicyState, 'view' | 'fileConfig' | 'refused'> {
  try {
    const text = readLimited(file, readFile)
    return { view: gatesView({ file, text, approvedSha256 }), fileConfig: parsePolicy(text).config }
  } catch (err: unknown) {
    const none = gatesView({ file, text: null, approvedSha256 })
    if (isMissing(err)) return { view: none }
    return { view: { ...none, found: true, problems: [errorText(err)] }, ...(err instanceof RefusedFileError ? { refused: `the project rules file cannot be used: ${err.message}` } : {}) }
  }
}

/** What one pass needs to know about the rules. */
export function policyState(input: { paths: DriverPaths; policyFile: string; readFile?: PolicyReader }): PolicyState {
  const { paths, policyFile, readFile = readRulesFile } = input
  const { approved, error } = readApprovedPolicy(paths)
  const parsed = approved ? parseApprovedPolicy(approved.text) : null
  const unusable = error ?? (parsed && parsed.problems.length > 0 ? `the approved project rules can no longer be used: ${parsed.problems.join('; ')}` : undefined)
  const approvedSha256 = unusable ? '' : (approved?.sha256 ?? '')
  const gaps = unusable ? [] : (parsed?.gaps ?? [])
  const { view, fileConfig, refused } = fileView(policyFile, approvedSha256, readFile)
  return {
    config: unusable || !parsed ? EMPTY_CONFIG : parsed.config,
    approvedSha256,
    view: gaps.length > 0 ? { ...view, activeProblems: gaps } : view,
    ...(fileConfig ? { fileConfig } : {}),
    ...(refused ? { refused } : {}),
    changed: approvedSha256 !== '' && view.sha256 !== approvedSha256,
    ...(unusable ? { error: unusable } : {})
  }
}

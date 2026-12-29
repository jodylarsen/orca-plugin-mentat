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
import { gatesView, parsePolicy, policySha256 } from './quality-gates'

export interface ApprovedPolicy {
  sha256: string
  text: string
  approvedAt: number
}

export type PolicyReader = (file: string) => string

export const APPROVED_POLICY_FILE = 'policy-approved.json'
export const MAX_POLICY_BYTES = 256 * 1024
const OWNER_ONLY = 0o600
const EMPTY_CONFIG: DriverPolicyConfig = { projects: {} }

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function isMissing(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT'
}

/** The file as text. Bytes that are not UTF-8 are refused: the text would not be the bytes the hash stands for. */
const readUtf8: PolicyReader = (file) => {
  if (fs.statSync(file).size > MAX_POLICY_BYTES) throw new Error(tooLarge())
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file))
}

function tooLarge(): string {
  return `the rules file is larger than ${MAX_POLICY_BYTES / 1024} KiB`
}

function readLimited(file: string, readFile: PolicyReader): string {
  const text = readFile(file)
  if (Buffer.byteLength(text, 'utf8') > MAX_POLICY_BYTES) throw new Error(tooLarge())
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
  const { paths, policyFile, shownSha256, now, readFile = readUtf8 } = input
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
  /** The approved copy cannot be used: `config` is empty because nothing is known, not because there are no rules. */
  error?: string
}

/** The rules file for the panel. A file that cannot be read has a problem and nothing to approve. */
function fileView(file: string, approvedSha256: string, readFile: PolicyReader): Pick<PolicyState, 'view' | 'fileConfig'> {
  try {
    const text = readLimited(file, readFile)
    return { view: gatesView({ file, text, approvedSha256 }), fileConfig: parsePolicy(text).config }
  } catch (err: unknown) {
    const none = gatesView({ file, text: null, approvedSha256 })
    return { view: isMissing(err) ? none : { ...none, found: true, problems: [errorText(err)] } }
  }
}

/** What one pass needs to know about the rules. */
export function policyState(input: { paths: DriverPaths; policyFile: string; readFile?: PolicyReader }): PolicyState {
  const { paths, policyFile, readFile = readUtf8 } = input
  const { approved, error } = readApprovedPolicy(paths)
  const parsed = approved ? parsePolicy(approved.text) : null
  const unusable = error ?? (parsed && parsed.problems.length > 0 ? `the approved project rules can no longer be used: ${parsed.problems.join('; ')}` : undefined)
  const approvedSha256 = unusable ? '' : (approved?.sha256 ?? '')
  const { view, fileConfig } = fileView(policyFile, approvedSha256, readFile)
  return {
    config: unusable || !parsed ? EMPTY_CONFIG : parsed.config,
    approvedSha256,
    view,
    ...(fileConfig ? { fileConfig } : {}),
    changed: approvedSha256 !== '' && view.sha256 !== approvedSha256,
    ...(unusable ? { error: unusable } : {})
  }
}

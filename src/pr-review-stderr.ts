/** What a failed reviewer process left: its exit code and stderr, kept in the run folder and named in the result detail. Redacted and bounded. */
import { secretReason } from './pr-review-result.ts'

/** Only the end of stderr is ever looked at: the reason is there, and every scan below stays small. */
const STDERR_SCAN_CHARS = 65536
export const STDERR_SAVE_CHARS = 8000
export const STDERR_DETAIL_CHARS = 300
const MIN_SECRET_CHARS = 8

export interface ProcessFailure {
  exitCode: number | null
  stderr: string
}

/** Each known secret replaced where it stands whole. */
function redacted(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length < MIN_SECRET_CHARS ? t : t.split(s).join('[redacted]')), text)
}

/** Does a known secret show once everything that is not one of its characters is left out? That catches it split by any inserted text. Linear. */
function hidesSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => {
    if (secret.length < MIN_SECRET_CHARS) return false
    const alphabet = new Set(secret)
    let kept = ''
    for (const c of text) if (alphabet.has(c)) kept += c
    return kept.includes(secret)
  })
}

// The payload is bounded, so an introducer with no end costs a fixed amount, not a scan to the end of the text.
const OSC_RE = /(?:\x1b\]|\u009d)[^\x07\x1b\u009c]{0,512}(?:\x07|\x1b\\|\u009c)/g
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|\x1b[0-~]|\u009b[0-?]*[ -/]*[@-~]/g
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Terminal sequences and control characters taken out (line breaks and tabs stay), before anything is checked: a secret split by an escape must be whole when it is looked for. */
const sanitized = (text: string): string => text.replace(OSC_RE, '').replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, ' ').replace(CONTROL_RE, '')

/** Stderr safe to write: plain text, known secrets replaced, and the whole text withheld when it still looks like a credential. */
function safeStderr(stderr: string, secrets: readonly string[]): string {
  const plain = sanitized(stderr.length > STDERR_SCAN_CHARS ? stderr.slice(-STDERR_SCAN_CHARS) : stderr)
  const clean = redacted(plain, secrets)
  if (hidesSecret(clean, secrets)) return '[stderr withheld: it may hold a configured secret]'
  const why = secretReason(clean, secrets)
  return why ? `[stderr withheld: it matches a secret rule (${why})]` : clean
}

/** The text of the `<reviewer>.stderr.txt` file: the exit code, then the end of stderr. */
export function failureRecord(failure: ProcessFailure, secrets: readonly string[]): string {
  const safe = safeStderr(failure.stderr, secrets)
  const kept = safe.length > STDERR_SAVE_CHARS ? `[first ${safe.length - STDERR_SAVE_CHARS} characters cut]\n${safe.slice(-STDERR_SAVE_CHARS)}` : safe
  return `exit code: ${failure.exitCode ?? 'none'}\n--- stderr ---\n${kept}\n`
}

const EXPLICIT_ERROR_RE = /^\W*(?:error|fatal|panic)\s*[:!-]/i
const TERMINAL_CAUSE_RE = /usage limit|too many requests|out of memory/i
const CAUSE_WORDS_RE = /quota|exceed|exhaust|limit|denied|unauthori[sz]ed|refused|unavailable|timed? ?out|\bfailed\b|\brate\b/i

/** A line of already sanitized stderr. */
const plainLine = (line: string): string => line.trim()

/** One short sentence for the result detail: the exit code and the line of stderr that most likely gives the reason (the last one that names an error, else the last one). */
export function causeNote(failure: ProcessFailure, secrets: readonly string[]): string {
  const code = failure.exitCode === null ? 'no exit code' : `exit code ${failure.exitCode}`
  const lines = safeStderr(failure.stderr, secrets).split(/\r?\n/).map(plainLine).filter(Boolean)
  const reversed = [...lines].reverse()
  const line = reversed.find((l) => EXPLICIT_ERROR_RE.test(l) || TERMINAL_CAUSE_RE.test(l)) ?? reversed.find((l) => CAUSE_WORDS_RE.test(l)) ?? lines.at(-1)
  if (!line) return `${code}, no stderr`
  return `${code}, stderr: ${line.length > STDERR_DETAIL_CHARS ? `${line.slice(0, STDERR_DETAIL_CHARS)}...` : line}`
}

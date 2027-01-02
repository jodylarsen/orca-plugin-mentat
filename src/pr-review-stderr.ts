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

/** Most characters a reader could put between two characters of a secret and still have it read as the secret. */
const SPLIT_GAP = 8

/** Longer secrets are only replaced where they stand whole, and only the end of the text is searched for a split one: that keeps the search small. */
const SPLIT_MAX_SECRET_CHARS = 128
const SPLIT_SCAN_CHARS = 16384

/** Do the characters of a known secret follow each other in the text, each within `SPLIT_GAP` characters of the last? That catches a secret split by inserted text, inserted characters of its own alphabet included. Every place a character can be reached from is kept, so a repeated character cannot lead the search astray. */
function hidesSecret(text: string, secrets: readonly string[]): boolean {
  const end = text.length > SPLIT_SCAN_CHARS ? text.slice(-SPLIT_SCAN_CHARS) : text
  return secrets.some((secret) => {
    if (secret.length < MIN_SECRET_CHARS || secret.length > SPLIT_MAX_SECRET_CHARS) return false
    let at = new Set<number>()
    for (let i = end.indexOf(secret[0]); i !== -1; i = end.indexOf(secret[0], i + 1)) at.add(i)
    for (let k = 1; k < secret.length && at.size; k++) {
      const next = new Set<number>()
      for (const p of at) for (let q = p + 1; q <= p + 1 + SPLIT_GAP && q < end.length; q++) if (end[q] === secret[k]) next.add(q)
      at = next
    }
    return at.size > 0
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
  // A cut can fall inside a secret, and what is left of it would match nothing: the start of a cut text is dropped, as far as a secret split by inserted text could reach.
  const cut = stderr.length > STDERR_SCAN_CHARS
  const reach = Math.min(STDERR_SCAN_CHARS / 4, Math.max(0, ...secrets.map((s) => s.length)) * (SPLIT_GAP + 1))
  // The drop is made on the raw text, so a stretch of escape codes that sanitizing removes cannot eat the reason at the end.
  const plain = sanitized(cut ? stderr.slice(-STDERR_SCAN_CHARS).slice(reach) : stderr)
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

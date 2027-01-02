/** What a failed reviewer process left: its exit code and stderr, kept in the run folder and named in the result detail. Redacted and bounded. */
import { secretReason } from './pr-review-result.ts'

/** Only the end of stderr is ever looked at: the reason is there, and every scan below stays small. */
const STDERR_SCAN_CHARS = 65536
export const STDERR_SAVE_CHARS = 8000
export const STDERR_DETAIL_CHARS = 300
/** Split-secret search needs this many characters: a shorter secret would match ordinary text. */
const MIN_SECRET_CHARS = 8
/** Exact redaction takes a shorter one too: a secret of a few characters is still a secret. */
const MIN_REDACT_CHARS = 4

export interface ProcessFailure {
  exitCode: number | null
  stderr: string
}

/** Each known secret replaced where it stands whole. */
function redacted(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length < MIN_REDACT_CHARS ? t : t.split(s).join('[redacted]')), text)
}

/** Most characters a reader could put between two characters of a secret and still have it read as the secret. */
const SPLIT_GAP = 8

/** Longer secrets are only replaced where they stand whole: that keeps the search small. */
const SPLIT_MAX_SECRET_CHARS = 128
/** The start and the end of a secret that are looked for apart, with anything between them. */
const ANCHOR_CHARS = 5
/** What a cut of a long stderr drops at its start at least: a key or token that the cut fell inside is gone whole, whether or not a secret is configured. */
const CUT_MARGIN_CHARS = 1024

/** Do the characters of a known secret follow each other in the text, each within `SPLIT_GAP` characters of the last? That catches a secret split by inserted text, inserted characters of its own alphabet included. Every place a character can be reached from is kept, so a repeated character cannot lead the search astray. The whole text is searched, which is the text a cause is chosen from. */
function hidesSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => endsShow(text, secret) || splitShows(text, secret))
}

/** Does the start of a known secret show, and after it the end, however much text lies between? That catches a secret split by text of any length. */
function endsShow(text: string, secret: string): boolean {
  if (secret.length < 2 * ANCHOR_CHARS) return false
  const start = text.indexOf(secret.slice(0, ANCHOR_CHARS))
  return start !== -1 && text.indexOf(secret.slice(-ANCHOR_CHARS), start + ANCHOR_CHARS) !== -1
}

/** The characters of the secret follow each other, each within `SPLIT_GAP` of the last. */
function splitShows(text: string, secret: string): boolean {
  if (secret.length < MIN_SECRET_CHARS || secret.length > SPLIT_MAX_SECRET_CHARS) return false
  let at = new Uint8Array(text.length)
  let any = false
  for (let i = text.indexOf(secret[0]); i !== -1; i = text.indexOf(secret[0], i + 1)) {
    at[i] = 1
    any = true
  }
  for (let k = 1; k < secret.length && any; k++) {
    const next = new Uint8Array(text.length)
    any = false
    for (let p = 0; p < text.length; p++) {
      if (!at[p]) continue
      for (let q = p + 1; q <= p + 1 + SPLIT_GAP && q < text.length; q++) {
        if (text[q] === secret[k]) {
          next[q] = 1
          any = true
        }
      }
    }
    at = next
  }
  return any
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
  const reach = Math.min(STDERR_SCAN_CHARS / 4, Math.max(CUT_MARGIN_CHARS, ...secrets.map((s) => s.length * (SPLIT_GAP + 1))))
  // The drop is made on the raw text, so a stretch of escape codes that sanitizing removes cannot eat the reason at the end.
  // A secret that stands whole is replaced in the raw text before anything is cut, so a cut can never leave the tail of one.
  const whole = redacted(stderr, secrets)
  const cut = whole.length > STDERR_SCAN_CHARS
  const plain = sanitized(cut ? whole.slice(-STDERR_SCAN_CHARS).slice(reach) : whole)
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

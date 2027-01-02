/** What a failed reviewer process left: its exit code and stderr, kept in the run folder and named in the result detail. Redacted and bounded. */
import { secretReason } from './pr-review-result.ts'

export const STDERR_SAVE_CHARS = 8000
export const STDERR_DETAIL_CHARS = 300
const MIN_SECRET_CHARS = 8

export interface ProcessFailure {
  exitCode: number | null
  stderr: string
}

/** Each known secret replaced, also when whitespace was put between its characters. Linear: the text is scanned once for each secret, never by a pattern that can backtrack. */
function redacted(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length < MIN_SECRET_CHARS ? t : redactOne(t, s)), text)
}

const isBlank = (c: string): boolean => c === ' ' || c === '\t' || c === '\n'

function redactOne(text: string, secret: string): string {
  const want = [...secret].filter((c) => !isBlank(c))
  if (!want.length) return text
  let out = ''
  for (let i = 0; i < text.length;) {
    // Only a character that starts the secret can start a match, so a long run of blanks is read once, not once per position.
    if (text[i] !== want[0]) {
      out += text[i++]
      continue
    }
    let j = i
    let k = 0
    while (j < text.length && k < want.length && (text[j] === want[k] || isBlank(text[j]))) {
      if (text[j] === want[k]) k++
      j++
    }
    if (k === want.length) {
      out += '[redacted]'
      i = j
    } else {
      out += text[i++]
    }
  }
  return out
}

const OSC_RE = /(?:\x1b\]|\u009d)[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)/g
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]|\x1b[@-_]|\u009b[0-?]*[ -/]*[@-~]/g
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** Terminal sequences and control characters taken out (line breaks and tabs stay), before anything is checked: a secret split by an escape must be whole when it is looked for. */
const sanitized = (text: string): string => text.replace(OSC_RE, '').replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, ' ').replace(CONTROL_RE, '')

/** Stderr safe to write: plain text, known secrets replaced, and the whole text withheld when it still looks like a credential. */
function safeStderr(stderr: string, secrets: readonly string[]): string {
  const clean = redacted(sanitized(stderr), secrets)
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
const CAUSE_WORDS_RE = /quota|exceed|exhaust|limit|denied|unauthori[sz]ed|refused|unavailable|timed? ?out|\bfailed\b|\brate\b/i

/** A line of already sanitized stderr. */
const plainLine = (line: string): string => line.trim()

/** One short sentence for the result detail: the exit code and the line of stderr that most likely gives the reason (the last one that names an error, else the last one). */
export function causeNote(failure: ProcessFailure, secrets: readonly string[]): string {
  const code = failure.exitCode === null ? 'no exit code' : `exit code ${failure.exitCode}`
  const lines = safeStderr(failure.stderr, secrets).split(/\r?\n/).map(plainLine).filter(Boolean)
  const reversed = [...lines].reverse()
  const line = reversed.find((l) => EXPLICIT_ERROR_RE.test(l)) ?? reversed.find((l) => CAUSE_WORDS_RE.test(l)) ?? lines.at(-1)
  if (!line) return `${code}, no stderr`
  return `${code}, stderr: ${line.length > STDERR_DETAIL_CHARS ? `${line.slice(0, STDERR_DETAIL_CHARS)}...` : line}`
}

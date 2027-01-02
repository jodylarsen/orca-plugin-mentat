/** What a failed reviewer process left: its exit code and stderr, kept in the run folder and named in the result detail. Redacted and bounded. */
import { secretReason } from './pr-review-result.ts'

export const STDERR_SAVE_CHARS = 8000
export const STDERR_DETAIL_CHARS = 300
const MIN_SECRET_CHARS = 8

export interface ProcessFailure {
  exitCode: number | null
  stderr: string
}

function redacted(text: string, secrets: readonly string[]): string {
  return secrets.reduce((t, s) => (s.length >= MIN_SECRET_CHARS ? t.split(s).join('[redacted]') : t), text)
}

/** Stderr safe to write: known secrets replaced, and the whole text withheld when it still looks like a credential. */
function safeStderr(stderr: string, secrets: readonly string[]): string {
  const clean = redacted(stderr, secrets)
  const why = secretReason(clean, secrets)
  return why ? `[stderr withheld: it matches a secret rule (${why})]` : clean
}

/** The text of the `<reviewer>.stderr.txt` file: the exit code, then the end of stderr. */
export function failureRecord(failure: ProcessFailure, secrets: readonly string[]): string {
  const safe = safeStderr(failure.stderr, secrets)
  const kept = safe.length > STDERR_SAVE_CHARS ? `[first ${safe.length - STDERR_SAVE_CHARS} characters cut]\n${safe.slice(-STDERR_SAVE_CHARS)}` : safe
  return `exit code: ${failure.exitCode ?? 'none'}\n--- stderr ---\n${kept}\n`
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const CAUSE_WORDS_RE = /error|fail|limit|quota|exceed|exhaust|denied|refus|unavailable|timeout|rate/i

/** A line with terminal escapes and control characters (a carriage return included) taken out. */
const plainLine = (line: string): string => line.replace(ANSI_RE, '').replace(CONTROL_RE, ' ').trim()

/** One short sentence for the result detail: the exit code and the line of stderr that most likely gives the reason (the last one that names an error, else the last one). */
export function causeNote(failure: ProcessFailure, secrets: readonly string[]): string {
  const code = failure.exitCode === null ? 'no exit code' : `exit code ${failure.exitCode}`
  const lines = safeStderr(failure.stderr, secrets).split(/\r?\n/).map(plainLine).filter(Boolean)
  const line = [...lines].reverse().find((l) => CAUSE_WORDS_RE.test(l)) ?? lines.at(-1)
  if (!line) return `${code}, no stderr`
  return `${code}, stderr: ${line.length > STDERR_DETAIL_CHARS ? `${line.slice(0, STDERR_DETAIL_CHARS)}...` : line}`
}

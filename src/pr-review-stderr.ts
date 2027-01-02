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

/** One short sentence for the result detail: the exit code and the first line of stderr. */
export function causeNote(failure: ProcessFailure, secrets: readonly string[]): string {
  const code = failure.exitCode === null ? 'no exit code' : `exit code ${failure.exitCode}`
  const first = safeStderr(failure.stderr, secrets).split(/\r?\n/).find((l) => l.trim())?.trim()
  if (!first) return `${code}, no stderr`
  return `${code}, stderr: ${first.length > STDERR_DETAIL_CHARS ? `${first.slice(0, STDERR_DETAIL_CHARS)}...` : first}`
}

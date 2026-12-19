/**
 * One place for every error Mentat shows in its UI: each goes to `orca.log`
 * (`orca plugin logs local.mentat`) and to a rotated `errors.jsonl`, so a
 * warning that flashed in the panel can still be read afterwards.
 *
 * Errors that a snapshot reports again on every refresh are logged once while
 * they persist, and again only after they clear and come back.
 */
import fs from 'node:fs'
import path from 'node:path'

export const ERROR_LOG_FILE = 'errors.jsonl'
const DEFAULT_MAX_BYTES = 512 * 1024
const DEFAULT_REPEAT_WINDOW_MS = 60_000
const MAX_MESSAGE_CHARS = 2000
const MAX_SOURCE_CHARS = 120
const MAX_REMEMBERED = 500

export interface ErrorLogEntry {
  at: string
  source: string
  message: string
}

export interface ErrorLogger {
  /** Log one error. The same source and message again within the repeat window is skipped. */
  logError(source: string, message: unknown): void
  /**
   * Log the errors currently present under a source: new ones are logged,
   * ones still present are not logged again, and ones gone are forgotten.
   */
  reportCurrent(source: string, messages: readonly unknown[]): void
  readonly filePath: string
}

export interface ErrorLoggerOptions {
  dir: string
  log: (line: string) => void
  now?: () => number
  maxBytes?: number
  repeatWindowMs?: number
}

/** Text of an error-like value, bounded, never "[object Object]". */
export function errorText(value: unknown): string {
  let text: string
  if (typeof value === 'string') text = value
  else if (value && typeof value === 'object' && typeof (value as any).message === 'string') text = (value as any).message
  else {
    try {
      text = JSON.stringify(value) ?? String(value)
    } catch {
      text = String(value)
    }
  }
  const trimmed = text.trim() || '(empty error)'
  return trimmed.length > MAX_MESSAGE_CHARS ? `${trimmed.slice(0, MAX_MESSAGE_CHARS)}…` : trimmed
}

function cleanSource(source: unknown): string {
  const s = typeof source === 'string' && source.trim() ? source.trim() : 'unknown'
  return s.slice(0, MAX_SOURCE_CHARS)
}

export function createErrorLogger(opts: ErrorLoggerOptions): ErrorLogger {
  const filePath = path.join(opts.dir, ERROR_LOG_FILE)
  const rotatedPath = path.join(opts.dir, 'errors.1.jsonl')
  const now = opts.now ?? Date.now
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const windowMs = opts.repeatWindowMs ?? DEFAULT_REPEAT_WINDOW_MS
  const lastLogged = new Map<string, number>()
  const current = new Map<string, Set<string>>()

  const append = (entry: ErrorLogEntry) => {
    try {
      fs.mkdirSync(opts.dir, { recursive: true })
      const size = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0
      if (size >= maxBytes) fs.renameSync(filePath, rotatedPath)
      fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', { mode: 0o600 })
    } catch (err: any) {
      opts.log(`error log write failed (${filePath}): ${err?.message || err}`)
    }
  }

  const write = (source: string, message: string) => {
    opts.log(`[${source}] ${message}`)
    append({ at: new Date(now()).toISOString(), source, message })
  }

  return {
    filePath,
    logError(source, message) {
      const src = cleanSource(source)
      const text = errorText(message)
      const key = `${src}\u0000${text}`
      const t = now()
      const prev = lastLogged.get(key)
      if (prev !== undefined && t - prev < windowMs) return
      if (lastLogged.size >= MAX_REMEMBERED) {
        for (const [k, at] of lastLogged) if (t - at >= windowMs) lastLogged.delete(k)
      }
      lastLogged.set(key, t)
      write(src, text)
    },
    reportCurrent(source, messages) {
      const src = cleanSource(source)
      const next = new Set(messages.map(errorText))
      const before = current.get(src) ?? new Set<string>()
      for (const text of next) if (!before.has(text)) write(src, text)
      if (next.size) current.set(src, next)
      else current.delete(src)
    }
  }
}

/**
 * Counts how the driver's requests to a forge end (docs/session-driver.md section 2), so that a forge
 * that cannot be reached is not taken for pull requests that cannot be read. It changes no answer.
 *
 * What is kept of a failure is its class and a short reason. The reason is made from the error of the
 * connection or from the HTTP status, never from a request header or the body of an answer.
 */
import type { ForgeFailure, ForgeHostReads, ForgeOutcome, ProtectionRefusal } from './driver-forge-types'
import { cleanText } from './driver-scrub'
import { GithubRateLimitError } from './pr-lifecycle-forge'
import { ForgeHttpError, type FetchFn, type ForgeClient } from './pr-review'
import { oneLine } from './work-item'

export const FORGE_FAILURES: readonly ForgeFailure[] = ['unreachable', 'refused', 'limited', 'notUnderstood']
/** Hosts counted in one pass. A worktree names its host itself, so their number has to have an end. */
export const MAX_FORGE_HOSTS = 20
const MAX_HOST_CHARS = 100
const MAX_REASON_CHARS = 160
const REDACTED = '[redacted]'

interface Ended {
  outcome: ForgeOutcome
  reason?: string
  requiredUnread?: ProtectionRefusal
}

export interface ForgeMeter {
  note(host: string, ended: Ended): void
  /** What was counted since the last call, one entry per host, and starts anew. */
  take(): ForgeHostReads[]
}

/** The failure most requests ended with, or undefined when there was none. */
export function mainFailure(reads: Readonly<Record<ForgeFailure, number>>): ForgeFailure | undefined {
  return FORGE_FAILURES.filter((f) => reads[f] > 0).reduce<ForgeFailure | undefined>((most, f) => (most && reads[most] >= reads[f] ? most : f), undefined)
}

export function createForgeMeter(): ForgeMeter {
  let hosts = new Map<string, { counts: Record<ForgeOutcome, number>; reasons: Partial<Record<ForgeOutcome, string>>; requiredUnread?: ProtectionRefusal }>()
  return {
    note(rawHost, { outcome, reason, requiredUnread }): void {
      const host = oneLine(cleanText(rawHost.toLowerCase()), MAX_HOST_CHARS)
      const known = hosts.get(host)
      if (!known && hosts.size >= MAX_FORGE_HOSTS) return
      const { counts, reasons } = known ?? { counts: { answered: 0, unreachable: 0, refused: 0, limited: 0, notUnderstood: 0, notSetUp: 0 }, reasons: {} }
      const refusal = requiredUnread === 403 ? requiredUnread : (known?.requiredUnread ?? requiredUnread)
      hosts.set(host, { counts: { ...counts, [outcome]: counts[outcome] + 1 }, reasons: reason ? { [outcome]: reason, ...reasons } : reasons, ...(refusal ? { requiredUnread: refusal } : {}) })
    },
    take(): ForgeHostReads[] {
      const taken = [...hosts].map(([host, { counts, reasons, requiredUnread }]): ForgeHostReads => {
        const reason = reasons[mainFailure(counts) ?? 'notSetUp']
        return { host, ...counts, ...(reason ? { reason } : {}), ...(requiredUnread ? { requiredUnread } : {}) }
      })
      hosts = new Map()
      return taken
    }
  }
}

// ---------------------------------------------------------------------------
// How one request ended
// ---------------------------------------------------------------------------

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The error of a connection as one short line. Node puts what happened in `cause`. Redacted whole, then cut. */
function connectionReason(err: unknown, token: string): string {
  const { name, message, code, cause } = (err ?? {}) as { name?: unknown; message?: unknown; code?: unknown; cause?: { message?: unknown; code?: unknown } | null }
  if (name === 'TimeoutError' || name === 'AbortError') return 'no answer in time'
  const parts = [textOf(cause?.code) || textOf(code), textOf(cause?.message) || textOf(message)].filter(Boolean)
  const secrets = [token, token.trim()].filter(Boolean)
  const open = secrets.reduce((text, secret) => text.split(secret).join(REDACTED), parts.join(': '))
  return oneLine(cleanText(open), MAX_REASON_CHARS) || 'the connection failed'
}

const asksForRequired = (apiPath: string): boolean => apiPath.split('?')[0].endsWith('/protection')

/** Requests whose refusal the reader takes as an answer: a token often may not read them, and no fact of the driver needs them. */
const isOptional = (apiPath: string): boolean => /\/(protection|reviews)$/.test(apiPath.split('?')[0])

function httpEnd({ status }: ForgeHttpError, apiPath: string): Ended {
  const reason = `HTTP ${status}`
  if (status === 429) return { outcome: 'limited', reason }
  if (status === 401 || status === 403 || status === 404) {
    if (status !== 401 && isOptional(apiPath)) return { outcome: 'answered', ...(asksForRequired(apiPath) ? { requiredUnread: status } : {}) }
    // Both kinds of forge answer 404 for a repository the token may not see.
    return { outcome: 'refused', reason: status === 404 ? `${reason}, it is gone or the token may not see it` : reason }
  }
  return { outcome: status >= 500 ? 'unreachable' : 'notUnderstood', reason }
}

/** `broken` is set when the connection failed, before or while the body was read. */
function endOf(err: unknown, broken: { err: unknown } | null, apiPath: string, token: string): Ended {
  if (err instanceof GithubRateLimitError) return { outcome: 'limited', reason: `HTTP ${err.status}, rate limit` }
  if (err instanceof ForgeHttpError) return httpEnd(err, apiPath)
  if (broken) return { outcome: 'unreachable', reason: connectionReason(broken.err, token) }
  // The parser's own message quotes the body.
  return { outcome: 'notUnderstood', reason: 'the answer is not JSON' }
}

// ---------------------------------------------------------------------------
// The requests of one lookup
// ---------------------------------------------------------------------------

export interface ForgeReader extends ForgeClient {
  /** The last answer was JSON, but not in the form the driver expects. */
  misread(): void
  /** Every request so far was answered. */
  allAnswered(): boolean
}

export interface LookupReads {
  client: ForgeReader
  /** Hands the counts to the meter and says why the lookup failed, if a request did. */
  end(): ForgeFailure | undefined
}

/** One client for each request, so that a failed connection is known to be that request's own. */
export function meteredReads(meter: ForgeMeter, host: string, token: string, fetchFn: FetchFn, clientOn: (fetchFn: FetchFn) => ForgeClient): LookupReads {
  let ends: Ended[] = []
  const ask = async <T>(apiPath: string, read: (client: ForgeClient) => Promise<T>): Promise<T> => {
    let broken: { err: unknown } | null = null
    const breaks = (err: unknown): never => {
      broken = { err }
      throw err
    }
    const watched: FetchFn = async (url, init) => {
      const res = await fetchFn(url, init).catch(breaks)
      const { ok, status, headers } = res as typeof res & { headers?: unknown }
      const json = (): Promise<unknown> => res.json().catch((err: unknown) => ((err as { name?: unknown } | null)?.name === 'SyntaxError' ? Promise.reject(err) : breaks(err)))
      return { ok, status, headers, json, text: () => res.text() } as Awaited<ReturnType<FetchFn>>
    }
    try {
      const answer = await read(clientOn(watched))
      ends = [...ends, { outcome: 'answered' }]
      return answer
    } catch (err: unknown) {
      ends = [...ends, endOf(err, broken, apiPath, token)]
      throw err
    }
  }
  return {
    client: {
      json: (apiPath) => ask(apiPath, (client) => client.json(apiPath)),
      text: (apiPath) => ask(apiPath, (client) => client.text(apiPath)),
      misread(): void {
        const at = ends.map((e) => e.outcome).lastIndexOf('answered')
        ends = ends.map((e, i) => (i === at ? { outcome: 'notUnderstood', reason: 'the answer does not have the expected form' } : e))
      },
      allAnswered: () => ends.every((e) => e.outcome === 'answered')
    },
    end(): ForgeFailure | undefined {
      for (const ended of ends) meter.note(host, ended)
      return FORGE_FAILURES.find((f) => ends.some((e) => e.outcome === f))
    }
  }
}

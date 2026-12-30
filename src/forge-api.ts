/**
 * How the `mentat` MCP server reaches a Forgejo (or Gitea) forge: plain HTTPS calls to the API address in the
 * settings, each with a time limit and a bounded answer (docs/tickets-and-prs.md). The token goes into the
 * `Authorization` header and nowhere else: a redirect is never followed, and no text of an answer is
 * repeated that holds it. Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { failureKind } from './github-cli.ts'
import { secretReason } from './pr-review-result.ts'
import { publicText } from './public-text.ts'
import { TaskRefused } from './task-store.ts'

export const FORGE_TIMEOUT_MS = 30_000
const MAX_ANSWER_BYTES = 8 * 1024 * 1024
const MESSAGE_CHARS = 300
export const PAGE_SIZE = 50
/** Failures from before a connection stood: nobody can have acted on the call. */
const NOT_CONNECTED: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>

export interface ForgeOutcome {
  /** False when the call certainly reached nobody. */
  sent: boolean
  /** Null when no whole answer came. */
  status: number | null
  /** The parsed answer of a call that succeeded; undefined when it failed or the answer is no JSON. */
  json: unknown
  /** How many entries the whole list has, where the forge says it. */
  total: number | null
  /** Why it failed, in words an agent may read; '' when it succeeded. */
  problem: string
}

export interface ForgeApi {
  /** One call to `apiPath` below the API address, for at most `limitMs`. Never throws and never repeats a call. */
  call: (method: 'GET' | 'POST', apiPath: string, limitMs?: number, body?: unknown) => Promise<ForgeOutcome>
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

const isSuccess = (status: number | null): boolean => status !== null && status >= 200 && status < 300

const failed = (problem: string, more: Partial<ForgeOutcome> = {}): ForgeOutcome => ({ sent: true, status: null, json: undefined, total: null, problem, ...more })

class TooLarge extends Error {}

async function readText(response: Response): Promise<string> {
  if (!response.body) return ''
  const chunks: Uint8Array[] = []
  let bytes = 0
  // Leaving the loop closes the connection.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.length
    if (bytes > MAX_ANSWER_BYTES) throw new TooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The forge's own words about a failure, or nothing when they may hold a secret. */
function forgeMessage(body: unknown, token: string): string {
  const raw = isRecord(body) ? body.message : body
  if (typeof raw !== 'string') return ''
  const text = publicText(raw).trim().replace(/\s+/g, ' ')
  return secretReason(text, [token]) ? 'its message is withheld because it looks like it holds a secret' : text.slice(0, MESSAGE_CHARS)
}

function statusProblem(status: number, body: unknown, token: string): string {
  if (status >= 300 && status < 400) return `the forge answered with a redirect, which is not followed: the repository was renamed, or prReviewForgeApiUrl is not the address of the API (HTTP ${status})`
  const message = forgeMessage(body, token)
  return `the forge answered${message ? `: ${message}` : ' with an error'} (HTTP ${status})`
}

/** Whether the token is anywhere in the answer. Nothing of such an answer may reach a caller. */
const holds = (json: unknown, token: string): boolean => (JSON.stringify(json) ?? '').includes(JSON.stringify(token).slice(1, -1))

/** The code of a network failure. Its message is never repeated: it can quote what was sent. */
function codeOf(err: unknown): string {
  const cause = isRecord(err) || err instanceof Error ? (err as { cause?: unknown }).cause : undefined
  const code = (cause as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,60}$/.test(code) ? code : ''
}

export function createForgeApi(apiUrl: string, token: string, fetchFn: HttpFetch = fetch): ForgeApi {
  async function call(method: 'GET' | 'POST', apiPath: string, limitMs = FORGE_TIMEOUT_MS, body?: unknown): Promise<ForgeOutcome> {
    const url = new URL(apiPath, apiUrl).toString()
    if (!url.startsWith(apiUrl)) return failed('the address of the call leaves the API of the forge', { sent: false })
    const timeoutMs = Math.floor(Math.min(FORGE_TIMEOUT_MS, limitMs))
    if (timeoutMs < 1) return failed('there is no time left for the call', { sent: false })
    let status: number | null = null
    try {
      const response = await fetchFn(url, {
        method,
        headers: { Authorization: `token ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      })
      status = response.status
      const json = parsed(await readText(response))
      if (!isSuccess(status)) return failed(statusProblem(status, json, token), { status })
      if (holds(json, token)) return failed('the answer of the forge holds its own token, so it is not used', { status })
      const total = /^\d{1,9}$/.exec(response.headers.get('x-total-count') ?? '')
      return { sent: true, status, json, total: total ? Number(total[0]) : null, problem: '' }
    } catch (err) {
      if (err instanceof TooLarge) return isSuccess(status) ? { ...failed(''), status } : failed(`the forge answered with an error and too much text (HTTP ${status})`, { status })
      if (err instanceof Error && err.name === 'TimeoutError') return failed(`the forge gave no whole answer within ${timeoutMs} ms`)
      const code = codeOf(err)
      return failed(`the forge could not be reached, or the connection broke${code ? ` (${code})` : ''}`, { sent: !NOT_CONNECTED.has(code) })
    }
  }
  return { call }
}

/** Why an outcome is of no use, when its answer is not what was asked for. */
export const forgeProblem = (o: ForgeOutcome): string => o.problem || 'the answer has an unknown form or is too large'

/** What a failed call means for making it again, by the rule for GitHub (`failureKind`). */
export const forgeFailure = (o: ForgeOutcome): ReturnType<typeof failureKind> => failureKind(o.status, o.problem, isSuccess(o.status))

/** Whether a call that should have made something certainly made nothing: it reached nobody, or was refused. */
export const madeNothing = (o: ForgeOutcome): boolean => !o.sent || (o.status !== null && o.status >= 300 && o.status < 500 && o.status !== 408)

export type PagesRead = { ok: true } | { ok: false; outcome: ForgeOutcome }

/**
 * Reads a list page by page until `take` says that it has enough or the list has ended. A forge may give
 * fewer entries for a page than were asked for, so only its own count or an empty page is the end. A list
 * that is longer than `maxPages` is a failure, never a shorter list.
 */
export async function readPages(get: (page: string) => Promise<ForgeOutcome>, maxPages: number, take: (entries: readonly unknown[]) => boolean): Promise<PagesRead> {
  let seen = 0
  for (let page = 1; page <= maxPages; page++) {
    const outcome = await get(`limit=${PAGE_SIZE}&page=${page}`)
    if (!Array.isArray(outcome.json)) return { ok: false, outcome }
    if (take(outcome.json)) return { ok: true }
    seen += outcome.json.length
    if (outcome.json.length === 0 || (outcome.total !== null && seen >= outcome.total)) return { ok: true }
  }
  return { ok: false, outcome: failed(`the list has more than ${maxPages} pages`) }
}

/** The login the forge knows the token by. Refuses when it cannot be read. `lead` starts the refusal. */
export async function readLogin(call: () => Promise<ForgeOutcome>, lead: string): Promise<string> {
  const outcome = await call()
  const login = isRecord(outcome.json) ? outcome.json.login : undefined
  if (typeof login === 'string' && login !== '') return login
  throw new TaskRefused(`${lead}: the forge did not say which account its token belongs to: ${forgeProblem(outcome)}`)
}

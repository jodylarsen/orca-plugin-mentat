/**
 * The whole last message of a chat (docs/session-driver.md section 4.3). Orca's list has only its start, so
 * the driver reads the conversation (`orca agent read`) and takes the newest assistant message for the listed
 * one only when that is proven. Everything else leaves the message cut (`messageMayBeCut`), with one of the
 * fixed reasons below. Of a conversation only the end of that one message is kept, in memory, and only
 * when the redaction finds nothing in it.
 *
 * Fields read, as Orca CLI 1.4.324 returns them: orcaSessionId, state (`working`, `done`, or absent when that
 * is not known) and entries, oldest first: `{ kind: 'message', role, text }`, `{ kind: 'tool', state }`,
 * `{ kind: 'question' | 'approval', pending }`, `{ kind: 'error' }`; `shortened: true` on an entry Orca cut.
 */
import type { ChatProblem, ChatReadCounts } from './driver-chat-types'
import { LAST_MESSAGE_MAX_CHARS, chatMayBeCut, ownStateOf, reasonOf, statusFrom, type AgentStatus } from './driver-facts'
import { cleanText } from './driver-scrub'
import type { CliRunner } from './supervisor-state'

/** Newest entries asked for. The message that ends a turn is the last of them. */
export const CHAT_READ_ENTRIES = 20
export const CHAT_READ_TIMEOUT_MS = 5_000
/** A longer message is not looked at. */
export const CHAT_MESSAGE_MAX_CHARS = 200_000
/** New reads in one pass; the other chats have their turn in the next ones. */
export const MAX_CHAT_READS_PER_PASS = 40
export const CHAT_READ_CONCURRENCY = 3
/** After this many calls without an answer the rest of the pass asks no more: each may take the whole time limit. */
export const MAX_FAILED_CHAT_CALLS = 3
export const MAX_CHATS_KEPT = 500
/** `orca agent list` gives at most this much of a chat's message. */
const LISTED_CHARS = 200
const ID_PREFIX = 'orca_session_id:'
const LONE_SURROGATE_RE = /[\uD800-\uDBFF]$/

/** What is kept of a message that was read whole: its end as it is, in which the redaction found nothing, and the status its words give the session. */
export interface ChatMessage extends AgentStatus {
  tail: string
}
export type ChatRead = { message: ChatMessage } | { problem: ChatProblem }

type Json = Readonly<Record<string, unknown>>
const rec = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * What `orca agent list` makes of a chat's message: every run of white space becomes one space, the ends are
 * trimmed, and of that come the first 200 characters, without a space at their end. Observed, not documented:
 * it gave the listed text of every one of 43 chats on Orca 1.4.324. Should Orca change it, no message is proven.
 * Whether half a character pair at the cut is dropped was not seen; when it is not, the chat stays cut.
 */
export const listedForm = (message: string): string => message.replace(/\s+/g, ' ').trim().slice(0, LISTED_CHARS).replace(LONE_SURROGATE_RE, '').trimEnd()

const isMessage = (entry: Json): boolean => entry.kind === 'message'
/** The turn still runs, or waits for somebody, whatever the list says. A tool left running before the newest message says nothing about it. */
const isOpen = (entries: readonly Json[]): boolean =>
  entries.some((e) => e.pending === true) || entries.slice(entries.map(isMessage).lastIndexOf(true) + 1).some((e) => e.kind === 'tool' && e.state === 'running')

/** The whole text of the listed message, or why the answer does not prove that it has it. */
export function wholeMessage(answer: unknown, { sessionId, listed }: { sessionId: string; listed: string }): { text: string } | { problem: ChatProblem } {
  const { orcaSessionId, state, entries: given } = rec(answer)
  if (!Array.isArray(given) || typeof orcaSessionId !== 'string') return { problem: 'not-understood' }
  if (orcaSessionId !== sessionId) return { problem: 'other-session' }
  const entries = given.map(rec)
  if (state === 'working' || isOpen(entries)) return { problem: 'unfinished' }
  const newest = entries.filter(isMessage).at(-1)
  if (!newest || !entries.some((e) => isMessage(e) && e.role === 'assistant')) return { problem: 'no-message' }
  if (newest.role !== 'assistant') return { problem: 'newer-message' }
  if (typeof newest.text !== 'string') return { problem: 'not-understood' }
  if (newest.shortened !== undefined && newest.shortened !== false) return { problem: 'shortened' }
  if (newest.text.length > CHAT_MESSAGE_MAX_CHARS) return { problem: 'too-long' }
  return listed !== '' && listedForm(newest.text) === listed ? { text: newest.text } : { problem: 'other-message' }
}

/** The same characters in a string of its own: a part of a long string can keep all of that string in memory. */
const ownCopy = (part: string): string => Buffer.from(part, 'utf16le').toString('utf16le')

const sessionIdOf = (agent: unknown): string => text(rec(agent).orcaSessionId)

/** Ask Orca for the conversation of a listed chat. `failure`: why the call gave no answer, redacted. */
export async function readChat(cli: CliRunner, agent: unknown): Promise<{ read: ChatRead; failure?: string }> {
  const sessionId = sessionIdOf(agent)
  let answer: unknown
  try {
    answer = await cli(['agent', 'read', `${ID_PREFIX}${sessionId}`, '--environment', 'local', '--limit', String(CHAT_READ_ENTRIES)], { timeoutMs: CHAT_READ_TIMEOUT_MS })
  } catch (err: unknown) {
    return { read: { problem: 'call-failed' }, failure: reasonOf('agent read', err) }
  }
  const whole = wholeMessage(answer, { sessionId, listed: text(rec(agent).lastAssistantMessage) })
  if ('problem' in whole) return { read: whole }
  const end = whole.text.slice(-LAST_MESSAGE_MAX_CHARS)
  // Redacted whole and then cut: half a secret would no longer be recognised. What the redaction takes away may be
  // the question, so the readers never get a redacted end, and one that would need it is not kept at all.
  if (cleanText(whole.text).slice(-LAST_MESSAGE_MAX_CHARS) !== end) return { read: { problem: 'redacted' } }
  // The status is a word of our own, made of the whole text as it is, as for a terminal.
  return { read: { message: { tail: ownCopy(end), ...statusFrom(agent, whole.text) } } }
}

/** Whether there is a conversation worth reading: the listed message may be cut and no turn runs. */
export const needsReading = (agent: unknown): boolean => chatMayBeCut(agent) && ownStateOf(agent) !== 'working'

/** What the driver remembers of the chats between passes, by session ID. Never written to disk. */
export interface ChatMemory {
  /** `row`: everything of the list row the message and its status were taken for. */
  known: Map<string, { row: string; message: ChatMessage }>
  /** When a chat was last asked about without success, so that the others come first. */
  askedAt: Map<string, number>
}

export const createChatMemory = (): ChatMemory => ({ known: new Map(), askedAt: new Map() })

/** The part of a list row a message is known for: when any of it changes, the conversation is read again. */
function rowOf(agent: unknown): string {
  const { orcaSessionId, updatedAt, lastAssistantMessage, state, mainAgentState, workingMode } = rec(agent)
  return JSON.stringify([orcaSessionId, updatedAt, lastAssistantMessage, state, mainAgentState, workingMode])
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_CHATS_KEPT) map.delete([...map.keys()][0])
}

/** Without the chats Orca no longer lists. */
export function pruneChats({ known, askedAt }: ChatMemory, listed: ReadonlySet<string>): void {
  for (const map of [known, askedAt]) for (const id of [...map.keys()]) if (!listed.has(id)) map.delete(id)
}

export interface ChatsRead {
  chats: ReadonlyMap<string, ChatRead>
  counts: ChatReadCounts
}

/** The whole messages of these chats: from memory while the row is the same, else from Orca, within the limits of a pass. */
export async function readChats(cli: CliRunner, agents: readonly unknown[], memory: ChatMemory, now: number): Promise<ChatsRead> {
  const chats = new Map<string, ChatRead>()
  const counts: ChatReadCounts = { read: 0, cached: 0, failed: 0, notProven: 0, left: 0 }
  const asked = agents.filter((agent) => {
    const id = sessionIdOf(agent)
    const known = memory.known.get(id)
    if (known?.row !== rowOf(agent)) return true
    chats.set(id, { message: known.message })
    counts.cached += 1
    return false
  })
  const lastAsked = (agent: unknown): number => memory.askedAt.get(sessionIdOf(agent)) ?? 0
  const queue = [...asked].sort((a, b) => lastAsked(a) - lastAsked(b))
  let started = 0
  const lane = async (): Promise<void> => {
    while (started < Math.min(queue.length, MAX_CHAT_READS_PER_PASS) && counts.failed < MAX_FAILED_CHAT_CALLS) {
      const agent = queue[started++]
      const id = sessionIdOf(agent)
      const { read, failure } = await readChat(cli, agent)
      chats.set(id, read)
      if ('message' in read) {
        counts.read += 1
        remember(memory.known, id, { row: rowOf(agent), message: read.message })
        memory.askedAt.delete(id)
        continue
      }
      remember(memory.askedAt, id, now)
      if (failure === undefined) counts.notProven += 1
      else {
        counts.failed += 1
        counts.reason ??= failure
      }
    }
  }
  await Promise.all(Array.from({ length: CHAT_READ_CONCURRENCY }, lane))
  for (const agent of queue.slice(started)) chats.set(sessionIdOf(agent), { problem: 'left' })
  counts.left = queue.length - started
  return { chats, counts }
}

const some = (n: number, words: string): string[] => (n > 0 ? [`${n} ${words}`] : [])

/** The line on the Driver tab about the chats whose message Orca lists only in part, or '' when there were none. */
export function chatReadsText({ read, cached, failed, notProven, left, reason }: ChatReadCounts): string {
  const parts = [
    ...some(read + cached, 'read whole'),
    ...some(notProven, 'held, as the conversation did not prove that it has the whole listed message'),
    ...some(failed, `held, as Orca gave no conversation${reason ? ` (${reason})` : ''}`),
    ...some(left, 'left for a later pass')
  ]
  return parts.join('; ')
}

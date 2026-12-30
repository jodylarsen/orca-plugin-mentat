/**
 * The whole last message of a chat (docs/session-driver.md section 4.3). Orca's list has only its start, so
 * the driver reads the conversation (`orca agent read`) and takes the newest assistant message for the listed
 * one only when that is proven. Everything else leaves the message cut (`messageMayBeCut`), with one of the
 * fixed reasons below. Of a conversation only the end of that one message is kept, in memory, and only
 * when the redaction finds nothing in it.
 *
 * Fields read: orcaSessionId, state and entries, oldest first. In the conversations of 75 sessions (the newest
 * 100 entries of each) Orca CLI 1.4.326 gave: state `done`, `working` or none, which means not known; kinds
 * `message` (roles assistant, user, system), `tool` (states completed, failed), `question` (pending false) and
 * `error`. Not seen there but in Orca's own code: kind `approval`, pending true, a tool `running`, and
 * `shortened: true` on a message Orca cut. Anything else is not understood, and the chat stays held.
 */
import { createHash } from 'node:crypto'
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

const ENTRY_KINDS: ReadonlySet<string> = new Set(['message', 'tool', 'question', 'approval', 'error'])
const ROLES: ReadonlySet<string> = new Set(['assistant', 'user', 'system'])
const ENDED_TOOL_STATES: ReadonlySet<string> = new Set(['completed', 'failed'])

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
const isPrompt = (entry: Json): boolean => entry.kind === 'question' || entry.kind === 'approval'

/**
 * Commands of the owner that tell the agent nothing: they shorten the conversation or show something, and start no
 * turn. One that stands alone after the agent's last message leaves that message the last word (the owner's decision
 * of 2026-12-30; on that day `/compact` was all that followed the message of 8 of 36 idle chats). Never `/clear` or
 * `/resume`, after which the agent no longer has the conversation the message was part of, and never a command that
 * can start a turn.
 */
export const QUIET_COMMANDS: ReadonlySet<string> = new Set(['/compact', '/context', '/cost', '/usage', '/status', '/help'])

/** An entry of the owner that is one of those commands and nothing else, and that Orca gives whole. */
const isQuietCommand = (entry: Json): boolean =>
  isMessage(entry) && entry.role === 'user' && typeof entry.text === 'string' && QUIET_COMMANDS.has(entry.text.trim()) && (entry.shortened === undefined || entry.shortened === false)

/** An entry of a form that is known. A prompt has to say whether it waits. */
function isKnownEntry(entry: unknown): entry is Json {
  const { kind, role, pending } = rec(entry)
  if (pending !== undefined && typeof pending !== 'boolean') return false
  return typeof kind === 'string' && ENTRY_KINDS.has(kind) && (kind !== 'message' || ROLES.has(text(role))) && (!isPrompt(rec(entry)) || pending !== undefined)
}

/** Why what comes after the newest message does not leave it the last word of an ended turn, or null: only tools that ended may follow (the caller leaves out the quiet commands). */
function afterProblem(after: readonly Json[]): ChatProblem | null {
  const states = after.filter((e) => e.kind === 'tool').map((e) => e.state)
  if (states.includes('running')) return 'unfinished'
  if (states.some((state) => !ENDED_TOOL_STATES.has(text(state)))) return 'not-understood'
  return states.length < after.length ? 'newer-message' : null
}

/** The whole text of the listed message, or why the answer does not prove that it has it. Only what is known is accepted. */
export function wholeMessage(answer: unknown, { sessionId, listed }: { sessionId: string; listed: string }): { text: string } | { problem: ChatProblem } {
  const { orcaSessionId, state, entries } = rec(answer)
  if (!Array.isArray(entries) || typeof orcaSessionId !== 'string') return { problem: 'not-understood' }
  if (orcaSessionId !== sessionId) return { problem: 'other-session' }
  if (state === 'working') return { problem: 'unfinished' }
  if ((state !== undefined && state !== 'done') || !entries.every(isKnownEntry)) return { problem: 'not-understood' }
  if (entries.some((e) => e.pending === true)) return { problem: 'unfinished' }
  // The newest message that says something: a quiet command of the owner after it is passed over.
  const at = entries.map((e) => isMessage(e) && !isQuietCommand(e)).lastIndexOf(true)
  if (at < 0 || !entries.some((e) => isMessage(e) && e.role === 'assistant')) return { problem: 'no-message' }
  const newest = entries[at]
  if (newest.role !== 'assistant') return { problem: 'newer-message' }
  const after = afterProblem(entries.slice(at + 1).filter((e) => !isQuietCommand(e)))
  if (after) return { problem: after }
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
  /** `id`: the message of the list row it was read for (`messageIdOf`). */
  known: Map<string, { id: string; message: ChatMessage }>
  /** When a chat was last asked about without success, so that the others come first. */
  askedAt: Map<string, number>
}

export const createChatMemory = (): ChatMemory => ({ known: new Map(), askedAt: new Map() })

/** Which message a list row is about, as a hash: when anything of it changes, the conversation is read again and an earlier reading counts no more. */
export function messageIdOf(agent: unknown): string {
  const { orcaSessionId, updatedAt, lastAssistantMessage, state, mainAgentState, workingMode } = rec(agent)
  return createHash('sha256').update(JSON.stringify([orcaSessionId, updatedAt, lastAssistantMessage, state, mainAgentState, workingMode])).digest('hex')
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_CHATS_KEPT) map.delete([...map.keys()][0])
}

/** One chat read again, past the memory of it, which then has what this read found: a text that is out of date must not come back in the next pass. */
export async function readChatAgain(cli: CliRunner, agent: unknown, { known }: ChatMemory): Promise<ChatRead> {
  const { read } = await readChat(cli, agent)
  if ('message' in read) remember(known, sessionIdOf(agent), { id: messageIdOf(agent), message: read.message })
  else known.delete(sessionIdOf(agent))
  return read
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
    if (known?.id !== messageIdOf(agent)) return true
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
        remember(memory.known, id, { id: messageIdOf(agent), message: read.message })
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

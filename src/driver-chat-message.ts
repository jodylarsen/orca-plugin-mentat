/**
 * The whole last message of a chat, and the agent's messages before the last one of any session
 * (docs/session-driver.md section 4.3). Orca's list has only the start of a long chat message, so the driver
 * reads the conversation (`orca agent read`) and takes the newest assistant message for the listed one only
 * when that is proven. Everything else leaves the message cut (`messageMayBeCut`), with one of the fixed
 * reasons below. The same read gives up to three messages of the agent before that one, back to what the owner
 * last wrote. A session whose last message the list has whole is read for those alone, and only when its
 * conversation ends with the listed message (a terminal's character for character, a chat's short one in the form
 * the list gives it); otherwise it is judged by that message, as before.
 * Of a conversation only the ends of those messages are kept, at most four, in memory, and of each only when
 * the redaction finds nothing in it.
 *
 * Fields read: orcaSessionId, state and entries, oldest first. In the conversations of 75 sessions (the newest
 * 100 entries of each) Orca CLI 1.4.326 gave: state `done`, `working` or none, which means not known; kinds
 * `message` (roles assistant, user, system), `tool` (states completed, failed), `question` (pending false) and
 * `error`. Not seen there but in Orca's own code: kind `approval`, pending true, a tool `running`, and
 * `shortened: true` on a message Orca cut. Anything else is not understood, and the chat stays held.
 */
import { createHash } from 'node:crypto'
import { MESSAGES_REVIEWED, type ChatProblem, type ChatReadCounts, type EarlierReadCounts } from './driver-chat-types'
import { LAST_MESSAGE_MAX_CHARS, chatMayBeCut, isChat, ownStateOf, reasonOf, statusFrom, type AgentStatus } from './driver-facts'
import { cleanText } from './driver-scrub'
import type { CliRunner } from './supervisor-state'

/** Newest entries asked for. The message that ends a turn is the last of them; the older ones are for the messages before it. */
export const CHAT_READ_ENTRIES = 40
/** The newest of those in which the last message is looked for and proven. What is older never holds a chat. */
export const CHAT_PROOF_ENTRIES = 20
export const CHAT_READ_TIMEOUT_MS = 5_000
/** A longer message is not looked at. */
export const CHAT_MESSAGE_MAX_CHARS = 200_000
/** New reads in one pass; the other chats have their turn in the next ones. */
export const MAX_CHAT_READS_PER_PASS = 40
export const CHAT_READ_CONCURRENCY = 3
/** After this many calls without an answer the rest of the pass asks no more: each may take the whole time limit. */
export const MAX_FAILED_CHAT_CALLS = 3
export const MAX_CHATS_KEPT = 500
/**
 * After this many answers that did not end with exactly the listed message, a session whose message the list has
 * whole is not asked about again until its list row is another one: should Orca list such a message otherwise than
 * its conversation has it, that must not cost a call for every session in every pass.
 */
export const MAX_EARLIER_TRIES = 3
/** `orca agent list` gives at most this much of a chat's message. */
const LISTED_CHARS = 200
const ID_PREFIX = 'orca_session_id:'
const LONE_SURROGATE_RE = /[\uD800-\uDBFF]$/

/** What is kept of a message that was read whole: its end as it is, in which the redaction found nothing, and the status its words give the session. */
export interface ChatMessage extends AgentStatus {
  tail: string
}
/**
 * The ends of the agent's messages before its last one, newest first, as they are: at most three, none from before
 * the owner last wrote, and none in which the redaction found anything.
 */
export interface EarlierMessages {
  earlier: readonly string[]
}
/** What a conversation gave: with `message` for a chat whose listed message may be cut, without it for a session whose last message is the listed one. */
export type ConversationRead = ({ message: ChatMessage } & EarlierMessages) | EarlierMessages
export type ChatRead = ConversationRead | { problem: ChatProblem }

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

/** Where the newest message that says something stands: a quiet command of the owner after it is passed over. -1: there is none. */
const newestMessageAt = (entries: readonly unknown[]): number => entries.map((e) => isKnownEntry(e) && isMessage(e) && !isQuietCommand(e)).lastIndexOf(true)

/** What is asked of the listed message. `exact`: the list has it as it is (a terminal's), so the conversation must have that very text. */
export interface ListedMessage {
  sessionId: string
  listed: string
  exact?: boolean
}

/**
 * The whole text of the listed message, or why the answer does not prove that it has it. Only what is known is
 * accepted, and only the newest `CHAT_PROOF_ENTRIES` entries are looked at.
 */
export function wholeMessage(answer: unknown, { sessionId, listed, exact = false }: ListedMessage): { text: string } | { problem: ChatProblem } {
  const { orcaSessionId, state, entries: all } = rec(answer)
  if (!Array.isArray(all) || typeof orcaSessionId !== 'string') return { problem: 'not-understood' }
  if (orcaSessionId !== sessionId) return { problem: 'other-session' }
  if (state === 'working') return { problem: 'unfinished' }
  const entries = all.slice(-CHAT_PROOF_ENTRIES)
  if ((state !== undefined && state !== 'done') || !entries.every(isKnownEntry)) return { problem: 'not-understood' }
  if (entries.some((e) => e.pending === true)) return { problem: 'unfinished' }
  const at = newestMessageAt(entries)
  if (at < 0 || !entries.some((e) => isMessage(e) && e.role === 'assistant')) return { problem: 'no-message' }
  const newest = entries[at]
  if (newest.role !== 'assistant') return { problem: 'newer-message' }
  const after = afterProblem(entries.slice(at + 1).filter((e) => !isQuietCommand(e)))
  if (after) return { problem: after }
  if (typeof newest.text !== 'string') return { problem: 'not-understood' }
  if (newest.shortened !== undefined && newest.shortened !== false) return { problem: 'shortened' }
  if (newest.text.length > CHAT_MESSAGE_MAX_CHARS) return { problem: 'too-long' }
  const isListed = exact ? newest.text === listed : listedForm(newest.text) === listed
  return listed !== '' && isListed ? { text: newest.text } : { problem: 'other-message' }
}

/** The same characters in a string of its own: a part of a long string can keep all of that string in memory. */
const ownCopy = (part: string): string => Buffer.from(part, 'utf16le').toString('utf16le')

/**
 * The end of a message as it is, in a string of its own, or null when the redaction would change it. Redacted whole
 * and then cut: half a secret would no longer be recognised. What the redaction takes away may be the question, so
 * the readers never get a redacted end, and one that would need it is not kept at all.
 */
function cleanEnd(whole: string): string | null {
  const end = whole.slice(-LAST_MESSAGE_MAX_CHARS)
  return cleanText(whole).slice(-LAST_MESSAGE_MAX_CHARS) === end ? ownCopy(end) : null
}

/** The end of an earlier message of the agent, or null when it cannot be read as the last one must be: no text, shortened, too long, or something to redact. */
function earlierEnd({ text: whole, shortened }: Json): string | null {
  if (typeof whole !== 'string' || (shortened !== undefined && shortened !== false) || whole.length > CHAT_MESSAGE_MAX_CHARS) return null
  return cleanEnd(whole)
}

/**
 * The ends of the agent's messages before its last one, newest first, at most `MESSAGES_REVIEWED - 1`. The walk goes
 * back from the last message over all entries that were read. Tools, prompts that were answered, errors and quiet
 * commands of the owner are passed over. It ends at what the owner or Orca wrote, since what the agent asked before
 * that may be answered, and at an entry that is not known or a message that cannot be read, since nobody knows what
 * that hides: nothing older counts. Only for an answer `wholeMessage` accepted; of anything else it gives none.
 */
export function earlierMessages(answer: unknown): string[] {
  const { entries } = rec(answer)
  if (!Array.isArray(entries)) return []
  const last = newestMessageAt(entries)
  if (last < 0 || rec(entries[last]).role !== 'assistant') return []
  const found: string[] = []
  for (let i = last - 1; i >= 0 && found.length < MESSAGES_REVIEWED - 1; i--) {
    const entry: unknown = entries[i]
    if (!isKnownEntry(entry)) break
    if (!isMessage(entry) || isQuietCommand(entry)) continue
    const end = entry.role === 'assistant' ? earlierEnd(entry) : null
    if (end === null) break
    found.push(end)
  }
  return found
}

const sessionIdOf = (agent: unknown): string => text(rec(agent).orcaSessionId)

/** Ask Orca for the conversation of a listed session. `failure`: why the call gave no answer, redacted. */
export async function readChat(cli: CliRunner, agent: unknown): Promise<{ read: ChatRead; failure?: string }> {
  const sessionId = sessionIdOf(agent)
  let answer: unknown
  try {
    answer = await cli(['agent', 'read', `${ID_PREFIX}${sessionId}`, '--environment', 'local', '--limit', String(CHAT_READ_ENTRIES)], { timeoutMs: CHAT_READ_TIMEOUT_MS })
  } catch (err: unknown) {
    return { read: { problem: 'call-failed' }, failure: reasonOf('agent read', err) }
  }
  const isCut = chatMayBeCut(agent)
  // The list folds the white space of a chat's message, also of a short one: under the length at which it is cut, the listed form says which message it is.
  const whole = wholeMessage(answer, { sessionId, listed: text(rec(agent).lastAssistantMessage), exact: !isChat(rec(agent)) })
  if ('problem' in whole) return { read: whole }
  const earlier = earlierMessages(answer)
  // The list has the whole of this message, and the session is judged by it as listed: only what came before it is taken.
  if (!isCut) return { read: { earlier } }
  const tail = cleanEnd(whole.text)
  if (tail === null) return { read: { problem: 'redacted' } }
  // The status is a word of our own, made of the whole text as it is, as for a terminal.
  return { read: { message: { tail, ...statusFrom(agent, whole.text) }, earlier } }
}

/** Whether there is a conversation worth reading: the listed message may be cut and no turn runs. */
export const needsReading = (agent: unknown): boolean => chatMayBeCut(agent) && ownStateOf(agent) !== 'working'

/** Whether the conversation is read for the messages before the last one alone: the list has the whole of a message, and no turn runs. */
export const wantsEarlier = (agent: unknown): boolean => !chatMayBeCut(agent) && ownStateOf(agent) !== 'working' && text(rec(agent).lastAssistantMessage).trim() !== ''

/** Whether the conversation of this session is read at all. */
export const readsConversation = (agent: unknown): boolean => needsReading(agent) || wantsEarlier(agent)

/** What the driver remembers of the conversations between passes, by session ID. Never written to disk. */
export interface ChatMemory {
  /** `id`: the message of the list row it was read for (`messageIdOf`). */
  known: Map<string, { id: string; read: ConversationRead }>
  /** When a session was last asked about without success, so that the others come first. */
  askedAt: Map<string, number>
  /**
   * Sessions whose message the list has whole: how often the answer about one list row (`id`) did not give the
   * messages before it, and why the last time. A call without an answer is not counted.
   */
  unproven: Map<string, { id: string; tries: number; problem: ChatProblem }>
}

export const createChatMemory = (): ChatMemory => ({ known: new Map(), askedAt: new Map(), unproven: new Map() })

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

/** One conversation read again, past the memory of it, which then has what this read found: a text that is out of date must not come back in the next pass. */
export async function readChatAgain(cli: CliRunner, agent: unknown, { known, unproven }: ChatMemory): Promise<ChatRead> {
  const { read } = await readChat(cli, agent)
  if ('problem' in read) known.delete(sessionIdOf(agent))
  else {
    remember(known, sessionIdOf(agent), { id: messageIdOf(agent), read })
    unproven.delete(sessionIdOf(agent))
  }
  return read
}

/** Without the sessions Orca no longer lists. */
export function pruneChats({ known, askedAt, unproven }: ChatMemory, listed: ReadonlySet<string>): void {
  for (const map of [known, askedAt, unproven]) for (const id of [...map.keys()]) if (!listed.has(id)) map.delete(id)
}

export interface ChatsRead {
  chats: ReadonlyMap<string, ChatRead>
  counts: ChatReadCounts
}

/** What is counted while the conversations of a pass are read. */
interface Tally {
  counts: ChatReadCounts
  earlier: EarlierReadCounts
  /** Calls for the sessions whose message the list has whole that gave no answer. */
  othersFailed: number
}

/** Take what memory has for the same list row, and give back the sessions Orca has to be asked about. */
function fromMemory(agents: readonly unknown[], memory: ChatMemory, chats: Map<string, ChatRead>, { counts, earlier }: Tally): unknown[] {
  return agents.filter((agent) => {
    const id = sessionIdOf(agent)
    const row = messageIdOf(agent)
    const known = memory.known.get(id)
    const tried = memory.unproven.get(id)
    if (known?.id === row) {
      chats.set(id, known.read)
      if (chatMayBeCut(agent)) counts.cached += 1
      else earlier.cached += 1
    } else if (tried?.id === row && tried.tries >= MAX_EARLIER_TRIES) {
      chats.set(id, { problem: tried.problem })
      earlier.notRead += 1
    } else return true
    return false
  })
}

/** Put into memory what one read gave: the ends of the messages, or that it gave none, when, and for a session whose message the list has whole how often. */
function keep(memory: ChatMemory, agent: unknown, isCut: boolean, { read, failure }: { read: ChatRead; failure?: string }, now: number): void {
  const id = sessionIdOf(agent)
  const row = messageIdOf(agent)
  if (!('problem' in read)) {
    remember(memory.known, id, { id: row, read })
    memory.askedAt.delete(id)
    memory.unproven.delete(id)
    return
  }
  remember(memory.askedAt, id, now)
  if (isCut || failure !== undefined) return
  const before = memory.unproven.get(id)
  remember(memory.unproven, id, { id: row, tries: (before?.id === row ? before.tries : 0) + 1, problem: read.problem })
}

/** Count one read. A chat that gave nothing is held, and says why; another session is only judged by less. */
function count(tally: Tally, isCut: boolean, { read, failure }: { read: ChatRead; failure?: string }): void {
  const { counts, earlier } = tally
  const isRead = !('problem' in read)
  if (!isCut) {
    earlier[isRead ? 'read' : 'notRead'] += 1
    if (failure !== undefined) tally.othersFailed += 1
  } else if (isRead) counts.read += 1
  else if (failure === undefined) counts.notProven += 1
  else {
    counts.failed += 1
    counts.reason ??= failure
  }
}

/**
 * What the conversations of these sessions give: from memory while the row is the same, else from Orca, within the
 * limits of a pass. The chats whose message may be cut come first, since one that is not read is held. The other
 * sessions get what is left of the limit; a call for one of them that fails is counted apart, so that it never
 * keeps a chat from being read, and none of them is asked while Orca gives no conversation of the chats.
 */
export async function readChats(cli: CliRunner, agents: readonly unknown[], memory: ChatMemory, now: number): Promise<ChatsRead> {
  const chats = new Map<string, ChatRead>()
  const tally: Tally = { counts: { read: 0, cached: 0, failed: 0, notProven: 0, left: 0 }, earlier: { read: 0, cached: 0, notRead: 0 }, othersFailed: 0 }
  const { counts, earlier } = tally
  const asked = fromMemory(agents, memory, chats, tally)
  const lastAsked = (agent: unknown): number => memory.askedAt.get(sessionIdOf(agent)) ?? 0
  const inTurn = (list: readonly unknown[]): unknown[] => [...list].sort((a, b) => lastAsked(a) - lastAsked(b))
  const cut = inTurn(asked.filter(chatMayBeCut))
  const queue = [...cut, ...inTurn(asked.filter((agent) => !chatMayBeCut(agent)))]
  let started = 0
  const failedCalls = (): number => (started < cut.length ? counts.failed : counts.failed + tally.othersFailed)
  const lane = async (): Promise<void> => {
    while (started < Math.min(queue.length, MAX_CHAT_READS_PER_PASS) && failedCalls() < MAX_FAILED_CHAT_CALLS) {
      const isCut = started < cut.length
      const agent = queue[started++]
      const answer = await readChat(cli, agent)
      chats.set(sessionIdOf(agent), answer.read)
      count(tally, isCut, answer)
      keep(memory, agent, isCut, answer, now)
    }
  }
  await Promise.all(Array.from({ length: CHAT_READ_CONCURRENCY }, lane))
  for (const agent of queue.slice(started)) chats.set(sessionIdOf(agent), { problem: 'left' })
  counts.left = Math.max(0, cut.length - started)
  earlier.notRead += queue.length - Math.max(started, cut.length)
  const others = earlier.read + earlier.cached + earlier.notRead
  return { chats, counts: { ...counts, ...(others > 0 ? { earlier } : {}) } }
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

const sessions = (n: number): string => `${n} session${n === 1 ? '' : 's'}`

/**
 * The line on the Driver tab about the messages before the last one, of the sessions whose last message the list has
 * whole, or '' when there were none. None of them is held: where they were not read, the last message alone counts.
 */
export function earlierReadsText({ earlier }: ChatReadCounts): string {
  if (!earlier) return ''
  const { read, cached, notRead } = earlier
  const known = read + cached
  return [
    ...(known > 0 ? [`read for ${sessions(known)}${cached > 0 ? ` (${cached} from memory)` : ''}`] : []),
    ...(notRead > 0 ? [`not read for ${sessions(notRead)}, which ${notRead === 1 ? 'is judged by its' : 'are judged by their'} last message alone`] : [])
  ].join('; ')
}

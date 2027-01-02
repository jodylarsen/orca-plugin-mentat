/**
 * News about a session that waits for a person (docs/session-driver.md). A session that stops at a question or a
 * permission prompt waits for hours when nobody is at its terminal, and the state `needs_owner` with the rule
 * `permission-wait` was only journalled. After one idle window the driver raises one news line for the wait: the
 * session, what it waits for, and the first line of what it said, quoted as data. It never answers, and the line
 * is raised once for each wait: a wait is told apart by when the session entered it, so leaving the state and
 * waiting again is new news. Pure.
 */
import type { RuleId, SessionFact } from './driver-types'
import { classifyLastMessage } from './session-driver-messages'

const MINUTE_MS = 60_000
const MAX_QUOTE_CHARS = 160

/** Rules of sessions the driver leaves alone: their wait is not news. */
const NOT_TOLD: ReadonlySet<RuleId> = new Set<RuleId>(['role', 'paused'])

export type WaitKind = 'question' | 'permission-prompt' | 'input'

export interface OwnerWaitNews {
  /** The alarm key: one for each wait. */
  key: string
  detail: string
  kind: WaitKind
}

/** What the session waits for, from what is known: a prompt Orca found, a question in its message, or just for input. */
export function waitKindOf(session: Pick<SessionFact, 'permissionWait' | 'lastMessage'> & { quotable?: string }): WaitKind {
  if (session.permissionWait === true) return 'permission-prompt'
  // A question in either text is one; a text of white space only is no text.
  const asks = [session.quotable, session.lastMessage].some((text) => !!text && text.trim() !== '' && classifyLastMessage(text) === 'question')
  return asks ? 'question' : 'input'
}

const KIND_TEXT: Readonly<Record<WaitKind, string>> = {
  question: 'asks the owner a question',
  'permission-prompt': 'waits on a permission prompt',
  input: 'waits for input from a person'
}

/**
 * The first line with text in it, ended at its first question mark that ends a sentence (options that follow it on
 * the same line are not passed on; a question that names its options inside the sentence is quoted whole, and a line
 * with no question mark is quoted whole), cut, as a JSON string so that it is data and never reads as an instruction.
 * Empty when there is none.
 */
export function firstLineQuoted(text: string | undefined): string {
  const line = (text ?? '').split(/\r\n|[\r\n\u2028\u2029\u0085]/).map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l !== '')
  if (!line) return ''
  // A question mark that ends a sentence, not one inside a URL or a path.
  // Inline code is looked over, not into: a question mark in it does not end the question.
  const looked = line.replace(/`[^`]*`/g, (span) => ' '.repeat(span.length))
  const end = /\?[*_`"'\u201D\u2019)\]!]*(?=[\s:\u2026\u2014\u2013-]|$)/.exec(looked)
  const question = end ? line.slice(0, end.index + end[0].length) : line
  return JSON.stringify(question.slice(0, MAX_QUOTE_CHARS).replace(/[\uD800-\uDBFF]$/, ''))
}

/**
 * The news for a session that has waited for a person longer than one idle window, or null. The wait is the
 * session's own state (status `waiting`, which a question tool and a prompt both give; `statusSince` is then when
 * the wait began, for its length and for the key, and a prompt flag without that status is not timed), so
 * a session with no work item is told of too. A supervisor, question or briefing session (`role`) and a paused
 * one are not: they have their own owners. `statusSince` is when the session entered the wait.
 */
export function ownerWaitNews(input: { rule: RuleId; session: SessionFact; idleMinutes: number; now: number }): OwnerWaitNews | null {
  const { rule, session, idleMinutes, now } = input
  if (NOT_TOLD.has(rule) || !session.present || session.status !== 'waiting') return null
  // A time that was not read is no wait: it never counts as an old one.
  if (!Number.isFinite(session.statusSince) || session.statusSince <= 0) return null
  const waited = now - session.statusSince
  if (!(waited >= idleMinutes * MINUTE_MS)) return null
  const kind = waitKindOf(session)
  const quote = firstLineQuoted(session.quotable)
  const minutes = Math.floor(waited / MINUTE_MS)
  return {
    key: `owner-wait:${session.statusSince}`,
    kind,
    detail: `the session ${KIND_TEXT[kind]} and has waited ${minutes} minutes${quote ? `; its message begins ${quote}` : ''}. Nobody is answering in its terminal`
  }
}

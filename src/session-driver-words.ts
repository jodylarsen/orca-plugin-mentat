/**
 * What the words of the agent ask for (docs/session-driver.md, sections 4.1 rule 14 and 4.3): its last message and
 * up to three before it, Orca's own report of a blocker, and what a conversation was read as when it cannot be
 * read now. Words only ever hold a session back; an offer of the very step that is due is the one thing answered.
 */
import type { ChatReading, GitFact, RuleId, SessionFact, SessionFacts, WorkItem } from './driver-types'
import { isBlockedByText, type CutMessage } from './session-driver-guards'
import { blockerReason, decidingMessage, messagesOf, offeredStep } from './session-driver-messages'
import type { WorkContext } from './session-driver-rules'
import { newsAbout, type Verdict } from './session-driver-verdict'

/** The agent's question is an offer of the very step that is due, for the pull request that is there. */
export function offersDueStep(message: string, due: RuleId | null, { pr }: SessionFacts): boolean {
  const offer = offeredStep(message)
  if (!offer || !due || !offer.rules.includes(due)) return false
  return offer.prs.every((n) => pr !== null && pr !== 'none' && pr.number === n)
}

/** Told of once for a tip, whatever its words: the session chooses them, and can choose others after every turn. */
const blockedFor = (work: WorkItem, git: GitFact, reason: string): Verdict => ({ state: 'blocked', rule: 'agent-blocked', reason, escalate: true, newsKey: newsAbout('agent-blocked', work, git) })
const agentBlocked = ({ work, git }: WorkContext, message: string): Verdict => blockedFor(work, git, blockerReason(message))

const ASKED_OWNER: Verdict = { state: 'needs_owner', rule: 'asked-owner', reason: "The agent's last message asks the owner something.", next: "answer the agent's question" }
const ASKED_BEFORE: Verdict = { ...ASKED_OWNER, reason: 'A message of the agent before its last one asks the owner something.', earlier: true }

/**
 * Rule 14, and the answer a nudge asks for ("BLOCKED: ..."), which does not make Orca report the status as blocked.
 * The message that decides is the newest of the agent's last four that asks, waits or names a blocker
 * (`decidingMessage`), and it is judged as the last one is. So a message before the last one only ever holds the
 * session, or leaves it the step it would get anyway.
 */
function lastMessageRules(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): Verdict | null {
  const { settings, facts } = ctx.input
  const { quotable = facts.session.lastMessage } = facts.session
  // Finished work often tells of a blocker that is over.
  const { text, kind, place } = decidingMessage(messagesOf(facts.session), { onlyBlockedLine: isFinished })
  const isEarlier = place > 0
  if (kind === 'blocker') {
    // Quoted from the message that names it. The end of an earlier one is kept only when it has nothing to redact.
    return isEarlier ? { ...agentBlocked(ctx, text), earlier: true } : agentBlocked(ctx, quotable)
  }
  if (kind === 'none') return null
  // A step whose message is switched off gets no answer, so the question stays with the owner.
  const isAnswered = (rule: RuleId): boolean => settings.answerNextStep && !settings.disabledRules?.has(rule)
  const due = pipeline?.due ? pipeline.rule : null
  if (kind === 'question' && due !== null && isAnswered(due) && offersDueStep(text, due, facts)) return null
  // Whether that step is due was not read, so it is neither answered nor made a question for the owner.
  if (kind === 'question' && pipeline?.unread && offeredStep(text)?.rules.some(isAnswered)) return null
  return isEarlier ? ASKED_BEFORE : ASKED_OWNER
}

/** The verdict a reading stands for: null when the messages asked nothing and named no blocker. */
function verdictOf(kept: ChatReading, { work, git }: WorkContext): Verdict | null {
  const before = kept.earlier ? { earlier: true as const } : {}
  if (kept.as === 'agent-blocked') return { ...blockedFor(work, git, kept.reason ?? blockerReason('')), ...before }
  if (kept.as !== 'asked-owner') return null
  return kept.earlier ? ASKED_BEFORE : ASKED_OWNER
}

/** The reading of this same list row for this same work, or undefined. */
function keptReading({ input: { record, facts }, work }: WorkContext): ChatReading | undefined {
  const { messageId }: SessionFact & CutMessage = facts.session
  const kept = record?.chatReading
  return kept && messageId !== undefined && kept.message === messageId && kept.work === work.key ? kept : undefined
}

/**
 * What this same message of a chat was read as when the driver had the whole of it, while it has only the start:
 * null when it asked nothing and named no blocker. Undefined when nobody read this message whole: then the
 * start is all there is, and it can hold the session. The guard `chat-cut` keeps every action back all the same.
 */
function readBefore(ctx: WorkContext): Verdict | null | undefined {
  const { messageMayBeCut }: SessionFact & CutMessage = ctx.input.facts.session
  const kept = messageMayBeCut ? keptReading(ctx) : undefined
  return kept && verdictOf(kept, ctx)
}

/**
 * What the messages before this same last message held the session for when the conversation was read, while it
 * cannot be read: a session that asked the owner something must not get a message because Orca gives no answer for
 * a while. It only ever holds. A reading that held nothing, or that rests on the last message, is not used: the list
 * has that message whole, and it is judged anew.
 */
function heldBefore(ctx: WorkContext): Verdict | null {
  const { messageMayBeCut, earlierMessages }: SessionFact & CutMessage = ctx.input.facts.session
  const kept = !messageMayBeCut && earlierMessages === undefined ? keptReading(ctx) : undefined
  return kept?.earlier ? verdictOf(kept, ctx) : null
}

/** What the words of the agent's last messages ask for, and Orca's own report of a blocker. */
export function wordRules(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): Verdict | null {
  const { session } = ctx.input.facts
  const before = readBefore(ctx)
  // Over finished work the words of the last message are judged below, by the line "BLOCKED: ..." alone.
  if (session.status === 'blocked' && !((isFinished || before !== undefined) && isBlockedByText(session))) {
    // The reason is quoted from the end of the message, which this pass may not have.
    return before?.rule === 'agent-blocked' ? before : agentBlocked(ctx, session.quotable ?? session.lastMessage)
  }
  return before !== undefined ? before : (lastMessageRules(ctx, pipeline, isFinished) ?? heldBefore(ctx))
}

/**
 * The reading to keep of the messages this pass read from the conversation: a chat's whole last message, and of any
 * session the messages before the last one. Nothing when the conversation was not read: the reading before stays.
 */
export function chatReading(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): { chatReading?: ChatReading } {
  const { messageMayBeCut, messageId, earlierMessages }: SessionFact & CutMessage = ctx.input.facts.session
  if (messageMayBeCut || messageId === undefined || earlierMessages === undefined) return {}
  const verdict = wordRules(ctx, pipeline, isFinished)
  const read = { message: messageId, work: ctx.work.key }
  const before = verdict?.earlier ? { earlier: true as const } : {}
  if (verdict?.rule === 'agent-blocked') return { chatReading: { ...read, as: 'agent-blocked', reason: verdict.reason, ...before } }
  return verdict?.rule === 'asked-owner' ? { chatReading: { ...read, as: 'asked-owner', ...before } } : { chatReading: { ...read, as: 'neither' } }
}

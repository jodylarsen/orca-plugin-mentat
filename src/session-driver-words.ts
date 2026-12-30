/**
 * What the words of the agent ask for (docs/session-driver.md, sections 4.1 rule 14 and 4.3): its last message,
 * Orca's own report of a blocker, and what a chat's message was read as when it cannot be read whole now. Words only
 * ever hold a session back; an offer of the very step that is due is the one thing answered.
 */
import type { ChatReading, GitFact, RuleId, SessionFact, SessionFacts, WorkItem } from './driver-types'
import { isBlockedByText, type CutMessage } from './session-driver-guards'
import { blockerReason, classifyLastMessage, offeredStep } from './session-driver-messages'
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

/** Rule 14, and the answer a nudge asks for ("BLOCKED: ..."), which does not make Orca report the status as blocked. */
function lastMessageRules(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): Verdict | null {
  const { settings, facts } = ctx.input
  const { lastMessage, quotable = lastMessage } = facts.session
  // Finished work often tells of a blocker that is over.
  const kind = classifyLastMessage(lastMessage, { onlyBlockedLine: isFinished })
  if (kind === 'blocker') {
    return agentBlocked(ctx, quotable)
  }
  if (kind === 'none') return null
  // A step whose message is switched off gets no answer, so the question stays with the owner.
  const isAnswered = (rule: RuleId): boolean => settings.answerNextStep && !settings.disabledRules?.has(rule)
  const due = pipeline?.due ? pipeline.rule : null
  if (kind === 'question' && due !== null && isAnswered(due) && offersDueStep(lastMessage, due, facts)) return null
  // Whether that step is due was not read, so it is neither answered nor made a question for the owner.
  if (kind === 'question' && pipeline?.unread && offeredStep(lastMessage)?.rules.some(isAnswered)) return null
  return ASKED_OWNER
}

/**
 * What this same message of a chat was read as when the driver had the whole of it, while it has only the start:
 * null when it asked nothing and named no blocker. Undefined when nobody read this message whole: then the
 * start is all there is, and it can hold the session. The guard `chat-cut` keeps every action back all the same.
 */
function readBefore({ input: { record, facts }, work, git }: WorkContext): Verdict | null | undefined {
  const { messageMayBeCut, messageId }: SessionFact & CutMessage = facts.session
  const kept = record?.chatReading
  if (!messageMayBeCut || !kept || messageId === undefined || kept.message !== messageId || kept.work !== work.key) return undefined
  if (kept.as === 'agent-blocked') return blockedFor(work, git, kept.reason ?? blockerReason(''))
  return kept.as === 'asked-owner' ? ASKED_OWNER : null
}

/** What the words of the last message ask for, and Orca's own report of a blocker. */
export function wordRules(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): Verdict | null {
  const { session } = ctx.input.facts
  const before = readBefore(ctx)
  // Over finished work the words of the last message are judged below, by the line "BLOCKED: ..." alone.
  if (session.status === 'blocked' && !((isFinished || before !== undefined) && isBlockedByText(session))) {
    // The reason is quoted from the end of the message, which this pass may not have.
    return before?.rule === 'agent-blocked' ? before : agentBlocked(ctx, session.quotable ?? session.lastMessage)
  }
  return before !== undefined ? before : lastMessageRules(ctx, pipeline, isFinished)
}

/** The reading to keep of a chat's message this pass has whole; undefined when it has not, or when the list has all of it. */
export function chatReading(ctx: WorkContext, pipeline: Verdict | null, isFinished: boolean): { chatReading?: ChatReading } {
  const { messageMayBeCut, messageId }: SessionFact & CutMessage = ctx.input.facts.session
  if (messageMayBeCut || messageId === undefined) return {}
  const verdict = wordRules(ctx, pipeline, isFinished)
  const read = { message: messageId, work: ctx.work.key }
  if (verdict?.rule === 'agent-blocked') return { chatReading: { ...read, as: 'agent-blocked', reason: verdict.reason } }
  return { chatReading: { ...read, as: verdict?.rule === 'asked-owner' ? 'asked-owner' : 'neither' } }
}

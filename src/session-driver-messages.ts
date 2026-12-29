/**
 * How the session driver reads the end of an agent's last message (docs/session-driver.md, section
 * 4.3): its class, the agent's words for a blocker, and the step it offers. Fixed patterns only. A
 * message only ever holds a step back; it proves nothing.
 */
import type { MessageClass } from './driver-types'
import { isExplicitAgentBlocker } from './session-states'
import { oneLine } from './work-item'

/** How much of the end of a message is read for its class. */
const MESSAGE_TAIL_CHARS = 600

/** The line a nudge asks for (or "Blocker: ..."), with any Markdown around it, and an answer that says there is none. */
const BLOCKED_LINE_RE = /^[\s*_`#-]*BLOCKE[DR][*_`]*:(.*)$/gim
const NOTHING_RE = /^[\s*_`]*(?:none|nothing|no|n\/a|no blockers?|nothing (?:is )?blocked)?[\s*_`.!]*$/i
/** The agent says it waits for the owner. */
const WAITING_OWNER_RE = new RegExp(
  [
    '\\bwaiting (?:for|on) your\\b',
    '\\bawaiting your\\b',
    '\\bneeds? your (?:approval|decision|confirmation|go-ahead|input|answer)\\b',
    "(?:\\bis|'s) your call\\b",
    "(?:\\bis|'s) up to you\\b",
    '\\bonce you (?:approve|confirm|decide)\\b',
    '\\bplease (?:confirm|approve|decide|advise)\\b'
  ].join('|'),
  'i'
)
/** A direct question, or an offer that waits for a yes. A bare courtesy ("let me know if you have questions") is neither. */
const ASKING_RE = new RegExp(
  [
    '\\b(?:want me to|shall i|should i|do you want|would you like|may i)\\b',
    '\\bsay the word\\b',
    "\\blet me know (?:if|when|whether) you(?:(?:'d| would) like| want) me to\\b",
    "\\bif you(?:'d like| want),? i(?:'ll| can| will| could)\\b",
    '\\bhappy to\\b(?=[^.?!\\n]{1,160}\\bif you\\b(?! (?:have|need|run|hit|see)\\b))'
  ].join('|'),
  'i'
)
/** A sentence that ends in a question mark, with any Markdown after it. */
const ENDS_IN_QUESTION_RE = /\?[\s*_`"')\]]*$/

/** The end of a message, with typographic apostrophes made plain for the patterns. */
function messageTail(text: string): string {
  return text.trimEnd().slice(-MESSAGE_TAIL_CHARS).replace(/\u2019/g, "'")
}

/**
 * What the end of an agent's message asks for. The most restrictive class wins: a blocker, then
 * waiting for the owner, then a question. It only ever holds a step back; it proves nothing.
 */
export function classifyLastMessage(text: string): MessageClass {
  const tail = messageTail(text)
  if (!tail) return 'none'
  if ([...tail.matchAll(BLOCKED_LINE_RE)].some((m) => !NOTHING_RE.test(m[1]))) return 'blocker'
  if (isExplicitAgentBlocker(tail)) return 'blocker'
  if (WAITING_OWNER_RE.test(tail)) return 'waiting-owner'
  const lastLine = tail.split(/\r?\n/).filter((l) => l.trim()).pop() ?? ''
  return ASKING_RE.test(tail) || ENDS_IN_QUESTION_RE.test(lastLine) ? 'question' : 'none'
}

/** How far after the question or offer the step has to be named. */
const STEP_WINDOW_CHARS = 80
/** A choice between alternatives. "or not" and "or wait" are none, but waiting for the owner is. */
const CHOICE_RE = /\bor\b(?! not\b| wait\b(?! (?:for|on) you))|\bvs\b|\bversus\b/i
/** Words that make the question about something other than the plain step. */
const NOT_THE_PLAIN_STEP_RE = /\b(?:force|bypass|skip|without|hold|revert|reset|yourself|directly|despite|anyway|instead|deploy|production)\b/i
/** The steps the driver itself asks for. Look-aheads keep out other uses: "merge the two helpers", "commit to the API". */
const STEP_RE = new RegExp(
  [
    'commit(?! to\\b)',
    'push(?! back\\b)',
    '(?:open|create|raise|file) (?:(?:a|the|another|new|draft) ){0,3}(?:pull request|pr)',
    'merge(?! (?:the |these |those )?(?:two|three|both|functions?|modules?|configs?|files?|class|classes|logic|tables?|helpers?)\\b)',
    'rebase',
    '(?:re-?)?run (?:[\\w-]+ ){0,2}(?:review|tests|gates|checks)',
    'fix (?:the )?(?:[\\w-]+ )?(?:ci|checks?|tests?|lint|findings?)',
    'mark\\b[^.?!]{0,40}\\bready',
    'clean-? ?up',
    'close(?! (?:the |this |that |your )?(?:ticket|issue|pr|pull request|work package|milestone)\\b)',
    'remove (?:the |this )?worktree'
  ]
    .map((p) => `\\b${p}\\b`)
    .join('|'),
  'i'
)
/** "Go on", with nothing after it that names other work: "continue with the migration" is a question about the migration. */
const GO_ON_RE =
  /\b(?:proceed|continue|go ahead|carry on|move on)\b(?: (?:now|as planned|(?:with|to|on) (?:this|that|it|the next step)))*[\s,.?!*_`"')\]]*$/i

function isNextStepSentence(sentence: string): boolean {
  const asking = ASKING_RE.exec(sentence)
  if (!asking || CHOICE_RE.test(sentence) || NOT_THE_PLAIN_STEP_RE.test(sentence)) return false
  const after = sentence.slice(asking.index + asking[0].length)
  return STEP_RE.test(after.slice(0, STEP_WINDOW_CHARS)) || (after.length <= STEP_WINDOW_CHARS && GO_ON_RE.test(after))
}

/**
 * Whether all the message asks for or offers is a step the driver itself would ask for (setting
 * `driverAnswerNextStep`). One question about anything else keeps the whole message with the owner.
 */
export function namesNextStep(message: string): boolean {
  const sentences = messageTail(message).split(/(?<=[.!?][*_`"')\]]*)\s+|\n+/)
  const asking = sentences.filter((s) => ASKING_RE.test(s) || ENDS_IN_QUESTION_RE.test(s))
  return asking.length > 0 && asking.every(isNextStepSentence)
}

/** The agent's own words for a blocker, as quoted data on one line. */
export function blockerReason(message: string): string {
  const tail = messageTail(message)
  const line = [...tail.matchAll(BLOCKED_LINE_RE)].map((m) => m[1]).find((text) => !NOTHING_RE.test(text))
  const text = oneLine(line ?? tail.slice(-160), 160)
  return text ? `The agent reports a blocker: ${JSON.stringify(text)}.` : 'The agent reports a blocker.'
}

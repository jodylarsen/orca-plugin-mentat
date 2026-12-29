/**
 * How the session driver reads the end of an agent's last message (docs/session-driver.md, section
 * 4.3): its class, the agent's words for a blocker, and the one step it offers. Fixed patterns only. A
 * message only ever holds a step back; it proves nothing.
 */
import type { MessageClass, RuleId } from './driver-types'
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

/**
 * The words for each step the driver may ask for, and the rules that ask for it: "fix the tests" can
 * mean the gates or CI. Checked in this order, and what one matched is not read again: "merge main
 * into my branch" is no merge of the work. Look-aheads keep out other uses ("commit to the API").
 */
const STEPS: ReadonlyArray<readonly [words: RegExp, rules: readonly RuleId[]]> = (
  [
    ['merge (?:[^\\s,]+ ){1,4}into (?:my|this|our|the (?:feature|working)) (?:[\\w-]+ )?branch', ['resolve-conflict']],
    ['rebase|resolve (?:[\\w-]+ ){0,2}conflicts?', ['resolve-conflict']],
    ['commit(?! to\\b)', ['commit']],
    ['push(?! back\\b)', ['push']],
    ['(?:open|create|raise|file) (?:(?:a|the|another|new|draft) ){0,3}(?:pull request|pr)', ['open-pr']],
    ['merge(?! (?:the |these |those )?(?:two|three|both|functions?|modules?|configs?|files?|class|classes|logic|tables?|helpers?)\\b)', ['merge']],
    ['(?:re-?)?run (?:[\\w-]+ ){0,2}review', ['run-review']],
    ['(?:re-?)?run (?:[\\w-]+ ){0,2}(?:tests|gates|checks)', ['run-gates']],
    ['fix (?:the )?(?:[\\w-]+ )?ci', ['fix-ci']],
    ['fix (?:the )?(?:[\\w-]+ )?(?:checks?|tests?|lint(?: (?:findings?|errors?))?|gates?)', ['fix-gates', 'fix-ci']],
    ['fix (?:the )?(?:[\\w-]+ )?findings?', ['fix-review']],
    ['mark\\b[^.?!]{0,40}\\bready', ['undraft']],
    ['clean-? ?up', ['exit-routine']],
    ['close(?! (?:the |this |that |your )?(?:ticket|issue|pr|pull request|work package|milestone)\\b)', ['exit-routine']],
    ['remove (?:the |this )?worktree', ['exit-routine']]
  ] as Array<[string, RuleId[]]>
).map(([words, rules]) => [new RegExp(`\\b(?:${words})\\b`, 'i'), rules] as const)
/** "Go ahead and merge": the first part names no step of its own. */
const GO_ON_RE = /^\s*(?:proceed|continue|go ahead|carry on|move on)\s*$/i
const PR_NUMBER_RE = /\b(?:pr|pull request) ?#?(\d{1,9})\b/gi

/** The one step an agent offers or asks about. */
export interface OfferedStep {
  /** The rules that ask for this step. */
  rules: readonly RuleId[]
  /** Numbers of the pull requests the offer names. */
  prs: number[]
}

/** The steps one part of a sentence names, as entries of `STEPS`. */
function stepsIn(part: string): number[] {
  let rest = part
  return STEPS.flatMap(([words], i) => {
    if (!words.test(rest)) return []
    rest = rest.replace(words, ' ')
    return [i]
  })
}

/** The steps a question or offer names; null when it asks for anything besides them. */
function stepsOffered(sentence: string): number[] | null {
  const asking = ASKING_RE.exec(sentence)
  if (!asking || CHOICE_RE.test(sentence) || NOT_THE_PLAIN_STEP_RE.test(sentence)) return null
  const after = sentence.slice(asking.index + asking[0].length)
  if (stepsIn(after.slice(0, STEP_WINDOW_CHARS)).length === 0) return null
  const parts = after.split(/\b(?:and|then|also|plus)\b/i).filter((part) => /\w/.test(part) && !GO_ON_RE.test(part))
  const steps = parts.map(stepsIn)
  return steps.every((found) => found.length > 0) ? steps.flat() : null
}

/**
 * The one step the message asks about or offers (setting `driverAnswerNextStep`). Null when it names
 * none, several, or anything else besides: such a message stays with the owner.
 */
export function offeredStep(message: string): OfferedStep | null {
  const sentences = messageTail(message).split(/(?<=[.!?][*_`"')\]]*)\s+|\n+/)
  const asking = sentences.filter((s) => ASKING_RE.test(s) || ENDS_IN_QUESTION_RE.test(s))
  const offers = asking.map(stepsOffered)
  if (offers.some((steps) => steps === null)) return null
  const rules = [...new Set(offers.flatMap((steps) => steps ?? []).map((i) => STEPS[i][1].join()))]
  if (rules.length !== 1) return null
  const prs = asking.flatMap((s) => [...s.matchAll(PR_NUMBER_RE)].map((m) => Number(m[1])))
  return { rules: rules[0].split(',') as RuleId[], prs: [...new Set(prs)] }
}

/** The agent's own words for a blocker, as quoted data on one line. */
export function blockerReason(message: string): string {
  const tail = messageTail(message)
  const line = [...tail.matchAll(BLOCKED_LINE_RE)].map((m) => m[1]).find((text) => !NOTHING_RE.test(text))
  const text = oneLine(line ?? tail.slice(-160), 160)
  return text ? `The agent reports a blocker: ${JSON.stringify(text)}.` : 'The agent reports a blocker.'
}

/**
 * How the session driver reads the end of an agent's last message (docs/session-driver.md, section
 * 4.3): its class, the agent's words for a blocker, and the one step it offers. Fixed patterns only. A
 * message only ever holds a step back; it proves nothing.
 */
import type { MessageClass, RuleId } from './driver-types'
import { isExplicitAgentBlocker } from './session-states'
import { oneLine } from './work-item'

/** How much of the end of a message is read for a blocker, a wait for the owner and an offer. */
const MESSAGE_TAIL_CHARS = 600
/**
 * How much of it is read for a question that only its options follow: they can be long. It is all the
 * driver keeps of a message (`LAST_MESSAGE_MAX_CHARS` in `driver-facts.ts`).
 */
export const QUESTION_WINDOW_CHARS = 2_000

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

/** Between two sentences of one line. */
const SENTENCE_END_RE = /(?<=[.!?][*_`"')\]]*)\s+/
/** Markdown before the first word of a line. */
const LINE_DECORATION_RE = /^[#>*_`~\s]+/
const BULLET_RE = /^(?:[-*+\u2022\u2023\u25e6\u2013]\s|\|)/
/** "1.", "(b)", "Option C": the options that have an order. */
const ORDERED_ITEM_RES: ReadonlyArray<readonly [kind: string, words: RegExp]> = [
  ['number', /^\(?(\d{1,3})[.):](?=\s|[*_`]|$)/],
  ['letter', /^\(?([a-z])[.):](?=\s|[*_`]|$)/i],
  ['named', /^(?:option|choice|alternative|variant|approach|plan) ([a-z]|\d{1,3})\b/i]
]
/** "The options are:", or a heading that says so. */
const OPTIONS_INTRO_RE = /\b(?:options?|choices?|alternatives?|candidates?|possibilit(?:y|ies))\b/i
/** A sentence that only asks for the choice, recommends one, or says that the agent waits. */
const CLOSING_RE = new RegExp(
  `^(?:${[
    "(?:(?:please|just|so) ){0,2}(?:let me know|tell me|pick|choose|select|advise|say which|(?:reply|answer|respond) with)\\b",
    "(?:(?:it|this|that)(?:'s| is) )?(?:your (?:call|choice|decision|pick)|up to you)\\b",
    "(?:i(?:'ll| will| am|'m) )?(?:wait(?:ing)?|hold(?:ing)?|stand(?:ing)? by)\\b",
    "i(?:'ll| will| won't| can|'ve| have)? [^.!?]{0,80}\\b(?:until|once|after|when|as soon as) you\\b",
    '(?:once|when|after|as soon as) you\\b',
    "(?:i(?:'d| would)? (?:recommend|suggest|prefer|lean)|my (?:recommendation|suggestion|preference))\\b",
    '(?:thanks|thank you)\\b'
  ].join('|')})`,
  'i'
)

const plain = (text: string): string => text.replace(/\u2019/g, "'")

/** The end of a message, with typographic apostrophes made plain for the patterns. */
function messageTail(text: string): string {
  return plain(text.trimEnd().slice(-MESSAGE_TAIL_CHARS))
}

/** What an item of a list is called, or null when the line is none. A bullet has no place in an order. */
function itemOf(line: string): { kind: string; place: number } | null {
  if (BULLET_RE.test(line)) return { kind: 'bullet', place: Number.NaN }
  const words = line.replace(LINE_DECORATION_RE, '')
  for (const [kind, re] of ORDERED_ITEM_RES) {
    const label = re.exec(words)?.[1]
    if (label !== undefined) return { kind, place: /\d/.test(label) ? Number(label) : label.toLowerCase().charCodeAt(0) }
  }
  return null
}

/** Where the reading of the lines after a question stands. */
interface Reading {
  /** A question, and since then nothing but its options and closing words. */
  open: boolean
  /**
   * Text that is no option came after the options of an open question: the next option of that list opens
   * it again. Without an `item` the message is cut, and what comes first may be the rest of an option.
   */
  paused: boolean
  item: ReturnType<typeof itemOf>
  /** The line belongs to the item above it as long as no empty line comes between them, or it is indented. */
  inItem: boolean
  inBrackets: boolean
}

/** The question after one sentence of a line that is no item. Words that report something end it. */
function afterSentence(open: boolean, sentence: string): boolean {
  const words = sentence.replace(LINE_DECORATION_RE, '')
  if (ENDS_IN_QUESTION_RE.test(sentence)) return true
  return open && (!/[\p{L}\p{N}]/u.test(words) || CLOSING_RE.test(words) || /^[([].*[)\]][.*_`]*$/.test(words))
}

function afterItem(before: Reading, item: NonNullable<Reading['item']>, line: string): Reading {
  const isNext = before.paused && (before.item === null || (before.item.kind === item.kind && item.place === before.item.place + 1))
  return { ...before, open: before.open || isNext || ENDS_IN_QUESTION_RE.test(line), paused: false, item, inItem: true }
}

/** One line of text that is no item of a list and does not belong to one. */
function afterText(before: Reading, line: string): Reading {
  const isIntro = OPTIONS_INTRO_RE.test(line) && (line.startsWith('#') || /:[*_`]*$/.test(line))
  if (before.open && isIntro) return { ...before, inItem: false }
  let { open } = before
  const sentences = line.split(SENTENCE_END_RE)
  for (const [i, sentence] of sentences.entries()) {
    const item = open ? itemOf(sentence) : null
    // The rest of the line belongs to the options on it.
    if (item) return afterItem({ ...before, open }, item, line)
    // Text in brackets can have several sentences and lines.
    if (open && /^[([]/.test(sentence)) {
      const rest = sentences.slice(i).join(' ')
      if (!/[)\]]/.test(rest)) return { ...before, open, inItem: false, inBrackets: true }
      if (/[)\]][.*_`]*$/.test(rest)) return { ...before, open, inItem: false }
    }
    open = afterSentence(open, sentence)
  }
  const paused = !open && before.item !== null && (before.paused || before.open)
  return { ...before, open, paused, item: paused || before.open ? before.item : null, inItem: false }
}

/**
 * Whether the message ends on a question: nothing follows it but its options, text in brackets and
 * closing words. Where that cannot be told, as in a message that is cut inside a list, it does. What is
 * in a code block counts neither as a question nor as a report.
 */
function endsOnQuestion(text: string): boolean {
  const window = text.trimEnd().slice(-QUESTION_WINDOW_CHARS)
  const isCut = text.length >= QUESTION_WINDOW_CHARS
  let reading: Reading = { open: false, paused: isCut, item: null, inItem: isCut, inBrackets: false }
  let inCode = false
  let wasEmpty = false
  for (const raw of plain(window).split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('```')) inCode = !inCode
    else if (line === '') wasEmpty = true
    else if (!inCode) {
      reading = afterLine(reading, line, reading.inItem && (!wasEmpty || /^\s/.test(raw)))
      wasEmpty = false
    }
  }
  return reading.open
}

function afterLine(before: Reading, line: string, isContinued: boolean): Reading {
  if (before.inBrackets) return { ...before, inBrackets: !/[)\]]/.test(line) }
  const item = itemOf(line)
  if (item) return afterItem(before, item, line)
  if (isContinued) return { ...before, open: before.open || ENDS_IN_QUESTION_RE.test(line) }
  return afterText(before, line)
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
  return ASKING_RE.test(tail) || endsOnQuestion(text) ? 'question' : 'none'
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

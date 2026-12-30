/**
 * How the session driver reads the end of an agent's message (docs/session-driver.md, section
 * 4.3): its class, the agent's words for a blocker, the one step it offers, and which of the agent's last
 * messages decides. Fixed patterns only. A message only ever holds a step back; it proves nothing.
 */
import { MESSAGES_REVIEWED } from './driver-chat-types'
import type { MessageClass, RuleId, SessionFact } from './driver-types'
import { HAS_WORD_RE, LINE_BREAK_RE, QUESTION_WINDOW_CHARS, asksForChoice, asksOwner, closedFences, endsInQuestion, isItem, plain, withoutInlineCode } from './session-driver-question'
import { waitsForOwner } from './session-driver-waits'
import { isExplicitAgentBlocker } from './session-states'
import { oneLine } from './work-item'

/** How much of the end of a message is read for a blocker in other words, a wait for the owner and an offer. */
const MESSAGE_TAIL_CHARS = 600
/** The line a nudge asks for (or "Blocker: ..."), with any Markdown around it, and an answer that says there is none. */
const BLOCKED_LINE_RE = /^([\s*_`#-]*)(BLOCKE[DR])[*_`]*:(.*)$/i
const NOTHING_RE = /^[\s*_`]*(?:none|nothing|no|n\/a|no blockers?|nothing (?:is )?blocked|[-\u2013\u2014]{1,2})?[\s*_`.!]*$/i
const ITEM_MARK_RE = /^\s*(?:[-*+\u2022]|\d{1,3}[.)])\s+/
/** "None", "- **None**", "n/a", "-". */
const saysNothing = (reason: string): boolean => NOTHING_RE.test(reason) || NOTHING_RE.test(reason.replace(ITEM_MARK_RE, ''))
/** A line that is only a dash says that there is nothing; a rule or a fence is no text. */
const DASH_LINE_RE = /^\s*(?:[-*+]\s+)?[-\u2013\u2014]{1,2}\s*$/
/** A direct question, or an offer that waits for a yes. A bare courtesy ("let me know if you have questions") is neither. */
const ASKING_RE = new RegExp(
  [
    '\\b(?:want me to|shall i|should i|do you want|would you like|may i)\\b',
    '\\bsay the word\\b',
    "\\blet me know (?:if|when|whether) you(?:(?:'d| would) like| want) me to\\b",
    "\\bif you(?:'d like| want),? i(?:'ll| can| will| could)\\b",
    "\\bi (?:can|could)\\b[^.?!\\n]{1,160}\\bif you(?:'d| would)? (?:like|want|prefer|wish)\\b",
    '\\bhappy to\\b(?=[^.?!\\n]{1,160}\\bif you\\b(?! (?:have|need|run|hit|see)\\b))'
  ].join('|'),
  'i'
)
/** Between two sentences of one line. */
const SENTENCE_END_RE = /(?<=[.!?][*_`"')\]]*)\s+/

/** The end of a message, with typographic apostrophes made plain for the patterns. */
function messageTail(text: string): string {
  return plain(text.trimEnd().slice(-MESSAGE_TAIL_CHARS))
}

interface BlockedLine {
  word: string
  reason: string
}

/**
 * The lines "BLOCKED: ..." and "Blocker: ..." with a reason. A reply repeats a question with its options, so the
 * line may stand far from the end, and the reason on the next line. Further up than the last
 * `MESSAGE_TAIL_CHARS` a line in code is an example, and in a cut message, where code is not known, no line
 * counts. In code near the end it counts with its reason on the line: a reply may have been wrapped.
 */
function blockedLines(message: string): BlockedLine[] {
  const isCut = message.length >= QUESTION_WINDOW_CHARS
  const lines = plain(message.trimEnd().slice(-QUESTION_WINDOW_CHARS)).split(LINE_BREAK_RE)
  const { code } = closedFences(lines)
  const found: BlockedLine[] = []
  let toEnd = 0
  let next = ''
  for (const [i, line] of [...lines.entries()].reverse()) {
    toEnd += line.length + 1
    const match = BLOCKED_LINE_RE.exec(line)
    const isCode = code.has(i) || match?.[1].includes('`')
    if (match && !((isCut || isCode) && toEnd > MESSAGE_TAIL_CHARS)) {
      const isEmpty = NOTHING_RE.test(match[3]) && !HAS_WORD_RE.test(match[3]) && !DASH_LINE_RE.test(match[3])
      const reason = isEmpty && !isCode ? next : match[3]
      if (!saysNothing(reason)) found.unshift({ word: match[2], reason })
    }
    if (HAS_WORD_RE.test(line) || DASH_LINE_RE.test(line)) next = line
  }
  return found
}

/**
 * What the end of an agent's message asks for. The most restrictive class wins: a blocker, then
 * waiting for the owner, then a question. It only ever holds a step back; it proves nothing.
 * `onlyBlockedLine`: of a blocker only the line "BLOCKED: ..." counts, which the driver's messages ask for.
 */
export function classifyLastMessage(text: string, { onlyBlockedLine = false } = {}): MessageClass {
  const tail = messageTail(text)
  if (!tail) return 'none'
  const lines = blockedLines(text)
  if (onlyBlockedLine ? lines.some(({ word }) => word.toUpperCase() === 'BLOCKED') : lines.length > 0 || isExplicitAgentBlocker(tail)) return 'blocker'
  if (waitsForOwner(tail)) return 'waiting-owner'
  return ASKING_RE.test(tail) || asksOwner(text) ? 'question' : 'none'
}

/** The message of the agent that decides what its session is held for. */
export interface DecidingMessage {
  /** Its end, as it is. */
  text: string
  kind: MessageClass
  /** Where it stands among the messages that were given: 0 is the last one. */
  place: number
}

/** The agent's last message and the ones read before it, newest first. */
export const messagesOf = ({ lastMessage, earlierMessages = [] }: Pick<SessionFact, 'lastMessage' | 'earlierMessages'>): readonly string[] => [lastMessage, ...earlierMessages]

/**
 * Which of the agent's last messages decides: the newest one that asks something, waits for the owner or names a
 * blocker, among the first `MESSAGES_REVIEWED` of `messages`, which are newest first. When none of them does, it
 * is the last one, which asks nothing. So a message before the last one counts only when every message after it
 * says nothing of the kind, and then it counts exactly as the last one would with the same words.
 */
export function decidingMessage(messages: readonly string[], options: { onlyBlockedLine?: boolean } = {}): DecidingMessage {
  const read = messages.slice(0, MESSAGES_REVIEWED).map((text, place): DecidingMessage => ({ text, kind: classifyLastMessage(text, options), place }))
  return read.find(({ kind }) => kind !== 'none') ?? read[0] ?? { text: '', kind: 'none', place: 0 }
}

/**
 * What may stand beside a step in an offer. An offer is answered only when nothing else is left of it, so
 * a word that is not listed here, whatever it is, leaves the question with the owner.
 */
const PULL_WORDS = '(?:the |this |that |my )?(?:pull request|pr)(?: ?#?\\d{1,9})?'
const CHANGES = '(?:(?:the|these|this|my) (?:changes?|commits?)|it|this|these|them)'
const BRANCH = '(?:the|this|my) branch'
const WORKTREE = '(?:the |this |my )?worktree'
/** A step into any other branch is not the one the driver asks for. */
const BASE = '(?:(?:origin/)?(?:main|master|develop|trunk)|the (?:base|target)(?: branch)?)'
const BROKEN = '(?:failing|failed|broken|remaining)'

/**
 * The words for each step the driver may ask for with the step's own object, and the rules that ask for
 * it: "fix the tests" can mean the gates or CI. Checked in this order, and what one matched is not read
 * again: "merge main into my branch" is no merge of the work.
 */
const STEPS: ReadonlyArray<readonly [words: RegExp, rules: readonly RuleId[]]> = (
  [
    [`merge ${BASE} into (?:my|this|our|the)(?: (?:feature|working))? branch`, ['resolve-conflict']],
    [`rebase(?: (?:it|this|${BRANCH}|${PULL_WORDS}))?(?: on(?:to)? ${BASE})?`, ['resolve-conflict']],
    [`resolve (?:the |this |these )?(?:remaining )?(?:merge )?conflicts?(?: (?:on|in) ${PULL_WORDS})?`, ['resolve-conflict']],
    [`commit(?: ${CHANGES})?`, ['commit']],
    [`push(?: (?:${CHANGES}|${BRANCH}))?`, ['push']],
    [`(?:open|create|raise|file) (?:(?:a|the|another|new|draft) ){0,3}(?:pull request|pr)(?: for (?:it|this|${BRANCH}|${CHANGES}))?`, ['open-pr']],
    [`merge(?: (?:${PULL_WORDS}|${BRANCH}|${CHANGES}))?`, ['merge']],
    [`(?:re-?)?run (?:(?:the|a|another|new|next|full|whole|final|review|three-provider|multi-provider) ){0,3}review(?: (?:on|of|for) (?:it|(?:this|the) (?:head|branch)|${PULL_WORDS}))?`, ['run-review']],
    ['(?:re-?)?run (?:(?:the|all|required|quality) ){0,3}(?:tests|gates|checks)', ['run-gates']],
    [`fix (?:the )?(?:${BROKEN} )?ci(?: (?:checks?|failures?|errors?))?(?: (?:on|of) ${PULL_WORDS})?`, ['fix-ci']],
    [`fix (?:the |these )?(?:${BROKEN} )?(?:lint(?: (?:findings?|errors?|checks?|gates?))?|(?:quality )?(?:checks?|tests?|gates?))`, ['fix-gates', 'fix-ci']],
    ['fix (?:the |these )?(?:remaining |open )?(?:review )?findings?', ['fix-review']],
    [`mark (?:it|this|${PULL_WORDS}) (?:as )?ready(?: for review)?`, ['undraft']],
    [`clean-? ?up(?: (?:it|this|${WORKTREE}))?`, ['exit-routine']],
    ['close (?:out|(?:the|this|my) session)', ['exit-routine']],
    [`remove ${WORKTREE}`, ['exit-routine']]
  ] as Array<[string, RuleId[]]>
).map(([words, rules]) => [new RegExp(`(?<![\\w-])(?:${words})(?![\\w-])`, 'i'), rules] as const)

/** The words that make it an offer of the agent. */
const OFFER_RE = new RegExp(
  `\\b(?:${[
    '(?:do you )?want me to',
    'would you like me to',
    '(?:shall|should|may) i',
    "say the word,?(?: and i(?:'ll| will| can))?",
    "let me know (?:if|when|whether) you(?:(?:'d| would) like| want) me to",
    "if you(?:'d like| want),? i(?:'ll| can| will| could)",
    "(?:i(?:'m| am) )?happy to"
  ].join('|')})\\b`,
  'i'
)
/** What may close it: the offer is still for the one step, now or not at all. */
const OFFER_END_RE = /,? (?:if you(?:'d like| want| like| agree)|or not|or wait(?: for (?:ci|the checks|the tests))?)$/i
const FILLER_RE = /\b(?:go ahead|carry on|move on|proceed|continue|please|now|just|so|and|then|again|ok|okay)\b/gi
/** Text after an offer that adds nothing to it. */
const OFFER_CLOSING_RE = /^(?:(?:please )?let me know(?: if so)?|thanks|thank you)$/i
/** A line in brackets that only says how the checks stand. */
const CHECKS_STAND_RE = /^[([](?:(?:all|the|is|are|and|ci|review|reviews|tests?|checks?|gates?|lint|green|clean|pass|passes|passed|passing|ready|met|done)(?:[\s,;.]+|(?=[)\]])))+[)\]]$/i
const PR_NUMBER_RE = /\b(?:pr|pull request) ?#?(\d{1,9})\b/gi

/** The one step an agent offers or asks about. */
export interface OfferedStep {
  /** The rules that ask for this step. */
  rules: readonly RuleId[]
  /** Numbers of the pull requests the offer names. */
  prs: number[]
}

/** A sentence without its Markdown and the marks at its end. */
const bare = (sentence: string): string => sentence.replace(/[*_`"]/g, '').trim().replace(/[.!?\s]+$/, '')

/** The steps a question or offer names, as entries of `STEPS`; null when it names none, or says anything besides them. */
function stepsOffered(sentence: string): number[] | null {
  const words = bare(sentence)
  if (!OFFER_RE.test(words)) return null
  let rest = words.replace(OFFER_END_RE, '').replace(OFFER_RE, ' ')
  const steps = STEPS.flatMap(([step], i) => {
    if (!step.test(rest)) return []
    // A mark stands in for it, so that the words around it do not become a phrase.
    rest = rest.replace(step, ' , ')
    return [i]
  })
  return steps.length > 0 && !/[^\s,]/.test(rest.replace(FILLER_RE, ' ')) ? steps : null
}

/** The sentences of the part that is read. A line that ends without a mark goes on in the next one, unless that is an item of a list. */
function sentencesOf(message: string): string[] {
  const lines = plain(message.trimEnd().slice(-QUESTION_WINDOW_CHARS)).split(/\r?\n/).map((line) => line.trim())
  return lines
    .reduce<string[]>((blocks, line, i) => {
      const before = lines[i - 1] ?? ''
      const goesOn = before !== '' && line !== '' && !/[.!?:)\]][*_`"']*$/.test(before) && !before.startsWith('#') && !isItem(before) && !isItem(line)
      return goesOn ? [...blocks.slice(0, -1), `${blocks.at(-1)} ${line}`] : [...blocks, line]
    }, [])
    .flatMap((block) => (/^[([][^)\]]*[)\]]$/.test(block) ? [block] : block.split(SENTENCE_END_RE)))
    .filter((sentence) => sentence !== '')
}

/**
 * The one step the message asks about or offers (setting `driverAnswerNextStep`). Null when it names
 * none or several, or says anything besides in the offer or after it: such a message stays with the owner.
 */
export function offeredStep(message: string): OfferedStep | null {
  const sentences = sentencesOf(message)
  const isAsking = (s: string): boolean => ASKING_RE.test(s) || endsInQuestion(withoutInlineCode(s)) || asksForChoice(s)
  const first = sentences.findIndex(isAsking)
  // The start of a sentence that is cut may have said more.
  if (first === -1 || (first === 0 && message.length >= QUESTION_WINDOW_CHARS)) return null
  const rest = sentences.slice(first).filter((s) => !OFFER_CLOSING_RE.test(bare(s)) && !CHECKS_STAND_RE.test(s))
  // Anything else after the offer may be a condition of it.
  const offers = rest.map((s) => (isAsking(s) ? stepsOffered(s) : null))
  if (offers.some((steps) => steps === null)) return null
  const rules = [...new Set(offers.flatMap((steps) => steps ?? []).map((i) => STEPS[i][1].join()))]
  if (rules.length !== 1) return null
  const prs = rest.flatMap((s) => [...s.matchAll(PR_NUMBER_RE)].map((m) => Number(m[1])))
  return { rules: rules[0].split(',') as RuleId[], prs: [...new Set(prs)] }
}

/** The agent's own words for a blocker, as quoted data on one line. */
export function blockerReason(message: string): string {
  const text = oneLine(blockedLines(message)[0]?.reason ?? messageTail(message).slice(-160), 160)
  return text ? `The agent reports a blocker: ${JSON.stringify(text)}.` : 'The agent reports a blocker.'
}

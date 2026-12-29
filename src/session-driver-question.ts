/**
 * Whether an agent's last message holds a question the owner has not answered (docs/session-driver.md,
 * section 4.3). It fails closed: a question mark is a question unless it is a wh-question that is plainly
 * answered on the spot, so a form nobody thought of holds a message back. Fixed patterns only, and pure.
 */

/** How much of the end of a message is read: all the driver keeps of one (`LAST_MESSAGE_MAX_CHARS` in `driver-facts.ts`). */
export const QUESTION_WINDOW_CHARS = 2_000

/** Only a question that begins like this can be answered on the spot: a yes/no question, a bare verb or a fragment never is. */
const WH_QUESTION_RE = /^(?:why|what|how|where|when|who)\b/i
/** A question with one of these addresses the owner, proposes something or asks for a choice: a statement after it is no answer. */
const ADDRESSES_OWNER_RE = new RegExp(
  `\\b(?:${[
    'you|your|yours|shall|should|let me|want me|like me',
    '(?:may|can|could|do|would|will|must|might|am) i',
    'which|or|prefer|preferences?|choose|pick|select|decide',
    'ok|okay|proceed|go ahead|confirm|approve|approval|permission|allowed|agreed?|objections?|thoughts|opinions?|feedback',
    'sounds? (?:good|right|ok)|makes? sense|good to go',
    '(?:what|how) about|what if|why not',
    "(?:do|should|shall|can|could|would|will|must|may|might) we|we(?:'d)? (?:want|need|like)|for us"
  ].join('|')})\\b`,
  'i'
)
/** "How to handle the duplicates?": what to do is not decided. */
const ASKS_WHAT_TO_DO_RE = /^(?:why|what|how|where|when|who) to\b/i
/** After a question, up to the next heading: the owner is asked to agree or to answer. "Let me know if you have questions." is only polite. */
const ASKS_TO_AGREE_RE = new RegExp(
  `\\b(?:${[
    "i(?:'d| would)? (?:recommend|suggest|lean)|my (?:recommendation|suggestion)|i(?:'d| would) go with",
    'let me know(?! if you have (?:any |more |further |other )?(?:questions|concerns)\\b)',
    'your call|up to you|which do you prefer|tell me which'
  ].join('|')})\\b`,
  'i'
)
/** "What now, merge it?": an act that is offered without a word for the owner. */
const OFFERS_ACT_RE = /[:;,\u2013\u2014-]\s(?:(?:and|so|then|also|now) ){0,3}(?:commit|push|merge|rebase|delete|remove|drop|deploy|release|publish|keep|rename|change|use|add|run|open|close|start|stop|continue|go|ready|fine)\b/i
/** The driver knows these words in English only. A question in another script counts as one to the owner. */
const OTHER_SCRIPT_RE = /(?!\p{Script=Latin})\p{L}/u
/** What asks for a choice before a colon: "Pick one", nothing but a label such as "Your options", or "which one". "Added two options" says what was done. */
const ASKS_CHOICE_RE = new RegExp(
  [
    '^(?:please )?(?:pick|choose|select|decide)\\b',
    '^(?:here are )?(?:(?:the|your|my|our) )?(?:(?:two|three|four|possible) ){0,2}(?:options?|choices?|alternatives?)(?: are)?[^\\p{L}\\p{N}]*$',
    '\\bwhich (?:one|option)\\b',
    '^(?:before|after|to|for|if|once|when|until|so|now|then|first|next)\\b.*, (?:please )?(?:pick|choose|select|decide)\\b',
    '\\b(?:tell me|let me know) which\\b'
  ].join('|'),
  'iu'
)
/** "I see two options:". */
const STATES_CHOICE_RE =
  /\b(?:i see|there(?: a|')re|(?:we|you) have|here are) (?:[^\s:]+ ){0,4}(?:options?|choices?|alternatives?|approach(?:es)?|ways?)\b/i
/** "Here are the new CLI options:", "There are two ways to run it:": a report of what there is. */
const LISTS_WHAT_IS_RE = /\b(?:new|added|supported|available|ways? to (?:run|use|call|test|verify|check))\b/i
/** A sentence that only asks for the choice, recommends one, or says that the agent waits: no answer. */
const CLOSING_RE = new RegExp(
  `^(?:${[
    '(?:(?:please|just|so) ){0,2}(?:let me know|tell me|pick|choose|select|advise|say|reply|answer|respond|type|send)\\b',
    "(?:(?:it|this|that)(?:'s| is) )?(?:your (?:call|choice|decision|pick)|up to you)\\b",
    "(?:i(?:'ll| will| am|'m) )?(?:wait(?:ing)?|hold(?:ing)?|stand(?:ing)? by)\\b",
    "i(?:'ll| will| won't| can|'ve| have)? [^.!?]{0,80}\\b(?:until|once|after|when|as soon as) you\\b",
    '(?:once|when|after|as soon as) you\\b',
    "(?:i(?:'d| would)? (?:recommend|suggest|prefer|lean)|(?:my )?(?:recommend(?:ation|ed)|suggestion|preference))\\b",
    '(?:thanks|thank you)\\b'
  ].join('|')})`,
  'i'
)
/** An answer names one thing. */
const ALTERNATIVES_RE = /\bor\b/i

const BULLET_RE = /^(?:[-*+\u2022\u2023\u25e6\u2013]\s|\|)/
/** "1.", "(b)", "Option C". */
const ORDERED_ITEM_RE = /^(?:\(?(?:\d{1,3}|[a-z])[.):](?=\s|[*_`]|$)|(?:option|choice|alternative|variant|approach|plan) (?:[a-z]|\d{1,3})\b)/i
const NAMED_OPTION_RE = /^(?:option|choice|alternative|variant|approach|plan) (?:[a-z]|\d{1,3})\b/i
const ITEM_NUMBER_RE = /^\(?(?:\d{1,3}|[a-z])[.):]\s/i
/** "Question:" before what is asked. */
const LABEL_RE = /^[\p{L}\p{N} ]{1,30}:(?=[\s*_`])/u
/** Markdown before the first word of a line. */
const LINE_DECORATION_RE = /^[#>*_`~\s]+/
const QUOTE_PREFIX_RE = /^\s*(?:>\s?)+/
/** A line that is nothing but one bold or emphasised phrase. */
const EMPHASISED_LINE_RE = /^(?:\*{1,3}[^*]+\*{1,3}|_{1,3}[^_]+_{1,3})$/
/** Opens or closes a code block: after at most three spaces a run of backticks or tildes, and no backtick after it. One that closes has only the run. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/
export const LINE_BREAK_RE = /\r\n|[\r\n\v\f\u2028\u2029]/
export const HAS_WORD_RE = /[\p{L}\p{N}]/u
const QUESTION_MARK_RE = /[?\uff1f\u061f]/
/** Before the full stop of an abbreviation, which ends no sentence. */
const ABBREVIATION_RE = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|no|approx|incl)$/i

/** Typographic apostrophes made plain for the patterns. */
export const plain = (text: string): string => text.replace(/\u2019/g, "'")

const undecorated = (line: string): string => line.replace(LINE_DECORATION_RE, '')
export const isItem = (line: string): boolean => BULLET_RE.test(line) || ORDERED_ITEM_RE.test(undecorated(line))

/** What comes after the last word: quotes, brackets, emphasis, emoji and the marks themselves. */
function endMarks(text: string): string {
  const marks = [...text].reverse()
  const words = marks.findIndex((c) => HAS_WORD_RE.test(c))
  return (words === -1 ? marks : marks.slice(0, words)).reverse().join('')
}
export const endsInQuestion = (text: string): boolean => QUESTION_MARK_RE.test(endMarks(text))
const endsInColon = (text: string): boolean => /[:\uff1a]/.test(endMarks(text))
/** "Pick one:", "The options are:". The last sentence of the line decides. */
export function asksForChoice(line: string): boolean {
  if (!endsInColon(line)) return false
  const last = undecorated(line.replace(BULLET_RE, '')).replace(ITEM_NUMBER_RE, '').split(/[.!?]\s+/).at(-1) ?? ''
  return ASKS_CHOICE_RE.test(undecorated(last)) || (STATES_CHOICE_RE.test(last) && !LISTS_WHAT_IS_RE.test(last))
}

/** The line with `code` for each inline code span, where a question mark asks nothing. As it is when a backtick is left over: what is code is then not certain. */
export function withoutInlineCode(line: string): string {
  let kept = ''
  let from = 0
  let open = ''
  for (const { 0: run, index } of line.matchAll(/`+/g)) {
    if (open !== '' && run !== open) continue
    if (open === '') kept += line.slice(from, index)
    else kept += '`code`'
    open = open === '' ? run : ''
    from = index + run.length
  }
  return open === '' ? kept + line.slice(from) : line
}

interface Block {
  kind: 'text' | 'heading' | 'item' | 'code'
  /** Its lines, joined. */
  text: string
  /** One of its lines asks for a choice and ends in a colon, and it is the last one. */
  choice: boolean
}

/** Which lines are in a block of code that opens and closes, fences included, and whether another fence is left open. */
export function closedFences(lines: readonly string[]): { code: ReadonlySet<number>; isOpen: boolean } {
  const code = new Set<number>()
  let block: number[] = []
  let open: string | null = null
  for (const [i, line] of lines.entries()) {
    const fence = FENCE_RE.exec(line)
    if (open !== null || fence) block.push(i)
    if (!fence) continue
    if (open === null) open = fence[1]
    else if (fence[2].trim() === '' && fence[1].startsWith(open)) {
      for (const at of block) code.add(at)
      block = []
      open = null
    }
  }
  return { code, isOpen: open !== null }
}

/** Which lines are code. Null when that is not certain: the message is cut, or a fence is not closed. */
function codeLines(lines: readonly string[], isCut: boolean): ReadonlySet<number> | null {
  const { code, isOpen } = closedFences(lines)
  return isCut || isOpen ? null : code
}

const kindOf = (line: string): Block['kind'] => {
  if (line.startsWith('#') || EMPHASISED_LINE_RE.test(line)) return 'heading'
  return isItem(line) ? 'item' : 'text'
}

/** The message in paragraphs. A heading, an item of a list and a row of a table are paragraphs of their own. */
function blocksOf(lines: readonly string[], code: ReadonlySet<number> | null): Block[] {
  const blocks: Block[] = []
  // Nothing goes on after an empty line, a heading or code.
  let isClosed = true
  for (const [i, raw] of lines.entries()) {
    const unquoted = raw.replace(QUOTE_PREFIX_RE, '')
    const line = unquoted.trim()
    const last = blocks.at(-1)
    if (code?.has(i)) {
      if (last?.kind !== 'code') blocks.push({ kind: 'code', text: '', choice: false })
      isClosed = true
    } else if (!QUESTION_MARK_RE.test(line) && (!HAS_WORD_RE.test(line) || FENCE_RE.test(line))) {
      isClosed = true
    } else {
      const kind = kindOf(line)
      const choice = asksForChoice(line)
      if (kind === 'text' && last && !isClosed) blocks[blocks.length - 1] = { ...last, text: `${last.text} ${line}`, choice }
      // An indented paragraph belongs to the item above it.
      else blocks.push({ kind: kind === 'text' && last?.kind === 'item' && /^\s/.test(unquoted) ? 'item' : kind, text: line, choice })
      isClosed = kind === 'heading' || line.startsWith('|')
    }
  }
  return blocks
}

interface Sentence {
  text: string
  asks: boolean
}

/** Where a run of marks ends a question: before white space, before a bracket, a tag or a dash, or anywhere when the script needs no space. */
function endOfQuestion(run: string, isLast: boolean): boolean {
  if (/[\uff1f\u061f]/.test(run)) return true
  return run.includes('?') && (isLast || /(?<!\()\?[^?]*(?:[(<\u2013\u2014]|--)/.test(run))
}

/** How much is read on each side of a mark that may be code. */
const NAME_CHARS = 60
/** What stands after "foo?:" in code: a type or a literal. After "Drop it?:" comes a sentence. */
const TYPE_RE = /^\s*(?:(?:string|number|boolean|bigint|symbol|unknown|null|undefined|true|false|\p{Lu}\p{Ll}+\p{Lu}[\p{L}\p{N}]*)(?![\p{L}\p{N}])|["'`[{\d])/u
const LITERAL_RE = /^\s+(?:(?:null|undefined|true|false)(?![\p{L}\p{N}])|["'`[{\d])/u
/** One letter, or a name such as "input.mode", "maxAge", "max_age", "items[0]" and "f()". */
const CODE_NAME = '(?:\\p{L}|[\\w.]*(?:[\\w)\\]][._]\\w|\\p{Ll}\\p{Lu}|\\d)\\w*|\\S*[)\\]])'
const CODE_BEFORE_RE = new RegExp(`(?:^|\\s)${CODE_NAME}\\s$`, 'u')
const CODE_AFTER_RE = new RegExp(`^\\s+${CODE_NAME}(?![\\p{L}\\p{N}])`, 'u')

/**
 * A question mark that is code in prose: "foo?: string", "done?.(x)", "a ?? b". `before` is the sentence up to it.
 * It has to look like code on both sides; "Drop it ?? nothing reads it." asks. So does one that begins like a
 * question or addresses the owner.
 */
function isCodeMark(run: string, before: string, after: string): boolean {
  if (run === '?:') return TYPE_RE.test(after) && !WH_QUESTION_RE.test(undecorated(before)) && !ADDRESSES_OWNER_RE.test(before)
  if (run === '??') return /\S\s$/.test(before) && (LITERAL_RE.test(after) || (CODE_BEFORE_RE.test(before.slice(-NAME_CHARS)) && CODE_AFTER_RE.test(after)))
  return run === '?.('
}

function endsStatement(run: string, isLast: boolean, before: string, next: string): boolean {
  if (run.includes('\u3002')) return true
  // A small letter after it goes on with the sentence.
  return isLast && /[.!\u2026]/.test(run) && !/\p{Ll}/u.test(next) && !ABBREVIATION_RE.test(before)
}

/** The sentences of a paragraph, in one pass over its marks. */
function sentencesOf(text: string): Sentence[] {
  const sentences: Sentence[] = []
  let start = 0
  for (const { 0: run, index } of text.matchAll(/[^\p{L}\p{N}\s]+/gu)) {
    const end = index + run.length
    const isLast = end === text.length || /\s/.test(text[end])
    const asks = endOfQuestion(run, isLast) && !isCodeMark(run, text.slice(start, index), text.slice(end, end + NAME_CHARS))
    if (!asks && !endsStatement(run, isLast, text.slice(Math.max(start, index - 8), index), text.slice(end).trimStart().slice(0, 1))) continue
    sentences.push({ text: text.slice(start, end).trim(), asks })
    start = end
  }
  const rest = text.slice(start).trim()
  return HAS_WORD_RE.test(rest) ? [...sentences, { text: rest, asks: false }] : sentences
}

const isClosing = (text: string): boolean => CLOSING_RE.test(undecorated(text))

/** A sentence that says something: it can be the answer to the question before it. Text in brackets, an option and "Let me know." are none. */
function isStatement({ text, asks }: Sentence): boolean {
  const words = undecorated(text)
  return !asks && HAS_WORD_RE.test(words) && !/^[([\uff08]/.test(words) && !isItem(text) && !isClosing(text) && !endsInColon(text) && !ALTERNATIVES_RE.test(words)
}

/** A question that a statement right after it can answer. */
function canBeAnswered(question: string): boolean {
  const asked = [BULLET_RE, ITEM_NUMBER_RE, LABEL_RE].reduce((text, prefix) => undecorated(text.replace(prefix, '')), question)
  return WH_QUESTION_RE.test(asked) && !ASKS_WHAT_TO_DO_RE.test(asked) && !ADDRESSES_OWNER_RE.test(asked) && !OFFERS_ACT_RE.test(asked) && !OTHER_SCRIPT_RE.test(asked)
}

/** What stands after a paragraph. */
interface After {
  /** Something that is more than a closing line. */
  hasContent: boolean
  /** Up to the next heading: numbered, lettered or named options. */
  hasOptions: boolean
  /** Up to the next heading: a recommendation, or a request to answer. */
  asksToAgree: boolean
}

/** Whether a paragraph has a question that is not answered in place. `isPart`: its first sentence is cut, and may have said more. */
function hasOpenQuestion({ kind, text }: Block, after: After, isPart: boolean): boolean {
  let isAnswered = kind === 'heading' && after.hasContent && !after.hasOptions
  let { asksToAgree } = after
  // From the end, so that every question knows the first sentence after it that is none.
  for (const [i, sentence] of [...sentencesOf(text).entries()].reverse()) {
    if (!sentence.asks) isAnswered = isStatement(sentence)
    else if (!isAnswered || asksToAgree || (isPart && i === 0) || !canBeAnswered(sentence.text)) return true
    asksToAgree ||= ASKS_TO_AGREE_RE.test(sentence.text)
  }
  return false
}

/** What stands after the block before this one. A heading ends a section, unless it names an option. */
function withBlock({ kind, text }: Block, after: After): After {
  const words = undecorated(text.replace(BULLET_RE, ''))
  const isOption = NAMED_OPTION_RE.test(words) || (kind !== 'heading' && ORDERED_ITEM_RE.test(words))
  const section = kind === 'heading' && !isOption ? { hasOptions: false, asksToAgree: false } : after
  return {
    hasContent: after.hasContent || kind === 'code' || (kind !== 'heading' && !isClosing(text)),
    hasOptions: section.hasOptions || isOption,
    asksToAgree: section.asksToAgree || (kind !== 'heading' && ASKS_TO_AGREE_RE.test(text))
  }
}

/** Whether a paragraph has a question that is still open. `isCut`: the first one is only the rest of one. */
function hasOpenQuestions(blocks: readonly Block[], isCut: boolean): boolean {
  let after: After = { hasContent: false, hasOptions: false, asksToAgree: false }
  for (const [i, block] of [...blocks.entries()].reverse()) {
    if (hasOpenQuestion(block, after, isCut && i === 0)) return true
    after = withBlock(block, after)
  }
  return false
}

/** Whether the message ends on a line that asks for a choice, with only the options and closing lines after it. */
function endsOnChoice(blocks: readonly Block[]): boolean {
  for (const { kind, text, choice } of [...blocks].reverse()) {
    if (choice) return true
    if (kind !== 'item' && kind !== 'code' && !isClosing(text)) return false
  }
  return false
}

/**
 * Whether a cut message has nothing left but the options of a question that stood before them. The first
 * line is only a part of one, and indented lines after it belong to the item it was in.
 */
function isOnlyOptions(lines: readonly string[]): boolean {
  const rest = lines.slice(1)
  const start = rest.findIndex((line) => !/^\s+\S/.test(line))
  const blocks = start === -1 ? [] : blocksOf(rest.slice(start), null)
  return blocks.some(({ kind }) => kind === 'item') && blocks.every(({ kind, text }) => kind === 'item' || isItem(text) || isClosing(text))
}

/** Whether something in the message is still asked of the owner. */
export function asksOwner(message: string): boolean {
  const isCut = message.length >= QUESTION_WINDOW_CHARS
  const lines = plain(message.trimEnd().slice(-QUESTION_WINDOW_CHARS)).split(LINE_BREAK_RE)
  // A line that is cut may begin inside a code span.
  const text = lines.map((line, i) => (isCut && i === 0 ? line : withoutInlineCode(line)))
  const blocks = blocksOf(text, codeLines(lines, isCut))
  if (isCut && isOnlyOptions(lines)) return true
  return endsOnChoice(blocks) || hasOpenQuestions(blocks, isCut)
}

/**
 * Builds the body of a pull request by the template of the `pr` skill (docs/tickets-and-prs.md). Pure. The
 * agent gives the prose and the output of its checks; the changed files, the tasks and the state of the
 * review are facts the caller has read, and no wording of the agent's can take their place.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { textProblem } from './ticket-graph.ts'

export const MAX_SUMMARY_CHARS = 10_000
export const MAX_OUTPUT_CHARS = 4_000
export const MAX_LINE_CHARS = 500
export const MAX_PROSE_CHARS = 2_000
export const MAX_CRITERIA = 30
export const MAX_DECISIONS = 30
/** GitHub's own limit is 65536. */
export const MAX_PR_BODY_CHARS = 65_000
export const DOORS = ['one-way', 'two-way'] as const
const MAX_FILES_SHOWN = 150
const MAX_TASKS_SHOWN = 50

export interface PrBodyInput {
  summary: string
  evidence?: { before: string; after: string }
  criteria: { criterion: string; output: string }[]
  /** Empty when no choice was made without asking. */
  decisions: { decision: string; reason: string }[]
  mergeDanger: { door: (typeof DOORS)[number]; blastRadius: string; doorDescription?: string; ramifications?: string }
}

export interface FileChange {
  /** The letter git gives: A, M, D, R, C or T. */
  status: string
  path: string
  /** Where a renamed or copied file came from. */
  from?: string
}

export type ReviewFact =
  | { state: 'clean'; runId: string; head: string; base: string; round: number | null; scope: 'whole' | 'delta' }
  /** No clean verdict for this commit; `reason` is written by the code that looked. */
  | { state: 'owed'; reason: string }

export interface PrFacts {
  head: string
  mergeBase: string
  /** The branch the pull request goes into. */
  base: string
  changes: readonly FileChange[]
  tasks: readonly { subject: string; status: string }[]
  review: ReviewFact
}

// ---------------------------------------------------------------------------
// What the agent sent
// ---------------------------------------------------------------------------

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const IMAGE_RE = /!\[[^\]\n]*\]\(https:\/\/[^\s)]+\)/
const ONLY_IMAGE_RE = new RegExp(`^${IMAGE_RE.source}$`)

/** The lines of a markdown text outside its code blocks, the number of blocks, and whether the last one is left open. */
function outsideFences(text: string): { lines: string[]; blocks: number; isOpen: boolean } {
  const lines: string[] = []
  let blocks = 0
  let open: string | null = null
  for (const line of text.split(/\r?\n/)) {
    const [, mark, rest] = FENCE_RE.exec(line) ?? []
    if (open !== null) {
      if (mark && mark[0] === open[0] && mark.length >= open.length && rest.trim() === '') open = null
      continue
    }
    if (mark && !line.startsWith(' ') && !(mark[0] === '`' && rest.includes('`'))) {
      open = mark
      blocks += 1
      // An empty line in its place, so that what stands above a block is not read as a heading.
      lines.push('')
    } else lines.push(line)
  }
  return { lines, blocks, isOpen: open !== null }
}

/** A code fence after spaces or the mark of a list or quote: where such a block ends depends on what is around it. */
const INNER_FENCE_RE = /^(?:\s|>|[-*+]\s|\d{1,9}[.)]\s)+(?:`{3,}[^`]*$|~{3,})/
/** What can start HTML: a tag, a comment, a declaration or an instruction. A link in angle brackets is none of them. */
const HTML_RE = /<(?:[!?]|\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/
/**
 * The parts of a line that decide what a backtick is, the leftmost first as markdown reads it: inline code
 * (groups 1 and 2); a link target or label that is plain; and what may take a backtick into itself (group 3), so
 * that it starts no code: any other link target or label, and a bare address.
 */
const INLINE_RE = /(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)|\](?:\([^\s()<>"'`\\]*\)|\[[^[\]`\\]*\])|(\][([]|(?::\/\/|www\.|mailto:|xmpp:)[^\s<]*`)/gi
/** The row under the head of a table. In a table a `|` ends a cell also inside backticks. */
const TABLE_ROW_RE = /^(?=.*-)(?=.*\|)[\s>|:*+\d.)-]*$/

/** An empty line as markdown has it: other spaces, such as a no-break one, are text. */
const isBlank = (line: string): boolean => /^[ \t]*$/.test(line)

/**
 * The lines without their inline code, as far as it is certain what is code: a line keeps it all when a
 * backtick is left without a partner, is escaped, follows a `<` or may belong to a link or a table cell, and
 * so does the rest of that paragraph.
 */
function withoutCodeSpans(lines: readonly string[]): string[] {
  const hasTable = lines.some((line) => TABLE_ROW_RE.test(line))
  let isCertain = true
  return lines.map((line) => {
    if (isBlank(line)) isCertain = true
    let isPlain = true
    const rest = line.replace(INLINE_RE, (all: string, ticks?: string, code = '', taker?: string) => {
      if (taker || (hasTable && code.includes('|'))) isPlain = false
      return ticks ? ' ' : all
    })
    isCertain = isCertain && isPlain && !rest.includes('`') && !line.includes('\\`') && !/<[^\s>]*`/.test(line)
    return isCertain ? rest : line
  })
}

const decisionLine = (decision: string, reason: string): string => `${decision.trim()}: ${reason.trim()}`

/** Prose must not end, hide or imitate a section that this module writes. */
function markupProblems(text: string, name: string): string[] {
  const { lines, isOpen } = outsideFences(text)
  const isHeading = (line: string, i: number): boolean => /^ {0,3}#{1,2}(\s|$)/.test(line) || (/^ {0,3}(=+|-+)\s*$/.test(line) && !isBlank(lines[i - 1] ?? ''))
  return [
    ...(isOpen ? [`${name} has a code block that is not closed`] : []),
    ...(lines.some((line) => INNER_FENCE_RE.test(line)) ? [`${name} has a code block that does not start at the beginning of its line`] : []),
    ...(lines.some(isHeading) ? [`${name} has a heading of level 1 or 2; the sections are written by the tool, so use level 3 or deeper`] : []),
    ...(withoutCodeSpans(lines).some((line) => HTML_RE.test(line)) ? [`${name} has an HTML tag or comment, which could hide or imitate a section; write it in backticks when it is meant as text`] : [])
  ]
}

function proseProblems(value: unknown, name: string, max: number): string[] {
  const basic = textProblem(value, name, max, false)
  return basic ? [basic] : markupProblems(value as string, name)
}

function lineProblems(value: unknown, name: string): string[] {
  const basic = textProblem(value, name, MAX_LINE_CHARS, true)
  return basic ? [basic] : markupProblems(value as string, name)
}

const fieldProblems = (value: Record<string, unknown>, allowed: readonly string[], name: string): string[] =>
  Object.keys(value).filter((k) => !allowed.includes(k)).map((k) => `${name} takes no field ${JSON.stringify(k.slice(0, 60))}; it takes ${allowed.join(', ')}`)

/** What a command printed: any text, since it goes into a code block. */
function outputProblems(value: unknown, name: string): string[] {
  if (typeof value !== 'string' || value.trim() === '') return [`${name} is required`]
  return value.length > MAX_OUTPUT_CHARS ? [`${name} is longer than ${MAX_OUTPUT_CHARS} characters: give the lines that show the result`] : []
}

function listProblems(value: unknown, name: string, max: number, fields: readonly [string, string], check: (item: Record<string, unknown>, at: string) => string[]): string[] {
  if (!Array.isArray(value)) return [`${name} must be a list of { ${fields.join(', ')} }`]
  if (value.length > max) return [`${name} takes at most ${max} entries`]
  return value.flatMap((item, i) => {
    const at = `${name} ${i + 1}`
    return isRecord(item) ? [...fieldProblems(item, fields, at), ...check(item, at)] : [`${at} must be an object { ${fields.join(', ')} }`]
  })
}

function decisionProblems({ decision, reason }: Record<string, unknown>, at: string): string[] {
  const problems = [...lineProblems(decision, `${at}: decision`), ...lineProblems(reason, `${at}: reason`)]
  // They stand on one line of the body, where a backtick of the one can find its partner in the other.
  return problems.length > 0 ? problems : markupProblems(decisionLine(decision as string, reason as string), `${at}: decision and reason together`)
}

function summaryProblems(value: unknown): string[] {
  const problems = proseProblems(value, 'summary', MAX_SUMMARY_CHARS)
  if (problems.length > 0) return problems
  const text = value as string
  return outsideFences(text).blocks > 0 || IMAGE_RE.test(text) ? [] : ['summary needs a visual: a diagram, diff-sketch or tree in a code block, or an image']
}

function dangerProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['mergeDanger is required: { door, blastRadius }']
  const { door, blastRadius, doorDescription, ramifications } = value
  return [
    ...fieldProblems(value, ['door', 'blastRadius', 'doorDescription', 'ramifications'], 'mergeDanger'),
    ...((DOORS as readonly unknown[]).includes(door) ? [] : [`mergeDanger.door must be ${DOORS.join(' or ')}`]),
    ...(typeof blastRadius === 'string' && /^\p{L}[\p{L}-]{0,39}$/u.test(blastRadius) ? [] : ['mergeDanger.blastRadius must be one word']),
    ...(doorDescription === undefined ? [] : proseProblems(doorDescription, 'mergeDanger.doorDescription', MAX_PROSE_CHARS)),
    ...(ramifications === undefined ? [] : proseProblems(ramifications, 'mergeDanger.ramifications', MAX_PROSE_CHARS))
  ]
}

function evidenceProblems(value: unknown): string[] {
  if (value === undefined) return []
  if (!isRecord(value)) return ['evidence must be an object { before, after }']
  return [...fieldProblems(value, ['before', 'after'], 'evidence'), ...outputProblems(value.before, 'evidence.before'), ...outputProblems(value.after, 'evidence.after')]
}

/** Checks every section and reports every problem. A body without a required section is not built. */
export function checkPrBody(input: unknown): { ok: true; input: PrBodyInput } | { ok: false; problems: string[] } {
  if (!isRecord(input)) return { ok: false, problems: ['the sections must be an object'] }
  const problems = [
    ...fieldProblems(input, ['summary', 'evidence', 'criteria', 'decisions', 'mergeDanger'], 'pr_body'),
    ...summaryProblems(input.summary),
    ...evidenceProblems(input.evidence),
    ...listProblems(input.criteria, 'criteria', MAX_CRITERIA, ['criterion', 'output'], (item, at) => [...lineProblems(item.criterion, `${at}: criterion`), ...outputProblems(item.output, `${at}: output`)]),
    ...(Array.isArray(input.criteria) && input.criteria.length === 0 ? ['criteria needs at least one completion criterion with the output that shows it passing'] : []),
    ...listProblems(input.decisions, 'decisions', MAX_DECISIONS, ['decision', 'reason'], decisionProblems),
    ...dangerProblems(input.mergeDanger)
  ]
  return problems.length > 0 ? { ok: false, problems } : { ok: true, input: input as unknown as PrBodyInput }
}

// ---------------------------------------------------------------------------
// The changed files
// ---------------------------------------------------------------------------

/** Reads `git diff --name-status -z`. Throws when the text ends in the middle of an entry. */
export function parseNameStatus(text: string): FileChange[] {
  const parts = text.split('\0')
  if (parts.pop() !== '') throw new Error('the list of changed files is cut off')
  const changes: FileChange[] = []
  for (let i = 0; i < parts.length; ) {
    const status = parts[i][0] ?? ''
    const count = status === 'R' || status === 'C' ? 2 : 1
    const names = parts.slice(i + 1, i + 1 + count)
    if (!/^[A-Z]$/.test(status) || names.length < count || names.includes('')) throw new Error('the list of changed files has an unknown form')
    changes.push(count === 2 ? { status, path: names[1], from: names[0] } : { status, path: names[0] })
    i += 1 + count
  }
  return changes
}

/** A name as one line of text, whatever characters it has. */
const shownName = (name: string): string => (/[\p{C}\u2028\u2029]/u.test(name) ? JSON.stringify(name).replace(/[\p{C}\u2028\u2029]/gu, '?') : name)

/** The changed files as a folder tree, each with git's letter. */
export function changedTree(changes: readonly FileChange[]): string {
  const sorted = [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines: string[] = []
  let at: string[] = []
  for (const change of sorted.slice(0, MAX_FILES_SHOWN)) {
    const folders = change.path.split('/')
    const file = folders.pop() as string
    const differs = folders.findIndex((f, i) => at[i] !== f)
    const shared = differs < 0 ? folders.length : differs
    folders.slice(shared).forEach((folder, i) => lines.push(`${'  '.repeat(shared + i)}${shownName(folder)}/`))
    at = folders
    lines.push(`${'  '.repeat(folders.length)}${change.status} ${shownName(file)}${change.from === undefined ? '' : ` (from ${shownName(change.from)})`}`)
  }
  if (sorted.length > MAX_FILES_SHOWN) lines.push(`and ${sorted.length - MAX_FILES_SHOWN} more files`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// The body
// ---------------------------------------------------------------------------

const longestRun = (text: string): number => Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))

/** A code block that nothing in `text` can end. */
function block(text: string): string {
  const fence = '`'.repeat(Math.max(3, longestRun(text) + 1))
  return `${fence}text\n${text.replace(/^\n+|\s+$/g, '')}\n${fence}`
}

/** One line as code, so that it is shown and neither formatted nor read as a mention. */
function code(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const mark = '`'.repeat(longestRun(line) + 1)
  return line.startsWith('`') || line.endsWith('`') ? `${mark} ${line} ${mark}` : `${mark}${line}${mark}`
}

const indent = (text: string, by: number): string => text.split('\n').map((line) => (line ? ' '.repeat(by) + line : line)).join('\n')
/** Evidence as an image when it is one, else as a code block. */
const shown = (text: string): string => (ONLY_IMAGE_RE.test(text.trim()) ? text.trim() : block(text))

function reviewText(review: ReviewFact): string {
  if (review.state === 'owed') return `review owed: ${review.reason}`
  return `\`review-work\` verdict clean for commit ${review.head}, measured from ${review.base} (${review.scope} review${review.round === null ? '' : `, round ${review.round}`}, run ${review.runId})`
}

function taskItem(tasks: PrFacts['tasks']): string[] {
  if (tasks.length === 0) return []
  const lines = tasks.slice(0, MAX_TASKS_SHOWN).map((t) => `  - ${code(t.subject)}: ${t.status}`)
  const more = tasks.length > MAX_TASKS_SHOWN ? [`  - and ${tasks.length - MAX_TASKS_SHOWN} more`] : []
  return [['- **Tasks**, as the session recorded them itself:', ...lines, ...more].join('\n')]
}

export function renderPrBody(input: PrBodyInput, facts: PrFacts): string {
  const { evidence, mergeDanger } = input
  const items = [
    ...(evidence ? [`- **Before:**\n\n${indent(shown(evidence.before), 2)}\n\n  **After:**\n\n${indent(shown(evidence.after), 2)}`] : []),
    `- **Completion criteria:**\n${input.criteria.map((c) => `  - ${c.criterion.trim()}\n\n${indent(block(c.output), 4)}`).join('\n')}`,
    ...taskItem(facts.tasks),
    `- **Review:** ${reviewText(facts.review)}`
  ]
  const files = facts.changes.length
  const sections = [
    `## Summary\n\n${input.summary.trim()}\n\nChanged files (${files}) from ${facts.mergeBase.slice(0, 12)} to ${facts.head.slice(0, 12)}, for ${code(facts.base)}:\n\n${block(changedTree(facts.changes))}`,
    `## Evidence\n\n${items.join('\n')}`,
    ...(input.decisions.length ? [`## Decisions\n\n${input.decisions.map((d) => `- ${decisionLine(d.decision, d.reason)}`).join('\n')}`] : []),
    ['## Merge Danger', `**Door:** ${mergeDanger.door}`, mergeDanger.doorDescription?.trim(), `**Blast Radius:** ${mergeDanger.blastRadius}`, mergeDanger.ramifications?.trim()].filter(Boolean).join('\n\n')
  ]
  return `${sections.join('\n\n')}\n`
}

/**
 * Edits of a JSONC text that keep every byte they do not have to change: a member put into an
 * object or a list, a member taken out, a value replaced. Each works on the places a fresh
 * `parseJsonc` gave, changes the text in at most two spots, and returns the new text; the caller
 * reads the result again and proves it (`agent-plugin-opencode-edit.ts`). Taking out or replacing
 * something that holds a comment is refused (null): a comment is the owner's. Pure.
 */
import { holdsComment, type JsoncDoc, type JsoncItem, type JsoncNode, type JsoncProp } from './agent-plugin-jsonc'

type Member = JsoncProp | JsoncItem
const startOf = (member: Member): number => ('keyStart' in member ? member.keyStart : member.value.start)
const membersOf = (node: JsoncNode): readonly Member[] => (node.kind === 'object' ? node.props : node.items)
const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'

export const lineEndOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n')

/** Where the line `at` is on starts, behind a byte order mark. */
function lineStart(text: string, at: number): number {
  const start = text.lastIndexOf('\n', at - 1) + 1
  return start === 0 && text.charCodeAt(0) === 0xfeff ? 1 : start
}

/** The blanks a line starts with. */
function lineIndent(text: string, at: number): string {
  const start = lineStart(text, at)
  let end = start
  while (isBlank(text[end])) end += 1
  return text.slice(start, end)
}

/** The blanks in front of `at` when nothing else stands before it on its line; null otherwise. */
function ownLine(text: string, at: number): string | null {
  const start = lineStart(text, at)
  for (let i = start; i < at; i++) if (!isBlank(text[i])) return null
  return text.slice(start, at)
}

/** The index of the first comment that starts at `at` or behind it. The comments are in the order of the text, so half of them are left out at every step. */
function firstCommentFrom(comments: JsoncDoc['comments'], at: number): number {
  let low = 0
  let high = comments.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (comments[middle].start < at) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * The end of the line `from` is on (before its line end) when only blanks and whole comments stand
 * between; -1 otherwise. One walk over the comments behind `from`, each looked at once: a file may
 * have very many of them on a line.
 */
function cleanLineEnd(doc: JsoncDoc, from: number): number {
  const { text, comments } = doc
  let next = firstCommentFrom(comments, from)
  let at = from
  for (;;) {
    const ch = text[at]
    if (ch === undefined || ch === '\n') return at
    if (ch === '\r' && text[at + 1] === '\n') return at
    if (isBlank(ch)) at += 1
    else {
      const comment = comments[next]
      if (comment?.start !== at) return -1
      at = comment.end
      next += 1
    }
  }
}

/** One step of indentation, as the file has it: what its first own-line member is indented by, else two spaces. */
export function indentUnit(doc: JsoncDoc): string {
  const first = membersOf(doc.root)[0]
  const own = first ? ownLine(doc.text, startOf(first)) : null
  return own ? own : '  '
}

/** A value as text: over lines with `indent` in front of each further line, or on one line. */
export function renderValue(value: unknown, how: { indent: string; unit: string; nl: string; inline: boolean }): string {
  if (how.inline) return JSON.stringify(value)
  return JSON.stringify(value, null, how.unit).split('\n').join(how.nl + how.indent)
}

/**
 * The text with one more member at the end of an object or a list. `member` gives the member's
 * text for the indentation it will stand at, and whether it stands on a line of its own.
 */
export function insertMember(doc: JsoncDoc, into: JsoncNode, member: (how: { indent: string; unit: string; nl: string; inline: boolean }) => string): string {
  const { text } = doc
  const nl = lineEndOf(text)
  const unit = indentUnit(doc)
  const put = (at: number, what: string, also?: { at: number; what: string }): string =>
    also ? text.slice(0, also.at) + also.what + text.slice(also.at, at) + what + text.slice(at) : text.slice(0, at) + what + text.slice(at)
  const members = membersOf(into)
  const last = members.at(-1)
  if (last) {
    const own = ownLine(text, startOf(last))
    const behind = last.comma === -1 ? last.value.end : last.comma + 1
    if (own === null) {
      const body = member({ indent: lineIndent(text, startOf(last)), unit, nl, inline: true })
      return last.comma === -1 ? put(behind, `, ${body}`) : put(behind, ` ${body},`)
    }
    const body = member({ indent: own, unit, nl, inline: false })
    // Behind what else stands on the last member's line (a comment that belongs to it), where that is only blanks and comments.
    const lineEnd = cleanLineEnd(doc, behind)
    const at = lineEnd === -1 ? behind : lineEnd
    return last.comma === -1 ? put(at, `${nl}${own}${body}`, { at: last.value.end, what: ',' }) : put(at, `${nl}${own}${body},`)
  }
  const open = into.start + 1
  const base = lineIndent(text, into.start)
  const inside = text.slice(open, into.end - 1)
  // An empty list on one line stays on one line.
  if (into.kind === 'array' && !inside.includes('\n')) return put(open, member({ indent: base, unit, nl, inline: true }))
  const body = member({ indent: base + unit, unit, nl, inline: false })
  return put(open, inside.includes('\n') ? `${nl}${base}${unit}${body}` : `${nl}${base}${unit}${body}${nl}${base}`)
}

/**
 * The text without the member at `index`: the member, its comma, and its line when it has one to
 * itself; the comma of the member in front when it was the last and the file has no trailing
 * comma. Null when the member holds a comment.
 */
export function removeMember(doc: JsoncDoc, from: JsoncNode, index: number): string | null {
  const { text } = doc
  const members = membersOf(from)
  const member = members[index]
  const start = startOf(member)
  const end = member.value.end
  if (holdsComment(doc, start, end)) return null
  const own = ownLine(text, start)
  const behind = member.comma === -1 ? end : member.comma + 1
  // The comma between the member and its value's end may have a comment in front of it: then only the comma goes with it.
  if (member.comma !== -1 && holdsComment(doc, end, member.comma)) return null
  const lineEnd = cleanLineEnd(doc, behind)
  const wholeLine = own !== null && lineEnd !== -1 && !holdsComment(doc, behind, lineEnd) && lineEnd < text.length
  let cutStart = start
  let cutEnd = behind
  if (wholeLine && own !== null) {
    cutStart = start - own.length
    cutEnd = lineEnd + (text[lineEnd] === '\r' ? 2 : 1)
  } else if (member.comma !== -1 && text[cutEnd] === ' ') cutEnd += 1
  const without = text.slice(0, cutStart) + text.slice(cutEnd)
  if (member.comma !== -1 || index === 0) return without
  // The last member, with no comma behind it: the comma that stood between it and the one in front goes too.
  const before = members[index - 1]
  if (before.comma === -1) return null
  const blankBetween = !wholeLine && !holdsComment(doc, before.comma, start) && /^[ \t]*$/.test(text.slice(before.comma + 1, start))
  if (blankBetween) return text.slice(0, before.comma) + text.slice(cutEnd)
  return text.slice(0, before.comma) + text.slice(before.comma + 1, cutStart) + text.slice(cutEnd)
}

/** The text with another value in a value's place. Null when the old value holds a comment. */
export function replaceValue(doc: JsoncDoc, node: JsoncNode, value: unknown): string | null {
  const { text } = doc
  if (holdsComment(doc, node.start, node.end)) return null
  const inline = !text.slice(node.start, node.end).includes('\n') && node.kind !== 'object'
  const body = renderValue(value, { indent: lineIndent(text, node.start), unit: indentUnit(doc), nl: lineEndOf(text), inline })
  return text.slice(0, node.start) + body + text.slice(node.end)
}

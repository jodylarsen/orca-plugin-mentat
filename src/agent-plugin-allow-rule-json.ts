/**
 * An allow rule that is one entry of `permissions.allow` in a JSON settings file: Antigravity's
 * and Qwen Code's. Pure: the text of a settings file in, a reading or the changed text out. The
 * rule itself is the caller's constant (`agent-plugin-allow-rule.ts`); nothing here names a tool.
 *
 * The rule is added only to a file that can be written back byte for byte as it is (`writerOf`).
 * It is taken out of every valid file, whatever its layout: where the file cannot be written back
 * whole, the entry's own bytes are cut out and every other byte stays (`cutRule`).
 */
import type { RuleReading } from './agent-plugin-allow-rule-toml'

type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** The containers of the rule in a settings file that Mentat may have had to make. */
export type MadeContainer = 'permissions' | 'allow'
export const CONTAINERS: readonly MadeContainer[] = ['permissions', 'allow']

/** The allow entry of one agent tool, and the entries under `permissions.deny` or `permissions.ask` that decide against it. */
export interface JsonRuleSpec {
  rule: string
  /** Whether an entry of `permissions.deny` or `permissions.ask` covers the tool. */
  against(entry: string): boolean
}

/** What the settings say of the tool: the allow entry, and a rule of the owner's against it, each by itself. */
export interface JsonRuleReading extends RuleReading {
  /** The owner's list that names the tool: it decides, whatever `allow` holds. */
  against?: 'deny' | 'ask'
  /** The entry of that list that names it. */
  againstEntry?: string
}

function parseSettings(text: string): { root: Json; allow: unknown[] | undefined } | { reason: string } {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return { reason: 'is not JSON' }
  }
  if (!isObject(root)) return { reason: 'is not a JSON object' }
  const permissions = root.permissions
  if (permissions === undefined) return { root, allow: undefined }
  if (!isObject(permissions)) return { reason: 'has a "permissions" that is not an object' }
  const allow = permissions.allow
  if (allow !== undefined && !Array.isArray(allow)) return { reason: 'has a permissions.allow that is not a list' }
  return { root, allow }
}

export function jsonRule(text: string, spec: JsonRuleSpec): JsonRuleReading {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return { state: 'unreadable', reason: parsed.reason }
  const permissions = (parsed.root.permissions ?? {}) as Json
  const entryIn = (key: 'deny' | 'ask'): string | undefined => {
    const list: unknown = permissions[key]
    return Array.isArray(list) ? list.find((entry): entry is string => typeof entry === 'string' && spec.against(entry)) : undefined
  }
  const against = (['deny', 'ask'] as const).find((key) => entryIn(key) !== undefined)
  return { state: parsed.allow?.includes(spec.rule) ? 'present' : 'absent', ...(against ? { against, againstEntry: entryIn(against) } : {}) }
}

/** The containers the rule needs that the settings do not have yet. */
export function jsonMade(text: string): MadeContainer[] {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return []
  return parsed.root.permissions === undefined ? ['permissions', 'allow'] : parsed.allow === undefined ? ['allow'] : []
}

/** JSON as Go writes it: `<`, `>`, `&` and the two line separators escaped. They occur only inside strings. */
const goEscaped = (json: string): string => json.replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * The line ends (LF or CRLF) the text ends with, found by one scan from the end: a pattern that
 * looks for them from the front is tried again at every line end of a long run that is not at the
 * end. `step` is called for every line end taken: a test counts the work with it.
 */
export function newlineTail(text: string, step: () => void = () => undefined): string {
  let start = text.length
  while (start > 0 && text[start - 1] === '\n') {
    start -= start > 1 && text[start - 2] === '\r' ? 2 : 1
    step()
  }
  return text.slice(start)
}

/**
 * How to write the settings so that the file comes out byte for byte as it is: its indentation,
 * line ends, final newline and escapes. Throws when no such way is found (a compact file, an array
 * on one line, a number written `1.0`, a key twice): rewriting would then change what is not
 * Mentat's to change.
 */
function writerOf(text: string, root: Json): (value: Json) => string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const tail = newlineTail(text)
  for (const escape of [(json: string) => json, goEscaped]) {
    const write = (value: Json): string => escape(JSON.stringify(value, null, indent)).replaceAll('\n', eol) + tail
    if (write(root) === text) return write
  }
  throw new Error('is not written the way Mentat can write it back, so the rule cannot be changed without changing the rest of the file')
}

function settingsOf(text: string): { root: Json; allow: unknown[]; write: (value: Json) => string } {
  const parsed = parseSettings(text)
  if ('reason' in parsed) throw new Error(parsed.reason)
  return { root: parsed.root, allow: parsed.allow ?? [], write: writerOf(text, parsed.root) }
}

/** The settings with the rule as the last entry of `permissions.allow`. Throws when the file cannot be written back as it is. */
export function addJsonRule(text: string, rule: string): string {
  const { root, allow, write } = settingsOf(text)
  if (allow.includes(rule)) return text
  return write({ ...root, permissions: { ...((root.permissions ?? {}) as Json), allow: [...allow, rule] } })
}

// ---------------------------------------------------------------------------
// Taking the rule out of a file in any layout: the entry's own bytes go, every other byte stays
// ---------------------------------------------------------------------------

interface Span {
  start: number
  end: number
}
const WS = /[ \t\r\n]/
const skipWs = (text: string, at: number): number => {
  let i = at
  while (i < text.length && WS.test(text[i])) i += 1
  return i
}
/** The index after the string that opens at `at`. The text is valid JSON (it was parsed), so every string closes. */
function stringEnd(text: string, at: number): number {
  let i = at + 1
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
  return i + 1
}
/** The index after the value that starts at `at`: a string, a collection with all it holds, or a bare word. */
function valueEnd(text: string, at: number): number {
  if (text[at] === '"') return stringEnd(text, at)
  if (text[at] !== '{' && text[at] !== '[') {
    let i = at
    while (i < text.length && !/[,\]}\s]/.test(text[i])) i += 1
    return i
  }
  let depth = 0
  for (let i = at; i < text.length; i += 1) {
    if (text[i] === '"') i = stringEnd(text, i) - 1
    else if (text[i] === '{' || text[i] === '[') depth += 1
    else if ((text[i] === '}' || text[i] === ']') && (depth -= 1) === 0) return i + 1
  }
  return text.length
}
/** The values of the collection that opens at `open`, in order; for an object each with its key. */
function partsOf(text: string, open: number): Array<Span & { key?: string }> {
  const object = text[open] === '{'
  const parts: Array<Span & { key?: string }> = []
  let i = skipWs(text, open + 1)
  // The end of the text ends the walk too: what comes of a text this does not follow is refused by the proof in `dropJsonRule`.
  while (i < text.length && text[i] !== (object ? '}' : ']')) {
    let key: string | undefined
    if (object) {
      const keyEnd = stringEnd(text, i)
      key = JSON.parse(text.slice(i, keyEnd)) as string
      i = skipWs(text, skipWs(text, keyEnd) + 1)
    }
    const end = valueEnd(text, i)
    parts.push({ start: i, end, ...(key === undefined ? {} : { key }) })
    i = skipWs(text, end)
    if (text[i] === ',') i = skipWs(text, i + 1)
  }
  return parts
}
/** The value JSON reads for `key` in the object at `open`: of a key written twice, the last. */
const memberOf = (text: string, open: number, key: string): Span | undefined => partsOf(text, open).filter((part) => part.key === key).at(-1)

/** Where JSON reads `permissions.allow` in the text, and its entries; null when it is no list there. */
function allowSpans(text: string): { allow: Span; entries: Span[] } | null {
  const permissions = memberOf(text, skipWs(text, 0), 'permissions')
  const allow = permissions && text[permissions.start] === '{' ? memberOf(text, permissions.start, 'allow') : undefined
  return allow && text[allow.start] === '[' ? { allow, entries: partsOf(text, allow.start) } : null
}

/**
 * The text without the first entry of `permissions.allow` that is `rule`, every other byte as it
 * is: the entry goes with the comma and the space up to the next entry, the last entry with the
 * comma before it, the only entry with all between the brackets. Null when the entry is not found
 * where JSON reads it, or when the result is not proved: outside the list every byte is as it was,
 * and the list has the entries it had, each byte for byte, less that one. The proof looks at the
 * text only and never goes down into a value, so nothing in the rest of the file can make it fail.
 */
function cutRule(text: string, rule: string): string | null {
  const found = allowSpans(text)
  if (!found) return null
  const { allow, entries } = found
  const at = entries.findIndex((entry) => text[entry.start] === '"' && JSON.parse(text.slice(entry.start, entry.end)) === rule)
  if (at < 0) return null
  const [from, to] = entries.length === 1 ? [allow.start + 1, allow.end - 1] : at < entries.length - 1 ? [entries[at].start, entries[at + 1].start] : [entries[at - 1].end, entries[at].end]
  const cut = text.slice(0, from) + text.slice(to)
  const after = allowSpans(cut)
  const texts = (source: string, spans: readonly Span[]): string[] => spans.map((span) => source.slice(span.start, span.end))
  const kept = texts(text, entries).filter((_entry, index) => index !== at)
  const now = after ? texts(cut, after.entries) : null
  const same = now !== null && after!.allow.start === allow.start && now.length === kept.length && now.every((entry, index) => entry === kept[index])
  const outside = same && cut.slice(0, allow.start) === text.slice(0, allow.start) && cut.slice(after!.allow.end) === text.slice(allow.end)
  return outside ? cut : null
}

/**
 * The settings without the allow entry: one entry, the first. A file Mentat can write back whole
 * (`writerOf`) is written that way, and there a list or a `permissions` that this leaves empty
 * goes too when Mentat made it (`made`): an empty one the owner had stays. Any other layout of a
 * valid file (compact, a list on one line, a number or an escape written another way, a key twice)
 * loses the entry's own bytes and nothing else, and keeps its containers; that cut is proved on the
 * text before it is returned (`cutRule`). Throws when the file is not JSON or the proof fails; then
 * nothing may be written, and the caller says that the rule is still active.
 */
export function dropJsonRule(text: string, rule: string, made: readonly MadeContainer[] = []): string {
  const parsed = parseSettings(text)
  if ('reason' in parsed) throw new Error(parsed.reason)
  const { root } = parsed
  const allow = parsed.allow ?? []
  const at = allow.indexOf(rule)
  if (at < 0) return text
  // Mentat wrote one entry: an identical one beside it is the owner's.
  const left = allow.filter((_entry, index) => index !== at)
  let write: ((value: Json) => string) | null = null
  try {
    write = writerOf(text, root)
  } catch {
    // Not a layout Mentat writes, or a file too deep to write whole: the entry is cut out of the text below.
  }
  if (write) {
    const { allow: _allow, ...others } = (root.permissions ?? {}) as Json
    const permissions = left.length || !made.includes('allow') ? { ...(root.permissions as Json), allow: left } : others
    const { permissions: _permissions, ...rest } = root
    return write(Object.keys(permissions).length || !made.includes('permissions') ? { ...root, permissions } : rest)
  }
  const cut = cutRule(text, rule)
  if (cut === null) throw new Error('has the rule where Mentat cannot take it out without changing the rest of the file')
  return cut
}

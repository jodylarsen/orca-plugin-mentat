/**
 * A reader of JSON with comments (JSONC) that says where everything is, for the edits of a
 * configuration file the owner also edits (opencode's `opencode.json`): the file is never written
 * again from what was parsed, so an edit needs the place of every key, value and comma, and of
 * every comment. Pure.
 *
 * What is read: JSON, `//` and `/* *\/` comments, one trailing comma in an object or a list, and a
 * byte order mark in front. White space is the space, the tab and the two line ends, as in JSON;
 * any other character between values is an error, a Unicode space included, so that nothing is
 * read as structure that another reader takes for text. For the same reason a text in which
 * another reader would end a line where this one does not is refused whole (`parseJsonc`): a
 * carriage return by itself, and U+2028, U+2029 or U+0085 in a line comment. One pass over the text, no regular
 * expression that can look back, and nesting only to `MAX_JSONC_DEPTH`. Places are indexes into the
 * text as a JavaScript string.
 */

export interface JsoncProp {
  key: string
  /** The key's text with its quotes: `text.slice(keyStart, keyEnd)`. */
  keyStart: number
  keyEnd: number
  value: JsoncNode
  /** Where the comma behind the value is; -1 when there is none. */
  comma: number
}

export interface JsoncItem {
  value: JsoncNode
  comma: number
}

export interface JsoncNode {
  kind: 'object' | 'array' | 'string' | 'number' | 'true' | 'false' | 'null'
  /** `text.slice(start, end)` is the whole value, for an object and a list with its brackets. */
  start: number
  end: number
  /** An object's properties in the order written; a key written twice is there twice. */
  props: JsoncProp[]
  items: JsoncItem[]
}

export interface JsoncDoc {
  text: string
  root: JsoncNode
  comments: Array<{ start: number; end: number }>
}

export const MAX_JSONC_DEPTH = 64

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y
const LITERALS = ['true', 'false', 'null'] as const
/** What ends a line for other JSONC and JavaScript readers and not for this one: the line and paragraph separators, and the next-line character. */
const OTHER_LINE_END = /[\u2028\u2029\u0085]/
/** A carriage return that no line feed follows: a line end of its own for other readers. */
const LONE_CR = /\r(?!\n)/

class Reader {
  at = 0
  readonly comments: Array<{ start: number; end: number }> = []
  constructor(readonly text: string) {}

  fail(what: string): never {
    throw new Error(`${what} at character ${this.at}`)
  }

  /** Over white space and comments. */
  skip(): void {
    const { text } = this
    for (;;) {
      const ch = text[this.at]
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') this.at += 1
      else if (ch === '/' && text[this.at + 1] === '/') {
        const start = this.at
        const end = text.indexOf('\n', start)
        // The line end is not part of the comment; a `\r` in front of it is not either.
        const stop = end === -1 ? text.length : end
        // Other readers end the line, and the comment with it, at these too: what stands behind one would be comment here and a key there.
        const other = OTHER_LINE_END.exec(text.slice(start, stop))
        if (other) this.fail(`a line comment with U+${other[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')} in it`)
        this.at = stop
        this.comments.push({ start, end: text[stop - 1] === '\r' ? stop - 1 : stop })
      } else if (ch === '/' && text[this.at + 1] === '*') {
        const start = this.at
        const end = text.indexOf('*/', start + 2)
        if (end === -1) this.fail('a comment that does not end')
        this.at = end + 2
        this.comments.push({ start, end: this.at })
      } else return
    }
  }

  /** The end of the string that starts here: one pass, a backslash takes the next character with it. */
  stringEnd(): number {
    const { text } = this
    for (let i = this.at + 1; i < text.length; i++) {
      const ch = text[i]
      if (ch === '\\') i += 1
      else if (ch === '"') return i + 1
      else if (ch === '\n') break
    }
    return this.fail('a text that does not end')
  }

  scalar(kind: JsoncNode['kind'], end: number): JsoncNode {
    const node: JsoncNode = { kind, start: this.at, end, props: [], items: [] }
    this.at = end
    return node
  }

  value(depth: number): JsoncNode {
    if (depth >= MAX_JSONC_DEPTH) this.fail(`it is nested deeper than ${MAX_JSONC_DEPTH} levels`)
    const { text } = this
    const ch = text[this.at]
    if (ch === '{') return this.object(depth)
    if (ch === '[') return this.list(depth)
    if (ch === '"') {
      const end = this.stringEnd()
      decodeString(text.slice(this.at, end), () => this.fail('a text JSON does not allow'))
      return this.scalar('string', end)
    }
    for (const word of LITERALS) if (text.startsWith(word, this.at)) return this.scalar(word, this.at + word.length)
    NUMBER.lastIndex = this.at
    const number = NUMBER.exec(text)
    if (number && number[0].length > 0) return this.scalar('number', this.at + number[0].length)
    return this.fail('no value')
  }

  /** The comma behind a value, or the closing bracket: returns the comma's place or -1, and whether the end is reached. */
  behind(close: string): { comma: number; closed: boolean } {
    this.skip()
    let comma = -1
    if (this.text[this.at] === ',') {
      comma = this.at
      this.at += 1
      this.skip()
    }
    if (this.text[this.at] === close) {
      this.at += 1
      return { comma, closed: true }
    }
    if (comma === -1) this.fail(`neither a comma nor ${close}`)
    return { comma, closed: false }
  }

  object(depth: number): JsoncNode {
    const node: JsoncNode = { kind: 'object', start: this.at, end: 0, props: [], items: [] }
    this.at += 1
    this.skip()
    if (this.text[this.at] === '}') this.at += 1
    else {
      for (;;) {
        if (this.text[this.at] !== '"') this.fail('no key in quotes')
        const keyStart = this.at
        const keyEnd = this.stringEnd()
        const key = decodeString(this.text.slice(keyStart, keyEnd), () => this.fail('a key JSON does not allow'))
        this.at = keyEnd
        this.skip()
        if (this.text[this.at] !== ':') this.fail('no colon behind the key')
        this.at += 1
        this.skip()
        const value = this.value(depth + 1)
        const { comma, closed } = this.behind('}')
        node.props.push({ key, keyStart, keyEnd, value, comma })
        if (closed) break
      }
    }
    node.end = this.at
    return node
  }

  list(depth: number): JsoncNode {
    const node: JsoncNode = { kind: 'array', start: this.at, end: 0, props: [], items: [] }
    this.at += 1
    this.skip()
    if (this.text[this.at] === ']') this.at += 1
    else {
      for (;;) {
        const value = this.value(depth + 1)
        const { comma, closed } = this.behind(']')
        node.items.push({ value, comma })
        if (closed) break
      }
    }
    node.end = this.at
    return node
  }
}

function decodeString(quoted: string, refuse: () => never): string {
  try {
    const value: unknown = JSON.parse(quoted)
    return typeof value === 'string' ? value : refuse()
  } catch {
    return refuse()
  }
}

/**
 * Reads a whole JSONC text. Throws with what is wrong and where. A line ends at a line feed, with
 * or without a carriage return in front of it, and at nothing else: a text with a carriage return
 * by itself anywhere, or with U+2028, U+2029 or U+0085 inside a line comment, is refused.
 */
export function parseJsonc(text: string): JsoncDoc {
  // Where this reader and another would end a line comment at different places, the file is not read at all: a key the other one sees must not be hidden here.
  const lone = LONE_CR.exec(text)
  if (lone) throw new Error(`a carriage return without a line feed at character ${lone.index}`)
  const reader = new Reader(text)
  if (text.charCodeAt(0) === 0xfeff) reader.at = 1
  reader.skip()
  if (reader.at >= text.length) throw new Error('it is empty')
  const root = reader.value(0)
  reader.skip()
  if (reader.at < text.length) reader.fail('something behind the end')
  return { text, root, comments: reader.comments }
}

/** A value as plain data. A key written twice has its last value, as JSON readers have it; a key named `__proto__` is a key. */
export function jsoncValue(doc: JsoncDoc, node: JsoncNode): unknown {
  if (node.kind === 'array') return node.items.map((item) => jsoncValue(doc, item.value))
  if (node.kind === 'object') {
    const out: Record<string, unknown> = {}
    for (const prop of node.props) Object.defineProperty(out, prop.key, { value: jsoncValue(doc, prop.value), enumerable: true, writable: true, configurable: true })
    return out
  }
  return JSON.parse(doc.text.slice(node.start, node.end)) as unknown
}

/** The first key an object has twice; undefined when it has none. The empty name is a key like any other, so never test the answer for truth. Only this object's own keys. */
export function duplicateKey(node: JsoncNode): string | undefined {
  const seen = new Set<string>()
  for (const prop of node.props) {
    if (seen.has(prop.key)) return prop.key
    seen.add(prop.key)
  }
  return undefined
}

/** Whether a comment lies in `text.slice(start, end)`. */
export const holdsComment = (doc: JsoncDoc, start: number, end: number): boolean => doc.comments.some((comment) => comment.start < end && comment.end > start)

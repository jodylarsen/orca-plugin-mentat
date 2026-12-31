/**
 * A reader of JSON with comments (JSONC) that says where everything is, for the edits of a
 * configuration file the owner also edits (opencode's `opencode.json`): the file is never written
 * again from what was parsed, so an edit needs the place of every key, value and comma, and of
 * every comment. Pure.
 *
 * What is read: JSON, `//` and `/* *\/` comments, one trailing comma in an object or a list, and a
 * byte order mark in front. White space is the space, the tab and the two line ends, as in JSON;
 * any other character between values is an error, a Unicode space included, so that nothing is
 * read as structure that another reader takes for text. One pass over the text, no regular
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

/** Reads a whole JSONC text. Throws with what is wrong and where. */
export function parseJsonc(text: string): JsoncDoc {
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

/** The first key an object has twice; '' when it has none. Only this object's own keys. */
export function duplicateKey(node: JsoncNode): string {
  const seen = new Set<string>()
  for (const prop of node.props) {
    if (seen.has(prop.key)) return prop.key
    seen.add(prop.key)
  }
  return ''
}

/** Whether a comment lies in `text.slice(start, end)`. */
export const holdsComment = (doc: JsoncDoc, start: number, end: number): boolean => doc.comments.some((comment) => comment.start < end && comment.end > start)

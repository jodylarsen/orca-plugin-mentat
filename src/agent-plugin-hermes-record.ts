/**
 * Hermes' `config.yaml`, read by line: whether the MCP server `mentat` is under `mcp_servers`, and
 * what its entry holds. Pure. This is no YAML parser. It follows the block form Hermes writes
 * (Hermes Agent 0.22.5, `docs/agent-plugins.md`):
 *
 *   mcp_servers:
 *     mentat:
 *       args:
 *         - --use-system-ca
 *         - '/a path/with: a colon.ts'
 *       command: node
 *       enabled: false
 *
 * A list at the left margin under a key (`toolsets:` / `- web`, as PyYAML writes it by default) is
 * followed too. A root that does not start at the left margin, and whatever may name the mapping
 * or the server in a form the reader does not decode, is `unreadable`, never
 * `absent`: what it does not understand must not read as "the owner removed it", and must not read
 * as "nothing of that name is there" either, since Mentat installs only where nothing is.
 *
 * A line ends where YAML ends it: at LF, at CRLF and at a CR alone. PyYAML, which Hermes reads the
 * file with, also ends a line at NEL, LS and PS, and refuses control characters; a file with any of
 * those anywhere is `unreadable`, as is one with a second `mcp_servers`, a document mark after the
 * first line, or a document's end mark. `absent` is said only of a file that was read to its end
 * in forms the reader follows.
 */

/** What the server's entry holds. `plain`: nothing but `command`, `args` and `enabled`, each decoded. */
export interface HermesEntry {
  command?: string
  args?: string[]
  /** `enabled: false`: Hermes does not start the server. */
  off: boolean
  /** The value of `enabled`, when the entry has the key. */
  enabled?: boolean
  plain: boolean
}

export interface HermesReading {
  state: 'present' | 'absent' | 'unreadable'
  entry?: HermesEntry
}

interface Line {
  indent: number
  text: string
  /** A tab in the indentation: YAML does not allow it, and this reader does not guess. */
  tab: boolean
  /** A character that may end the line for Hermes, or that Hermes does not read: where the line ends is not this reader's to say. */
  foreign: boolean
}

/** YAML's line breaks. */
const BREAK = /\r\n|\n|\r/g
/** NEL, LS and PS (line breaks for PyYAML), a byte order mark past the start (dropped by a trim here, a character of a key there), control characters and what an invalid byte decodes to. */
const FOREIGN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0085\u2028\u2029\uFEFF\uFFFD-\uFFFF]/
/**
 * YAML's white space is the space and the tab, and nothing else: no `trim()` and no `\s` in this
 * file, since JavaScript counts U+00A0, U+2003, U+3000, U+FEFF and more as white space, which
 * PyYAML keeps as characters of a key or a value.
 */
const isBlank = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'
/**
 * `raw` without the spaces and tabs at its two ends. One scan from each end and no regular
 * expression: an unanchored `[ \t]+$` is tried again at every blank of a run inside the text, the
 * square of its length. `step` is called for every blank passed over: a test counts the work with it.
 */
export function blankEnds(raw: string, step: () => void = () => undefined): string {
  let start = 0
  let end = raw.length
  for (; start < end && isBlank(raw[start]); start += 1) step()
  for (; end > start && isBlank(raw[end - 1]); end -= 1) step()
  return raw.slice(start, end)
}
const B = '[ \\t]'

const NAME = 'mentat'
/** The most arguments an entry may have and still be read: Mentat writes four, and whose a longer entry is is not worth a longer read. */
export const MAX_ENTRY_ARGS = 64
const key = (name: string): string => `(?:${name}|"${name}"|'${name}')`
/** `mcp_servers:` at the left margin, with what follows the colon. */
const SERVERS = new RegExp(`^${key('mcp_servers')}${B}*:(?:${B}+(.*))?$`)
/** `mentat:` with nothing, or a value, after a space. */
const SERVER = new RegExp(`^${key(NAME)}${B}*:(?:${B}+(.*))?$`)
/** The server's name with a colon in any other spelling: `"mentat":{…}`, `mentat:x`. */
const SERVER_LIKE = new RegExp(`^["']?${NAME}["']?${B}*:`)
/** What a line of a block mapping may start with that is not followed: a merge, a complex key, an alias, a list, a flow collection, a tag or an anchor before the key (which may then be any name). */
const ODD = /^(?:<<|[?*\-{[!&])/
/** A quoted key with an escape in it may spell any name. */
const ESCAPED_KEY = /^(?:"[^"]*\\|'[^']*'')/
const ENTRY_KEY = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/
const withoutComment = (value: string): string => blankEnds(value.replace(/(^|[ \t])#.*$/, ''))

/**
 * The lines that say something (not empty, not a comment), one at a time and only as far as they
 * are asked for: nothing behind the line the reader stops at is cut out of the text or looked at.
 * `visit` is called for every line taken from the text.
 */
function* linesOf(text: string, visit: () => void): Generator<Line, void, undefined> {
  let at = text.startsWith('\uFEFF') ? 1 : 0
  const ends = new RegExp(BREAK)
  while (at < text.length) {
    ends.lastIndex = at
    const end = ends.exec(text)
    const raw = text.slice(at, end ? end.index : text.length)
    at = end ? end.index + end[0].length : text.length
    visit()
    const trimmed = blankEnds(raw)
    const foreign = FOREIGN.test(raw)
    // A line that says nothing is passed over, but not what it holds that this reader cannot place.
    if (!foreign && (!trimmed || trimmed.startsWith('#'))) continue
    let indent = 0
    while (isBlank(raw[indent])) indent += 1
    const lead = raw.slice(0, indent)
    yield { indent: lead.length, text: trimmed, tab: lead.includes('\t'), foreign }
  }
}

/** A scalar as Hermes writes it: plain, or quoted without an escape sequence. Null when it is anything else. */
function scalar(raw: string): string | null {
  const value = blankEnds(raw)
  if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(value)
    return quoted ? quoted[1].replaceAll("''", "'") : null
  }
  if (value.startsWith('"')) return /^"([^"\\]*)"(?:[ \t]+#.*)?$/.exec(value)?.[1] ?? null
  const plain = withoutComment(value)
  if (!plain || /^[[{&*!|>%@`,?]/.test(plain) || /:([ \t]|$)/.test(plain)) return null
  return plain
}

/**
 * The entry's lines, which lie deeper than `mentat:`. Anything that is not `command`, `args` or
 * `enabled` in the plain form makes it not `plain`. Null when it has more arguments than are read
 * (`MAX_ENTRY_ARGS`): whose such an entry is, is not told.
 */
function entryOf(inline: string, lines: readonly Line[]): HermesEntry | null {
  const base: HermesEntry = { off: false, plain: withoutComment(inline) === '' }
  if (!lines.length) return base
  const depth = lines[0].indent
  let entry = base
  // Collected here and put into the entry once: a copy for every item would cost the square of their number.
  let args: string[] | null = null
  let inArgs = false
  for (const line of lines) {
    const item = /^-(?:[ \t]+(.*))?$/.exec(line.text)
    if (inArgs && args && item && line.indent >= depth) {
      const value = scalar(item[1] ?? '')
      if (value === null) entry = { ...entry, plain: false }
      else if (args.push(value) > MAX_ENTRY_ARGS) return null
      continue
    }
    inArgs = false
    const pair = line.indent === depth && !line.tab ? ENTRY_KEY.exec(line.text) : null
    const value = pair ? withoutComment(pair[2] ?? '') : ''
    if (pair?.[1] === 'args' && value === '' && args === null) {
      inArgs = true
      args = []
    } else if (pair?.[1] === 'command' && entry.command === undefined && scalar(pair[2] ?? '') !== null) entry = { ...entry, command: scalar(pair[2] ?? '')! }
    else if (pair?.[1] === 'enabled' && entry.enabled === undefined && (value === 'false' || value === 'true')) entry = { ...entry, off: value === 'false', enabled: value === 'true' }
    else entry = { ...entry, plain: false }
  }
  return args ? { ...entry, args } : entry
}

/**
 * Another key at the left margin with nothing after its colon but a comment: what follows is its
 * value, which may be a list at the margin. Plain (to its first colon) or quoted without an
 * escape. Read by position, with no regular expression: a key pattern that may give back what it
 * took, before blanks and a colon, is tried again at every blank of a long run.
 */
function opensKey(text: string): boolean {
  const first = text[0]
  let colon: number
  if (first === '"' || first === "'") {
    const close = text.indexOf(first, 1)
    if (close < 0 || (first === '"' && text.slice(1, close).includes('\\'))) return false
    colon = close + 1
    while (isBlank(text[colon])) colon += 1
  } else {
    if (first === undefined || ' \t#:-'.includes(first)) return false
    colon = text.indexOf(':')
  }
  if (colon < 0 || text[colon] !== ':') return false
  let rest = colon + 1
  while (isBlank(text[rest])) rest += 1
  return rest === text.length || (rest > colon + 1 && text[rest] === '#')
}
/** An item of such a list: `- value`, or a bare `-`. Never the document mark `---`. */
const MARGIN_ITEM = /^-(?:[ \t]|$)/

/** What a line at the left margin says of `mcp_servers`: the block opens, it is not there, another key opens, or a form that is not followed. */
function marginLine(text: string): 'block' | 'none' | 'open' | 'other' | 'unknown' {
  const servers = SERVERS.exec(text)
  if (servers) {
    const value = withoutComment(servers[1] ?? '')
    return value === '' ? 'block' : ['{}', 'null', '~'].includes(value) ? 'none' : 'unknown'
  }
  if (text.startsWith('{') || text === '...' || ODD.test(text) || ESCAPED_KEY.test(text) || /^["']?mcp_servers\b/.test(text)) return 'unknown'
  return opensKey(text) ? 'open' : 'other'
}

/** One pass from the first line on, which ends at the second server of the name. `visit` is called once for every line taken from the text: a test counts the work with it. */
export function hermesRecord(text: string, visit: () => void = () => undefined): HermesReading {
  const lines = linesOf(text, visit)
  let unknownForm = false
  // One line may be taken and handed back: the one that ends an entry.
  let held: Line | null = null
  const next = (): Line | null => {
    const line = held ?? lines.next().value ?? null
    held = null
    if (line?.foreign) unknownForm = true
    return line
  }
  let before: 'mark' | 'root' | '' = 'mark'
  let inServers = false
  let sawServers = false
  let underOpenKey = false
  let childIndent = -1
  let found: HermesEntry | null = null
  for (let line = next(); line; line = next()) {
    if (before) {
      // The mark that opens the one document; a later one starts a document this reader does not follow.
      const mark: boolean = before === 'mark' && line.indent === 0 && line.text === '---'
      before = mark ? 'root' : ''
      if (mark) continue
      // A root that is indented as a whole has no line at the left margin to read it by.
      if (line.indent > 0 || line.tab) return { state: 'unreadable' }
    }
    if (line.tab) {
      if (inServers) unknownForm = true
      continue
    }
    if (line.indent === 0) {
      // The items of another key's list, at the margin: nothing of the servers.
      if (underOpenKey && MARGIN_ITEM.test(line.text)) continue
      const says = marginLine(line.text)
      inServers = says === 'block'
      underOpenKey = says === 'open'
      childIndent = -1
      // The key twice: which of the two Hermes takes is not Mentat's to guess.
      const servers = says === 'block' || says === 'none'
      if (says === 'unknown' || (servers && sawServers)) unknownForm = true
      sawServers = sawServers || servers
      continue
    }
    if (!inServers) continue
    if (childIndent < 0) childIndent = line.indent
    if (line.indent > childIndent) continue
    const server = SERVER.exec(line.text)
    if (line.indent < childIndent || ODD.test(line.text) || ESCAPED_KEY.test(line.text) || (!server && SERVER_LIKE.test(line.text))) unknownForm = true
    if (!server) continue
    // The same name twice: which one Hermes takes is not Mentat's to guess, and nothing more is read.
    if (found) return { state: 'unreadable' }
    // The entry's lines are the deeper ones that follow; the first that is no deeper is handed back.
    const own: Line[] = []
    for (let deeper = next(); deeper; deeper = next()) {
      if (deeper.indent <= childIndent) {
        held = deeper
        break
      }
      if (deeper.tab) unknownForm = true
      own.push(deeper)
    }
    const entry = entryOf(server[1] ?? '', own)
    if (entry) found = entry
    else unknownForm = true
  }
  if (unknownForm) return { state: 'unreadable' }
  return found ? { state: 'present', entry: found } : { state: 'absent' }
}

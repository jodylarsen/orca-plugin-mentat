/**
 * The allow rule for `review_work` in Codex's `config.toml` (`agent-plugin-allow-rule.ts`): finding
 * it, adding it and taking it out, by line and without a TOML parser (this plugin has no
 * dependencies). A broken `config.toml` stops every Codex session, so this reads enough of TOML to
 * know what each line is, and refuses whatever it does not follow:
 *
 * - `scanToml` knows a table header and a key from text inside a string that runs over lines
 *   (`"""`, `'''`), inside a list or inline table that runs over lines, and inside a comment. A
 *   file whose strings or brackets do not end, or with a key it cannot read, is `unreadable`.
 * - The rule is `present` only as Mentat writes it: the table's header, `approval_mode = "approve"`
 *   on the next line, and no other key in that table.
 * - Anything else that defines a table or a value on the way from the plugin to the tool is
 *   `foreign`: an inline table, a dotted key, an array of tables, another spelling of the header, a
 *   table under the tool's. A table at the end of such a file can be one Codex refuses to load
 *   ("cannot extend value of type inline table with a dotted key", Codex 0.180.0).
 * - `codexEditProblem` proves a change before it is written: the result reads as wanted, and every
 *   line but the rule's is byte for byte the line it was, with the meaning it had.
 *
 * Pure.
 */

export const CODEX_RULE_TABLE = '[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]'
export const CODEX_RULE_LINE = 'approval_mode = "approve"'

/** The rule's table as a path of keys. */
const TARGET = ['plugins', 'mentat@mentat', 'mcp_servers', 'mentat', 'tools', 'review_work'] as const
const PLUGIN_DEPTH = 2

/**
 * `foreign`: the file says something else about the tool, or says it in a form that is not the
 * one Mentat writes. `unreadable`: it cannot be told whether the rule is there. Neither is ever
 * changed.
 */
export type RuleState = 'present' | 'absent' | 'foreign' | 'unreadable'

export interface RuleReading {
  state: RuleState
  /** Why it is foreign or unreadable. */
  reason?: string
  /** Foreign because the rule's own table holds another setting: the owner's choice, not a form to explain. */
  ownSetting?: boolean
  /** Codex: the plugin has its table `[plugins."mentat@mentat"]`, which a table for the rule can stand behind. */
  hasPluginTable?: boolean
}

// ---------------------------------------------------------------------------
// What each line is
// ---------------------------------------------------------------------------

/** `more`: the rest of a value that began on an earlier line (a string, a list, an inline table). */
export type TomlLineKind = 'blank' | 'comment' | 'header' | 'key' | 'more'

export interface TomlLine {
  kind: TomlLineKind
  /** The line with its line end, exactly as in the file. */
  raw: string
  /** A header's table, or a key's dotted path, as unquoted keys. */
  path?: string[]
  /** A header of the `[[array]]` kind. */
  array?: boolean
}

class Unreadable extends Error {}

const BARE_KEY = /^[A-Za-z0-9_-]+/

/** One key at `pos`: bare, `"basic"` or `'literal'`. */
function readKey(text: string, pos: number): { key: string; end: number } {
  const quote = text[pos]
  if (quote === "'") {
    const end = text.indexOf("'", pos + 1)
    if (end < 0) throw new Unreadable('a quoted key does not end')
    return { key: text.slice(pos + 1, end), end: end + 1 }
  }
  if (quote === '"') {
    let end = pos + 1
    while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
    if (end >= text.length) throw new Unreadable('a quoted key does not end')
    try {
      // TOML's escapes in a key are JSON's but for a few rare ones; what JSON cannot read is not guessed at.
      return { key: JSON.parse(text.slice(pos, end + 1)) as string, end: end + 1 }
    } catch {
      throw new Unreadable('a quoted key has an escape Mentat does not read')
    }
  }
  const bare = BARE_KEY.exec(text.slice(pos))
  if (!bare) throw new Unreadable('a key is missing or has a character Mentat does not read')
  return { key: bare[0], end: pos + bare[0].length }
}

const skipSpace = (text: string, pos: number): number => {
  while (text[pos] === ' ' || text[pos] === '\t') pos += 1
  return pos
}

/** A dotted path of keys from `pos`. */
function readPath(text: string, pos: number): { path: string[]; end: number } {
  const keys: string[] = []
  for (;;) {
    const { key, end } = readKey(text, skipSpace(text, pos))
    keys.push(key)
    pos = skipSpace(text, end)
    if (text[pos] !== '.') return { path: keys, end: pos }
    pos += 1
  }
}

/** What is still open at the end of a line: a multi-line string, and how many lists and inline tables. */
interface Open {
  quote: '' | '"""' | "'''"
  depth: number
}

/** Walks a value, or the rest of one, to the end of the line. */
function readValue(text: string, pos: number, open: Open): void {
  while (pos < text.length) {
    if (open.quote) {
      if (open.quote === '"""' && text[pos] === '\\') {
        pos += 2
        continue
      }
      if (!text.startsWith(open.quote, pos)) {
        pos += 1
        continue
      }
      // Up to two quotes may stand before the three that close: they are the string's last characters.
      pos += 3
      while (text[pos] === open.quote[0]) pos += 1
      open.quote = ''
      continue
    }
    const ch = text[pos]
    if (ch === '#') return
    if (ch === '"' || ch === "'") {
      const triple = ch.repeat(3)
      if (text.startsWith(triple, pos)) {
        open.quote = triple as Open['quote']
        pos += 3
        continue
      }
      pos += 1
      while (pos < text.length && text[pos] !== ch) pos += ch === '"' && text[pos] === '\\' ? 2 : 1
      if (pos >= text.length) throw new Unreadable('a string does not end on its line')
      pos += 1
      continue
    }
    if (ch === '[' || ch === '{') open.depth += 1
    if (ch === ']' || ch === '}') {
      open.depth -= 1
      if (open.depth < 0) throw new Unreadable('a bracket closes that was not opened')
    }
    pos += 1
  }
}

/** The file's lines with their line ends, so that joined they are the file. */
const rawLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/** What each line of a `config.toml` is. Throws `Unreadable` for a file this does not follow. */
function scan(text: string): TomlLine[] {
  const open: Open = { quote: '', depth: 0 }
  const lines = rawLines(text).map((raw, index): TomlLine => {
    const content = (index === 0 ? raw.replace(/^\uFEFF/, '') : raw).replace(/\r?\n$/, '')
    if (open.quote || open.depth > 0) {
      readValue(content, 0, open)
      return { kind: 'more', raw }
    }
    const start = skipSpace(content, 0)
    if (start >= content.length) return { kind: 'blank', raw }
    if (content[start] === '#') return { kind: 'comment', raw }
    if (content[start] === '[') {
      const array = content[start + 1] === '['
      const { path, end } = readPath(content, start + (array ? 2 : 1))
      const close = array ? ']]' : ']'
      const rest = content.slice(end + close.length).trim()
      if (!content.startsWith(close, end) || (rest && !rest.startsWith('#'))) throw new Unreadable('a table header is not closed')
      return { kind: 'header', raw, path, array }
    }
    const { path, end } = readPath(content, start)
    if (content[end] !== '=') throw new Unreadable('a key has no value')
    readValue(content, end + 1, open)
    return { kind: 'key', raw, path }
  })
  if (open.quote || open.depth > 0) throw new Unreadable('a string or a list does not end')
  return lines
}

/** What each line is, or why the file cannot be followed. */
export function scanToml(text: string): { lines: TomlLine[] } | { problem: string } {
  try {
    return { lines: scan(text) }
  } catch (err: unknown) {
    if (err instanceof Unreadable) return { problem: err.message }
    throw err
  }
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

/** How many keys of `path`, from its start, are the keys of the way to the tool. */
const onTheWay = (path: readonly string[]): number => {
  let same = 0
  while (same < path.length && same < TARGET.length && path[same] === TARGET[same]) same += 1
  return same
}
const isTarget = (path: readonly string[]): boolean => path.length === TARGET.length && onTheWay(path) === TARGET.length

interface CodexLook extends RuleReading {
  lines: TomlLine[]
  /** The line of the rule's header; -1 when the rule is not there as Mentat writes it. */
  at: number
}

const OTHER_FORM = 'sets up the plugin\'s MCP server or its tools in a form Mentat does not write a table behind (an inline table, a dotted key, another spelling)'

function lookAtCodex(text: string): CodexLook {
  const scanned = scanToml(text)
  if ('problem' in scanned) return { state: 'unreadable', reason: `is not a file Mentat can change: it cannot read it line by line (${scanned.problem})`, lines: [], at: -1 }
  const { lines } = scanned
  let table: string[] = []
  let inRule = false
  let at = -1
  let count = 0
  let keysInRule = 0
  let hasPluginTable = false
  let otherForm = false
  lines.forEach((line, index) => {
    if (line.kind === 'header') {
      table = line.path ?? []
      const way = onTheWay(table)
      inRule = isTarget(table)
      if (!line.array && table.length === PLUGIN_DEPTH && way === PLUGIN_DEPTH) hasPluginTable = true
      if (inRule && !line.array && line.raw.trim() === CODEX_RULE_TABLE) {
        count += 1
        at = index
      } else if (way === TARGET.length || (line.array && way === table.length && way > 0)) otherForm = true // the tool's table in another spelling, a table under it, or an array of tables on the way
      return
    }
    if (line.kind === 'more' && inRule) keysInRule += 1
    if (line.kind !== 'key') return
    if (inRule) {
      keysInRule += 1
      return
    }
    // A key that makes, by its dots or by its value, a table or a value on the way to the tool.
    const full = [...table, ...(line.path ?? [])]
    if (onTheWay(full) > table.length) otherForm = true
  })
  if (otherForm) return { state: 'foreign', reason: OTHER_FORM, lines, at: -1, hasPluginTable }
  if (count > 0 && (count > 1 || keysInRule !== 1 || lines[at + 1]?.kind !== 'key' || lines[at + 1].raw.trim() !== CODEX_RULE_LINE)) {
    return { state: 'foreign', reason: 'has another setting for review_work of the plugin than the one Mentat writes', ownSetting: true, lines, at: -1, hasPluginTable }
  }
  return { state: count ? 'present' : 'absent', lines, at, hasPluginTable }
}

export function codexRule(text: string): RuleReading {
  const { state, reason, ownSetting, hasPluginTable } = lookAtCodex(text)
  return { state, ...(reason ? { reason } : {}), ...(ownSetting ? { ownSetting } : {}), ...(hasPluginTable ? { hasPluginTable } : {}) }
}

const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n')
/** The file with a line end after its last line. */
const closed = (text: string): string => (text === '' || text.endsWith('\n') ? text : text + eolOf(text))

/** The file with the rule's table at its end, in the file's own line ends. Every other byte stays. */
export function addCodexRule(text: string): string {
  const eol = eolOf(text)
  return `${closed(text)}${eol}${CODEX_RULE_TABLE}${eol}${CODEX_RULE_LINE}${eol}`
}

/** The lines of the rule Mentat wrote: its two, and the empty line before them. Empty when it is not there. */
function ruleLines(look: CodexLook): number[] {
  if (look.state !== 'present') return []
  return look.at > 0 && look.lines[look.at - 1].kind === 'blank' ? [look.at - 1, look.at, look.at + 1] : [look.at, look.at + 1]
}

/** The file without the rule Mentat wrote. Whole lines go, with their line ends. */
export function dropCodexRule(text: string): string {
  const look = lookAtCodex(text)
  const gone = ruleLines(look)
  return gone.length ? look.lines.filter((_line, index) => !gone.includes(index)).map((line) => line.raw).join('') : text
}

/**
 * The proof before a write: `after` reads as `want`, and but for the rule's lines it is `before`,
 * line for line and byte for byte (with a line end after the last line where the rule was added
 * behind it), each line being what it was. Returns '' or what does not hold.
 */
export function codexEditProblem(before: string, after: string, want: 'present' | 'absent'): string {
  const then = lookAtCodex(want === 'present' ? closed(before) : before)
  const now = lookAtCodex(after)
  if (then.state !== (want === 'present' ? 'absent' : 'present')) return `the file read as ${then.state} before the change`
  if (now.state !== want) return `the result would read as ${now.state}`
  if (want === 'present' && !now.hasPluginTable) return 'the result has no table of the plugin'
  const without = (look: CodexLook): TomlLine[] => {
    const gone = ruleLines(look)
    return look.lines.filter((_line, index) => !gone.includes(index))
  }
  const [kept, original] = want === 'present' ? [without(now), then.lines] : [now.lines, without(then)]
  if (kept.length !== original.length) return 'the number of other lines would change'
  const changed = kept.findIndex((line, index) => line.raw !== original[index].raw || line.kind !== original[index].kind)
  return changed < 0 ? '' : `line ${changed + 1} would not stay as it is`
}

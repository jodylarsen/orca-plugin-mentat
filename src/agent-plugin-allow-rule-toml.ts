/**
 * The allow rule for `review_work` in Codex's `config.toml` (`agent-plugin-allow-rule.ts`): finding
 * it, adding it and taking it out, by line and without a TOML parser (this plugin has no
 * dependencies). A broken `config.toml` stops every Codex session, so this reads enough of TOML to
 * know what each line is, and refuses whatever it does not follow:
 *
 * - `scanToml` knows a table header and a key from text inside a string that runs over lines
 *   (`"""`, `'''`), inside a list or inline table that runs over lines, and inside a comment. A
 *   file whose strings or brackets do not end, or with a key it cannot read, is `unreadable`.
 * - The rule is `present` as Mentat writes it, with or without comments on and between its lines:
 *   the table's header, the one key `approval_mode = "approve"`, and no other key in that table.
 *   Another value or another key there is the owner's own setting (`foreign`).
 * - `off` says that the file switches the plugin's MCP server or the tool off: the approval then
 *   allows nothing.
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
  /** Codex: what the file switches off, so that the approval allows nothing: the plugin's MCP server (`enabled = false`), or the tool (`disabled_tools`, or an `enabled_tools` without it). */
  off?: 'server' | 'tool'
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
  /** A header as written, without indentation and comment. A key's value on this line, or the rest of one, without a comment. */
  text?: string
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

/** Walks a value, or the rest of one, to the end of the line. Returns where its comment begins, or the line's length. */
function readValue(text: string, pos: number, open: Open): number {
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
    if (ch === '#') return pos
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
  return text.length
}

/** The file's lines with their line ends, so that joined they are the file. */
const rawLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

/** What each line of a `config.toml` is. Throws `Unreadable` for a file this does not follow. */
function scan(text: string): TomlLine[] {
  // TOML ends a line at LF and CRLF only: with a CR alone, what looks like one line here may be several to another reader.
  if (/\r(?!\n)/.test(text)) throw new Unreadable('a line ends with a CR alone, which TOML does not allow')
  const open: Open = { quote: '', depth: 0 }
  const lines = rawLines(text).map((raw, index): TomlLine => {
    const content = (index === 0 ? raw.replace(/^\uFEFF/, '') : raw).replace(/\r?\n$/, '')
    if (open.quote || open.depth > 0) {
      return { kind: 'more', raw, text: content.slice(0, readValue(content, 0, open)) }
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
      return { kind: 'header', raw, path, array, text: content.slice(start, end + close.length) }
    }
    const { path, end } = readPath(content, start)
    if (content[end] !== '=') throw new Unreadable('a key has no value')
    return { kind: 'key', raw, path, text: content.slice(end + 1, readValue(content, end + 1, open)).trim() }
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
  /** The lines of the rule Mentat writes, from its header to its key; empty when it is not there in that form. */
  rule: number[]
}

const OTHER_FORM = 'sets up the plugin\'s MCP server or its tools in a form Mentat does not write a table behind (an inline table, a dotted key, another spelling)'
const SERVER = TARGET.slice(0, 4)
const sameKeys = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((key, index) => key === b[index])
/** A value that is the one string, quoted either way. */
const isString = (value: string | undefined, wanted: string): boolean => value === `"${wanted}"` || value === `'${wanted}'`
const TOOL = TARGET[TARGET.length - 1]
const TOOL_LIST = "has a list of the plugin's tools (enabled_tools or disabled_tools) in a form Mentat does not read with certainty"

/**
 * The names in a list of strings as Codex decodes them, or null for anything this does not decode
 * with certainty: a string over lines, an escape JSON does not have, what is not a string.
 */
function toolNames(value: string): string[] | null {
  const names: string[] = []
  // By position: a pattern run on the rest of the text at every name would copy that rest each time.
  const blanksFrom = (from: number): number => {
    let at = from
    while (at < value.length && /\s/.test(value[at])) at += 1
    return at
  }
  let pos = blanksFrom(0)
  if (value[pos] !== '[') return null
  pos += 1
  for (;;) {
    pos = blanksFrom(pos)
    if (value[pos] === ']') return value.slice(pos + 1).trim() ? null : names
    const quote = value[pos]
    if ((quote !== '"' && quote !== "'") || value.startsWith(quote.repeat(3), pos)) return null
    let end = pos + 1
    while (end < value.length && value[end] !== quote && value[end] !== '\n') end += quote === '"' && value[end] === '\\' ? 2 : 1
    if (value[end] !== quote) return null
    try {
      names.push(quote === '"' ? (JSON.parse(value.slice(pos, end + 1)) as string) : value.slice(pos + 1, end))
    } catch {
      return null
    }
    pos = blanksFrom(end + 1)
    if (value[pos] === ',') pos += 1
    else if (value[pos] !== ']') return null
  }
}

function lookAtCodex(text: string): CodexLook {
  const scanned = scanToml(text)
  if ('problem' in scanned) return { state: 'unreadable', reason: `is not a file Mentat can change: it cannot read it line by line (${scanned.problem})`, lines: [], rule: [] }
  const { lines } = scanned
  let table: string[] = []
  let inRule = false
  let inServer = false
  /** The list of tools a key of the server's table began, while its value runs on. */
  let toolList: 'enabled_tools' | 'disabled_tools' | '' = ''
  let enabledTools: string | null = null
  let disabledTools: string | null = null
  let serverOff = false
  let header = -1
  let key = -1
  let count = 0
  let keysInRule = 0
  let hasPluginTable = false
  let otherForm = false
  lines.forEach((line, index) => {
    if (line.kind === 'header') {
      table = line.path ?? []
      const way = onTheWay(table)
      inRule = isTarget(table)
      inServer = !line.array && sameKeys(table, SERVER)
      toolList = ''
      if (!line.array && table.length === PLUGIN_DEPTH && way === PLUGIN_DEPTH) hasPluginTable = true
      if (inRule && !line.array && line.text === CODEX_RULE_TABLE) {
        count += 1
        header = index
      } else if (way === TARGET.length || (line.array && way === table.length && way > 0)) otherForm = true // the tool's table in another spelling, a table under it, or an array of tables on the way
      return
    }
    if (line.kind === 'more') {
      if (inRule) keysInRule += 1
      if (toolList === 'enabled_tools') enabledTools = `${enabledTools ?? ''}\n${line.text ?? ''}`
      if (toolList === 'disabled_tools') disabledTools = `${disabledTools ?? ''}\n${line.text ?? ''}`
      return
    }
    if (line.kind !== 'key') return
    toolList = ''
    const name = line.path ?? []
    if (inRule) {
      keysInRule += 1
      if (name.length === 1 && name[0] === 'approval_mode' && isString(line.text, 'approve')) key = index
      return
    }
    // A key that makes, by its dots or by its value, a table or a value on the way to the tool.
    if (onTheWay([...table, ...name]) > table.length) otherForm = true
    if (!inServer || name.length !== 1) return
    if (name[0] === 'enabled' && line.text === 'false') serverOff = true
    if (name[0] === 'enabled_tools' || name[0] === 'disabled_tools') {
      toolList = name[0]
      if (toolList === 'enabled_tools') enabledTools = line.text ?? ''
      else disabledTools = line.text ?? ''
    }
  })
  const enabled = enabledTools === null ? undefined : toolNames(enabledTools)
  const disabled = disabledTools === null ? [] : toolNames(disabledTools)
  // Whether the tool is switched off cannot be told: the file is not changed and nothing is said either way.
  if (enabled === null || disabled === null) return { state: 'foreign', reason: TOOL_LIST, lines, rule: [], hasPluginTable }
  const toolOff = disabled.includes(TOOL) || (enabled !== undefined && !enabled.includes(TOOL))
  const off = serverOff ? { off: 'server' as const } : toolOff ? { off: 'tool' as const } : {}
  if (otherForm) return { state: 'foreign', reason: OTHER_FORM, lines, rule: [], hasPluginTable, ...off }
  if (count > 0 && (count > 1 || keysInRule !== 1 || key < header)) {
    return { state: 'foreign', reason: 'has another setting for review_work of the plugin than the one Mentat writes', ownSetting: true, lines, rule: [], hasPluginTable, ...off }
  }
  // The header, what stands between it and the key (comments, empty lines), and the key.
  const rule = count ? Array.from({ length: key - header + 1 }, (_unused, step) => header + step) : []
  return { state: count ? 'present' : 'absent', lines, rule, hasPluginTable, ...off }
}

export function codexRule(text: string): RuleReading {
  const { state, reason, ownSetting, hasPluginTable, off } = lookAtCodex(text)
  return { state, ...(reason ? { reason } : {}), ...(ownSetting ? { ownSetting } : {}), ...(hasPluginTable ? { hasPluginTable } : {}), ...(off ? { off } : {}) }
}

const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n')
/** The file with a line end after its last line. */
const closed = (text: string): string => (text === '' || text.endsWith('\n') ? text : text + eolOf(text))

/** The file with the rule's table at its end, in the file's own line ends. Every other byte stays. */
export function addCodexRule(text: string): string {
  const eol = eolOf(text)
  return `${closed(text)}${eol}${CODEX_RULE_TABLE}${eol}${CODEX_RULE_LINE}${eol}`
}

/** The lines to take out: the rule's, from header to key, and the empty line before them. Empty when it is not there. */
function ruleLines(look: CodexLook): number[] {
  if (look.state !== 'present') return []
  const first = look.rule[0]
  return first > 0 && look.lines[first - 1].kind === 'blank' ? [first - 1, ...look.rule] : look.rule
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

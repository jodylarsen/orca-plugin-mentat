/**
 * Whether the Mentat plugin is still in an agent tool, read from the tool's own local record and
 * never by running the tool: an owner who took the plugin out with the tool's own command must not
 * get it back at the next start (`agent-plugins.ts` asks before every refresh).
 *
 * Where each record is and what it looks like was found out in throwaway configurations
 * (`docs/agent-plugins.md`):
 *   Claude Code   `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json`, key
 *                 `plugins["mentat@mentat"]` (a list; it stays there while the plugin is disabled)
 *   Codex         `<CODEX_HOME or ~/.codex>/config.toml`, table `[plugins."mentat@mentat"]` with
 *                 `enabled = true` or `false`
 *   Antigravity   the folder `~/.gemini/config/plugins/mentat` (it stays while disabled)
 *   Qwen Code     `<QWEN_HOME or ~/.qwen>/extensions/mentat/.qwen-extension-install.json`; switched
 *                 off is an entry that starts with `!` under `mentat.overrides` in
 *                 `extensions/extension-enablement.json`
 *   Hermes        `<HERMES_HOME or ~/.hermes>/config.yaml`, the key `mentat` under `mcp_servers`
 *                 (Hermes has no plugin record: the MCP server's entry is what Mentat sets there)
 *
 * The parsers are pure; `readToolRecord` reads one bounded file or looks at one folder.
 */
import { readRegularFile } from './agent-plugin-bounded-read'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { blankEnds, hermesRecord, type HermesEntry } from './agent-plugin-hermes-record'

export type { HermesEntry } from './agent-plugin-hermes-record'

export type ToolRecordAgent = 'claude' | 'codex' | 'antigravity' | 'qwen-code' | 'hermes'

/**
 * `disabled`: there, and switched off in the tool, where a refresh would switch it on again
 * (Codex and Qwen Code). `unreadable`: the record could not be read, so nothing is known.
 */
export type ToolRecordState = 'present' | 'absent' | 'disabled' | 'unreadable'

export interface ToolRecord {
  state: ToolRecordState
  /** The file or folder that was looked at; '' when it could not be worked out. */
  path: string
  /** Why it is unreadable. */
  reason?: string
  /** Qwen Code: the MCP server `mentat` of the installed extension as its `qwen-extension.json` has it (`canonicalJson`); none when it has no such server. */
  server?: string
  /** Qwen Code: why that server could not be read. */
  serverProblem?: string
  /** Qwen Code: that manifest has a server under another name too, which is not Mentat's. */
  otherServers?: true
  /** Qwen Code, `unreadable`: something has the extension's name and no install record. Not a record that could not be read: it is known not to be an install Mentat made. Cursor: what has the plugin folder's name is no folder (a link, a file). */
  noRecord?: true
  /** Qwen Code: where the extension was installed from, and the kind of install (`local` for a folder), as its install record says. */
  source?: string
  kind?: string
  /** Hermes: what the server's entry holds. */
  entry?: HermesEntry
}

const PLUGIN_ID = 'mentat@mentat'
/** Larger than any record seen; a larger file is not read. */
export const MAX_RECORD_BYTES = 4 * 1024 * 1024

/** Claude Code's `installed_plugins.json`. Throws when it is not that file. */
export function claudeRecordState(text: string): 'present' | 'absent' {
  const parsed: unknown = JSON.parse(text)
  const plugins = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).plugins : undefined
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) throw new Error('it has no "plugins" object')
  const entry = Object.hasOwn(plugins, PLUGIN_ID) ? (plugins as Record<string, unknown>)[PLUGIN_ID] : undefined
  return Array.isArray(entry) ? (entry.length ? 'present' : 'absent') : entry ? 'present' : 'absent'
}

/** TOML's white space is the space and the tab, and nothing else: no `trim()` and no `\s` in this reader, which in JavaScript also take U+00A0 and other Unicode spaces. */
const T = '[ \\t]'
/** A Unicode space that is none in TOML. */
const ODD_SPACE = /[^\S \t]/
/**
 * Whether a line of the plugin's table has such a space where TOML reads structure: outside a
 * string and before a comment. In a string or a comment it is a character like any other. One scan,
 * by position; a string that does not end on the line is read to the line's end.
 */
function oddSpaceInStructure(line: string): boolean {
  let quote = ''
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at]
    if (quote) {
      if (char === '\\' && quote === '"') at += 1
      else if (char === quote) quote = ''
      continue
    }
    if (char === '#') return false
    if (char === '"' || char === "'") quote = char
    else if (ODD_SPACE.test(char)) return true
  }
  return false
}
/** A TOML key as Codex writes it, or quoted either way. */
const word = (name: string): string => `(?:${name}|"${name}"|'${name}')`
const KEY = `(?:"${PLUGIN_ID}"|'${PLUGIN_ID}')`
const PLUGINS = word('plugins')
const ENABLED = word('enabled')
const TABLE = new RegExp(`^\\[${T}*${PLUGINS}${T}*\\.${T}*${KEY}${T}*\\]$`)
/**
 * A table under the plugin's own, such as the one Mentat writes for a tool of the plugin's MCP server
 * (`agent-plugin-allow-rule.ts`). A known form that says nothing of the plugin itself: Codex does
 * not load a plugin for it, and `codex plugin remove` takes it out with the plugin's table.
 */
const UNDER_TABLE = new RegExp(`^\\[${T}*${PLUGINS}${T}*\\.${T}*${KEY}${T}*\\.[^\\]]+\\]$`)
/** One part of a hook's key in the given quotes: no colon, which ends a part, and no control character, which TOML refuses. A backslash in double quotes would be an escape, and Mentat reads none. */
const HOOK_PART = (quote: string): string => `[^${quote}:\\x00-\\x1f\\x7f${quote === '"' ? '\\\\' : ''}]+`
const HOOK_KEY = (quote: string): string => `${quote}${PLUGIN_ID}:${HOOK_PART(quote)}:${HOOK_PART(quote)}:\\d+:\\d+${quote}`
/**
 * The trust Codex records for a hook of the plugin, `[hooks.state."mentat@mentat:<file>:<event>:<n>:<n>"]`.
 * A known form that says nothing of the plugin itself: the plugin's own table does, and only it.
 */
const HOOK_TRUST_TABLE = new RegExp(`^\\[${T}*${word('hooks')}${T}*\\.${T}*${word('state')}${T}*\\.${T}*(?:${HOOK_KEY('"')}|${HOOK_KEY("'")})${T}*\\]$`)
const PLUGINS_TABLE = new RegExp(`^\\[${T}*${PLUGINS}${T}*\\]$`)
const IN_PLUGINS = new RegExp(`^${KEY}${T}*[.=]`)
const AT_ROOT = new RegExp(`^${PLUGINS}${T}*\\.${T}*${KEY}${T}*[.=]`)
const OFF_LINE = new RegExp(`^${ENABLED}${T}*=${T}*false\\b`)
const OFF_INLINE = new RegExp(`(^|[ \\t{,.])${ENABLED}${T}*=${T}*false\\b`)
/** The plugin's id as a whole word: `mentat@mentat-old` is another plugin. */
const NAMED = new RegExp(`(?<![\\w@-])${PLUGIN_ID}(?![\\w@.-])`)

/**
 * Codex's `config.toml`, read by line: the table `[plugins."mentat@mentat"]` (as Codex writes it),
 * or the same as a dotted key or an inline table. `enabled = false` in it means disabled; a table
 * under it (`[plugins."mentat@mentat".mcp_servers…]`) says nothing either way. A file
 * that names the plugin outside a comment line in any other form is `unreadable`, never `absent`:
 * this is no TOML parser, and what it does not understand must not read as "the owner removed it".
 */
export function codexRecordState(text: string): 'present' | 'absent' | 'disabled' | 'unreadable' {
  let table = ''
  let present = false
  let off = false
  let unknownForm = false
  // TOML ends a line at LF and CRLF only: a CR alone is no line end and no character of a line, so where Codex's lines are is not told.
  if (/\r(?!\n)/.test(text)) return 'unreadable'
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = blankEnds(raw)
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      // The header ends at its bracket; a comment may follow at once.
      table = blankEnds(line.replace(/\][ \t]*#.*$/, ']'))
      if (TABLE.test(table)) present = true
      else if (!UNDER_TABLE.test(table) && !HOOK_TRUST_TABLE.test(table) && NAMED.test(line)) unknownForm = true
      continue
    }
    const mine = TABLE.test(table)
    const named = (PLUGINS_TABLE.test(table) && IN_PLUGINS.test(line)) || (table === '' && AT_ROOT.test(line))
    if (named) present = true
    else if (NAMED.test(line)) unknownForm = true
    // In every form that is followed: the line of the table, the dotted key and the inline table.
    if ((mine || named) && oddSpaceInStructure(line)) unknownForm = true
    if ((mine && OFF_LINE.test(line)) || (named && OFF_INLINE.test(line))) off = true
  }
  if (unknownForm) return 'unreadable'
  return !present ? 'absent' : off ? 'disabled' : 'present'
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const NAME = 'mentat'

/**
 * Where Qwen Code's install record says the extension came from, and the kind of install. Throws
 * when the record has not the fields Qwen Code writes (`source` and `type`, both text): what
 * Mentat cannot place is not taken for an extension it knows.
 */
export function qwenRecordOrigin(record: string): { source: string; kind: string } {
  const parsed: unknown = JSON.parse(record)
  if (!isObject(parsed) || typeof parsed.source !== 'string' || !parsed.source || typeof parsed.type !== 'string' || !parsed.type) throw new Error('the install record has not the "source" and "type" Qwen Code writes')
  return { source: parsed.source, kind: parsed.type }
}

/**
 * Qwen Code's install record of the extension, and its `extension-enablement.json` (null when
 * there is none). `qwen extensions disable mentat` puts `"!<folder>/*"` into `mentat.overrides`;
 * an install after an uninstall switches the extension on again. Throws when either is not that file.
 */
export function qwenRecordState(record: string, enablement: string | null): 'present' | 'disabled' {
  qwenRecordOrigin(record)
  if (enablement === null) return 'present'
  const parsed: unknown = JSON.parse(enablement)
  if (!isObject(parsed)) throw new Error('extension-enablement.json is not an object')
  if (!Object.hasOwn(parsed, NAME)) return 'present'
  const entry = parsed[NAME]
  const overrides = isObject(entry) ? (entry.overrides ?? []) : null
  if (!Array.isArray(overrides) || overrides.some((rule) => typeof rule !== 'string')) throw new Error(`extension-enablement.json has "${NAME}" in a form Mentat does not know`)
  return overrides.some((rule: string) => rule.startsWith('!')) ? 'disabled' : 'present'
}

/** Hermes' `config.yaml`: whether the server `mentat` is under `mcp_servers` (`agent-plugin-hermes-record.ts`). */
export const hermesRecordState = (text: string): 'present' | 'absent' | 'unreadable' => hermesRecord(text).state

export interface ToolRecordPlace {
  /** The environment the agent tools run in: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `QWEN_HOME` and `HERMES_HOME` move their configuration. */
  env: Record<string, string | undefined>
  home: string
  pathApi?: Pick<typeof path, 'join' | 'isAbsolute'>
}

/** The variable that moves a tool's configuration folder, and the folder under home without it. Antigravity has none. */
const CONFIG_HOME: Record<Exclude<ToolRecordAgent, 'antigravity'>, { variable: string; folder: string; record: readonly string[] }> = {
  claude: { variable: 'CLAUDE_CONFIG_DIR', folder: '.claude', record: ['plugins', 'installed_plugins.json'] },
  codex: { variable: 'CODEX_HOME', folder: '.codex', record: ['config.toml'] },
  'qwen-code': { variable: 'QWEN_HOME', folder: '.qwen', record: ['extensions', NAME, '.qwen-extension-install.json'] },
  hermes: { variable: 'HERMES_HOME', folder: '.hermes', record: ['config.yaml'] }
}

/** The configuration folder of a tool that has one of its own; '' when the environment names a folder that is not absolute. */
export function toolConfigHome(id: Exclude<ToolRecordAgent, 'antigravity'>, place: ToolRecordPlace): string {
  const p = place.pathApi ?? path
  const moved = place.env[CONFIG_HOME[id].variable]
  if (moved && !p.isAbsolute(moved)) return ''
  return moved || p.join(place.home, CONFIG_HOME[id].folder)
}

/** What to say when `toolConfigHome` is ''. */
export const configHomeProblem = (id: Exclude<ToolRecordAgent, 'antigravity'>): string => `${CONFIG_HOME[id].variable} is not an absolute path`

/** Where the record of an agent tool is; '' when the environment names a folder that is not absolute. */
export function toolRecordPath(id: ToolRecordAgent, place: ToolRecordPlace): string {
  const p = place.pathApi ?? path
  if (id === 'antigravity') return p.join(place.home, '.gemini', 'config', 'plugins', 'mentat')
  const dir = toolConfigHome(id, place)
  return dir ? p.join(dir, ...CONFIG_HOME[id].record) : ''
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '')

/** The text of a regular file of bounded size, null when there is none. Throws for anything else. One open, judged and read through its descriptor (`readRegularFile`). */
function boundedText(file: string): string | null {
  try {
    // Through a link, as before: a configuration kept elsewhere and linked into place is the tool's own. Only read here, never written.
    return readRegularFile(file, MAX_RECORD_BYTES, { follow: true }).toString('utf8')
  } catch (err: unknown) {
    if (isMissing(err)) return null
    throw err
  }
}

/** JSON with every object's keys in order, so that two values are equal exactly when their texts are. */
export function canonicalJson(value: unknown): string {
  const ordered = (item: unknown): unknown =>
    Array.isArray(item) ? item.map(ordered) : isObject(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, ordered(item[key])])) : item
  return JSON.stringify(ordered(value))
}

/**
 * The MCP server `mentat` of the installed extension, from `qwen-extension.json` in its folder, as
 * `canonicalJson`: Qwen Code 0.35.0 puts the servers of the installed folder's `.mcp.json` there at
 * the install, every key as it is, and reads them from there, not from the copied `.mcp.json` (seen
 * by hand). No file or no such server: none. A file that cannot be read is a problem, never "no server".
 */
function qwenServer(folder: string): Pick<ToolRecord, 'server' | 'serverProblem' | 'otherServers'> {
  try {
    const text = boundedText(path.join(folder, 'qwen-extension.json'))
    if (text === null) return {}
    const parsed: unknown = JSON.parse(text)
    if (!isObject(parsed) || (parsed.mcpServers !== undefined && !isObject(parsed.mcpServers))) throw new Error('it is not the object Qwen Code writes')
    const servers = isObject(parsed.mcpServers) ? parsed.mcpServers : {}
    const others = Object.keys(servers).some((name) => name !== NAME) ? { otherServers: true as const } : {}
    return servers[NAME] === undefined ? others : { server: canonicalJson(servers[NAME]), ...others }
  } catch (err: unknown) {
    return { serverProblem: `qwen-extension.json cannot be read (${reasonOf(err)})` }
  }
}

function stateOf(id: Exclude<ToolRecordAgent, 'antigravity'>, file: string, text: string): ToolRecord {
  if (id === 'hermes') {
    const read = hermesRecord(text)
    return read.state === 'unreadable' ? { state: 'unreadable', path: file, reason: 'it has mcp_servers or the server mentat in a form Mentat does not know' } : { state: read.state, path: file, ...(read.entry ? { entry: read.entry } : {}) }
  }
  const state = id === 'claude' ? claudeRecordState(text) : codexRecordState(text)
  if (state !== 'unreadable') return { state, path: file }
  return { state, path: file, reason: `it names ${PLUGIN_ID} in a form Mentat does not know` }
}

/**
 * Qwen Code loads whatever is named `extensions/mentat`, and its uninstall deletes it, with or
 * without an install record (seen by hand, 0.35.0): a folder, a link or a file there that has no
 * record is not an install Mentat made, and is not "no extension" either.
 */
const QWEN_NO_RECORD = 'extensions/mentat is there without the install record Qwen Code writes, so it is not an install Mentat made'
/** Whether anything has this name, a link that leads nowhere included. Throws when that cannot be told. */
function isThere(target: string): boolean {
  try {
    fs.lstatSync(target)
    return true
  } catch (err: unknown) {
    if (isMissing(err)) return false
    throw err
  }
}

/** Reads the record on this machine. Never throws: what cannot be read is `unreadable`, never `absent`. */
/**
 * Qwen Code's record: three facts, each from its own file and each read in its own try, so that
 * one that cannot be opened, read or understood never keeps another from being told: where the
 * extension came from (the install record), what runs as `mentat` in it (the manifest) and whether
 * it is switched off (the enablement file).
 */
function qwenRecord(file: string): ToolRecord {
  const folder = path.dirname(file)
  const server = qwenServer(folder)
  const unreadable = (reason: string, more: Partial<ToolRecord> = {}): ToolRecord => ({ state: 'unreadable', path: file, reason, ...more, ...server })
  let text: string | null
  try {
    text = boundedText(file)
  } catch (err: unknown) {
    return unreadable(reasonOf(err))
  }
  if (text === null) {
    try {
      // No record at all: no extension. Something under the name without one is not an install Mentat made.
      return isThere(folder) ? unreadable(QWEN_NO_RECORD, { noRecord: true }) : { state: 'absent', path: file }
    } catch (err: unknown) {
      return unreadable(reasonOf(err))
    }
  }
  let origin: { source: string; kind: string }
  try {
    origin = qwenRecordOrigin(text)
  } catch (err: unknown) {
    return unreadable(reasonOf(err))
  }
  const enablement = path.join(path.dirname(folder), 'extension-enablement.json')
  try {
    return { state: qwenRecordState(text, boundedText(enablement)), path: file, ...origin, ...server }
  } catch (err: unknown) {
    return unreadable(`${enablement}: ${reasonOf(err)}`, origin)
  }
}

export function readToolRecord(id: ToolRecordAgent, place: ToolRecordPlace): ToolRecord {
  const file = toolRecordPath(id, place)
  if (!file) return { state: 'unreadable', path: '', reason: id === 'antigravity' ? 'its place is unknown' : configHomeProblem(id) }
  if (id === 'qwen-code') return qwenRecord(file)
  try {
    if (id === 'antigravity') return fs.statSync(file).isDirectory() ? { state: 'present', path: file } : { state: 'unreadable', path: file, reason: 'it is not a folder' }
    const text = boundedText(file)
    // No record at all: the tool has no plugin. Anything else says nothing about the plugin.
    return text === null ? { state: 'absent', path: file } : stateOf(id, file, text)
  } catch (err: unknown) {
    return isMissing(err) ? { state: 'absent', path: file } : { state: 'unreadable', path: file, reason: reasonOf(err) }
  }
}

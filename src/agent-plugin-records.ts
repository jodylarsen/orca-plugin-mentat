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
 *
 * The parsers are pure; `readToolRecord` reads one bounded file or looks at one folder.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export type ToolRecordAgent = 'claude' | 'codex' | 'antigravity'

/**
 * `disabled`: there, and switched off in the tool, where a refresh would switch it on again
 * (Codex only). `unreadable`: the record could not be read, so nothing is known.
 */
export type ToolRecordState = 'present' | 'absent' | 'disabled' | 'unreadable'

export interface ToolRecord {
  state: ToolRecordState
  /** The file or folder that was looked at; '' when it could not be worked out. */
  path: string
  /** Why it is unreadable. */
  reason?: string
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

/** A TOML key as Codex writes it, or quoted either way. */
const word = (name: string): string => `(?:${name}|"${name}"|'${name}')`
const KEY = `(?:"${PLUGIN_ID}"|'${PLUGIN_ID}')`
const PLUGINS = word('plugins')
const ENABLED = word('enabled')
const TABLE = new RegExp(`^\\[\\s*${PLUGINS}\\s*\\.\\s*${KEY}\\s*\\]$`)
/**
 * A table under the plugin's own, such as the one Mentat writes for a tool of the plugin's MCP server
 * (`agent-plugin-allow-rule.ts`). A known form that says nothing of the plugin itself: Codex does
 * not load a plugin for it, and `codex plugin remove` takes it out with the plugin's table.
 */
const UNDER_TABLE = new RegExp(`^\\[\\s*${PLUGINS}\\s*\\.\\s*${KEY}\\s*\\.[^\\]]+\\]$`)
/** Whether a table header (without a comment behind it) is the plugin's own table. */
export const isCodexPluginTable = (header: string): boolean => TABLE.test(header)
const PLUGINS_TABLE = new RegExp(`^\\[\\s*${PLUGINS}\\s*\\]$`)
const IN_PLUGINS = new RegExp(`^${KEY}\\s*[.=]`)
const AT_ROOT = new RegExp(`^${PLUGINS}\\s*\\.\\s*${KEY}\\s*[.=]`)
const OFF_LINE = new RegExp(`^${ENABLED}\\s*=\\s*false\\b`)
const OFF_INLINE = new RegExp(`(^|[\\s{,.])${ENABLED}\\s*=\\s*false\\b`)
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
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      // The header ends at its bracket; a comment may follow at once.
      table = line.replace(/\]\s*#.*$/, ']').trim()
      if (TABLE.test(table)) present = true
      else if (!UNDER_TABLE.test(table) && NAMED.test(line)) unknownForm = true
      continue
    }
    const mine = TABLE.test(table)
    const named = (PLUGINS_TABLE.test(table) && IN_PLUGINS.test(line)) || (table === '' && AT_ROOT.test(line))
    if (named) present = true
    else if (NAMED.test(line)) unknownForm = true
    if ((mine && OFF_LINE.test(line)) || (named && OFF_INLINE.test(line))) off = true
  }
  if (unknownForm) return 'unreadable'
  return !present ? 'absent' : off ? 'disabled' : 'present'
}

export interface ToolRecordPlace {
  /** The environment the agent tools run in: `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move their configuration. */
  env: Record<string, string | undefined>
  home: string
  pathApi?: Pick<typeof path, 'join' | 'isAbsolute'>
}

/** Where the record of an agent tool is; '' when the environment names a folder that is not absolute. */
export function toolRecordPath(id: ToolRecordAgent, place: ToolRecordPlace): string {
  const p = place.pathApi ?? path
  if (id === 'antigravity') return p.join(place.home, '.gemini', 'config', 'plugins', 'mentat')
  const moved = id === 'claude' ? place.env.CLAUDE_CONFIG_DIR : place.env.CODEX_HOME
  if (moved && !p.isAbsolute(moved)) return ''
  const dir = moved || p.join(place.home, id === 'claude' ? '.claude' : '.codex')
  return id === 'claude' ? p.join(dir, 'plugins', 'installed_plugins.json') : p.join(dir, 'config.toml')
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '')

/** Reads the record on this machine. Never throws: what cannot be read is `unreadable`, never `absent`. */
export function readToolRecord(id: ToolRecordAgent, place: ToolRecordPlace): ToolRecord {
  const file = toolRecordPath(id, place)
  if (!file) return { state: 'unreadable', path: '', reason: `${id === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'} is not an absolute path` }
  try {
    const stat = fs.statSync(file)
    if (id === 'antigravity') return stat.isDirectory() ? { state: 'present', path: file } : { state: 'unreadable', path: file, reason: 'it is not a folder' }
    if (!stat.isFile()) return { state: 'unreadable', path: file, reason: 'it is not a regular file' }
    if (stat.size > MAX_RECORD_BYTES) return { state: 'unreadable', path: file, reason: 'it is too large' }
    const text = fs.readFileSync(file, 'utf8')
    const state = id === 'claude' ? claudeRecordState(text) : codexRecordState(text)
    return state === 'unreadable' ? { state, path: file, reason: `it names ${PLUGIN_ID} in a form Mentat does not know` } : { state, path: file }
  } catch (err: unknown) {
    // No record at all: the tool has no plugin. Anything else says nothing about the plugin.
    return isMissing(err) ? { state: 'absent', path: file } : { state: 'unreadable', path: file, reason: reasonOf(err) }
  }
}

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
import * as fs from 'node:fs'
import * as path from 'node:path'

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

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const NAME = 'mentat'

/**
 * Qwen Code's install record of the extension, and its `extension-enablement.json` (null when
 * there is none). `qwen extensions disable mentat` puts `"!<folder>/*"` into `mentat.overrides`;
 * an install after an uninstall switches the extension on again. Throws when either is not that file.
 */
export function qwenRecordState(record: string, enablement: string | null): 'present' | 'disabled' {
  if (!isObject(JSON.parse(record))) throw new Error('the install record is not an object')
  if (enablement === null) return 'present'
  const parsed: unknown = JSON.parse(enablement)
  if (!isObject(parsed)) throw new Error('extension-enablement.json is not an object')
  if (!Object.hasOwn(parsed, NAME)) return 'present'
  const entry = parsed[NAME]
  const overrides = isObject(entry) ? (entry.overrides ?? []) : null
  if (!Array.isArray(overrides) || overrides.some((rule) => typeof rule !== 'string')) throw new Error(`extension-enablement.json has "${NAME}" in a form Mentat does not know`)
  return overrides.some((rule: string) => rule.startsWith('!')) ? 'disabled' : 'present'
}

const yamlKey = (name: string): string => `(?:${name}|"${name}"|'${name}')`
/** `mcp_servers:` at the left margin, with what follows the colon. */
const SERVERS = new RegExp(`^${yamlKey('mcp_servers')}\\s*:(?:\\s+(.*))?$`)
const SERVER = new RegExp(`^${yamlKey(NAME)}\\s*:(?:\\s|$)`)
/** What a line of a block mapping may start with that this reader does not follow: a merge, a complex key, an alias, a list, a flow collection. */
const ODD_CHILD = /^(?:<<|[?*\-{[])/
const withoutComment = (value: string): string => value.replace(/(^|\s)#.*$/, '').trim()

/**
 * Hermes' `config.yaml`, read by line: the block `mcp_servers:` at the left margin, as Hermes
 * writes it, and the server names one level under it. This is no YAML parser: `mcp_servers` with a
 * value on its own line (a flow mapping, an alias, an anchor, a tag), a block with a merge, a
 * complex key, a tab or an escaped name, and `mcp_servers` in any other spelling at the left margin
 * are `unreadable`, never `absent`. A server that is switched off (`enabled: false`) is there.
 */
export function hermesRecordState(text: string): 'present' | 'absent' | 'unreadable' {
  let inServers = false
  let childIndent = -1
  let present = false
  let unknownForm = false
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const lead = raw.slice(0, raw.length - raw.trimStart().length)
    if (lead.includes('\t')) {
      if (inServers) unknownForm = true
      continue
    }
    if (lead.length === 0) {
      const servers = SERVERS.exec(line)
      inServers = false
      if (servers) {
        const value = withoutComment(servers[1] ?? '')
        if (value === '') {
          inServers = true
          childIndent = -1
        } else if (!['{}', 'null', '~'].includes(value)) unknownForm = true
      } else if (line.startsWith('{') || /^["']?mcp_servers\b/.test(line)) unknownForm = true
      continue
    }
    if (!inServers) continue
    if (childIndent < 0) childIndent = lead.length
    if (lead.length > childIndent) continue
    if (lead.length < childIndent || ODD_CHILD.test(line) || /^"[^"]*\\/.test(line)) unknownForm = true
    else if (SERVER.test(line)) present = true
  }
  return unknownForm ? 'unreadable' : present ? 'present' : 'absent'
}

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

/** The text of a regular file of bounded size, null when there is none. Throws for anything else. */
function boundedText(file: string): string | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (err: unknown) {
    if (isMissing(err)) return null
    throw err
  }
  if (!stat.isFile()) throw new Error('it is not a regular file')
  if (stat.size > MAX_RECORD_BYTES) throw new Error('it is too large')
  return fs.readFileSync(file, 'utf8')
}

function stateOf(id: Exclude<ToolRecordAgent, 'antigravity'>, file: string, text: string): ToolRecord {
  if (id === 'qwen-code') {
    const enablement = path.join(path.dirname(path.dirname(file)), 'extension-enablement.json')
    let switches: string | null
    try {
      switches = boundedText(enablement)
    } catch (err: unknown) {
      return { state: 'unreadable', path: file, reason: `${enablement}: ${reasonOf(err)}` }
    }
    return { state: qwenRecordState(text, switches), path: file }
  }
  const state = id === 'claude' ? claudeRecordState(text) : id === 'codex' ? codexRecordState(text) : hermesRecordState(text)
  if (state !== 'unreadable') return { state, path: file }
  return { state, path: file, reason: id === 'hermes' ? 'it has mcp_servers in a form Mentat does not know' : `it names ${PLUGIN_ID} in a form Mentat does not know` }
}

/** Reads the record on this machine. Never throws: what cannot be read is `unreadable`, never `absent`. */
export function readToolRecord(id: ToolRecordAgent, place: ToolRecordPlace): ToolRecord {
  const file = toolRecordPath(id, place)
  if (!file) return { state: 'unreadable', path: '', reason: id === 'antigravity' ? 'its place is unknown' : configHomeProblem(id) }
  try {
    if (id === 'antigravity') return fs.statSync(file).isDirectory() ? { state: 'present', path: file } : { state: 'unreadable', path: file, reason: 'it is not a folder' }
    const text = boundedText(file)
    // No record at all: the tool has no plugin. Anything else says nothing about the plugin.
    return text === null ? { state: 'absent', path: file } : stateOf(id, file, text)
  } catch (err: unknown) {
    return isMissing(err) ? { state: 'absent', path: file } : { state: 'unreadable', path: file, reason: reasonOf(err) }
  }
}

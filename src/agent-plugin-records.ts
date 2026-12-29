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

const KEY = `(?:"${PLUGIN_ID}"|'${PLUGIN_ID}')`
const TABLE = new RegExp(`^\\[\\s*plugins\\s*\\.\\s*${KEY}\\s*\\]$`)
const IN_PLUGINS = new RegExp(`^${KEY}\\s*[.=]`)
const AT_ROOT = new RegExp(`^plugins\\s*\\.\\s*${KEY}\\s*[.=]`)
const OFF = /(^|[\s{,.])enabled\s*=\s*false\b/

/**
 * Codex's `config.toml`, read by line: the table `[plugins."mentat@mentat"]` (as Codex writes it),
 * or the same as a dotted key or an inline table. `enabled = false` in it means disabled.
 */
export function codexRecordState(text: string): 'present' | 'absent' | 'disabled' {
  let table = ''
  let present = false
  let off = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      table = line.replace(/\s+#.*$/, '').trim()
      if (TABLE.test(table)) present = true
      continue
    }
    const mine = TABLE.test(table)
    const named = (/^\[\s*plugins\s*\]$/.test(table) && IN_PLUGINS.test(line)) || (table === '' && AT_ROOT.test(line))
    if (named) present = true
    if ((mine && /^enabled\s*=\s*false\b/.test(line)) || (named && OFF.test(line))) off = true
  }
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
    return { state: id === 'claude' ? claudeRecordState(text) : codexRecordState(text), path: file }
  } catch (err: unknown) {
    // No record at all: the tool has no plugin. Anything else says nothing about the plugin.
    return isMissing(err) ? { state: 'absent', path: file } : { state: 'unreadable', path: file, reason: reasonOf(err) }
  }
}

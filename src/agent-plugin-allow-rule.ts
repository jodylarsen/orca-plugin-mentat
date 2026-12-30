/**
 * The allow rule that lets a headless session of Codex or Antigravity start a review: one rule for
 * the one tool `review_work` of the plugin's MCP server, in the tool's own settings file. No rule
 * for another tool, none for a whole server, and none for Claude Code (the owner's decision,
 * 2026-12-30). The rule text, the file and the key are constants here; nothing comes from the
 * panel or from a setting.
 *
 * What each tool reads was found out by running it in a throwaway configuration
 * (`docs/agent-plugins.md`):
 *   Codex 0.180.0      `<CODEX_HOME or ~/.codex>/config.toml`, the table
 *                      `[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]` with
 *                      `approval_mode = "approve"`
 *   Antigravity 1.6.6  `~/.gemini/antigravity-cli/settings.json`, the entry
 *                      `mcp(mentat_mentat/review_work)` in `permissions.allow`
 *
 * A settings file is the owner's: it is read, changed in the one place and written back through a
 * temporary file beside it, with its mode, and only while it still holds what was read. It is never
 * created, never followed through a link, and left untouched when it cannot be read or understood.
 * The pure parts come first; `ensureAllowRule` and `removeAllowRule` work on an injectable file view
 * and never throw.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { MAX_RECORD_BYTES, isCodexPluginTable, toolRecordPath, type ToolRecord, type ToolRecordPlace } from './agent-plugin-records'
import { renameWithRetry } from './driver-store'

/** The agent tools that get the rule. */
export type AllowRuleAgent = 'codex' | 'antigravity'
export const isAllowRuleAgent = (id: string): id is AllowRuleAgent => id === 'codex' || id === 'antigravity'

/** Codex: the per-tool table of a plugin's MCP server, as its configuration reference names it. */
export const CODEX_RULE_TABLE = '[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]'
export const CODEX_RULE_LINE = 'approval_mode = "approve"'
/** Antigravity names a plugin's server `<plugin>_<server>`; `mcp(mentat/review_work)` does not match. */
export const ANTIGRAVITY_RULE = 'mcp(mentat_mentat/review_work)'

const LABEL: Record<AllowRuleAgent, string> = { codex: 'Codex', antigravity: 'Antigravity' }
/** The rule in the words the owner would add it by hand. */
const BY_HAND: Record<AllowRuleAgent, string> = {
  codex: `${CODEX_RULE_TABLE} with ${CODEX_RULE_LINE}`,
  antigravity: `"${ANTIGRAVITY_RULE}" in permissions.allow`
}

/**
 * `foreign`: the file says something else about the tool (the owner's own setting), or says it in a
 * form that is not the one Mentat writes. `unreadable`: it cannot be told whether the rule is there.
 * Neither is ever changed.
 */
export type RuleState = 'present' | 'absent' | 'foreign' | 'unreadable'

export interface RuleReading {
  state: RuleState
  /** Why it is foreign or unreadable. */
  reason?: string
}

// ---------------------------------------------------------------------------
// Codex: config.toml, by line
// ---------------------------------------------------------------------------

const PLUGIN_NAMED = /mentat@mentat/
const TOOL_NAMED = /review_work/
/** A table header without the comment that may follow it. */
const headerOf = (line: string): string => line.replace(/\]\s*#.*$/, ']').trim()

interface CodexLook extends RuleReading {
  /** The line of the rule's header; -1 when the rule is not there as Mentat writes it. */
  at: number
  /** The plugin has its table `[plugins."mentat@mentat"]`, which a table for the rule can stand behind. */
  hasPluginTable: boolean
}

/**
 * Reads `config.toml` by line, as `codexRecordState` does. The rule is `present` only as Mentat
 * writes it: the header, `approval_mode = "approve"` on the next line and no other key in that
 * table. Any other line that names the tool for this plugin is `foreign`: another value, another
 * spelling of the header, a dotted key or an inline table. This is no TOML parser, and what it does
 * not understand must neither be written over nor be defined a second time.
 */
function lookAtCodex(text: string): CodexLook {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  let table = ''
  let at = -1
  let count = 0
  let keysInRule = 0
  let hasPluginTable = false
  let foreign = ''
  lines.forEach((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    if (line.startsWith('[')) {
      table = headerOf(line)
      if (isCodexPluginTable(table)) hasPluginTable = true
      if (line === CODEX_RULE_TABLE) {
        count += 1
        at = index
      } else if (TOOL_NAMED.test(line) && PLUGIN_NAMED.test(line)) foreign = 'sets review_work of the plugin in a form Mentat does not write'
      return
    }
    if (table === CODEX_RULE_TABLE) keysInRule += 1
    else if (TOOL_NAMED.test(line) && (PLUGIN_NAMED.test(line) || PLUGIN_NAMED.test(table))) foreign = 'sets review_work of the plugin in a form Mentat does not write'
  })
  if (!foreign && count > 0 && (count > 1 || keysInRule !== 1 || lines[at + 1]?.trim() !== CODEX_RULE_LINE)) foreign = 'has another setting for review_work of the plugin than the one Mentat writes'
  if (foreign) return { state: 'foreign', reason: foreign, at: -1, hasPluginTable }
  return { state: count ? 'present' : 'absent', at, hasPluginTable }
}

export function codexRule(text: string): RuleReading {
  const { state, reason } = lookAtCodex(text)
  return reason ? { state, reason } : { state }
}

/** The file with the rule's table at its end, in the file's own line ends. Every other byte stays. */
export function addCodexRule(text: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const closed = text === '' || text.endsWith('\n') ? text : text + eol
  return `${closed}${eol}${CODEX_RULE_TABLE}${eol}${CODEX_RULE_LINE}${eol}`
}

/** The file without the rule Mentat wrote: its two lines and the empty line before them. */
export function dropCodexRule(text: string): string {
  const { at } = lookAtCodex(text)
  if (at < 0) return text
  const lines = text.split('\n')
  const from = at > 0 && lines[at - 1].trim() === '' ? at - 1 : at
  return [...lines.slice(0, from), ...lines.slice(at + 2)].join('\n')
}

// ---------------------------------------------------------------------------
// Antigravity: settings.json
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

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

export function antigravityRule(text: string): RuleReading {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return { state: 'unreadable', reason: parsed.reason }
  const permissions = (parsed.root.permissions ?? {}) as Json
  // A rule of the owner's against the tool is the owner's decision: an allow beside it is not Mentat's to add.
  for (const key of ['deny', 'ask']) {
    const list = permissions[key]
    if (Array.isArray(list) && list.includes(ANTIGRAVITY_RULE)) return { state: 'foreign', reason: `has ${ANTIGRAVITY_RULE} under permissions.${key}` }
  }
  return { state: parsed.allow?.includes(ANTIGRAVITY_RULE) ? 'present' : 'absent' }
}

/** JSON as Go writes it: `<`, `>`, `&` and the two line separators escaped. They occur only inside strings. */
const goEscaped = (json: string): string => json.replace(/[<>&\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * How to write the settings so that the file comes out byte for byte as it is: its indentation,
 * line ends, final newline and escapes. Throws when no such way is found (a compact file, an array
 * on one line, a number written `1.0`, a key twice): rewriting would then change what is not
 * Mentat's to change.
 */
function writerOf(text: string, root: Json): (value: Json) => string {
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const tail = /(\r?\n)*$/.exec(text)?.[0] ?? ''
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
export function addAntigravityRule(text: string): string {
  const { root, allow, write } = settingsOf(text)
  if (allow.includes(ANTIGRAVITY_RULE)) return text
  return write({ ...root, permissions: { ...((root.permissions ?? {}) as Json), allow: [...allow, ANTIGRAVITY_RULE] } })
}

/** The settings without the rule; a list and a `permissions` left empty by that go too, as they came. */
export function dropAntigravityRule(text: string): string {
  const { root, allow, write } = settingsOf(text)
  if (!allow.includes(ANTIGRAVITY_RULE)) return text
  const left = allow.filter((entry) => entry !== ANTIGRAVITY_RULE)
  const { allow: _allow, ...others } = (root.permissions ?? {}) as Json
  const permissions = left.length ? { ...(root.permissions as Json), allow: left } : others
  const { permissions: _permissions, ...rest } = root
  return write(Object.keys(permissions).length ? { ...root, permissions } : rest)
}

// ---------------------------------------------------------------------------
// The settings file
// ---------------------------------------------------------------------------

/** A tool's settings file as the installer sees it. Tests give their own; `nodeSettingsFiles` is the real one. */
export interface SettingsFiles {
  /** What is at the path, never through a link. `other`: a link, a folder, or a file of another user. */
  look(file: string): { kind: 'missing' } | { kind: 'other' } | { kind: 'file'; mode: number; size: number }
  read(file: string): Buffer
  /**
   * Puts `data` in the place of `file` through a new temporary file in the same folder with `mode`
   * and a rename, and only while the file still holds `was`. Throws otherwise, and leaves the file.
   */
  replace(file: string, data: Buffer, how: { mode: number; was: Buffer }): void
}

export interface AllowRuleIo {
  files: SettingsFiles
  /** The environment and home folder the agent tools run with: `CODEX_HOME` moves Codex's configuration. */
  place: ToolRecordPlace
}

/** Whether headless sessions of a tool may start a review, as last looked at, and the problem when Mentat could not make it so. */
export interface HeadlessReview {
  allowed: boolean
  detail: string
}

/** Where the rule of an agent tool lives; '' when the environment names a folder that is not absolute. */
export function allowRulePath(id: AllowRuleAgent, place: ToolRecordPlace): string {
  if (id === 'codex') return toolRecordPath('codex', place)
  return (place.pathApi ?? path).join(place.home, '.gemini', 'antigravity-cli', 'settings.json')
}

const RULES = {
  codex: { read: codexRule, add: addCodexRule, drop: dropCodexRule },
  antigravity: { read: antigravityRule, add: addAntigravityRule, drop: dropAntigravityRule }
} as const

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

type Opened = { file: string; data: Buffer; text: string; mode: number } | { file: string; missing: true } | { file: string; problem: string }

/** The file's text, or why there is none. What is not a regular file of the user's own, too large or not UTF-8 is not read as text. */
function open(id: AllowRuleAgent, io: AllowRuleIo): Opened {
  const file = allowRulePath(id, io.place)
  if (!file) return { file, problem: 'CODEX_HOME is not an absolute path' }
  const seen = io.files.look(file)
  if (seen.kind === 'missing') return { file, missing: true }
  if (seen.kind !== 'file') return { file, problem: `${file} is not a regular file of yours` }
  if (seen.size > MAX_RECORD_BYTES) return { file, problem: `${file} is too large` }
  const data = io.files.read(file)
  const text = data.toString('utf8')
  // Bytes that are not UTF-8 would come back changed.
  if (!Buffer.from(text, 'utf8').equals(data)) return { file, problem: `${file} is not UTF-8 text` }
  return { file, data, text, mode: seen.mode }
}

/** Why the rule is not there. `byHand`: with the rule to add; left out where the file already says what the owner wants. */
const cannot = (id: AllowRuleAgent, why: string, byHand = true): HeadlessReview => ({
  allowed: false,
  detail: `Headless ${LABEL[id]} sessions cannot start a review: ${why}. Mentat left the file as it is.${byHand ? ` To allow it yourself, add ${BY_HAND[id]}.` : ''}`
})

/**
 * Makes sure the rule is in the tool's settings: reads, and writes only when the rule is missing,
 * the plugin is in the tool (`pluginPresent`, from the tool's own record) and the file is one that
 * can be changed in that one place. Run again it writes nothing. Never throws.
 */
export function ensureAllowRule(id: AllowRuleAgent, io: AllowRuleIo, pluginPresent: boolean): HeadlessReview {
  try {
    const opened = open(id, io)
    if ('problem' in opened) return cannot(id, opened.problem)
    if ('missing' in opened) {
      // Codex without a configuration has no plugin either. Antigravity keeps its plugins elsewhere.
      return id === 'antigravity' && pluginPresent ? cannot(id, `Antigravity has no settings file (${opened.file}) yet, and Mentat does not create one`) : { allowed: false, detail: '' }
    }
    const read = RULES[id].read(opened.text)
    if (read.state === 'present') return { allowed: true, detail: '' }
    if (read.state !== 'absent') return cannot(id, `${opened.file} ${read.reason ?? 'cannot be read'}`, read.state !== 'foreign')
    // No rule for a plugin that is not there; in Codex its table must be there to stand behind.
    if (!pluginPresent || (id === 'codex' && !lookAtCodex(opened.text).hasPluginTable)) return { allowed: false, detail: '' }
    let next: string
    try {
      next = RULES[id].add(opened.text)
    } catch (err: unknown) {
      return cannot(id, `${opened.file} ${errorText(err)}`)
    }
    io.files.replace(opened.file, Buffer.from(next, 'utf8'), { mode: opened.mode, was: opened.data })
    return { allowed: true, detail: '' }
  } catch (err: unknown) {
    return cannot(id, `the settings could not be changed (${errorText(err).slice(0, 200)})`)
  }
}

/**
 * The owner's Remove: takes out the rule Mentat wrote, and only that. A setting of the owner's own
 * for the tool stays without a word; a file in which the rule cannot be looked for is a problem.
 * Never throws.
 */
export function removeAllowRule(id: AllowRuleAgent, io: AllowRuleIo): HeadlessReview {
  const left = (why: string): HeadlessReview => ({ allowed: false, detail: `Mentat could not look for its allow rule for headless ${LABEL[id]} reviews: ${why}. If ${BY_HAND[id]} is still there, take it out by hand.` })
  try {
    const opened = open(id, io)
    if ('problem' in opened) return left(opened.problem)
    if ('missing' in opened) return { allowed: false, detail: '' }
    const read = RULES[id].read(opened.text)
    if (read.state === 'unreadable') return left(`${opened.file} ${read.reason ?? 'cannot be read'}`)
    if (read.state !== 'present') return { allowed: false, detail: '' }
    io.files.replace(opened.file, Buffer.from(RULES[id].drop(opened.text), 'utf8'), { mode: opened.mode, was: opened.data })
    return { allowed: false, detail: '' }
  } catch (err: unknown) {
    return left(errorText(err).slice(0, 200))
  }
}

// ---------------------------------------------------------------------------
// For the installer
// ---------------------------------------------------------------------------

/** The part of the installer's I/O this needs. Without `allowRule` nothing is read or written. */
export interface AllowRuleHost {
  allowRule?: AllowRuleIo
  pluginRecord(id: AllowRuleAgent): ToolRecord
  home: string
}

type Scrub = (raw: string, home: string) => string
const recorded = (io: AllowRuleHost, out: HeadlessReview, scrub: Scrub): { headless: HeadlessReview } => ({ headless: { allowed: out.allowed, detail: out.detail ? scrub(out.detail, io.home) : '' } })

function pluginIsThere(io: AllowRuleHost, id: AllowRuleAgent): boolean {
  try {
    return io.pluginRecord(id).state === 'present'
  } catch {
    return false // a record that cannot be read shows no plugin
  }
}

/**
 * After an install, and at every start for a tool that has the plugin: the rule is written when it
 * is missing and the tool's own record shows the plugin. What to put into the tool's record; nothing
 * for a tool that gets no rule. `scrub` is the installer's `scrubDetail`.
 */
export function headlessAfterInstall(io: AllowRuleHost, id: string, scrub: Scrub): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, ensureAllowRule(id, io.allowRule, pluginIsThere(io, id)), scrub)
}

/** After the owner's Remove. */
export function headlessAfterRemove(io: AllowRuleHost, id: string, scrub: Scrub): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, removeAllowRule(id, io.allowRule), scrub)
}

/** The longest problem kept, as for the installer's own (`MAX_DETAIL_CHARS`). */
const MAX_HEADLESS_DETAIL = 400

/** `headless` of a stored record, for the state file's reader. */
export function headlessFrom(raw: unknown): { headless?: HeadlessReview } {
  if (!isObject(raw)) return {}
  return { headless: { allowed: raw.allowed === true, detail: typeof raw.detail === 'string' ? raw.detail.slice(0, MAX_HEADLESS_DETAIL) : '' } }
}

// ---------------------------------------------------------------------------
// The real files
// ---------------------------------------------------------------------------

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0

export const nodeSettingsFiles: SettingsFiles = {
  look: (file) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return { kind: 'missing' }
    const uid = process.getuid?.()
    if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) return { kind: 'other' }
    return { kind: 'file', mode: stat.mode & 0o777, size: stat.size }
  },
  read: (file) => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW)
    try {
      return fs.readFileSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  },
  replace: (file, data, how) => {
    // A name nobody can guess, created exclusively, in the file's own folder: the rename stays on one file system.
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.mentat-${randomUUID()}.tmp`)
    fs.writeFileSync(tmp, data, { mode: how.mode, flag: 'wx' })
    try {
      // The umask may have taken bits off the mode asked for.
      if (process.platform !== 'win32') fs.chmodSync(tmp, how.mode)
      const now = nodeSettingsFiles.look(file)
      if (now.kind !== 'file' || !nodeSettingsFiles.read(file).equals(how.was)) throw new Error(`${file} changed while Mentat was writing it`)
      renameWithRetry(tmp, file)
    } catch (err: unknown) {
      fs.rmSync(tmp, { force: true })
      throw err
    }
  }
}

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
 * Only a rule Mentat wrote is taken out again: `HeadlessReview.mine` in the installer's record says
 * so, and `made` which containers came with it.
 *
 * The pure parts are in `agent-plugin-allow-rule-toml.ts` (Codex) and here (Antigravity);
 * `ensureAllowRule` and `removeAllowRule` work on an injectable file view and never throw.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { CODEX_RULE_LINE, CODEX_RULE_TABLE, addCodexRule, codexEditProblem, codexRule, dropCodexRule, type RuleReading } from './agent-plugin-allow-rule-toml'
import { MAX_RECORD_BYTES, toolRecordPath, type ToolRecord, type ToolRecordPlace } from './agent-plugin-records'
import { renameWithRetry } from './driver-store'

export { CODEX_RULE_LINE, CODEX_RULE_TABLE, addCodexRule, codexEditProblem, codexRule, dropCodexRule, type RuleReading, type RuleState } from './agent-plugin-allow-rule-toml'

/** The agent tools that get the rule. */
export type AllowRuleAgent = 'codex' | 'antigravity'
export const isAllowRuleAgent = (id: string): id is AllowRuleAgent => id === 'codex' || id === 'antigravity'

/** Antigravity names a plugin's server `<plugin>_<server>`; `mcp(mentat/review_work)` does not match. */
export const ANTIGRAVITY_RULE = 'mcp(mentat_mentat/review_work)'

const LABEL: Record<AllowRuleAgent, string> = { codex: 'Codex', antigravity: 'Antigravity' }
/** The rule in the words the owner would add it by hand. */
const BY_HAND: Record<AllowRuleAgent, string> = {
  codex: `${CODEX_RULE_TABLE} with ${CODEX_RULE_LINE}, or the same setting in the form the file uses`,
  antigravity: `"${ANTIGRAVITY_RULE}" in permissions.allow`
}

// ---------------------------------------------------------------------------
// Antigravity: settings.json
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** The containers of the rule in `settings.json` that Mentat may have had to make. */
export type MadeContainer = 'permissions' | 'allow'
const CONTAINERS: readonly MadeContainer[] = ['permissions', 'allow']

/** What the settings say of the tool: the allow entry, and a rule of the owner's against it, each by itself. */
export interface AntigravityReading extends RuleReading {
  /** The owner's list that names the tool: it decides, whatever `allow` holds. */
  against?: 'deny' | 'ask'
}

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

export function antigravityRule(text: string): AntigravityReading {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return { state: 'unreadable', reason: parsed.reason }
  const permissions = (parsed.root.permissions ?? {}) as Json
  const against = (['deny', 'ask'] as const).find((key) => Array.isArray(permissions[key]) && (permissions[key] as unknown[]).includes(ANTIGRAVITY_RULE))
  return { state: parsed.allow?.includes(ANTIGRAVITY_RULE) ? 'present' : 'absent', ...(against ? { against } : {}) }
}

/** The containers the rule needs that the settings do not have yet. */
export function antigravityMade(text: string): MadeContainer[] {
  const parsed = parseSettings(text)
  if ('reason' in parsed) return []
  return parsed.root.permissions === undefined ? ['permissions', 'allow'] : parsed.allow === undefined ? ['allow'] : []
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

/**
 * The settings without the allow entry. A list or a `permissions` that this leaves empty goes too
 * only when Mentat made it (`made`): an empty one the owner had stays.
 */
export function dropAntigravityRule(text: string, made: readonly MadeContainer[] = []): string {
  const { root, allow, write } = settingsOf(text)
  if (!allow.includes(ANTIGRAVITY_RULE)) return text
  const left = allow.filter((entry) => entry !== ANTIGRAVITY_RULE)
  const { allow: _allow, ...others } = (root.permissions ?? {}) as Json
  const permissions = left.length || !made.includes('allow') ? { ...(root.permissions as Json), allow: left } : others
  const { permissions: _permissions, ...rest } = root
  return write(Object.keys(permissions).length || !made.includes('permissions') ? { ...root, permissions } : rest)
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

/**
 * Whether headless sessions of a tool may start a review, as last looked at: only with the rule in
 * the settings and the plugin seen in the tool. `detail`: why not, when Mentat could not make it
 * so. `mine`: Mentat wrote the rule that is there, so Mentat takes it out; a rule the owner had
 * before is never `mine`. `made`: the containers Mentat made for it in Antigravity's settings.
 */
export interface HeadlessReview {
  allowed: boolean
  detail: string
  mine?: true
  made?: MadeContainer[]
}

/** What is kept of who wrote the rule, for the next look. */
const owned = (prev: HeadlessReview | undefined): Pick<HeadlessReview, 'mine' | 'made'> => (prev?.mine ? { mine: true, ...(prev.made?.length ? { made: prev.made } : {}) } : {})

/** Where the rule of an agent tool lives; '' when the environment names a folder that is not absolute. */
export function allowRulePath(id: AllowRuleAgent, place: ToolRecordPlace): string {
  if (id === 'codex') return toolRecordPath('codex', place)
  return (place.pathApi ?? path).join(place.home, '.gemini', 'antigravity-cli', 'settings.json')
}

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

type TextFile = Extract<Opened, { text: string }>

/** Writes the changed text, for Codex only after the proof that nothing but the rule changed. Throws when it may not be written. */
function put(id: AllowRuleAgent, io: AllowRuleIo, opened: TextFile, next: string, want: 'present' | 'absent'): void {
  if (id === 'codex') {
    const problem = codexEditProblem(opened.text, next, want)
    if (problem) throw new Error(`Mentat could not prove its change to ${opened.file} safe (${problem}), so it wrote nothing`)
  }
  io.files.replace(opened.file, Buffer.from(next, 'utf8'), { mode: opened.mode, was: opened.data })
}

/** Why the rule is not there. `byHand`: with the rule to add; left out where the file already says what the owner wants. */
const cannot = (id: AllowRuleAgent, why: string, prev: HeadlessReview | undefined, byHand = true): HeadlessReview => ({
  allowed: false,
  detail: `Headless ${LABEL[id]} sessions cannot start a review: ${why}. Mentat left the file as it is.${byHand ? ` To allow it yourself, add ${BY_HAND[id]}.` : ''}`,
  ...owned(prev)
})

const readRule = (id: AllowRuleAgent, text: string): AntigravityReading => (id === 'codex' ? codexRule(text) : antigravityRule(text))

/**
 * Makes sure the rule is in the tool's settings. It is written only when it is missing, the
 * tool's own record shows the plugin (`plugin`), and the file can be changed in that one place.
 * With the plugin gone from the tool, a rule Mentat wrote is taken out. A record that is switched
 * off or cannot be read changes nothing, and nothing is called allowed without the plugin seen.
 * `prev` is what the installer recorded last. Run again it writes nothing. Never throws.
 */
export function ensureAllowRule(id: AllowRuleAgent, io: AllowRuleIo, plugin: ToolRecord, prev?: HeadlessReview): HeadlessReview {
  try {
    if (plugin.state === 'absent') return removeAllowRule(id, io, prev, false)
    if (plugin.state === 'unreadable') {
      const where = plugin.path ? ` (${plugin.path})` : ''
      return { allowed: false, detail: `Mentat cannot tell whether headless ${LABEL[id]} sessions may start a review: ${LABEL[id]}'s record of its plugins${where} cannot be read (${plugin.reason ?? 'unknown reason'}).`, ...owned(prev) }
    }
    const here = plugin.state === 'present'
    const opened = open(id, io)
    if ('problem' in opened) return cannot(id, opened.problem, prev)
    if ('missing' in opened) {
      // Codex without a configuration has no plugin either. Antigravity keeps its plugins elsewhere.
      return id === 'antigravity' && here ? cannot(id, `Antigravity has no settings file (${opened.file}) yet, and Mentat does not create one`, undefined) : { allowed: false, detail: '' }
    }
    const read = readRule(id, opened.text)
    if (read.state === 'unreadable' || read.state === 'foreign') return cannot(id, `${opened.file} ${read.reason ?? 'cannot be read'}`, prev, read.ownSetting !== true)
    // The owner's rule against the tool decides, with an allow entry beside it or without.
    if (read.against) return cannot(id, `${opened.file} has ${ANTIGRAVITY_RULE} under permissions.${read.against}`, read.state === 'present' ? prev : undefined, false)
    if (read.state === 'present') return { allowed: here, detail: '', ...owned(prev) }
    if (!here) return { allowed: false, detail: '' }
    // No table of the plugin to stand behind: this file does not hold the plugin (any other form of it is `foreign` above).
    if (id === 'codex' && !read.hasPluginTable) return { allowed: false, detail: '' }
    const made = id === 'antigravity' ? antigravityMade(opened.text) : []
    let next: string
    try {
      next = id === 'codex' ? addCodexRule(opened.text) : addAntigravityRule(opened.text)
    } catch (err: unknown) {
      return cannot(id, `${opened.file} ${errorText(err)}`, undefined)
    }
    put(id, io, opened, next, 'present')
    return { allowed: true, detail: '', mine: true, ...(made.length ? { made } : {}) }
  } catch (err: unknown) {
    return cannot(id, `the settings could not be changed (${errorText(err).slice(0, 240)})`, prev)
  }
}

/**
 * Takes out the rule Mentat wrote (`prev.mine`), and only that: after the owner's Remove, and when
 * the plugin is gone from the tool. A rule the owner had before Mentat stays without a word, and
 * so does any other setting for the tool. A rule that is there with no record of who wrote it
 * (`unknownIsNews`, the owner's Remove after a lost record) stays, and the owner is told. A file in
 * which the rule cannot be looked for is a problem. Never throws.
 */
export function removeAllowRule(id: AllowRuleAgent, io: AllowRuleIo, prev?: HeadlessReview, unknownIsNews = true): HeadlessReview {
  const left = (why: string): HeadlessReview => ({ allowed: false, detail: `Mentat could not look for its allow rule for headless ${LABEL[id]} reviews: ${why}. If ${BY_HAND[id].replace(/, or .*$/, '')} is still there, take it out by hand.`, ...owned(prev) })
  try {
    const opened = open(id, io)
    if ('problem' in opened) return prev?.mine ? left(opened.problem) : { allowed: false, detail: '' }
    if ('missing' in opened) return { allowed: false, detail: '' }
    const read = readRule(id, opened.text)
    if (read.state === 'unreadable') return prev?.mine ? left(`${opened.file} ${read.reason ?? 'cannot be read'}`) : { allowed: false, detail: '' }
    if (read.state !== 'present') return { allowed: false, detail: '' }
    if (!prev?.mine) {
      const unknown = !prev && unknownIsNews
      return { allowed: false, detail: unknown ? `The allow rule for headless ${LABEL[id]} reviews is still in ${opened.file}: Mentat has no record that it wrote it, so it left it. Take it out by hand if you do not want it.` : '' }
    }
    const next = id === 'codex' ? dropCodexRule(opened.text) : dropAntigravityRule(opened.text, prev.made ?? [])
    put(id, io, opened, next, 'absent')
    return { allowed: false, detail: '' }
  } catch (err: unknown) {
    return left(errorText(err).slice(0, 240))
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
const recorded = (io: AllowRuleHost, out: HeadlessReview, scrub: Scrub): { headless: HeadlessReview } => ({ headless: { ...out, detail: out.detail ? scrub(out.detail, io.home) : '' } })

/** The tool's own record of the plugin; one that cannot be asked is unreadable, never absent. */
function pluginOf(io: AllowRuleHost, id: AllowRuleAgent): ToolRecord {
  try {
    return io.pluginRecord(id)
  } catch (err: unknown) {
    return { state: 'unreadable', path: '', reason: errorText(err) }
  }
}

/**
 * After an install, and at every start for a tool that has the plugin: the rule is written when it
 * is missing and the tool's own record shows the plugin, and taken out when the plugin is gone
 * from that record. What to put into the tool's record; nothing for a tool that gets no rule.
 * `scrub` is the installer's `scrubDetail`, `prev` what its record holds.
 */
export function headlessAfterInstall(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, ensureAllowRule(id, io.allowRule, pluginOf(io, id), prev), scrub)
}

/** After the owner's Remove, and when the plugin was found removed in the tool itself. */
export function headlessAfterRemove(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, removeAllowRule(id, io.allowRule, prev), scrub)
}

/** The longest problem kept, as for the installer's own (`MAX_DETAIL_CHARS`). */
const MAX_HEADLESS_DETAIL = 400

/** `headless` of a stored record, for the state file's reader. */
export function headlessFrom(raw: unknown): { headless?: HeadlessReview } {
  if (!isObject(raw)) return {}
  const made = Array.isArray(raw.made) ? CONTAINERS.filter((name) => (raw.made as unknown[]).includes(name)) : []
  const mine = raw.mine === true ? { mine: true as const, ...(made.length ? { made } : {}) } : {}
  return { headless: { allowed: raw.allowed === true, detail: typeof raw.detail === 'string' ? raw.detail.slice(0, MAX_HEADLESS_DETAIL) : '', ...mine } }
}

/**
 * The records after a change with what was known of the rule kept: a record written without
 * `headless` (a failed install, a tool gone from PATH) must not forget that Mentat wrote the rule,
 * or the owner's Remove would leave it behind.
 */
export function keepHeadless<R extends { headless?: HeadlessReview }, S extends Partial<Record<string, R>>>(before: S, next: S): S {
  const kept: Partial<Record<string, R>> = { ...next }
  for (const [id, record] of Object.entries(next)) {
    const was = before[id]?.headless
    if (record && !record.headless && was) kept[id] = { ...record, headless: was }
  }
  return kept as S
}

// ---------------------------------------------------------------------------
// The real files
// ---------------------------------------------------------------------------

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0

/** The file calls the real view makes; a test hands in ones that fail. */
export type SettingsFsApi = Pick<typeof fs, 'lstatSync' | 'openSync' | 'readFileSync' | 'closeSync' | 'writeSync' | 'fchmodSync' | 'fstatSync' | 'rmSync'>

export function makeSettingsFiles(api: SettingsFsApi = fs): SettingsFiles {
  const view: SettingsFiles = {
    look: (file) => {
      const stat = api.lstatSync(file, { throwIfNoEntry: false })
      if (!stat) return { kind: 'missing' }
      const uid = process.getuid?.()
      if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) return { kind: 'other' }
      return { kind: 'file', mode: stat.mode & 0o777, size: stat.size }
    },
    read: (file) => {
      const fd = api.openSync(file, fs.constants.O_RDONLY | NO_FOLLOW)
      try {
        return api.readFileSync(fd)
      } finally {
        api.closeSync(fd)
      }
    },
    replace: (file, data, how) => {
      // A name nobody can guess, in the file's own folder: the rename stays on one file system.
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.mentat-${randomUUID()}.tmp`)
      // Created exclusively: a file or link that is there under the name is an error, and is not this attempt's to remove.
      const fd = api.openSync(tmp, 'wx', how.mode)
      try {
        try {
          // The umask may have taken bits off: the file has the settings' own mode before it holds a byte of them.
          if (process.platform !== 'win32') {
            api.fchmodSync(fd, how.mode)
            if ((api.fstatSync(fd).mode & 0o777) !== how.mode) throw new Error(`the temporary file for ${file} could not be given the file's mode`)
          }
          for (let written = 0; written < data.length; ) written += api.writeSync(fd, data, written, data.length - written)
        } finally {
          api.closeSync(fd)
        }
        const now = view.look(file)
        if (now.kind !== 'file' || !view.read(file).equals(how.was)) throw new Error(`${file} changed while Mentat was writing it`)
        renameWithRetry(tmp, file)
      } catch (err: unknown) {
        api.rmSync(tmp, { force: true })
        throw err
      }
    }
  }
  return view
}

export const nodeSettingsFiles: SettingsFiles = makeSettingsFiles()

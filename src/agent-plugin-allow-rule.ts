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
 * created, never followed through a link, never grown past what Mentat reads, and left untouched
 * when it cannot be read or understood.
 *
 * Only a rule Mentat wrote is taken out again. What Mentat wrote is on record by file
 * (`HeadlessReview.wrote`): the record is stored before the file is changed (`RuleLedger`, an entry
 * that is `pending`), confirmed after, and settled against the file at the next look. An entry is
 * never applied to another file, and goes only when its own file was read and the rule is not in it.
 *
  * The pure parts are in `agent-plugin-allow-rule-toml.ts` (Codex) and here (Antigravity);
 * `ensureAllowRule` and `removeAllowRule` work on an injectable file view and never throw.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { CODEX_RULE_LINE, CODEX_RULE_TABLE, addCodexRule, codexEditProblem, codexRule, dropCodexRule, type RuleReading, type RuleState } from './agent-plugin-allow-rule-toml'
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
 * The settings without the allow entry: one entry, the first. A list or a `permissions` that this leaves empty goes too
 * only when Mentat made it (`made`): an empty one the owner had stays.
 */
export function dropAntigravityRule(text: string, made: readonly MadeContainer[] = []): string {
  const { root, allow, write } = settingsOf(text)
  const at = allow.indexOf(ANTIGRAVITY_RULE)
  if (at < 0) return text
  // Mentat wrote one entry: an identical one beside it is the owner's.
  const left = allow.filter((_entry, index) => index !== at)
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

/**
 * Thrown by `replace` when the new content is in the file's place and nothing was put back, but a
 * second name for what was replaced had to be left beside it (`kept`): it could not be checked or
 * removed, or it holds another program's save that could not be put back.
 */
export class SettingsReplaceError extends Error {
  readonly kept: string
  constructor(message: string, kept: string) {
    super(message)
    this.kept = kept
  }
}

export interface AllowRuleIo {
  files: SettingsFiles
  /** The environment and home folder the agent tools run with: `CODEX_HOME` moves Codex's configuration. */
  place: ToolRecordPlace
  /** This worker's memory of files whose stored intent it could not take back after a failed write: such an intent is never confirmed. */
  stale?: Set<string>
}

/** A rule Mentat wrote, by the settings file it is in. */
export interface OwnedRule {
  file: string
  /** The containers Mentat made for it in Antigravity's settings. */
  made?: MadeContainer[]
  /** Put on record before the file was changed and not confirmed since: the rule is Mentat's if it is there. */
  pending?: true
  /** With `pending`: the write failed and Mentat could not see what the file holds. A rule found there later may be the owner's: it is never confirmed and never taken out. */
  unsure?: true
}

/**
 * Whether headless sessions of a tool may start a review, as last looked at: only with the rule in
 * the settings and the plugin seen in the tool; `unknown` when Mentat cannot tell (a file or a
 * record it cannot read, a form it does not follow). `detail`: why not, or why it cannot tell.
 * `wrote`: the rules Mentat wrote, each bound to its file; a rule the owner had before is never
 * among them.
 */
export interface HeadlessReview {
  allowed: boolean | 'unknown'
  detail: string
  wrote?: OwnedRule[]
}

/**
 * Where what Mentat wrote is stored at once, outside the answer: before a settings file is changed
 * (the last entry `pending`, `allowed` false), after it (`allowed` true), and when a rule is out.
 * `note` throws when it cannot be stored; then nothing is written.
 */
export interface RuleLedger {
  note(wrote: OwnedRule[], allowed: boolean): void
}

/** The most files Mentat keeps on record; with that many it writes into no further one. */
export const MAX_OWNED_RULES = 8
const MAX_PATH_CHARS = 4096

const withWrote = (wrote: readonly OwnedRule[]): Pick<HeadlessReview, 'wrote'> => (wrote.length ? { wrote: [...wrote] } : {})
const confirmed = (entry: OwnedRule): OwnedRule => ({ file: entry.file, ...(entry.made?.length ? { made: entry.made } : {}) })
/** What is on record for `file`, and for every other file. Paths are compared as written: an entry is never taken for another file's. */
const split = (wrote: readonly OwnedRule[], file: string, stale?: Set<string>): { mine: OwnedRule | undefined; rest: OwnedRule[] } => {
  const found = file ? wrote.find((entry) => entry.file === file) : undefined
  // Only a plain intent can be the one that was not taken back.
  if (!found?.pending || found.unsure) stale?.delete(file)
  return { mine: found && stale?.has(file) ? { ...found, unsure: true } : found, rest: wrote.filter((entry) => !file || entry.file !== file) }
}

/** For the row: the file `replace` left beside the settings, named first so that it survives the cut, and why. */
function keptText(id: AllowRuleAgent, err: SettingsReplaceError, did: string): string {
  const head = `Kept file ${err.kept}: Mentat ${did} in ${LABEL[id]}'s settings beside it and left this file there (`
  const tail = '). Compare it with the settings, then delete it.'
  return head + err.message.slice(0, Math.max(0, MAX_HEADLESS_DETAIL - head.length - tail.length)) + tail
}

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

/** Why a change may not be written: for Codex the proof that nothing but the rule changes. '' when it may. */
function editProblem(id: AllowRuleAgent, opened: TextFile, next: string, want: 'present' | 'absent'): string {
  const problem = id === 'codex' ? codexEditProblem(opened.text, next, want) : ''
  return problem ? `Mentat could not prove its change to ${opened.file} safe (${problem}), so it wrote nothing` : ''
}

const replaceWith = (io: AllowRuleIo, opened: TextFile, next: string): void => io.files.replace(opened.file, Buffer.from(next, 'utf8'), { mode: opened.mode, was: opened.data })

const byHandAdvice = (id: AllowRuleAgent, byHand: boolean): string => (byHand ? ` To allow it yourself, add ${BY_HAND[id]}.` : '')

/** Why the rule is not there. `byHand`: with the rule to add; left out where the file already says what the owner wants. */
const cannot = (id: AllowRuleAgent, why: string, wrote: readonly OwnedRule[], byHand = true): HeadlessReview => ({
  allowed: false,
  detail: `Headless ${LABEL[id]} sessions cannot start a review: ${why}. Mentat left the file as it is.${byHandAdvice(id, byHand)}`,
  ...withWrote(wrote)
})

/** The file may hold the rule, or something that stands for it: Mentat does not say either way. */
const cannotTell = (id: AllowRuleAgent, why: string, wrote: readonly OwnedRule[], byHand = true): HeadlessReview => ({
  allowed: 'unknown',
  detail: `Mentat cannot tell whether headless ${LABEL[id]} sessions may start a review: ${why}. Mentat left the file as it is.${byHandAdvice(id, byHand)}`,
  ...withWrote(wrote)
})

const OFF_TEXT = {
  server: "has the plugin's MCP server switched off (enabled = false), so an approval allows nothing",
  tool: "leaves review_work out of the tools of the plugin's MCP server (enabled_tools or disabled_tools), so an approval allows nothing"
} as const

const readRule = (id: AllowRuleAgent, text: string): AntigravityReading => (id === 'codex' ? codexRule(text) : antigravityRule(text))

/** What the file holds after a write that failed; `unknown` when it cannot be read or followed. */
function ruleAfterFailure(id: AllowRuleAgent, io: AllowRuleIo): RuleState | 'unknown' {
  try {
    const opened = open(id, io)
    return 'text' in opened ? readRule(id, opened.text).state : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Makes sure the rule is in the tool's settings. It is written only when it is missing, the
 * tool's own record shows the plugin (`plugin`), nothing in the file switches the tool off, and the
 * file can be changed in that one place. With the plugin gone from the tool, a rule Mentat wrote is
 * taken out. A record that is switched off or cannot be read changes nothing, and nothing is called
 * allowed without the plugin seen. `prev` is what the installer recorded last; what it says Mentat
 * wrote in a file that was not read now is carried on. `ledger` is told before the file changes.
 * Run again it writes nothing. Never throws.
 */
export function ensureAllowRule(id: AllowRuleAgent, io: AllowRuleIo, plugin: ToolRecord, prev?: HeadlessReview, ledger?: RuleLedger): HeadlessReview {
  const all = prev?.wrote ?? []
  try {
    if (plugin.state === 'absent') return removeAllowRule(id, io, prev, ledger, false)
    if (plugin.state === 'unreadable') {
      const where = plugin.path ? ` (${plugin.path})` : ''
      return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${LABEL[id]} sessions may start a review: ${LABEL[id]}'s record of its plugins${where} cannot be read (${plugin.reason ?? 'unknown reason'}).`, ...withWrote(all) }
    }
    const here = plugin.state === 'present'
    const opened = open(id, io)
    if ('problem' in opened) return cannotTell(id, opened.problem, all)
    if ('missing' in opened) {
      // Codex without a configuration has no plugin either. Antigravity keeps its plugins elsewhere.
      return id === 'antigravity' && here ? cannot(id, `Antigravity has no settings file (${opened.file}) yet, and Mentat does not create one`, all) : { allowed: false, detail: '', ...withWrote(all) }
    }
    const read = readRule(id, opened.text)
    if (read.state === 'unreadable' || read.state === 'foreign') return cannotTell(id, `${opened.file} ${read.reason ?? 'cannot be read'}`, all, read.ownSetting !== true)
    // The file was read: what is on record for it is settled. A rule that is there is Mentat's when Mentat wrote one here; one that is not there is nobody's.
    const { mine, rest } = split(all, opened.file, io.stale)
    const kept = read.state === 'present' && mine ? [...rest, mine.unsure ? mine : confirmed(mine)] : rest
    // The owner's rule against the tool decides, with an allow entry beside it or without.
    if (read.against) return cannot(id, `${opened.file} has ${ANTIGRAVITY_RULE} under permissions.${read.against}`, kept, false)
    if (read.off) return cannot(id, `${opened.file} ${OFF_TEXT[read.off]}`, kept, false)
    const quiet: HeadlessReview = { allowed: false, detail: '', ...withWrote(kept) }
    if (read.state === 'present') return { ...quiet, allowed: here }
    if (!here) return quiet
    // No table of the plugin to stand behind: this file does not hold the plugin (any other form of it is `foreign` above).
    if (id === 'codex' && !read.hasPluginTable) return quiet
    const made = id === 'antigravity' ? antigravityMade(opened.text) : []
    let next: string
    try {
      next = id === 'codex' ? addCodexRule(opened.text) : addAntigravityRule(opened.text)
    } catch (err: unknown) {
      return cannot(id, `${opened.file} ${errorText(err)}`, kept)
    }
    // Mentat would refuse to read its own result.
    if (Buffer.byteLength(next, 'utf8') > MAX_RECORD_BYTES) return cannot(id, `${opened.file} would be too large for Mentat to read again with the rule in it`, kept)
    if (kept.length >= MAX_OWNED_RULES) return cannot(id, `Mentat has rules on record in ${kept.length} other settings files and keeps track of no more`, kept)
    const unsafe = editProblem(id, opened, next, 'present')
    if (unsafe) return cannot(id, unsafe, kept)
    const entry: OwnedRule = { file: opened.file, ...(made.length ? { made } : {}) }
    const intent = [...kept, { ...entry, pending: true as const }]
    try {
      ledger?.note(intent, false)
    } catch (err: unknown) {
      return cannot(id, `Mentat could not put on record that it is about to write the rule (${errorText(err).slice(0, 240)}), so it wrote nothing`, kept)
    }
    try {
      replaceWith(io, opened, next)
    } catch (err: unknown) {
      if (err instanceof SettingsReplaceError) {
        // The rule is in the file, by Mentat's write.
        io.stale?.delete(opened.file)
        const wrote = [...kept, entry]
        try {
          ledger?.note(wrote, true)
        } catch {
          // What is stored still says `pending`, which the next look confirms against the file.
        }
        return { allowed: true, detail: keptText(id, err, 'wrote its rule'), wrote }
      }
      const why = `the settings could not be changed (${errorText(err).slice(0, 240)})`
      // The file read again without the rule: nothing was written, and no intent stays that a rule the owner adds by hand could be taken for.
      const unseen = ruleAfterFailure(id, io) !== 'absent'
      const unsure = [...kept, { ...entry, pending: true as const, unsure: true as const }]
      const after = unseen ? unsure : kept
      try {
        ledger?.note(after, false)
      } catch (noteErr: unknown) {
        // What is stored still says `pending`, which a rule added by hand would confirm: this worker remembers, the answer says `unsure`, and no advice to add the rule is given.
        ;(io.stale ??= new Set()).add(opened.file)
        if (!unseen) return cannot(id, `${why}, and Mentat could not take back its record that it was about to write the rule (${errorText(noteErr).slice(0, 160)})`, unsure, false)
      }
      if (!unseen) return cannot(id, why, kept)
      return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${LABEL[id]} sessions may start a review: ${why}, and Mentat could not see afterwards that ${opened.file} is without the rule.`, wrote: after }
    }
    io.stale?.delete(opened.file)
    const wrote = [...kept, entry]
    try {
      ledger?.note(wrote, true)
    } catch {
      // What is stored still says `pending`, which the next look confirms against the file.
    }
    return { allowed: true, detail: '', wrote }
  } catch (err: unknown) {
    return cannotTell(id, `the settings could not be read (${errorText(err).slice(0, 240)})`, all)
  }
}

/**
 * Takes out the rule Mentat wrote in the file the tool uses now, and only that: after the owner's
 * Remove, and when the plugin is gone from the tool. A rule the owner had before Mentat stays
 * without a word, and so does any other setting for the tool. What Mentat wrote stays on record
 * until the file was read and the rule is not in it: through a file that is missing or cannot be
 * read, a rule changed into a form Mentat does not follow, and for every other file, which the
 * owner is told of (`unknownIsNews`: on the owner's Remove). A rule that is there with no record
 * of who wrote it stays, and the owner is told. Never throws.
 */
export function removeAllowRule(id: AllowRuleAgent, io: AllowRuleIo, prev?: HeadlessReview, ledger?: RuleLedger, unknownIsNews = true): HeadlessReview {
  const all = prev?.wrote ?? []
  const rule = BY_HAND[id].replace(/, or .*$/, '')
  let file = ''
  try {
    file = allowRulePath(id, io.place)
  } catch {
    // Told below, by the look at the file.
  }
  const { mine, rest } = split(all, file, io.stale)
  const elsewhere = rest.length && unknownIsNews ? `A rule Mentat wrote may remain in ${rest.map((entry) => entry.file).join(', ')}: Mentat changes only the settings file ${LABEL[id]} uses now. If ${rule} is still there, take it out by hand.` : ''
  const answer = (wrote: readonly OwnedRule[], detail = ''): HeadlessReview => ({ allowed: false, detail: [detail, elsewhere].filter(Boolean).join(' '), ...withWrote(wrote) })
  const left = (why: string): HeadlessReview => answer(all, `Mentat could not look for its allow rule for headless ${LABEL[id]} reviews: ${why}. If ${rule} is still there, take it out by hand.`)
  try {
    const opened = open(id, io)
    if ('problem' in opened) return mine ? left(opened.problem) : answer(all)
    // A file that is not there now says nothing of the rule.
    if ('missing' in opened) return answer(all)
    const read = readRule(id, opened.text)
    if (read.state === 'unreadable') return mine ? left(`${opened.file} ${read.reason ?? 'cannot be read'}`) : answer(all)
    if (read.state === 'foreign') {
      return mine ? answer(all, `A rule Mentat wrote may still be in ${opened.file}: the file ${read.reason ?? 'has it in another form'}, so Mentat left it as it is. If ${rule} is there, take it out by hand.`) : answer(rest)
    }
    if (read.state !== 'present') return answer(rest)
    if (!mine) {
      const unknown = !prev && unknownIsNews
      return answer(rest, unknown ? `The allow rule for headless ${LABEL[id]} reviews is still in ${opened.file}: Mentat has no record that it wrote it, so it left it. Take it out by hand if you do not want it.` : '')
    }
    if (mine.unsure) return answer([...rest, mine], `The allow rule for headless ${LABEL[id]} reviews is still in ${opened.file}: a write of Mentat's failed there and Mentat cannot tell whether it wrote this rule, so it may be yours and Mentat left it. Take it out by hand if you do not want it.`)
    const next = id === 'codex' ? dropCodexRule(opened.text) : dropAntigravityRule(opened.text, mine.made ?? [])
    const unsafe = editProblem(id, opened, next, 'absent')
    if (unsafe) return left(unsafe)
    let keptFile = ''
    try {
      replaceWith(io, opened, next)
    } catch (err: unknown) {
      if (!(err instanceof SettingsReplaceError)) throw err
      keptFile = keptText(id, err, 'took its rule out')
    }
    try {
      ledger?.note(rest, false)
    } catch {
      // What is stored still names the file; the next look finds the rule gone and drops the entry.
    }
    return answer(rest, keptFile)
  } catch (err: unknown) {
    return left(errorText(err).slice(0, 240))
  }
}

/**
 * An intent that was stored and never confirmed (the worker stopped between the two), settled
 * against the file the tool uses now: the rule is there, so it is Mentat's; it is not, so the
 * intent goes. A file that cannot be read or followed leaves it as it is. Reads only.
 */
export function settleAllowRule(id: AllowRuleAgent, io: AllowRuleIo, prev: HeadlessReview): HeadlessReview {
  try {
    const opened = open(id, io)
    if (!('text' in opened)) return prev
    const { mine, rest } = split(prev.wrote ?? [], opened.file, io.stale)
    if (!mine?.pending) return prev
    const state = readRule(id, opened.text).state
    // Unsure by this worker's memory only: handed back so that it is stored.
    if (state === 'present' && mine.unsure) return prev.wrote?.includes(mine) ? prev : { ...prev, wrote: [...rest, mine] }
    if (state !== 'present' && state !== 'absent') return prev
    const { wrote: _wrote, ...others } = prev
    return { ...others, ...withWrote(state === 'present' ? [...rest, confirmed(mine)] : rest) }
  } catch {
    return prev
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
 * `scrub` is the installer's `scrubDetail`, `prev` what its record holds, `ledger` where it stores
 * what Mentat is about to write.
 */
export function headlessAfterInstall(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview, ledger?: RuleLedger): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, ensureAllowRule(id, io.allowRule, pluginOf(io, id), prev, ledger), scrub)
}

/** After the owner's Remove, and when the plugin was found removed in the tool itself. */
export function headlessAfterRemove(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview, ledger?: RuleLedger): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, removeAllowRule(id, io.allowRule, prev, ledger), scrub)
}

/** At a start: `prev` with an unconfirmed intent settled against the file, or `prev` itself when there is nothing to settle. */
export function headlessSettled(io: AllowRuleHost, id: string, prev: HeadlessReview | undefined): HeadlessReview | undefined {
  if (!io.allowRule || !isAllowRuleAgent(id) || !prev?.wrote?.some((entry) => entry.pending)) return prev
  return settleAllowRule(id, io.allowRule, prev)
}

/** The longest problem kept, as for the installer's own (`MAX_DETAIL_CHARS`). */
const MAX_HEADLESS_DETAIL = 400

function ownedFrom(raw: unknown): OwnedRule[] {
  if (!Array.isArray(raw)) return []
  const entries = raw.flatMap((entry): OwnedRule[] => {
    if (!isObject(entry) || typeof entry.file !== 'string' || !entry.file || entry.file.length > MAX_PATH_CHARS) return []
    const made = Array.isArray(entry.made) ? CONTAINERS.filter((name) => (entry.made as unknown[]).includes(name)) : []
    return [{ file: entry.file, ...(made.length ? { made } : {}), ...(entry.pending === true ? { pending: true as const, ...(entry.unsure === true ? { unsure: true as const } : {}) } : {}) }]
  })
  return entries.slice(0, MAX_OWNED_RULES)
}

/** `headless` of a stored record, for the state file's reader. */
export function headlessFrom(raw: unknown): { headless?: HeadlessReview } {
  if (!isObject(raw)) return {}
  const allowed = raw.allowed === true || raw.allowed === 'unknown' ? raw.allowed : false
  return { headless: { allowed, detail: typeof raw.detail === 'string' ? raw.detail.slice(0, MAX_HEADLESS_DETAIL) : '', ...withWrote(ownedFrom(raw.wrote)) } }
}

/**
 * The records after a change with what Mentat wrote kept: a record written without `headless` (a
 * failed install, a tool gone from PATH, a Remove wish) must not forget it, or the owner's Remove
 * would leave the rule behind. Only that is carried; whether a review may start is not.
 */
export function keepHeadless<R extends { headless?: HeadlessReview }, S extends Partial<Record<string, R>>>(before: S, next: S): S {
  const kept: Partial<Record<string, R>> = { ...next }
  for (const [id, record] of Object.entries(next)) {
    const wrote = before[id]?.headless?.wrote
    if (record && !record.headless && wrote?.length) kept[id] = { ...record, headless: { allowed: false, detail: '', wrote } }
  }
  return kept as S
}

// ---------------------------------------------------------------------------
// The real files
// ---------------------------------------------------------------------------

const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0

/** The file calls the real view makes; a test hands in ones that fail. */
export type SettingsFsApi = Pick<typeof fs, 'lstatSync' | 'openSync' | 'readFileSync' | 'closeSync' | 'writeSync' | 'fchmodSync' | 'fstatSync' | 'rmSync' | 'linkSync'>

const ignoring = (cleanup: () => void): void => {
  try {
    cleanup()
  } catch {
    // The error that led here is the one to tell.
  }
}
const sameFile = (a: fs.Stats, b: fs.Stats): boolean => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs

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
    /**
     * No rename can be made to depend on what it replaces, and the other program takes no lock of
     * Mentat's. So the file is compared, looked at once more in the last moment, replaced, and what
     * was replaced is checked through a second name for it (a hard link) taken before: a save made
     * in place meanwhile is found there and put back. After the rename the second name is removed
     * only when that check passed; otherwise it stays and a `SettingsReplaceError` names it. What is not found: a program that puts a new
     * file in the place between the last look and the rename, and any save in that moment where
     * the file system makes no hard links (`docs/agent-plugins.md`).
     */
    replace: (file, data, how) => {
      // Names nobody can guess, in the file's own folder: the renames stay on one file system.
      const stem = path.join(path.dirname(file), `.${path.basename(file)}.mentat-${randomUUID()}`)
      const tmp = `${stem}.tmp`
      const backup = `${stem}.bak`
      const changed = (): Error => new Error(`${file} changed while Mentat was writing it`)
      // Created exclusively: a file or link that is there under the name is an error, and is not this attempt's to remove.
      const fd = api.openSync(tmp, 'wx', how.mode)
      let linked = false
      let renamed = false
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
        const first = api.lstatSync(file, { throwIfNoEntry: false })
        if (!first?.isFile() || !view.read(file).equals(how.was)) throw changed()
        try {
          api.linkSync(file, backup)
          linked = true
        } catch (err: unknown) {
          // A name that is taken is not this attempt's. Anything else: no hard links here, and the looks alone decide.
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw err
        }
        // The last look: the same file, unchanged, and the second name is a name of that file.
        const last = api.lstatSync(file, { throwIfNoEntry: false })
        if (!last || !sameFile(first, last) || (linked && api.lstatSync(backup).ino !== first.ino)) throw changed()
        renameWithRetry(tmp, file)
        renamed = true
        if (linked) {
          // From here the second name may be the only copy of another program's save: it goes only once what was replaced is known to be what was read.
          linked = false
          let same: boolean
          try {
            same = sameFile(first, api.lstatSync(backup)) && view.read(backup).equals(how.was)
          } catch (err: unknown) {
            throw new SettingsReplaceError(`Mentat's content is in place, but what it replaced could not be checked: ${errorText(err)}`, backup)
          }
          if (!same) {
            // Written in place after the last look: the second name has the other program's save.
            try {
              renameWithRetry(backup, file)
            } catch (err: unknown) {
              throw new SettingsReplaceError(`another program saved the settings while Mentat was writing them and that save could not be put back, so Mentat's content is in place and the other save is in this file: ${errorText(err)}`, backup)
            }
            throw new Error(`${file} was saved by another program while Mentat was writing it; that version was put back and Mentat's change was not made`)
          }
          try {
            api.rmSync(backup, { force: true })
          } catch (err: unknown) {
            throw new SettingsReplaceError(`Mentat's content is in place and no other save was found, but the second name of the old file could not be removed: ${errorText(err)}`, backup)
          }
        }
      } catch (err: unknown) {
        // After the rename there is no temporary file. A cleanup that fails never stands in for the error itself.
        if (!renamed) ignoring(() => api.rmSync(tmp, { force: true }))
        throw err
      } finally {
        if (linked) ignoring(() => api.rmSync(backup, { force: true }))
      }
    }
  }
  return view
}

export const nodeSettingsFiles: SettingsFiles = makeSettingsFiles()

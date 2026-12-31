/**
 * The allow rule that lets a headless session of Codex, Antigravity or Qwen Code start a review: one rule for
 * the one tool `review_work` of the plugin's MCP server, in the tool's own settings file. No rule
 * for another tool, none for a whole server, none for Claude Code (the owner's decision,
 * 2026-12-30) and none for Hermes, whose headless sessions ask for no approval. The rule text, the file and the key are constants here; nothing comes from the
 * panel or from a setting.
 *
 * What each tool reads was found out by running it in a throwaway configuration
 * (`docs/agent-plugins.md`):
 *   Codex 0.180.0      `<CODEX_HOME or ~/.codex>/config.toml`, the table
 *                      `[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]` with
 *                      `approval_mode = "approve"`
 *   Antigravity 1.6.6  `~/.gemini/antigravity-cli/settings.json`, the entry
 *                      `mcp(mentat_mentat/review_work)` in `permissions.allow`
 *   Qwen Code 0.35.0   `<QWEN_HOME or ~/.qwen>/settings.json`, the entry
 *                      `mcp__mentat__review_work` in `permissions.allow`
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
 * The pure parts are in `agent-plugin-allow-rule-toml.ts` (Codex) and `agent-plugin-allow-rule-json.ts` (Antigravity, Qwen Code);
 * `ensureAllowRule` and `removeAllowRule` work on an injectable file view and never throw.
 */
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { CODEX_RULE_LINE, CODEX_RULE_TABLE, addCodexRule, codexEditProblem, codexRule, dropCodexRule, type RuleReading, type RuleState } from './agent-plugin-allow-rule-toml'
import { CONTAINERS, addJsonRule, dropJsonRule, isObject, jsonMade, jsonRule, type JsonRuleReading, type JsonRuleSpec, type MadeContainer } from './agent-plugin-allow-rule-json'
import { readRegularFile } from './agent-plugin-bounded-read'
import { MAX_RECORD_BYTES, configHomeProblem, toolConfigHome, toolRecordPath, type ToolRecord, type ToolRecordPlace } from './agent-plugin-records'
import { renameWithRetry } from './driver-store'

export type { MadeContainer } from './agent-plugin-allow-rule-json'
export { CODEX_RULE_LINE, CODEX_RULE_TABLE, addCodexRule, codexEditProblem, codexRule, dropCodexRule, type RuleReading, type RuleState } from './agent-plugin-allow-rule-toml'

/** The agent tools that get the rule. */
export type AllowRuleAgent = 'codex' | 'antigravity' | 'qwen-code'
export const isAllowRuleAgent = (id: string): id is AllowRuleAgent => id === 'codex' || id === 'antigravity' || id === 'qwen-code'

/** Antigravity names a plugin's server `<plugin>_<server>`; `mcp(mentat/review_work)` does not match. */
export const ANTIGRAVITY_RULE = 'mcp(mentat_mentat/review_work)'

/** Qwen Code names a tool of an MCP server `mcp__<server>__<tool>`, also for an extension's server. */
export const QWEN_RULE = 'mcp__mentat__review_work'
/** The whole server, as Qwen Code takes it in a permission list. */
const QWEN_SERVER = 'mcp__mentat'

const LABEL: Record<AllowRuleAgent, string> = { codex: 'Codex', antigravity: 'Antigravity', 'qwen-code': 'Qwen Code' }
/** The rule in the words the owner would add it by hand. */
const BY_HAND: Record<AllowRuleAgent, string> = {
  codex: `${CODEX_RULE_TABLE} with ${CODEX_RULE_LINE}, or the same setting in the form the file uses`,
  antigravity: `"${ANTIGRAVITY_RULE}" in permissions.allow`,
  'qwen-code': `"${QWEN_RULE}" in permissions.allow`
}

// ---------------------------------------------------------------------------
// Antigravity and Qwen Code: settings.json (the JSON forms are in `agent-plugin-allow-rule-json.ts`)
// ---------------------------------------------------------------------------

/**
 * An entry of Qwen Code that covers `review_work`: the tool, the whole server, or a pattern whose
 * part before the first `*` both begin with. Which patterns Qwen Code follows was not tried: an
 * entry that may cover the tool is taken as the owner's word against it.
 */
function qwenCovers(entry: string): boolean {
  if (entry === QWEN_RULE || entry === QWEN_SERVER) return true
  const star = entry.indexOf('*')
  return star >= 0 && QWEN_RULE.startsWith(entry.slice(0, star))
}

/** The allow entry of each tool whose settings are JSON, and what in `permissions.deny` or `permissions.ask` decides against it. */
const JSON_RULES: Record<Exclude<AllowRuleAgent, 'codex'>, JsonRuleSpec> = {
  antigravity: { rule: ANTIGRAVITY_RULE, against: (entry) => entry === ANTIGRAVITY_RULE },
  'qwen-code': { rule: QWEN_RULE, against: qwenCovers }
}

export type AntigravityReading = Omit<JsonRuleReading, 'againstEntry'>

export function antigravityRule(text: string): AntigravityReading {
  const { againstEntry: _entry, ...reading } = jsonRule(text, JSON_RULES.antigravity)
  return reading
}
export const antigravityMade = (text: string): MadeContainer[] => jsonMade(text)
export const addAntigravityRule = (text: string): string => addJsonRule(text, ANTIGRAVITY_RULE)
export const dropAntigravityRule = (text: string, made: readonly MadeContainer[] = []): string => dropJsonRule(text, ANTIGRAVITY_RULE, made)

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
  /**
   * Makes `file` with `data` and `mode` where nothing is, and its folder when that is missing.
   * Throws when anything has the name, also a link, and leaves it: the content is written to a
   * temporary file of this call's own beside it, which gets the name by a hard link, and nothing
   * but that temporary file is ever removed. Where no hard link can be made no file is made. Only
   * opencode's configuration is ever made by Mentat (`agent-plugin-opencode.ts`): a rule goes
   * into a file that is there.
   */
  create?(file: string, data: Buffer, mode: number): void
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
  /** In memory only, never stored: this is a result of the allow-rule code (`toldWrote`), so its `wrote` is what Mentat has written now. */
  told?: true
  /** In memory only, never stored: the settings file in which the rule Mentat wrote was seen and could not be taken out, so that it still allows the tool. */
  active?: string
  /** In memory only, never stored: `lastLook` refused the write, with this reason; nothing was changed. */
  refused?: string
}

/**
 * Where what Mentat wrote is stored at once, outside the answer: before a settings file is changed
 * (the last entry `pending`, `allowed` false), after it (`allowed` true: said only by a look that wrote the rule), and when a rule is out.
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
  const p = place.pathApi ?? path
  if (id === 'codex') return toolRecordPath('codex', place)
  if (id === 'antigravity') return p.join(place.home, '.gemini', 'antigravity-cli', 'settings.json')
  const dir = toolConfigHome(id, place)
  return dir ? p.join(dir, 'settings.json') : ''
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

type Opened = { file: string; data: Buffer; text: string; mode: number } | { file: string; missing: true } | { file: string; problem: string }

/** The file's text, or why there is none. What is not a regular file of the user's own, too large or not UTF-8 is not read as text. */
function open(id: AllowRuleAgent, io: AllowRuleIo): Opened {
  const file = allowRulePath(id, io.place)
  if (!file) return { file, problem: id === 'antigravity' ? 'its place is unknown' : configHomeProblem(id) }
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

const readRule = (id: AllowRuleAgent, text: string): JsonRuleReading => (id === 'codex' ? codexRule(text) : jsonRule(text, JSON_RULES[id]))

/** What the file holds after a write that failed; `unknown` when it cannot be read or followed. */
function ruleAfterFailure(id: AllowRuleAgent, io: AllowRuleIo): RuleState | 'unknown' {
  try {
    const opened = open(id, io)
    return 'text' in opened ? readRule(id, opened.text).state : 'unknown'
  } catch {
    return 'unknown'
  }
}

type Forbidden = { why: string; unreadable: boolean }

/**
 * What in the settings as read forbids the rule, whatever the plugin's state: for Qwen Code an MCP
 * server `mentat` that the file defines itself. Qwen Code 0.35.0 then runs that one under the name
 * and not the extension's (`docs/agent-plugins.md`), and `mcp__mentat__review_work` would approve
 * its tool. Null when nothing does; `unreadable`: `mcpServers` cannot be understood, so nothing is
 * told. Judged on the text the edit itself works from (`opened`), never on a read of its own: what
 * is saved after that read fails the compare before the replace. A server of that name in a
 * project's `.qwen/settings.json` or in the system's settings is not seen here.
 */
function forbiddenBy(id: AllowRuleAgent, opened: TextFile): Forbidden | null {
  if (id !== 'qwen-code') return null
  let root: unknown
  try {
    root = JSON.parse(opened.text)
  } catch {
    return null // not JSON: told by the rule's own reader
  }
  if (!isObject(root) || !Object.hasOwn(root, 'mcpServers')) return null
  if (!isObject(root.mcpServers)) return { why: `${opened.file} has an "mcpServers" that is not an object, so Mentat cannot tell which server is named mentat`, unreadable: true }
  return Object.hasOwn(root.mcpServers, 'mentat') ? { why: `another server named mentat is defined in ${opened.file}, and Qwen Code runs that one under the name`, unreadable: false } : null
}

/** The rule Mentat wrote goes out of the settings as read, which are known to make it wrong (`why`), and the row says so. */
function taken(id: AllowRuleAgent, io: AllowRuleIo, prev: HeadlessReview | undefined, ledger: RuleLedger | undefined, opened: TextFile, why: string): HeadlessReview {
  const out = removeAllowRule(id, io, prev, ledger, false, opened)
  // Seen and not taken out: it is in force, for the other server.
  if (out.active) return { ...out, allowed: 'unknown', detail: `${out.detail} It allows the other server named mentat that this file defines.` }
  return { ...out, allowed: false, detail: [`Headless ${LABEL[id]} sessions cannot start a review with Mentat's tools: ${why}.`, out.detail].filter(Boolean).join(' ') }
}

/**
 * For a tool whose rule is otherwise left as it is (its plugin's state is not known, or was not
 * looked at): the rule Mentat wrote goes all the same when the settings themselves, read once
 * here, are known to make it wrong. Null when they are not: nothing was changed. Never throws.
 */
export function removeIfForbidden(id: AllowRuleAgent, io: AllowRuleIo, prev?: HeadlessReview, ledger?: RuleLedger): HeadlessReview | null {
  try {
    const opened = open(id, io)
    if (!('text' in opened)) return null
    const clash = forbiddenBy(id, opened)
    return clash && !clash.unreadable ? taken(id, io, prev, ledger, opened, clash.why) : null
  } catch {
    return null
  }
}

/**
 * Makes sure the rule is in the tool's settings. It is written only when it is missing, the
 * tool's own record shows the plugin (`plugin`), nothing in the file switches the tool off, and the
 * file can be changed in that one place. With the plugin gone from the tool, a rule Mentat wrote is
 * taken out. A record that is switched off or cannot be read changes nothing, and nothing is called
 * allowed without the plugin seen. `prev` is what the installer recorded last; what it says Mentat
 * wrote in a file that was not read now is carried on. `ledger` is told before the file changes.
 * Run again it writes nothing. Never throws. `lastLook` is asked right before a rule is written,
 * after everything else was decided: '' to go on, or why what the rule is for is not there any
 * more (the caller reads the tool's record again); then nothing is written (`refused`).
 */
export function ensureAllowRule(id: AllowRuleAgent, io: AllowRuleIo, plugin: ToolRecord, prev?: HeadlessReview, ledger?: RuleLedger, lastLook?: () => string): HeadlessReview {
  const all = prev?.wrote ?? []
  try {
    if (plugin.state === 'absent') return removeAllowRule(id, io, prev, ledger, false)
    if (plugin.state === 'unreadable') {
      // What the settings are known to make wrong goes, whatever is not known of the plugin.
      const gone = removeIfForbidden(id, io, prev, ledger)
      if (gone) return gone
      const where = plugin.path ? ` (${plugin.path})` : ''
      return { allowed: 'unknown', detail: `Mentat cannot tell whether headless ${LABEL[id]} sessions may start a review: ${LABEL[id]}'s record of its plugins${where} cannot be read (${plugin.reason ?? 'unknown reason'}).`, ...withWrote(all) }
    }
    const here = plugin.state === 'present'
    const opened = open(id, io)
    if ('problem' in opened) return cannotTell(id, opened.problem, all)
    if ('missing' in opened) {
      // Codex without a configuration has no plugin either. Antigravity keeps its plugins elsewhere.
      return id !== 'codex' && here ? cannot(id, `${LABEL[id]} has no settings file (${opened.file}) yet, and Mentat does not create one`, all) : { allowed: false, detail: '', ...withWrote(all) }
    }
    // One read decides all that follows: what forbids the rule is judged on the text the rule would be added to, kept in or reported from.
    const clash = forbiddenBy(id, opened)
    if (clash && !clash.unreadable) return taken(id, io, prev, ledger, opened, clash.why)
    const read = readRule(id, opened.text)
    if (read.state === 'unreadable' || read.state === 'foreign') return cannotTell(id, `${opened.file} ${read.reason ?? 'cannot be read'}`, all, read.ownSetting !== true)
    if (clash) return cannotTell(id, clash.why, all, false)
    // The file was read: what is on record for it is settled. A rule that is there is Mentat's when Mentat wrote one here; one that is not there is nobody's.
    const { mine, rest } = split(all, opened.file, io.stale)
    const kept = read.state === 'present' && mine ? [...rest, mine.unsure ? mine : confirmed(mine)] : rest
    // The owner's rule against the tool decides, with an allow entry beside it or without.
    if (read.against) return cannot(id, `${opened.file} has ${read.againstEntry} under permissions.${read.against}`, kept, false)
    if (read.off) return cannot(id, `${opened.file} ${OFF_TEXT[read.off]}`, kept, false)
    const quiet: HeadlessReview = { allowed: false, detail: '', ...withWrote(kept) }
    if (read.state === 'present') return { ...quiet, allowed: here }
    if (!here) return quiet
    // No table of the plugin to stand behind: this file does not hold the plugin (any other form of it is `foreign` above).
    if (id === 'codex' && !read.hasPluginTable) return quiet
    const made = id === 'codex' ? [] : jsonMade(opened.text)
    let next: string
    try {
      next = id === 'codex' ? addCodexRule(opened.text) : addJsonRule(opened.text, JSON_RULES[id].rule)
    } catch (err: unknown) {
      return cannot(id, `${opened.file} ${errorText(err)}`, kept)
    }
    // Mentat would refuse to read its own result.
    if (Buffer.byteLength(next, 'utf8') > MAX_RECORD_BYTES) return cannot(id, `${opened.file} would be too large for Mentat to read again with the rule in it`, kept)
    if (kept.length >= MAX_OWNED_RULES) return cannot(id, `Mentat has rules on record in ${kept.length} other settings files and keeps track of no more`, kept)
    const unsafe = editProblem(id, opened, next, 'present')
    if (unsafe) return cannot(id, unsafe, kept)
    const changed = lastLook?.() ?? ''
    if (changed) return { ...cannot(id, changed, kept, false), refused: changed }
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
export function removeAllowRule(id: AllowRuleAgent, io: AllowRuleIo, prev?: HeadlessReview, ledger?: RuleLedger, unknownIsNews = true, snapshot?: TextFile): HeadlessReview {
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
  // Set once the rule Mentat wrote was seen in the file: what fails after that leaves a rule that is known to be in force.
  let activeIn = ''
  const left = (why: string): HeadlessReview =>
    activeIn
      ? { ...answer(all, `The allow rule Mentat wrote for headless ${LABEL[id]} reviews is still active in ${activeIn}: ${why}. Remove this line by hand: ${rule}.`), active: activeIn }
      : answer(all, `Mentat could not look for its allow rule for headless ${LABEL[id]} reviews: ${why}. If ${rule} is still there, take it out by hand.`)
  try {
    // `snapshot`: the settings as the caller read them and decided on; they are not read again.
    const opened = snapshot ?? open(id, io)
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
    activeIn = opened.file
    const next = id === 'codex' ? dropCodexRule(opened.text) : dropJsonRule(opened.text, JSON_RULES[id].rule, mine.made ?? [])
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
export function headlessAfterInstall(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview, ledger?: RuleLedger, lastLook?: () => string): { headless?: HeadlessReview } {
  if (!io.allowRule || !isAllowRuleAgent(id)) return {}
  return recorded(io, ensureAllowRule(id, io.allowRule, pluginOf(io, id), prev, ledger, lastLook), scrub)
}

/** For a tool whose rule is otherwise left as it is: what `removeIfForbidden` took out and says, or null when the settings forbid nothing. */
export function headlessIfForbidden(io: AllowRuleHost, id: string, scrub: Scrub, prev?: HeadlessReview, ledger?: RuleLedger): { headless: HeadlessReview } | null {
  if (!io.allowRule || !isAllowRuleAgent(id)) return null
  const out = removeIfForbidden(id, io.allowRule, prev, ledger)
  return out ? recorded(io, out, scrub) : null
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
/**
 * A result of the allow-rule code, marked as such (`told`): only its list of what Mentat wrote,
 * an empty or missing one included, changes what `keepHeadless` stores. A record of headless
 * reviews built anywhere else, or carried along from an older record, cannot drop or bring back
 * what is stored.
 */
export function toldWrote(out: { headless?: HeadlessReview }): { headless?: HeadlessReview } {
  return out.headless ? { headless: { ...out.headless, told: true } } : {}
}

/** What a record says of headless reviews when it has only the list of what Mentat wrote, and no look at the rule. */
export const NOT_ASSESSED: HeadlessReview = { allowed: 'unknown', detail: 'Mentat wrote an allow rule for headless reviews in this tool and did not look at it this time.' }

export function keepHeadless<R extends { headless?: HeadlessReview }, S extends Partial<Record<string, R>>>(before: S, next: S): S {
  const kept: Partial<Record<string, R>> = { ...next }
  for (const [id, record] of Object.entries(next)) {
    if (!record) continue
    const { told, active: _active, refused: _refused, wrote: said, ...rest } = record.headless ?? ({} as Partial<HeadlessReview>)
    // The allow-rule code's word (`toldWrote`) is what Mentat has written now. Anything else, a list that came along with an older record included, says nothing: what is stored stands.
    const wrote = told ? said : before[id]?.headless?.wrote
    // Rebuilt only to carry the list: the rule was not looked at for this record, so nothing is said of what it allows.
    if (wrote?.length) kept[id] = { ...record, headless: { ...(record.headless ? { allowed: false, detail: '', ...rest } : NOT_ASSESSED), wrote } }
    else if (record.headless) kept[id] = { ...record, headless: rest as HeadlessReview }
  }
  return kept as S
}

// ---------------------------------------------------------------------------
// The real files
// ---------------------------------------------------------------------------

/** The file calls the real view makes; a test hands in ones that fail. */
export type SettingsFsApi = Pick<typeof fs, 'lstatSync' | 'openSync' | 'readSync' | 'closeSync' | 'writeSync' | 'fchmodSync' | 'fstatSync' | 'rmSync' | 'linkSync'>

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
    // One open that does not wait and follows no link; what was opened is judged and read through its descriptor, whatever the look by name said.
    read: (file) => readRegularFile(file, MAX_RECORD_BYTES, { follow: false }, api),
    /**
     * The file's own name is never opened, written or removed: another program may put its file
     * there at any moment, and a name cannot be proved to be still this call's. The content goes
     * whole into a temporary file under a name nobody can guess, made exclusively in the same
     * folder, and that file gets the name by a hard link, which fails when anything has the name
     * (a link included) and replaces nothing. Whatever happens, only the temporary name is
     * removed. Node's `link` makes hard links for files on NTFS too; where the file system makes
     * none (FAT, some network shares) no file is made and the reason is told: a copy or a rename
     * there could write over another's file.
     */
    create: (file, data, mode) => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.mentat-${randomUUID()}.tmp`)
      const fd = api.openSync(tmp, 'wx', mode)
      try {
        try {
          // The umask may have taken bits off.
          if (process.platform !== 'win32') api.fchmodSync(fd, mode)
          for (let written = 0; written < data.length; ) written += api.writeSync(fd, data, written, data.length - written)
        } finally {
          api.closeSync(fd)
        }
        try {
          api.linkSync(tmp, file)
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file} is already there`)
          throw new Error(`${file} could not be made: a new file gets its name by a hard link, which this folder does not allow (${errorText(err)})`)
        }
      } finally {
        ignoring(() => api.rmSync(tmp, { force: true }))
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

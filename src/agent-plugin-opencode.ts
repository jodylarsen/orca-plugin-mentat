/**
 * The plugin in opencode. opencode has no plugin of this kind and no command to take one out:
 * Mentat's part is two entries in opencode's global configuration file, the MCP server
 * `mcp.servers.mentat` and the folder of the plugin's skills in the list `skills`, both pointing
 * at the stable copy (opencode 2.7.0, `docs/agent-plugins.md`). No opencode command is run: some
 * of them start a background service.
 *
 * The file is the owner's, edited by hand and by opencode itself, with comments:
 *   - it is read once, bounded, never through a link, and must be UTF-8;
 *   - what is changed is worked out by `agent-plugin-opencode-edit.ts`, which keeps every other
 *     byte, proves each result and refuses what it cannot edit safely;
 *   - it is written only in the place of the very bytes that were read (`SettingsFiles.replace`),
 *     or made where nothing was (`create`), and read back afterwards;
 *   - a server named `mentat` that Mentat did not write is the owner's: an install beside it is
 *     refused, a removal leaves it and says so.
 * What is Mentat's own is told by its record (`identity`: the servers and skills folders it wrote,
 * and for each file, by its path, the containers it made in it) and by what it writes today. opencode reads two
 * files; Mentat writes one of them in a run. An entry of its own in the other file stays as it
 * is, and stays its own: what the record says of it is kept for as long as that file holds it
 * (`keptFor`), so that it never reads as another's and Remove takes it out.
 */
import * as path from 'node:path'
import type { SettingsFiles } from './agent-plugin-allow-rule'
import { AGENT_PLUGIN_NAME } from './agent-plugin-copy'
import { opencodeEntries, withMentat, withoutMentat, type OpencodeEntries, type OpencodeWant } from './agent-plugin-opencode-edit'
import { canonicalJson, type ToolRecord, type ToolRecordPlace } from './agent-plugin-records'
import type { PlaceResult } from './agent-plugin-run'

export interface OpencodeIo {
  files: SettingsFiles
  place: ToolRecordPlace
}

/** opencode reads both from its configuration folder; Mentat writes into the first that is there. */
const FILES = ['opencode.json', 'opencode.jsonc'] as const
/** The containers Mentat makes for its entries (`agent-plugin-opencode-edit.ts`). */
const CONTAINERS = ['mcp', 'mcp.servers', 'skills'] as const
/** Far larger than a configuration file; a larger one is not read. */
export const MAX_OPENCODE_BYTES = 1024 * 1024
/** A file Mentat makes is the owner's alone, and holds only what Mentat puts into it. */
const NEW_FILE_MODE = 0o600
const NEW_FILE = '{}\n'

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * opencode's global configuration folder: `OPENCODE_CONFIG_DIR`, else `opencode` under
 * `XDG_CONFIG_HOME`, else under `.config` in the home folder. A variable or a home folder that is
 * no absolute path gives no folder, and why.
 */
export function opencodeConfigDir(place: ToolRecordPlace): { dir: string; problem: string } {
  const p = place.pathApi ?? path
  for (const [variable, under] of [['OPENCODE_CONFIG_DIR', ''], ['XDG_CONFIG_HOME', 'opencode']] as const) {
    const moved = place.env[variable]
    if (!moved) continue
    if (!p.isAbsolute(moved)) return { dir: '', problem: `${variable} is not an absolute path` }
    return { dir: under ? p.join(moved, under) : moved, problem: '' }
  }
  if (!place.home || !p.isAbsolute(place.home)) return { dir: '', problem: 'the home folder is not an absolute path' }
  return { dir: p.join(place.home, '.config', 'opencode'), problem: '' }
}

/** What Mentat writes: a local server that starts node with the review tool's arguments (none without the review tools), and the skills folder of the stable copy. */
export function opencodeWant(stableDir: string, mcp: { readonly args: readonly string[] } | null, pathApi: Pick<typeof path, 'join'> = path): OpencodeWant {
  return { server: mcp ? { type: 'local', command: ['node', ...mcp.args] } : null, skills: pathApi.join(stableDir, AGENT_PLUGIN_NAME, 'skills') }
}

const SERVER = 's:'
const SKILLS = 'k:'
const MADE = 'm:'
const parts = (identity: readonly string[], mark: string): string[] => identity.filter((part) => part.startsWith(mark)).map((part) => part.slice(mark.length))
const unique = (list: readonly string[]): string[] => [...new Set(list)]

/**
 * What counts as Mentat's own in opencode's configuration: the servers and skills folders it
 * wrote, in whichever file, and the containers it made, each for the one file it made it in
 * (`made`: `<path of the file>:<container>`, as the record has them). A container of the same
 * name in another file is the owner's.
 */
export interface OpencodeOwnAll {
  servers: readonly string[]
  skills: readonly string[]
  made: readonly string[]
  /** The servers the record says Mentat wrote, without the one it writes today: with one, a server was there once, whatever else the record says. */
  wrote: readonly string[]
}

/**
 * What counts as Mentat's own: what its record says it wrote (`identity`), and what it writes
 * today. The containers it made are told by the record alone.
 */
export function opencodeOwn(identity: readonly string[] | undefined, want: OpencodeWant): OpencodeOwnAll {
  const stored = identity ?? []
  return {
    servers: unique([...parts(stored, SERVER), ...(want.server ? [canonicalJson(want.server)] : [])]),
    skills: unique([...parts(stored, SKILLS), want.skills]),
    made: unique(parts(stored, MADE)),
    wrote: unique(parts(stored, SERVER))
  }
}

const markOf = (file: string, container: string): string => `${file}:${container}`
/** The containers the record says Mentat made in the file at `file`, by its whole path. A mark of any other form, or for another file, says nothing here. */
const madeIn = (own: OpencodeOwnAll, file: string): string[] => CONTAINERS.filter((container) => own.made.includes(markOf(file, container)))
/** Mentat's own as the edits of one file see it: with the containers it made in that file only. */
const ownIn = (own: OpencodeOwnAll, file: string): { servers: readonly string[]; skills: readonly string[]; made: readonly string[] } => ({ servers: own.servers, skills: own.skills, made: madeIn(own, file) })
const marksOf = (file: string, made: readonly string[]): string[] => unique(made).map((one) => `${MADE}${markOf(file, one)}`)

/** The record before a write: what was Mentat's and what it is about to write, either of which may be in a file when the worker stops. The containers are those known so far: one more is on record only once it was read back. */
const intentOf = (own: OpencodeOwnAll): string[] => [...own.servers.map((one) => `${SERVER}${one}`), ...own.skills.map((one) => `${SKILLS}${one}`), ...own.made.map((one) => `${MADE}${one}`)]

/** One configuration file as read now. */
interface Seen {
  file: string
  /** The bytes that were read; null when there is no file. */
  data: Buffer | null
  text: string
  mode: number
  entries: OpencodeEntries
  /** Why the file cannot be used; then nothing else here counts. */
  problem: string
}

const NOTHING: OpencodeEntries = { skills: [] }

/** A regular file of the user's own, of bounded size, in UTF-8, that reads as a configuration the edits cover; else why not. Never throws. */
function readOne(files: SettingsFiles, file: string): Seen {
  const bad = (problem: string): Seen => ({ file, data: null, text: '', mode: 0, entries: NOTHING, problem })
  try {
    const looked = files.look(file)
    if (looked.kind === 'missing') return { file, data: null, text: '', mode: 0, entries: NOTHING, problem: '' }
    if (looked.kind !== 'file') return bad('is a link, a folder or a file of another user')
    if (looked.size > MAX_OPENCODE_BYTES) return bad('is too large')
    const data = files.read(file)
    if (data.length > MAX_OPENCODE_BYTES) return bad('is too large')
    let text: string
    try {
      // The byte order mark stays in the text, so that the text is the file's bytes and nothing else.
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    } catch {
      return bad('is not UTF-8')
    }
    return { file, data, text, mode: looked.mode, entries: opencodeEntries(text), problem: '' }
  } catch (err: unknown) {
    return bad(errorText(err).startsWith('it ') ? errorText(err).slice(3) : `cannot be read (${errorText(err)})`)
  }
}

function readAll(io: OpencodeIo): { dir: string; seen: Seen[]; problem: string } {
  const { dir, problem } = opencodeConfigDir(io.place)
  if (problem) return { dir: '', seen: [], problem }
  const p = io.place.pathApi ?? path
  const seen = FILES.map((name) => readOne(io.files, p.join(dir, name)))
  const broken = seen.find((one) => one.problem)
  return { dir, seen, problem: broken ? `${broken.file} ${broken.problem}` : '' }
}

/** Whether a file holds something of Mentat's own. */
const holdsOwn = (entries: OpencodeEntries, own: OpencodeOwnAll): boolean => (entries.server !== undefined && own.servers.includes(entries.server)) || entries.skills.some((one) => own.skills.includes(one))
/** Whether the entry under the present key is there and not Mentat's: another entry, or one with a key twice inside it. */
const foreignEntry = (entries: OpencodeEntries, own: OpencodeOwnAll): boolean => entries.serverTwice === true || (entries.server !== undefined && !own.servers.includes(entries.server))
/** Whether a file holds a server named `mentat` that is not Mentat's, under either key. */
const holdsForeign = (entries: OpencodeEntries, own: OpencodeOwnAll): boolean => entries.oldKeyServer === true || foreignEntry(entries, own)

/** Which entries named `mentat` in a file are not Mentat's, and why each is not, for what the owner is told after a Remove. */
function foreignIn(one: Seen, own: OpencodeOwnAll): string[] {
  const old = one.entries.oldKeyServer ? [`mcp.mentat in ${one.file} (the old key, which Mentat never writes)`] : []
  const why = one.entries.serverTwice ? 'a key is there twice inside it' : 'Mentat did not write it'
  return [...old, ...(foreignEntry(one.entries, own) ? [`mcp.servers.mentat in ${one.file} (${why})`] : [])]
}

const BY_HAND_ARGS = '<args>'

/**
 * The first opencode that reads what Mentat writes (`mcp.servers`, `skills` as a list): 1.18.24
 * of the 1.x line, and every 2.x. An older one refuses the whole configuration for them
 * (`docs/agent-plugins.md`, "Which opencode reads Mentat's entries").
 */
export const OPENCODE_SINCE = '1.18.24'

/**
 * Why a start puts nothing into a configuration that has nothing of Mentat's. Which opencode is
 * on PATH cannot be told without starting it (an install by its script or of its one-file
 * program has no package file beside it), so the first entries wait for the owner's press;
 * entries of Mentat's that are there are in that form already, and a start keeps them current.
 */
export const OPENCODE_FIRST_INSTALL = `Mentat writes its entries in the form opencode ${OPENCODE_SINCE} and later read (mcp.servers and a list of skills folders). An older opencode does not load a configuration that has them, and Mentat cannot tell the version of the one on PATH without starting it. Press Install if yours is ${OPENCODE_SINCE} or later`

/**
 * How the owner adds Mentat's entries to opencode's configuration by hand: a snippet in the
 * nested form the file has (never a dotted key, which would be one property of that name), with
 * the skills folder of the stable copy, and where the server's arguments are. They are not in
 * the snippet: what the owner is shown has the home folder written as `~`. The text holds no
 * brace outside the snippet.
 */
export function opencodeByHand(stableDir: string, withServer: boolean, pathApi: Pick<typeof path, 'join'> = path): string {
  const skills = `"skills": [${JSON.stringify(pathApi.join(stableDir, AGENT_PLUGIN_NAME, 'skills'))}]`
  const server = `"mcp": { "servers": { "mentat": { "type": "local", "command": ["node", "${BY_HAND_ARGS}"] } } }`
  const args = ` In place of "${BY_HAND_ARGS}" put the args of "mentat" in ${pathApi.join(stableDir, AGENT_PLUGIN_NAME, '.mcp.json')}, each as a text of its own.`
  const merge = withServer ? 'Where "mcp", "servers" or "skills" is there already, add only the member that is missing inside it.' : 'Where "skills" is there already, add only the member that is missing inside it.'
  return `To add Mentat's entries to opencode by hand, merge this into opencode.json in its configuration folder: { ${withServer ? `${server}, ` : ''}${skills} }${withServer ? args : ''} ${merge}`
}

/**
 * Whether Mentat's entries are in opencode's configuration: `present` with its server or its
 * skills folder in either file, `absent` with neither (also beside another's server), and
 * `unreadable` when a file cannot be read as described above. `path`: the configuration folder.
 */
export function opencodeRecord(io: OpencodeIo, own: OpencodeOwnAll): ToolRecord {
  const { dir, seen, problem } = readAll(io)
  if (problem) return { state: 'unreadable', path: dir, reason: problem }
  return { state: seen.some((one) => holdsOwn(one.entries, own)) ? 'present' : 'absent', path: dir }
}

/** Whether the file shows exactly what was wanted of Mentat's entries; an entry the edit left as it was (`skip`) is not asked about. */
function shows(entries: OpencodeEntries, want: OpencodeWant): boolean {
  const server = want.skip?.server || (want.server ? entries.server === canonicalJson(want.server) : entries.server === undefined)
  return server && (want.skip?.skills || entries.skills.includes(want.skills))
}

const TAKEN_OUT = (what: string): string => `${what} was taken out of opencode's configuration by hand, so Mentat did not put it back. Press Install to have it again.`

/**
 * What a start leaves out because the owner took it out by hand: an entry of Mentat's that was
 * there (by the record) and is in no file now. The other entry is still kept current. A server
 * is new, and goes in, only when the plugin on record had no review tools and no server of
 * Mentat's is on record. `note`: what the row says of it.
 */
function heldAtStart(seen: readonly Seen[], want: OpencodeWant, own: OpencodeOwnAll, atStart: OpencodePutHow['atStart']): { skip: NonNullable<OpencodeWant['skip']>; note: string } {
  if (!atStart) return { skip: {}, note: '' }
  const serverThere = seen.some((one) => one.entries.server !== undefined && own.servers.includes(one.entries.server))
  const skillsThere = seen.some((one) => one.entries.skills.some((folder) => own.skills.includes(folder)))
  const server = want.server !== null && !serverThere && (atStart.hadTools || own.wrote.length > 0)
  const skills = !skillsThere
  const note = [server ? TAKEN_OUT('The server mentat') : '', skills ? TAKEN_OUT("Mentat's skills folder") : ''].filter(Boolean).join(' ')
  return { skip: { ...(server ? { server: true } : {}), ...(skills ? { skills: true } : {}) }, note }
}

/** The record of what is in the written file: what was put there, and of an entry that was held back what was Mentat's before, so that it is held back again. */
function identityAfter(want: OpencodeWant, own: OpencodeOwnAll, file: string, made: readonly string[]): string[] {
  const server = want.skip?.server ? own.wrote.map((one) => `${SERVER}${one}`) : want.server ? [`${SERVER}${canonicalJson(want.server)}`] : []
  const skills = want.skip?.skills ? own.skills.map((one) => `${SKILLS}${one}`) : [`${SKILLS}${want.skills}`]
  return [...server, ...skills, ...marksOf(file, made)]
}

/**
 * What stays on record for a file this run did not write and that still holds an entry of
 * Mentat's own: the very server and skills folders it holds, and the containers Mentat made in it.
 * Without it an entry Mentat wrote before its server's command changed would read as another's.
 */
function keptFor(other: Seen, own: OpencodeOwnAll, made: readonly string[] = madeIn(own, other.file)): string[] {
  if (other.data === null || other.problem || !holdsOwn(other.entries, own)) return []
  const server = ownServerIn(other, own) ? [`${SERVER}${other.entries.server}`] : []
  return [...server, ...other.entries.skills.filter((one) => own.skills.includes(one)).map((one) => `${SKILLS}${one}`), ...marksOf(other.file, made)]
}

const ownServerIn = (one: Seen, own: OpencodeOwnAll): boolean => one.entries.server !== undefined && own.servers.includes(one.entries.server)

/** A server of Mentat's own in a file this run does not put its entries in, and the edit that takes it out. */
interface Strip {
  one: Seen
  edit: ReturnType<typeof withMentat>
}

/**
 * A plugin without the review tools has no server: the ones Mentat wrote go out of every file,
 * not only the one this run edits. The skills folder in such a file is left as it is.
 */
function stripsFor(seen: readonly Seen[], target: Seen, want: OpencodeWant, own: OpencodeOwnAll): Strip[] {
  if (want.server !== null) return []
  const others = seen.filter((one) => one !== target && one.data !== null && !one.problem && ownServerIn(one, own))
  return others.map((one) => ({ one, edit: withMentat(one.text, { server: null, skills: want.skills, skip: { skills: true } }, ownIn(own, one.file)) }))
}

/** Takes those servers out. Returns what is on record for their files afterwards, and for each server that stays where it is and why: it is Mentat's still. */
function runStrips(io: OpencodeIo, strips: readonly Strip[], own: OpencodeOwnAll): { identity: string[]; problems: string[] } {
  const identity: string[] = []
  const problems: string[] = []
  for (const { one, edit } of strips) {
    const stays = (why: string): void => {
      problems.push(`${one.file} still has the server Mentat wrote before: ${why}`)
      identity.push(...keptFor(one, own))
    }
    if (edit.problem !== undefined) {
      stays(edit.problem)
      continue
    }
    const failed = edit.changed ? writeOne(io.files, one, edit.text) : ''
    const now = readOne(io.files, one.file)
    if (failed) stays(failed)
    else if (now.problem || now.entries.server !== undefined) stays('it is there, or the file cannot be read, right after Mentat took it out')
    else identity.push(...keptFor(now, own, edit.made))
  }
  return { identity, problems }
}

/** Writes the edited text of the file this run puts its entries in, reads it back, and says what came of it. */
function writeTarget(io: OpencodeIo, target: Seen, text: string, want: OpencodeWant, identity: string[], intent: string[]): PlaceResult {
  const failed = writeOne(io.files, target, text)
  const now = readOne(io.files, target.file)
  const there = !now.problem && now.data !== null && shows(now.entries, want)
  if (there && !failed) return { problem: '', acted: true, identity }
  // The entries are there all the same: what went wrong is told, and they are on record as Mentat's.
  if (there) return { problem: `${target.file} has Mentat's entries, but: ${failed}`, acted: true, identity }
  // The write was refused and the file, read again, does not show it: nothing of this run is in it, and the record stays as it was.
  if (failed && !now.problem) return { problem: `${target.file} was not changed: ${failed}`, acted: false }
  const why = failed ? `could not be written (${failed}) and cannot be read now` : 'was changed by another right after Mentat wrote it'
  return { problem: `${target.file} ${why}, so Mentat cannot tell whether its entries are there`, acted: true, identity: intent }
}

/** Writes `text` in the place of what was read, or makes the file where none was. Returns '' or why it was not written. */
function writeOne(files: SettingsFiles, target: Seen, text: string): string {
  try {
    const data = Buffer.from(text, 'utf8')
    if (target.data !== null) files.replace(target.file, data, { mode: target.mode, was: target.data })
    else if (files.create) files.create(target.file, data, NEW_FILE_MODE)
    else return 'this Mentat cannot make a settings file'
    return ''
  } catch (err: unknown) {
    return errorText(err)
  }
}

/** How a put goes about it. */
export interface OpencodePutHow {
  /** Puts on record what may be Mentat's from now on, right before the write: '' or why it could not, and then nothing is written. */
  intent(identity: string[]): string
  /** What the owner is told to add where Mentat does not edit. */
  byHand: string
  /**
   * Set when Mentat starts and nobody pressed Install: such a run only keeps current what is
   * there. `hadTools`: whether the plugin on record had the review tools.
   */
  atStart?: { hadTools: boolean }
}

/**
 * Puts Mentat's entries into the configuration: into the file that holds them already, else the
 * first that is there, else a new `opencode.json`. At a start (`how.atStart`) only where a file
 * holds something of Mentat's, in the very read the edit is made from: what was there a moment
 * ago, when the run was decided, does not count, so that a file another saved since gets no
 * first entries and none is made. Never throws.
 */
export function opencodePut(io: OpencodeIo, wanted: OpencodeWant, own: OpencodeOwnAll, how: OpencodePutHow): PlaceResult {
  const refused = (why: string): PlaceResult => ({ problem: `${why}. ${how.byHand}`, acted: false })
  try {
    const { dir, seen, problem } = readAll(io)
    if (!dir) return { problem: `opencode's configuration cannot be found: ${problem}`, acted: false }
    if (problem) return refused(`${problem}, so Mentat left opencode's configuration as it is`)
    const foreign = seen.find((one) => holdsForeign(one.entries, own))
    if (foreign) return refused(`a server named mentat is in ${foreign.file} that Mentat did not write, so Mentat changed nothing. Rename or remove it and press Install`)
    const mine = seen.find((one) => one.data !== null && holdsOwn(one.entries, own))
    if (how.atStart && !mine) return { problem: OPENCODE_FIRST_INSTALL, acted: false }
    const target = mine ?? seen.find((one) => one.data !== null) ?? seen[0]
    const held = heldAtStart(seen, wanted, own, how.atStart)
    const want: OpencodeWant = { ...wanted, skip: held.skip }
    // With an entry held back the file does not have what the plugin brings: the step says what it has.
    const said = held.note ? { note: held.note, holds: { server: wanted.server !== null && !held.skip.server, skills: !held.skip.skills } } : {}
    // A container in a file that holds nothing of Mentat's is the owner's, whatever the record says Mentat once made there: such a mark is from before the file was written again.
    const ownHere = mine ? ownIn(own, target.file) : { ...ownIn(own, target.file), made: [] }
    const edit = withMentat(target.data === null ? NEW_FILE : target.text, want, ownHere)
    if (edit.problem !== undefined) return refused(`${target.file}: ${edit.problem}`)
    const strips = stripsFor(seen, target, want, own)
    const others = seen.filter((one) => one !== target && !strips.some((strip) => strip.one === one))
    const identity = unique([...identityAfter(want, own, target.file, edit.made), ...others.flatMap((one) => keptFor(one, own))])
    const asItIs = target.data !== null && !edit.changed
    if (asItIs && !strips.length) return { problem: '', acted: true, identity, ...said }
    // Before anything is put on record or written: a file Mentat could not read afterwards is not written.
    if (!asItIs && Buffer.byteLength(edit.text, 'utf8') > MAX_OPENCODE_BYTES) return refused(`${target.file} would be larger than Mentat reads (${MAX_OPENCODE_BYTES} bytes) with Mentat's entries in it, so Mentat left it as it is`)
    const intent = intentOf(own)
    const unstored = how.intent(intent)
    if (unstored) return { problem: unstored, acted: false }
    const first: PlaceResult = asItIs ? { problem: '', acted: true, identity } : writeTarget(io, target, edit.text, want, identity, intent)
    // The servers in the other files are Mentat's on record until they are out: also when this file did not go well, and they were not tried.
    const untried = strips.flatMap((strip) => keptFor(strip.one, own))
    if (first.problem) return first.identity ? { ...first, identity: unique([...first.identity, ...untried]) } : first
    const stripped = runStrips(io, strips, own)
    return { problem: stripped.problems.join('; '), acted: true, identity: unique([...identity, ...stripped.identity]), ...said }
  } catch (err: unknown) {
    return { problem: `opencode's configuration could not be changed (${errorText(err)})`, acted: true }
  }
}

/**
 * Takes Mentat's entries out of every configuration file that holds one, with the containers it
 * made there. Another's server named `mentat` stays, and `note` says where. A file without
 * anything of Mentat's is not touched. `acted`: something was written, or nothing was wrong.
 * `identity`, with a problem: what is Mentat's on record from now on, which is what it was
 * without the containers of every file that is cleared or holds nothing of Mentat's. Such a
 * file's containers are the owner's when it is written again. Never throws.
 */
export function opencodeRemove(io: OpencodeIo, own: OpencodeOwnAll): PlaceResult {
  try {
    const { dir, seen, problem } = readAll(io)
    if (!dir) return { problem: `opencode's configuration cannot be found: ${problem}`, acted: false }
    const problems: string[] = []
    const left: string[] = []
    /** The files that may still hold something of Mentat's. */
    const unsettled: string[] = []
    let wrote = false
    for (const one of seen) {
      const before = problems.length
      if (one.problem) {
        problems.push(`${one.file} ${one.problem}, so Mentat cannot tell whether its entries are in it`)
        unsettled.push(one.file)
        continue
      }
      left.push(...foreignIn(one, own))
      if (one.data === null || !holdsOwn(one.entries, own)) continue
      const edit = withoutMentat(one.text, ownIn(own, one.file))
      if (edit.problem !== undefined) {
        problems.push(`${one.file}: ${edit.problem}`)
        unsettled.push(one.file)
        continue
      }
      const failed = edit.changed ? writeOne(io.files, one, edit.text) : ''
      const now = readOne(io.files, one.file)
      wrote = wrote || (edit.changed && !failed)
      if (failed) problems.push(`${one.file}: ${failed}`)
      else if (now.problem || holdsOwn(now.entries, own)) problems.push(`${one.file} still holds Mentat's entries, or cannot be read, right after Mentat took them out`)
      if (problems.length > before) unsettled.push(one.file)
    }
    const note = left.length ? `A server named mentat that is not Mentat's was left where it is: ${left.join(' and ')}` : ''
    const identity = problems.length ? [...own.servers.map((one) => `${SERVER}${one}`), ...own.skills.map((one) => `${SKILLS}${one}`), ...unsettled.flatMap((file) => marksOf(file, madeIn(own, file)))] : undefined
    return { problem: problems.join('; '), acted: wrote || !problems.length, ...(note ? { note } : {}), ...(identity ? { identity } : {}) }
  } catch (err: unknown) {
    return { problem: `opencode's configuration could not be changed (${errorText(err)})`, acted: true }
  }
}

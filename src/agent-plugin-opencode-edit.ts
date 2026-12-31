/**
 * Mentat's two entries in opencode's configuration file, put in and taken out by edits that keep
 * every other byte (`agent-plugin-jsonc-edit.ts`): the MCP server `mcp.servers.mentat` and the
 * plugin's skills folder in the list `skills`. The owner edits this file too, so:
 *   - the file is never written again from what was parsed;
 *   - a server named `mentat` that is not what Mentat wrote (`own.servers`, and what it writes
 *     now) is the owner's: never changed, never taken out, under the present key or the old one
 *     (`mcp.mentat`). The two keys are judged each by itself: an entry under the old key does
 *     not make Mentat's own entry under the present key another's;
 *   - an entry with a key twice inside it, at any depth, is another's whatever it reads as: read
 *     as JSON the later key wins, so the entry would compare as Mentat's and be taken out with
 *     the value the owner wrote before it;
 *   - a layout the edits do not cover is refused with what it is: a key that is there twice, a
 *     container of another kind, the older object form of `skills`, an entry of Mentat's own that
 *     holds a comment, Mentat's skills folder more than eight times in the list;
 *   - every result is proved before it is given: read again, its settings must be the old ones
 *     plus or minus exactly Mentat's entries, and its comments the same ones in the same order.
 * Pure: text in, text out. opencode 2.7.0, `docs/agent-plugins.md`.
 */
import { duplicateKey, jsoncValue, parseJsonc, type JsoncDoc, type JsoncNode, type JsoncProp } from './agent-plugin-jsonc'
import { insertMember, removeMember, renderValue, replaceValue } from './agent-plugin-jsonc-edit'
import { canonicalJson } from './agent-plugin-records'

export const OPENCODE_SERVER = 'mentat'

/** What should be in the file: the server's entry (null without the review tools) and the skills folder. */
export interface OpencodeWant {
  server: Record<string, unknown> | null
  skills: string
  /** An entry this edit leaves exactly as it is, there or not: neither put in, brought up to date nor taken out. */
  skip?: { server?: boolean; skills?: boolean }
}

/** What counts as Mentat's own in one file: the servers it wrote (`canonicalJson`), the skills folders it wrote, and the containers it made in that file. */
export interface OpencodeOwn {
  servers: readonly string[]
  skills: readonly string[]
  made: readonly string[]
}

export interface OpencodeEntries {
  /** The server at `mcp.servers.mentat`, as `canonicalJson`. None for an entry with a key twice inside it (`serverTwice`). */
  server?: string
  /** The entry at `mcp.servers.mentat` has a key twice inside it: it is nobody's that Mentat can tell, so not Mentat's. */
  serverTwice?: true
  /** Something is at the old key `mcp.mentat`: a server of that name Mentat never writes. */
  oldKeyServer?: true
  skills: string[]
}

export type OpencodeEdit =
  | { text: string; changed: boolean; made: string[]; /** A server named mentat that is another's was left. */ leftServer?: true; problem?: undefined }
  | { problem: string }

const MADE_MCP = 'mcp'
const MADE_SERVERS = 'mcp.servers'
const MADE_SKILLS = 'skills'
export const NOT_MENTATS_SERVER = 'a server named mentat is there that Mentat did not write, so Mentat left the file as it is'
const HOLDS_COMMENT = (what: string): string => `${what} holds a comment, which Mentat does not take out; change it by hand`

interface Layout {
  doc: JsoncDoc
  mcp?: JsoncProp
  servers?: JsoncProp
  mentat?: JsoncProp
  oldKey?: JsoncProp
  skills?: JsoncProp
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const propOf = (node: JsoncNode | undefined, key: string): JsoncProp | undefined => node?.props.find((prop) => prop.key === key)

function objectAt(prop: JsoncProp | undefined, name: string): JsoncNode | undefined {
  if (!prop) return undefined
  if (prop.value.kind !== 'object') throw new Error(`"${name}" is not an object`)
  const twice = duplicateKey(prop.value)
  if (twice !== undefined) throw new Error(`"${twice}" is there twice in "${name}"`)
  return prop.value
}

/** Where the entries are, or would go. Throws with why the file is not one the edits cover. */
function layoutOf(text: string): Layout {
  let doc: JsoncDoc
  try {
    doc = parseJsonc(text)
  } catch (err: unknown) {
    throw new Error(`it cannot be read as JSON with comments (${errorText(err)})`)
  }
  if (doc.root.kind !== 'object') throw new Error('it is not an object')
  const twice = duplicateKey(doc.root)
  if (twice !== undefined) throw new Error(`"${twice}" is there twice`)
  const mcp = propOf(doc.root, 'mcp')
  const servers = propOf(objectAt(mcp, 'mcp'), 'servers')
  const skills = propOf(doc.root, 'skills')
  if (skills && skills.value.kind !== 'array') throw new Error('"skills" is not a list')
  if (skills?.value.items.some((item) => item.value.kind !== 'string')) throw new Error('"skills" holds something that is no text')
  return { doc, mcp, servers, mentat: propOf(objectAt(servers, 'mcp.servers'), OPENCODE_SERVER), oldKey: propOf(mcp?.value, OPENCODE_SERVER), skills }
}

const valueAt = (doc: JsoncDoc, node: JsoncNode): unknown => jsoncValue(doc, node)
/** Whether an object anywhere in the value has a key twice (`jsoncValue` keeps only the later one). */
const keyTwiceIn = (node: JsoncNode): boolean => duplicateKey(node) !== undefined || node.props.some((prop) => keyTwiceIn(prop.value)) || node.items.some((item) => keyTwiceIn(item.value))
const skillsOf = (at: Layout): string[] => (at.skills ? (valueAt(at.doc, at.skills.value) as string[]) : [])

/** What a file holds of a server named `mentat` and of skills folders. Throws like the edits refuse. */
export function opencodeEntries(text: string): OpencodeEntries {
  const at = layoutOf(text)
  const twice = at.mentat !== undefined && keyTwiceIn(at.mentat.value)
  return {
    ...(at.mentat && !twice ? { server: canonicalJson(valueAt(at.doc, at.mentat.value)) } : {}),
    ...(twice ? { serverTwice: true as const } : {}),
    ...(at.oldKey ? { oldKeyServer: true as const } : {}),
    skills: skillsOf(at)
  }
}

type Settings = Record<string, unknown>
const isObject = (value: unknown): value is Settings => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const settingsOf = (at: Layout): Settings => valueAt(at.doc, at.doc.root) as Settings
const without = (from: Settings, key: string): Settings => Object.fromEntries(Object.entries(from).filter(([name]) => name !== key))

/**
 * An install leaves Mentat's skills folder in the list once. Each further one is taken out by an
 * edit of its own, on a fresh reading of the file: past this many of its own, the folder of today
 * among them, the file is refused, by Install and by Remove alike, so that the readings stay few.
 */
const MAX_OWN_SKILLS = 8
const TOO_MANY_SKILLS = `the skills folder of Mentat is in "skills" more than ${MAX_OWN_SKILLS} times; take them out by hand`

/** Whether a skills folder is Mentat's: the one it wants now, or one it put there before. */
const ownSkill = (want: string, own: readonly string[]) => (one: string): boolean => one === want || own.includes(one)

/** Which of the list's folders stays as Mentat's one: the first that is the wanted folder, else the first of its own; -1 when it has none. */
function keptSkill(list: readonly string[], want: string, own: readonly string[]): number {
  const wanted = list.indexOf(want)
  return wanted !== -1 ? wanted : list.findIndex(ownSkill(want, own))
}

/** The skills list as it should be: Mentat's folder once, in the place of the one that stays (`keptSkill`), else at the end. */
function skillsWith(list: readonly string[], want: string, own: readonly string[]): string[] {
  const keep = keptSkill(list, want, own)
  if (keep === -1) return [...list, want]
  const mine = ownSkill(want, own)
  return list.flatMap((one, index) => (index === keep ? [want] : mine(one) ? [] : [one]))
}

/** The settings without exactly the containers the text edit took out (`dropMade`): the proof then compares with what was done, and fails if a container that was taken out held anything. */
function withoutDropped(settings: Settings, dropped: readonly string[]): Settings {
  let out = settings
  if (dropped.includes(MADE_SKILLS)) out = without(out, 'skills')
  if (dropped.includes(MADE_MCP)) return without(out, 'mcp')
  return dropped.includes(MADE_SERVERS) && isObject(out.mcp) ? { ...out, mcp: without(out.mcp, 'servers') } : out
}

class Refused extends Error {}

/** One edit after another, each on a fresh reading of the text. */
class Draft {
  constructor(public text: string) {}
  at(): Layout {
    return layoutOf(this.text)
  }
  set(next: string | null, what: string): void {
    if (next === null) throw new Refused(HOLDS_COMMENT(what))
    this.text = next
  }
  dropProp(from: JsoncNode, prop: JsoncProp, what: string): void {
    this.set(removeMember(this.at().doc, from, from.props.indexOf(prop)), what)
  }
}

function putServer(draft: Draft, server: Record<string, unknown>): string[] {
  const at = draft.at()
  const keyed = (key: string, value: unknown) => (how: Parameters<typeof renderValue>[1]): string => `${JSON.stringify(key)}: ${renderValue(value, how)}`
  if (at.mentat) {
    if (canonicalJson(valueAt(at.doc, at.mentat.value)) !== canonicalJson(server)) draft.set(replaceValue(at.doc, at.mentat.value, server), 'the server mentat')
    return []
  }
  if (at.servers) {
    draft.text = insertMember(at.doc, at.servers.value, keyed(OPENCODE_SERVER, server))
    return []
  }
  if (at.mcp) {
    draft.text = insertMember(at.doc, at.mcp.value, keyed('servers', { [OPENCODE_SERVER]: server }))
    return [MADE_SERVERS]
  }
  draft.text = insertMember(at.doc, at.doc.root, keyed('mcp', { servers: { [OPENCODE_SERVER]: server } }))
  return [MADE_MCP, MADE_SERVERS]
}

/**
 * Takes out the containers Mentat made that are empty and hold no comment, and returns the ones
 * it took out. One with a comment stays: it is not empty to the owner, and it is not among those
 * returned, so that what is expected of the result is what was done.
 */
function dropMade(draft: Draft, made: readonly string[]): string[] {
  const empty = (prop: JsoncProp | undefined): prop is JsoncProp => Boolean(prop) && prop!.value.props.length === 0 && prop!.value.items.length === 0
  const dropped: string[] = []
  const drop = (from: JsoncNode, prop: JsoncProp, name: string): void => {
    const next = removeMember(draft.at().doc, from, from.props.indexOf(prop))
    if (next === null) return
    draft.text = next
    dropped.push(name)
  }
  let at = draft.at()
  if (made.includes(MADE_SKILLS) && empty(at.skills)) drop(at.doc.root, at.skills, MADE_SKILLS)
  at = draft.at()
  if (made.includes(MADE_SERVERS) && at.mcp && empty(at.servers)) drop(at.mcp.value, at.servers, MADE_SERVERS)
  at = draft.at()
  if (made.includes(MADE_MCP) && empty(at.mcp)) drop(at.doc.root, at.mcp, MADE_MCP)
  return dropped
}

function dropServer(draft: Draft): void {
  const at = draft.at()
  if (at.mentat && at.servers) draft.dropProp(at.servers.value, at.mentat, 'the server mentat')
}

/** Takes out every skills folder `gone` names, one at a time; `keep`: the index of one that stays all the same. */
function dropSkills(draft: Draft, gone: (one: string) => boolean, keep = -1): void {
  const others = (list: readonly string[]): number => list.findIndex((one, index) => index !== keep && gone(one))
  if (skillsOf(draft.at()).filter(gone).length > MAX_OWN_SKILLS) throw new Refused(TOO_MANY_SKILLS)
  for (;;) {
    const at = draft.at()
    const index = others(skillsOf(at))
    if (index === -1 || !at.skills) return
    // The one that stays is counted from the front: one taken out before it moves it up by one.
    if (index < keep) keep -= 1
    draft.set(removeMember(at.doc, at.skills.value, index), 'the skills folder of Mentat')
  }
}

function putSkills(draft: Draft, want: string, own: readonly string[]): string[] {
  const at = draft.at()
  if (!at.skills) {
    draft.text = insertMember(at.doc, at.doc.root, (how) => `"skills": ${renderValue([want], { ...how, inline: true })}`)
    return [MADE_SKILLS]
  }
  const list = skillsOf(at)
  const mine = ownSkill(want, own)
  if (list.filter(mine).length > MAX_OWN_SKILLS) throw new Refused(TOO_MANY_SKILLS)
  const keep = keptSkill(list, want, own)
  if (keep === -1) draft.text = insertMember(at.doc, at.skills.value, (how) => renderValue(want, how))
  else if (list[keep] !== want) draft.set(replaceValue(at.doc, at.skills.value.items[keep].value, want), 'the skills folder of Mentat')
  // With none of its own before, the one just put in is at the end and the only one.
  dropSkills(draft, mine, keep === -1 ? list.length : keep)
  return []
}

const commentsOf = (text: string): string[] => parseJsonc(text).comments.map((comment) => text.slice(comment.start, comment.end))

/** The proof of an edit: the new text reads as exactly `expected`, with the comments the old text had. */
function proved(before: string, after: string, expected: Settings): boolean {
  try {
    const now = layoutOf(after)
    return canonicalJson(settingsOf(now)) === canonicalJson(expected) && JSON.stringify(commentsOf(after)) === JSON.stringify(commentsOf(before))
  } catch {
    return false
  }
}

const UNPROVED = 'Mentat could not prove that its edit changes nothing else, so it left the file as it is'

function edited(text: string, work: (draft: Draft, at: Layout) => { expected: Settings; made: string[]; leftServer?: true }): OpencodeEdit {
  try {
    const draft = new Draft(text)
    const done = work(draft, draft.at())
    if (!proved(text, draft.text, done.expected)) return { problem: UNPROVED }
    return { text: draft.text, changed: draft.text !== text, made: done.made, ...(done.leftServer ? { leftServer: true as const } : {}) }
  } catch (err: unknown) {
    return { problem: errorText(err) }
  }
}

/** Whether the entry at `mcp.servers.mentat` is there and not Mentat's: another entry than `mine`, or one with a key twice inside it. */
function foreignEntry(at: Layout, mine: readonly string[]): boolean {
  return at.mentat !== undefined && (keyTwiceIn(at.mentat.value) || !mine.includes(canonicalJson(valueAt(at.doc, at.mentat.value))))
}

/** Whether a server named mentat is there that is not Mentat's, under either key: beside one, Mentat installs nothing. */
const foreignServer = (at: Layout, mine: readonly string[]): boolean => Boolean(at.oldKey) || foreignEntry(at, mine)

/**
 * The text with Mentat's entries as `want` has them. `made`: the containers Mentat made, those of
 * `own` included, for a later removal.
 */
export function withMentat(text: string, want: OpencodeWant, own: OpencodeOwn): OpencodeEdit {
  return edited(text, (draft, at) => {
    const mine = want.server ? [...own.servers, canonicalJson(want.server)] : own.servers
    if (foreignServer(at, mine)) throw new Refused(NOT_MENTATS_SERVER)
    const was = settingsOf(at)
    const mcp = isObject(was.mcp) ? was.mcp : {}
    const servers = isObject(mcp.servers) ? mcp.servers : {}
    let made: string[] = [...own.made]
    let expected: Settings = was
    const skipServer = want.skip?.server === true
    if (want.server && !skipServer) {
      made = [...made, ...putServer(draft, want.server)]
      expected = { ...was, mcp: { ...mcp, servers: { ...servers, [OPENCODE_SERVER]: want.server } } }
    } else if (!skipServer) {
      dropServer(draft)
      expected = at.mentat ? { ...was, mcp: { ...mcp, servers: without(servers, OPENCODE_SERVER) } } : was
    }
    if (!want.skip?.skills) {
      made = [...made, ...putSkills(draft, want.skills, own.skills)]
      expected = { ...expected, skills: skillsWith(skillsOf(at), want.skills, own.skills) }
    }
    if (!want.server && !skipServer) {
      // The containers Mentat made for a server go with it; the skills list holds its folder and stays.
      const serverMade = made.filter((one) => one !== MADE_SKILLS)
      expected = withoutDropped(expected, dropMade(draft, serverMade))
      const now = draft.at()
      made = made.filter((one) => one === MADE_SKILLS || (one === MADE_MCP ? Boolean(now.mcp) : Boolean(now.servers)))
    }
    return { expected, made: [...new Set(made)] }
  })
}

/** The text without Mentat's entries and without the empty containers it made. */
export function withoutMentat(text: string, own: OpencodeOwn): OpencodeEdit {
  return edited(text, (draft, at) => {
    // Each key by itself: what is under the old key is never Mentat's and stays, and takes nothing from Mentat's own entry under the present key.
    const foreign = foreignEntry(at, own.servers)
    const was = settingsOf(at)
    let expected = was
    if (at.mentat && !foreign) {
      dropServer(draft)
      const mcp = was.mcp as Settings
      expected = { ...was, mcp: { ...mcp, servers: without(mcp.servers as Settings, OPENCODE_SERVER) } }
    }
    dropSkills(draft, (one) => own.skills.includes(one))
    if (at.skills) expected = { ...expected, skills: skillsOf(at).filter((one) => !own.skills.includes(one)) }
    return { expected: withoutDropped(expected, dropMade(draft, own.made)), made: [], ...(foreign || at.oldKey ? { leftServer: true as const } : {}) }
  })
}

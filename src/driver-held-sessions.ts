/**
 * Whom a stored hold is for (docs/session-driver.md section 6). A pause is stored under a terminal
 * handle (or a node of the mind map) and an owner question names the terminal that raised it, and a
 * session gets another handle when it reconnects. A hold is for both:
 * - every session under the handle or node it is stored under, whoever is there now;
 * - every session that was seen there while the hold was stored, under whatever handle it has now. Their
 *   Orca session IDs are remembered, at most `MAX_SESSIONS_PER_HOLD` for a hold, until the hold is lifted.
 * - every session under the handle such a session has now, or had last: whoever is seen there is bound too.
 *   So a terminal stays held through `/clear`, which gives its agent another ID, and through a reconnect,
 *   which gives it another handle, in any order.
 * A pause is also for the workers of a session it holds: whose they are is kept here too.
 *
 * Being bound only ever adds sessions. One held too many is seen as paused and can be resumed; one
 * held too few gets a message the owner had stopped.
 */
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { FOLDER_AGENTS_LABEL, HIDDEN_FOLDER_AGENTS_LABEL, withProjects, type Coordinators } from './coordinator-links'
import { holdName } from './agent-pause'
import { folderSessionIdentity, questionHandle, questionProject, readTextIfPresent, sessionIdentity, terminalOf, type HoldSources, type SessionLists } from './driver-facts'
import { cleanText } from './driver-scrub'
import { driverPaths, writeJsonAtomic } from './driver-store'

/** Who a hold is for. */
export interface HeldEntry {
  /** Everybody the hold is bound to: the first it was bound to, then the others, the last seen at the end. None while nobody was seen under it. */
  sessions: readonly string[]
  /** By session ID, the terminal handle it has, or had when it was last listed. Chats have none. */
  handles?: Readonly<Record<string, string>>
  /** What the session was called, for the owner's list. */
  label?: string
}

/** By `pauseHoldKey`, the key of an open owner question, or that of a paused project, which has no sessions of its own here. */
export type HeldSessions = ReadonlyMap<string, HeldEntry>

/** The memory as it is stored. */
interface HeldMemory {
  /**
   * Every stored hold had an entry when a pass last wrote it. Only then does it stand in for holds that
   * cannot be read: a file the panel or the mind map began knows the pauses it was told of and no others.
   */
  whole: boolean
  holds: HeldSessions
  /** Whose workers there were when a pass or the mind map last read that. */
  coordinators: Coordinators
}

type Json = Readonly<Record<string, unknown>>
type StoredHold = readonly [key: string, name: string]

const SCHEMA = 1
const LOCAL_HOST = 'local'
const legacyPause = (name: string): boolean => /^term_[^:]+$/.test(name) || (name.startsWith('agent:') && !name.startsWith('agent:local:'))
const MAX_LABEL_CHARS = 120
/** The first session of a hold, and the last seen of the others. One that is dropped is held only while it is under a held handle. */
export const MAX_SESSIONS_PER_HOLD = 32
const PAUSE_PREFIX = 'pause:'
const QUESTION_PREFIX = 'question:'
const PROJECT_PREFIX = 'project:'
const PROJECT_ENTRY: HeldEntry = { sessions: [] }

export const heldSessionsFile = (stateDir: string): string => path.join(driverPaths(stateDir).dir, 'held-sessions.json')

/** `name`: the pause as it is stored. */
export const pauseHoldKey = (name: string): string => PAUSE_PREFIX + name

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

function parseEntry(key: string, value: unknown): HeldEntry {
  if (key.startsWith(PROJECT_PREFIX)) return PROJECT_ENTRY
  const { sessions, handles, label } = isObject(value) ? value : {}
  if (!Array.isArray(sessions) || !sessions.every(text)) throw new Error('a remembered hold has no list of sessions')
  if (handles !== undefined && !(isObject(handles) && Object.values(handles).every(text))) throw new Error('a remembered hold has a handle that is none')
  return { sessions, ...(handles ? { handles: handles as Record<string, string> } : {}), ...(text(label) ? { label: text(label) } : {}) }
}

function parseCoordinators(value: unknown): Coordinators {
  if (value === undefined) return new Map()
  if (!isObject(value)) throw new Error('the remembered coordinators are no list')
  return new Map(
    Object.entries(value).map(([worker, raw]) => {
      const { handle, projects } = isObject(raw) ? raw : {}
      if (!text(handle) || !Array.isArray(projects) || !projects.every(text)) throw new Error('a remembered coordinator has no handle or projects')
      return [worker, { handle: handle as string, projects }]
    })
  )
}

/** Throws when the file is there and cannot be used: who is held is then not known. */
function readMemory(stateDir: string): HeldMemory {
  const stored = readTextIfPresent(heldSessionsFile(stateDir))
  if (stored === null) return { whole: false, holds: new Map(), coordinators: new Map() }
  const raw: unknown = JSON.parse(stored)
  if (!isObject(raw) || raw.schema !== SCHEMA || !isObject(raw.holds)) throw new Error('the file held-sessions.json does not hold a list of holds')
  return { whole: raw.whole === true, holds: new Map(Object.entries(raw.holds).map(([key, value]) => [key, parseEntry(key, value)])), coordinators: parseCoordinators(raw.coordinators) }
}

/** Throws like the reading of the memory does. */
export const readHeldSessions = (stateDir: string): HeldSessions => readMemory(stateDir).holds

function writeMemory(stateDir: string, { whole, holds, coordinators }: HeldMemory): void {
  writeJsonAtomic(heldSessionsFile(stateDir), { schema: SCHEMA, ...(whole ? { whole } : {}), holds: Object.fromEntries(holds), ...(coordinators.size > 0 ? { coordinators: Object.fromEntries(coordinators) } : {}) })
}

/** The node of the mind map a session is in. Two sessions of one pane have the same one. */
const paneNode = (host: string, id: string): string => `agent:${host}:${id}`

/** A session of this machine as a listing or the mind map has it. */
interface SeenSession {
  id: string
  legacyId?: string
  handle?: string
  /** What a hold on it can be stored under: its handle, or its node in the mind map. */
  names: readonly string[]
  label?: string
}

/** The handles a row of a listing gives its session: that of its terminal first. A chat has none. */
function handlesIn(agent: Json, terminals: SessionLists['terminals']): string[] {
  const terminal = terminalOf(agent, terminals)
  return agent.kind === 'chat' ? [] : [isObject(terminal) ? terminal.handle : undefined, agent.terminalHandle].flatMap((h) => text(h) ?? [])
}

/** The sessions of a listing. One that is listed twice is seen under every name one of its rows has: a hold may be stored under any. */
function seenIn({ agents, terminals, doubles = [], paired = [] }: SessionLists): SeenSession[] {
  const remote = paired.map(({ key, host, hostLabel, sessionId, handle, paneKey }): SeenSession => {
    const scoped = handle && holdName(host, handle)
    const pane = paneKey ?? sessionId
    const names = [...(scoped ? [scoped] : []), paneNode(host, pane)]
    if (hostLabel) names.push(paneNode(hostLabel, pane))
    return { id: key, legacyId: sessionId, handle: scoped, names }
  })
  const rowsOf = new Map(doubles.map(({ agent, rows }) => [agent, rows.filter(isObject)]))
  return remote.concat(agents.filter(isObject).flatMap((agent) => {
    const id = text(agent.orcaSessionId)
    if (!id || (agent.hostId ?? LOCAL_HOST) !== LOCAL_HOST) return []
    const names = [agent, ...(rowsOf.get(agent) ?? [])].flatMap((row) => [...handlesIn(row, terminals), paneNode(LOCAL_HOST, text(row.paneKey) ?? id)])
    return [{ id, handle: handlesIn(agent, terminals)[0], names: [...new Set(names)], label: text(agent.title) }]
  }))
}

/** The handles a hold has come to through its sessions. */
const laterHandles = (entry: HeldEntry | undefined): string[] => Object.values(entry?.handles ?? {})

/** The IDs in `ids` and of everybody seen under `name` or a handle of one of them, over and over until nobody is added. */
function idsHeld(name: string, ids: readonly string[], handleOf: (id: string) => string | undefined, seen: readonly SeenSession[]): string[] {
  const names = new Set([name, ...ids.flatMap((id) => handleOf(id) ?? [])])
  const more = seen.filter((s) => !ids.includes(s.id) && s.names.some((n) => names.has(n))).map((s) => s.id)
  return more.length > 0 ? idsHeld(name, [...new Set([...ids, ...more])], handleOf, seen) : [...ids]
}

/** The first, and the last seen of the others. */
function withinCap([first, ...others]: readonly string[], isSeen: (id: string) => boolean): string[] {
  return [first, ...[...others.filter((id) => !isSeen(id)), ...others.filter(isSeen)].slice(1 - MAX_SESSIONS_PER_HOLD)]
}

/** The hold stored under `name` with everybody seen under it now; the very same entry when that changes nothing. */
function bind(entry: HeldEntry | undefined, name: string, seen: readonly SeenSession[]): HeldEntry {
  const present = new Map(seen.map((s) => [s.id, s]))
  const handleOf = (id: string): string | undefined => present.get(id)?.handle ?? entry?.handles?.[id]
  // Older paired pauses remembered the raw session ID. Preserve every possible match
  // of an ambiguous legacy hold until the owner lifts it.
  const known = entry?.sessions ?? []
  const migrated = legacyPause(name) && known.length ? seen.filter((s) => s.legacyId && known.includes(s.legacyId)).map((s) => s.id) : []
  const ids = idsHeld(name, [...new Set([...known, ...migrated])], handleOf, seen)
  if (ids.length === 0) return entry ?? { sessions: [] }
  const sessions = withinCap(ids, (id) => present.has(id))
  const handles = Object.fromEntries(sessions.flatMap((id): Array<[string, string]> => { const handle = handleOf(id); return handle ? [[id, handle]] : [] }))
  const label = entry && entry.sessions.length > 0 ? entry.label : present.get(sessions[0])?.label
  const next: HeldEntry = {
    sessions,
    ...(Object.keys(handles).length > 0 ? { handles } : {}),
    ...(label ? { label: cleanText(label).slice(0, MAX_LABEL_CHARS) } : {})
  }
  return entry && isDeepStrictEqual(entry, next) ? entry : next
}

const storedPauses = (sources: HoldSources): StoredHold[] => [...sources.pausedAgents].map((name) => [pauseHoldKey(name), name])
const storedQuestions = ({ openQuestionHandles, openQuestions }: HoldSources): StoredHold[] =>
  (openQuestions ?? [...openQuestionHandles].map((handle) => ({ key: handle, handle }))).map(({ key, handle }) => [QUESTION_PREFIX + key, handle])

/** The name a remembered hold is stored under. */
const nameOf = (key: string): string => {
  const rest = key.slice(key.indexOf(':') + 1)
  return key.startsWith(QUESTION_PREFIX) ? (questionHandle(rest) ?? rest) : rest
}

const projectOfQuestion = (key: string): string | undefined => (key.startsWith(QUESTION_PREFIX) ? questionProject(key.slice(QUESTION_PREFIX.length)) : undefined)

/** An excluded project's questions are not read, so whether one is still open is not known: what is remembered of it is kept, and holds nobody meanwhile. */
const isOfExcluded = (key: string, { excluded }: HoldSources): boolean => {
  const project = projectOfQuestion(key)
  return project !== undefined && excluded(project)
}

/** Whether the source a remembered hold is from could not be read, so that it goes on as it is remembered. */
function isUnread(key: string, { unread }: HoldSources): boolean {
  if (!unread) return false
  if (!key.startsWith(QUESTION_PREFIX)) return unread.pauses
  const project = projectOfQuestion(key)
  return unread.questions === 'all' || (project !== undefined && unread.questions.has(project))
}

/**
 * Every hold with everybody seen under it: those that were read, and those that are only remembered,
 * because a pass that cannot read a hold still sees who comes under its name.
 */
function boundHolds(sources: HoldSources, known: HeldSessions, seen: readonly SeenSession[]): Array<[string, HeldEntry]> {
  const remembered = [...known.keys()]
    .filter((key) => isUnread(key, sources) || isOfExcluded(key, sources))
    .map((key): StoredHold => [key, nameOf(key)])
  return [...remembered, ...storedPauses(sources), ...storedQuestions(sources)]
    .map(([key, name]) => [key, key.startsWith(PROJECT_PREFIX) ? PROJECT_ENTRY : bind(known.get(key), name, seen)])
}

/** The project of the session at a handle, as a pause of it is stored. One in no repository is under a node the mind map made up. */
function projectsByHandle({ agents, terminals }: SessionLists): (handle: string) => string[] {
  const listed = new Map(
    agents.flatMap((agent): Array<[string, string[]]> => {
      const terminal = terminalOf(agent, terminals)
      const identity = sessionIdentity(agent, terminal, LOCAL_HOST)
      if (identity?.handle) return [[identity.handle, [identity.project]]]
      const inFolder = folderSessionIdentity(agent, terminal, LOCAL_HOST)?.handle
      return inFolder ? [[inFolder, [FOLDER_AGENTS_LABEL, HIDDEN_FOLDER_AGENTS_LABEL]]] : []
    })
  )
  return (handle) => listed.get(handle) ?? []
}

/** What is remembered, brought in line with the holds that are stored now. */
function remember(stateDir: string, sources: HoldSources, lists: SessionLists, preview: boolean): HeldMemory {
  const before = readMemory(stateDir)
  const { whole, holds: known } = before
  const projects = [...sources.pausedProjects].map((slug): [string, HeldEntry] => [PROJECT_PREFIX + slug, PROJECT_ENTRY])
  const next = new Map([...projects, ...boundHolds(sources, known, seenIn(lists))])
  const isSame = next.size === known.size && [...next].every(([key, entry]) => isDeepStrictEqual(known.get(key), entry))
  // Also when nothing is held: a memory that is not whole means that nobody knows.
  const coordinators = lists.coordinators ? withProjects(lists.coordinators, projectsByHandle(lists)) : before.coordinators
  const memory = { whole: whole || !sources.unread, holds: next, coordinators }
  if (!preview && (!isSame || memory.whole !== whole || !isDeepStrictEqual(coordinators, before.coordinators))) writeMemory(stateDir, memory)
  return memory
}

/** The holds as they were read, with what is remembered of those that were not, and the sessions and handles bound to them. */
function joined(sources: HoldSources, { holds, coordinators }: HeldMemory): HoldSources {
  const remembered = [...holds.keys()].filter((key) => isUnread(key, sources) && !isOfExcluded(key, sources))
  const rest = (prefix: string): StoredHold[] => remembered.filter((key) => key.startsWith(prefix)).map((key) => [key, nameOf(key)])
  const pauses = [...storedPauses(sources), ...rest(PAUSE_PREFIX)]
  const questions = [...storedQuestions(sources), ...rest(QUESTION_PREFIX)]
  const sessionsOf = (stored: readonly StoredHold[]): Set<string> => new Set(stored.flatMap(([key]) => holds.get(key)?.sessions ?? []))
  const namesOf = (stored: readonly StoredHold[]): Set<string> => new Set(stored.flatMap(([key, name]) => [name, ...laterHandles(holds.get(key))]))
  return {
    ...sources,
    pausedProjects: new Set([...sources.pausedProjects, ...rest(PROJECT_PREFIX).map(([, slug]) => slug)]),
    pausedAgents: namesOf(pauses),
    openQuestionHandles: namesOf(questions),
    coordinators,
    heldSessions: { paused: sessionsOf(pauses), asked: sessionsOf(questions) }
  }
}

export interface HeldNow {
  sources: HoldSources
  /** Whoever is held is in `sources`: every source was read, or the memory stands in for all of the others. */
  whole: boolean
}

/**
 * The holds, with the sessions bound to them and the handles of those beside the names they are stored
 * under. With `lists`, a complete listing, everybody under a hold's name is bound to it, and holds that
 * were lifted are forgotten; without it what is remembered is used. A source that was not read counts as
 * it is remembered. Throws when the memory cannot be read or written.
 */
export function withHeldSessions(stateDir: string, sources: HoldSources, lists?: SessionLists, preview = false): HeldNow {
  const memory = lists ? remember(stateDir, sources, lists, preview) : readMemory(stateDir)
  return { sources: joined(sources, memory), whole: memory.whole || !sources.unread }
}

/**
 * Who is held as far as that is known after `withHeldSessions` threw. When only writing failed, that is
 * what was read with what was remembered before; when the memory cannot be read, it is not whole.
 */
export function heldWithoutMemory(stateDir: string, sources: HoldSources): HeldNow {
  try {
    const memory = readMemory(stateDir)
    return { sources: joined(sources, memory), whole: memory.whole }
  } catch {
    // The caller already reports why the memory cannot be used; whom the holds are bound to is then not known.
    return { sources, whole: false }
  }
}

/**
 * The owner paused or resumed `name` in the panel. A new pause is bound at once to the sessions `shown`
 * under it, so that a handle that changes before the next pass, or while the driver is off, loses nothing.
 * `click`: the session the button was drawn for. The pause is for it whatever is under `name` by now: on an
 * old page that can be a handle the session no longer has.
 *
 * Read and written in one step, but outside the driver's lock, which a pass may hold for minutes. Another
 * Orca process that writes at the same moment can lose what was added here; the pause then still holds by
 * its name, and whoever is under that is bound again by the next pass or map.
 */
export function noteAgentPause(stateDir: string, name: string, paused: boolean, shown: readonly PauseNode[] = [], click?: PauseClick): void {
  const key = pauseHoldKey(name)
  const memory = readMemory(stateDir)
  const known = memory.holds
  const others = [...known].filter(([k]) => k !== key)
  // What is remembered of a pause that was lifted meanwhile is not carried into a new one.
  const before = click?.wasPaused ? known.get(key) : undefined
  const clicked = click?.sessionId
  const node = clicked && shown.find((n) => n.sessionId === clicked && pauseNamesOf(n).includes(name))
  const host = node ? node.holdHost ?? node.host : /^(?:agent:)?([^:]+):/.exec(name)?.[1]
  const session = clicked && holdName(host, clicked)
  const entry = paused ? [[key, bind(session ? withClicked(before, session, shown) : before, name, seenOnMap(shown))] as const] : []
  if (known.has(key) || entry.length > 0) writeMemory(stateDir, { ...memory, holds: new Map([...others, ...entry]) })
}

export interface PauseClick {
  /** Empty when the page did not say. */
  sessionId: string
  /** The pause was stored already. */
  wasPaused: boolean
}

/** The hold with the clicked session in it: the first of a new one, an addition to one that was there. */
function withClicked(entry: HeldEntry | undefined, clicked: string, shown: readonly PauseNode[]): HeldEntry {
  if (entry?.sessions.includes(clicked)) return entry
  if (entry && entry.sessions.length > 0) return { ...entry, sessions: [...entry.sessions, clicked] }
  const label = shown.find((n) => n.sessionId && holdName(n.holdHost ?? n.host, n.sessionId) === clicked)?.label
  return { sessions: [clicked], ...(label ? { label: cleanText(label).slice(0, MAX_LABEL_CHARS) } : {}) }
}

/** The owner paused or resumed a project in the panel: noted at once, like the pause of a session. `name`: as it is stored. */
export function noteProjectPause(stateDir: string, name: string, paused: boolean): void {
  const key = PROJECT_PREFIX + name
  const memory = readMemory(stateDir)
  const known = memory.holds
  if (known.has(key) === paused) return
  const others = [...known].filter(([k]) => k !== key)
  writeMemory(stateDir, { ...memory, holds: new Map(paused ? [...others, [key, PROJECT_ENTRY]] : others) })
}

// ---------------------------------------------------------------------------
// What the mind map shows of the stored pauses
// ---------------------------------------------------------------------------

/** A session as the mind map has it. */
export interface PauseNode {
  holdHost?: string
  id: string
  host?: string
  terminalHandle?: string
  paneKey?: string
  sessionId?: string
  label?: string
}

/**
 * The names a pause that holds this session can be stored under, the one a new pause gets first. A second
 * session of a pane has a numbered node, and the number is not its own: the pane is paused instead.
 */
function pauseNamesOf(node: PauseNode): string[] {
  const place = node.paneKey ?? node.sessionId
  const legacy = place && node.holdHost && node.host && node.host !== node.holdHost ? paneNode(node.host, place) : undefined
  return [node.terminalHandle && holdName(node.holdHost ?? node.host, node.terminalHandle), place ? paneNode(node.holdHost ?? node.host ?? LOCAL_HOST, place) : undefined, legacy, node.id].filter((name): name is string => Boolean(name))
}

function seenOnMap(nodes: readonly PauseNode[]): SeenSession[] {
  return nodes.flatMap((n) => n.sessionId ? [{
    id: holdName(n.holdHost ?? n.host, n.sessionId), legacyId: (n.holdHost ?? n.host ?? LOCAL_HOST) === LOCAL_HOST ? undefined : n.sessionId, handle: n.terminalHandle && holdName(n.holdHost ?? n.host, n.terminalHandle),
    names: pauseNamesOf(n), label: n.label
  }] : [])
}

/**
 * What is remembered, with the sessions the map shows under the name of a hold, a pause or an open
 * question, bound to it, as a pass does: while the driver is off only the map sees them. Written outside
 * the lock, like `noteAgentPause`. `coordinators`: whose workers the map read; null when it could not.
 * `sources`: the holds with what is bound to them.
 */
export function bindShownHolds(stateDir: string, sources: HoldSources, nodes: readonly PauseNode[], coordinators: Coordinators | null): { held: HeldSessions; sources: HoldSources } {
  const memory = readMemory(stateDir)
  const known = memory.holds
  const changed = boundHolds(sources, known, seenOnMap(nodes)).filter(([key, entry]) => entry !== known.get(key) && !key.startsWith(PROJECT_PREFIX))
  const next = { ...memory, holds: new Map([...known, ...changed]), coordinators: coordinators ?? memory.coordinators }
  if (changed.length > 0 || !isDeepStrictEqual(next.coordinators, memory.coordinators)) writeMemory(stateDir, next)
  return { held: next.holds, sources: joined(sources, next) }
}

/**
 * The stored pauses that hold a session, by the rule the driver goes by, and what its button is for:
 * the first of them, or the name a pause of it is stored under when nothing holds it. A session can be
 * held by its own pause and by one it shares; each Resume lifts one: first the one made for it, then those under a name it has now.
 */
export function pausesOf(node: PauseNode, paused: ReadonlySet<string>, held: HeldSessions): { keys: string[]; button: string } {
  const names = pauseNamesOf(node)
  // Respect a pause already stored under a bare terminal UUID, but store new ones per host.
  if (node.terminalHandle && paused.has(node.terminalHandle)) names.push(node.terminalHandle)
  const session = node.sessionId && holdName(node.holdHost ?? node.host, node.sessionId)
  const handle = node.terminalHandle && holdName(node.holdHost ?? node.host, node.terminalHandle)
  const isItsOwn = (name: string): boolean => session !== undefined && held.get(pauseHoldKey(name))?.sessions[0] === session
  const isBound = (name: string): boolean => {
    const entry = held.get(pauseHoldKey(name))
    const isKnown = session !== undefined && entry?.sessions.includes(session) === true
    const legacy = node.sessionId && session !== node.sessionId && legacyPause(name) && entry?.sessions.includes(node.sessionId)
    return isKnown || !!legacy || (handle !== undefined && laterHandles(entry).includes(handle))
  }
  const holding = [...paused].filter((name) => isBound(name) || names.includes(name))
  const rank = (name: string): number => (isItsOwn(name) ? 0 : names.includes(name) ? 1 : 2)
  const keys = holding.sort((a, b) => rank(a) - rank(b))
  return { keys, button: keys[0] ?? names[0] }
}

export interface UnseenPause {
  /** The pause as it is stored: what lifts it. */
  id: string
  label: string
  /** Orca no longer lists its terminal or session; false when it does, or when that could not be read. */
  gone: boolean
}

/** Stored pauses that no session in the mind map shows, so that the owner can still see and lift them. `listed`: the handles, node and session IDs Orca lists; null when a list is missing. */
export function unseenPauses(paused: readonly string[], shown: ReadonlySet<string>, held: HeldSessions, listed: ReadonlySet<string> | null): UnseenPause[] {
  return paused
    .filter((name) => !shown.has(name))
    .map((name) => {
      const entry = held.get(pauseHoldKey(name))
      const isListed = [name, ...(entry?.sessions ?? [])].some((id) => listed?.has(id))
      return { id: name, label: entry?.label ?? name, gone: listed !== null && !isListed }
    })
}

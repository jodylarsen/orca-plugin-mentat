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
 *
 * Being bound only ever adds sessions. One held too many is seen as paused and can be resumed; one
 * held too few gets a message the owner had stopped.
 */
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { questionHandle, questionProject, readTextIfPresent, terminalOf, type HoldSources, type SessionLists } from './driver-facts'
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
}

type Json = Readonly<Record<string, unknown>>
type StoredHold = readonly [key: string, name: string]

const SCHEMA = 1
const LOCAL_HOST = 'local'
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

/** Throws when the file is there and cannot be used: who is held is then not known. */
function readMemory(stateDir: string): HeldMemory {
  const stored = readTextIfPresent(heldSessionsFile(stateDir))
  if (stored === null) return { whole: false, holds: new Map() }
  const raw: unknown = JSON.parse(stored)
  if (!isObject(raw) || raw.schema !== SCHEMA || !isObject(raw.holds)) throw new Error('the file held-sessions.json does not hold a list of holds')
  return { whole: raw.whole === true, holds: new Map(Object.entries(raw.holds).map(([key, value]) => [key, parseEntry(key, value)])) }
}

/** Throws like the reading of the memory does. */
export const readHeldSessions = (stateDir: string): HeldSessions => readMemory(stateDir).holds

function writeMemory(stateDir: string, { whole, holds }: HeldMemory): void {
  writeJsonAtomic(heldSessionsFile(stateDir), { schema: SCHEMA, ...(whole ? { whole } : {}), holds: Object.fromEntries(holds) })
}

/** The node of the mind map a session is in. Two sessions of one pane have the same one. */
const paneNode = (host: string, id: string): string => `agent:${host}:${id}`

/** A session of this machine as a listing or the mind map has it. */
interface SeenSession {
  id: string
  handle?: string
  /** What a hold on it can be stored under: its handle, or its node in the mind map. */
  names: readonly string[]
  label?: string
}

function seenIn({ agents, terminals }: SessionLists): SeenSession[] {
  return agents.filter(isObject).flatMap((agent) => {
    const id = text(agent.orcaSessionId)
    if (!id || (agent.hostId ?? LOCAL_HOST) !== LOCAL_HOST) return []
    const terminal = terminalOf(agent, terminals)
    const handles = agent.kind === 'chat' ? [] : [isObject(terminal) ? terminal.handle : undefined, agent.terminalHandle].flatMap((h) => text(h) ?? [])
    return [{ id, handle: handles[0], names: [...handles, paneNode(LOCAL_HOST, text(agent.paneKey) ?? id)], label: text(agent.title) }]
  })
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
  const ids = idsHeld(name, entry?.sessions ?? [], handleOf, seen)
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

/** An excluded project's questions are not read, so whether one is still open is not known: what is remembered of it is kept. */
const isUnreadQuestion = (key: string, excluded: HoldSources['excluded']): boolean => {
  const project = key.startsWith(QUESTION_PREFIX) ? questionProject(key.slice(QUESTION_PREFIX.length)) : undefined
  return project !== undefined && excluded(project)
}

/** What is remembered, brought in line with the holds that are stored now. */
function remember(stateDir: string, stored: readonly StoredHold[], lists: SessionLists, { excluded, pausedProjects }: HoldSources): HeldSessions {
  const { whole, holds: known } = readMemory(stateDir)
  const seen = seenIn(lists)
  const bound = (key: string, name: string): [string, HeldEntry] => [key, bind(known.get(key), name, seen)]
  // An unread question goes on through the handles of its sessions.
  const unread = [...known.keys()].filter((key) => isUnreadQuestion(key, excluded))
  const projects = [...pausedProjects].map((slug): [string, HeldEntry] => [PROJECT_PREFIX + slug, known.get(PROJECT_PREFIX + slug) ?? PROJECT_ENTRY])
  const next = new Map([...projects, ...unread.map((key) => bound(key, '')), ...stored.map(([key, name]) => bound(key, name))])
  const isSame = next.size === known.size && [...next].every(([key, entry]) => known.get(key) === entry)
  // Also when nothing is held: a memory that is not whole means that nobody knows.
  if (!isSame || !whole) writeMemory(stateDir, { whole: true, holds: next })
  return next
}

/**
 * The holds, with the sessions bound to them and the handles of those beside the names they are stored under. With `lists`, a
 * complete listing, everybody under a hold's name is bound to it, and holds that were lifted are
 * forgotten; without it what is remembered is used. Throws when the memory cannot be read or written.
 */
export function withHeldSessions(stateDir: string, sources: HoldSources, lists?: SessionLists): HoldSources {
  const [pauses, questions] = [storedPauses(sources), storedQuestions(sources)]
  const held = lists ? remember(stateDir, [...pauses, ...questions], lists, sources) : readHeldSessions(stateDir)
  const sessionsOf = (holds: readonly StoredHold[]): Set<string> => new Set(holds.flatMap(([key]) => held.get(key)?.sessions ?? []))
  const withHandles = (names: ReadonlySet<string>, holds: readonly StoredHold[]): Set<string> => new Set([...names, ...holds.flatMap(([key]) => laterHandles(held.get(key)))])
  return {
    ...sources,
    pausedAgents: withHandles(sources.pausedAgents, pauses),
    openQuestionHandles: withHandles(sources.openQuestionHandles, questions),
    heldSessions: { paused: sessionsOf(pauses), asked: sessionsOf(questions) }
  }
}

/**
 * Who is held as far as the driver remembers, for a pass that cannot read the holds or bind them: the
 * paused projects, and everybody under a name, a handle or an ID it has. `read`: the holds, when only
 * the memory failed to be written. Null when it cannot be read or is not whole: then it is not known.
 */
export function rememberedHolds(stateDir: string, excluded: HoldSources['excluded'], read?: HoldSources): HoldSources | null {
  try {
    const memory = readMemory(stateDir)
    if (!memory.whole) return null
    const held = [...memory.holds]
    const under = (prefix: string): Array<[string, HeldEntry]> => held.flatMap(([key, entry]) => (key.startsWith(prefix) && !isUnreadQuestion(key, excluded) ? [[key.slice(prefix.length), entry]] : []))
    const [projects, pauses, questions] = [PROJECT_PREFIX, PAUSE_PREFIX, QUESTION_PREFIX].map(under)
    const sessionsOf = (holds: ReadonlyArray<[string, HeldEntry]>): Set<string> => new Set(holds.flatMap(([, entry]) => entry.sessions))
    const handlesOf = (holds: ReadonlyArray<[string, HeldEntry]>): string[] => holds.flatMap(([, entry]) => laterHandles(entry))
    return {
      excluded,
      pausedProjects: new Set([...(read?.pausedProjects ?? []), ...projects.map(([slug]) => slug)]),
      pausedAgents: new Set([...(read?.pausedAgents ?? []), ...pauses.map(([name]) => name), ...handlesOf(pauses)]),
      openQuestionHandles: new Set([...(read?.openQuestionHandles ?? []), ...questions.flatMap(([key]) => questionHandle(key) ?? []), ...handlesOf(questions)]),
      heldSessions: { paused: sessionsOf(pauses), asked: sessionsOf(questions) }
    }
  } catch {
    // The caller already reports why the holds are not known; this only says that nothing else is known of them.
    return null
  }
}

/**
 * The owner paused or resumed `name` in the panel. A new pause is bound at once to the sessions `shown`
 * under it, so that a handle that changes before the next pass, or while the driver is off, loses nothing.
 *
 * Read and written in one step, but outside the driver's lock, which a pass may hold for minutes. Another
 * Orca process that writes at the same moment can lose what was added here; the pause then still holds by
 * its name, and whoever is under that is bound again by the next pass or map.
 */
export function noteAgentPause(stateDir: string, name: string, paused: boolean, shown: readonly PauseNode[] = []): void {
  const key = pauseHoldKey(name)
  const { whole, holds: known } = readMemory(stateDir)
  const others = [...known].filter(([k]) => k !== key)
  const entry = paused ? [[key, bind(undefined, name, seenOnMap(shown))] as const] : []
  if (known.has(key) || entry.length > 0) writeMemory(stateDir, { whole, holds: new Map([...others, ...entry]) })
}

// ---------------------------------------------------------------------------
// What the mind map shows of the stored pauses
// ---------------------------------------------------------------------------

/** A session as the mind map has it. */
export interface PauseNode {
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
  return [node.terminalHandle, place ? paneNode(node.host ?? LOCAL_HOST, place) : undefined, node.id].filter((name): name is string => Boolean(name))
}

function seenOnMap(nodes: readonly PauseNode[]): SeenSession[] {
  return nodes.flatMap((n) => (n.sessionId && (n.host ?? LOCAL_HOST) === LOCAL_HOST ? [{ id: n.sessionId, handle: n.terminalHandle, names: pauseNamesOf(n), label: n.label }] : []))
}

/**
 * What is remembered, with the sessions the map shows under a paused name bound to that pause, as a pass
 * does: while the driver is off only the map sees them. Written outside the lock, like `noteAgentPause`.
 */
export function bindShownPauses(stateDir: string, paused: ReadonlySet<string>, nodes: readonly PauseNode[]): HeldSessions {
  const { whole, holds: known } = readMemory(stateDir)
  const shown = seenOnMap(nodes)
  const changed = [...paused].flatMap((name): Array<[string, HeldEntry]> => {
    const key = pauseHoldKey(name)
    const entry = bind(known.get(key), name, shown)
    return entry !== known.get(key) ? [[key, entry]] : []
  })
  if (changed.length === 0) return known
  const next = new Map([...known, ...changed])
  writeMemory(stateDir, { whole, holds: next })
  return next
}

/**
 * The stored pauses that hold a session, by the rule the driver goes by, and what its button is for:
 * the first of them, or the name a pause of it is stored under when nothing holds it. A session can be
 * held by its own pause and by one it shares; each Resume lifts one, its own first.
 */
export function pausesOf(node: PauseNode, paused: ReadonlySet<string>, held: HeldSessions): { keys: string[]; button: string } {
  const names = pauseNamesOf(node)
  const isBound = (name: string): boolean => {
    const entry = held.get(pauseHoldKey(name))
    const isKnown = node.sessionId !== undefined && entry?.sessions.includes(node.sessionId) === true
    return isKnown || (node.terminalHandle !== undefined && laterHandles(entry).includes(node.terminalHandle))
  }
  const bound = [...paused].filter(isBound)
  const keys = [...bound, ...names.filter((name) => paused.has(name) && !bound.includes(name))]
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

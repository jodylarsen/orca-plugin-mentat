/**
 * Whom a stored hold is for (docs/session-driver.md section 6). A pause is stored under a terminal
 * handle (or a node of the mind map) and an owner question names the terminal that raised it, and a
 * session gets another handle when it reconnects. A hold is for both:
 * - every session under the handle or node it is stored under, whoever is there now;
 * - the sessions that were there when it was bound, under whatever handle they have now. The driver
 *   remembers their Orca session IDs for as long as the hold is stored.
 *
 * Being bound only ever adds sessions. One held too many is seen as paused and can be resumed; one
 * held too few gets a message the owner had stopped.
 */
import path from 'node:path'
import { questionProject, readTextIfPresent, terminalOf, type HoldSources, type SessionLists } from './driver-facts'
import { cleanText } from './driver-scrub'
import { driverPaths, writeJsonAtomic } from './driver-store'

/** Who a hold is for. */
export interface HeldEntry {
  /** More than one when several sessions had the handle at once: all of them are held. */
  sessions: readonly string[]
  /** What the session was called, for the owner's list. */
  label?: string
}

/** By `pauseHoldKey`, or the key of an open owner question. */
export type HeldSessions = ReadonlyMap<string, HeldEntry>

type Json = Readonly<Record<string, unknown>>
type StoredHold = readonly [key: string, name: string]

const SCHEMA = 1
const LOCAL_HOST = 'local'
const MAX_LABEL_CHARS = 120
const QUESTION_PREFIX = 'question:'

export const heldSessionsFile = (stateDir: string): string => path.join(driverPaths(stateDir).dir, 'held-sessions.json')

/** `name`: the pause as it is stored. */
export const pauseHoldKey = (name: string): string => `pause:${name}`

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

function parseEntry(value: unknown): HeldEntry {
  const { sessions, label } = isObject(value) ? value : {}
  if (!Array.isArray(sessions) || sessions.length === 0 || !sessions.every(text)) throw new Error('a remembered hold names no session')
  return { sessions, ...(text(label) ? { label: text(label) } : {}) }
}

/** Throws when the file is there and cannot be used: who is held is then not known. */
export function readHeldSessions(stateDir: string): HeldSessions {
  const stored = readTextIfPresent(heldSessionsFile(stateDir))
  if (stored === null) return new Map()
  const raw: unknown = JSON.parse(stored)
  if (!isObject(raw) || raw.schema !== SCHEMA || !isObject(raw.holds)) throw new Error('the file held-sessions.json does not hold a list of holds')
  return new Map(Object.entries(raw.holds).map(([key, value]) => [key, parseEntry(value)]))
}

function writeHeldSessions(stateDir: string, held: HeldSessions): void {
  writeJsonAtomic(heldSessionsFile(stateDir), { schema: SCHEMA, holds: Object.fromEntries(held) })
}

/** The node of the mind map a session is in. Two sessions of one pane have the same one. */
const paneNode = (host: string, id: string): string => `agent:${host}:${id}`

/** The names a hold on this agent can be stored under: its handle, or its node in the mind map. */
function namesOfAgent(agent: Json, terminals: readonly unknown[]): string[] {
  const terminal = terminalOf(agent, terminals)
  const handles = agent.kind === 'chat' ? [] : [isObject(terminal) ? terminal.handle : undefined, agent.terminalHandle]
  return [...handles, paneNode(LOCAL_HOST, text(agent.paneKey) ?? text(agent.orcaSessionId) ?? '')].flatMap((name) => text(name) ?? [])
}

const entryOf = (sessions: readonly string[], label: unknown): HeldEntry => {
  const name = text(label)
  return { sessions: [...new Set(sessions)], ...(name ? { label: cleanText(name).slice(0, MAX_LABEL_CHARS) } : {}) }
}

/** The sessions listed under `name`; null when none with an ID is. */
function sessionsUnder(name: string, { agents, terminals }: SessionLists): HeldEntry | null {
  const found = agents.filter(isObject).filter((a) => (a.hostId ?? LOCAL_HOST) === LOCAL_HOST && text(a.orcaSessionId) && namesOfAgent(a, terminals).includes(name))
  return found.length > 0 ? entryOf(found.flatMap((a) => text(a.orcaSessionId) ?? []), found[0].title) : null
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
function remember(stateDir: string, stored: readonly StoredHold[], lists: SessionLists, excluded: HoldSources['excluded']): HeldSessions {
  const known = readHeldSessions(stateDir)
  const found = stored.flatMap(([key, name]): Array<[string, HeldEntry]> => {
    const entry = known.get(key) ?? sessionsUnder(name, lists)
    return entry ? [[key, entry]] : []
  })
  const next = new Map([...[...known].filter(([key]) => isUnreadQuestion(key, excluded)), ...found])
  const isSame = next.size === known.size && [...next].every(([key, entry]) => known.get(key) === entry)
  if (!isSame) writeHeldSessions(stateDir, next)
  return next
}

/**
 * The holds, with the sessions they were bound to beside the names they are stored under. With `lists`,
 * a complete listing, new holds are bound and those the owner lifted are forgotten; without it what is
 * remembered is used. Throws when the memory cannot be read or written.
 */
export function withHeldSessions(stateDir: string, sources: HoldSources, lists?: SessionLists): HoldSources {
  const [pauses, questions] = [storedPauses(sources), storedQuestions(sources)]
  const held = lists ? remember(stateDir, [...pauses, ...questions], lists, sources.excluded) : readHeldSessions(stateDir)
  const sessionsOf = (holds: readonly StoredHold[]): Set<string> => new Set(holds.flatMap(([key]) => held.get(key)?.sessions ?? []))
  return { ...sources, heldSessions: { paused: sessionsOf(pauses), asked: sessionsOf(questions) } }
}

/**
 * The owner paused or resumed `name` in the panel. A new pause is bound at once to the sessions `shown`
 * under it, so that a handle that changes before the next pass, or while the driver is off, loses nothing.
 *
 * Read and written in one step, but outside the driver's lock, which a pass may hold for minutes. A pass
 * of another Orca process at the same moment can lose the entry; the pause then still holds by its name,
 * and the next pass binds it again.
 */
export function noteAgentPause(stateDir: string, name: string, paused: boolean, shown: readonly PauseNode[] = []): void {
  const key = pauseHoldKey(name)
  const known = readHeldSessions(stateDir)
  const others = [...known].filter(([k]) => k !== key)
  const there = shown.filter((n) => n.sessionId && (n.host ?? LOCAL_HOST) === LOCAL_HOST && pauseNamesOf(n).includes(name))
  const entry = paused && there.length > 0 ? [[key, entryOf(there.flatMap((n) => n.sessionId ?? []), there[0].label)] as const] : []
  if (known.has(key) || entry.length > 0) writeHeldSessions(stateDir, new Map([...others, ...entry]))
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

/**
 * The stored pauses that hold a session, by the rule the driver goes by, and what its button is for:
 * the first of them, or the name a pause of it is stored under when nothing holds it. A session can be
 * held by its own pause and by one it shares; each Resume lifts one, its own first.
 */
export function pausesOf(node: PauseNode, paused: ReadonlySet<string>, held: HeldSessions): { keys: string[]; button: string } {
  const names = pauseNamesOf(node)
  const isBound = (name: string): boolean => node.sessionId !== undefined && held.get(pauseHoldKey(name))?.sessions.includes(node.sessionId) === true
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

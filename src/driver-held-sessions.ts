/**
 * Which session a stored hold was made for (docs/session-driver.md section 6). A pause is stored under
 * a terminal handle (or a node of the mind map) and an owner question names the terminal that raised it, and a session gets another handle when it reconnects.
 * The driver remembers the Orca session ID behind each stored hold for as long as the hold is stored:
 * the hold then follows that session, and no other one that gets its handle.
 *
 * A hold whose session is not known (none was ever listed under its handle, or Orca gives it no ID yet)
 * goes by handle, as it is stored.
 */
import path from 'node:path'
import { readTextIfPresent, terminalOf, type HoldSources, type SessionLists } from './driver-facts'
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

/** The names a hold on this agent can be stored under: its handle, or its node in the mind map. */
function namesOfAgent(agent: Json, terminals: readonly unknown[]): string[] {
  const terminal = terminalOf(agent, terminals)
  const handles = agent.kind === 'chat' ? [] : [isObject(terminal) ? terminal.handle : undefined, agent.terminalHandle]
  return [...handles, `agent:${LOCAL_HOST}:${text(agent.paneKey) ?? text(agent.orcaSessionId) ?? ''}`].flatMap((name) => text(name) ?? [])
}

const entryOf = (sessions: readonly string[], label: unknown): HeldEntry => {
  const name = text(label)
  return { sessions: [...new Set(sessions)], ...(name ? { label: cleanText(name).slice(0, MAX_LABEL_CHARS) } : {}) }
}

/** The sessions listed under `name`; null when there is none, or one whose ID is not known: the hold may be for that one. */
function sessionsUnder(name: string, { agents, terminals }: SessionLists): HeldEntry | null {
  const found = agents.filter(isObject).filter((a) => (a.hostId ?? LOCAL_HOST) === LOCAL_HOST && namesOfAgent(a, terminals).includes(name))
  const ids = found.flatMap((a) => text(a.orcaSessionId) ?? [])
  return ids.length > 0 && ids.length === found.length ? entryOf(ids, found[0].title) : null
}

const storedPauses = (sources: HoldSources): StoredHold[] => [...sources.pausedAgents].map((name) => [pauseHoldKey(name), name])
const storedQuestions = ({ openQuestionHandles, openQuestions }: HoldSources): StoredHold[] =>
  (openQuestions ?? [...openQuestionHandles].map((handle) => ({ key: handle, handle }))).map(({ key, handle }) => [`question:${key}`, handle])

/** What is remembered, brought in line with the holds that are stored now. */
function remember(stateDir: string, stored: readonly StoredHold[], lists: SessionLists): HeldSessions {
  const known = readHeldSessions(stateDir)
  const found = stored.flatMap(([key, name]): Array<[string, HeldEntry]> => {
    const entry = known.get(key) ?? sessionsUnder(name, lists)
    return entry ? [[key, entry]] : []
  })
  const next = new Map(found)
  const isSame = next.size === known.size && found.every(([key, entry]) => known.get(key) === entry)
  if (!isSame) writeHeldSessions(stateDir, next)
  return next
}

/**
 * The holds with the sessions they are for. With `lists`, a complete listing, new holds are bound to
 * their sessions and those the owner lifted are forgotten; without it what is remembered is used.
 * Throws when the memory cannot be read or written.
 */
export function withHeldSessions(stateDir: string, sources: HoldSources, lists?: SessionLists): HoldSources {
  const [pauses, questions] = [storedPauses(sources), storedQuestions(sources)]
  const held = lists ? remember(stateDir, [...pauses, ...questions], lists) : readHeldSessions(stateDir)
  const sessionsOf = (holds: readonly StoredHold[]): Set<string> => new Set(holds.flatMap(([key]) => held.get(key)?.sessions ?? []))
  const unbound = (holds: readonly StoredHold[]): Set<string> => new Set(holds.filter(([key]) => !held.has(key)).map(([, name]) => name))
  return { ...sources, pausedAgents: unbound(pauses), openQuestionHandles: unbound(questions), heldSessions: { paused: sessionsOf(pauses), asked: sessionsOf(questions) } }
}

/**
 * The owner paused or resumed `name` in the panel. A new pause is bound at once to the session shown
 * there, so that a handle that changes before the next pass, or while the driver is off, loses nothing.
 */
export function noteAgentPause(stateDir: string, name: string, paused: boolean, session?: { sessionId?: string; label?: string }): void {
  const key = pauseHoldKey(name)
  const known = readHeldSessions(stateDir)
  const others = [...known].filter(([k]) => k !== key)
  const entry = paused && session?.sessionId ? [[key, entryOf([session.sessionId], session.label)] as const] : []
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
  sessionId?: string
}

/**
 * The stored pause that holds a session, or null. `newKey`: what a pause of it would be stored under,
 * which is not its handle while that one stands for the pause of another session.
 */
export function pauseOf(node: PauseNode, paused: ReadonlySet<string>, held: HeldSessions): { key: string | null; newKey: string } {
  const isFor = (name: string): boolean => {
    const entry = held.get(pauseHoldKey(name))
    return !entry || node.sessionId === undefined || entry.sessions.includes(node.sessionId)
  }
  const own = [node.terminalHandle, node.id].filter((name): name is string => Boolean(name))
  const followed = [...paused].find((name) => node.sessionId !== undefined && held.get(pauseHoldKey(name))?.sessions.includes(node.sessionId))
  const key = own.find((name) => paused.has(name) && isFor(name)) ?? followed ?? null
  return { key, newKey: own.find((name) => !paused.has(name)) ?? node.id }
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
      const isListed = (entry?.sessions ?? [name]).some((id) => listed?.has(id))
      return { id: name, label: entry?.label ?? name, gone: listed !== null && !isListed }
    })
}

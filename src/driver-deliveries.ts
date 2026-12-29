/**
 * The messages of the last day, over all sessions and every process on this machine
 * (docs/session-driver.md section 4.2, guard 9): one small file in the driver's folder, read and
 * written only under the driver lock. The hourly limit is counted from it, never from memory or the
 * journal, so a reload, a second window or a rotated journal does not lift the limit.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readJournalTail, renameWithRetry, writeJsonAtomic, type DriverPaths } from './driver-store'

export const HOUR_MS = 60 * 60_000
export const MAX_NUDGES_PER_HOUR = 12
const KEEP_MS = 24 * HOUR_MS
const SCHEMA = 1
/** Journal lines looked through when there is no ledger yet. */
const SEED_ENTRIES = 500

export interface Delivery {
  /** The request key of the message, so that one message counts once. */
  id: string
  at: number
  /** `unknown`: it may have arrived, so it counts. */
  result: 'sent' | 'unknown'
}

/** Every method throws when the file cannot be read or written: how many messages went out is then not known. */
export interface DeliveryLedger {
  /** When each message of the last day went out, or may have. */
  times: () => number[]
  /** Enter a message. Done before it is sent, so that a crash cannot lose it. */
  note: (delivery: Delivery) => void
  /** What became of it; a refused one is taken out again. */
  settle: (id: string, result: 'sent' | 'unknown' | 'failed') => void
}

export const deliveriesFile = (paths: DriverPaths): string => path.join(paths.dir, 'deliveries.json')

function isDelivery(value: unknown): value is Delivery {
  if (typeof value !== 'object' || value === null) return false
  const { id, at, result } = value as Record<string, unknown>
  return typeof id === 'string' && Number.isFinite(at) && (result === 'sent' || result === 'unknown')
}

function parse(text: string): Delivery[] | null {
  try {
    const raw: unknown = JSON.parse(text)
    if (typeof raw !== 'object' || raw === null) return null
    const { schema, deliveries } = raw as Record<string, unknown>
    return schema === SCHEMA && Array.isArray(deliveries) && deliveries.every(isDelivery) ? deliveries : null
  } catch {
    // Not JSON: damaged, which the caller reports.
    return null
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null
    throw err
  }
}

export function createDeliveryLedger(paths: DriverPaths, now: () => number): DeliveryLedger {
  const file = deliveriesFile(paths)
  const save = (all: readonly Delivery[]): void =>
    writeJsonAtomic(file, { schema: SCHEMA, deliveries: all.filter((d) => now() - d.at < KEEP_MS) })

  /** A damaged file is put aside, and the hour counts as full: nobody knows how much of it was used. */
  const replaceDamaged = (): never => {
    const at = now()
    renameWithRetry(file, `${file}.corrupt-${at}`)
    save(Array.from({ length: MAX_NUDGES_PER_HOUR }, (_, i): Delivery => ({ id: `damaged-${at}-${i}`, at, result: 'unknown' })))
    throw new Error('the list of messages sent was damaged; nothing is sent for an hour')
  }

  const fromJournal = (): Delivery[] =>
    readJournalTail(paths, SEED_ENTRIES).flatMap((e, i): Delivery[] => {
      if (e.event !== 'nudge' || (e.result !== 'done' && e.result !== 'unknown')) return []
      return [{ id: `journal-${e.at}-${i}`, at: e.at, result: e.result === 'done' ? 'sent' : 'unknown' }]
    })

  const load = (): Delivery[] => {
    const text = readText(file)
    if (text === null) return fromJournal()
    return parse(text) ?? replaceDamaged()
  }

  return {
    times: () => load().map((d) => d.at).filter((at) => now() - at < KEEP_MS),
    note: (delivery) => save([...load().filter((d) => d.id !== delivery.id), delivery]),
    settle: (id, result) => save(load().flatMap((d) => (d.id !== id ? [d] : result === 'failed' ? [] : [{ ...d, result }])))
  }
}

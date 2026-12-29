/**
 * The driver's gate job (docs/session-driver.md section 5.2): it runs outside the passes, at most one
 * at a time, and stores its receipts when it ends. The driver lock stays held meanwhile, so no other
 * process starts a second one; no record is held open while commands run.
 */
import path from 'node:path'
import { runGates, type GateRunDeps, type GateRunOutcome } from './driver-gate-runner'
import type { Hold } from './driver-lock-keeper'
import { GATE_RETRY_MS } from './driver-pass-facts'
import { changeRecord, errorText, type GateJobInFlight, type GateRunRequest } from './driver-pass-run'
import { ensurePrivateDir } from './driver-private-dir'
import { appendJournal, readRecord, recordFileName, type DriverPaths } from './driver-store'
import type { DriverIntent, DriverMode, DriverRecord, GateReceipt, JournalEntry } from './driver-types'
import { createSemaphore } from './pr-lifecycle-test'
import { withAdvisoryRun, withIntent, withReceipts } from './session-driver'

export interface GateJobDeps {
  paths: DriverPaths
  now: () => number
  mode: () => DriverMode
  runCommand: GateRunDeps['runCommand']
  git: GateRunDeps['git']
  hold: () => Hold
  /** Why gates may not run now for this request (switched off, paused, other rules), or null. Asked before every gate. */
  mayRun: (request: GateRunRequest) => Promise<string | null>
  onError: (what: string) => void
  /** The receipts are stored. */
  onDone: () => void
}

export interface GateJob {
  current(): GateJobInFlight | null
  start(request: GateRunRequest): boolean
  /** Why the gates are not run again yet at this commit: the last run was given up a short time ago. */
  gaveUp(key: string, tip: string, advisory?: boolean): string | null
  /** The command that runs may finish; no other is started and the result is dropped. */
  stop(): void
  /** Settles when no job is running. For tests. */
  idle(): Promise<void>
}

function receiptText(r: GateReceipt): Pick<JournalEntry, 'result' | 'detail'> {
  const seconds = Math.round(r.durationMs / 1000)
  if (r.passed) return { result: 'done', detail: `${r.gateId}: passed in ${seconds} s` }
  if (r.timedOut) return { result: 'failed', detail: `${r.gateId}: stopped at its time limit after ${seconds} s` }
  if (r.exit === null) return { result: 'unknown', detail: `${r.gateId}: could not be run` }
  return { result: 'failed', detail: `${r.gateId}: failed with exit code ${r.exit} after ${seconds} s` }
}

function resultEntries(record: DriverRecord, outcome: GateRunOutcome, at: number, mode: DriverMode): JournalEntry[] {
  const base = { at, key: record.key, ...(record.label ? { label: record.label } : {}), to: record.state, rule: 'run-gates' as const, event: 'gate-result' as const, mode }
  return [
    ...outcome.receipts.map((r): JournalEntry => ({ ...base, ...receiptText(r) })),
    ...(outcome.calledOff ? [{ ...base, result: 'unknown' as const, detail: `the gate run was called off: ${outcome.calledOff}` }] : []),
    ...(outcome.voided ? [{ ...base, result: 'unknown' as const, detail: `the gate run was given up: ${outcome.voided}` }] : [])
  ]
}

type Held = Extract<Hold, { ok: true }>
const REPLACED = 'another action took the place of this gate run'
/** Runs of required and of advisory gates are noted in different places of the record. */
const noted = (record: DriverRecord, { advisory }: GateRunRequest): DriverIntent | null | undefined => (advisory ? record.advisoryRun : record.intent)
const isOurs = (record: DriverRecord, request: GateRunRequest): boolean => {
  const intent = noted(record, request)
  return intent?.action === 'run-gates' && intent.requestKey === request.requestKey
}
const cleared = (record: DriverRecord, { advisory }: GateRunRequest): DriverRecord => (advisory ? withAdvisoryRun(record, null) : withIntent(record, null))
const givenUpKey = (key: string, advisory = false): string => `${advisory ? 'advisory' : 'required'} ${key}`

export function createGateJob(deps: GateJobDeps): GateJob {
  const slot = createSemaphore(1)
  let job: GateJobInFlight | null = null
  let ending: Promise<void> = Promise.resolve()
  let stopped = false
  /** Per session, its last run that was given up. Without the wait it would start again at once, for ever. */
  const givenUp = new Map<string, { tip: string; reason: string; at: number }>()

  const noteEnd = ({ key, tip, advisory }: GateRunRequest, reason: string | undefined): void => {
    const about = givenUpKey(key, advisory)
    if (reason === undefined) givenUp.delete(about)
    else givenUp.set(about, { tip, reason, at: deps.now() })
  }

  const runCommand: GateRunDeps['runCommand'] = async (opts) => {
    if (stopped) throw new Error('the driver was stopped')
    return deps.runCommand(opts)
  }

  /** Why the run must not go on: the lock, the owner's switches, or another action in place of this one. */
  const stopReason = async (request: GateRunRequest, held: Held): Promise<string | null> => {
    const ended = (): string | null => (stopped ? 'the driver was stopped' : held.lost())
    const why = ended() ?? (await deps.mayRun(request)) ?? ended()
    if (why) return why
    const { record, error } = readRecord(deps.paths, request.key, deps.now())
    if (!record) return error ?? 'the record is gone'
    return isOurs(record, request) ? null : REPLACED
  }

  const storeResult = (request: GateRunRequest, outcome: GateRunOutcome): void => {
    const now = deps.now()
    const res = changeRecord(deps.paths, request.key, now, (record) => {
      if (!isOurs(record, request)) throw new Error(REPLACED)
      return withReceipts(cleared(record, request), outcome.receipts, request.currentHashes)
    })
    if ('error' in res) {
      deps.onError(`the gate results of ${request.key} could not be stored: ${res.error}`)
      return
    }
    appendJournal(deps.paths, resultEntries(res.record, outcome, now, deps.mode()))
  }

  const run = async (request: GateRunRequest, held: Held): Promise<void> => {
    try {
      const logs = ensurePrivateDir(deps.paths.gateLogsDir)
      if (logs.unsafe) throw new Error(logs.problem ?? 'the folder of the gate logs is not private')
      const logDir = path.join(deps.paths.gateLogsDir, recordFileName(request.key).replace(/\.json$/, ''))
      const { worktreePath, tip, mergeBase, gates, projectGates } = request
      const outcome = await runGates({ worktreePath, tip, ...(mergeBase ? { mergeBase } : {}), gates, projectGates, mayContinue: () => stopReason(request, held), deps: { runCommand, git: deps.git, now: deps.now, logDir, slot } })
      noteEnd(request, outcome.voided)
      const lost = held.lost()
      if (lost) deps.onError(`the gate results of ${request.key} were dropped: ${lost}`)
      else if (!stopped) storeResult(request, outcome)
    } catch (err: unknown) {
      noteEnd(request, errorText(err))
      deps.onError(`the gate run of ${request.key} broke off: ${errorText(err)}`)
    } finally {
      job = null
      held.release()
    }
    if (!stopped) deps.onDone()
  }

  return {
    current: () => job,
    start(request): boolean {
      if (job || stopped) return false
      const held = deps.hold()
      if (!held.ok) return false
      job = { key: request.key, identity: request.identity, tip: request.tip, requestKey: request.requestKey, ...(request.advisory ? { advisory: true } : {}) }
      ending = run(request, held)
      return true
    },
    gaveUp(key, tip, advisory): string | null {
      const last = givenUp.get(givenUpKey(key, advisory))
      return last && last.tip === tip && deps.now() - last.at < GATE_RETRY_MS ? last.reason : null
    },
    stop(): void {
      stopped = true
    },
    idle: () => ending
  }
}

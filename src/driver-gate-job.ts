/**
 * The driver's gate job (docs/session-driver.md section 5.2): it runs outside the passes, at most one
 * at a time, and stores its receipts when it ends. The driver lock stays held meanwhile, so no other
 * process starts a second one; no record is held open while commands run.
 */
import path from 'node:path'
import { runGates, type GateRunDeps, type GateRunOutcome } from './driver-gate-runner'
import type { Hold } from './driver-lock-keeper'
import { GATE_RETRY_MS } from './driver-pass-facts'
import { changeRecord, errorText, type GateRunRequest } from './driver-pass-run'
import { appendJournal, recordFileName, type DriverPaths } from './driver-store'
import type { DriverMode, DriverRecord, GateReceipt, JournalEntry } from './driver-types'
import { createSemaphore } from './pr-lifecycle-test'
import { withIntent, withReceipts } from './session-driver'

export interface GateJobDeps {
  paths: DriverPaths
  now: () => number
  mode: () => DriverMode
  runCommand: GateRunDeps['runCommand']
  git: GateRunDeps['git']
  hold: () => Hold
  onError: (what: string) => void
  /** The receipts are stored. */
  onDone: () => void
}

export interface GateJob {
  current(): Pick<GateRunRequest, 'key' | 'tip'> | null
  start(request: GateRunRequest): boolean
  /** Why the gates are not run again yet at this commit: the last run was given up a short time ago. */
  gaveUp(key: string, tip: string): string | null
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
    ...(outcome.voided ? [{ ...base, result: 'unknown' as const, detail: `the gate run was given up: ${outcome.voided}` }] : [])
  ]
}

export function createGateJob(deps: GateJobDeps): GateJob {
  const slot = createSemaphore(1)
  let job: Pick<GateRunRequest, 'key' | 'tip'> | null = null
  let ending: Promise<void> = Promise.resolve()
  let stopped = false
  /** Per session, its last run that was given up. Without the wait it would start again at once, for ever. */
  const givenUp = new Map<string, { tip: string; reason: string; at: number }>()

  const noteEnd = ({ key, tip }: GateRunRequest, reason: string | undefined): void => {
    if (reason === undefined) givenUp.delete(key)
    else givenUp.set(key, { tip, reason, at: deps.now() })
  }

  const runCommand: GateRunDeps['runCommand'] = async (opts) => {
    if (stopped) throw new Error('the driver was stopped')
    return deps.runCommand(opts)
  }

  const storeResult = (request: GateRunRequest, outcome: GateRunOutcome): void => {
    const now = deps.now()
    const res = changeRecord(deps.paths, request.key, now, (record) => {
      const mine = record.intent?.action === 'run-gates'
      return withReceipts(mine ? withIntent(record, null) : record, outcome.receipts)
    })
    if ('error' in res) {
      deps.onError(`the gate results of ${request.key} could not be stored: ${res.error}`)
      return
    }
    appendJournal(deps.paths, resultEntries(res.record, outcome, now, deps.mode()))
  }

  const run = async (request: GateRunRequest, release: () => void): Promise<void> => {
    try {
      const logDir = path.join(deps.paths.gateLogsDir, recordFileName(request.key).replace(/\.json$/, ''))
      const { worktreePath, tip, mergeBase, gates } = request
      const outcome = await runGates({ worktreePath, tip, ...(mergeBase ? { mergeBase } : {}), gates, deps: { runCommand, git: deps.git, now: deps.now, logDir, slot } })
      noteEnd(request, outcome.voided)
      if (!stopped) storeResult(request, outcome)
    } catch (err: unknown) {
      noteEnd(request, errorText(err))
      deps.onError(`the gate run of ${request.key} broke off: ${errorText(err)}`)
    } finally {
      job = null
      release()
    }
    if (!stopped) deps.onDone()
  }

  return {
    current: () => job,
    start(request): boolean {
      if (job || stopped) return false
      const held = deps.hold()
      if (!held.ok) return false
      job = { key: request.key, tip: request.tip }
      ending = run(request, held.release)
      return true
    },
    gaveUp(key, tip): string | null {
      const last = givenUp.get(key)
      return last && last.tip === tip && deps.now() - last.at < GATE_RETRY_MS ? last.reason : null
    },
    stop(): void {
      stopped = true
    },
    idle: () => ending
  }
}

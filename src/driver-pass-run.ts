/**
 * What the parts of one driver pass share (docs/session-driver.md section 7): the pass's
 * dependencies, its running state, and the only two ways it writes: a journal line, and a change to
 * one record made in a single synchronous step, so that no other write can come in between.
 */
import type { DriverPolicyConfig, DriverDecision, DriverRecord, DriverView, GateDef, JournalEntry, NudgeRecord, SessionFacts, SessionIdentity } from './driver-types'
import type { FactContext, FactDeps, RemoteFacts, Target, World } from './driver-pass-facts'
import type { FolderState } from './driver-folder-health'
import { sessionLabel } from './driver-pass-facts'
import type { DeliveryLedger } from './driver-deliveries'
import type { PolicyState } from './driver-policy-store'
import type { DriverRuntimeSettings } from './driver-settings'
import { errorText } from './driver-scrub'
import type { WorktreeMerge } from './session-driver-merge'
import { appendJournal, readRecord, writeRecord, type DriverPaths } from './driver-store'

export interface NudgeRequest {
  /** Last synchronous check at the point of release, after all asynchronous reads. */
  authorizationProblem: () => string | null
  /** The live terminal process from both lists. Chats have no terminal. */
  sameTurn?: (fresh: unknown) => boolean
  processIncarnation?: string
  ptyId?: string
  identity: SessionIdentity
  subject: string
  body: string
  requestKey: string
}

/** `failed`: Orca refused it and delivered nothing. `unknown`: it may have been delivered. */
export interface NudgeSendResult {
  /** The host confirmed our own pre-write cancellation. No nudge was attempted. */
  held?: boolean
  verificationTimeout?: boolean
  result: NudgeRecord['result']
  requestId?: string
  detail?: string
}

export interface GateRunRequest {
  key: string
  /** The intent this run carries out. */
  requestKey: string
  identity: SessionIdentity
  /** sha256 of the approved rules the gates come from. */
  policySha256: string
  worktreePath: string
  tip: string
  mergeBase?: string
  gates: GateDef[]
  /** Every approved gate of the project, for the diff guards. */
  projectGates: readonly GateDef[]
  /** Only gates the work does not wait for. */
  advisory?: boolean
  /** Command hashes of all the project's gates as they are now. */
  currentHashes: ReadonlySet<string>
}

/** The gate job in flight, as the passes see it. */
export type GateJobInFlight = Pick<GateRunRequest, 'key' | 'tip' | 'requestKey' | 'advisory' | 'identity'>

export interface DriverPassDeps extends FactDeps {
  paths: DriverPaths
  /** The settings the pass began with: every session is judged by the same ones. */
  settings: DriverRuntimeSettings
  /** The settings as they are now, for the look right before an action. */
  settingsNow: () => DriverRuntimeSettings
  now: () => number
  /** Seconds since this machine booted. */
  uptime: () => number
  pid: number
  /** Whether the driver's folder is its owner's alone. A closing is in one answer only. */
  folderState: () => FolderState
  /** The driver lock, one loop per machine. */
  takeLock: () => { ok: true; release: () => void } | { ok: false; reason: string }
  readPolicy: () => PolicyState
  worktreeExists: (worktreePath: string) => boolean
  /** If the transport cannot submit to native chats, hold before recording an intent. */
  inputVersion?: (identity: SessionIdentity) => number
  chatNudgeProblem?: string
  sendNudge: (request: NudgeRequest) => Promise<NudgeSendResult>
  /** Mails what the driver raised to the supervisor session. Absent: nothing is mailed. `failed` is tried again, `unknown` never. */
  sendNews?: (mail: { subject: string; body: string }) => Promise<NudgeSendResult>
  /** The messages of the last day, over all sessions and processes. */
  deliveries: DeliveryLedger
  /** The gate job in flight, if any. */
  gateJob: () => GateJobInFlight | null
  /** Why the gates of this session, required or advisory, are not run again yet at this commit, or null. */
  gatesGivenUp: (key: string, tip: string, advisory: boolean) => string | null
  /** Starts a gate job outside the pass; false when one is already in flight. */
  startGateRun: (request: GateRunRequest) => boolean
  /** Why no message can be sent in the supervisor's name now, or null. */
  senderProblem: () => string | null
  notify: (title: string, body: string) => void
  /** Writes a fault of the driver to the error log; optional so that a test needs none. */
  logError?: (source: string, message: string) => void
  /** Why nothing may be sent or run in this project any more (stopped, lock lost, switched off meanwhile), or null. */
  mayAct: (project: string, hostNames?: readonly string[]) => string | null
  requestKey: () => string
  previousView?: DriverView
  /** Told what the pass does next, in words that follow "it is". */
  onStep?: (doing: string) => void
  /** Errors to report with this pass, such as a previous one that took too long. */
  carriedErrors?: readonly string[]
}

/** One session once it was decided on. */
export interface Outcome {
  target: Target
  remote: RemoteFacts
  facts: SessionFacts
  decision: DriverDecision
  record: DriverRecord
  /** An earlier message to this session may or may not have left: none is sent in this pass. */
  recovered: boolean
  /** A runner check that may hold the exit routine after the decision. */
  retirementHold?: string
  inputHold?: string
  /** Merges other sessions made in this worktree that wait for the owner. */
  worktreeMerges: WorktreeMerge[]
}

export interface PassRun {
  readonly deps: DriverPassDeps
  readonly ctx: FactContext
  readonly rules: DriverPolicyConfig
  /** The rules the sessions were judged by; empty when none are approved. */
  readonly policySha256: string
  readonly now: number
  /** The latest lists read; replaced by the re-read before an action. */
  world: World
  readonly errors: string[]
  /** Why this pass sends and runs nothing, or null. */
  blocked: string | null
  /** No local terminal had a live process binding when a prompt was due. */
  missingBindings?: string
  verificationProblem?: string
  readonly outcomes: Map<string, Outcome>
  /** The records the sessions were judged with. */
  readonly judgedWith: Map<string, DriverRecord | null>
  changed: boolean
  /** Messages that went out, or may have. */
  sent: number
  /** Messages Orca refused. */
  refused: number
  started: number
  /** Messages that were due and waited, because there is no known supervisor session. */
  waitingForSender: number
  /** The same counts for what would have been done where the driver may not act. */
  readonly simulated: { sent: number; refused: number; started: number }
}

export { errorText }

/** Decisions rest on a record store that works: when it does not, nothing is sent or run. */
export function storeFailed(run: PassRun, why: string): void {
  const text = `the driver's records: ${why}`
  run.errors.push(text)
  run.blocked ??= text
}

export function journal(run: PassRun, entries: readonly JournalEntry[]): void {
  if (entries.length === 0) return
  run.changed = true
  try {
    appendJournal(run.deps.paths, entries)
  } catch (err: unknown) {
    run.errors.push(`the journal: ${errorText(err)}`)
  }
}

type EntryPart = Pick<JournalEntry, 'event' | 'result'> & Partial<JournalEntry>

export function entryFor(run: PassRun, o: Pick<Outcome, 'target' | 'decision'>, part: EntryPart): JournalEntry {
  const { target, decision } = o
  return {
    at: run.deps.now(),
    key: target.identity.key,
    label: sessionLabel(target.identity),
    to: decision.state,
    rule: decision.rule,
    mode: run.deps.settings.mode,
    factsKey: decision.factsKey,
    ...part
  }
}

/** Read one record, change it and write it, with nothing in between. Null when that failed. */
export function changeRecord(paths: DriverPaths, key: string, now: number, change: (record: DriverRecord) => DriverRecord): { record: DriverRecord } | { error: string } {
  try {
    const { record, error } = readRecord(paths, key, now)
    if (!record) return { error: error ?? 'the record is gone' }
    const written = writeRecord(paths, change(record), record.rev)
    return written.ok ? { record: written.record } : { error: 'another process changed the record' }
  } catch (err: unknown) {
    return { error: errorText(err) }
  }
}

/** `changeRecord` for a session of this pass; false, and no more actions, when it failed. */
export function updateOutcome(run: PassRun, o: Outcome, change: (record: DriverRecord) => DriverRecord): boolean {
  const res = changeRecord(run.deps.paths, o.target.identity.key, run.deps.now(), change)
  if ('error' in res) {
    storeFailed(run, res.error)
    return false
  }
  o.record = res.record
  run.changed = true
  return true
}

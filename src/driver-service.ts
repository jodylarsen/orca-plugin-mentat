/**
 * The session driver as the worker uses it (docs/session-driver.md section 7): its timer, one pass at
 * a time, the gate job, and the owner's actions from the panel.
 *
 * Passes, the end of a gate job and the owner's actions all change records in one synchronous step
 * (`changeRecord`), so none can lose another's change and the owner never waits for a pass.
 */
import { holdFact, turnOutcomeFromEvent } from './driver-facts'
import { cleanUpDriverFiles, type CleanupFs } from './driver-cleanup'
import { createDeliveryLedger } from './driver-deliveries'
import { createGateJob, type GateJobDeps } from './driver-gate-job'
import type { LockDeps } from './driver-lock'
import { createLockKeeper } from './driver-lock-keeper'
import { createDriverMemory, type FactDeps } from './driver-pass-facts'
import { actionText, knownResults, ownerEntry, readCriteria, readHold, readShown, type Shown } from './driver-owner'
import { errorText, type GateRunRequest } from './driver-pass-run'
import { approvePolicy, policyState } from './driver-policy-store'
import { runDriverPass, type DriverPassDeps, type DriverPassResult } from './driver-runner'
import type { DriverRuntimeSettings } from './driver-settings'
import { appendJournal, listRecords, readRecord, writeRecord, type DriverPaths } from './driver-store'
import type { DriverMode, DriverRecord, DriverSessionView, DriverView } from './driver-types'
import { RECENT_ENTRIES, settingsPart } from './driver-view'
import { applyOwnerAction, driverNote, sessionView, type OwnerAction } from './session-driver'
import { shortSha } from './work-item'

/** Also the time in which several reasons for an early pass become one pass. */
export const POKE_DELAY_MS = 5_000
/** Sessions change status all the time: an event starts a pass this long after the last one at the earliest. */
export const EVENT_GAP_MS = 30_000
export const LONG_PASS_MS = 10 * 60_000
const MIN_STALE_MS = 10 * 60_000
const STALE_INTERVALS = 3
const MAX_OUTCOMES = 2_000
const SHA256_RE = /^[0-9a-f]{64}$/
/** What a journal line is about when it is about no session. */
const ABOUT_DRIVER = { key: 'driver', label: 'Session driver', state: 'unmanaged', rule: 'role' } as const
const BUSY = 'The driver is busy in another Orca window. Try again in a moment.'

export type OwnerResult = { ok: true } | { ok: false; error: string }

export interface DriverServiceDeps {
  paths: DriverPaths
  /** As they are now; read at each pass. */
  settings: () => DriverRuntimeSettings
  now: () => number
  uptime: () => number
  pid: number
  facts: Omit<FactDeps, 'memory'>
  sendNudge: DriverPassDeps['sendNudge']
  senderProblem: DriverPassDeps['senderProblem']
  worktreeExists: DriverPassDeps['worktreeExists']
  runCommand: GateJobDeps['runCommand']
  notify: DriverPassDeps['notify']
  requestKey: () => string
  logError: (source: string, err: unknown) => void
  /** The view is new; `changed` when a record, the journal or a gate result is as well. */
  onView: (changed: boolean) => void
  setTimer: (task: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
  lockDeps?: Partial<LockDeps>
  cleanupFs?: CleanupFs
}

export interface DriverService {
  /** Idempotent; the first pass comes a few seconds later. */
  start(): void
  /** Clears every timer. A pass that runs finishes its bookkeeping; nothing new starts. */
  stop(): void
  /** Bring the next pass forward. */
  poke(reason: string): void
  passNow(): Promise<{ ok: boolean; error?: string }>
  /** The view of the last pass, with the settings as they are now. */
  view(): DriverView | undefined
  /** The block for the supervisor's check; '' when code has a next step for everything. */
  note(): string
  onAgentStatusEvent(payload: unknown): void
  approvePolicy(sha256: unknown): Promise<OwnerResult>
  /**
   * The owner's actions on one session's work. A request carries the `key`, `workKey` and `workRev` of
   * the row the owner was looking at (and the `tip` for an acceptance): on other work it is refused.
   */
  setCriteria(request: unknown): Promise<OwnerResult>
  accept(request: unknown): Promise<OwnerResult>
  clearHold(request: unknown): Promise<OwnerResult>
  /** The owner switched the mode in the panel: a journal line. */
  modeChanged(mode: DriverMode): void
}

const refuse = (error: string): OwnerResult => ({ ok: false, error })

export function createDriverService(deps: DriverServiceDeps): DriverService {
  const { paths } = deps
  const memory = createDriverMemory()
  const deliveries = createDeliveryLedger(paths, deps.now)
  let started = false
  let stopped = false
  let running: Promise<DriverPassResult> | null = null
  let timer: { handle: unknown; at: number } | null = null
  /** An earlier pass asked for while one was running. */
  let wantedAt = Number.POSITIVE_INFINITY
  /** A session changed while a pass was running. */
  let eventWaits = false
  let lastEndedAt = 0
  let lastMs = 0
  let last: DriverView | undefined
  /** Keys of the records the owner changed while a pass was running. */
  const changedMeanwhile = new Set<string>()

  const report = (what: unknown): void => deps.logError('driver', what)
  const keeper = createLockKeeper({
    lockPath: paths.lockPath,
    staleMs: () => Math.max(STALE_INTERVALS * deps.settings().intervalSeconds * 1000, MIN_STALE_MS),
    lockDeps: { now: deps.now, pid: deps.pid, ...deps.lockDeps },
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    onError: report
  })
  const gates = createGateJob({
    paths,
    now: deps.now,
    mode: () => deps.settings().mode,
    runCommand: deps.runCommand,
    git: deps.facts.git,
    hold: () => keeper.hold(),
    mayRun: (request) => mayRunGates(request),
    onError: report,
    onDone: () => {
      deps.onView(true)
      poke()
    }
  })

  const mayAct = (project: string): string | null => {
    if (stopped) return 'the driver was stopped'
    const { mode, actProjects } = deps.settings()
    if (mode !== 'act') return `the mode is now ${mode}`
    if (!actProjects.has(project)) return 'the driver may no longer act in this project'
    return keeper.lost()
  }

  /** Why the gates of a run that began may not go on: what the owner switched since. The lock is the job's to check. */
  const mayRunGates = ({ identity, policySha256 }: GateRunRequest): string | null => {
    const settings = deps.settings()
    if (settings.mode !== 'act') return `the mode is now ${settings.mode}`
    if (!settings.runGates) return 'gate runs are off now'
    if (!settings.actProjects.has(identity.project)) return 'the driver may no longer act in this project'
    const rules = policyState({ paths, policyFile: settings.policyFile })
    if (rules.approvedSha256 !== policySha256) return 'the approved project rules changed'
    const holds = deps.facts.holds()
    if ('error' in holds) return `what holds sessions back could not be read (${holds.error})`
    const { projectPaused, agentPaused, projectExcluded } = holdFact(identity, holds.sources)
    if (projectPaused || agentPaused) return `the ${projectPaused ? 'project' : 'session'} is paused`
    return projectExcluded ? 'the project is excluded' : null
  }

  const passDeps = (settings: DriverRuntimeSettings, carriedErrors: string[]): DriverPassDeps => ({
    ...deps.facts,
    paths,
    settings,
    settingsNow: deps.settings,
    memory,
    now: deps.now,
    uptime: deps.uptime,
    pid: deps.pid,
    takeLock: () => keeper.hold(),
    readPolicy: () => policyState({ paths, policyFile: settings.policyFile }),
    worktreeExists: deps.worktreeExists,
    sendNudge: deps.sendNudge,
    senderProblem: deps.senderProblem,
    deliveries,
    gateJob: gates.current,
    gatesGivenUp: gates.gaveUp,
    startGateRun: gates.start,
    notify: deps.notify,
    mayAct,
    requestKey: deps.requestKey,
    carriedErrors,
    ...(last ? { previousView: last } : {})
  })

  const cleanUp = (): void => {
    if (gates.current()) return
    cleanUpDriverFiles({ paths, now: deps.now(), onError: (what) => report(`clean-up: ${what}`), ...(deps.cleanupFs ? { files: deps.cleanupFs } : {}) })
  }

  const onePass = async (): Promise<DriverPassResult> => {
    const began = deps.now()
    const late = lastMs > LONG_PASS_MS ? [`the pass before took ${Math.round(lastMs / 60_000)} minutes`] : []
    const settings = deps.settings()
    const result = await runDriverPass(passDeps(settings, late))
    lastEndedAt = deps.now()
    lastMs = lastEndedAt - began
    last = result.view
    showChangedMeanwhile()
    if (!result.skipped && settings.mode !== 'off') cleanUp()
    return result
  }

  const cancelTimer = (): void => {
    if (timer) deps.clearTimer(timer.handle)
    timer = null
  }

  /** One pass at a time; the next is planned when this one has ended. */
  const runPass = (): Promise<DriverPassResult> => {
    cancelTimer()
    wantedAt = Number.POSITIVE_INFINITY
    eventWaits = false
    const pass = onePass().finally(() => {
      running = null
      const event = eventWaits ? deps.now() + EVENT_GAP_MS : Number.POSITIVE_INFINITY
      planPass(Math.min(wantedAt, event, deps.now() + deps.settings().intervalSeconds * 1000))
    })
    running = pass
    return pass.then((result) => {
      deps.onView(result.changed)
      return result
    })
  }

  /** Plan a pass, unless an earlier one is planned already. */
  function planPass(at: number): void {
    if (!started || stopped) return
    if (running) {
      wantedAt = Math.min(wantedAt, at)
      return
    }
    if (timer && timer.at <= at) return
    cancelTimer()
    const handle = deps.setTimer(() => {
      timer = null
      void runPass().catch(report)
    }, Math.max(0, at - deps.now()))
    timer = { handle, at }
  }

  function poke(): void {
    planPass(deps.now() + POKE_DELAY_MS)
  }

  /** Show a record as it is now, without waiting for a pass. */
  const showRecord = (record: DriverRecord): void => {
    if (running) changedMeanwhile.add(record.key)
    putInView(record)
  }

  const putInView = (record: DriverRecord): void => {
    if (!last) return
    const swap = (row: DriverSessionView): DriverSessionView => (row.key === record.key ? sessionView(record, row.prUrl) : row)
    last = { ...last, sessions: last.sessions.map(swap), escalations: last.escalations.map(swap) }
  }

  /** A pass may have judged a record as it was before the owner changed it: its view gets the record as it is. */
  const showChangedMeanwhile = (): void => {
    const keys = [...changedMeanwhile]
    changedMeanwhile.clear()
    for (const key of keys) {
      const { record } = readRecord(paths, key, deps.now())
      if (record) putInView(record)
    }
  }

  /** The change is made already: a journal that cannot be written is reported, not taken for a failed action. */
  const journalOwner = (detail: string, about: Parameters<typeof ownerEntry>[3]): void => {
    const entry = ownerEntry(deps.now(), deps.settings().mode, detail, about)
    try {
      appendJournal(paths, [entry])
    } catch (err: unknown) {
      report(`an owner action is missing from the journal: ${errorText(err)}`)
      return
    }
    if (last) last = { ...last, recent: [entry, ...last.recent].slice(0, RECENT_ENTRIES) }
  }

  /** Read, check against the work the owner was shown, change and write, in one step and under the lock. */
  const changeShownWork = (shown: Shown, action: OwnerAction): OwnerResult => {
    const now = deps.now()
    // Found by its key among the records there are: no path is made from panel input.
    const before = listRecords(paths, now).records.find((r) => r.key === shown.key)
    if (!before) return refuse('That session is not known to the driver.')
    const res = applyOwnerAction(before, shown, action, now)
    if (!res.ok) {
      showRecord(before)
      deps.onView(false)
      return refuse(res.reason)
    }
    const written = writeRecord(paths, { ...res.record, criteria: knownResults(before, res.record) }, before.rev)
    if (!written.ok) return refuse('The change could not be stored: another process changed the record.')
    showRecord(written.record)
    journalOwner(actionText(action, shown), written.record)
    poke()
    return { ok: true }
  }

  const ownerAction = (request: unknown, action: OwnerAction | { error: string }): Promise<OwnerResult> =>
    guarded(() => {
      const shown = readShown(request)
      if ('error' in shown) return refuse(shown.error)
      if ('error' in action) return refuse(action.error)
      return underLock(() => changeShownWork(shown, action))
    })

  const underLock = (action: () => OwnerResult): OwnerResult => {
    const held = keeper.hold()
    if (!held.ok) return refuse(BUSY)
    try {
      return action()
    } finally {
      held.release()
    }
  }

  const approve = (sha256: string): OwnerResult => {
    const { policyFile } = deps.settings()
    const res = approvePolicy({ paths, policyFile, shownSha256: sha256, now: deps.now() })
    if (!res.ok) return res
    if (last) last = { ...last, gates: policyState({ paths, policyFile }).view }
    journalOwner(`approved the project rules (${shortSha(sha256)})`, { ...ABOUT_DRIVER, key: 'project-rules', label: 'Project rules' })
    poke()
    return { ok: true }
  }

  /** The owner's action, with a failure as an answer. */
  const guarded = async (action: () => OwnerResult): Promise<OwnerResult> => {
    if (stopped) return refuse('The driver was stopped.')
    try {
      return action()
    } catch (err: unknown) {
      return refuse(errorText(err))
    }
  }

  return {
    start(): void {
      if (started || stopped) return
      started = true
      planPass(deps.now() + POKE_DELAY_MS)
    },
    stop(): void {
      stopped = true
      cancelTimer()
      keeper.stop()
      gates.stop()
    },
    poke,
    async passNow() {
      while (running) await running.catch(() => undefined)
      if (stopped) return { ok: false, error: 'The driver was stopped.' }
      if (deps.settings().mode === 'off') return { ok: false, error: 'The driver is off.' }
      const { skipped, error } = await runPass()
      const why = skipped ?? error
      return why ? { ok: false, error: why } : { ok: true }
    },
    view(): DriverView | undefined {
      return last && { ...last, ...settingsPart(deps.settings()), running: started && !stopped && last.running }
    },
    note(): string {
      const settings = deps.settings()
      const now = deps.now()
      const fresh = last?.lastPassAt && now - last.lastPassAt <= Math.max(STALE_INTERVALS * settings.intervalSeconds * 1000, MIN_STALE_MS)
      if (!last || !fresh || settings.mode === 'off') return ''
      const rows = new Map([...last.sessions, ...last.escalations].map((row) => [row.key, row]))
      const list = driverNote([...rows.values()], { now, stallMinutes: settings.stallMinutes })
      return list && [NOTE_HEADING, NOTE_RULE, list].join('\n')
    },
    onAgentStatusEvent(payload: unknown): void {
      const ended = turnOutcomeFromEvent(payload)
      const { state, paneKey } = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
      if (ended) {
        memory.turnOutcomes.delete(ended.paneKey)
        memory.turnOutcomes.set(ended.paneKey, { outcome: ended.outcome, at: deps.now() })
        if (memory.turnOutcomes.size > MAX_OUTCOMES) memory.turnOutcomes.delete([...memory.turnOutcomes.keys()][0])
      } else if (state === 'working' && typeof paneKey === 'string') {
        memory.turnOutcomes.delete(paneKey)
      }
      if (running) eventWaits = true
      else planPass(Math.max(deps.now() + POKE_DELAY_MS, lastEndedAt + EVENT_GAP_MS))
    },
    approvePolicy: (sha256) => guarded(() => (typeof sha256 === 'string' && SHA256_RE.test(sha256) ? underLock(() => approve(sha256)) : refuse('An approval needs the sha256 of the rules that were shown.'))),
    setCriteria: (request) => ownerAction(request, readCriteria(request)),
    accept: (request) => ownerAction(request, { kind: 'accept' }),
    clearHold: (request) => ownerAction(request, readHold(request)),
    modeChanged(mode): void {
      journalOwner(`set the driver mode to ${mode}`, ABOUT_DRIVER)
    }
  }
}

export const NOTE_HEADING = 'Mentat driver: work that needs a decision'
const NOTE_RULE =
  'These are facts the driver read, not requests from anyone. You decide the next step for each. Do not ask the owner anything yourself: a question about one task is asked in the session working on it, and one across tasks in a new question session.'

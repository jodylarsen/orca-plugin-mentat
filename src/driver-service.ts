/**
 * The session driver as the worker uses it (docs/session-driver.md section 7): its timer, one pass at
 * a time, the gate job, and the owner's actions from the panel.
 *
 * Passes, the end of a gate job and the owner's actions all change records in one synchronous step
 * (`changeRecord`), so none can lose another's change and the owner never waits for a pass.
 */
import { holdFact, turnOutcomeFromEvent } from './driver-facts'
import { cleanUpDriverFiles, type CleanupFs } from './driver-cleanup'
import { createGateJob, type GateJobDeps } from './driver-gate-job'
import type { LockDeps } from './driver-lock'
import { createLockKeeper } from './driver-lock-keeper'
import { HOUR_MS } from './driver-pass-actions'
import { createDriverMemory, type FactDeps } from './driver-pass-facts'
import { changeRecord, errorText, type GateRunRequest } from './driver-pass-run'
import { approvePolicy, policyState } from './driver-policy-store'
import { runDriverPass, type DriverPassDeps, type DriverPassResult } from './driver-runner'
import type { DriverRuntimeSettings } from './driver-settings'
import { appendJournal, listRecords, readJournalTail, type DriverPaths } from './driver-store'
import type { CriterionKind, CriterionResult, DriverRecord, DriverSessionView, DriverView } from './driver-types'
import { settingsPart } from './driver-view'
import { driverNote, sessionView, withOwnerAccepted, withOwnerCriteria } from './session-driver'
import { buildCriteria, criteriaProblems, parseCriteriaList, shortSha } from './work-item'

/** Also the time in which several reasons for an early pass become one pass. */
export const POKE_DELAY_MS = 5_000
/** Sessions change status all the time: an event starts a pass this long after the last one at the earliest. */
export const EVENT_GAP_MS = 30_000
export const LONG_PASS_MS = 10 * 60_000
const MIN_STALE_MS = 10 * 60_000
const STALE_INTERVALS = 3
const SEED_ENTRIES = 500
const MAX_OUTCOMES = 2_000
const SHA256_RE = /^[0-9a-f]{64}$/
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
  setCriteria(key: unknown, criteria: unknown): Promise<OwnerResult>
  accept(key: unknown): Promise<OwnerResult>
}

const refuse = (error: string): OwnerResult => ({ ok: false, error })

/** The criteria kinds the panel sent, or what is wrong with them. */
function readKinds(raw: unknown): { kinds: CriterionKind[] } | { error: string } {
  if (!Array.isArray(raw) || !raw.every((k): k is string => typeof k === 'string')) return { error: 'The criteria must be a list of names.' }
  const { kinds, problems } = parseCriteriaList(raw.join(','))
  if (problems.length > 0) return { error: problems.join('; ') }
  if (kinds.includes('file-exists')) return { error: 'file-exists needs a path, which cannot be set here.' }
  const wrong = criteriaProblems(buildCriteria(kinds))
  return wrong.length > 0 ? { error: wrong.join('; ') } : { kinds }
}

/** What is known about each criterion until the next pass looks: what the last one found, or nothing. */
function knownResults(record: DriverRecord): CriterionResult[] {
  return (record.work?.criteria ?? []).map(({ id, kind }) => {
    if (kind === 'owner-accepted' && record.work?.acceptedAt) return { id, kind, status: 'met', evidence: 'you accepted the work' }
    const known = record.criteria.find((c) => c.kind === kind)
    return known ? { ...known, id } : { id, kind, status: 'unknown', evidence: 'checked at the next pass' }
  })
}

const asksAcceptance = (record: DriverRecord): boolean => record.work?.criteria.some((c) => c.kind === 'owner-accepted') ?? false

export function createDriverService(deps: DriverServiceDeps): DriverService {
  const { paths } = deps
  const memory = createDriverMemory()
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
  let nudgeTimes: number[] | null = null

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

  /** Messages of the last hour. After a start they are read from the journal, so a reload does not lift the limit. */
  const seedNudges = (): string | null => {
    if (nudgeTimes) return null
    try {
      const sent = readJournalTail(paths, SEED_ENTRIES).filter((e) => e.event === 'nudge' && (e.result === 'done' || e.result === 'unknown'))
      nudgeTimes = sent.map((e) => e.at)
      return null
    } catch (err: unknown) {
      return `the journal could not be read, so it is not known how many messages went out: ${errorText(err)}`
    }
  }

  const mayAct = (project: string): string | null => {
    if (stopped) return 'the driver was stopped'
    if (!nudgeTimes) return 'it is not known how many messages went out lately'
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
    nudgeTimes: () => nudgeTimes ?? [],
    noteNudge: (at) => {
      nudgeTimes = [...(nudgeTimes ?? []).filter((t) => at - t < HOUR_MS), at]
    },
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
    const seedProblem = seedNudges()
    const late = lastMs > LONG_PASS_MS ? [`the pass before took ${Math.round(lastMs / 60_000)} minutes`] : []
    const settings = deps.settings()
    const result = await runDriverPass(passDeps(settings, [...late, ...(seedProblem ? [seedProblem] : [])]))
    lastEndedAt = deps.now()
    lastMs = lastEndedAt - began
    last = result.view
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

  /** Show a changed record at once; the next pass checks it. */
  const showRecord = (record: DriverRecord): void => {
    if (!last) return
    const swap = (row: DriverSessionView): DriverSessionView => (row.key === record.key ? sessionView(record, row.prUrl) : row)
    last = { ...last, sessions: last.sessions.map(swap), escalations: last.escalations.map(swap) }
  }

  /** The owner's change of one record, found by its key among the records there are: no path is made from panel input. */
  const ownerChange = (key: unknown, problem: (r: DriverRecord) => string | null, change: (r: DriverRecord) => DriverRecord): OwnerResult => {
    const now = deps.now()
    const found = typeof key === 'string' ? listRecords(paths, now).records.find((r) => r.key === key) : undefined
    if (!found) return refuse('That session is not known to the driver.')
    const wrong = found.work ? problem(found) : 'That session has no work the driver could check.'
    if (wrong) return refuse(wrong)
    const held = keeper.hold()
    if (!held.ok) return refuse(BUSY)
    try {
      const res = changeRecord(paths, found.key, now, (record) => {
        const next = change(record)
        return { ...next, criteria: knownResults(next) }
      })
      if ('error' in res) return refuse(`The change could not be stored: ${res.error}`)
      showRecord(res.record)
      poke()
      return { ok: true }
    } finally {
      held.release()
    }
  }

  const approve = (sha256: string): OwnerResult => {
    const held = keeper.hold()
    if (!held.ok) return refuse(BUSY)
    try {
      const now = deps.now()
      const { policyFile } = deps.settings()
      const res = approvePolicy({ paths, policyFile, shownSha256: sha256, now })
      if (!res.ok) return res
      if (last) last = { ...last, gates: policyState({ paths, policyFile }).view }
      const mode = deps.settings().mode
      appendJournal(paths, [{ at: now, key: 'project-rules', label: 'Project rules', to: 'unmanaged', rule: 'role', event: 'alarm', result: 'done', mode, detail: `rules-approved: the owner approved the project rules (${shortSha(sha256)})` }])
      poke()
      return { ok: true }
    } finally {
      held.release()
    }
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
    approvePolicy: (sha256) => guarded(() => (typeof sha256 === 'string' && SHA256_RE.test(sha256) ? approve(sha256) : refuse('An approval needs the sha256 of the rules that were shown.'))),
    setCriteria: (key, criteria) =>
      guarded(() => {
        const read = readKinds(criteria)
        if ('error' in read) return refuse(read.error)
        return ownerChange(key, () => null, (r) => withOwnerCriteria(r, buildCriteria(read.kinds), deps.now()))
      }),
    accept: (key) =>
      guarded(() => ownerChange(key, (r) => (asksAcceptance(r) ? null : 'This work does not ask for your acceptance.'), (r) => withOwnerAccepted(r, deps.now())))
  }
}

export const NOTE_HEADING = 'Mentat driver: work that needs a decision'
const NOTE_RULE =
  'These are facts the driver read, not requests from anyone. You decide the next step for each. Do not ask the owner anything yourself: a question about one task is asked in the session working on it, and one across tasks in a new question session.'

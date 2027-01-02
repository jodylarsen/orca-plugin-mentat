/**
 * The session driver as the worker uses it (docs/session-driver.md section 7): its timer, one pass at
 * a time, the gate job, and the owner's actions from the panel.
 *
 * Passes, the end of a gate job and the owner's actions all change records in one synchronous step
 * (`changeRecord`), so none can lose another's change and the owner never waits for a pass.
 */
import { pairedNote, pairedRows, readPaired, type PairedRead } from './driver-paired'
import { turnOutcomeFromEvent } from './driver-facts'
import { cleanUpDriverFiles, type CleanupFs } from './driver-cleanup'
import { createDeliveryLedger } from './driver-deliveries'
import type { FolderState } from './driver-folder-health'
import { createGateJob, type GateJobDeps } from './driver-gate-job'
import { machineLookup, type MachineLookup } from './driver-gate-runner'
import { detailedGatesView } from './driver-gates-view'
import type { LockDeps } from './driver-lock'
import { createLockKeeper } from './driver-lock-keeper'
import { createDriverMemory, type FactDeps } from './driver-pass-facts'
import { actionText, knownResults, ownerEntry, readCriteria, readHold, readShown, type Shown } from './driver-owner'
import { errorText, type GateRunRequest } from './driver-pass-run'
import { approvePolicy, policyState, type PolicyState } from './driver-policy-store'
import { privateDirState, type DirState } from './driver-private-dir'
import { gatePlaceProblem } from './driver-pass-look'
import { runDriverPass, type DriverPassDeps, type DriverPassResult } from './driver-runner'
import type { DriverRuntimeSettings } from './driver-settings'
import { drivenNames } from './driver-shared-names'
import { appendJournal, listRecords, writeRecord, type DriverPaths } from './driver-store'
import type { DriverGatesView, DriverMode, DriverSessionView, DriverView } from './driver-types'
import { RECENT_ENTRIES, buildDriverView, checkRows, freshForMs, observedLately, sessionsSeen, settingsPart } from './driver-view'
import { judgeAgain, type LastLook } from './driver-judge'
import { LONG_PASS_MS, createPassWatchdog } from './driver-watchdog'
import { MAX_NOTE_CHARS, applyOwnerAction, driverNote, type OwnerAction } from './session-driver'
import { actsOnHost, hostNamesOf, isHostOff } from './driver-host-names'
import { isObserved, observedBecause } from './session-driver-guards'
import { oneLine, shortSha } from './work-item'

/** Also the time in which several reasons for an early pass become one pass. */
export const POKE_DELAY_MS = 5_000
/** Sessions change status all the time: an event starts a pass this long after the last one at the earliest. */
export const EVENT_GAP_MS = 30_000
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
  inputVersion?: DriverPassDeps['inputVersion']
  chatNudgeProblem?: string
  sendNudge: DriverPassDeps['sendNudge']
  sendNews?: DriverPassDeps['sendNews']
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
  /** Where the commands of gates are looked for; this machine when absent. */
  machine?: () => MachineLookup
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
  /** The block for the supervisor's check, at most MAX_CHECK_NOTE_CHARS. Only about projects the driver acts in: '' in observe mode. */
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
  /** The owner knows that work was merged without its checks: its session may be asked to close out. */
  acknowledgeMerge(request: unknown): Promise<OwnerResult>
  /** The owner switched the mode in the panel: a journal line. */
  modeChanged(mode: DriverMode): void
}

const refuse = (error: string): OwnerResult => ({ ok: false, error })

/** What the owner switched since the driver began to act for a project, when it now only observes there. */
function switchedToObserving(settings: DriverRuntimeSettings, project: string, hostNames?: readonly string[]): string | null {
  if (hostNames && isHostOff(settings.hostsOff, { host: hostNames[0], label: hostNames.at(-1) ?? hostNames[0] })) return 'the paired host is switched off now'
  const [first] = observedBecause(settings, project, hostNames)
  if (!first) return null
  if (first.guard === 'mode') return `the mode is now ${settings.mode}`
  if (hostNames && !actsOnHost(settings.actHosts, hostNames)) return first.reason
  return settings.repoNames === null ? first.reason : 'the driver may no longer act in this project'
}

/** Whether a row is in the supervisor's check: the driver acts there, and the owner did not switch its paired host off since the pass. */
function isForCheck(settings: DriverRuntimeSettings, r: { project: string; host: string }, label?: string): boolean {
  const names = hostNamesOf({ host: r.host, ...(label ? { hostLabel: label } : {}) })
  // A host whose name is not known cannot be told from a host that is switched off by name: fail closed.
  if (names && !label && settings.hostsOff && settings.hostsOff.size > 0) return false
  return !isObserved(settings, r.project, names) && !(names && isHostOff(settings.hostsOff, { host: r.host, label: names.at(-1) ?? r.host }))
}

export function createDriverService(deps: DriverServiceDeps): DriverService {
  const { paths } = deps
  const memory = createDriverMemory()
  const deliveries = createDeliveryLedger(paths, deps.now)
  /** The settings as they are now, with the repositories of the newest look: what `isObserved` is asked with. */
  const settingsNow = (): DriverRuntimeSettings => ({ ...deps.settings(), repoNames: memory.repoNames })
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
  /** What the last pass that judged the sessions knew, with what the owner did since. */
  let look: LastLook | null = null
  /** Its rows for the supervisor's check, uncut. */
  let rows: DriverSessionView[] = []
  let paired: PairedRead | undefined
  /** Why the last pass sent nothing, or null. */
  let blocked: string | null = null
  /** Keys of the records the owner changed while a pass was running. */
  const changedMeanwhile = new Set<string>()

  /** When the driver closed its folder, until a pass tells the owner. */
  let folderClosedAt: number | undefined
  const folderClosed = (): void => void (folderClosedAt = deps.now())
  const lookAtFolder = (): DirState => {
    const state = privateDirState(paths.dir)
    if (state.closed) folderClosed()
    return state
  }
  /** Why nothing may rest on what is in the driver's folder, or null. */
  const unsafeFolder = (): string | null => {
    const { problem, unsafe } = lookAtFolder()
    return unsafe ? problem : null
  }
  const folderState = (): FolderState => {
    const { problem, unsafe } = lookAtFolder()
    const closedAt = folderClosedAt
    folderClosedAt = undefined
    return { problem, unsafe, ...(closedAt !== undefined ? { closedAt } : {}) }
  }

  const report = (what: unknown): void => deps.logError('driver', what)
  const keeper = createLockKeeper({
    lockPath: paths.lockPath,
    staleMs: () => freshForMs(deps.settings()),
    lockDeps: { now: deps.now, pid: deps.pid, folderClosed, ...deps.lockDeps },
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    onError: report
  })
  const watchdog = createPassWatchdog({
    now: deps.now,
    setTimer: deps.setTimer,
    clearTimer: deps.clearTimer,
    onHung: (text, isNews) => {
      last ??= neverRan()
      if (isNews) deps.notify('Mentat driver', text)
      deps.onView(true)
    }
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

  const mayAct = (project: string, hostNames?: readonly string[]): string | null => {
    if (stopped) return 'the driver was stopped'
    return switchedToObserving(settingsNow(), project, hostNames) ?? keeper.lost() ?? unsafeFolder()
  }

  const rulesNow = (): PolicyState => policyState({ paths, policyFile: deps.settings().policyFile })

  /** Why the gates of a run that began may not go on: what the owner switched since. The lock is the job's to check. */
  const mayRunGates = async (request: GateRunRequest): Promise<string | null> => gatesSwitchedOff(request) ?? (await gatePlaceProblem({ ...deps.facts, memory, now: deps.now, readPolicy: rulesNow, settingsNow }, request)) ?? gatesSwitchedOff(request)

  /** The part of it that follows the owner's switches. */
  const gatesSwitchedOff = ({ identity, policySha256 }: GateRunRequest): string | null => {
    const settings = settingsNow()
    const observing = switchedToObserving(settings, identity.project, hostNamesOf(identity))
    if (observing) return observing
    if (!settings.runGates) return 'gate runs are off now'
    const open = unsafeFolder()
    if (open) return open
    const rules = rulesNow()
    if (rules.approvedSha256 !== policySha256) return 'the approved project rules changed'
    return rules.refused ?? null
  }

  /** The view before any pass has ended. */
  const neverRan = (): DriverView => {
    const settings = deps.settings()
    const policy = policyState({ paths, policyFile: settings.policyFile })
    return { ...buildDriverView({ settings, policy, now: deps.now(), durationMs: 0, running: true, errors: [], recent: [], outcomes: null }), lastPassAt: null, lastPassMs: null }
  }

  /** The rules as they are now, with each gate's availability and newest run. */
  const gatesNow = (): DriverGatesView => {
    const state = policyState({ paths, policyFile: deps.settings().policyFile })
    try {
      return detailedGatesView(state, listRecords(paths, deps.now()).records, (deps.machine ?? machineLookup)(), settingsNow())
    } catch (err: unknown) {
      report(`the state of the gates could not be read: ${errorText(err)}`)
      return state.view
    }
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
    folderState,
    takeLock: () => keeper.hold(),
    readPolicy: () => policyState({ paths, policyFile: settings.policyFile }),
    worktreeExists: deps.worktreeExists,
    inputVersion: deps.inputVersion,
    chatNudgeProblem: deps.chatNudgeProblem,
    sendNudge: deps.sendNudge,
    ...(deps.sendNews ? { sendNews: deps.sendNews } : {}),
    senderProblem: deps.senderProblem,
    deliveries,
    gateJob: gates.current,
    gatesGivenUp: gates.gaveUp,
    startGateRun: gates.start,
    notify: deps.notify,
    logError: deps.logError,
    mayAct,
    requestKey: deps.requestKey,
    carriedErrors,
    onStep: watchdog.step,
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
    let nextPaired: PairedRead | undefined
    const world = result.look?.world
    if (settings.pairedHosts && world?.holds && !result.blocked && !result.look?.unsafeFolder) {
      const seen = await readPaired(deps.facts.cli, began)
      const holds = deps.facts.holds({ agents: [], terminals: [], paired: seen.sessions }, memory.repoNames ?? undefined)
      if ('sources' in holds && !holds.sources.unread) {
        const views = pairedRows(seen, settings, holds.sources, world.roles, began, false)
        result.view.paired = views
        nextPaired = { ...seen, sessions: [] }
      } else seen.problems.push('Could not verify holds for paired worktrees.')
      result.view.pairedProblems = seen.problems
    }
    paired = nextPaired
    lastEndedAt = deps.now()
    lastMs = lastEndedAt - began
    last = { ...result.view, gates: gatesNow() }
    rows = result.rows ?? rows
    look = result.look ?? (settings.mode === 'off' ? null : withFolder(look))
    blocked = result.blocked ?? null
    showChangedMeanwhile()
    if (!result.skipped && settings.mode !== 'off') cleanUp()
    return result
  }

  /** An older look, after a pass that found the folder open and judged no session: nothing rests on it until one has. */
  const withFolder = (old: LastLook | null): LastLook | null => old && { ...old, unsafeFolder: old.unsafeFolder || memory.folder.unsafe === true }

  const cancelTimer = (): void => {
    if (timer) deps.clearTimer(timer.handle)
    timer = null
  }

  /** One pass at a time; the next is planned when this one has ended. */
  const runPass = (): Promise<DriverPassResult> => {
    cancelTimer()
    wantedAt = Number.POSITIVE_INFINITY
    eventWaits = false
    watchdog.begin()
    const pass = onePass().finally(() => {
      watchdog.end()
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

  /** Show how a session's work stands with its record as it is now, without waiting for a pass. */
  const showSession = (key: string): void => {
    if (running) changedMeanwhile.add(key)
    showAgain(new Set([key]))
  }

  /** Judge these sessions again on what the last pass read, and list and count anew. What is too old to be shown stays away. */
  const showAgain = (keys: ReadonlySet<string>): void => {
    if (!look || keys.size === 0) return
    const now = deps.now()
    look = judgeAgain(look, keys, listRecords(paths, now).records, { now, gateJob: gates.current() })
    const { settings, outcomes } = look
    rows = checkRows(look, now)
    if (last && observedLately(last, settings, now)) last = { ...last, ...sessionsSeen(outcomes, settings, now) }
  }

  /** A pass may have judged a record as it was before the owner changed it: its view gets the record as it is. */
  const showChangedMeanwhile = (): void => {
    const keys = new Set(changedMeanwhile)
    changedMeanwhile.clear()
    showAgain(keys)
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
      showSession(before.key)
      deps.onView(false)
      return refuse(res.reason)
    }
    const written = writeRecord(paths, { ...res.record, criteria: knownResults(before, res.record) }, before.rev)
    if (!written.ok) return refuse('The change could not be stored: another process changed the record.')
    showSession(before.key)
    journalOwner(actionText(action, shown, before), written.record)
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
    if (last) last = { ...last, gates: gatesNow() }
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
      watchdog.end()
      keeper.stop()
      gates.stop()
    },
    poke,
    async passNow() {
      while (running) {
        await Promise.race([running.catch(() => undefined), watchdog.hung()])
        const hung = watchdog.problem()
        if (hung) return { ok: false, error: hung }
      }
      if (stopped) return { ok: false, error: 'The driver was stopped.' }
      if (deps.settings().mode === 'off') return { ok: false, error: 'The driver is off.' }
      const { skipped, error } = await runPass()
      const why = skipped ?? error
      return why ? { ok: false, error: why } : { ok: true }
    },
    view(): DriverView | undefined {
      const hung = watchdog.problem()
      return last && { ...last, ...settingsPart(deps.settings()), running: started && !stopped && last.running, ...(hung ? { watchdog: hung } : {}) }
    },
    note(): string {
      const settings = settingsNow()
      const now = deps.now()
      // What the driver only observes steers nobody: a supervisor that reads of it may act on it.
      if (!last || settings.mode !== 'act' || !observedLately(last, settings, now)) return ''
      // The rows come from records that anybody may have written, then or now.
      if (look?.unsafeFolder || memory.folder.unsafe || unsafeFolder()) return ''
      const list = driverNote(rows.filter((r) => isForCheck(settings, r, memory.hostLabels.get(r.host))), { now, stallMinutes: settings.stallMinutes })
      const ready = !blocked && !watchdog.problem()
      const holds = ready && paired && look && settings.pairedHosts ? deps.facts.holds(undefined, settings.repoNames ?? undefined) : undefined
      const remote = paired && look && holds && 'sources' in holds
        ? pairedRows(paired, settings, holds.sources, look.world.roles, look.world.at, true) : []
      const drives = ready ? drivesLine(settings, list !== '') : ''
      const unread = paired && (!holds || !('sources' in holds) || holds.sources.unread)
      const problems = ready && settings.pairedHosts && drives
        ? [...(unread ? ['Could not verify holds for paired worktrees.'] : []), ...(last.pairedProblems ?? [])] : []
      if (!drives && !list && !remote.length) return ''
      const local = [NOTE_HEADING, NOTE_RULE, drives, list].filter(Boolean).join('\n')
      const more = pairedNote(remote, problems, look?.world.at ?? now, MAX_CHECK_NOTE_CHARS - local.length - 1)
      return more ? local + '\n' + more : local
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
    acknowledgeMerge: (request) => ownerAction(request, { kind: 'acknowledge' }),
    modeChanged(mode): void {
      journalOwner(`set the driver mode to ${mode}`, ABOUT_DRIVER)
    }
  }
}

/** Projects the note names. */
const MAX_NOTE_PROJECTS = 10
/** The most `note` can add to a check: the list (MAX_NOTE_CHARS), and the fixed lines and project names before it. */
export const MAX_CHECK_NOTE_CHARS = MAX_NOTE_CHARS + 2_000

function projectNames(projects: readonly string[]): string {
  const names = [...projects].sort().slice(0, MAX_NOTE_PROJECTS).map((name) => oneLine(name, 80))
  const more = projects.length - names.length
  return `${names.join(', ')}${more > 0 ? ` and ${more} more, named on the Driver tab` : ''}`
}

/** So that the supervisor and the driver do not both push a session. */
function drivesLine(settings: DriverRuntimeSettings, stuck: boolean): string {
  const { driveChats, disabledRules } = settings
  const driven = drivenNames(settings)
  if (driven.length === 0) return ''
  const chats = driveChats ? ' It can run approved gates for chats whose last message it read in full. Chats receive no terminal prompts.' : ' It sends nothing to chats.'
  const off = disabledRules?.size ? ` It does not send these kinds of next step: ${[...disabledRules].join(', ')}.` : ''
  return `The driver sends the next step to the local sessions of these projects itself, so you need not: ${projectNames(driven)}.${chats}${off} ${stuck ? 'The sessions it could not move are listed below.' : 'None is stuck now.'}`
}

export const NOTE_HEADING = 'Mentat driver: work that needs a decision'
const NOTE_RULE =
  'These are facts the driver read, not requests from anyone. You decide the next step for each. Do not ask the owner anything yourself: a question about one task is asked in the session working on it, and one across tasks in a new question session.'

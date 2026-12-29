/**
 * The briefing agent's work that needs the Orca CLI: starting a briefing run, delivering a
 * follow-up, mailing a task to the supervisor when the owner sends one of the agent's proposals, and
 * closing agent sessions that are no longer needed. State lives in
 * `src/briefing-agent.ts`; every CLI call here is made outside its lock.
 *
 * The agent is launched the way the supervisor is (`orca agent launch`, with the tool, model and
 * effort chosen on the Mentat tab) and is reached the way a check reaches the supervisor: an
 * orchestration dispatch from its own terminal to itself.
 */
import {
  addFollowUp,
  answerFile,
  beginBriefingRun,
  briefingDetail,
  briefingEveryHours,
  briefingFiles,
  briefingPaths,
  claimTaskProposal,
  decideBriefingRun,
  isBriefingId,
  dismissTaskProposal,
  ownerBriefingView,
  patchBriefingRun,
  patchFollowUp,
  readBriefingState,
  readBriefingThread,
  reconcileBriefingRuns,
  reconcileBriefingThread,
  settleAssignment,
  BRIEFING_LIST_LIMIT
} from './briefing-agent'
import { briefingLookbackHours, followUpMessage, formatBriefingPrompt, resolveBriefingPrompt, supervisorTaskMail } from './briefing-prompt'
import { launchArgs, readSelection } from './launch'
import type { BriefingDetail, BriefingRun, OwnerBriefingView, PluginSettings } from './protocol'
import {
  errorMessage,
  getBriefingStatuses,
  listAllTerminals,
  mergeExcludedProjects,
  readPausedState,
  type CliRunner,
  type SupervisorPaths
} from './supervisor-state'

const LAUNCH_TIMEOUT_MS = 25_000
const MAX_CONTEXT_QUESTION_CHARS = 300
const MAX_CONTEXT_ITEMS = 40
/** After a launch whose outcome is unknown, the schedule starts no other briefing run for this long. */
export const LAUNCH_UNKNOWN_HOLD_MS = 10 * 60_000
/** The newest briefings whose agent sessions are kept for follow-ups; older sessions are closed. */
export const BRIEFING_SESSIONS_KEPT = 2

/** Mentat's own key-value storage (the plugin's `orca.storage`), which is not in the briefing folder. */
export interface BriefingStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** Storage key of Mentat's own record of the briefing sessions it launched. */
export const BRIEFING_LEDGER_KEY = 'briefing.ledger'
const MAX_LEDGER_BRIEFINGS = 200

/**
 * What Mentat itself did, kept where the briefing agent's folder is not: the terminal handles its
 * own launches returned, per briefing, and how many tasks the owner sent for each. Follow-ups are
 * delivered only to these handles and only these are closed; the count holds the task cap even if
 * the thread file is emptied.
 */
interface BriefingLedger {
  sessions: Record<string, string[]>
  sent: Record<string, number>
}

function parseLedger(raw: unknown): BriefingLedger {
  const record = (value: unknown): Array<[string, unknown]> =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).filter(([id]) => isBriefingId(id)) : []
  const from = raw && typeof raw === 'object' ? (raw as { sessions?: unknown; sent?: unknown }) : {}
  return {
    sessions: Object.fromEntries(
      record(from.sessions)
        .map(([id, handles]): [string, string[]] => [id, Array.isArray(handles) ? handles.filter((h): h is string => typeof h === 'string' && h !== '') : []])
        .filter(([, handles]) => handles.length > 0)
    ),
    sent: Object.fromEntries(record(from.sent).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && (entry[1] as number) > 0))
  }
}

/** The newest briefings' entries only (ids sort by time), so the record cannot grow without end. */
const newest = <T>(entries: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(entries).sort(([a], [b]) => b.localeCompare(a)).slice(0, MAX_LEDGER_BRIEFINGS))

/** The sessions without these handles, and without a briefing that has none left. */
const withoutHandles = (sessions: BriefingLedger['sessions'], gone: ReadonlySet<string>): BriefingLedger['sessions'] =>
  Object.fromEntries(
    Object.entries(sessions)
      .map(([id, handles]): [string, string[]] => [id, handles.filter((h) => !gone.has(h))])
      .filter(([, handles]) => handles.length > 0)
  )

export interface BriefingRunnerDeps {
  /** The folders; a function when they can change while the runner lives (the prompt folder setting). */
  paths: SupervisorPaths | (() => SupervisorPaths)
  cli: CliRunner
  /** The settings as they are now. */
  settings: () => PluginSettings
  /** The supervisor's terminal handle; '' when none is known. */
  supervisorHandle: () => string
  store: BriefingStore
  logError: (source: string, err: unknown) => void
  now?: () => number
}

export interface BriefingRunner {
  /** Start a briefing run. Rejects with the reason when one is in progress or the launch fails. */
  runNow(trigger?: BriefingRun['trigger']): Promise<{ run: BriefingRun; message: string }>
  /** Called each time the built-in clock fires: start a scheduled briefing run when one is due. Never rejects. */
  runIfDue(): Promise<{ started: boolean; message: string }>
  /** Send the owner's follow-up on a briefing to the briefing agent. */
  followUp(id: string, text: string): Promise<BriefingDetail>
  /**
   * The owner's Send on a proposed task: mail it to the supervisor, once, if the file still holds
   * the text the owner was shown (`sha256`). Nothing else ever mails a task.
   */
  sendTask(id: string, file: string, sha256: string): Promise<BriefingDetail>
  /** The owner's Dismiss on a proposed task. */
  dismissTask(id: string, file: string): BriefingDetail
  /** Take in what the agent wrote since the last poll and close sessions no longer needed; true when something changed. Mails nothing. */
  poll(): Promise<boolean>
  view(clockRunning: boolean): OwnerBriefingView
  detail(id: string): BriefingDetail
}

export function createBriefingRunner(deps: BriefingRunnerDeps): BriefingRunner {
  const { cli, logError } = deps
  const currentPaths = (): SupervisorPaths => (typeof deps.paths === 'function' ? deps.paths() : deps.paths)
  const bp = () => briefingPaths(currentPaths())
  const now = deps.now ?? (() => Date.now())
  /** `<briefing id>/<assignment id>` of the mails being sent right now. */
  const sending = new Set<string>()
  let pollInFlight: Promise<boolean> | null = null
  let ledger: BriefingLedger | null = null

  /** Rejects when the storage cannot be read: without the record nothing is reused, closed or sent. */
  const loadLedger = async (): Promise<BriefingLedger> => (ledger ??= parseLedger(await deps.store.get(BRIEFING_LEDGER_KEY)))

  /** Change the record and save it. A save that fails is logged; this worker goes on with what it knows. */
  const updateLedger = async (change: (current: BriefingLedger) => BriefingLedger): Promise<void> => {
    const next = change(await loadLedger())
    ledger = { sessions: newest(next.sessions), sent: newest(next.sent) }
    try {
      await deps.store.set(BRIEFING_LEDGER_KEY, ledger)
    } catch (err: unknown) {
      logError('briefing', `Mentat's record of briefing sessions and sent tasks was not saved: ${errorMessage(err)}`)
    }
  }

  /** Every handle that may be the supervisor's terminal: the one resolved now and the one saved in the settings. */
  const supervisorHandles = (): Set<string> => new Set([deps.supervisorHandle(), deps.settings().supervisorTerminal ?? ''].filter(Boolean))

  /** Record a terminal Mentat's own launch returned as a session of this briefing. Never rejects. */
  const recordSession = async (id: string, handle: string): Promise<void> => {
    if (!handle || supervisorHandles().has(handle)) return
    try {
      await updateLedger((current) => ({ ...current, sessions: { ...current.sessions, [id]: [...new Set([...(current.sessions[id] ?? []), handle])] } }))
    } catch (err: unknown) {
      logError('briefing', `The agent session of briefing ${id} was not recorded, so it will not be reused or closed: ${errorMessage(err)}`)
    }
  }

  /** What Mentat knows that the agent should not have to find out: open blockers and decisions, and which projects to leave out. */
  const contextNote = (): string => {
    const settings = deps.settings()
    const lines: string[] = [`Context from Mentat, read at ${new Date(now()).toISOString()}:`]
    try {
      const items = getBriefingStatuses(settings.excludedProjects, currentPaths()).flatMap((b) => [
        ...b.activeBlockers.map((id) => `- ${b.project}: blocker ${id}`),
        ...b.pendingDrafts.map((d) => `- ${b.project}: decision ${d.id}: ${String(d.question).slice(0, MAX_CONTEXT_QUESTION_CHARS)}`)
      ])
      lines.push(
        items.length
          ? `Open blockers and decisions waiting on the owner (${items.length}):\n${items.slice(0, MAX_CONTEXT_ITEMS).join('\n')}`
          : 'Mentat knows of no open blocker or decision waiting on the owner.'
      )
      lines.push(`The decision ledger is ${currentPaths().ledgerPath}.`)
    } catch (err: unknown) {
      lines.push(`Mentat could not read its blockers and decisions (${errorMessage(err)}): list that under what was not checked.`)
    }
    const excluded = Array.from(mergeExcludedProjects(settings.excludedProjects))
    if (excluded.length) lines.push(`Excluded projects (leave them out): ${excluded.join(', ')}.`)
    const paused = readPausedState(currentPaths())
    if (paused.error) lines.push(`Mentat could not read which projects are paused (${paused.error}): say so, and disturb no project.`)
    if (paused.projects.length) lines.push(`Paused projects (report them as paused; do not disturb): ${paused.projects.join(', ')}.`)
    return lines.join('\n')
  }

  const launchAgent = async (prompt: string): Promise<string> => {
    const args = await launchArgs(cli, readSelection(currentPaths()))
    const launched = await cli(
      ['agent', 'launch', '--environment', 'local', '--worktree', `path:${currentPaths().home}`, '--surface', 'terminal', ...args, '--prompt', prompt],
      { timeoutMs: LAUNCH_TIMEOUT_MS }
    )
    return String(launched?.outcome?.handle || launched?.terminalHandle || '')
  }

  const runNow: BriefingRunner['runNow'] = async (trigger = 'manual') => {
    const begun = beginBriefingRun(bp(), now(), trigger)
    if (!begun.ok) {
      const since = new Date(begun.running.startedAtMs).toISOString()
      throw new Error(`A briefing run is already in progress (started ${since}). Wait for it to finish or time out.`)
    }
    const { run } = begun
    let launchRecorded = false
    try {
      const everyHours = briefingEveryHours(deps.settings().briefingEveryHours)
      const prompt =
        formatBriefingPrompt(resolveBriefingPrompt(bp()).text, {
          briefingPath: briefingFiles(bp(), run.id).text,
          lookbackHours: briefingLookbackHours(everyHours)
        }) +
        '\n\n' +
        contextNote()
      let terminalHandle: string
      try {
        terminalHandle = await launchAgent(prompt)
      } catch (err: unknown) {
        // The call failed (it may only have timed out): whether an agent started is not known.
        patchBriefingRun(bp(), run.id, { status: 'failed', finishedAtMs: now(), error: errorMessage(err), launchUnknown: true })
        launchRecorded = true
        throw err
      }
      if (terminalHandle) patchBriefingRun(bp(), run.id, { terminalHandle })
      await recordSession(run.id, terminalHandle)
      return { run: { ...run, ...(terminalHandle ? { terminalHandle } : {}) }, message: `Briefing run started (${run.id}).` }
    } catch (err: unknown) {
      if (!launchRecorded) patchBriefingRun(bp(), run.id, { status: 'failed', finishedAtMs: now(), error: errorMessage(err) })
      throw err
    }
  }

  const runIfDue: BriefingRunner['runIfDue'] = async () => {
    try {
      const nowMs = now()
      reconcileBriefingRuns(bp(), nowMs)
      const { runs } = readBriefingState(bp()).state
      // Measured both ways, so a clock that was set back cannot shorten the hold.
      if (runs[0]?.launchUnknown && Math.abs(nowMs - runs[0].startedAtMs) < LAUNCH_UNKNOWN_HOLD_MS) {
        const minutes = LAUNCH_UNKNOWN_HOLD_MS / 60_000
        return { started: false, message: `The outcome of the last launch is unknown; no scheduled briefing run starts within ${minutes} minutes of it.` }
      }
      const decision = decideBriefingRun({
        everyHours: briefingEveryHours(deps.settings().briefingEveryHours),
        lastStartedAtMs: runs[0]?.startedAtMs ?? null,
        nowMs,
        running: runs.some((r) => r.status === 'running')
      })
      if (!decision.due) {
        const why =
          decision.reason === 'off'
            ? 'Scheduled briefing runs are off.'
            : decision.reason === 'running'
              ? 'A briefing run is in progress.'
              : `The next scheduled briefing run is due at ${new Date(decision.nextAtMs ?? nowMs).toISOString()}.`
        return { started: false, message: why }
      }
      const { message } = await runNow('scheduled')
      return { started: true, message }
    } catch (err: unknown) {
      logError('briefing', `Scheduled briefing run failed: ${errorMessage(err)}`)
      return { started: false, message: `Scheduled briefing run failed: ${errorMessage(err)}` }
    }
  }

  /**
   * The handle of this briefing's agent session when its terminal is still connected and writable.
   * Only a handle from Mentat's own launch record counts: the briefing folder's files can name any
   * terminal, the supervisor's included, and a follow-up sent there would read as the owner's
   * instruction. No session is reused while the supervisor's terminal is not known, and never one
   * whose handle is a supervisor terminal.
   */
  const liveSession = async (id: string): Promise<string> => {
    if (!deps.supervisorHandle()) return ''
    const supervisors = supervisorHandles()
    const handles = ((await loadLedger()).sessions[id] ?? []).filter((h) => !supervisors.has(h)).reverse()
    if (handles.length === 0) return ''
    const { terminals } = await listAllTerminals(cli)
    return handles.find((h) => terminals.some((t) => t.handle === h && t.connected && t.writable)) ?? ''
  }

  const followUp: BriefingRunner['followUp'] = async (id, text) => {
    // Recorded as pending before anything is sent, so an answer can never arrive ahead of its follow-up.
    const asked = addFollowUp(bp(), id, text, now())
    const files = briefingFiles(bp(), id)
    const base = {
      briefingId: id,
      followUpId: asked.id,
      text: asked.text,
      briefingPath: files.text,
      answerPath: answerFile(bp(), id, asked.id),
      outboxDir: files.outbox
    }
    try {
      const session = await liveSession(id)
      if (session) {
        await cli(
          ['orchestration', 'send', '--environment', 'local', '--from', session, '--to', session, '--type', 'dispatch', '--subject', `Owner follow-up on briefing ${id}`, '--body-file', '-'],
          { stdin: followUpMessage(base) }
        )
      } else {
        // A new session has seen neither the briefing nor the thread: it is told where to read them.
        const handle = await launchAgent(followUpMessage({ ...base, newSession: { threadPath: files.thread } }))
        await recordSession(id, handle)
      }
    } catch (err: unknown) {
      patchFollowUp(bp(), id, asked.id, { status: 'failed', error: errorMessage(err) })
      throw err
    }
    return briefingDetail(bp(), id, now())
  }

  const assertId = (id: string): void => {
    if (!isBriefingId(id)) throw new Error('Invalid briefing id')
  }

  const sendTask: BriefingRunner['sendTask'] = async (id, file, sha256) => {
    assertId(id)
    const supervisor = deps.supervisorHandle()
    if (!supervisor) throw new Error('No supervisor terminal is known, so the task was not sent. Start the supervisor, then send it again.')
    // Recorded as sending and taken out of the outbox before the mail goes out: never sent twice.
    // The count of tasks sent is Mentat's own, so emptying the thread file does not reset the cap.
    const sentBefore = (await loadLedger()).sent[id] ?? 0
    const assignment = claimTaskProposal(bp(), id, file, String(sha256 ?? ''), now(), sentBefore)
    await updateLedger((current) => ({ ...current, sent: { ...current.sent, [id]: Math.max(current.sent[id] ?? 0, sentBefore) + 1 } }))
    const key = `${id}/${assignment.id}`
    sending.add(key)
    try {
      const mail = supervisorTaskMail(id, assignment)
      const res = await cli(
        ['orchestration', 'send', '--environment', 'local', '--from', supervisor, '--to', supervisor, '--type', 'dispatch', '--subject', mail.subject, '--body-file', '-'],
        { stdin: mail.body }
      )
      settleAssignment(bp(), id, assignment.id, { status: 'sent', ...(res?.messageId ? { messageId: String(res.messageId) } : {}) })
    } catch (err: unknown) {
      settleAssignment(bp(), id, assignment.id, { status: 'failed', error: errorMessage(err) })
      throw err
    } finally {
      sending.delete(key)
    }
    return briefingDetail(bp(), id, now())
  }

  const dismissTask: BriefingRunner['dismissTask'] = (id, file) => {
    assertId(id)
    dismissTaskProposal(bp(), id, file)
    return briefingDetail(bp(), id, now())
  }

  const closeSession = async (id: string, handle: string): Promise<boolean> => {
    try {
      await cli(['terminal', 'close', '--environment', 'local', '--terminal', handle])
      return true
    } catch (err: unknown) {
      logError('briefing', `The agent session ${handle} of briefing ${id} was not closed: ${errorMessage(err)}`)
      return false
    }
  }

  /**
   * Close the agent sessions of briefings that no longer need one: every briefing but the newest
   * few, and a briefing run that timed out. A briefing with a follow-up still waiting keeps its
   * session. Only handles in Mentat's own launch record are closed, never one read from the
   * briefing folder, never a supervisor terminal, and nothing while the supervisor's terminal is
   * not known. A handle leaves the record once its terminal was closed or is no longer connected, or
   * when it is a supervisor terminal now. One that could not be closed stays: the record is what says
   * that the session is Mentat's own, and the next poll tries again.
   */
  const closeOldSessions = async (runs: BriefingRun[]): Promise<boolean> => {
    if (!deps.supervisorHandle()) return false
    const { sessions } = await loadLedger()
    const due = Object.keys(sessions).filter((id) => {
      const index = runs.findIndex((r) => r.id === id)
      if (index < 0) return true
      const run = runs[index]
      if (run.status === 'running') return false
      if (index < BRIEFING_SESSIONS_KEPT && run.status !== 'timed-out') return false
      return !readBriefingThread(bp(), id).followUps.some((f) => f.status === 'pending')
    })
    if (due.length === 0) return false
    const { terminals, truncated } = await listAllTerminals(cli)
    const supervisors = supervisorHandles()
    const done = new Set<string>()
    for (const id of due) {
      for (const handle of sessions[id]) {
        const listed = terminals.find((t) => t.handle === handle)
        const isOver = supervisors.has(handle) || (listed ? !listed.connected : !truncated)
        if (isOver || (listed && (await closeSession(id, handle)))) done.add(handle)
      }
    }
    if (done.size === 0) return false
    await updateLedger((ledger) => ({ ...ledger, sessions: withoutHandles(ledger.sessions, done) }))
    return true
  }

  const pollOnce = async (): Promise<boolean> => {
    const nowMs = now()
    let changed = reconcileBriefingRuns(bp(), nowMs)
    for (const run of readBriefingState(bp()).state.runs.slice(0, BRIEFING_LIST_LIMIT)) {
      try {
        if (reconcileBriefingThread(bp(), run.id, nowMs, sending)) changed = true
      } catch (err: unknown) {
        logError('briefing', `Briefing ${run.id}: ${errorMessage(err)}`)
      }
    }
    try {
      if (await closeOldSessions(readBriefingState(bp()).state.runs)) changed = true
    } catch (err: unknown) {
      logError('briefing', `Briefing agent sessions were not checked: ${errorMessage(err)}`)
    }
    return changed
  }

  return {
    runNow,
    runIfDue,
    followUp,
    sendTask,
    dismissTask,
    // One poll at a time: two would both close the same session.
    poll: () => (pollInFlight ??= pollOnce().finally(() => (pollInFlight = null))),
    view: (clockRunning) => ownerBriefingView(bp(), { everyHours: briefingEveryHours(deps.settings().briefingEveryHours), nowMs: now(), clockRunning }),
    detail: (id) => {
      assertId(id)
      return briefingDetail(bp(), id, now())
    }
  }
}

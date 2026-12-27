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
  setThreadSession,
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

export interface BriefingRunnerDeps {
  paths: SupervisorPaths
  cli: CliRunner
  /** The settings as they are now. */
  settings: () => PluginSettings
  /** The supervisor's terminal handle; '' when none is known. */
  supervisorHandle: () => string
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
  const { paths, cli, logError } = deps
  const bp = briefingPaths(paths)
  const now = deps.now ?? (() => Date.now())
  /** `<briefing id>/<assignment id>` of the mails being sent right now. */
  const sending = new Set<string>()
  let pollInFlight: Promise<boolean> | null = null

  /** What Mentat knows that the agent should not have to find out: open blockers and decisions, and which projects to leave out. */
  const contextNote = (): string => {
    const settings = deps.settings()
    const lines: string[] = [`Context from Mentat, read at ${new Date(now()).toISOString()}:`]
    try {
      const items = getBriefingStatuses(settings.excludedProjects, paths).flatMap((b) => [
        ...b.activeBlockers.map((id) => `- ${b.project}: blocker ${id}`),
        ...b.pendingDrafts.map((d) => `- ${b.project}: decision ${d.id}: ${String(d.question).slice(0, MAX_CONTEXT_QUESTION_CHARS)}`)
      ])
      lines.push(
        items.length
          ? `Open blockers and decisions waiting on the owner (${items.length}):\n${items.slice(0, MAX_CONTEXT_ITEMS).join('\n')}`
          : 'Mentat knows of no open blocker or decision waiting on the owner.'
      )
      lines.push(`The decision ledger is ${paths.ledgerPath}.`)
    } catch (err: unknown) {
      lines.push(`Mentat could not read its blockers and decisions (${errorMessage(err)}): list that under what was not checked.`)
    }
    const excluded = Array.from(mergeExcludedProjects(settings.excludedProjects))
    if (excluded.length) lines.push(`Excluded projects (leave them out): ${excluded.join(', ')}.`)
    const paused = readPausedState(paths)
    if (paused.projects.length) lines.push(`Paused projects (report them as paused; do not disturb): ${paused.projects.join(', ')}.`)
    return lines.join('\n')
  }

  const launchAgent = async (prompt: string): Promise<string> => {
    const args = await launchArgs(cli, readSelection(paths))
    const launched = await cli(
      ['agent', 'launch', '--environment', 'local', '--worktree', `path:${paths.home}`, '--surface', 'terminal', ...args, '--prompt', prompt],
      { timeoutMs: LAUNCH_TIMEOUT_MS }
    )
    return String(launched?.outcome?.handle || launched?.terminalHandle || '')
  }

  const runNow: BriefingRunner['runNow'] = async (trigger = 'manual') => {
    const begun = beginBriefingRun(bp, now(), trigger)
    if (!begun.ok) {
      const since = new Date(begun.running.startedAtMs).toISOString()
      throw new Error(`A briefing run is already in progress (started ${since}). Wait for it to finish or time out.`)
    }
    const { run } = begun
    let launchRecorded = false
    try {
      const everyHours = briefingEveryHours(deps.settings().briefingEveryHours)
      const prompt =
        formatBriefingPrompt(resolveBriefingPrompt(bp).text, {
          briefingPath: briefingFiles(bp, run.id).text,
          lookbackHours: briefingLookbackHours(everyHours)
        }) +
        '\n\n' +
        contextNote()
      let terminalHandle: string
      try {
        terminalHandle = await launchAgent(prompt)
      } catch (err: unknown) {
        // The call failed (it may only have timed out): whether an agent started is not known.
        patchBriefingRun(bp, run.id, { status: 'failed', finishedAtMs: now(), error: errorMessage(err), launchUnknown: true })
        launchRecorded = true
        throw err
      }
      if (terminalHandle) patchBriefingRun(bp, run.id, { terminalHandle })
      return { run: { ...run, ...(terminalHandle ? { terminalHandle } : {}) }, message: `Briefing run started (${run.id}).` }
    } catch (err: unknown) {
      if (!launchRecorded) patchBriefingRun(bp, run.id, { status: 'failed', finishedAtMs: now(), error: errorMessage(err) })
      throw err
    }
  }

  const runIfDue: BriefingRunner['runIfDue'] = async () => {
    try {
      const nowMs = now()
      reconcileBriefingRuns(bp, nowMs)
      const { runs } = readBriefingState(bp).state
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

  /** The handle of this briefing's agent session when its terminal is still connected and writable. */
  const liveSession = async (id: string): Promise<string> => {
    const handles = [readBriefingThread(bp, id).sessionHandle, readBriefingState(bp).state.runs.find((r) => r.id === id)?.terminalHandle].filter(
      (h): h is string => Boolean(h)
    )
    if (handles.length === 0) return ''
    const { terminals } = await listAllTerminals(cli)
    return handles.find((h) => terminals.some((t) => t.handle === h && t.connected && t.writable)) ?? ''
  }

  const followUp: BriefingRunner['followUp'] = async (id, text) => {
    // Recorded as pending before anything is sent, so an answer can never arrive ahead of its follow-up.
    const asked = addFollowUp(bp, id, text, now())
    const files = briefingFiles(bp, id)
    const base = {
      briefingId: id,
      followUpId: asked.id,
      text: asked.text,
      briefingPath: files.text,
      answerPath: answerFile(bp, id, asked.id),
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
        if (handle) setThreadSession(bp, id, handle)
        patchBriefingRun(bp, id, { sessionsClosed: false })
      }
    } catch (err: unknown) {
      patchFollowUp(bp, id, asked.id, { status: 'failed', error: errorMessage(err) })
      throw err
    }
    return briefingDetail(bp, id, now())
  }

  const assertId = (id: string): void => {
    if (!isBriefingId(id)) throw new Error('Invalid briefing id')
  }

  const sendTask: BriefingRunner['sendTask'] = async (id, file, sha256) => {
    assertId(id)
    const supervisor = deps.supervisorHandle()
    if (!supervisor) throw new Error('No supervisor terminal is known, so the task was not sent. Start the supervisor, then send it again.')
    // Recorded as sending and taken out of the outbox before the mail goes out: never sent twice.
    const assignment = claimTaskProposal(bp, id, file, String(sha256 ?? ''), now())
    const key = `${id}/${assignment.id}`
    sending.add(key)
    try {
      const mail = supervisorTaskMail(id, assignment)
      const res = await cli(
        ['orchestration', 'send', '--environment', 'local', '--from', supervisor, '--to', supervisor, '--type', 'dispatch', '--subject', mail.subject, '--body-file', '-'],
        { stdin: mail.body }
      )
      settleAssignment(bp, id, assignment.id, { status: 'sent', ...(res?.messageId ? { messageId: String(res.messageId) } : {}) })
    } catch (err: unknown) {
      settleAssignment(bp, id, assignment.id, { status: 'failed', error: errorMessage(err) })
      throw err
    } finally {
      sending.delete(key)
    }
    return briefingDetail(bp, id, now())
  }

  const dismissTask: BriefingRunner['dismissTask'] = (id, file) => {
    assertId(id)
    dismissTaskProposal(bp, id, file)
    return briefingDetail(bp, id, now())
  }

  /**
   * Close the agent sessions of briefings that no longer need one: every briefing but the newest
   * few, and a briefing run that timed out. A briefing with a follow-up still waiting keeps its
   * session. Each briefing is handled once; a follow-up that starts a new session resets that.
   */
  const closeOldSessions = async (runs: BriefingRun[]): Promise<boolean> => {
    const due = runs
      .map((run, index) => ({ run, index, thread: readBriefingThread(bp, run.id) }))
      .filter(({ run, index, thread }) => {
        if (run.sessionsClosed || run.status === 'running') return false
        if (index < BRIEFING_SESSIONS_KEPT && run.status !== 'timed-out') return false
        return !thread.followUps.some((f) => f.status === 'pending')
      })
      .map(({ run, thread }) => ({ id: run.id, handles: [...new Set([run.terminalHandle, thread.sessionHandle].filter((h): h is string => Boolean(h)))] }))
    if (due.length === 0) return false
    const live = due.some((d) => d.handles.length > 0) ? (await listAllTerminals(cli)).terminals : []
    // The handles come from files the agent can write: the supervisor's terminal is never closed from here.
    const supervisor = deps.supervisorHandle()
    for (const { id, handles } of due) {
      for (const handle of handles) {
        if (handle === supervisor || !live.some((t) => t.handle === handle && t.connected)) continue
        try {
          await cli(['terminal', 'close', '--environment', 'local', '--terminal', handle])
        } catch (err: unknown) {
          logError('briefing', `The agent session ${handle} of briefing ${id} was not closed: ${errorMessage(err)}`)
        }
      }
      patchBriefingRun(bp, id, { sessionsClosed: true })
    }
    return true
  }

  const pollOnce = async (): Promise<boolean> => {
    const nowMs = now()
    let changed = reconcileBriefingRuns(bp, nowMs)
    for (const run of readBriefingState(bp).state.runs.slice(0, BRIEFING_LIST_LIMIT)) {
      try {
        if (reconcileBriefingThread(bp, run.id, nowMs, sending)) changed = true
      } catch (err: unknown) {
        logError('briefing', `Briefing ${run.id}: ${errorMessage(err)}`)
      }
    }
    try {
      if (await closeOldSessions(readBriefingState(bp).state.runs)) changed = true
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
    view: (clockRunning) => ownerBriefingView(bp, { everyHours: briefingEveryHours(deps.settings().briefingEveryHours), nowMs: now(), clockRunning }),
    detail: (id) => {
      assertId(id)
      return briefingDetail(bp, id, now())
    }
  }
}

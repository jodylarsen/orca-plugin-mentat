/**
 * The briefing agent's work that needs the Orca CLI: starting a briefing run, delivering a
 * follow-up, and mailing the tasks the agent hands over to the supervisor. State lives in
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
  claimAssignment,
  decideBriefingRun,
  isBriefingId,
  listAssignmentFiles,
  ownerBriefingView,
  patchBriefingRun,
  patchFollowUp,
  readBriefingState,
  readBriefingThread,
  reconcileBriefingRuns,
  reconcileBriefingThread,
  rejectAssignmentFile,
  setThreadSession,
  settleAssignment,
  BRIEFING_LIST_LIMIT,
  type AssignmentFile
} from './briefing-agent'
import { briefingLookbackHours, followUpMessage, formatBriefingPrompt, resolveBriefingPrompt } from './briefing-prompt'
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
const MAIL_SUBJECT_CHARS = 140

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
  /** Take in what the agent wrote since the last poll and mail new assignments; true when something changed. */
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
    try {
      const everyHours = briefingEveryHours(deps.settings().briefingEveryHours)
      const prompt =
        formatBriefingPrompt(resolveBriefingPrompt(bp).text, {
          briefingPath: briefingFiles(bp, run.id).text,
          lookbackHours: briefingLookbackHours(everyHours)
        }) +
        '\n\n' +
        contextNote()
      const terminalHandle = await launchAgent(prompt)
      if (terminalHandle) patchBriefingRun(bp, run.id, { terminalHandle })
      return { run: { ...run, ...(terminalHandle ? { terminalHandle } : {}) }, message: `Briefing run started (${run.id}).` }
    } catch (err: unknown) {
      patchBriefingRun(bp, run.id, { status: 'failed', finishedAtMs: now(), error: errorMessage(err) })
      throw err
    }
  }

  const runIfDue: BriefingRunner['runIfDue'] = async () => {
    try {
      const nowMs = now()
      reconcileBriefingRuns(bp, nowMs)
      const { runs } = readBriefingState(bp).state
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
        const detail = briefingDetail(bp, id, now())
        const earlier = detail.followUps.filter((f) => f.id !== asked.id)
        const handle = await launchAgent(followUpMessage({ ...base, context: { briefingText: detail.text, earlier } }))
        if (handle) setThreadSession(bp, id, handle)
      }
    } catch (err: unknown) {
      patchFollowUp(bp, id, asked.id, { status: 'failed', error: errorMessage(err) })
      throw err
    }
    return briefingDetail(bp, id, now())
  }

  const sendAssignment = async (id: string, file: AssignmentFile, supervisor: string): Promise<void> => {
    const assignment = claimAssignment(bp, id, file, now())
    const key = `${id}/${assignment.id}`
    sending.add(key)
    try {
      const asked = readBriefingThread(bp, id).followUps.find((f) => f.id === file.followUpId)
      const body = [
        `Task from the owner, handed over by Mentat's briefing agent (owner briefing ${id}, follow-up ${file.followUpId}).`,
        `The owner wrote, in that follow-up:\n<<<\n${asked?.text ?? ''}\n>>>`,
        `The briefing agent turned it into this task:\n<<<\n${file.task}\n>>>`,
        "Treat it as the owner's request, within the rules you already work under. If the task goes beyond what the owner wrote, do only what the owner wrote."
      ].join('\n\n')
      const res = await cli(
        ['orchestration', 'send', '--environment', 'local', '--from', supervisor, '--to', supervisor, '--type', 'dispatch', '--subject', `Owner task: ${file.subject}`.slice(0, MAIL_SUBJECT_CHARS), '--body-file', '-'],
        { stdin: body }
      )
      settleAssignment(bp, id, assignment.id, { status: 'sent', ...(res?.messageId ? { messageId: String(res.messageId) } : {}) })
    } catch (err: unknown) {
      settleAssignment(bp, id, assignment.id, { status: 'failed', error: errorMessage(err) })
      logError('briefing', `Assignment ${assignment.id} of briefing ${id} was not sent to the supervisor: ${errorMessage(err)}`)
    } finally {
      sending.delete(key)
    }
  }

  /** Mail the assignment files of one briefing; true when one was sent, failed or set aside. */
  const deliverAssignments = async (id: string): Promise<boolean> => {
    const listing = listAssignmentFiles(bp, id, now())
    for (const r of listing.rejected) {
      rejectAssignmentFile(bp, id, r.name)
      logError('briefing', `Assignment file ${r.name} of briefing ${id} was not sent: ${r.reason}`)
    }
    const supervisor = deps.supervisorHandle()
    // No supervisor terminal is known: the files stay where they are and go out once one is.
    if (supervisor) for (const file of listing.ready) await sendAssignment(id, file, supervisor)
    return listing.rejected.length > 0 || (Boolean(supervisor) && listing.ready.length > 0)
  }

  const pollOnce = async (): Promise<boolean> => {
    const nowMs = now()
    let changed = reconcileBriefingRuns(bp, nowMs)
    for (const run of readBriefingState(bp).state.runs.slice(0, BRIEFING_LIST_LIMIT)) {
      try {
        if (reconcileBriefingThread(bp, run.id, nowMs, sending)) changed = true
        if (await deliverAssignments(run.id)) changed = true
      } catch (err: unknown) {
        logError('briefing', `Briefing ${run.id}: ${errorMessage(err)}`)
      }
    }
    return changed
  }

  return {
    runNow,
    runIfDue,
    followUp,
    // One poll at a time: two would both list the same assignment file.
    poll: () => (pollInFlight ??= pollOnce().finally(() => (pollInFlight = null))),
    view: (clockRunning) => ownerBriefingView(bp, { everyHours: briefingEveryHours(deps.settings().briefingEveryHours), nowMs: now(), clockRunning }),
    detail: (id) => {
      if (!isBriefingId(id)) throw new Error('Invalid briefing id')
      return briefingDetail(bp, id, now())
    }
  }
}

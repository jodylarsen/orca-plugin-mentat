import { currentLiveCommit } from './live-commit-now'
import fs from 'node:fs'
import { projectPolicy } from './quality-gates'
import { driverPaths } from './driver-store'
import { policyState } from './driver-policy-store'
import pathMod from 'node:path'
import { fileURLToPath } from 'node:url'
import { models, readSelection, saveSelection, tools } from './launch'
import { execFile, type ChildProcess } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  buildBlockerView,
  draftForAgent,
  referencedMessageIds,
  separateDecisionCount,
  verifySources,
  type AgentRef,
  type BlockerView
} from './blocker-brief'
import { restrictionMatch, slugProject } from './blocker-document'
import { computeBlockerState } from './blocker-state'
import { MAX_BRIEFING_EVERY_HOURS, briefingEveryHours, briefingPaths } from './briefing-agent'
import { ensureOwnerBriefingPrompt, writeBuiltinBriefingCopy } from './briefing-prompt'
import { createBriefingRunner } from './briefing-runner'
import { gitCommitExists, loadAgentMessages, loadSourceMessages, sourceFileExists } from './brief-sources'
import { containingWorkspace, ensureGitExcluded, findProject, mentatLocation, type MentatLocation } from './mentat-location'
import { driverSettingsFrom, DRIVER_SETTING_DEFAULTS, storedDriverSettings } from './driver-settings'
import type { DriverMode } from './driver-types'
import { createErrorLogger } from './error-log'
import {
  buildAllowedHosts,
  createHomeWorkspaceResolver,
  looksLikeUrl,
  pickWorkspace,
  realAllowedRoots,
  realpathOrNull,
  resolveThroughLinks,
  resolveContainedFile,
  snapshotWorkspaceRoots,
  validateLinkUrl
} from './open-target'
import {
  DEFAULT_PROMPT_MAX_CHARS,
  boundedDiff,
  lintPromptText,
  promptMaxChars,
  readPromptProposalBytes,
  rejectPromptProposal,
  resolveActivePrompt,
  sha256Hex
} from './prompt-approval'
import { agentCounts, agentCountsByHost } from './subagent-counts'
import { collectOrcaMindMap } from './orca-collector'
import { HANDLE_RE, isSupervisorTargetValue, parseSupervisorTarget, supervisorTargetForPicker } from './supervisor-target'
import { resolvePromptDirSetting, type PromptDirResolution } from './prompt-dir'
import type { SettingValue } from './setting-change'
import { createSettingRequests, manifestFile } from './setting-requests'
import { createRecordService, createRetireService } from './worktree-retire-service'
import {
  LEGACY_PROMPTS_SUBDIR,
  commitSupervisorHome,
  createSerialQueue,
  defaultPromptDirCandidate,
  ensureSupervisorHome,
  nodeGit,
  nodeHomeFs,
  promptDirInsideHome,
  refreshSupervisorSettings,
  registerSupervisorHome,
  type SupervisorHomeIo
} from './supervisor-home'
import { PR_REVIEW_SETTING_KEYS, parsePrReviewSettings, writePrReviewConfig, type PrReviewConfig } from './pr-review'
import { reviewProcessView, writeReviewProcessFile } from './pr-review-process'
import { createAgentPluginsService, realAgentPluginDeps, type AgentPluginDeps } from './agent-plugins-service'
import { blockerCountLine, describeBlocker, droppedSince, reconcileMentatFile, topBlockedLine, type MentatPayload } from './reconcile'
import type { MindMapNode, PluginSettings, SupervisorSnapshot } from './protocol'
import { sessionStateMachineView, trackSessionStates, type SessionStateRecord } from './session-states'
import { bindShownHolds, noteAgentPause, noteProjectPause, pausesOf, readHeldSessions, unseenPauses } from './driver-held-sessions'
import { isPausedAsWorker } from './driver-facts'
import { withProjects } from './coordinator-links'
import { createTerminalPrompts } from './driver-terminal'
import { changeDriverMode, createForgeLookup, holdsAsStored, readHolds, retirementHolds, registerDriverHandlers, setupDriver } from './driver-wiring'
import { workStateMachineView } from './work-states'
import { buildTicketItems, readOpenProjectBaseUrl, readTrackerIndexSafe } from './ticket-index'
import {
  acquireClockLock,
  briefingAskSections,
  defaultCliRunner,
  defaultPaths,
  errorMessage,
  executeWake,
  logSkippedWake,
  listAllTerminals,
  getBriefingStatuses,
  getLatestReviewLog,
  getPlanCoverage,
  opScopeMatchesProject,
  probeClockLock,
  readClockState,
  readDecisionDrafts,
  readLedger,
  readPausedState,
  recordBriefingAction,
  refreshOpenProjectIndex,
  releaseClockLock,
  isProjectExcluded,
  togglePausedItem,
  updateOpenProjectTicketsOnAnswer,
  withPromptDir,
  type CliRunner,
  type SupervisorPaths,
  type WakeResult
} from './supervisor-state'
import {
  DEFAULT_BUSY_WARN_MINUTES,
  DEFAULT_CHECK_TIMEOUT_MINUTES,
  DEFAULT_SELF_REVIEW_EVERY_WAKES,
  MAX_SELF_REVIEW_EVERY_WAKES,
  MAX_WAKE_LIMIT_MINUTES,
  MIN_BUSY_WARN_MINUTES,
  MIN_CHECK_TIMEOUT_MINUTES,
  type WakeMode
} from './wake'
import {
  approveCurrentPrompt,
  approvePromptProposal,
  createDraftPromptVersion,
  promptVersionFile,
  restoreCurrentPrompt,
  reviewPromptVersion,
  switchPromptVersion,
  viewCurrentPrompt,
  writeBuiltinPromptCopy
} from './prompt-versions'

/** How often the schedule looks for review worktrees to retire (only when the setting is on). */
const REVIEW_RETIRE_INTERVAL_MS = 60 * 60 * 1000

const DEFAULT_SETTINGS: PluginSettings = {
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  selfReviewEveryWakes: DEFAULT_SELF_REVIEW_EVERY_WAKES,
  checkTimeoutMinutes: DEFAULT_CHECK_TIMEOUT_MINUTES,
  supervisorBusyWarnMinutes: DEFAULT_BUSY_WARN_MINUTES,
  retireReviewEnabled: false,
  retireReviewQuietHours: 24,
  includePairedHosts: true,
  refreshSeconds: 15,
  excludedProjects: '',
  supervisorTarget: '',
  allowedLinkHosts: '',
  askDigestEnabled: true,
  askDigestStart: '07:30',
  askDigestEnd: '22:30',
  askDigestIntervalMinutes: 60,
  askPolicyForCustomPrompts: true,
  promptMaxChars: DEFAULT_PROMPT_MAX_CHARS,
  briefingEveryHours: 0,
  supervisorPromptDir: '',
  agentPluginsAutoInstall: true,
  ...DRIVER_SETTING_DEFAULTS
}

const HOST_RE = /^[\w:.-]{1,80}$/
const VALID_MAIL_TYPES = new Set(['dispatch', 'handoff', 'question'])
const ANSWER_ACTIONS = new Set(['proceed', 'hold', 'close', 'custom'])
const NOTIFIED_STORAGE_KEY = 'supervisor.notifiedBlockers'
const WAKE_WARNING_TITLE = 'Mentat: supervisor clock needs attention'
const WAKE_WARNING_STORAGE_KEY = 'supervisor.tickWarning'
const ISSUED_STORAGE_KEY = 'supervisor.issuedOptions'
const NO_LEDGER_DETAIL = 'Blocked (no ledger detail)'
const NO_SUPERVISOR_ERROR = 'No supervisor terminal is known; cannot send'
/** A storage call for the offered-options record that takes longer than this counts as failed. */
export const ISSUED_STORAGE_TIMEOUT_MS = 5_000
const WAKE_MODES: readonly WakeMode[] = ['auto', 'check', 'self-review', 'compact']

/** A blocker or decision as the `.mentat` document lists it: the supervisor's brief plus what Mentat checked. */
export type DocumentItem = BlockerView & {
  /** Full, verbatim text of what is being answered; stored with the answer in the ledger. */
  scope?: string
  /** Restrictive wording found in the request; no option is marked recommended while it is set. */
  restriction?: string
}

/** For each item id in a document, the option actions it offered. */
export function offeredActions(items: Array<{ id: string; options: Array<{ action?: string }> }>): Map<string, Set<string>> {
  return new Map(items.map((item) => [item.id, new Set(item.options.map((o) => String(o.action ?? '')))]))
}

/**
 * Adds the verbatim request (`scope`) to a view. When that request restricts action, the
 * restrictive phrase is recorded and no option stays marked as recommended.
 */
export function withScope(view: BlockerView, scope: string): DocumentItem {
  const text = scope.trim()
  if (!text) return view
  const restriction = restrictionMatch([text, view.question ?? '', view.facts.map((f) => f.text).join(' ')].join(' '))
  if (!restriction) return { ...view, scope }
  return { ...view, scope, restriction, options: view.options.map((o) => ({ ...o, recommended: false })) }
}

export interface WorkerDeps {
  paths?: SupervisorPaths
  cli?: CliRunner
  probeLock?: (paths: SupervisorPaths) => Promise<boolean>
  acquireLock?: (paths: SupervisorPaths) => Promise<ChildProcess>
  releaseLock?: (holder: ChildProcess | null) => void
  disableTimers?: boolean
  /**
   * The files and git the supervisor home uses. Left out, the real ones run at startup (unless timers are
   * off); given, they run at startup whatever the timers; `false` turns the supervisor home off.
   */
  supervisorHome?: SupervisorHomeIo | false
  /**
   * What the agent-plugin installer runs with. Given, it runs at startup whatever the timers;
   * `false` turns the installer off. Left out, there is no installer, unless Orca itself activated
   * the worker (`NO_DEPS`): the real agent tools change the user's own configuration, so no set of
   * injected dependencies, whatever its timers, may reach them.
   */
  agentPlugins?: AgentPluginDeps | false
  /** The orca-plugin.json that `mentat.setSetting` judges by; left out, the one next to `src/`. */
  settingsManifest?: string | null
}

/** What `activate` gets when Orca calls it: nothing injected. Only then do the real agent tools run. */
const NO_DEPS: WorkerDeps = Object.freeze({})

/** Absolute path of the PR review CLI next to this file, or null when Orca loads the worker from a non-file URL. */
export function prReviewCliPath(): string | null {
  try {
    const url = new URL('./pr-review-cli.ts', import.meta.url)
    return url.protocol === 'file:' ? fileURLToPath(url) : null
  } catch {
    return null
  }
}

/** What went wrong while the worker took its settings up, by part; null for a part that went well. */
interface TakeUpProblems {
  settings: string | null
  clock: string | null
  prReview: string | null
}

let activeCleanup: (() => void) | null = null

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.trunc(val) : fallback
  return Math.max(min, Math.min(max, n))
}

/** A handler's input as an object, or a clear error (a frame request without data sends null). */
function inputRecord(input: unknown, handler: string): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${handler} needs an object input`)
  }
  return input as Record<string, unknown>
}

/** Ids from the panel (comma-separated string) or the editor (array): trimmed, non-empty, unique. */
export function parseIds(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(',')
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))]
}

/** Answer action: one of proceed | hold | close | custom; any other value counts as custom. */
export function normaliseAnswerAction(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  return typeof raw === 'string' && ANSWER_ACTIONS.has(raw) ? raw : 'custom'
}

/** True for a setting that is missing or only whitespace, which means the default. */
const isBlankSetting = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && !value.trim())

/** A name from the panel, bounded and on one line, for a commit message. */
const commitLabel = (name: unknown): string => String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)

/** `promise`, or a rejection naming `what` once `ms` pass first (the late result is ignored). */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

export default function activate(orca: OrcaWorkerApi, deps: WorkerDeps = NO_DEPS): void {
  deactivate()

  /** The folders before the `supervisorPromptDir` setting is applied; its home is where `~/` points. */
  const basePaths = deps.paths ?? defaultPaths()
  /**
   * What every handler and snapshot reads. Only the prompt folder ever differs from `basePaths`, and
   * loadSettings replaces this whole object when the setting changes: code reads `paths` when it
   * runs, so no one keeps a stale folder (the briefing runner is given a getter for that reason).
   */
  let paths: SupervisorPaths = basePaths
  /** Why the supervisorPromptDir setting was ignored, shown in every snapshot; '' when it is used or empty. */
  let promptDirError = ''
  const cli = deps.cli ?? defaultCliRunner
  const probeLock = deps.probeLock ?? probeClockLock
  const acquireLock = deps.acquireLock ?? acquireClockLock
  const releaseLock = deps.releaseLock ?? releaseClockLock
  /** Every error the panel or editor shows goes through here: orca.log plus errors.jsonl. */
  const errorLog = createErrorLogger({ dir: paths.stateDir, log: (line) => orca.log(line) })
  const logError = (source: string, err: unknown) => errorLog.logError(source, err)
  /** Handler form of logError for `.catch(...)`: logs `context` and the error. */
  const logFailure = (context: string) => (err: unknown) => logError(context, err)

  // The supervisor home repository. Git and registration are slow, so they run here, never under a lock,
  // one at a time (one queue for creating it and committing in it), and never throw: errors go to the log.
  const homeIo: SupervisorHomeIo | null =
    deps.supervisorHome === false ? null : (deps.supervisorHome ?? { git: nodeGit, fs: nodeHomeFs })
  const homeQueue = createSerialQueue()
  let homeSetUp: Promise<void> | null = null
  const realPathOf = (p: string): string | null => {
    const through = resolveThroughLinks(p)
    return 'real' in through ? through.real : null
  }

  /** Creates the supervisor home when it is missing and registers it with Orca. Once per activation. */
  const setUpSupervisorHome = (): Promise<void> => {
    if (!homeIo) return Promise.resolve()
    homeSetUp ??= (async () => {
      const dir = basePaths.supervisorHome
      try {
        const res = await homeQueue(() => ensureSupervisorHome(dir, homeIo))
        if (res.initialised) orca.log(`Supervisor home created at ${dir}`)
      } catch (err: unknown) {
        logError('supervisor-home', `Could not set up the supervisor home ${dir}: ${errorMessage(err)}`)
        return
      }
      // A home made by an older Mentat keeps that Mentat's profile until it is brought up to date here.
      try {
        const refreshed = await homeQueue(() => refreshSupervisorSettings(dir, homeIo))
        if (refreshed.updated) orca.log(`Supervisor settings in ${dir} brought up to date with this Mentat's profile`)
        if (refreshed.updated && refreshed.reason) logError('supervisor-home', `The supervisor settings in ${dir} were ${refreshed.reason}`)
        else if (refreshed.reason) logError('supervisor-home', `The supervisor settings in ${dir} differ from this Mentat's profile and were not updated: ${refreshed.reason}`)
      } catch (err: unknown) {
        logError('supervisor-home', `Could not bring the supervisor settings in ${dir} up to date: ${errorMessage(err)}`)
      }
      try {
        const reg = await registerSupervisorHome(dir, (args) => cli(args))
        if (reg.registered) orca.log(`Supervisor home registered with Orca: ${dir}`)
      } catch (err: unknown) {
        logError('supervisor-home', `Could not register the supervisor home ${dir} with Orca: ${errorMessage(err)}`)
      }
    })()
    return homeSetUp
  }

  /**
   * Commits what changed in the supervisor home, when the prompt folder lives inside it (by real path)
   * and the tree is dirty. Never throws, never approves anything, and leaves the state folder out.
   */
  const commitSupervisorHomeChanges = async (message: string): Promise<void> => {
    if (!homeIo || disposed) return
    try {
      const dir = paths.supervisorHome
      if (!promptDirInsideHome(dir, paths.promptDir, realPathOf)) return
      await homeQueue(() => commitSupervisorHome(dir, message, homeIo, { exclude: [paths.stateDir], only: [paths.promptDir] }))
    } catch (err: unknown) {
      logError('supervisor-home', `Could not commit in the supervisor home (${message}): ${errorMessage(err)}`)
    }
  }

  let settings: PluginSettings = { ...DEFAULT_SETTINGS }

  // The Mentat plugin in the agent tools on this machine. Its commands are slow, so they run in the
  // service's own queue, never under a lock, and never throw: a failure is recorded and shown.
  const agentPlugins = createAgentPluginsService({
    deps: deps.agentPlugins === false ? null : (deps.agentPlugins ?? (deps === NO_DEPS ? realAgentPluginDeps() : null)),
    stateDir: basePaths.stateDir,
    autoInstall: () => settings.agentPluginsAutoInstall !== false,
    log: (line) => orca.log(line),
    logError
  })
  let latestSnapshot: SupervisorSnapshot | null = null
  /** The handles, node and session IDs of the last snapshot's listing; null when a list was missing. */
  let listedNow: ReadonlySet<string> | null = null
  let inFlight: Promise<SupervisorSnapshot> | null = null
  let rebuildQueued = false
  let lastPanelPing = 0
  let lastWakeAt: number | null = null
  let lastWakeMessage = 'Ready'
  let lastNotifiedKey: string | null = null
  let lastWarningKey: string | null = null
  let wakeInFlight = false
  let opIndexInFlight = false
  /** Runtime source of truth for the supervisor terminal (setting, title fallback, or a launch). */
  let resolvedSupervisorHandle = ''
  /** The lists were read, so an empty `resolvedSupervisorHandle` means there is no supervisor. */
  let supervisorKnown = false
  let persistedSupervisorHandle = ''
  /** `${project}\0${id}` -> option actions offered in the last .mentat document generated for that project. */
  const issuedOptions = new Map<string, Set<string>>()
  const resolveHomeWorkspace = createHomeWorkspaceResolver(cli, paths.home, (m) => orca.log(m))
  /** The briefing agent. It mails the supervisor only at a terminal a wake or a snapshot has seen. */
  const briefing = createBriefingRunner({
    paths: () => paths,
    cli,
    settings: () => settings,
    supervisorHandle: () => resolvedSupervisorHandle,
    // Mentat's own record of the sessions it launched and the tasks sent: not in the briefing folder.
    store: { get: (key) => orca.storage.get(key), set: (key, value) => orca.storage.set(key, value as any) },
    logError
  })

  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let clockTimer: ReturnType<typeof setInterval> | null = null
  /** intervalSeconds the running clockTimer was created with. */
  let clockTimerSeconds = 0
  let eventDebounce: ReturnType<typeof setTimeout> | null = null
  let clockLockHolder: ChildProcess | null = null
  let disposed = false
  let reviewRetireTimer: ReturnType<typeof setInterval> | null = null

  const cleanup = () => {
    disposed = true
    if (reviewRetireTimer) {
      clearInterval(reviewRetireTimer)
      reviewRetireTimer = null
    }
    agentPlugins.stop()
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    if (eventDebounce) {
      clearTimeout(eventDebounce)
      eventDebounce = null
    }
    releaseLock(clockLockHolder)
    clockLockHolder = null
    driver.stop()
  }
  activeCleanup = cleanup

  /** The settings as Orca has them, unchecked; throws when they cannot be read. */
  const readRawSettings = async () => {
    const res = await orca.settings.get()
    return res?.settings && typeof res.settings === 'object' && !Array.isArray(res.settings)
      ? res.settings
      : res && typeof res === 'object' && !Array.isArray(res)
        ? res
        : {}
  }

  /** Reads the settings and uses them; when the read failed, the previous values are kept. Never throws. */
  const readSettings = async (): Promise<Pick<TakeUpProblems, 'settings' | 'prReview'>> => {
    try {
      const raw = await readRawSettings()
      // The pick made in the panel: the setting, else the stored copy, else what is in force.
      // The project an older version stored (`supervisorProject`) is not carried over: it meant
      // "launch in that project's main worktree", and reading it as a pick would create a
      // "mentat" worktree and a second supervisor that the owner never asked for.
      const storedTarget = await orca.storage.get('supervisor.target').catch(() => undefined)
      const nextSupervisorTarget =
        raw.supervisorTarget && isSupervisorTargetValue(raw.supervisorTarget)
          ? raw.supervisorTarget.trim()
          : isSupervisorTargetValue(storedTarget)
            ? storedTarget.trim()
            : settings.supervisorTarget || ''
      const pickedTarget = parseSupervisorTarget(nextSupervisorTarget)
      settings = {
        // A picked session is the supervisor terminal, whatever the stored handle says.
        supervisorTerminal:
          pickedTarget.kind === 'session'
            ? pickedTarget.handle
            : typeof raw.supervisorTerminal === 'string' && HANDLE_RE.test(raw.supervisorTerminal)
              ? raw.supervisorTerminal
              : DEFAULT_SETTINGS.supervisorTerminal,
        automationId:
          typeof raw.automationId === 'string' && HANDLE_RE.test(raw.automationId)
            ? raw.automationId
            : DEFAULT_SETTINGS.automationId,
        clockEnabled: typeof raw.clockEnabled === 'boolean' ? raw.clockEnabled : DEFAULT_SETTINGS.clockEnabled,
        intervalSeconds: clampInt(raw.intervalSeconds, DEFAULT_SETTINGS.intervalSeconds, 60, 3600),
        selfReviewEveryWakes: clampInt(raw.selfReviewEveryWakes, DEFAULT_SELF_REVIEW_EVERY_WAKES, 1, MAX_SELF_REVIEW_EVERY_WAKES),
        checkTimeoutMinutes: clampInt(raw.checkTimeoutMinutes, DEFAULT_CHECK_TIMEOUT_MINUTES, MIN_CHECK_TIMEOUT_MINUTES, MAX_WAKE_LIMIT_MINUTES),
        supervisorBusyWarnMinutes: clampInt(raw.supervisorBusyWarnMinutes, DEFAULT_BUSY_WARN_MINUTES, MIN_BUSY_WARN_MINUTES, MAX_WAKE_LIMIT_MINUTES),
        retireReviewEnabled: typeof raw.retireReviewEnabled === 'boolean' ? raw.retireReviewEnabled : DEFAULT_SETTINGS.retireReviewEnabled,
        retireReviewQuietHours: clampInt(raw.retireReviewQuietHours, 24, 1, 720),
        includePairedHosts:
          typeof raw.includePairedHosts === 'boolean' ? raw.includePairedHosts : DEFAULT_SETTINGS.includePairedHosts,
        refreshSeconds: clampInt(raw.refreshSeconds, DEFAULT_SETTINGS.refreshSeconds, 5, 120),
        excludedProjects:
          typeof raw.excludedProjects === 'string' ? raw.excludedProjects : DEFAULT_SETTINGS.excludedProjects,
        supervisorTarget: nextSupervisorTarget,
        allowedLinkHosts:
          typeof raw.allowedLinkHosts === 'string' ? raw.allowedLinkHosts : DEFAULT_SETTINGS.allowedLinkHosts,
        askDigestEnabled:
          typeof raw.askDigestEnabled === 'boolean' ? raw.askDigestEnabled : DEFAULT_SETTINGS.askDigestEnabled,
        // Window values are validated where they are used (digestWindow); an invalid one uses the default.
        askDigestStart: typeof raw.askDigestStart === 'string' ? raw.askDigestStart : DEFAULT_SETTINGS.askDigestStart,
        askDigestEnd: typeof raw.askDigestEnd === 'string' ? raw.askDigestEnd : DEFAULT_SETTINGS.askDigestEnd,
        askDigestIntervalMinutes: clampInt(raw.askDigestIntervalMinutes, DEFAULT_SETTINGS.askDigestIntervalMinutes ?? 60, 15, 720),
        askPolicyForCustomPrompts:
          typeof raw.askPolicyForCustomPrompts === 'boolean'
            ? raw.askPolicyForCustomPrompts
            : DEFAULT_SETTINGS.askPolicyForCustomPrompts,
        promptMaxChars: promptMaxChars(raw.promptMaxChars),
        briefingEveryHours: briefingEveryHours(raw.briefingEveryHours),
        supervisorPromptDir: typeof raw.supervisorPromptDir === 'string' ? raw.supervisorPromptDir : '',
        agentPluginsAutoInstall: raw.agentPluginsAutoInstall !== false,
        // As stored: driverSettingsFrom judges every value and names what is wrong.
        ...storedDriverSettings(raw)
      }
      applyPromptDirSetting(raw.supervisorPromptDir)
      return { settings: null, prReview: syncPrReviewConfig(raw) }
    } catch (err: unknown) {
      orca.log(`Settings unreadable, keeping previous values: ${errorMessage(err)}`)
      return { settings: `the settings could not be read: ${errorMessage(err)}`, prReview: null }
    }
  }

  /** `readSettings`; false when the read failed. */
  const loadSettings = async (): Promise<boolean> => (await readSettings()).settings === null

  /** True while the base paths carry the built-in default prompt folder (a caller that passed its own keeps it). */
  const usesHomeDefaultPromptDir = () => basePaths.promptDir === pathMod.join(basePaths.home, ...LEGACY_PROMPTS_SUBDIR.split('/'))
  /** `<home>/.mentat/supervisor/prompts`, or the legacy folder while it alone holds the prompts. */
  const defaultPromptDir = () =>
    defaultPromptDirCandidate(basePaths.home, {
      exists: (p) => fs.existsSync(p),
      entries: (p) => {
        try {
          return fs.readdirSync(p)
        } catch {
          return []
        }
      }
    })

  /** The folder the setting names, or why it is refused. Changes nothing. */
  const judgePromptDirSetting = (setting: unknown): PromptDirResolution => {
    const options = { stateDir: basePaths.stateDir }
    // An empty setting means the default folder, which goes through the same checks as one the owner typed.
    const value = isBlankSetting(setting) && usesHomeDefaultPromptDir() ? defaultPromptDir() : setting
    const named = resolvePromptDirSetting(value, basePaths.home, pathMod, options)
    // The folder is an allowed root of supervisor.openFile, which follows links: judge where it leads too.
    // A folder whose path cannot be followed (a loop, no permission) is refused, not trusted.
    let error = named.error
    if (named.dir) {
      const through = resolveThroughLinks(named.dir)
      if ('unresolvable' in through) {
        error = `supervisorPromptDir: ${named.dir} cannot be checked (${through.unresolvable}), so it is not used; using the default folder`
      } else {
        // Always, also when no link was followed: home itself may be reached through a link, and then
        // the lexical home would not match a real path the owner typed.
        const realOptions = { stateDir: realpathOrNull(basePaths.stateDir) ?? basePaths.stateDir }
        const realHome = realpathOrNull(basePaths.home) ?? basePaths.home
        const led = resolvePromptDirSetting(through.real, realHome, pathMod, realOptions)
        if (led.error) {
          error =
            through.real === named.dir
              ? led.error
              : `supervisorPromptDir: ${named.dir} leads through a link to ${through.real}, which is not allowed: ${led.error.replace(/^supervisorPromptDir: /, '')}`
        }
      }
    }
    return error ? { dir: null, error } : { dir: named.dir }
  }

  /** Points `paths` at the folder the setting names; the default folder when it is empty or refused (and logged). */
  const applyPromptDirSetting = (setting: unknown) => {
    const { dir, error } = judgePromptDirSetting(setting)
    promptDirError = error ?? ''
    if (error) logError('settings', error)
    const next = dir && dir !== basePaths.promptDir ? withPromptDir(basePaths, dir) : basePaths
    if (next.promptDir !== paths.promptDir) orca.log(`Supervisor prompt folder: ${next.promptDir}`)
    paths = next
  }

  /** The review tool's settings as last read, for the Review tab: which reviewers have a command. */
  let prReviewConfig: PrReviewConfig = parsePrReviewSettings({}).config

  /** Mirrors the PR review settings for its shell command; why that failed, or null. */
  const syncPrReviewConfig = (raw: Record<string, unknown>): string | null => {
    prReviewConfig = parsePrReviewSettings(raw).config
    try {
      const res = writePrReviewConfig(paths.stateDir, raw, prReviewCliPath())
      for (const e of res.errors) logError('pr-review', `PR review setting: ${e}`)
      if (!res.shimPath) orca.log('PR review: worker location unknown; run src/pr-review-cli.ts from the plugin folder with --config')
      return null
    } catch (err: unknown) {
      const problem = `PR review config write failed: ${errorMessage(err)}`
      logError('pr-review', problem)
      return problem
    }
  }

  /**
   * Record the supervisor handle found by a wake or a snapshot. It is persisted only when the
   * stored setting is empty, when a launch replaced the terminal the setting names, or when the
   * wake chose the session of the picked project's "mentat" worktree.
   */
  const noteSupervisorHandle = (handle: string | undefined, launched: boolean, fromWake = false) => {
    if (!handle || !HANDLE_RE.test(handle)) return
    resolvedSupervisorHandle = handle
    supervisorKnown = true
    const stored = settings.supervisorTerminal
    if (stored === handle || persistedSupervisorHandle === handle) return
    const pickedByWake = fromWake && parseSupervisorTarget(settings.supervisorTarget).kind === 'project'
    if (stored && !launched && !pickedByWake) return
    persistedSupervisorHandle = handle
    void orca.settings.set('supervisorTerminal', handle).catch((err: unknown) => {
      if (persistedSupervisorHandle === handle) persistedSupervisorHandle = '' // try again next time
      orca.log(`Could not save supervisorTerminal: ${errorMessage(err)}`)
    })
  }

  /**
   * A snapshot whose local terminal and agent lists both came back complete and found no
   * supervisor means the terminal is gone: forget it so sendMail refuses instead of sending as it.
   */
  const forgetSupervisorIfAbsent = (handle: string, errors: string[]) => {
    if (handle) return
    const incomplete = errors.some((e) => e.startsWith('local terminal list') || e.startsWith('local agent list'))
    if (incomplete) return
    resolvedSupervisorHandle = ''
    supervisorKnown = true
  }

  const readStoredString = async (key: string): Promise<string> => {
    try {
      const stored = await orca.storage.get(key)
      return typeof stored === 'string' ? stored : ''
    } catch (err: unknown) {
      orca.log(`storage.get(${key}) failed: ${errorMessage(err)}`)
      return ''
    }
  }

  const showNotification = async (title: string, body: string) => {
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch (err: unknown) {
      orca.log(`notifications.show failed: ${errorMessage(err)}`)
    }
  }

  /** One notification per distinct warning (numbers ignored), persisted so a restart does not repeat it. */
  const notifyWakeWarning = async (message: string) => {
    const key = message.replace(/\d+/g, '#')
    if (lastWarningKey === null) lastWarningKey = await readStoredString(WAKE_WARNING_STORAGE_KEY)
    if (lastWarningKey === key) return
    lastWarningKey = key
    void orca.storage.set(WAKE_WARNING_STORAGE_KEY, key).catch(logFailure('Could not store wake warning'))
    await showNotification(WAKE_WARNING_TITLE, message)
  }

  const clearWakeWarning = () => {
    if (!lastWarningKey) return
    lastWarningKey = ''
    void orca.storage.set(WAKE_WARNING_STORAGE_KEY, '').catch(logFailure('Could not clear wake warning'))
  }

  const sessionSources = {
    settings: () => settings,
    paths: () => paths,
    cli,
    supervisorHandle: () => !disposed && supervisorKnown ? resolvedSupervisorHandle : null,
    readStored: (key: string) => orca.storage.get(key)
  }
  const retireWorktrees = createRetireService({
    prLookup: createForgeLookup(sessionSources),
    requiredBase: (repo) => {
      const { policyFile } = driverSettingsFrom(settings, basePaths.home)
      const rules = policyState({ paths: driverPaths(basePaths.stateDir), policyFile })
      return rules.error !== undefined ? null : projectPolicy(rules.config, repo)?.base.replace(/^origin\//, '') || undefined
    },
    cli, paths: basePaths, logError, quietHours: () => settings.retireReviewQuietHours ?? 24,
    supervisorHandle: sessionSources.supervisorHandle,
    sessionHolds: (caller, repos) => caller === 'driver' ? readHolds(sessionSources, undefined, repos) : retirementHolds(sessionSources)
  })

  /** The session driver. It reads the worker's own state at each pass and starts after the first snapshot. */
  const prompts = createTerminalPrompts(orca.hooks, cli)
  const driver = setupDriver({
    prompts,
    retirementProblem: retireWorktrees.retirementProblem,
    retireNow: retireWorktrees.retireNow,
    ...sessionSources,
    notify: (title, body) => void showNotification(title, body),
    logError,
    onView: (changed) => {
      if (disposed || !latestSnapshot) return
      latestSnapshot = { ...latestSnapshot, driver: driver.view() }
      if (!changed) return
      try {
        orca.panels.post('supervisor.changed', { generatedAt: Date.now() })
      } catch {
        // ignore if no panels open
      }
    }
  })

  const updateStatusBar = async (snap: SupervisorSnapshot) => {
    const { working, waiting, activeBlockers, pendingDecisions } = snap.summary
    const attention = waiting + activeBlockers
    const parts: string[] = ['Mentat']
    if (working > 0) parts.push(`${working} working`)
    if (attention > 0) parts.push(`${attention} waiting`)
    else if (pendingDecisions > 0) parts.push(`${pendingDecisions} drafts`)

    const tone = activeBlockers > 0 || waiting > 0 ? 'warning' : working > 0 ? 'accent' : 'neutral'

    try {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text: parts.join(' · '),
        icon: 'layers',
        tone,
        tooltip: `Mentat check #${snap.clock.requested} — ${working} working, ${waiting} waiting, ${activeBlockers} blockers, ${pendingDecisions} pending decisions`
      })
    } catch {
      // ignore in headless/test hosts
    }

    const notifyKey = [
      ...snap.briefings.flatMap((b) => b.activeBlockers.map((id) => `${b.project}:${id}`)),
      ...Object.values(snap.nodes)
        .filter((n) => n.kind === 'agent' && (n.leadState ?? n.state) === 'blocked')
        .map((n) => `agent:${n.host || 'local'}:${n.terminalHandle || n.id}`)
    ]
      .sort()
      .join(',')

    if (lastNotifiedKey === null) lastNotifiedKey = await readStoredString(NOTIFIED_STORAGE_KEY)

    if (notifyKey && notifyKey !== lastNotifiedKey) {
      lastNotifiedKey = notifyKey
      void orca.storage.set(NOTIFIED_STORAGE_KEY, notifyKey).catch(logFailure('Could not store notified blockers'))
      await showNotification('Mentat: Blocker Detected', `Active blockers: ${notifyKey}`)
    } else if (!notifyKey && lastNotifiedKey) {
      lastNotifiedKey = ''
      void orca.storage.set(NOTIFIED_STORAGE_KEY, '').catch(logFailure('Could not clear notified blockers'))
    }
  }

  const safeOpenProjectUrl = (): string => {
    try {
      return readOpenProjectBaseUrl(paths)
    } catch (err: unknown) {
      orca.log(`OPENPROJECT_URL unreadable: ${errorMessage(err)}`)
      return ''
    }
  }

  /** Log the snapshot's warnings, per-project briefing errors and plan coverage error once each while they last. */
  const reportSnapshotErrors = (snap: SupervisorSnapshot) => {
    errorLog.reportCurrent('snapshot', snap.errors)
    for (const b of snap.briefings ?? []) errorLog.reportCurrent(`briefing:${b.project}`, b.error ? [b.error] : [])
    errorLog.reportCurrent('plan-coverage', snap.planCoverage?.error ? [snap.planCoverage.error] : [])
  }

  // In memory only: what each session's state was in the last snapshot and when it changed.
  let sessionStateHistory: ReadonlyMap<string, SessionStateRecord> = new Map()

  const buildSnapshotOnce = async (): Promise<SupervisorSnapshot> => {
    // Self-heal: each good read brings the clock back to what the settings say, so one bad read
    // (in a settings change or anywhere else) is corrected by the next one.
    if ((await loadSettings()) && !deps.disableTimers && !clockMatchesSettings()) void syncClockLoop()
    const snapshotErrors: string[] = promptDirError ? [promptDirError] : []

    let briefings: ReturnType<typeof getBriefingStatuses> = []
    try {
      briefings = getBriefingStatuses(settings.excludedProjects, paths)
    } catch (err: any) {
      snapshotErrors.push(`Briefings unavailable: ${err?.message || err}`)
    }

    let review: SupervisorSnapshot['review']
    try {
      review = reviewProcessView(paths.stateDir, prReviewConfig)
      for (const e of review.errors) snapshotErrors.push(`Review process: ${e}`)
    } catch (err: unknown) {
      snapshotErrors.push(`Review process unavailable: ${errorMessage(err)}`)
    }

    let agentPluginsShown: SupervisorSnapshot['agentPlugins']
    try {
      agentPluginsShown = agentPlugins.view()
    } catch (err: unknown) {
      snapshotErrors.push(`Agent plugins unavailable: ${errorMessage(err)}`)
    }

    // Take in what the briefing agent wrote (a briefing, an answer, a task for the supervisor) before showing it.
    let ownerBriefing: SupervisorSnapshot['ownerBriefing']
    try {
      await briefing.poll()
      ownerBriefing = briefing.view(Boolean(clockLockHolder))
      if (ownerBriefing.error) snapshotErrors.push(`Owner briefing: ${ownerBriefing.error}`)
    } catch (err: unknown) {
      snapshotErrors.push(`Owner briefing unavailable: ${errorMessage(err)}`)
    }

    const planCoverage = getPlanCoverage(settings.excludedProjects, paths)
    const latestReview = getLatestReviewLog(paths)
    const externalLockActive = !clockLockHolder && (await probeLock(paths))
    const preClock = readClockState(
      settings,
      {
        builtInClockRunning: Boolean(clockLockHolder),
        externalLockActive,
        activeSupervisors: [],
        terminalConnected: false,
        terminalWritable: false,
        supervisorAgentState: 'unknown',
        lastWakeAt,
        lastWakeMessage,
        automationEnabled: false,
        automationLastRunAt: null
      },
      paths
    )

    const targetAtCollect = settings.supervisorTarget
    const collected = await collectOrcaMindMap(settings, briefings, preClock.requested, cli)
    // A pick made while this was collecting makes its supervisor the previous pick's: do not record it.
    if (settings.supervisorTarget === targetAtCollect) {
      noteSupervisorHandle(collected.supervisorHandle, false)
      forgetSupervisorIfAbsent(collected.supervisorHandle, collected.errors)
    }
    const clock = readClockState(
      settings,
      {
        builtInClockRunning: Boolean(clockLockHolder),
        externalLockActive,
        activeSupervisors: collected.activeSupervisors,
        terminalConnected: collected.terminalConnected,
        terminalWritable: collected.terminalWritable,
        supervisorAgentState: collected.supervisorAgentState,
        lastWakeAt,
        lastWakeMessage,
        automationEnabled: collected.automationEnabled,
        automationLastRunAt: collected.automationLastRunAt
      },
      paths
    )
    clock.supervisorTerminal = resolvedSupervisorHandle || clock.supervisorTerminal
    clock.checkRunning = Boolean(
      wakeInFlight ||
        clock.requested > clock.completed ||
        collected.activeSupervisors.length > 0 ||
        clock.supervisorAgentState === 'working' ||
        clock.supervisorAgentState === 'running'
    )

    const activeCoverage = collected.coverage.filter((c) => !c.excluded)
    clock.supervisorTarget = supervisorTargetForPicker(settings.supervisorTarget || '', collected.supervisorTargets)
    clock.supervisorTargets = collected.supervisorTargets

    const agentNodes = Object.values(collected.nodes).filter((n) => n.kind === 'agent')
    const counts = agentCounts(agentNodes)
    const byHost = agentNodes.some((n) => n.host && n.host !== 'local') ? agentCountsByHost(agentNodes) : []
    const projectsCovered = activeCoverage.filter((c) => c.working > 0).length
    // A draft with an active blocker's id is that blocker's brief, already counted as a blocker.
    const pendingDecisions = separateDecisionCount(briefings)
    // Agents reporting themselves blocked count too, unless a brief already links them to a ledger blocker.
    const linkedAgentHandles = new Set<string>()
    for (const b of briefings) {
      for (const d of readDecisionDrafts(paths, b.project).drafts) {
        if (d.terminal && b.activeBlockers.includes(String(d.id))) linkedAgentHandles.add(String(d.terminal))
      }
    }
    const unlinkedBlockedAgents = agentNodes.filter(
      (n) => (n.leadState ?? n.state) === 'blocked' && !(n.terminalHandle && linkedAgentHandles.has(n.terminalHandle))
    ).length
    const activeBlockers = briefings.reduce((acc, b) => acc + b.activeBlockers.length, 0) + unlinkedBlockedAgents

    const nowMs = Date.now()
    const hourAgoMs = nowMs - 3600_000
    const recentMsgs = collected.messages.filter((m) => m.at >= hourAgoMs)
    const recentAgents = agentNodes.filter((n) => (n.updatedAt || 0) >= hourAgoMs)
    let recentLedgerCount = 0
    const ledgerHighlights: string[] = []
    const kindIcon = (k: string) =>
      k === 'answer'
        ? '✓'
        : k === 'sent'
          ? '↗'
          : k === 'block'
            ? '⚠'
            : k === 'reported'
              ? '✔'
              : k === 'dispatch'
                ? '▶'
                : k === 'handoff'
                  ? '⇄'
                  : k === 'worker_done'
                    ? '★'
                    : '•'

    try {
      const ledgerEvents = readLedger(paths).filter((e) => e.at >= hourAgoMs)
      recentLedgerCount = ledgerEvents.length
      for (const ev of ledgerEvents.slice(-5).reverse()) {
        ledgerHighlights.push(`${kindIcon(ev.kind)} ${ev.project} (${ev.ids.join(', ')})`)
      }
    } catch {
      // already surfaced via briefings error if corrupt
    }

    const msgHighlights = recentMsgs
      .filter((m) => m.type === 'handoff' || m.type === 'worker_done' || m.type === 'dispatch')
      .slice(0, 5)
      .map((m) => `${kindIcon(m.type)} ${m.subject}`)

    const lastHourHighlights = [...ledgerHighlights, ...msgHighlights].slice(0, 6)

    const workingNodes = agentNodes.filter((n) => n.state === 'working')
    const pausedState = readPausedState(paths)
    if (pausedState.error) snapshotErrors.push(pausedState.error)
    const pausedProjectSet = new Set(pausedState.projects)
    const pausedAgentSet = new Set(pausedState.agents)
    const stored = holdsAsStored({ settings: () => settings, paths: () => paths })
    let holds: ReturnType<typeof bindShownHolds> = { held: new Map(), sources: stored }
    try {
      holds = { ...holds, held: readHeldSessions(paths.stateDir) }
      const projectsAt = (handle: string): string[] => agentNodes.filter((n) => n.terminalHandle === handle).flatMap((n) => collected.nodes[n.projectId ?? '']?.label ?? [])
      holds = bindShownHolds(paths.stateDir, stored, agentNodes, collected.coordinators && withProjects(collected.coordinators, projectsAt))
    } catch (err: unknown) {
      snapshotErrors.push(`Whose the pauses are could not be read or stored, so some may be shown by terminal only: ${errorMessage(err)}`)
    }
    const { held: heldSessions } = holds
    const shownPauses = new Set<string>()

    const showPaused = (node: MindMapNode, by?: MindMapNode['pausedBy']): void => {
      node.paused = true
      node.badge = 'paused'
      if (by) node.pausedBy = by
    }
    // An excluded project is not supervised, so it is never shown as paused.
    const isPausedProject = (node: MindMapNode | undefined): boolean => node?.kind === 'project' && !node.excluded && pausedProjectSet.has(slugProject(node.label))
    for (const node of Object.values(collected.nodes)) if (isPausedProject(node)) showPaused(node)
    for (const node of agentNodes) {
      // Held as in the driver: under its present handle or node, by a pause made for it under another, with its project or with its coordinator.
      const { keys, button } = pausesOf(node, pausedAgentSet, heldSessions)
      if (button !== (node.terminalHandle || node.id)) node.pauseKey = button
      for (const key of keys) shownPauses.add(key)
      const isWorkerOfPaused = !pausedState.error && isPausedAsWorker(node.terminalHandle, holds.sources)
      const by = isPausedProject(collected.nodes[node.projectId ?? '']) ? 'project' : isWorkerOfPaused ? 'coordinator' : undefined
      if (keys.length > 0 || by) showPaused(node, by)
    }

    listedNow = collected.listedSessions
    const unseen = unseenPauses(pausedState.agents, shownPauses, heldSessions, collected.listedSessions)

    const eligibleBriefingProjects = briefings.filter(
      (b) => !pausedProjectSet.has(b.project) && b.eligible && (b.pendingDrafts.length > 0 || b.unreportedAudits.length > 0)
    )
    const uncoveredProjects = activeCoverage
      .filter((c) => !pausedProjectSet.has(slugProject(c.project)) && c.working === 0 && c.waiting === 0)
      .map((c) => c.project)

    const nextHighlights: string[] = []
    for (const wn of workingNodes.slice(0, 4)) {
      nextHighlights.push(`▶ ${wn.workspaceName || wn.host}: ${wn.label}`)
    }
    for (const eb of eligibleBriefingProjects.slice(0, 3)) {
      nextHighlights.push(
        `💬 ${eb.project}: ${eb.pendingDrafts.length} draft(s), ${eb.unreportedAudits.length} audit(s)`
      )
    }
    for (const b of briefings.filter((x) => x.activeBlockers.length > 0).slice(0, 3)) {
      nextHighlights.push(`⚠ ${b.project}: ${b.activeBlockers.join(', ')}`)
    }

    const trackerIndex = readTrackerIndexSafe(paths)
    if (trackerIndex.error) orca.log(trackerIndex.error)
    const tickets = buildTicketItems(
      trackerIndex.index,
      activeCoverage.map((c) => c.project),
      safeOpenProjectUrl()
    )

    const tracked = trackSessionStates(sessionStateHistory, collected.nodes, nowMs)
    sessionStateHistory = tracked.history

    const snapshot: SupervisorSnapshot = {
      generatedAt: nowMs,
      hosts: collected.hosts,
      nodes: tracked.nodes,
      rootId: collected.rootId,
      relationships: collected.relationships,
      unlinkedMessageCount: collected.unlinkedMessageCount,
      messages: collected.messages,
      clock,
      paused: pausedState,
      ...(unseen.length > 0 ? { unseenPauses: unseen } : {}),
      briefings,
      hourlySummary: {
        lastHour: {
          activeAgents: recentAgents.filter((n) => n.state === 'working').length,
          completedAgents: recentAgents.filter((n) => n.state === 'done' || n.state === 'idle').length,
          messageCount: recentMsgs.length,
          ledgerEvents: recentLedgerCount,
          highlights: lastHourHighlights
        },
        nextHour: {
          inFlightCount: workingNodes.length,
          eligibleBriefings: eligibleBriefingProjects.length,
          pendingDecisions,
          activeBlockers,
          uncoveredProjects: uncoveredProjects.slice(0, 10),
          highlights: nextHighlights.slice(0, 6)
        }
      },
      coverage: collected.coverage,
      unmappedAgents: collected.unmappedAgents,
      ignoredFolderAgents: collected.ignoredFolderAgents,
      planCoverage,
      latestReview,
      tickets,
      sessionStateMachine: sessionStateMachineView(),
      driver: driver.view(),
      workStateMachine: workStateMachineView(),
      ownerBriefing,
      review,
      agentPlugins: agentPluginsShown,
      liveCommit: currentLiveCommit(),
      summary: {
        ...counts,
        ...(byHost.length > 0 ? { byHost } : {}),
        ...(collected.missingSubagentHosts.length ? { missingSubagentHosts: collected.missingSubagentHosts } : {}),
        projectsCovered,
        projectsTotal: activeCoverage.length,
        pendingDecisions,
        activeBlockers
      },
      // An unapproved current.txt is shown on every tab and, through reportSnapshotErrors, logged.
      errors: [
        ...snapshotErrors,
        ...(clock.unapprovedPrompt ? [`Supervisor prompt: ${clock.unapprovedPrompt.message}`] : []),
        ...collected.errors
      ]
    }

    // Kept on purpose: panel responses must be plain JSON (JsonValue); the collector sets optional
    // fields to `undefined` (e.g. `terminalHandle: x || undefined`), and this drops them once per build.
    const cleanSnapshot: SupervisorSnapshot = JSON.parse(JSON.stringify(snapshot))
    latestSnapshot = cleanSnapshot
    reportSnapshotErrors(cleanSnapshot)
    await updateStatusBar(cleanSnapshot)
    try {
      // Post small signal only (stay well below 256 KiB post limit)
      orca.panels.post('supervisor.changed', { generatedAt: cleanSnapshot.generatedAt })
    } catch {
      // ignore if no panels open
    }
    return cleanSnapshot
  }

  let buildSeq = 0
  const buildSnapshot = async (forceFresh = false): Promise<SupervisorSnapshot> => {
    const targetSeq = forceFresh ? ++buildSeq : buildSeq
    if (inFlight) {
      if (forceFresh) rebuildQueued = true
      const first = await inFlight
      if (!forceFresh) return first
    }
    while ((inFlight || rebuildQueued || buildSeq >= targetSeq) && !disposed) {
      if (inFlight) {
        await inFlight
        continue
      }
      rebuildQueued = false
      const currentSeq = ++buildSeq
      inFlight = buildSnapshotOnce()
      try {
        latestSnapshot = await inFlight
      } finally {
        inFlight = null
      }
      if (!rebuildQueued && currentSeq >= targetSeq) break
    }
    return latestSnapshot!
  }

  const scheduleRefresh = () => {
    if (disposed || deps.disableTimers) return
    if (refreshTimer) clearTimeout(refreshTimer)
    const panelActive = Date.now() - lastPanelPing < 30_000
    const delayMs = panelActive ? settings.refreshSeconds * 1000 : 60_000
    refreshTimer = setTimeout(() => {
      if (disposed) return
      void buildSnapshot(false)
        .catch((err) => logError('snapshot', `Refresh failed: ${errorMessage(err)}`))
        .finally(() => scheduleRefresh())
    }, delayMs)
    refreshTimer.unref?.()
  }

  const applyWakeResult = async (res: WakeResult, targetAtWake: string | undefined) => {
    // A pick made while the wake ran makes its session the previous pick's: do not record it.
    if (settings.supervisorTarget === targetAtWake) {
      noteSupervisorHandle(res.launchedHandle, true, true)
      noteSupervisorHandle(res.supervisorHandle, false, true)
    }
    // A repeated identical skip (e.g. "Supervisor is currently working") keeps its first timestamp.
    if (!(res.action === 'skipped' && res.message === lastWakeMessage)) {
      lastWakeAt = Date.now()
      lastWakeMessage = res.message
    }
    // A busy warning comes at most once per supervisorBusyWarnMinutes, so each one is shown and none hides another kind.
    if (res.warning && res.warningRepeats) await showNotification(WAKE_WARNING_TITLE, res.message)
    else if (res.warning) await notifyWakeWarning(res.warningText ?? res.message)
    else if (res.action !== 'skipped') clearWakeWarning()
  }

  /** A wake that cannot start sends nothing, and says so in the wake log like any other. */
  const skipWake = (mode: WakeMode, message: string): WakeResult => {
    logSkippedWake(paths, mode, message, logError)
    return { action: 'skipped', message }
  }

  const runSafeWake = async (mode: WakeMode, skipLockCheck = false): Promise<WakeResult> => {
    if (wakeInFlight) {
      return skipWake(mode, 'A Mentat wake is already in progress.')
    }
    wakeInFlight = true
    if (latestSnapshot?.clock) {
      latestSnapshot = { ...latestSnapshot, clock: { ...latestSnapshot.clock, checkRunning: true } }
      try {
        orca.panels.post('supervisor.changed', { generatedAt: Date.now() })
      } catch {
        // ignore if no panels open
      }
    }
    let tempLock: ChildProcess | null = null
    try {
      if (!skipLockCheck && !clockLockHolder) {
        try {
          tempLock = await acquireLock(paths)
        } catch (err: any) {
          return skipWake(mode, err?.message || 'External clock holds clock.lock; skipping.')
        }
      }
      const targetAtWake = settings.supervisorTarget
      const res = await executeWake(settings, mode, {
        paths,
        cli,
        skipLockCheck: true,
        logError,
        driverNote: driver.note,
        onSelfReviewFinished: (check) => commitSupervisorHomeChanges(`chore: supervisor self-review after check #${check}`)
      })
      await applyWakeResult(res, targetAtWake)
      return res
    } finally {
      releaseLock(tempLock)
      wakeInFlight = false
    }
  }

  const stopClockLoop = () => {
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    releaseLock(clockLockHolder)
    clockLockHolder = null
  }

  /** Why the clock was turned off by Mentat itself the last time it was to start; null when it started. */
  let clockRefusal: string | null = null

  /** Takes clock.lock for the built-in clock; false (and the clock turned off) when another clock holds it. */
  const takeClockLock = async (): Promise<boolean> => {
    let acquired: ChildProcess
    try {
      acquired = await acquireLock(paths)
    } catch (err: any) {
      // Auto-disable: an external clock already holds clock.lock, so this one must not run as well.
      lastWakeAt = Date.now()
      lastWakeMessage = err?.message || 'clock.lock held externally'
      clockRefusal = lastWakeMessage
      logError('clock', `Cannot start built-in clock: ${lastWakeMessage}`)
      settings = { ...settings, clockEnabled: false }
      // Awaited, so that whoever waits for the clock finds the setting as it ends up.
      await orca.settings.set('clockEnabled', false).catch(logFailure('Could not disable clockEnabled'))
      stopClockLoop()
      return false
    }
    if (disposed || !settings.clockEnabled) {
      releaseLock(acquired)
      stopClockLoop()
      return false
    }
    clockLockHolder = acquired
    clockRefusal = null
    return true
  }

  const startClockTimer = () => {
    clockTimerSeconds = settings.intervalSeconds
    clockTimer = setInterval(() => {
      if (disposed || !settings.clockEnabled) return
      void runSafeWake('auto', true)
        .then((res) => {
          orca.log(`Mentat wake (${res.action}): ${res.message}`)
          return buildSnapshot(true)
        })
        .catch((err) => {
          lastWakeAt = Date.now()
          lastWakeMessage = `Error: ${err?.message || err}`
          logError('clock', `Mentat wake error: ${err?.message || err}`)
        })
      // The same clock starts a scheduled briefing run when one is due; it does not wait for the wake.
      void briefing
        .runIfDue()
        .then((res) => {
          if (!res.started) return
          orca.log(`Briefing: ${res.message}`)
          return buildSnapshot(true)
        })
        .catch(logFailure('Briefing schedule failed'))
    }, settings.intervalSeconds * 1000)
    clockTimer.unref?.()
  }

  /** True when what runs is what the settings ask for: lock and one interval at the set period; or nothing. */
  const clockMatchesSettings = (): boolean =>
    settings.clockEnabled
      ? Boolean(clockLockHolder) && Boolean(clockTimer) && clockTimerSeconds === settings.intervalSeconds
      : !clockLockHolder && !clockTimer

  /** Brings the running clock in line with `settings`; safe to call any number of times. */
  const reconcileClock = async () => {
    if (disposed || deps.disableTimers) return
    if (!settings.clockEnabled) {
      stopClockLoop()
      return
    }
    if (!clockLockHolder && !(await takeClockLock())) return
    if (clockTimer && clockTimerSeconds !== settings.intervalSeconds) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    if (!clockTimer) startClockTimer()
  }

  // Every start and stop goes through this queue, one reconcile at a time, so two can never both
  // create an interval. A failed reconcile is logged and does not stop the next one.
  let clockSyncQueue: Promise<void> = Promise.resolve()
  const syncClockLoop = (): Promise<void> => {
    const run = clockSyncQueue.then(reconcileClock)
    clockSyncQueue = run.catch(logFailure('Clock sync failed'))
    return clockSyncQueue
  }

  const listLocalWorktrees = async (): Promise<unknown[]> => {
    const res = await cli(['worktree', 'list', '--environment', 'local', '--limit', '2000'])
    return Array.isArray(res?.worktrees) ? res.worktrees : []
  }

  /** Where `project`'s briefing lives: in its main checkout when Orca lists one on this machine. */
  const locateMentat = async (project: string): Promise<MentatLocation> => {
    const res = await cli(['project', 'list', '--environment', 'local'])
    const projectRef = findProject(Array.isArray(res?.projects) ? res.projects : [], project)
    return mentatLocation(project, paths.briefingsDir, await listLocalWorktrees(), projectRef)
  }

  /** editor.open only adds the tab; workspace.open brings that workspace into view. */
  const openEditorTab = async (workspaceId: string, relPath: string): Promise<void> => {
    await orca.host.call('editor.open', { workspaceId, path: relPath })
    await orca.host.call('workspace.open', { workspaceId })
  }

  /** Open a real path in Orca's editor (longest containing workspace wins), else via `orca file open`. */
  const openPathInOrca = async (
    realPath: string,
    workspaces: Array<{ workspaceId: string; root: string }>,
    focus = false
  ): Promise<{ kind: 'editor' | 'cli'; path: string }> => {
    const homeId = await resolveHomeWorkspace()
    const candidates = homeId ? [...workspaces, { workspaceId: homeId, root: paths.home }] : workspaces
    const picked = pickWorkspace(realPath, candidates)
    if (picked) {
      await openEditorTab(picked.workspaceId, picked.relPath)
      return { kind: 'editor', path: picked.relPath }
    }
    // A checkout Orca lists but the snapshot has no agent in (the project's main worktree, usually).
    const container = containingWorkspace(await listLocalWorktrees().catch(() => []), realPath)
    if (container) {
      const relPath = pathMod.relative(container.path, realPath)
      await openEditorTab(container.id, relPath)
      return { kind: 'editor', path: relPath }
    }
    await cli(focus ? ['file', 'open', realPath, '--focus'] : ['file', 'open', realPath])
    return { kind: 'cli', path: realPath }
  }

  /**
   * Open a stored prompt version in an Orca editor tab and bring it into view. The path comes
   * from the version name alone. The built-in default has no file: a view-only copy is opened.
   */
  const openPromptVersionInOrca = async (version: string): Promise<{ kind: 'editor' | 'cli'; path: string; readOnlyCopy: boolean }> => {
    const file = promptVersionFile(version, paths)
    const opened = await openPromptFileInOrca(file ?? writeBuiltinPromptCopy(paths))
    return { ...opened, readOnlyCopy: file === null }
  }

  /** Open a prompt file Mentat chose (never a path from the panel) in an Orca editor tab, in view. */
  const openPromptFileInOrca = async (file: string): Promise<{ kind: 'editor' | 'cli'; path: string }> => {
    const snap = latestSnapshot ?? (await buildSnapshot(false))
    const workspaces = snapshotWorkspaceRoots(snap).flatMap((r) => (r.workspaceId ? [{ workspaceId: r.workspaceId, root: r.root }] : []))
    return openPathInOrca(fs.realpathSync(file), workspaces, true)
  }

  const allowedLinkHosts = (): Set<string> => {
    const { index, error } = readTrackerIndexSafe(paths)
    if (error) orca.log(error)
    const opUrl = safeOpenProjectUrl()
    return buildAllowedHosts({
      ticketUrls: buildTicketItems(index, [], opUrl).map((t) => t.url),
      openprojectUrl: opUrl,
      extraHosts: settings.allowedLinkHosts || ''
    })
  }

  const resolveRequestedPath = (rawTarget: string, project: string): string => {
    if (rawTarget.startsWith('~/')) return pathMod.join(paths.home, rawTarget.slice(2))
    if (pathMod.isAbsolute(rawTarget)) return rawTarget
    const candidates = [
      project ? pathMod.join(paths.home, 'Developer', project, rawTarget) : '',
      pathMod.join(paths.plansDir, rawTarget),
      pathMod.join(paths.home, rawTarget)
    ].filter(Boolean)
    return candidates.find((c) => fs.existsSync(c)) || candidates[0]
  }

  /*
   * The offered actions live in plugin storage (not next to the untrusted `.mentat` file) so a
   * worker restart cannot forget them and let a close through that the document never offered.
   * The record is only trusted while it is known to be complete: a failed or malformed load, or a
   * failed save, refuses every close for the affected projects until a reload or a regenerated
   * document repairs it. Every load, save and check runs in one queue so none sees a half update.
   */
  /** False until a load returns a well-formed value (a rejected or malformed load sets it false). */
  let issuedLoadOk = false
  /** Projects whose in-memory record is newer than storage because the last storage.set failed. */
  const issuedSaveFailed = new Set<string>()
  /** Projects regenerated and saved since the last failed load: their record is complete again. */
  const issuedRecovered = new Set<string>()
  let issuedQueue: Promise<unknown> = Promise.resolve()
  const inIssuedQueue = <T>(op: () => Promise<T>): Promise<T> => {
    const run = issuedQueue.then(op)
    // The caller gets `run` and its error; the queue itself only waits for it to settle.
    issuedQueue = run.catch(() => undefined)
    return run
  }

  const keyProject = (key: string): string => key.slice(0, key.indexOf('\0'))

  /** The well-formed `project\0id -> actions` entries, and whether the whole value was well-formed. */
  const parseIssued = (stored: unknown): { entries: Map<string, Set<string>>; wellFormed: boolean } => {
    const entries = new Map<string, Set<string>>()
    if (stored === undefined || stored === null) return { entries, wellFormed: true }
    if (typeof stored !== 'object' || Array.isArray(stored)) return { entries, wellFormed: false }
    let wellFormed = true
    for (const [key, actions] of Object.entries(stored as Record<string, unknown>)) {
      const valid = key.includes('\0') && Array.isArray(actions) && actions.every((a) => typeof a === 'string')
      if (valid) entries.set(key, new Set(actions as string[]))
      else wellFormed = false
    }
    return { entries, wellFormed }
  }

  /** Stored entries replace the in-memory ones, except for projects whose newer record only memory holds. */
  const mergeLoadedIssued = (entries: Map<string, Set<string>>) => {
    const kept = new Set([...issuedSaveFailed, ...issuedRecovered])
    for (const key of [...issuedOptions.keys()]) if (!kept.has(keyProject(key))) issuedOptions.delete(key)
    for (const [key, actions] of entries) if (!kept.has(keyProject(key))) issuedOptions.set(key, actions)
  }

  const loadIssuedNow = async (): Promise<void> => {
    let stored: unknown
    try {
      stored = await withTimeout(orca.storage.get(ISSUED_STORAGE_KEY), ISSUED_STORAGE_TIMEOUT_MS, 'storage.get')
    } catch (err: unknown) {
      issuedLoadOk = false
      orca.log(`Could not load offered document options; close stays refused: ${errorMessage(err)}`)
      return
    }
    const { entries, wellFormed } = parseIssued(stored)
    mergeLoadedIssued(entries)
    issuedLoadOk = wellFormed
    if (wellFormed) issuedRecovered.clear()
    else orca.log('Stored offered document options are malformed; close stays refused until the document is regenerated')
  }

  /** Saves every project's record; on success each project memory held newer is complete again. */
  const saveIssued = async (project: string): Promise<void> => {
    const serialised = Object.fromEntries([...issuedOptions].map(([key, actions]) => [key, [...actions]]))
    try {
      await withTimeout(orca.storage.set(ISSUED_STORAGE_KEY, serialised), ISSUED_STORAGE_TIMEOUT_MS, 'storage.set')
    } catch (err: unknown) {
      issuedSaveFailed.add(project)
      orca.log(`Could not store offered document options for ${project}; close stays refused: ${errorMessage(err)}`)
      return
    }
    if (!issuedLoadOk) for (const p of [project, ...issuedSaveFailed]) issuedRecovered.add(p)
    issuedSaveFailed.clear()
  }

  const issuedTrusted = (project: string): boolean =>
    !issuedSaveFailed.has(project) && (issuedLoadOk || issuedRecovered.has(project))

  inIssuedQueue(loadIssuedNow).catch(logFailure('Offered document options load failed'))

  /** Per project, the tail of its document generations: they run one at a time, in request order. */
  const generationChains = new Map<string, Promise<unknown>>()
  const inGenerationChain = <T>(project: string, op: () => Promise<T>): Promise<T> => {
    const run = (generationChains.get(project) ?? Promise.resolve()).then(op)
    // The caller gets `run` and its error; a failed generation must not stop the next one.
    const tail = run.catch(() => undefined)
    generationChains.set(project, tail)
    void tail.then(() => {
      if (generationChains.get(project) === tail) generationChains.delete(project)
    })
    return run
  }

  /** Rejects a project in the `excludedProjects` setting, read afresh so no snapshot is needed first. */
  const refuseExcludedProject = async (project: string): Promise<void> => {
    await loadSettings()
    if (isProjectExcluded(project, settings.excludedProjects)) throw new Error(`Unknown or excluded project: ${project}`)
  }

  const knownProject = (snap: SupervisorSnapshot, project: string): boolean =>
    snap.briefings.some((b) => b.project === project) || snap.coverage.some((c) => slugProject(c.project) === project)

  const recordIssued = (project: string, offered: Map<string, Set<string>>) =>
    inIssuedQueue(async () => {
      if (!issuedLoadOk) await loadIssuedNow()
      for (const key of [...issuedOptions.keys()]) {
        if (keyProject(key) === project) issuedOptions.delete(key)
      }
      for (const [id, actions] of offered) issuedOptions.set(`${project}\0${id}`, new Set(actions))
      await saveIssued(project)
    })

  /** Option actions per item id in the project's `.mentat` file, or null when there is no file. */
  const offeredOnDisk = async (project: string): Promise<Map<string, Set<string>> | null> => {
    if (slugProject(project) !== project) return null
    const { filePath } = await locateMentat(project)
    if (!fs.existsSync(filePath)) return null
    const doc: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const rec = doc && typeof doc === 'object' ? (doc as Record<string, unknown>) : {}
    const out = new Map<string, Set<string>>()
    for (const item of [rec.blockers, rec.decisions].flatMap((list) => (Array.isArray(list) ? list : []))) {
      const id = item && typeof item === 'object' ? String((item as Record<string, unknown>).id ?? '') : ''
      const options = id ? (item as Record<string, unknown>).options : undefined
      if (id) out.set(id, new Set((Array.isArray(options) ? options : []).map((o: any) => String(o?.action ?? ''))))
    }
    return out
  }

  const sameActions = (a: Set<string>, b: Set<string>): boolean => a.size === b.size && [...a].every((x) => b.has(x))

  const untrustedClose = (ids: string[]) =>
    new Error(
      `Mentat cannot confirm which options the blocker document offered for ${ids.join(', ')}: its stored record ` +
        'could not be loaded or saved, or does not match the document on disk. Close refused: refresh the blocker document and try again.'
    )

  /** The record must describe the document on disk: an item the file lists needs the same record. */
  const assertRecordMatchesDisk = async (project: string, ids: string[]) => {
    let onDisk: Map<string, Set<string>> | null
    try {
      onDisk = await offeredOnDisk(project)
    } catch (err: unknown) {
      orca.log(`Could not read the ${project} blocker document: ${errorMessage(err)}`)
      throw untrustedClose(ids)
    }
    const mismatched = ids.filter((id) => {
      const fileActions = onDisk?.get(id)
      const recorded = issuedOptions.get(`${project}\0${id}`)
      return fileActions !== undefined && (!recorded || !sameActions(fileActions, recorded))
    })
    if (mismatched.length > 0) throw untrustedClose(mismatched)
  }

  /** A `.mentat` file is untrusted: it must not add a close option Mentat never offered for a real item. */
  const assertCloseWasOffered = async (project: string, ids: string[]) => {
    // A close waits for a generation in progress, so it is checked against the finished document.
    await generationChains.get(project)
    return inIssuedQueue(async () => {
      if (!issuedTrusted(project)) {
        if (!issuedLoadOk) await loadIssuedNow()
        if (issuedSaveFailed.has(project)) await saveIssued(project)
      }
      if (!issuedTrusted(project)) throw untrustedClose(ids)
      await assertRecordMatchesDisk(project, ids)
      for (const id of ids) {
        const offered = issuedOptions.get(`${project}\0${id}`)
        if (offered && !offered.has('close')) {
          throw new Error(`Close was not offered for ${id} in the document Mentat generated; refusing to close it`)
        }
      }
    })
  }

  const writeDocumentAtomic = (filePath: string, doc: unknown): string => {
    fs.mkdirSync(pathMod.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
    const json = JSON.stringify(doc, null, 2)
    try {
      fs.writeFileSync(tmp, json, 'utf8')
      fs.renameSync(tmp, filePath)
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      throw err
    }
    return json
  }

  const readPlanLines = (project: string): string[] => {
    const planPath = pathMod.join(paths.plansDir, `${project}.md`)
    return fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8').split(/\r?\n/) : []
  }

  // Panel Request Handlers
  orca.panels.handle('supervisor.launchSettings', async () => ({
    selection: readSelection(paths), agents: await tools(cli)
  }))
  orca.panels.handle('supervisor.models', async (input: unknown) => {
    const { agent } = inputRecord(input, 'supervisor.models')
    return models(cli, String(agent ?? ''))
  })
  orca.panels.handle('supervisor.saveLaunch', async (input: unknown) => {
    const { agent, model, effort } = inputRecord(input, 'supervisor.saveLaunch')
    return saveSelection(paths, cli, { agent, model, effort } as { agent: string; model: string; effort: string })
  })

  const settingsReady = deps.disableTimers ? Promise.resolve() : loadSettings()

  // Panels and the .mentat editor report every error they show to the owner here.
  orca.panels.handle('mentat.logClientError', async (input: any) => {
    const source = typeof input?.source === 'string' ? input.source : 'unknown'
    logError(`client:${source}`, input?.message)
    return { ok: true } as any
  })

  orca.panels.handle('supervisor.snapshot', async () => {
    lastPanelPing = Date.now()
    await settingsReady
    if (latestSnapshot) return latestSnapshot as any
    return (await buildSnapshot(false)) as any
  })

  orca.panels.handle('supervisor.refresh', async () => {
    lastPanelPing = Date.now()
    await settingsReady
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('mentat.wake', async (input: any) => {
    await settingsReady
    lastPanelPing = Date.now()
    const mode = String(input?.mode || 'auto')
    if (!(WAKE_MODES as readonly string[]).includes(mode)) {
      throw new Error(`Invalid wake mode: ${mode}`)
    }
    const res = await runSafeWake(mode as WakeMode, Boolean(clockLockHolder))
    const snap = await buildSnapshot(true)
    if (res.action === 'check' && !deps.disableTimers && !disposed) {
      const followUp = setTimeout(() => {
        if (!disposed) void buildSnapshot(true).catch(logFailure('Follow-up snapshot failed'))
      }, 2000)
      followUp.unref?.()
    }
    return { ...res, snapshot: snap } as any
  })

  orca.panels.handle('supervisor.togglePause', async (input: any) => {
    lastPanelPing = Date.now()
    const kind = input?.kind === 'project' ? 'project' : input?.kind === 'agent' ? 'agent' : null
    const id = String(input?.id || '').trim()
    if (!kind || !id) throw new Error('Valid kind (project|agent) and id are required')
    if (kind === 'project') await refuseExcludedProject(slugProject(id))
    const clicked = kind === 'agent' && typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const wasPaused = kind === 'agent' && readPausedState(paths).agents.includes(id)
    const res = togglePausedItem(kind, id, paths, typeof input.paused === 'boolean' ? input.paused : undefined)
    // A pause that was there already keeps the sessions it was made for, and gets the clicked one.
    if (kind === 'project' || res.paused !== wasPaused || (res.paused && clicked)) {
      try {
        if (kind === 'project') noteProjectPause(paths.stateDir, id, res.paused)
        else noteAgentPause(paths.stateDir, id, res.paused, Object.values(latestSnapshot?.nodes ?? {}).filter((n) => n.kind === 'agent'), { sessionId: clicked, wasPaused })
      } catch (err: unknown) {
        logError('driver', `Whose pause this is could not be stored: ${errorMessage(err)}`)
      }
    }
    const snap = await buildSnapshot(true)
    // The session may have gone, or have become another one, since the page was drawn.
    const notListed = res.paused && clicked !== '' && listedNow !== null && !listedNow.has(clicked) && !listedNow.has(id)
    return { ...res, ...(notListed ? { notListed } : {}), snapshot: snap } as any
  })

  orca.panels.handle('supervisor.toggleClock', async (input: any) => {
    lastPanelPing = Date.now()
    const next = typeof input?.enabled === 'boolean' ? input.enabled : !settings.clockEnabled
    await orca.settings.set('clockEnabled', next)
    settings = { ...settings, clockEnabled: next }
    await syncClockLoop()
    return (await buildSnapshot(true)) as any
  })

  /** The owner's pick of the supervisor: its home, a project, or one session. Returns the setting as stored. */
  const pickSupervisorTarget = async (picked: string): Promise<string> => {
    const value = picked.trim()
    if (!isSupervisorTargetValue(value)) throw new Error('That is not a supervisor session choice.')
    const target = parseSupervisorTarget(value)
    if (target.kind === 'session') {
      const live = (await listAllTerminals(cli)).terminals.find((t) => t.handle === target.handle)
      if (!live?.connected) throw new Error(`Session ${target.handle} is not connected; pick another.`)
    }
    // The handle in use belongs to the previous pick: a session pick replaces it, anything else clears it for the next wake to set.
    const handle = target.kind === 'session' ? target.handle : ''
    settings = { ...settings, supervisorTarget: value, supervisorTerminal: handle }
    resolvedSupervisorHandle = handle
    supervisorKnown = handle !== ''
    persistedSupervisorHandle = handle
    await orca.storage.set('supervisor.target', value).catch(logFailure('Could not store the supervisor session choice'))
    await orca.settings.set('supervisorTarget', value).catch(logFailure('Could not save supervisorTarget'))
    await orca.settings.set('supervisorTerminal', handle).catch(logFailure('Could not save supervisorTerminal'))
    return value
  }

  // The pick in the Clock & Precheck card.
  orca.panels.handle('supervisor.setSupervisorTarget', async (input: any) => {
    lastPanelPing = Date.now()
    await pickSupervisorTarget(typeof input?.target === 'string' ? input.target : '')
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.setSelfReviewEvery', async (input: any) => {
    lastPanelPing = Date.now()
    const every = input?.every
    if (typeof every !== 'number' || !Number.isInteger(every) || every < 1 || every > MAX_SELF_REVIEW_EVERY_WAKES) {
      throw new Error(`Self-review interval must be a whole number of wakes between 1 and ${MAX_SELF_REVIEW_EVERY_WAKES}.`)
    }
    await orca.settings.set('selfReviewEveryWakes', every)
    settings = { ...settings, selfReviewEveryWakes: every }
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.setPromptVersion', async (input: any) => {
    await settingsReady
    lastPanelPing = Date.now()
    const version = String(input?.version || '')
    // `sha256` is what supervisor.reviewPromptVersion returned with the size and changes the owner confirmed.
    const switched = switchPromptVersion(version, String(input?.sha256 || ''), paths)
    await commitSupervisorHomeChanges(`chore: switch supervisor prompt to ${commitLabel(version)}`)
    const snap = await buildSnapshot(true)
    return (switched.note ? { ...snap, promptWarnings: [switched.note] } : snap) as any
  })

  // A proposal from the supervisor's self-review: its text, lint problems and a line diff against the active prompt.
  orca.panels.handle('supervisor.promptProposal', async (input: unknown) => {
    await settingsReady
    const { fileName } = inputRecord(input, 'supervisor.promptProposal')
    await loadSettings()
    // Read once: the text shown and its hash are of the same bytes. Approve sends the hash back.
    const bytes = readPromptProposalBytes(paths, fileName)
    const text = bytes.toString('utf8').trim()
    const active = resolveActivePrompt(paths)
    const limits = { maxChars: promptMaxChars(settings.promptMaxChars), activeChars: active.text.length }
    return {
      fileName: String(fileName),
      text,
      sha256: sha256Hex(bytes),
      activeVersion: active.version,
      problems: lintPromptText(text, limits).map((p) => p.message),
      ...boundedDiff(active.text, text)
    } as any
  })

  orca.panels.handle('supervisor.approvePromptProposal', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    // The size budget decides this: read it now, not from the last snapshot.
    await loadSettings()
    const { fileName, sha256 } = inputRecord(input, 'supervisor.approvePromptProposal')
    const res = approvePromptProposal(String(fileName ?? ''), String(sha256 ?? ''), paths, promptMaxChars(settings.promptMaxChars))
    if (res.cleanupError) logError('prompt-approval', res.cleanupError)
    await commitSupervisorHomeChanges(`chore: approve supervisor prompt proposal ${commitLabel(fileName)}`)
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.rejectPromptProposal', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { fileName } = inputRecord(input, 'supervisor.rejectPromptProposal')
    rejectPromptProposal(paths, fileName)
    await commitSupervisorHomeChanges(`chore: reject supervisor prompt proposal ${commitLabel(fileName)}`)
    return (await buildSnapshot(true)) as any
  })

  // What current.txt has now, with its hash and the changes from the approved text, for the owner to review.
  orca.panels.handle('supervisor.currentPrompt', async () => {
    await settingsReady
    return viewCurrentPrompt(paths) as any
  })

  // The owner approves what supervisor.currentPrompt showed; `sha256` binds the approval to that text.
  orca.panels.handle('supervisor.approveCurrentPrompt', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { sha256 } = inputRecord(input, 'supervisor.approveCurrentPrompt')
    const approvedLabel = approveCurrentPrompt(String(sha256 ?? ''), paths)
    await commitSupervisorHomeChanges(`chore: approve supervisor prompt ${commitLabel(approvedLabel)}`)
    return (await buildSnapshot(true)) as any
  })

  // Point current.txt back at the approved version; the approved record does not change.
  orca.panels.handle('supervisor.restoreCurrentPrompt', async () => {
    await settingsReady
    lastPanelPing = Date.now()
    const restored = restoreCurrentPrompt(paths)
    await commitSupervisorHomeChanges(`chore: restore current.txt to the approved supervisor prompt ${commitLabel(restored.version)}`)
    const snap = await buildSnapshot(true)
    return (restored.note ? { ...snap, promptWarnings: [restored.note] } : snap) as any
  })

  /** The version name of a prompt handler's input; never a path. */
  const promptVersionInput = (input: unknown, handler: string): string => {
    const { version } = inputRecord(input, handler)
    if (typeof version !== 'string' || !version.trim()) throw new Error(`${handler} needs a prompt version name`)
    return version
  }

  // View: the selected version opens in an Orca editor tab. Nothing typed there is used until Apply.
  orca.panels.handle('supervisor.openPromptVersion', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const opened = await openPromptVersionInOrca(promptVersionInput(input, 'supervisor.openPromptVersion'))
    return { ok: true, ...opened } as any
  })

  // New version: a copy of the approved prompt, stored but neither active nor approved, opened for editing.
  orca.panels.handle('supervisor.newPromptVersion', async () => {
    await settingsReady
    lastPanelPing = Date.now()
    const version = createDraftPromptVersion(paths)
    const snapshot = await buildSnapshot(true)
    try {
      await openPromptVersionInOrca(version)
    } catch (err: unknown) {
      // The version exists either way; the panel says it could not be opened.
      logError('prompt-open', err)
      return { snapshot, version, openError: errorMessage(err) } as any
    }
    return { snapshot, version } as any
  })

  // First press of Apply: the file as it is now (hash, size, changes from the approved prompt).
  // The second press sends the hash back, binding the approval to these bytes.
  orca.panels.handle('supervisor.reviewPromptVersion', async (input: unknown) => {
    await settingsReady
    const version = promptVersionInput(input, 'supervisor.reviewPromptVersion')
    await loadSettings()
    return reviewPromptVersion(version, paths, promptMaxChars(settings.promptMaxChars)) as any
  })

  // The owner briefing at the top of the Briefings tab (see src/briefing-runner.ts).
  orca.panels.handle('briefing.runNow', async () => {
    await settingsReady
    lastPanelPing = Date.now()
    await loadSettings()
    const res = await briefing.runNow('manual')
    return { message: res.message, snapshot: await buildSnapshot(true) } as any
  })

  // The whole process as the Review tab's form holds it. It is validated as a whole and stored only without any error,
  // and only while the stored process is still the one that form was drawn from.
  orca.panels.handle('review.saveProcess', async (input: unknown) => {
    lastPanelPing = Date.now()
    const { process: submitted, revision } = inputRecord(input, 'review.saveProcess')
    if (typeof revision !== 'string' || !revision) throw new Error('review.saveProcess needs the revision of the process the form was drawn from')
    writeReviewProcessFile(paths.stateDir, submitted, revision)
    return (await buildSnapshot(true)) as any
  })

  // The Agent plugins card. An agent tool is named by its id from the fixed list, never by a path or a command.
  orca.panels.handle('agentPlugins.install', async (input: unknown) => {
    lastPanelPing = Date.now()
    await agentPlugins.install(inputRecord(input, 'agentPlugins.install').agent)
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('agentPlugins.remove', async (input: unknown) => {
    lastPanelPing = Date.now()
    await agentPlugins.remove(inputRecord(input, 'agentPlugins.remove').agent)
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('agentPlugins.setAutoInstall', async (input: unknown) => {
    lastPanelPing = Date.now()
    const { enabled } = inputRecord(input, 'agentPlugins.setAutoInstall')
    if (typeof enabled !== 'boolean') throw new Error('agentPlugins.setAutoInstall needs enabled: true or false')
    await orca.settings.set('agentPluginsAutoInstall', enabled)
    settings = { ...settings, agentPluginsAutoInstall: enabled }
    // Switched on, the plugin goes in now and not only at the next start; switched off, the rows say what is there.
    if (agentPlugins.available) await agentPlugins.settingChanged()
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('briefing.setEveryHours', async (input: unknown) => {
    lastPanelPing = Date.now()
    const { hours } = inputRecord(input, 'briefing.setEveryHours')
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 0 || hours > MAX_BRIEFING_EVERY_HOURS) {
      throw new Error(`Briefing frequency must be 0 (off) or a whole number of hours up to ${MAX_BRIEFING_EVERY_HOURS}.`)
    }
    await orca.settings.set('briefingEveryHours', hours)
    settings = { ...settings, briefingEveryHours: hours }
    return (await buildSnapshot(true)) as any
  })

  // An earlier briefing with its thread; the id is a briefing name, never a path.
  orca.panels.handle('briefing.get', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { id } = inputRecord(input, 'briefing.get')
    return briefing.detail(String(id ?? '')) as any
  })

  orca.panels.handle('briefing.followUp', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { id, text } = inputRecord(input, 'briefing.followUp')
    const detail = await briefing.followUp(String(id ?? ''), typeof text === 'string' ? text : '')
    return { detail, snapshot: await buildSnapshot(true) } as any
  })

  // The owner's Send on a proposed task: the only way a task reaches the supervisor. `sha256` is
  // of the text the panel showed; the file is read again and refused if it no longer matches.
  orca.panels.handle('briefing.sendTask', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { briefingId, file, sha256 } = inputRecord(input, 'briefing.sendTask')
    if (typeof briefingId !== 'string' || typeof file !== 'string' || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error('briefing.sendTask needs a briefing id, an assignment file name and the sha256 of the task shown')
    }
    const detail = await briefing.sendTask(briefingId, file, sha256)
    return { detail, snapshot: await buildSnapshot(true) } as any
  })

  orca.panels.handle('briefing.dismissTask', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { briefingId, file } = inputRecord(input, 'briefing.dismissTask')
    if (typeof briefingId !== 'string' || typeof file !== 'string') throw new Error('briefing.dismissTask needs a briefing id and an assignment file name')
    const detail = briefing.dismissTask(briefingId, file)
    return { detail, snapshot: await buildSnapshot(true) } as any
  })

  // View opens the prompt in use (a read-only copy for the built-in default); Edit first creates
  // the owner's own file as a copy of the default. No path comes from the panel.
  orca.panels.handle('briefing.openPrompt', async (input: unknown) => {
    await settingsReady
    lastPanelPing = Date.now()
    const { edit } = inputRecord(input, 'briefing.openPrompt')
    const bp = briefingPaths(paths)
    const made = edit === true ? ensureOwnerBriefingPrompt(bp) : null
    const file = made || fs.existsSync(bp.promptFile) ? bp.promptFile : writeBuiltinBriefingCopy(bp)
    const created = Boolean(made?.created)
    try {
      const opened = await openPromptFileInOrca(file)
      return { ok: true, ...opened, readOnlyCopy: file === bp.builtinCopy, created } as any
    } catch (err: unknown) {
      throw new Error(`${created ? 'Created' : 'Found'} the briefing prompt, but could not open it: ${errorMessage(err)}`)
    }
  })

  orca.panels.handle('supervisor.briefingAction', async (input: any) => {
    lastPanelPing = Date.now()
    const cmd = String(input?.cmd || '')
    if (!['sent', 'answer', 'block', 'reported'].includes(cmd)) {
      throw new Error(`Invalid briefing command: ${cmd}`)
    }
    const project = String(input?.project || '')
    const detail = String(input?.detail || '')
    const ids = parseIds(input?.ids)
    const action = cmd === 'answer' ? normaliseAnswerAction(input?.action) : undefined
    const scope = typeof input?.scope === 'string' ? input.scope : undefined
    await refuseExcludedProject(project)
    if (action === 'close') await assertCloseWasOffered(project, ids)
    const res = await recordBriefingAction(
      {
        cmd: cmd as 'sent' | 'answer' | 'block' | 'reported',
        project,
        ids,
        detail,
        action,
        scope,
        excludedProjects: settings.excludedProjects,
        supervisorTerminal: resolvedSupervisorHandle || settings.supervisorTerminal
      },
      paths,
      cli
    )
    // Only reached once the ledger write succeeded (recordBriefingAction throws otherwise).
    const notes: string[] = res.message ? [res.message] : []
    let trackerErrors: string[] = []
    if (cmd === 'answer') {
      // `project` (6th argument) scopes tracker updates to this project's index rows.
      const tickets = await updateOpenProjectTicketsOnAnswer(ids, detail, paths, cli, action, project)
      if (tickets.updated.length > 0) notes.push(`Issues updated: ${tickets.updated.join(', ')}`)
      if (tickets.errors.length > 0) notes.push(`Ticket update failed: ${tickets.errors.join('; ')}`)
      trackerErrors = tickets.errors
    }
    const snap = await buildSnapshot(true)
    return { ...res, message: notes.join(' · '), trackerErrors, snapshot: snap } as any
  })

  orca.panels.handle('supervisor.refreshOpenProject', async () => {
    lastPanelPing = Date.now()
    if (opIndexInFlight) {
      throw new Error('Issue index refresh is already running')
    }
    opIndexInFlight = true
    try {
      const res = await refreshOpenProjectIndex(paths, cli)
      const message =
        res.errors.length > 0
          ? `Issues refreshed (${res.count} items); some sources failed: ${res.errors.join('; ')}`
          : `Issues refreshed (${res.count} items)`
      const snap = await buildSnapshot(true)
      return { ...res, message, snapshot: snap } as any
    } finally {
      opIndexInFlight = false
    }
  })

  /** Builds, records and writes one project's document; runs inside that project's generation chain. */
  const generateDocument = async (project: string): Promise<{ filePath: string; json: string; location: MentatLocation }> => {
    const snap = latestSnapshot ?? (await buildSnapshot(false))
    // Re-read briefing state from disk: the cached snapshot can predate the latest ledger answers.
    const brief = getBriefingStatuses(settings.excludedProjects, paths).find((b) => b.project === project)
    const ledgerEvents = readLedger(paths).filter((e) => e.project === project)

    const trackerIndex = readTrackerIndexSafe(paths)
    if (trackerIndex.error) orca.log(trackerIndex.error)
    const opIndex = trackerIndex.index as Record<string, any[]>

    const blockers = (brief?.activeBlockers || []).map((bid) => describeBlocker(bid, ledgerEvents, opIndex))

    const projNode = Object.values(snap.nodes).find((n) => n.kind === 'project' && slugProject(n.label) === project)
    const location = await locateMentat(project)
    // The map can group a worker under a coordinator from another project. The document
    // follows the owning project. A working child keeps an idle parent's workstream open.
    const projectAgents = projNode ? Object.values(snap.nodes)
      .filter(n => n.kind === 'agent' && (n.projectId ?? n.parentId) === projNode.id)
      .map((n): MindMapNode => {
        const lead = n.leadState ?? n.state
        return { ...n, state: n.runningSubagents && (lead === 'idle' || lead === 'done') ? 'working' : lead }
      }) : []
    const recentAgents = projectAgents.map(a => ({ label: a.label, state: a.state, branch: a.branch || null }))
    const termHandles = new Set(projectAgents.map(a => a.terminalHandle).filter(Boolean))
    const recentMessages = snap.messages
      .filter((m) => termHandles.has(m.from) || termHandles.has(m.to) || m.subject.toLowerCase().includes(project))
      .slice(0, 8)

    // Resolve task/reference IDs, commit hashes, section refs, and acronyms to plain-English explanations
    const taskDescriptions: Record<string, string> = {}
    const planPath = pathMod.join(paths.plansDir, `${project}.md`)
    const planLines = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8').split(/\r?\n/) : []
    const worktreeDir =
      projNode?.worktreePath ||
      projectAgents.find(a => a.host === 'local' && a.worktreePath)?.worktreePath ||
      ''
    const repoDir = location.repoDir || worktreeDir || pathMod.join(paths.home, 'Developer', project)

    const BUILTIN_TERMS: Record<string, string> = {
      'NO-GO': 'Stop / do not proceed: safety or verification gates have not been cleared.',
      etcd: 'Distributed key-value store used by Kubernetes for cluster state.',
      PXE: 'Preboot Execution Environment (network-boot provisioning for bare-metal servers).',
      PBS: 'Proxmox Backup Server (encrypted incremental VM/host backups).',
      CRDB: 'CockroachDB (distributed SQL database).',
      ET: 'Eastern Time (America/New_York timezone).',
      VM: 'Virtual Machine.',
      QA: 'Quality Assurance / verification testing.',
      UI: 'User Interface.',
      DB: 'Database.',
      WIP: 'Work in progress (active branch or pull request not yet ready to merge).',
      CI: 'Continuous Integration automated build and test checks.'
    }

    const idsToResolve = new Set<string>()
    const hexCommits = new Set<string>()
    const extractRefsFromText = (text: string) => {
      for (const m of text.matchAll(/\b(?:OP|WP)[ #:-]*(\d+(?:\/\d+)*)\b/gi)) {
        const prefix = m[0].slice(0, 2).toUpperCase()
        for (const num of m[1].split('/')) idsToResolve.add(`${prefix}${num}`)
      }
      for (const m of text.matchAll(/\bPR[ #:-]*(\d+)\b/gi)) idsToResolve.add(`PR${m[1]}`)
      for (const m of text.matchAll(/\b(?:G\d+|B\d+|T\d+|[A-Z]{2,}-[A-Z0-9-]+)\b/g)) idsToResolve.add(m[0])
      for (const m of text.matchAll(/\b([0-9a-f]{7,12})\b/gi)) {
        if (/[a-f]/i.test(m[1]) && /\d/.test(m[1])) hexCommits.add(m[1])
      }
      for (const term of Object.keys(BUILTIN_TERMS)) {
        if (new RegExp(`\\b${term}\\b`, 'i').test(text)) {
          taskDescriptions[term] = BUILTIN_TERMS[term]
        }
      }
      for (const m of text.matchAll(/§\s*(\d+)/g)) {
        taskDescriptions[`§${m[1]}`] = `Section ${m[1]} of the ${project} implementation plan.`
      }
    }

    for (const b of blockers) {
      idsToResolve.add(b.id)
      extractRefsFromText(b.detail)
    }
    for (const d of brief?.pendingDrafts || []) {
      idsToResolve.add(String(d.id))
      const tList = Array.isArray(d.tasks) ? d.tasks : String(d.tasks || '').split(/[,\s]+/)
      for (const t of tList) {
        const clean = t.trim()
        if (clean) idsToResolve.add(clean)
      }
      extractRefsFromText(`${d.evidence || ''} ${d.question || ''} ${d.recommendation || ''} ${d.impact || ''} ${d.parallel || ''}`)
    }
    for (const ev of ledgerEvents.slice(-8)) {
      extractRefsFromText(`${(ev.ids || []).join(' ')} ${ev.detail}`)
    }
    for (const m of recentMessages) extractRefsFromText(`${m.subject} ${m.body}`)
    for (const a of recentAgents) extractRefsFromText(a.label)

    const findPlanNote = (refId: string): string => {
      const numOnly = refId.replace(/^OP/i, '')
      const escaped = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const alt = /^\d+$/.test(numOnly) ? `(?:${escaped}|OP-?${numOnly})` : escaped
      const re = new RegExp(`(?:^|\\b|\\[|\\*|\\|\\s*)${alt}(?:\\b|\\]|\\*|:|\\s*·)`, 'i')
      const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
      if (hits.length === 0) return ''
      const best =
        hits.find((l) => l.trim().startsWith('|') && /hold|block|await|require|leave|verify|reopen/i.test(l)) ||
        hits.find((l) => /hold|block|await|require|leave|verify|reopen/i.test(l)) ||
        hits.find((l) => new RegExp(`\\b${alt}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i').test(l)) ||
        hits[0]
      const trimmed = best.trim()
      if (trimmed.startsWith('|')) {
        const cols = trimmed.split('|').map((c) => c.trim()).filter(Boolean)
        return cols.length > 0 ? cols[cols.length - 1] : trimmed
      }
      return trimmed.replace(/^[-*]\s+/, '')
    }

    for (const refId of idsToResolve) {
      const opMatch = refId.match(/^(?:OP|WP)[ #:-]*(\d+)$/i)
      if (opMatch && opIndex[opMatch[1]]) {
        const row = opIndex[opMatch[1]]
        const assignee = row[3] ? `, Assignee: ${row[3]}` : ''
        const planNote = findPlanNote(refId)
        taskDescriptions[refId] = `OpenProject ticket #${opMatch[1]}: "${row[1]}" (Status: ${row[2]}${assignee})${planNote ? ` — ${planNote}` : ''}`
        continue
      }
      const escaped = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`(?:^|\\b|\\[|\\*)${escaped}(?:\\b|\\]|\\*|:)`, 'i')
      const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
      if (hits.length > 0) {
        const best =
          hits.find((l) => new RegExp(`\\b${escaped}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i').test(l)) ||
          hits[0]
        taskDescriptions[refId] = best.replace(/^[\s#*-]+/, '').trim().slice(0, 360)
      } else {
        const dashNum = refId.match(/^[A-Z]+-(\d+)$/)?.[1]
        if (dashNum && opIndex[dashNum]) {
          const row = opIndex[dashNum]
          const assignee = row[3] ? `, Assignee: ${row[3]}` : ''
          taskDescriptions[refId] = `OpenProject ticket #${dashNum}: "${row[1]}" (Status: ${row[2]}${assignee})`
        } else if (refId.includes('-')) {
          const parts = refId.split('-').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean)
          const kwHit = parts.length
            ? planLines.find((line) => parts.every((p) => new RegExp(`\\b${p}\\b`, 'i').test(line)))
            : undefined
          if (kwHit) {
            taskDescriptions[refId] = kwHit.replace(/^[\s#*-]+/, '').trim().slice(0, 360)
          }
        }
      }
    }

    if (hexCommits.size > 0 && fs.existsSync(repoDir)) {
      const hashes = Array.from(hexCommits)
      await Promise.all(
        hashes.map(
          (hash) =>
            new Promise<void>((resolve) => {
              execFile(
                'git',
                ['-C', repoDir, 'log', '-1', '--format=%h: %s (%ar)', hash],
                { timeout: 1500, encoding: 'utf8' },
                (err, stdout) => {
                  const out = !err && stdout ? stdout.trim() : ''
                  taskDescriptions[hash] = out
                    ? `Git commit ${out}`
                    : `Short identifier ${hash} (agent session or commit reference).`
                  resolve()
                }
              )
            })
        )
      )
    }
    for (const hash of hexCommits) {
      if (!taskDescriptions[hash]) {
        taskDescriptions[hash] = `Short identifier ${hash} (agent session or commit reference).`
      }
    }

    // Owner briefs are written by the supervisor LLM (decisions/<project>.json).
    // Mentat shows them as written and only verifies their cited sources.
    const { drafts: allDrafts } = readDecisionDrafts(paths, project)
    const draftById = new Map(allDrafts.map((d) => [String(d.id), d]))

    // Agents the mind-map shows as blocked or waiting: owner items even without a ledger entry.
    const attentionNodes = projectAgents.filter(n => (n.state === 'blocked' || n.state === 'waiting') && n.terminalHandle)
    const agentMessages = await loadAgentMessages(attentionNodes, cli)
    const agentInputs = attentionNodes.map((n) => {
      const agent: AgentRef = {
        handle: String(n.terminalHandle),
        host: n.host || 'local',
        label: n.label,
        state: n.state === 'waiting' ? 'waiting' : 'blocked',
        message: agentMessages.get(n.id) ?? n.lastMessage ?? ''
      }
      const draft = draftForAgent(allDrafts, agent.handle)
      return { id: draft ? String(draft.id) : `agent-${agent.handle}`, kind: 'agent' as const, agent, draft, ledgerEvents }
    })
    const agentItemIds = new Set(agentInputs.map((a) => a.id))

    const viewInputs = [
      ...agentInputs,
      ...blockers.filter((b) => !agentItemIds.has(b.id)).map((b) => ({
        id: b.id,
        kind: 'blocker' as const,
        draft: draftById.get(b.id),
        blockDetail: b.detail,
        url: (b as { url?: string }).url,
        triageComment: (b as { triageComment?: string }).triageComment,
        ledgerEvents
      })),
      ...(brief?.pendingDrafts || [])
        .filter((d) => !blockers.some((b) => b.id === String(d.id)) && !agentItemIds.has(String(d.id)))
        .map((d) => ({ id: String(d.id), kind: 'decision' as const, draft: d, ledgerEvents }))
    ]

    const messages = await loadSourceMessages(
      [
        ...viewInputs.flatMap((v) => referencedMessageIds(v)),
        ...viewInputs.flatMap((v) => (Array.isArray(v.draft?.sources) ? v.draft.sources.map(String) : []))
      ],
      cli
    )
    const citedRefs = viewInputs.flatMap((v) => (Array.isArray(v.draft?.sources) ? v.draft.sources.map(String) : []))
    const sourceStatus = await verifySources(citedRefs, {
      messageExists: (id) => messages.has(id),
      commitExists: (sha) => gitCommitExists(repoDir, sha),
      fileExists: (p) => sourceFileExists(p, repoDir, paths.home),
      ticketExists: (ref) => {
        const num = ref.match(/^(?:OP|WP)[ #:-]*(\d+)$/i)?.[1]
        return Boolean((num && opIndex[num]) || opIndex[ref])
      }
    })
    // The verbatim request each item answers: the latest ledger note, the agent's own message, or the brief's question.
    const scopeOf = (v: (typeof viewInputs)[number]): string => {
      if (v.kind === 'agent') return v.agent.message
      // describeBlocker's placeholder for an item with no note is not a request.
      if (v.kind === 'blocker') return v.blockDetail === NO_LEDGER_DETAIL ? '' : (v.blockDetail ?? '')
      return String(v.draft?.question ?? '').trim() ? String(v.draft.question) : String(v.draft?.evidence ?? '')
    }
    const views: DocumentItem[] = viewInputs.map((v) => withScope(buildBlockerView({ ...v, messages, sourceStatus }), scopeOf(v)))
    const blockerViews = views.filter((v) => v.kind === 'blocker' || v.kind === 'agent')
    const decisionViews = views.filter((v) => v.kind === 'decision')

    // Build Roadmap (In-Flight & Backlog) from live agents + OpenProject index for this project
    const roadmapInFlight: Array<{ id: string; title: string; status: string; owner: string }> = []
    const roadmapBacklog: Array<{ id: string; title: string; status: string; owner: string }> = []

    for (const a of projectAgents) {
      if (a.state === 'working' || a.state === 'waiting' || a.state === 'blocked') {
        roadmapInFlight.push({
          id: a.branch || a.agentType || 'agent',
          title: a.label,
          status: a.state,
          owner: a.agentType || 'agent'
        })
      }
    }

    for (const [opId, row] of Object.entries(opIndex)) {
      const scope = String(row[0] || '')
      if (!opScopeMatchesProject(scope, project)) continue
      const title = String(row[1] || '')
      const status = String(row[2] || 'Backlog')
      const owner = String(row[3] || 'Unassigned')
      const lowerStatus = status.toLowerCase()
      if (/closed|done|rejected|resolved/.test(lowerStatus)) continue
      const entry = {
        id: /^\d+$/.test(opId) ? `OP${opId}` : opId,
        title,
        status,
        owner,
        url: typeof row[5] === 'string' ? row[5] : undefined
      }
      if (/progress|review|scheduled|active/.test(lowerStatus)) {
        roadmapInFlight.push(entry)
      } else {
        roadmapBacklog.push(entry)
      }
    }

    const workingAgents = recentAgents.filter((a) => a.state === 'working')
    const waitingAgents = recentAgents.filter((a) => a.state === 'waiting' || a.state === 'blocked')
    const completedAgents = recentAgents.filter((a) => a.state === 'done' || a.state === 'idle')
    const businessLines: string[] = []
    businessLines.push(
      `${project} currently has ${workingAgents.length} active workstream${workingAgents.length === 1 ? '' : 's'}, ` +
        `${waitingAgents.length} waiting for input, and ${completedAgents.length} completed session${completedAgents.length === 1 ? '' : 's'}.`
    )
    const withoutBrief = views.filter((v) => v.briefStatus !== 'complete').length
    businessLines.push(blockerCountLine(blockerViews.length, decisionViews.length))
    if (withoutBrief > 0) {
      businessLines.push(`${withoutBrief} of them still need${withoutBrief === 1 ? 's' : ''} a complete brief from the supervisor.`)
    }
    if (roadmapInFlight.length > 0) {
      const topInFlight = roadmapInFlight.slice(0, 3).map((r) => r.title.trim()).filter(Boolean)
      if (topInFlight.length > 0) {
        businessLines.push(`Active priorities underway: ${topInFlight.join('; ')}.`)
      }
    }
    // Titles come from the supervisor's briefs; items without one are named by id.
    const topBlocked = topBlockedLine(blockerViews.map((v) => v.title || v.id))
    if (topBlocked) businessLines.push(topBlocked)

    const openprojectUrl = safeOpenProjectUrl()

    const filePath = location.filePath
    if (location.repoDir && !ensureGitExcluded(location.repoDir)) {
      orca.log(`openBlockerEditor: ${location.repoDir} has no git directory; .mentat/ is not excluded from git`)
    }
    // Evidence for anything the previous briefing listed that this one no longer does.
    // Briefings written before they moved into the project checkout are read from the state folder.
    const legacyPath = pathMod.join(paths.briefingsDir, `${project}.mentat`)
    const prevPath = fs.existsSync(filePath) ? filePath : fs.existsSync(legacyPath) ? legacyPath : ''
    let resolvedSinceLastBriefing: ReturnType<typeof droppedSince> = []
    try {
      if (prevPath) {
        const prev = JSON.parse(fs.readFileSync(prevPath, 'utf8')) as MentatPayload
        resolvedSinceLastBriefing = droppedSince(
          prev,
          {
            blockerIds: new Set(blockerViews.map((v) => v.id)),
            decisionIds: new Set(decisionViews.map((v) => v.id))
          },
          ledgerEvents,
          computeBlockerState(ledgerEvents, opIndex, project),
          Date.now()
        )
      }
    } catch (err: unknown) {
      orca.log(`openBlockerEditor: previous ${project}.mentat unreadable, no resolved list: ${errorMessage(err)}`)
    }

    const payload = {
      project,
      hasPlan: brief?.hasPlan ?? false,
      openprojectUrl,
      projectSummary: businessLines,
      blockers: blockerViews,
      decisions: decisionViews,
      roadmap: {
        inFlight: roadmapInFlight,
        backlog: roadmapBacklog
      },
      taskDescriptions,
      recentAgents,
      recentMessages,
      recentLedger: ledgerEvents.slice(-8).reverse(),
      resolvedSinceLastBriefing,
      ...briefingAskSections(paths, project, brief?.pendingDrafts || []),
      reconciledAt: Date.now()
    }

    // Record what this document offers before it reaches disk, so no window exists in which the
    // new file is readable but the previous document's options are still the ones enforced.
    await recordIssued(project, offeredActions([...blockerViews, ...decisionViews]))
    return { filePath, json: writeDocumentAtomic(filePath, payload), location }
  }

  orca.panels.handle('supervisor.openBlockerEditor', async (input: any) => {
    lastPanelPing = Date.now()
    const project = slugProject(input?.project)
    if (!project) throw new Error('Project name is required')
    await refuseExcludedProject(project)
    // One generation per project at a time, so the stored record and the file come from one document.
    const { filePath, json, location } = await inGenerationChain(project, () => generateDocument(project))
    // Open in Orca's editor pane if requested (path must be relative to the target workspace)
    if (input?.open !== false) {
      if (!location.workspace || !location.relPath) {
        throw new Error(
          `Wrote ${filePath}, but no Orca workspace on this machine contains it: add ${project}'s repository to Orca to open its briefing.`
        )
      }
      await openEditorTab(location.workspace.id, location.relPath)
    }
    return { ok: true, path: filePath, data: JSON.parse(json) } as any
  })

  // Called by the .mentat editor whenever it loads a document: never show a stale briefing as current.
  orca.panels.handle('supervisor.reconcileBriefing', async (input: any) => {
    lastPanelPing = Date.now()
    const project = slugProject(input?.project)
    try {
      // Agents the latest snapshot shows as blocked or waiting; unknown (undefined) before the first snapshot.
      const blockedAgentHandles = latestSnapshot
        ? new Set(
            Object.values(latestSnapshot.nodes)
              .filter((n) => n.kind === 'agent' && ['blocked', 'waiting'].includes(n.leadState ?? n.state) && n.terminalHandle)
              .map((n) => String(n.terminalHandle))
          )
        : undefined
      const { filePath } = await locateMentat(project)
      const res = await reconcileMentatFile(project, paths, input?.payload, { blockedAgentHandles, filePath })
      return JSON.parse(JSON.stringify({ ok: true, changed: res.changed, written: res.written, data: res.data })) as any
    } catch (err: unknown) {
      const reason = errorMessage(err)
      logError('reconcile', `reconcileBriefing(${project}) failed: ${reason}`)
      return { ok: false, reason } as any
    }
  })

  orca.panels.handle('supervisor.openFile', async (input: any) => {
    await settingsReady
    lastPanelPing = Date.now()
    const rawTarget = String(input?.target || '').trim()
    const project = slugProject(input?.project)
    if (!rawTarget) throw new Error('Target path or URL is required')

    if (looksLikeUrl(rawTarget)) {
      const href = validateLinkUrl(rawTarget, allowedLinkHosts())
      await cli(['tab', 'create', '--url', href])
      return { ok: true, kind: 'url' }
    }

    if (rawTarget.split(/[\\/]/).includes('..')) throw new Error('Invalid relative path')
    const absPath = resolveRequestedPath(rawTarget, project)
    const snap = latestSnapshot ?? (await buildSnapshot(false))
    const workspaceRoots = snapshotWorkspaceRoots(snap)
    const roots = realAllowedRoots(
      [
        ...workspaceRoots.map((r) => r.root),
        paths.plansDir,
        paths.briefingsDir,
        pathMod.join(paths.home, 'reports'),
        paths.promptDir,
        // `project` can come from an untrusted .mentat file: only a project Mentat knows adds its folder.
        ...(project && knownProject(snap, project) ? [pathMod.join(paths.home, 'Developer', project)] : [])
      ],
      paths.home
    )
    const realPath = resolveContainedFile(absPath, roots)
    const workspaces = workspaceRoots.flatMap((r) => (r.workspaceId ? [{ workspaceId: r.workspaceId, root: r.root }] : []))
    const opened = await openPathInOrca(realPath, workspaces)
    return { ok: true, ...opened }
  })

  orca.panels.handle('supervisor.openWorkspace', async (input: any) => {
    lastPanelPing = Date.now()
    const host = typeof input?.host === 'string' && HOST_RE.test(input.host) ? input.host : 'local'
    const terminalHandle =
      typeof input?.terminalHandle === 'string' && HANDLE_RE.test(input.terminalHandle) ? input.terminalHandle : null
    const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId : null

    if (host === 'local') {
      if (terminalHandle) {
        // A CLI handle is often not a host terminalId, so "not focused" is expected here and only
        // reported if the `terminal switch` fallback fails as well.
        let focusError = ''
        try {
          const res = await orca.host.call('terminal.focus', { terminalId: terminalHandle })
          if (res?.focused) return { ok: true }
        } catch (err: unknown) {
          focusError = errorMessage(err)
        }
        try {
          await cli(['terminal', 'switch', '--terminal', terminalHandle, '--environment', host])
          return { ok: true }
        } catch (err: unknown) {
          const focusNote = focusError ? `; terminal.focus: ${focusError}` : ''
          orca.log(`openWorkspace terminal switch(${terminalHandle}) error: ${errorMessage(err)}${focusNote}`)
        }
      }
      if (workspaceId) {
        try {
          await orca.host.call('workspace.open', { workspaceId })
          return { ok: true }
        } catch (err: unknown) {
          orca.log(`openWorkspace workspace.open(${workspaceId}) error: ${errorMessage(err)}`)
        }
      }
      return { ok: false }
    }
    if (terminalHandle) {
      await cli(['terminal', 'switch', '--terminal', terminalHandle, '--environment', host])
      return { ok: true }
    }
    return { ok: false }
  })

  orca.panels.handle('supervisor.sendMail', async (input: any) => {
    lastPanelPing = Date.now()
    const to = String(input?.to || '')
    const type = String(input?.type || 'dispatch')
    const subject = String(input?.subject || 'Supervisor dispatch').slice(0, 140)
    const body = String(input?.body || '')
    const host = typeof input?.host === 'string' && HOST_RE.test(input.host) ? input.host : 'local'

    if (!HANDLE_RE.test(to)) throw new Error('Invalid recipient handle')
    if (!VALID_MAIL_TYPES.has(type)) throw new Error(`Invalid mail type: ${type}`)
    if (!body.trim()) throw new Error('Message body is required')

    const known = latestSnapshot ?? (await buildSnapshot(false))
    const from = resolvedSupervisorHandle
    if (!from) throw new Error(NO_SUPERVISOR_ERROR)

    // Verify recipient exists in current snapshot on the target host
    const knownHandles = new Set<string>([`local:${from}`])
    for (const n of Object.values(known.nodes)) {
      if (n.terminalHandle) knownHandles.add(`${n.host || 'local'}:${n.terminalHandle}`)
    }
    if (!knownHandles.has(`${host}:${to}`)) {
      throw new Error(`Unknown recipient handle on ${host}: ${to}`)
    }

    const args = [
      'orchestration',
      'send',
      ...(host !== 'local' ? ['--on', host] : ['--environment', 'local']),
      '--from',
      from,
      '--to',
      to,
      '--type',
      type,
      '--subject',
      subject,
      '--body-file',
      '-'
    ]
    const res = await cli(args, { stdin: body.trim() })
    const snap = await buildSnapshot(true)
    return { result: res, snapshot: snap } as any
  })

  const saveDriverMode = async (mode: DriverMode): Promise<void> => {
    await orca.settings.set('driverMode', mode)
    settings = { ...settings, driverMode: mode }
  }
  registerDriverHandlers({
    driver,
    handle: (name, handler) =>
      orca.panels.handle(name, async (input: any) => {
        lastPanelPing = Date.now()
        return (await handler(input)) as any
      }),
    ready: () => settingsReady,
    saveMode: saveDriverMode,
    snapshot: () => buildSnapshot(true),
    logError
  })

  // Events
  const onOrcaEvent = () => {
    if (disposed || deps.disableTimers) return
    if (eventDebounce) clearTimeout(eventDebounce)
    eventDebounce = setTimeout(() => {
      if (!disposed) void buildSnapshot(true).catch(logFailure('Event snapshot failed'))
    }, 1500)
    eventDebounce.unref?.()
  }
  orca.events.on('agent.status.changed', (payload: unknown) => {
    prompts.onStatus(payload)
    driver.onAgentStatusEvent(payload)
    onOrcaEvent()
  })
  orca.events.on('workspace.changed', onOrcaEvent)
  orca.events.on('workspace.created', onOrcaEvent)
  orca.events.on('workspace.removed', onOrcaEvent)

  /** Uses the settings as they are stored now. Never throws. */
  const takeUpSettings = async (): Promise<TakeUpProblems> => {
    try {
      const read = await readSettings()
      // syncClockLoop compares the settings with what actually runs, so it is called unconditionally.
      await syncClockLoop()
      const clock = disposed || deps.disableTimers || clockMatchesSettings() ? null : 'the clock does not run as it is set'
      driver.poke('the settings changed')
      void buildSnapshot(true).catch(logFailure('Settings snapshot failed'))
      return { ...read, clock }
    } catch (err: unknown) {
      logError('Settings change failed', err)
      return { settings: errorMessage(err), clock: null, prReview: null }
    }
  }
  /** Per setting, the work the newest change of it started. */
  const takeUps = new Map<string, Promise<TakeUpProblems>>()
  orca.settings.onDidChange((change) => {
    takeUps.set(String(change?.key ?? ''), takeUpSettings())
  })

  /** Changes a setting the way its own panel handler does, if it has one that does more than store it. Returns it as stored. */
  const changeSetting = async (key: string, value: SettingValue): Promise<SettingValue> => {
    if (key === 'supervisorTarget') return pickSupervisorTarget(String(value))
    if (key === 'driverMode') await changeDriverMode({ driver, saveMode: saveDriverMode }, value)
    else await orca.settings.set(key, value)
    return value
  }

  /** The part of a take-up's problems that is about this setting. */
  const problemFor = (key: string, problems: TakeUpProblems): string | null => {
    if (problems.settings !== null) return problems.settings
    if (key === 'clockEnabled' || key === 'intervalSeconds') return problems.clock
    return PR_REVIEW_SETTING_KEYS.includes(key) ? problems.prReview : null
  }

  // Settings from the command line: `orca plugin dev request <plugin-key> mentat.setSetting --data '{"key":…,"value":…}'`.
  const settingRequests = createSettingRequests({
    manifest: deps.settingsManifest === undefined ? manifestFile() : deps.settingsManifest,
    context: async () => {
      await settingsReady
      const stored: Record<string, unknown> = await readRawSettings()
      return { stored, settings, home: basePaths.home, promptDirProblem: (value) => judgePromptDirSetting(value).error }
    },
    // Orca tells the listener of the worker's own change before it answers the call, so the work is
    // under way by then; it is started here only when the listener heard nothing.
    store: async (key, value) => {
      takeUps.clear()
      const stored = await changeSetting(key, value)
      const all = await Promise.all(takeUps.size > 0 ? takeUps.values() : [takeUpSettings()])
      return { value: stored, problem: all.map((problems) => problemFor(key, problems)).find((problem) => problem !== null) ?? null }
    },
    readStored: readRawSettings,
    whySetBack: (key) => (key === 'clockEnabled' && !settings.clockEnabled ? clockRefusal : null),
    inForce: (key) => (Object.hasOwn(settings, key) ? settings[key as keyof PluginSettings] : undefined),
    log: (line) => orca.log(line),
    logError
  })
  const settingQueue = createSerialQueue()
  // Panels and the editor can call these as well, so both refuse any caller but the command line.
  orca.panels.handle('mentat.getSettings', async (_input: unknown, context: unknown) => (await settingRequests.get(context)) as any)
  orca.panels.handle('mentat.setSetting', async (input: unknown, context: unknown) => (await settingQueue(() => settingRequests.set(input, context))) as any)
  // The Settings tab. It reads and changes settings through the same judging as the command line, and answers only Mentat's own panel.
  orca.panels.handle('settings.view', async (_input: unknown, context: unknown) => {
    lastPanelPing = Date.now()
    return (await settingRequests.view(context)) as any
  })
  orca.panels.handle('settings.save', async (input: unknown, context: unknown) => {
    lastPanelPing = Date.now()
    const answer = await settingQueue(() => settingRequests.setFromPanel(input, context))
    return { answer, view: await settingRequests.view(context) } as any
  })

  // Retiring finished worker worktrees (docs/worktree-retire.md): dry run unless the request says apply; the command line only.
  orca.panels.handle('mentat.retireWorktrees', async (input: unknown, context: unknown) => (await retireWorktrees(input, context)) as any)
  // What a launcher calls after it made a worktree for a review; the record is what lets the retirement take it later.
  const recordReviewWorktree = createRecordService({ cli, paths: basePaths, logError })
  orca.panels.handle('mentat.recordReviewWorktree', async (input: unknown, context: unknown) => (await recordReviewWorktree(input, context)) as any)
  // The schedule: review worktrees only, behind a setting that is off by default; a timer of its own, never the clock's.
  if (!deps.disableTimers) {
    reviewRetireTimer = setInterval(() => {
      if (disposed || !settings.retireReviewEnabled) return
      void retireWorktrees
        .runScheduled(() => !disposed && settings.retireReviewEnabled === true)
        .then((res) => {
          if (res.retired > 0 || res.failures > 0) orca.log(`Review worktrees retired: ${res.retired}, failed: ${res.failures}`)
        })
        .catch(logFailure('Review worktree retirement failed'))
    }, REVIEW_RETIRE_INTERVAL_MS)
    reviewRetireTimer.unref?.()
  }

  orca.commands.register('show', async () => {
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
    } catch {
      // ignore in headless/test hosts
    }
    return 'Supervisor panel toggled.'
  })

  // Once, after the settings are read, without holding anything up. It never throws.
  if (homeIo && (deps.supervisorHome !== undefined || !deps.disableTimers)) {
    const settingsLoaded = deps.disableTimers ? loadSettings() : settingsReady
    void settingsLoaded.then(() => setUpSupervisorHome()).catch(logFailure('Supervisor home setup failed'))
  }

  // The same for the agent plugins: once, after the settings say whether to install.
  if (agentPlugins.available && (deps.agentPlugins !== undefined || !deps.disableTimers)) {
    const settingsLoaded = deps.disableTimers ? loadSettings() : settingsReady
    void settingsLoaded
      .then((read) => {
        // Unread settings would mean the default, which installs: an owner who switched it off must not get the plugin for that.
        if (read === false) return logError('agent-plugins', 'The settings could not be read, so the agent plugin is not installed or refreshed at this start.')
        // Disposed while the settings loaded: this worker installs nothing any more.
        if (disposed) return
        return agentPlugins.start()
      })
      .then(() => {
        if (!disposed && !deps.disableTimers) void buildSnapshot(true).catch(logFailure('Agent plugin snapshot failed'))
      })
      .catch(logFailure('Agent plugin start-up failed'))
  }

  if (!deps.disableTimers) {
    void settingsReady.then(async () => {
      await syncClockLoop()
      void buildSnapshot(false)
        .catch((err) => logError('snapshot', `Initial snapshot error: ${errorMessage(err)}`))
        // The first snapshot finds the supervisor, which the driver must know before it looks at any session.
        .then(() => {
          if (!disposed) driver.start()
        })
      scheduleRefresh()
    })
  }
}

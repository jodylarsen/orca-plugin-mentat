/**
 * Joins the session driver to the worker (docs/session-driver.md section 7): where each source the
 * driver reads really is, how a message goes out through Orca, and the panel's `driver.*` requests.
 *
 * Forge tokens are read when a request needs one and go nowhere else: not into a record, the
 * journal, the view, a log line or an error.
 */
import { readReviewProcessFile } from './pr-review-process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BRIEFING_LEDGER_KEY } from './briefing-runner'
import { coordinatorLinks, readPages, RUN_LIST_ARGS, WORKER_LIST_ARGS, type CoordinatorLinks } from './coordinator-links'
import { addressOf, holdFact, holdReason, collectRoleSources, createProtectedMemory, listSessions, ownStateOf, readOpenDrafts, readTextIfPresent, roleFact, sessionIdentity, terminalOf, type HoldSources, type HoldsRead, type RoleSources, type SessionLists } from './driver-facts'
import { createPrFactCache, reviewFactFor, type CachedPrLookup } from './driver-forge'
import { createForgeMeter, type ForgeMeter } from './driver-forge-reads'
import { nodeGitRunner } from './driver-git'
import { heldWithoutMemory, withHeldSessions, type HeldNow } from './driver-held-sessions'
import { collectHoldSources } from './driver-hold-sources'
import type { FactDeps } from './driver-pass-facts'
import type { NudgeRequest, NudgeSendResult } from './driver-pass-run'
import { canonicalPath, LOCAL_HOST } from './driver-place'
import { isRepoExcluded, readRepoNames } from './driver-project-names'
import { splitExclusions } from './driver-shared-names'
import { createDriverService, type DriverService, type OwnerResult } from './driver-service'
import { driverSettingsFrom, isDriverMode } from './driver-settings'
import { errorText } from './driver-scrub'
import { driverPaths, listRecords, writeJsonAtomic } from './driver-store'
import { openMerges } from './session-driver-merge'
import type { RetireFacts } from './worktree-retire'
import type { DriverMode } from './driver-types'
import { findSupervisor } from './driver-supervisor'
import { identityFileStore, supervisorIdentityFile } from './supervisor-identity-file'
import { runTestCommand } from './pr-lifecycle-test'
import { configProblems, PR_REVIEW_CONFIG_FILE, readPrReviewConfig, readTokenFile, type FetchFn, type PrReviewConfig } from './pr-review'
import type { PluginSettings } from './protocol'
import { parseSupervisorTarget } from './supervisor-target'
import { getBriefingStatuses, sendRefused, readPausedState, type CliRunner, type SupervisorPaths } from './supervisor-state'

/** Where `mentat-pr-review` writes its runs, inside the state folder. */
const REVIEW_RUNS_DIR = 'pr-review'
const MAX_DETAIL_CHARS = 200

export interface DriverWiringDeps {
  retirementProblem?: FactDeps['retirementProblem']
  retireNow?: FactDeps['retireNow']
  settings: () => PluginSettings
  paths: () => SupervisorPaths
  cli: CliRunner
  /** The supervisor's terminal as the last wake or snapshot found it; '' when there is none, null while that is not known. */
  supervisorHandle: () => string | null
  /** `orca.storage.get`. */
  readStored: (key: string) => Promise<unknown>
  notify: (title: string, body: string) => void
  logError: (source: string, err: unknown) => void
  onView: (changed: boolean) => void
  fetchFn?: FetchFn
  env?: Readonly<Record<string, string | undefined>>
}

// ---------------------------------------------------------------------------
// Who is who, and what holds a session back
// ---------------------------------------------------------------------------

/** Where the driver remembers which sessions have a role of their own, by session ID. */
export const protectedSessionsFile = (stateDir: string): string => path.join(driverPaths(stateDir).dir, 'protected-sessions.json')

/** Who has a role of its own among the sessions of `lists`, a complete listing. `onSupervisor` is told the terminal to send as. */
type RoleDeps = Pick<DriverWiringDeps, 'paths' | 'settings' | 'supervisorHandle' | 'cli' | 'readStored'> & Partial<Pick<DriverWiringDeps, 'logError'>>
export function readRoles(deps: RoleDeps, lists: SessionLists, onSupervisor: (sender: string, why?: string) => void = () => {}, preview = false): Promise<RoleSources> {
  const file = protectedSessionsFile(deps.paths().stateDir)
  const identityFile = supervisorIdentityFile(deps.paths().stateDir)
  // A preview writes nothing: the record of the picked session changes only in a pass that may act.
  const fileStore = identityFileStore(identityFile, (message) => deps.logError?.('driver', message))
  const identity = preview ? { read: fileStore.read, write: () => {} } : fileStore
  return collectRoleSources(
    {
      findSupervisor: async (listed, taken) => {
        const { supervisorTarget: target, supervisorTerminal: configured } = deps.settings()
        const found = await findSupervisor({ target, configured, resolved: deps.supervisorHandle(), home: deps.paths().supervisorHome, cli: deps.cli, identity }, listed, taken)
        onSupervisor('problem' in found ? '' : found.sender, 'problem' in found ? undefined : found.why)
        return found
      },
      readAskSessions: () => readTextIfPresent(deps.paths().askSessionsPath),
      readBriefingRecord: () => deps.readStored(BRIEFING_LEDGER_KEY),
      protectedMemory: createProtectedMemory({ read: () => readTextIfPresent(file), write: (text) => { if (!preview) writeJsonAtomic(file, JSON.parse(text)) }, now: Date.now })
    },
    lists
  )
}

/**
 * The roles, and the supervisor to send as. A picked project or session is the sender only as the last
 * reading of the roles found it for this very target; the supervisor home's session is the one the
 * worker resolved.
 */
export function createSupervisorWatch(deps: DriverWiringDeps): { roles: (lists: SessionLists) => Promise<RoleSources>; sender: () => string | null; why: () => string } {
  let last = { target: '', handle: '', why: '' }
  const targetNow = (): string => deps.settings().supervisorTarget ?? ''
  return {
    roles: (lists) => {
      const target = targetNow()
      return readRoles(deps, lists, (handle, why) => void (last = { target, handle, why: why ?? '' }))
    },
    sender: () => {
      if (parseSupervisorTarget(targetNow()).kind === 'home') return deps.supervisorHandle()
      return last.target === targetNow() ? last.handle : ''
    },
    /** Why the picked session was not found, or ''. */
    why: () => (last.target === targetNow() ? last.why : '')
  }
}

/** The list of projects names the files with owner questions: without it, questions that exist would go unseen. */
function checkProjectList(paths: SupervisorPaths): void {
  const text = readTextIfPresent(path.join(paths.plansDir, 'projects'))
  if (text !== null) {
    if (text.trim() !== '' && !text.split(/\s+/).some((p) => /^[a-z0-9-]+$/.test(p))) throw new Error('the project list names no project')
    return
  }
  const decisions = path.join(paths.plansDir, 'decisions')
  if (fs.existsSync(decisions) && fs.readdirSync(decisions).some((f) => f.endsWith('.json'))) throw new Error('there are owner questions, but the project list is missing')
}

/**
 * The CLI can run between driver passes or with the driver off. Inspect the live roles and pauses,
 * plus the driver's outstanding merge marks and exit receipts. A dry run writes no driver state.
 */
export async function retirementHolds(deps: RoleDeps): Promise<NonNullable<RetireFacts['sessionHolds']>> {
  const listing = await listSessions(deps.cli)
  if (!listing.ok) return { error: listing.reason }
  const sessions = listing.agents.flatMap((agent) => {
    const identity = sessionIdentity(agent, terminalOf(agent, listing.terminals), LOCAL_HOST)
    return identity ? [{ identity, agent }] : []
  })
  const [roles, links, repos] = await Promise.all([
    readRoles(deps, listing, undefined, true), readCoordinators(deps), readRepoNames(deps.cli, sessions.map((s) => s.identity.project))
  ])
  if (!repos.ok) return { error: repos.reason }
  const holds = readHolds(deps, { ...listing, coordinators: links }, repos.names, true)
  if ('error' in holds) return holds
  const { sources } = holds
  if (!links && (sources.pausedAgents.size || sources.pausedProjects.size)) return { error: 'pauses changed' }
  const paths = driverPaths(deps.paths().stateDir)
  const { records, errors } = listRecords(paths, null)
  if (errors.length) return { error: `unreadable driver record ${path.join(paths.sessionsDir, errorText(errors[0]).slice(0, 200))}. Restore it from a backup and retry.` }
  const occupied = new Set(sessions.map(({ identity }) => canonicalPath(identity.worktreePath)))
  const unacknowledged = new Set<string>()
  const exits = new Set<string>()
  const exitKey = (folder: string, branch: string, tip: string) => JSON.stringify([folder, branch, tip])
  for (const record of records) {
    const waiting = new Set(openMerges(record).map((m) => m.workKey))
    for (const work of [record.work, ...(record.pastWork ?? []).map((p) => p?.work)]) {
      if (work?.exitAskedTip) exits.add(exitKey(canonicalPath(work.worktreePath), work.branch, work.exitAskedTip))
      if (work && waiting.has(work.key)) unacknowledged.add(canonicalPath(work.worktreePath))
    }
  }
  return {
    sources,
    requested: (folder, branch, tip) => exits.has(exitKey(canonicalPath(folder), branch, tip)),
    sessionlessProblem: (worktree) => {
      const folder = canonicalPath(worktree)
      if (occupied.has(folder)) return 'a session is now listed in the worktree'
      return unacknowledged.has(folder) ? 'a merge awaits acknowledgement' : null
    },
    problem: (who, branch, tip, disconnected) => {
      const folder = canonicalPath(who.worktreePath)
      const own = records.find((r) => r.key === who.key)
      if ((own && openMerges(own).length) || unacknowledged.has(folder)) return 'a merge awaits acknowledgement'
      if (own?.intent || (!disconnected && own?.work?.branch === branch && own.work.exitAskedTip === tip)) return 'driver action pending or cleanup already requested'
      const current = sessions.filter((s) => s.identity.key === who.key)
      if (disconnected) {
        const terminal = terminalOf({ terminalHandle: who.handle }, listing.terminals)
        if (!terminal || typeof terminal !== 'object' || !('connected' in terminal) || terminal.connected !== false) return 'terminal disconnect cannot be verified'
      }
      if (!(disconnected && !current.length) && (current.length !== 1 || ownStateOf(current[0].agent) !== 'done')) return 'the cleanup session is no longer finished'
      const identity = current[0]?.identity ?? who
      const role = roleFact(identity, roles)
      if (role.supervisor || role.question || role.briefing || role.unknown) return 'a protected or unknown session role'
      if (sessions.some((s) => s.identity.key !== who.key && canonicalPath(s.identity.worktreePath) === folder)) return 'another session is in the worktree'
      if (identity.project !== who.project || addressOf(identity) !== addressOf(who) || who.paneKey !== identity.paneKey ||
          canonicalPath(identity.worktreePath) !== folder) return 'the cleanup session moved'
      return holdReason(holdFact(identity, sources))
    }
  }
}

/** The holds as they are stored now, each source by itself. `repoNames` as for `readHolds`. */
function readStoredHolds(deps: Pick<DriverWiringDeps, 'settings' | 'paths'>, repoNames?: readonly string[]): ReturnType<typeof collectHoldSources> {
  const paths = deps.paths()
  const repos = { repoNames, excludedProjects: deps.settings().excludedProjects }
  const excludedProjects = splitExclusions(repos).wide
  const excluded = (project: string): boolean => isRepoExcluded(project, repos)
  return collectHoldSources({
    readPaused: () => readPausedState(paths),
    excluded,
    readBriefingStatuses: () => {
      checkProjectList(paths)
      return getBriefingStatuses(excludedProjects, paths)
    },
    readOpenDrafts: () => readOpenDrafts(paths, excludedProjects)
  })
}

/** Whose workers there are, or null when Orca does not say. Not asked while nothing is paused: undefined. */
export async function readCoordinators({ paths, cli }: Pick<DriverWiringDeps, 'paths' | 'cli'>): Promise<CoordinatorLinks | null | undefined> {
  const paused = readPausedState(paths())
  if (!paused.error && paused.projects.length + paused.agents.length === 0) return undefined
  const read = (args: string[]): Promise<unknown> => cli(args).catch(() => null)
  const [runs, workers] = await Promise.all([readPages(read, RUN_LIST_ARGS, 'runs'), readPages(read, WORKER_LIST_ARGS, 'workers')])
  return runs.failed || workers.failed ? null : coordinatorLinks(runs.rows, workers.rows, new Set())
}

/** The stored holds as far as they can be read, for the mind map. */
export function holdsAsStored(deps: Pick<DriverWiringDeps, 'settings' | 'paths'>): HoldSources {
  const stored = readStoredHolds(deps)
  return 'error' in stored ? stored.read : stored.sources
}

/**
 * Every hold, bound to the sessions it is for. `lists`: a complete listing, from which holds learn that.
 * `repoNames`: of a group with one left, that one's questions are read, though its name is like an excluded one's.
 */
export function readHolds(deps: Pick<DriverWiringDeps, 'settings' | 'paths'>, lists?: SessionLists, repoNames?: readonly string[], preview = false): HoldsRead {
  const { stateDir } = deps.paths()
  const stored = readStoredHolds(deps, repoNames)
  const problem = 'error' in stored ? stored.error : undefined
  const found = 'error' in stored ? stored.read : stored.sources
  const notKnown = (error: string, { sources, whole }: HeldNow): HoldsRead => ({ error, remembered: sources, ...(whole ? {} : { partly: true as const }) })
  try {
    const held = withHeldSessions(stateDir, found, lists, preview)
    // A paused session may have workers nobody knows of: they are held too.
    if (lists?.coordinators === null) return notKnown(problem ?? 'whose workers the paused sessions have: Orca did not say', { ...held, whole: false })
    return problem === undefined ? { sources: held.sources } : notKnown(problem, held)
  } catch (err: unknown) {
    // Whose the holds are is not known, so nothing may be sent.
    return notKnown(problem ?? `the memory of held sessions: ${shortText(err)}`, heldWithoutMemory(stateDir, found))
  }
}

// ---------------------------------------------------------------------------
// Forges and the review tool
// ---------------------------------------------------------------------------

/** The `prReview*` settings as the worker last wrote them; null when there are none to read. */
function reviewConfig(stateDir: string): PrReviewConfig | null {
  try {
    return readPrReviewConfig(path.join(stateDir, PR_REVIEW_CONFIG_FILE)).config
  } catch {
    // Not written yet, or damaged: the forge and the review tool count as not set up, which is never "clean".
    return null
  }
}

/** The pull request reader. Its cache starts anew when the forge address or the token file changes. */
export function createForgeLookup(deps: Pick<DriverWiringDeps, 'paths' | 'env' | 'fetchFn'>, meter: ForgeMeter = createForgeMeter()): CachedPrLookup {
  const env = deps.env ?? process.env
  const fetchFn: FetchFn = deps.fetchFn ?? ((url, init) => fetch(url, init))
  const githubToken = (): string | null => env.GH_TOKEN || env.GITHUB_TOKEN || null
  let cached: { id: string; lookup: CachedPrLookup } | null = null
  return (...args) => {
    const { forgeApiUrl = '', tokenFile = '' } = reviewConfig(deps.paths().stateDir) ?? {}
    const id = JSON.stringify([forgeApiUrl, tokenFile])
    if (cached?.id !== id) {
      const gitea = { apiUrl: forgeApiUrl, token: () => (tokenFile ? readTokenFile(tokenFile) : null) }
      cached = { id, lookup: createPrFactCache({ fetchFn, githubToken, ...(forgeApiUrl ? { gitea } : {}), now: Date.now, meter }) }
    }
    return cached.lookup(...args)
  }
}

/** The folder with the review tool's runs, or null when the tool is not set up. */
export function reviewRunsDir(stateDir: string): string | null {
  const config = reviewConfig(stateDir)
  return config && configProblems(config).length === 0 ? path.join(stateDir, REVIEW_RUNS_DIR) : null
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * The supervisor's terminal handle means nothing on a paired host, which has no such terminal: a session there
 * can only answer this message. The same words end every message to a paired host's session.
 */
export const REPLY_HOW = "Reply with: orca orchestration reply --id <the ID in the header of this message> --body '<your answer>'. The supervisor is on another host, so a message sent to it by handle cannot arrive."

const withReplyHow = (body: string, host: string): string => (host === LOCAL_HOST ? body : `${body}\n\n${REPLY_HOW}`)

const NO_SENDER = 'there is no supervisor session to send the message as'

const shortText = (err: unknown): string => errorText(err).replace(/\s+/g, ' ').slice(0, MAX_DETAIL_CHARS)

const requestIdOf = (reply: unknown): string | undefined => {
  const { requestId, messageId } = (reply ?? {}) as { requestId?: unknown; messageId?: unknown }
  return [requestId, messageId].find((id): id is string => typeof id === 'string' && id !== '')
}

/**
 * Mails one message to a session, as the hand-out of owner questions does. `failed` means Orca
 * refused it. Everything else that is not a success is `unknown`: it may have arrived, so it counts
 * as sent and is not repeated.
 */
export async function sendDriverNudge(deps: Pick<DriverWiringDeps, 'cli' | 'supervisorHandle'>, request: NudgeRequest): Promise<NudgeSendResult> {
  const to = addressOf(request.identity)
  if (!to) return { result: 'failed', detail: 'the session has no address' }
  // Without --from, Orca takes the terminal Orca itself was started from as the sender.
  const from = deps.supervisorHandle()
  if (!from) return { result: 'failed', detail: NO_SENDER }
  // Never to the supervisor itself, whatever was read about the session before.
  if (request.identity.host === LOCAL_HOST && to === from) return { result: 'failed', detail: 'the session is the supervisor' }
  // A session of a paired host is mailed by this machine's Orca with `--on`; the handle is that host's own.
  const where = request.identity.host === LOCAL_HOST ? [] : ['--on', request.identity.host]
  const args = ['orchestration', 'send', '--environment', 'local', ...where, '--from', from, '--to', to, '--type', 'question', '--subject', request.subject, '--body-file', '-']
  try {
    const requestId = requestIdOf(await deps.cli(args, { stdin: withReplyHow(request.body, request.identity.host) }))
    return { result: 'sent', ...(requestId ? { requestId } : {}) }
  } catch (err: unknown) {
    const refused = sendRefused(err)
    return { result: refused ? 'failed' : 'unknown', detail: shortText(err) }
  }
}

/**
 * Mails what the driver raised to the supervisor session, as a dispatch from the supervisor to itself, the way the
 * briefing agent mails a task. The same outcomes as a nudge: `failed` when Orca refused, else `unknown`.
 */
export async function sendDriverNews(deps: Pick<DriverWiringDeps, 'cli' | 'supervisorHandle'>, mail: { subject: string; body: string }): Promise<NudgeSendResult> {
  let supervisor: string | null
  try {
    supervisor = deps.supervisorHandle()
  } catch (err: unknown) {
    // Nothing was sent, so the lines stay queued.
    return { result: 'failed', detail: shortText(err) }
  }
  if (!supervisor) return { result: 'failed', detail: NO_SENDER }
  try {
    const args = ['orchestration', 'send', '--environment', 'local', '--from', supervisor, '--to', supervisor, '--type', 'dispatch', '--subject', mail.subject, '--body-file', '-']
    const requestId = requestIdOf(await deps.cli(args, { stdin: mail.body }))
    return { result: 'sent', ...(requestId ? { requestId } : {}) }
  } catch (err: unknown) {
    return { result: sendRefused(err) ? 'failed' : 'unknown', detail: shortText(err) }
  }
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** The system says that the folder is not there. One that could not be looked at may still have work in it. */
export function isFolderGone(folder: string, stat: (folder: string) => unknown = fs.statSync): boolean {
  try {
    stat(folder)
    return false
  } catch (err: unknown) {
    return typeof err === 'object' && err !== null && 'code' in err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')
  }
}

/** The driver on this machine's Orca, git, forges and clock. It does nothing until `start`. */
export function setupDriver(deps: DriverWiringDeps): DriverService {
  const { stateDir } = deps.paths()
  const forgeMeter = createForgeMeter()
  const supervisor = createSupervisorWatch(deps)
  return createDriverService({
    paths: driverPaths(stateDir),
    settings: () => driverSettingsFrom(deps.settings(), deps.paths().home),
    now: Date.now,
    uptime: os.uptime,
    pid: process.pid,
    facts: {
      cli: deps.cli,
      git: nodeGitRunner,
      prLookup: createForgeLookup(deps, forgeMeter),
      forgeMeter,
      // The round cap of the owner's review process is also the number of whole-PR rounds a delta review needs before it.
      reviewLookup: (repo, number, head) => {
        const { process: reviewProcess } = readReviewProcessFile(stateDir)
        return reviewFactFor(reviewRunsDir(stateDir), repo, number, head, Date.now(), reviewProcess.wholeRoundCap, reviewProcess)
      },
      roles: supervisor.roles,
      coordinators: () => readCoordinators(deps),
      holds: (lists, repoNames) => readHolds(deps, lists, repoNames),
      retirementProblem: deps.retirementProblem,
      retireNow: deps.retireNow,
      worktreeExists: (worktreePath) => !isFolderGone(worktreePath),
      excluded: (project, repoNames) => isRepoExcluded(project, { repoNames, excludedProjects: deps.settings().excludedProjects })
    },
    sendNudge: (request) => sendDriverNudge({ cli: deps.cli, supervisorHandle: supervisor.sender }, request),
    sendNews: (mail) => sendDriverNews({ cli: deps.cli, supervisorHandle: supervisor.sender }, mail),
    senderProblem: () => (supervisor.sender() ? null : supervisor.why() ? `${NO_SENDER} (${supervisor.why()})` : NO_SENDER),
    worktreeExists: (worktreePath) => !isFolderGone(worktreePath),
    runCommand: runTestCommand,
    notify: deps.notify,
    requestKey: randomUUID,
    logError: deps.logError,
    onView: deps.onView,
    setTimer: (task, ms) => setTimeout(task, ms).unref(),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)
  })
}

// ---------------------------------------------------------------------------
// The panel's requests
// ---------------------------------------------------------------------------

export interface DriverHandlerDeps {
  driver: DriverService
  /** `orca.panels.handle`. */
  handle: (name: string, handler: (input: unknown) => Promise<unknown>) => void
  /** Settles when the settings are read. */
  ready: () => Promise<unknown>
  saveMode: (mode: DriverMode) => Promise<void>
  /** A fresh snapshot, which holds the driver's view. */
  snapshot: () => Promise<unknown>
  logError: (source: string, err: unknown) => void
}

function fieldsOf(input: unknown): Record<string, unknown> {
  if (input === null || input === undefined) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('The request must be an object.')
  return input as Record<string, unknown>
}

/** The panel shows a reply as success, so a refusal is thrown. */
function orThrow(result: OwnerResult | { ok: boolean; error?: string }): void {
  if (!result.ok) throw new Error(('error' in result && result.error) || 'The driver refused the request.')
}

/** The owner's change of the mode, whichever way it came: stored, written in the driver's journal, and looked at soon. */
export async function changeDriverMode({ driver, saveMode }: Pick<DriverHandlerDeps, 'driver' | 'saveMode'>, mode: unknown): Promise<void> {
  if (!isDriverMode(mode)) throw new Error('The driver mode must be off, observe or act.')
  await saveMode(mode)
  driver.modeChanged(mode)
  driver.poke('the mode changed')
}

/** Registers `driver.setMode`, `passNow`, `approvePolicy`, `setCriteria`, `accept`, `clearHold` and `acknowledgeMerge`. */
export function registerDriverHandlers(deps: DriverHandlerDeps): void {
  const { driver } = deps
  const add = (name: string, act: (fields: Record<string, unknown>) => Promise<void>): void =>
    deps.handle(`driver.${name}`, async (input) => {
      try {
        await deps.ready()
        await act(fieldsOf(input))
      } catch (err: unknown) {
        deps.logError('driver', err)
        throw err
      }
      return { snapshot: await deps.snapshot() }
    })
  add('setMode', ({ mode }) => changeDriverMode(deps, mode))
  add('passNow', async () => orThrow(await driver.passNow()))
  add('approvePolicy', async ({ sha256 }) => orThrow(await driver.approvePolicy(sha256)))
  add('setCriteria', async (request) => orThrow(await driver.setCriteria(request)))
  add('accept', async (request) => orThrow(await driver.accept(request)))
  add('clearHold', async (request) => orThrow(await driver.clearHold(request)))
  add('acknowledgeMerge', async (request) => orThrow(await driver.acknowledgeMerge(request)))
}

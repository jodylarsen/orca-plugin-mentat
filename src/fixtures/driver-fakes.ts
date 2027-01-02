/** Fakes for the session driver's tests: an Orca with sessions, worktrees with git answers, and the dependencies of one pass. */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { HoldSources, RoleSourceDeps, RoleSources } from '../driver-facts'
import { createForgeMeter } from '../driver-forge-reads'
import type { GitRunner } from '../driver-git'
import { createDriverMemory } from '../driver-pass-facts'
import type { DriverPassDeps, GateJobInFlight, GateRunRequest, NudgeRequest, NudgeSendResult } from '../driver-pass-run'
import type { PolicyState } from '../driver-policy-store'
import { isRepoExcluded } from '../driver-project-names'
import { driverSettingsFrom, DRIVER_SETTING_DEFAULTS, type DriverRuntimeSettings } from '../driver-settings'
import { driverPaths, readRecord } from '../driver-store'
import type { DriverRecord, PrFact, ProjectPolicy } from '../driver-types'
import type { PluginSettings } from '../protocol'
import type { CliRunner } from '../supervisor-state'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const T0 = Date.UTC(2026, 5, 1, 12)
export const TIP = 'a'.repeat(40)
export const BASE_SHA = 'b'.repeat(40)

export interface FakeTree {
  tip: string
  branch: string
  dirty: number
  untracked: number
  /** The branch of the same name on origin; with `ahead` null it is gone. */
  upstream: string | null
  ahead: number | null
  /** What the branch is set to track; `upstream` when left out. Null: it was pushed without `-u`. */
  tracks?: string | null
  aheadOfBase: number
  /** Null when git finds no merge base. */
  mergeBase: string | null
  merged: boolean
  origin: string
  /** One of the changed files is under a git filter: needs a `gitConfig` that defines `lfs`. */
  filtered?: boolean
  fails?: boolean
}

export interface FakeSession {
  /** `<tab>:<leaf>`, when it is not a pane of the session's own. */
  pane?: string
  id: string
  kind: 'terminal' | 'chat'
  worktree: string
  project: string
  state: string
  updatedAt: number
  title: string
  message: string
  connected: boolean
  waiting: boolean
  draft: string | null
  /** What the screen read gives: `screen`, or anything else when it could not be rendered. */
  screen: string
  host: string
  /** The terminal's handle; `term_<id>` unless a reconnect gave it another. */
  handle: string
}

export const tree = (over: Partial<FakeTree> = {}): FakeTree => ({
  tip: TIP,
  branch: 'feat-x',
  dirty: 0,
  untracked: 0,
  upstream: 'origin/feat-x',
  ahead: 0,
  aheadOfBase: 1,
  mergeBase: BASE_SHA,
  merged: false,
  origin: 'https://forge.example/owner/repo.git',
  ...over
})

export const session = (id: string, over: Partial<FakeSession> = {}): FakeSession => ({
  id,
  kind: 'terminal',
  worktree: `/work/${id}`,
  project: 'example',
  state: 'done',
  updatedAt: T0 - HOUR,
  title: `Session ${id}`,
  message: 'All done.',
  connected: true,
  waiting: false,
  draft: null,
  screen: 'screen',
  host: 'local',
  handle: `term_${id}`,
  ...over
})

export const pullRequest = (over: Partial<PrFact> = {}): PrFact => ({
  number: 7,
  url: 'https://forge.example/owner/repo/pulls/7',
  head: TIP,
  base: 'main',
  draft: false,
  merged: false,
  closed: false,
  mergeable: 'yes',
  ci: 'pending',
  ciFailing: [],
  ...over
})

export const EMPTY_POLICY: PolicyState = {
  config: { projects: {} },
  approvedSha256: '',
  view: { file: '/rules.json', found: false, sha256: '', approved: false, problems: [], projects: [] },
  changed: false
}

export const policyWith = (projects: Record<string, ProjectPolicy>): PolicyState => ({
  ...EMPTY_POLICY,
  config: { projects },
  approvedSha256: 'c'.repeat(64)
})

export function pluginSettings(over: Partial<PluginSettings> = {}): PluginSettings {
  return {
    supervisorTerminal: '',
    automationId: '',
    clockEnabled: false,
    intervalSeconds: 600,
    includePairedHosts: false,
    refreshSeconds: 15,
    excludedProjects: '',
    ...DRIVER_SETTING_DEFAULTS,
    ...over
  }
}

/** Acts in the project `example`, and asks for merges, which the driver does not do by default. */
export const actSettings = (over: Partial<PluginSettings> = {}): DriverRuntimeSettings =>
  driverSettingsFrom(pluginSettings({ driverMode: 'act', driverActProjects: 'example', driverNudgeMerge: true, ...over }), '/home/example')

/** Everything a test may change between passes, and what the driver did. */
export class FakeWorld {
  now = T0
  sessions: FakeSession[] = []
  trees = new Map<string, FakeTree>()
  pr: PrFact | 'none' | null = 'none'
  runtimeId: string | null = 'runtime-1'
  truncated = false
  /** More rows of `agent list`, as Orca gives them: a second row of a session, a session without an ID. */
  extraAgents: Array<Record<string, unknown>> = []
  extraTerminals: Array<Record<string, unknown>> = []
  waitsFail = false
  roles: RoleSources = { supervisorHandles: ['term_sup'], askSessions: [], briefingHandles: [], protectedSessions: new Map() }
  paused = new Set<string>()
  /** Sessions paused under the name of their terminal or pane. */
  pausedAgents = new Set<string>()
  /** Sessions a pause or a question is known to be for, by session ID. */
  heldSessions = { paused: new Set<string>(), asked: new Set<string>() }
  /** Terminals with an open owner question. */
  questions = new Set<string>()
  /** What `project list` and `worktree list` give. */
  projects: Array<Record<string, unknown>> = []
  worktrees: Array<Record<string, unknown>> = []
  /** The names `repo list` gives; null: Orca does not answer. */
  repos: string[] | null = ['example']
  holdError = ''
  policy: PolicyState = EMPTY_POLICY
  job: GateJobInFlight | null = null
  lockHeld = false
  stopReason: string | null = null
  /** Why no message can be sent as the supervisor. */
  noSender: string | null = null
  /** The settings from now on, when they changed during a pass. */
  settingsNow: DriverRuntimeSettings | null = null
  /** Called when a message goes out: a test can change the world before the next one. */
  onSend: (request: NudgeRequest) => void = () => {}
  sendResult: NudgeSendResult | Error = { result: 'sent', requestId: 'req-1' }
  /** What `agent read` gives, by session ID: an answer, or a failure. A session without one cannot be read. */
  conversations = new Map<string, unknown>()
  /** The sessions `agent read` was asked about. */
  readonly chatsAsked: string[] = []
  /** What `git config --list -z` prints, in every worktree. */
  gitConfig: () => string = () => ''
  /** Called with each CLI call before it is answered: a test can change the world half way. */
  onCli: (args: readonly string[], options?: { timeoutMs?: number }) => void = () => {}

  /** The paired hosts: what `environment list` gives, and what the Orca of each lists of its own sessions (it calls them `local`). `failing`: a call it cannot answer. */
  hosts: Array<{ id: string; name: string; sessions: FakeSession[]; failing?: string[]; scope?: { hostIds: string[]; omittedHostIds: string[] } }> = []

  readonly sent: NudgeRequest[] = []
  readonly started: GateRunRequest[] = []
  readonly notes: string[] = []
  /** The mails of news to the supervisor, and what sending them gives. */
  readonly mails: { subject: string; body: string }[] = []
  /** Refuses (as `failed`) every mail whose body this says true of; the mail is still counted in `mails`. */
  mailRefuses?: (body: string) => boolean
  mailResult: NudgeSendResult | Error = { result: 'sent', requestId: 'mail-1' }
  /** What went to the error log. */
  readonly logged: string[] = []
  /** The messages that count for the hour, by request key. */
  readonly delivered = new Map<string, number>()
  get nudgeTimes(): number[] {
    return [...this.delivered.values()]
  }
  readonly prAsked: string[] = []
  readonly gitCwds: string[] = []

  add(...list: Array<[FakeSession, FakeTree]>): void {
    for (const [s, t] of list) {
      this.sessions.push(s)
      this.trees.set(s.worktree, t)
    }
  }

  /** What an `orchestration` command answers. */
  orchestration: (args: readonly string[]) => unknown = () => ({ runs: [], workers: [] })

  /** A paired host's own Orca: its sessions are its `local` ones. */
  private hostCli(host: { sessions: FakeSession[]; failing?: string[]; scope?: { hostIds: string[]; omittedHostIds: string[] } }, call: string): unknown {
    if (host.failing?.includes(call)) throw new Error('the tunnel is down')
    if (call === 'agent list') return { agents: host.sessions.map((s) => ({ ...agentRow(s), hostId: 'local' })), truncated: false, hostScope: host.scope ?? { hostIds: ['local'], omittedHostIds: [] } }
    if (call === 'terminal list') return { terminals: host.sessions.filter((s) => s.kind === 'terminal').map(terminalRow), hostScope: host.scope ?? { hostIds: ['local'], omittedHostIds: [] } }
    if (call === 'worktree ps') return { worktrees: [{ agents: host.sessions.map((s) => ({ paneKey: paneKey(s), address: s.kind === 'chat' ? `orca_session_id:${s.id}` : s.handle, agentWait: s.waiting ? { source: 'prompt' } : null })) }], hostScope: host.scope ?? { hostIds: ['local'], omittedHostIds: [] } }
    throw new Error(`unexpected call on a paired host: ${call}`)
  }

  readonly cli: CliRunner = async (args, options) => {
    this.onCli(args, options)
    if (args[0] === 'orchestration') return this.orchestration(args) ?? {}
    const call = args.slice(0, 2).join(' ')
    const where = args[args.indexOf('--environment') + 1]
    const paired = this.hosts.find((h) => h.id === where || h.name === where)
    if (paired) return this.hostCli(paired, call)
    if (call === 'environment list') return { environments: [{ id: 'local', name: 'local' }, ...this.hosts.map(({ id, name }) => ({ id, name }))] }
    if (call === 'agent list') return { agents: [...this.sessions.map((s) => agentRow(s)), ...this.extraAgents], truncated: this.truncated }
    if (call === 'agent read') {
      const id = String(args[2]).replace(/^orca_session_id:/, '')
      this.chatsAsked.push(id)
      const answer = this.conversations.get(id) ?? new Error('no conversation')
      if (answer instanceof Error) throw answer
      return answer
    }
    if (call === 'terminal list') return { terminals: [...this.sessions.filter((s) => s.kind === 'terminal').map(terminalRow), ...this.extraTerminals] }
    if (call === 'worktree ps') {
      if (this.waitsFail) throw new Error('no answer')
      return { worktrees: [{ agents: this.sessions.map((s) => ({ paneKey: paneKey(s), address: s.kind === 'chat' ? `orca_session_id:${s.id}` : s.handle, agentWait: s.waiting ? { source: 'prompt' } : null })) }] }
    }
    if (call === 'project list') return { projects: this.projects }
    if (call === 'repo list' && this.repos) return { repos: this.repos.map((displayName) => ({ displayName })) }
    if (call === 'worktree list') return { worktrees: this.worktrees }
    if (args[0] === 'status') return this.runtimeId === null ? {} : { runtime: { runtimeId: this.runtimeId } }
    if (call === 'terminal read') {
      const s = this.sessions.find((x) => x.handle === args[args.indexOf('--terminal') + 1])
      return { terminal: { source: s?.screen, ...(s?.draft ? { draft: s.draft } : {}) } }
    }
    throw new Error(`unexpected call: ${call}`)
  }

  readonly git: GitRunner = async (cwd, given, opts) => {
    // What switches filters off stands before the command.
    const args = given.slice(given.findIndex((a, i) => a !== '-c' && given[i - 1] !== '-c'))
    this.gitCwds.push(cwd)
    const t = this.trees.get(cwd)
    if (!t || t.fails) return { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
    if (args[0] === 'config' && args.includes('--list')) return { code: 0, stdout: this.gitConfig(), stderr: '' }
    if (args.includes('check-attr')) return { code: 0, stdout: filterAnswer(t, opts?.input ?? ''), stderr: '' }
    return { stderr: '', ...gitAnswer(t, args.join(' ')) }
  }
}

/** What `agent read` gives of a chat that ended its turn with this message. */
export const conversation = (id: string, message: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  orcaSessionId: id,
  kind: 'chat',
  agent: 'claude',
  source: 'chat',
  entries: [{ kind: 'message', role: 'user', text: 'Please go on.' }, { kind: 'tool', name: 'Bash', state: 'completed' }, { kind: 'message', role: 'assistant', text: message }],
  limited: true,
  state: 'done',
  ...over
})

/** The start of a chat's message as `agent list` gives it. */
export const listed = (message: string): string => message.split(/\s+/).filter(Boolean).join(' ').slice(0, 200).trimEnd()

const paneKey = (s: FakeSession): string => s.pane ?? `tab-${s.id}:leaf-${s.id}`

export function agentRow(s: FakeSession): Record<string, unknown> {
  return {
    orcaSessionId: s.id,
    kind: s.kind,
    agent: 'claude',
    state: s.state,
    mainAgentState: s.state,
    worktreeId: `/repos/${s.project}::${s.worktree}`,
    repo: s.project,
    hostId: s.host,
    paneKey: paneKey(s),
    title: s.title,
    lastAssistantMessage: s.message,
    updatedAt: s.updatedAt,
    ...(s.kind === 'terminal' ? { terminalHandle: s.handle } : {})
  }
}

export function terminalRow(s: FakeSession): Record<string, unknown> {
  const [tabId, leafId] = paneKey(s).split(':')
  return {
    handle: s.handle, tabId, leafId, title: s.title, worktreePath: s.worktree, connected: s.connected, writable: s.connected,
    agentIdentity: 'claude', ptyId: 'pty-' + s.id, incarnationId: 'inc-' + s.id, orphaned: false, executionHostId: 'local', verdict: s.connected ? 'live' : 'exited'
  }
}

const tracksOf = (t: FakeTree): string | null => (t.tracks === undefined ? t.upstream : t.tracks)

function statusText(t: FakeTree): string {
  return [
    `# branch.oid ${t.tip}`,
    `# branch.head ${t.branch || '(detached)'}`,
    ...(tracksOf(t) ? [`# branch.upstream ${tracksOf(t)}`] : []),
    ...Array.from({ length: t.dirty }, (_, i) => `1 .M N... 100644 100644 100644 0 0 file${i}`),
    ...Array.from({ length: t.untracked }, (_, i) => `? new${i}`)
  ].map((line) => `${line}\0`).join('')
}

const filterAnswer = (t: FakeTree, paths: string): string => paths.split('\0').filter(Boolean).map((p) => `${p}\0filter\0${t.filtered ? 'lfs' : 'unspecified'}\0`).join('')

/** What git says about the branch of the same name on origin; null when the command is about something else. */
function remoteAnswer(t: FakeTree, command: string): { code: number; stdout: string } | null {
  const ref = `refs/remotes/${t.upstream}`
  if (!t.upstream || t.ahead === null) return null
  if (command === `show-ref --verify --quiet ${ref}`) return { code: 0, stdout: '' }
  if (command === `merge-base --is-ancestor ${t.tip} ${ref}`) return { code: t.ahead === 0 ? 0 : 1, stdout: '' }
  return command === `rev-list --count ${ref}..${t.tip}` ? { code: 0, stdout: `${t.ahead}\n` } : null
}

function gitAnswer(t: FakeTree, command: string): { code: number; stdout: string } {
  const ok = (stdout: string): { code: number; stdout: string } => ({ code: 0, stdout })
  const remote = remoteAnswer(t, command)
  if (remote) return remote
  if (command.startsWith('rev-parse --is-inside')) return ok('true\n\n/repo/.git/worktrees/x\n/repo/.git\n')
  if (command.startsWith('rev-parse')) return ok(`${t.tip}\n`)
  if (command.includes('--branch')) return ok(statusText(t))
  if (command.includes('status --porcelain')) return ok(t.dirty + t.untracked > 0 ? '1 .M N... 100644 100644 100644 0 0 file\0' : '')
  if (command.startsWith('config')) return t.origin ? ok(`${t.origin}\n`) : { code: 1, stdout: '' }
  if (command.startsWith('show-ref')) return { code: command.endsWith('refs/remotes/origin/main') ? 0 : 1, stdout: '' }
  if (command.startsWith('rev-list')) return ok(`${t.aheadOfBase}\n`)
  if (command.startsWith('merge-base --is-ancestor')) return { code: t.merged || t.aheadOfBase === 0 ? 0 : 1, stdout: '' }
  if (command.startsWith('merge-base')) return t.mergeBase === null ? { code: 1, stdout: '' } : ok(`${t.mergeBase}\n`)
  if (command.startsWith('for-each-ref')) return ok(tracksOf(t) ? `origin refs/remotes/${tracksOf(t)}\n` : ' \n')
  if (command.includes('ls-files')) return ok('')
  if (command.startsWith('log')) return ok(`${Math.floor((T0 - HOUR) / 1000)}\n`)
  return { code: 1, stdout: '' }
}

function holdSources(world: FakeWorld, excluded: HoldSources['excluded']): { sources: HoldSources } | { error: string } {
  if (world.holdError) return { error: world.holdError }
  return { sources: { pausedProjects: new Set(world.paused), pausedAgents: new Set(world.pausedAgents), excluded, openQuestionHandles: new Set(world.questions), heldSessions: { paused: new Set(world.heldSessions.paused), asked: new Set(world.heldSessions.asked) } } }
}

/** The dependencies of a pass over `world`, with its files under `dir`. */
export function passDeps(world: FakeWorld, dir: string, over: Partial<DriverPassDeps> = {}): DriverPassDeps {
  let requests = 0
  const settings = over.settings ?? actSettings()
  const isExcluded = (project: string, repoNames?: readonly string[]): boolean => isRepoExcluded(project, { repoNames, excludedProjects: (world.settingsNow ?? settings).excludedProjects })
  return {
    paths: driverPaths(dir),
    settings,
    settingsNow: () => world.settingsNow ?? settings,
    now: () => world.now,
    uptime: () => 30 * 24 * 3600,
    pid: 4242,
    cli: (args, options) => world.cli(args, options),
    git: (cwd, args, opts) => world.git(cwd, args, opts),
    prLookup: async (host, repo, branch) => {
      world.prAsked.push(`${host} ${repo} ${branch}`)
      return world.pr === null ? { pr: null, source: 'error', failure: 'unreachable' } : { pr: world.pr, source: 'ok' }
    },
    forgeMeter: createForgeMeter(),
    reviewLookup: () => ({ review: null, source: 'unconfigured' }),
    roles: async (lists) => ({ ...world.roles, ...(lists.ambiguous ? { ambiguousSessions: lists.ambiguous } : {}) }),
    holds: (_lists, repoNames) => holdSources(world, (project) => isExcluded(project, repoNames)),
    retirementProblem: async () => null,
    excluded: isExcluded,
    memory: createDriverMemory(),
    folderState: () => ({ problem: null, unsafe: false }),
    takeLock: () => (world.lockHeld ? { ok: false, reason: 'the lock is held' } : { ok: true, release: () => {} }),
    readPolicy: () => world.policy,
    worktreeExists: (p) => world.trees.has(p),
    sendNudge: async (request) => {
      world.sent.push(request)
      world.onSend(request)
      if (world.noSender) return { result: 'failed', detail: world.noSender }
      if (world.sendResult instanceof Error) throw world.sendResult
      return world.sendResult
    },
    deliveries: {
      times: () => world.nudgeTimes,
      note: ({ id, at }) => void world.delivered.set(id, at),
      settle: (id, result) => void (result === 'failed' && world.delivered.delete(id))
    },
    gateJob: () => world.job,
    gatesGivenUp: () => null,
    startGateRun: (request) => {
      if (world.job) return false
      world.started.push(request)
      world.job = request
      return true
    },
    senderProblem: () => world.noSender,
    notify: (_title, body) => void world.notes.push(body),
    sendNews: async (mail) => {
      world.mails.push(mail)
      if (world.mailResult instanceof Error) throw world.mailResult
      if (world.mailRefuses?.(mail.body)) return { result: 'failed', detail: 'refused' }
      return world.mailResult
    },
    logError: (_source, message) => void world.logged.push(message),
    mayAct: () => world.stopReason,
    requestKey: () => `key-${++requests}`,
    ...over
  }
}

/** A supervisor with these handles, wherever it runs. */
export const supervisorIs = (...handles: string[]): RoleSourceDeps['findSupervisor'] => async () => ({ handles, sessionsThere: new Set<string>(), sender: handles[0] ?? '' })

export function recordOf(dir: string, id: string): DriverRecord {
  const { record } = readRecord(driverPaths(dir), `local:${id}`, T0)
  if (!record) throw new Error(`no record of ${id}`)
  return record
}

export function recordFiles(dir: string): Map<string, string> {
  const { sessionsDir } = driverPaths(dir)
  if (!fs.existsSync(sessionsDir)) return new Map()
  return new Map(fs.readdirSync(sessionsDir).map((name) => [name, fs.readFileSync(path.join(sessionsDir, name), 'utf8')]))
}

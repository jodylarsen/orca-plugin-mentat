import type { AgentPluginsView } from './agent-plugins-view'
import type { DriverMode, DriverView } from './driver-types'
import type { LiveCommitView } from './live-commit'
import type { SupervisorTargetProject } from './supervisor-target'
export type AgentState = 'working' | 'waiting' | 'blocked' | 'done' | 'idle' | 'error' | 'unknown'

export type MindMapNodeKind = 'root' | 'supervisor' | 'project' | 'run' | 'agent'

export interface MindMapNode {
  /** Stable ID of a paired host for pauses, independent of its display name. */
  holdHost?: string
  id: string
  parentId: string | null
  /** Display counts only. A session can be working solely because its subagents are. */
  runningSubagents?: number
  leadState?: AgentState
  kind: MindMapNodeKind
  label: string
  subtitle: string
  state: AgentState
  host: string
  agentType?: string
  workspaceId?: string
  workspaceName?: string
  worktreePath?: string
  branch?: string
  terminalHandle?: string
  paneKey?: string
  sessionId?: string
  role?: string
  lastMessage?: string
  updatedAt?: number
  badge?: string
  paused?: boolean
  /** Session nodes only. It is paused with its project or with the session that coordinates it, so its own button does nothing. */
  pausedBy?: 'project' | 'coordinator'
  /** Session nodes only. The stored pause its button lifts, or the name a new pause gets, when that is not its present terminal handle (or node ID). */
  pauseKey?: string
  /**
   * Project nodes only. The project is listed in the `excludedProjects` setting: it is shown so the
   * owner can see it exists, but it is not supervised, has no agent nodes and offers no actions.
   */
  excluded?: boolean
  /**
   * Project nodes only. Every copy of the project is hidden from Orca's sidebar (`orca repo hide`).
   * Its agents keep running and are still collected; the Agents tab leaves the project out while
   * Show Active is on.
   */
  hiddenInOrca?: boolean
  /**
   * Session nodes only. The id of the project node the session belongs to. `parentId` is not that:
   * a worker is nested under its coordinator, which may belong to another project. The Agents tab
   * decides by this whether Show Active leaves the session out.
   */
  projectId?: string
  /**
   * Session nodes only. When Mentat first saw the session in its current state: the time of the
   * change when `previousState` is set, otherwise the first time this worker saw the session.
   */
  stateSince?: number
  /** Session nodes only. The state before the current one, once Mentat has seen it change. */
  previousState?: AgentState
  metrics?: {
    openDrafts?: number
    blockers?: number
    messages?: number
    workingChildren?: number
    waitingChildren?: number
    doneChildren?: number
    totalChildren?: number
  }
  childrenIds: string[]
}

/** A state machine as the panel draws it. Plain JSON. */
export interface StateMachineView {
  id: string
  title: string
  /** One sentence shown under the diagram. */
  note?: string
  initial: string | null
  /** `from` value of a transition that can start in every other state. */
  anyState: string
  states: Array<{ id: string; label: string; meaning: string; enterWhen: string }>
  transitions: Array<{ from: string; to: string; label: string }>
}

export interface RelationshipEdge {
  id: string
  fromId: string
  toId: string
  kind: 'dispatch' | 'mail' | 'blocker' | 'gate'
  label: string
  count: number
  active: boolean
  lastAt?: number
  subject?: string
}

export interface DecisionOption {
  label: string
  pros?: string
  cons?: string
  action?: 'close'
  recommended?: boolean
}

/**
 * Owner brief, written by the supervisor LLM into decisions/<project>.json.
 * The first eight fields are the original decision-draft schema; the rest are
 * the brief fields required by the supervisor prompt's brief rules.
 */
export interface DecisionDraft {
  id: string
  tasks: string | string[]
  evidence: string
  question: string
  options: Array<string | DecisionOption> | Record<string, unknown>
  recommendation: string
  impact: string
  parallel: string
  title?: string
  summary?: string
  context?: string
  waiting_on?: string
  since?: string
  sources?: string[]
  verified_at?: string
  /** Terminal handle of the agent that raised the item, when an agent reported the blocker. */
  terminal?: string
}

export interface LedgerEvent {
  kind: 'sent' | 'answer' | 'block' | 'reported'
  project: string
  ids: string[]
  detail: string
  at: number // epoch ms
  /** Explicit owner action for an answer (e.g. proceed, close, hold, custom); only present when provided. */
  action?: string
  /** Full, verbatim text of the decision being answered; only present when provided. */
  scope?: string
}

export interface ProjectBriefingStatus {
  project: string
  hasPlan: boolean
  cooldownUntil: number
  eligible: boolean
  pendingDrafts: DecisionDraft[]
  unreportedAudits: string[]
  activeBlockers: string[]
  recentEvents: LedgerEvent[]
  error?: string
}

export interface CoverageRow {
  project: string
  identity: string
  hosts: string[]
  status: 'working' | 'likely approval wait' | 'idle' | 'unknown'
  working: number
  waiting: number
  idle: number
  unknown: number
  duplicate: boolean
  excluded: boolean
}

export interface UnmappedAgent {
  host: string
  session: string | null
  repo: string | null
  repoId: string | null
  state: string
}

export interface PlanCoverageSummary {
  awaitingPlans: string[]
  totalOpenProject: number
  mappedOpenProject: number
  unmappedByScope: Record<string, string[]>
  crossProjectRefs: Record<string, string[]>
  error?: string
}

/** `current.txt` does not match the prompt the owner approved; Mentat is not using what it found. */
export interface UnapprovedPrompt {
  /** File `current.txt` resolves to now, or `(none)` / `(unreadable)`. */
  found: string
  /** The approved file name, the built-in label, or `(none)` / `(unknown)`. */
  approved: string
  /** Where the text in use comes from: `approved file`, `approved copy`, `built-in default` or `current.txt`. */
  using: string
  /** The whole warning in plain words, for the panel and the error log. */
  message: string
  /**
   * What the panel may offer: `review` (show what current.txt has now, to approve it) and
   * `restore` (point current.txt back at the approved version, which still holds the approved text).
   */
  remedies?: Array<'review' | 'restore'>
}

/** A prompt the supervisor's self-review proposed, waiting for the owner to approve or reject it. */
export interface PromptProposalSummary {
  fileName: string
  chars: number
  activeChars: number
  /** `chars - activeChars`. */
  delta: number
  /** Why it cannot be approved as it is; empty when it can. */
  problems: string[]
  modifiedAt: number
}

/** One line of a line diff: kept (' '), removed ('-') or added ('+'). */
export interface PromptDiffLine {
  op: ' ' | '-' | '+'
  text: string
}

/** One line of the wake log (`wakes.jsonl`): what one wake or forced action did. */
export interface WakeLogEntry {
  /** Which commit the worker ran at this wake, and whether its folder or main has moved on (`liveCommitView().text`). */
  code?: string
  /** ISO time of the wake. */
  at: string
  /** `auto` is a wake; the others were forced. */
  mode: 'auto' | 'check' | 'self-review' | 'compact'
  /** What was sent, `skipped` for nothing, or `error` when the wake failed. */
  action: 'check' | 'self-review' | 'compact' | 'skipped' | 'error'
  message: string
  warning?: true
  /** The check sent. */
  cycle?: number
  /** True when that check was an open one sent again. */
  resend?: true
  /** `unknown`: the wake ended before it looked at the supervisor. */
  supervisor: 'idle' | 'busy' | 'offline' | 'unknown'
  /** The check counters after the wake; null when a counter could not be read. */
  completed: number | null
  requested: number | null
}

export interface ClockStatus {
  completed: number
  requested: number
  /** Wakes counted so far. */
  wakes: number
  /** The self-review interval in wakes, as the next wake will use it. */
  selfReviewEveryWakes: number
  /** Wakes left until the next self-review is due (0: due at the next idle wake). */
  wakesUntilSelfReview: number
  /** True from a self-review until the /compact that follows it. */
  compactPending: boolean
  /** True when no check has completed since the last self-review, so the next one waits for one. */
  selfReviewWaitsForCheck: boolean
  /** The last wakes from the wake log, oldest first. */
  lastWakes?: WakeLogEntry[]
  intervalSeconds: number
  builtInClockRunning: boolean
  externalLockActive: boolean
  activeSupervisors: string[]
  supervisorTerminal: string
  terminalConnected: boolean
  terminalWritable: boolean
  supervisorAgentState: string
  activePromptVersion: string
  /** File name of the active version when it is a stored one; the label alone can name two files. */
  activePromptFile?: string
  activePromptText: string
  /** Length of the active prompt text, which the size rule for a new version compares against. */
  activePromptChars?: number
  /** Size budget for a new prompt version (the `promptMaxChars` setting). */
  promptMaxChars?: number
  /** Set while `current.txt` is not the prompt the owner approved. */
  unapprovedPrompt?: UnapprovedPrompt
  /** Proposals from the supervisor's self-review that the owner has not approved or rejected yet. */
  promptProposals?: PromptProposalSummary[]
  /** The owner's pick for the wake session: '', `project:<id>` or `session:<handle>` (see supervisor-target.ts). */
  supervisorTarget?: string
  /** Every local project, alphabetical, with its connected sessions: the contents of the session picker. */
  supervisorTargets?: SupervisorTargetProject[]
  promptVersions: Array<{ name: string; label: string; text: string }>
  lastWakeAt: number | null
  lastWakeMessage: string
  automationEnabled: boolean
  automationLastRunAt: number | null
  /** Set when a counter or other clock state file is unreadable or corrupt. */
  stateError?: string
  checkRunning?: boolean
}

export interface OrchestrationMessageSummary {
  id: string
  from: string
  to: string
  type: string
  subject: string
  body: string
  at: number
  runId?: string
}

export interface HourlySummary {
  lastHour: {
    activeAgents: number
    completedAgents: number
    messageCount: number
    ledgerEvents: number
    highlights: string[]
  }
  nextHour: {
    inFlightCount: number
    eligibleBriefings: number
    pendingDecisions: number
    activeBlockers: number
    uncoveredProjects: string[]
    highlights: string[]
  }
}

export interface TicketItem {
  id: string
  project: string
  rawScope: string
  title: string
  status: string
  owner: string
  updatedAt?: string | null
  url?: string | null
  source: 'openproject' | 'jira' | 'linear' | 'other'
}

export interface SupervisorSnapshot {
  generatedAt: number
  hosts: string[]
  nodes: Record<string, MindMapNode>
  rootId: string
  relationships: RelationshipEdge[]
  unlinkedMessageCount: number
  messages: OrchestrationMessageSummary[]
  clock: ClockStatus
  /** Which commit the running worker was loaded from, against its folder and origin/main (`src/live-commit.ts`). */
  liveCommit: LiveCommitView
  paused: {
    projects: string[]
    agents: string[]
    /** The stored pauses could not be read: what is paused is not known. */
    error?: string
  }
  /** Stored pauses of sessions no node shows: the owner lifts them by `id`. `gone`: Orca no longer lists the session. Absent when there are none. */
  unseenPauses?: Array<{ id: string; label: string; gone: boolean }>
  briefings: ProjectBriefingStatus[]
  hourlySummary: HourlySummary
  coverage: CoverageRow[]
  unmappedAgents: UnmappedAgent[]
  ignoredFolderAgents: number
  planCoverage: PlanCoverageSummary
  latestReview: string
  /** Only in the reply to `supervisor.setPromptVersion`: lint problems the owner's pasted prompt was applied despite. */
  promptWarnings?: string[]
  tickets?: TicketItem[]
  /** States and transitions of a session's status, for the session state diagram. */
  sessionStateMachine?: StateMachineView
  /** The review process, for the Review tab. */
  review?: ReviewProcessView
  /** The Mentat plugin in each agent tool, for the Review tab's Agent plugins card. */
  agentPlugins?: AgentPluginsView
  /** The owner briefing shown at the top of the Briefings tab. */
  ownerBriefing?: OwnerBriefingView
  /** The session driver, for the Driver tab. Absent until the driver has reported. */
  driver?: DriverView
  /** States and transitions of a session's work (`workStateMachineView()`): the Driver tab's labels and diagram. */
  workStateMachine?: StateMachineView
  summary: {
    totalAgents: number
    missingSubagentHosts?: string[]
    runningSubagents?: number
    /** The same counts for each host (this machine first), present when agents of a paired host are listed. */
    byHost?: Array<{ host: string; totalAgents: number; working: number; waiting: number; idle: number; errors: number; runningSubagents: number }>
    working: number
    waiting: number
    idle: number
    errors: number
    projectsCovered: number
    projectsTotal: number
    pendingDecisions: number
    activeBlockers: number
  }
  errors: string[]
}

export interface PluginSettings {
  supervisorTerminal: string
  automationId: string
  clockEnabled: boolean
  intervalSeconds: number
  /** Wakes between supervisor self-reviews (1-10000, default 50). */
  selfReviewEveryWakes?: number
  /** Minutes a check may stay open before it is sent again (5-1440, default 30). */
  checkTimeoutMinutes?: number
  /** Minutes the supervisor may be busy at every wake before the owner is warned (10-1440, default 60). */
  supervisorBusyWarnMinutes?: number
  /** Whether Mentat retires finished review worktrees by itself, every hour (off by default). */
  retireReviewEnabled?: boolean
  /** Hours a review worktree must be unchanged before it is retired (1-720, default 24). */
  retireReviewQuietHours?: number
  includePairedHosts: boolean
  refreshSeconds: number
  excludedProjects: string
  /** Which session the wakes use: '' (supervisor home), `project:<id>` or `session:<handle>`. */
  supervisorTarget?: string
  /** Comma-separated extra hosts (`host` or `host:port`) `supervisor.openFile` may open links to. */
  allowedLinkHosts?: string
  /** Hold non-urgent owner questions for batches inside a local-time window (default true). */
  askDigestEnabled?: boolean
  /** Local time ("HH:MM") of the first ask batch of the day (default "07:30"). */
  askDigestStart?: string
  /** Local time ("HH:MM") of the last ask batch of the day (default "22:30"). */
  askDigestEnd?: string
  /** Minutes between ask batches (15-720, default 60). */
  askDigestIntervalMinutes?: number
  /** Add the ask policy to custom prompt versions that lack it (default true). */
  askPolicyForCustomPrompts?: boolean
  /** Size budget, in characters, for a new supervisor prompt version (1000-200000, default 16384). */
  promptMaxChars?: number
  /** Hours between scheduled briefing runs (1-168); 0, the default, is off. */
  briefingEveryHours?: number
  /** Folder of the supervisor prompt files: absolute, or starting with `~/`; empty is `<home>/prompts/orca-supervisor`. */
  supervisorPromptDir?: string
  /** Add the Mentat plugin to the agent tools found on this machine when Mentat starts (default true). */
  agentPluginsAutoInstall?: boolean
  /** The session driver's switch; an unknown value is read as `observe`. */
  driverMode: DriverMode
  /** Seconds between the driver's passes (30-3600). */
  driverIntervalSeconds: number
  /** Project slugs the driver may act in, separated by commas; empty: none. */
  driverActProjects: string
  /** Completion criteria for work nobody set any for, separated by commas. */
  driverDefaultCriteria: string
  /** Minutes a session must have been idle before a nudge (2-1440). */
  driverIdleMinutes: number
  /** Most nudges to one session in 24 hours (1-50). */
  driverMaxNudgesPerDay: number
  /** The driver runs the approved quality gates itself (in `act` mode). */
  driverRunGates: boolean
  /** The project rules file: absolute, or starting with `~/`; empty is `<home>/.mentat/driver-projects.json`. */
  driverPolicyFile: string
  /** Send the next-step nudge to a session that asked about that same step. */
  driverAnswerNextStep: boolean
  /** Act on chats too; unsent text of the owner in a chat cannot be seen. */
  driverDriveChats: boolean
  driverPairedHosts: boolean
  driverVerifyRetirement: boolean
  /** Retire the worktree of finished work itself once its session, asked to clean up, is done and idle. Off by default. */
  driverRetireWhenDue: boolean
  /** Rule IDs of the nudges the driver does not send, separated by commas; empty: it sends every kind. */
  driverDisabledRules: string
  /** Send the message that asks a session to merge. Off by default: a merge has rules the driver does not check. */
  driverNudgeMerge: boolean
  /** Paired hosts (environment names or IDs, separated by commas) whose sessions the driver does not read; empty: all of them are read. */
  driverHostsOff: string
  /** Paired hosts the driver may act on, separated by commas; empty: their sessions are only observed. */
  driverActHosts: string
  /** Also close finished sessions that were started by hand. Off by default. */
  driverCloseHandStarted: boolean
}

export type BriefingRunStatus = 'running' | 'completed' | 'failed' | 'timed-out'

/** One briefing run: the briefing agent asked to write one owner briefing. */
export interface BriefingRun {
  /** Also the name of the briefing's files (`<id>.md`, `<id>.thread.json`, `<id>.outbox`). */
  id: string
  status: BriefingRunStatus
  trigger: 'manual' | 'scheduled'
  startedAtMs: number
  finishedAtMs?: number
  /** Terminal of the agent session the run launched. */
  terminalHandle?: string
  /** Why the run failed or timed out. */
  error?: string
  /** The launch call failed, but the agent may have started all the same. */
  launchUnknown?: boolean
}

export interface BriefingRunSummary extends BriefingRun {
  /** The briefing file exists and is not empty. */
  hasText: boolean
}

export type BriefingFollowUpStatus = 'pending' | 'answered' | 'failed' | 'timed-out'

/** A question or instruction the owner sent about one owner briefing, and the briefing agent's answer. */
export interface BriefingFollowUp {
  id: string
  text: string
  askedAtMs: number
  status: BriefingFollowUpStatus
  answer?: string
  answeredAtMs?: number
  error?: string
}

/** A proposed task the owner sent to the supervisor, as Mentat mailed it. */
export interface BriefingAssignment {
  id: string
  followUpId: string
  subject: string
  task: string
  status: 'sending' | 'sent' | 'failed'
  atMs: number
  messageId?: string
  error?: string
}

/** An assignment file the briefing agent wrote: a task proposed for the supervisor, not sent. */
export interface BriefingTaskProposal {
  /** File name in the briefing's outbox. */
  file: string
  /** The follow-up the agent names for it; for display only. */
  followUpId: string
  subject: string
  task: string
  /** Hash of the subject and task shown; Send returns it. Empty when the task cannot be sent. */
  sha256: string
  /** Why it cannot be sent (its full text cannot be shown, or the cap is reached). */
  problem?: string
}

/** One owner briefing as the Briefings tab shows it. */
export interface BriefingDetail {
  run: BriefingRunSummary
  text: string
  /** The text was cut at the size cap; the whole briefing is in the file. */
  truncated: boolean
  followUps: BriefingFollowUp[]
  assignments: BriefingAssignment[]
  /** Tasks the briefing agent proposes for the supervisor; none is sent until the owner sends it. */
  proposals: BriefingTaskProposal[]
  /** The thread file could not be read. */
  error?: string
}

export interface OwnerBriefingView {
  /** Hours between scheduled briefing runs; 0 is off. */
  everyHours: number
  nextRunAtMs: number | null
  /** Scheduled briefing runs start from the built-in clock: they need it running. */
  clockRunning: boolean
  running: boolean
  /** Newest first, at most ten. */
  runs: BriefingRunSummary[]
  /** The newest briefing that has text, else the newest run. */
  shown: BriefingDetail | null
  prompt: { custom: boolean; problems: string[] }
  error?: string
}

/** The Review tab: the stored review process, what was wrong with the stored file, and what the form needs to draw itself. */
export interface ReviewProcessView {
  process: import('./pr-review-process').ReviewProcess
  defaults: import('./pr-review-process').ReviewProcess
  /** Problems of the stored file; each bad part is shown as its default, and the review tool does not run until the process is saved again. */
  errors: string[]
  /** False while no process was ever saved and the defaults are in force. */
  stored: boolean
  /** Identifies the stored state this view shows; `review.saveProcess` takes it back and refuses when the stored state has changed since. */
  revision: string
  reviewers: { name: string; label: string; configured: boolean }[]
  limits: { lenses: number; lensTitleChars: number; lensInstructionChars: number; extraInstructionChars: number; wholeRoundCap: number; deltaReviewCap: number; reviewers: number }
}

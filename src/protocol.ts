export type AgentState = 'working' | 'waiting' | 'blocked' | 'done' | 'idle' | 'error' | 'unknown'

export type MindMapNodeKind = 'root' | 'supervisor' | 'project' | 'run' | 'agent'

export interface MindMapNode {
  id: string
  parentId: string | null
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
  /**
   * Project nodes only. The project is listed in the `excludedProjects` setting: it is shown so the
   * owner can see it exists, but it is not supervised, has no agent nodes and offers no actions.
   */
  excluded?: boolean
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

export interface ClockStatus {
  completed: number
  requested: number
  reviewed: number
  compacted: number
  intervalSeconds: number
  builtInClockRunning: boolean
  externalLockActive: boolean
  activeSupervisors: string[]
  supervisorTerminal: string
  terminalConnected: boolean
  terminalWritable: boolean
  supervisorAgentState: string
  activePromptVersion: string
  activePromptText: string
  supervisorProject?: string
  promptVersions: Array<{ name: string; label: string; text: string }>
  lastTickAt: number | null
  lastTickMessage: string
  automationEnabled: boolean
  automationLastRunAt: number | null
  /** Set when a counter or other clock state file is unreadable or corrupt. */
  stateError?: string
  cycleRunning?: boolean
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
  paused: {
    projects: string[]
    agents: string[]
  }
  briefings: ProjectBriefingStatus[]
  hourlySummary: HourlySummary
  coverage: CoverageRow[]
  unmappedAgents: UnmappedAgent[]
  ignoredFolderAgents: number
  planCoverage: PlanCoverageSummary
  latestReview: string
  tickets?: TicketItem[]
  /** States and transitions of a session's status, for the session state diagram. */
  sessionStateMachine?: StateMachineView
  summary: {
    totalAgents: number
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
  includePairedHosts: boolean
  refreshSeconds: number
  excludedProjects: string
  supervisorProject?: string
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
}

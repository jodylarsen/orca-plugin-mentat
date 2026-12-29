/**
 * Shared types of the session driver (docs/session-driver.md).
 *
 * The driver is Mentat's deterministic loop for worker sessions. Each pass it reads facts about
 * every session (Orca, git, the forge, the review tool, its own gate runs), derives the state of
 * the session's work from those facts, and takes the one next step code can take: a fixed nudge,
 * a gate run, or an entry in the list the supervisor and the owner see. No model is called.
 *
 * Only types live here, so every driver module can import this file without a cycle.
 */
import type { AgentState } from './protocol'

/** `off`: no passes. `observe`: passes read and journal what they would do. `act`: passes also do it. */
export type DriverMode = 'off' | 'observe' | 'act'

// ---------------------------------------------------------------------------
// Work items and completion criteria
// ---------------------------------------------------------------------------

/**
 * One condition code can check from facts. A work item is finished when every criterion is `met`.
 * Nothing an agent says ("done", "tests pass") meets a criterion.
 */
export type CriterionKind =
  /** No uncommitted change in the worktree. */
  | 'committed'
  /** The branch tip is on its remote branch. */
  | 'pushed'
  /** Every required quality gate has a passing receipt from a driver run on the exact tip. */
  | 'gates-pass'
  /** A pull request exists for the branch. */
  | 'pr-open'
  /** CI succeeded on the pull request's exact head. */
  | 'ci-green'
  /** The review tool's verdict for the pull request's exact head is clean. */
  | 'review-clean'
  /** The pull request is merged. */
  | 'pr-merged'
  /** The branch tip is contained in the base branch (work that lands without a pull request). */
  | 'merged-to-base'
  /** A named file exists in the worktree and is not empty (a report or other deliverable). */
  | 'file-exists'
  /** The owner accepted the work in Mentat. For work no command can check. */
  | 'owner-accepted'

export interface Criterion {
  /** Short ID, unique in the work item: `C1`, `C2`, ... */
  id: string
  kind: CriterionKind
  /** `file-exists` only: path relative to the worktree, forward slashes, no `..`. */
  path?: string
}

/** `unknown`: the fact was not read (a failed call, a forge that is not configured). Never treated as met. */
export type CriterionStatus = 'met' | 'unmet' | 'unknown'

export interface CriterionResult {
  id: string
  kind: CriterionKind
  status: CriterionStatus
  /** The fact that decided it, in a few words: "tip 1a2b3c4 is on origin/fix-x", "CI failed: build". */
  evidence: string
}

/** Where a work item's criteria came from. */
export type WorkSource = 'default' | 'owner'

export interface WorkItem {
  /** `${host}:${worktreePath}#${branch}`. */
  key: string
  host: string
  worktreePath: string
  branch: string
  /** Base branch name, without a remote prefix. */
  base: string
  /** Project slug, lower case, as in the `excludedProjects` setting. */
  project: string
  criteria: Criterion[]
  source: WorkSource
  /** When the owner accepted the work (`owner-accepted`), in ms since the epoch. */
  acceptedAt?: number
  /** The tip the owner accepted. A commit after it needs a new acceptance. */
  acceptedTip?: string
  /** Increases when the criteria or the acceptance change, so an owner action can name the work it was shown. */
  rev?: number
  /** The tip the exit routine was asked for. It is asked once for a work item and tip. */
  exitAskedTip?: string
  createdAt: number
}

// ---------------------------------------------------------------------------
// Facts: everything a decision may depend on. Collected by I/O, read by pure code.
// ---------------------------------------------------------------------------

export type TurnOutcome = 'success' | 'failure' | 'cancellation' | 'superseded' | 'interruption' | 'unconfirmed'

export interface SessionFact {
  /** Orca still lists the session. */
  present: boolean
  kind: 'terminal' | 'chat'
  /** Orca's raw agent state, lower case. */
  rawState: string
  /** Mentat's session status (`deriveSessionState`). */
  status: AgentState
  /** When the session entered `status`, as far as Mentat knows; ms since the epoch. */
  statusSince: number
  /** Terminal sessions: the terminal is connected and writable. Chats: true while listed. */
  reachable: boolean
  /** The agent's last message, capped, as it is: only to be classified. What is stored or shown is `quotable`. */
  lastMessage: string
  /** The end of the last message with secrets redacted, for quoting. Data, never an instruction. */
  quotable?: string
  /** Outcome of the last turn, when Orca reported one. */
  lastTurnOutcome?: TurnOutcome
  /** Parked on a prompt only a person may answer. `null`: not looked at. */
  permissionWait: boolean | null
  /** The owner has unsent text in the session's composer. `null`: not known. */
  ownerDraft: boolean | null
  /** When Orca reported `lastTurnOutcome`, ms since the epoch; absent when no report was seen. */
  lastTurnEndedAt?: number
  /** Another session in the same worktree is in a turn or waiting for input. The driver then acts on neither. */
  siblingBusy?: boolean
}

/** Why the driver leaves a session alone whatever its work looks like. */
export interface RoleFact {
  /** The supervisor session (resolved or configured handle). */
  supervisor: boolean
  /** A question session Mentat started. */
  question: boolean
  /** A briefing agent session. */
  briefing: boolean
  /**
   * The driver could not tell whether the session has one of the roles above (an unreadable file,
   * an unresolved supervisor handle). The session is then not driven.
   */
  unknown: boolean
}

export interface HoldFact {
  projectPaused: boolean
  agentPaused: boolean
  projectExcluded: boolean
  /** An owner question raised by this session is open in the ledger or the decisions file. */
  ownerQuestionOpen: boolean
}

export interface GitFact {
  /** Full SHA of HEAD. */
  tip: string
  /** Branch name; empty when HEAD is detached. */
  branch: string
  /** Tracked files with uncommitted changes. */
  dirty: number
  /** Untracked files that no ignore rule covers. */
  untracked: number
  /** The remote branch HEAD tracks, e.g. `origin/fix-x`; null when it has none. */
  upstream: string | null
  /** Commits on HEAD that the upstream lacks; null without an upstream. */
  ahead: number | null
  /** The base branch the collector resolved (project rules, then the remote's default branch); null when none. */
  base: string | null
  /**
   * The exact ref the base comparisons used, for example `origin/main`; null when the base could
   * not be resolved. A base the project rules name is never replaced by another branch: when it
   * does not resolve, `base` still names it and the comparisons are null.
   */
  baseRef?: string | null
  /** Commits on HEAD that the base branch lacks; null when the base could not be resolved. */
  aheadOfBase: number | null
  /** HEAD is contained in the base branch; null when not known. */
  mergedIntoBase: boolean | null
  /** The worktree is the repository's main checkout. */
  mainCheckout: boolean
  /** `owner/repo` (or a longer group path) parsed from the `origin` URL; null when there is none. */
  remoteRepo: string | null
  /** Host of the `origin` URL, lower case; null when there is none. */
  remoteHost: string | null
  /** Time of the last commit, ms since the epoch. */
  lastCommitAt: number
}

export type CiState = 'success' | 'pending' | 'failure' | 'none' | 'unknown'

export interface PrFact {
  number: number
  url: string
  /** Full SHA of the pull request's head. */
  head: string
  base: string
  draft: boolean
  merged: boolean
  closed: boolean
  /** `no`: the forge reports a conflict with the base. Only `yes` allows a merge nudge. */
  mergeable: 'yes' | 'no' | 'unknown'
  /** The forge reported a conflict once and it is not confirmed yet (`mergeable` is then `unknown`). */
  conflictSuspected?: boolean
  /**
   * `success` needs at least one check that ran and succeeded on the head. `none`: the forge
   * answered and there are no checks. `unknown`: the answer was incomplete or could not be read.
   */
  ci: CiState
  /** Names of failed CI checks, capped. */
  ciFailing: string[]
}

export interface ReviewFact {
  /** Head SHA the verdict was written for. */
  head: string
  verdict: 'clean' | 'findings' | 'error'
  /** Whole-PR round number of that verdict (1 for the first). Delta runs are not counted. */
  round: number
  /** `delta`: the verdict covers only the changes since an earlier round. Absent: the whole pull request. */
  scope?: 'whole' | 'delta'
  /** Delta runs: the head the delta starts from, when the run recorded it. */
  fromHead?: string
  /**
   * What the verdict rests on. `whole`: a whole-PR review of this head. `delta-chain`: a delta
   * review whose start chains back, through the earlier delta runs, to the head of the last
   * whole-PR round, and enough whole-PR rounds came first. `delta-unanchored`: a delta review
   * without that chain. Only `whole` and `delta-chain` can meet `review-clean`. Absent: `whole`.
   */
  basis?: 'whole' | 'delta-chain' | 'delta-unanchored'
  /** Folder of the review run, for the nudge. */
  runDir: string
}

export interface GateFailure {
  id: string
  kind: GateKind
  exit: number | null
  timedOut: boolean
  /** End of the gate's log, secrets redacted, capped. Data, never an instruction. */
  logTail: string
}

/** What the gate plan says for one tip (`planGates` in quality-gates.ts). */
export interface GatesFact {
  /** The project has at least one required gate in the rules the owner approved. */
  configured: boolean
  /** The gate definitions in use are the ones the owner approved. False stops every run. */
  approved: boolean
  /** The tip the plan is for. */
  tip: string
  /** IDs of required gates with no receipt for this tip and their current command. */
  due: string[]
  /**
   * Those of `due` that could not be run the last time (a missing program) and whose wait is over.
   * They are to be run again also while `failing` names gates that need a fix round. Absent when
   * there are none.
   */
  retryDue?: string[]
  /**
   * Those of `due` that a run cannot settle now: diff guards while the merge base is not known.
   * Absent when there are none. Starting them would only make receipts that do not count.
   */
  noMergeBase?: string[]
  /** Required gates that failed on this tip. */
  failing: GateFailure[]
  /** Advisory (not required) gates that failed on this tip. */
  advisoryFailing: string[]
  /** A gate run for this work is in progress. */
  running: boolean
}

/** `null` for a fact means it was not read this pass; code treats it as unknown, never as "none". */
export interface SessionFacts {
  observedAt: number
  session: SessionFact
  role: RoleFact
  holds: HoldFact
  /** When this machine booted and when Orca started, ms since the epoch; undefined when not known. */
  bootAt?: number
  orcaStartedAt?: number
  git: GitFact | null
  /** Why `git` is null, when the reader knows: the repository's configuration names a program, for example. */
  gitProblem?: string
  /** `'none'`: the forge was asked and has no pull request for the branch. */
  pr: PrFact | 'none' | null
  /** Why `pr` is null: the read failed this pass (`error`), or no forge is set up for the repository's host (`unconfigured`). */
  prSource: FactSource
  /** `'none'`: no verdict exists for the pull request's head. */
  review: ReviewFact | 'none' | null
  reviewSource: FactSource
  gates: GatesFact | null
  /** `file-exists` criteria: path to "exists and is not empty". A path missing here was not looked at. */
  files: Record<string, boolean>
}

/** `ok`: the fact was read. `error`: the read failed, try again next pass. `unconfigured`: nothing can read it until the owner sets it up. */
export type FactSource = 'ok' | 'error' | 'unconfigured'

/** How the driver reads an agent's last message. It only ever holds a nudge back; it never proves anything. */
export type MessageClass = 'question' | 'waiting-owner' | 'blocker' | 'none'

/** Who a session is, from Orca. */
export interface SessionIdentity {
  /** `${host}:${sessionId}`. */
  key: string
  host: string
  sessionId: string
  handle?: string
  kind: 'terminal' | 'chat'
  agent?: string
  label?: string
  /** Project slug, lower case. */
  project: string
  worktreePath: string
  /** Orca's pane key, when the session has one: the panel pauses a session without a terminal by it. */
  paneKey?: string
}

// ---------------------------------------------------------------------------
// Quality gates
// ---------------------------------------------------------------------------

export type GateKind = 'format' | 'lint' | 'typecheck' | 'static-analysis' | 'security' | 'test' | 'build' | 'guard' | 'custom'

export interface GateDef {
  /** Unique in the project: letters, digits, `-`, `_`, `.`; at most 40 characters. */
  id: string
  kind: GateKind
  /** The command and its arguments. Never run through a shell. */
  argv: string[]
  /** Folder to run in, relative to the worktree, forward slashes, no `..`. Default `.`. */
  cwd: string
  timeoutSeconds: number
  /** A required gate must pass for `gates-pass`; a failing advisory gate is only reported. */
  required: boolean
}

/** One project's rules: what finished means there and which gates the driver runs. */
export interface ProjectPolicy {
  /** Base branch for the project; empty: taken from the repository. */
  base: string
  /** Completion criteria for work in this project; absent: the `driverDefaultCriteria` setting. */
  criteria?: CriterionKind[]
  /**
   * Paths for the `file-exists` criterion, one criterion for each: relative to the worktree,
   * forward slashes, no `..`. Required when `criteria` names `file-exists`.
   */
  files?: string[]
  /**
   * The project lists required gates and its `criteria` leave out `gates-pass` on purpose. Without
   * this the rules file has a problem: required gates that nothing waits for.
   */
  gatesWaived?: boolean
  /**
   * The project's repository on its forge, as `owner/name`. When set, pull requests and CI are read
   * only for a worktree whose `origin` is this repository; a worktree that points elsewhere has no
   * forge facts. Absent: the worktree's own `origin` decides which repository is asked.
   */
  repo?: string
  /** Host name of that forge (for example `github.com`); absent: any configured forge. */
  host?: string
  gates: GateDef[]
}

/** The owner's project rules file. Approved by the owner as exact bytes before any gate in it runs. */
export interface DriverPolicyConfig {
  /** Keyed by project slug, lower case. */
  projects: Record<string, ProjectPolicy>
}

/** The record of one gate run by the driver. A receipt proves nothing for another tip or command. */
export interface GateReceipt {
  gateId: string
  kind: GateKind
  /** Full SHA the gate ran on. */
  tip: string
  /**
   * Hash of the gate's argv and folder, so a changed command or folder voids the receipt. For the
   * built-in diff guards it also covers the merge base the diff was taken from and the version of
   * the guards, so the same tip against another base needs a new run.
   */
  commandHash: string
  /** Diff guards only: the merge base the diff was taken from. */
  mergeBase?: string
  exit: number | null
  timedOut: boolean
  /** Exit 0, not timed out, started, and the tip and tree were unchanged when it ended. */
  passed: boolean
  durationMs: number
  logPath: string
  logTail: string
  at: number
}

// ---------------------------------------------------------------------------
// The work state machine
// ---------------------------------------------------------------------------

export type WorkState =
  /** Not driven: no work item, or a session with a role of its own. */
  | 'unmanaged'
  /** The project or the agent is paused. */
  | 'paused'
  /** Waiting on the owner: a permission prompt, an open question, or the agent asked something. */
  | 'needs_owner'
  /** The agent is in a turn. */
  | 'working'
  /** The last turn was cut off: a restart, an error, a usage limit. */
  | 'interrupted'
  /** The session cannot be reached and its work is unfinished. */
  | 'session_lost'
  /** Idle with an unmet criterion that is the agent's own work (a missing deliverable). */
  | 'unfinished'
  | 'needs_commit'
  | 'gates_due'
  | 'gates_running'
  | 'gates_failed'
  | 'needs_push'
  | 'needs_pr'
  | 'conflict'
  | 'ci_pending'
  | 'ci_failed'
  | 'review_due'
  | 'review_findings'
  | 'pr_draft'
  | 'merge_ready'
  /** Merged; the session and worktree are still open. */
  | 'merged'
  /** Every criterion is met. */
  | 'done'
  /** A round cap or nudge cap was reached. Code has no further step: the supervisor or the owner decides. */
  | 'blocked'
  /** A fact the state depends on could not be read. */
  | 'unknown'

/** The rule that produced a decision; also the journal's `rule` field. */
export type RuleId =
  | 'role'
  | 'no-work'
  | 'paused'
  | 'permission-wait'
  | 'owner-question'
  | 'asked-owner'
  | 'owner-accept'
  | 'agent-blocked'
  | 'working'
  | 'stuck'
  | 'interrupted'
  | 'session-lost'
  | 'facts-unknown'
  | 'unverifiable'
  | 'continue'
  | 'commit'
  | 'run-gates'
  | 'gates-running'
  | 'fix-gates'
  | 'push'
  | 'open-pr'
  | 'pr-closed'
  | 'resolve-conflict'
  | 'wait-ci'
  | 'fix-ci'
  | 'run-review'
  | 'fix-review'
  | 'undraft'
  | 'merge'
  | 'exit-routine'
  | 'done'
  | 'round-cap'
  | 'nudge-cap'
  | 'no-rule'
  /** Orca refused several messages to the session in a row. */
  | 'send-refused'
  /** The pull request targets another branch than the work's base. */
  | 'pr-base-mismatch'

export interface DriverSettings {
  mode: DriverMode
  /** Project slugs (lower case) the driver may act in. Empty: it acts nowhere, whatever the mode. */
  actProjects: ReadonlySet<string>
  /** Criteria given to a session's work when nobody set any. Empty: such work is not driven. */
  defaultCriteria: readonly CriterionKind[]
  /** Minutes a session must have been idle before the driver nudges it. */
  idleMinutes: number
  /** Minutes before a second nudge for the same facts. */
  renudgeMinutes: number
  maxNudgesPerFacts: number
  /** Per session, in any 24 hours. */
  maxNudgesPerDay: number
  maxGateRounds: number
  maxCiRounds: number
  maxReviewRounds: number
  /** Minutes in `working` with no new commit before a stuck alarm. */
  stuckMinutes: number
  /** Minutes a waiting state (`ci_pending`, `merge_ready`, `merged`, `needs_owner`) may last before a stall alarm. */
  stallMinutes: number
  /** The driver may run quality gates itself (act mode only). */
  runGates: boolean
  /** Send the next-step nudge to a session that stopped on a question about that same step. */
  answerNextStep: boolean
  /** Act on chats too. The owner's unsent text in a chat cannot be read, so without this they are only observed. */
  driveChats?: boolean
}

export type DriverAction =
  /** A fixed message to the session. */
  | { kind: 'nudge'; rule: RuleId; subject: string; body: string }
  /** Run these gates on `tip` in the session's worktree. */
  | { kind: 'run-gates'; rule: RuleId; gates: string[]; tip: string }
  /** Put the session on the list for the supervisor and the owner. Sent to nobody by the driver. */
  | { kind: 'escalate'; rule: RuleId; summary: string }

export interface DriverAlarm {
  /** `stuck`, `stall`, `nudge-cap`, `round-cap`, `send-refused`, `no-gates`, `gates-unapproved`, `criterion-unverifiable`, `pr-base-mismatch`, `merged-unverified`, `reopened`. */
  kind: string
  detail: string
}

export interface DriverDecision {
  state: WorkState
  rule: RuleId
  /** One plain sentence: why the work is in this state. */
  reason: string
  criteria: CriterionResult[]
  /** The single next step the work needs, in a few words; null when there is none. */
  next: string | null
  /** At most one action. Empty when nothing is due or a guard held it back. */
  actions: DriverAction[]
  /** Why a due action was not taken this pass ("idle for 3 of 10 minutes", "observe mode"). */
  held?: string
  alarms: DriverAlarm[]
  /** Hash of the facts the decision rests on. The same key is never nudged more than `maxNudgesPerFacts` times. */
  factsKey: string
  /** The step that is due and the facts it exists to change, as a hash: what the nudge budget is counted by. Absent when no nudge is due. */
  progressKey?: string
  /** The pull request is merged and these criteria were not met by a check of their own. */
  unverified?: CriterionKind[]
}

// ---------------------------------------------------------------------------
// The persisted record of one session
// ---------------------------------------------------------------------------

export interface NudgeRecord {
  at: number
  rule: RuleId
  factsKey: string
  /** Orca's request ID, for `--retry-request`. */
  requestId?: string
  /** `unknown`: the call failed in a way that may still have delivered the message. */
  result: 'sent' | 'failed' | 'unknown'
  /** The decision's `progressKey`. Without one the nudge counts for its `factsKey`. */
  progressKey?: string
  /** The owner reset the work's limits: the nudge counts only for the daily cap from then on. */
  clearedAt?: number
}

/** The nudge a decision called for, so that the record of its sending gets the right progress key. */
export interface DueStep {
  rule: RuleId
  factsKey: string
  progressKey: string
}

/**
 * A fix-round cap the work ran into. It holds until a new tip passes the check that failed, the work
 * no longer has that criterion, or the owner resets it.
 */
export interface RoundCap {
  /** The step that is not asked for any more. */
  rule: 'fix-gates' | 'fix-ci' | 'fix-review'
  /** The tip the last round failed on. */
  tip: string
  reason: string
  at: number
}

/** Only the owner lifts these: a message whose delivery is not known (`uncertain`), a limit that was reached (`cap`). */
export type DriverHold = 'uncertain' | 'cap'

/** Work this session carried before it went to another branch, to go on with when it comes back. */
export interface PastWork {
  work: WorkItem
  failedGateTips: string[]
  failedCiHeads: string[]
  roundCap?: RoundCap
  leftAt: number
}

/** What a gate run was decided on. The run is called off when any of it differs right before the start. */
export interface GateBinding {
  project: string
  /** With links resolved. */
  worktreePath: string
  branch: string
  tip: string
  /** sha256 of the approved rules the commands come from. */
  policySha256: string
  /** Command hash of every gate of the run, by gate ID. */
  commands: Record<string, string>
}

/** Written before an action is carried out, cleared after its result is recorded (crash safety). */
export interface DriverIntent {
  action: DriverAction['kind']
  rule: RuleId
  factsKey: string
  /** Stable key for the request, so a retry after a crash replays instead of repeating. */
  requestKey: string
  startedAt: number
  /** `run-gates` only. */
  binding?: GateBinding
}

export interface DriverRecord {
  schema: 1
  /** `${host}:${sessionId}`. */
  key: string
  host: string
  sessionId: string
  /** Last seen terminal handle; handles change, the session ID does not. */
  handle?: string
  kind: 'terminal' | 'chat'
  agent?: string
  label?: string
  /** Last seen project slug and worktree, so a session without a work item can still be shown. */
  project?: string
  worktreePath?: string
  work: WorkItem | null
  state: WorkState
  stateSince: number
  previous?: WorkState
  rule: RuleId
  reason: string
  next: string | null
  criteria: CriterionResult[]
  held?: string
  /** Session status and tip at the last pass, to notice an interruption or progress. */
  lastStatus?: AgentState
  lastTip?: string
  /** Set when a turn was cut off (restart, error, limit); cleared when the session works again. */
  interruptedAt?: number
  /** Tips whose required gates failed, heads whose CI failed: one fix round each. Newest last, capped. */
  failedGateTips: string[]
  failedCiHeads: string[]
  nudges: NudgeRecord[]
  intent: DriverIntent | null
  receipts: GateReceipt[]
  /** Alarms already raised, as `${kind}:${state}:${factsKey}`, so none repeats. Capped. */
  alarmsRaised: string[]
  /** Facts keys already put on the escalation list. Capped. */
  escalated: string[]
  lastProgressAt: number
  lastSeenAt: number
  /** The nudge the last decision called for, whether it went out or not. */
  step?: DueStep
  /** The fix-round cap the work is held at. */
  roundCap?: RoundCap
  /** Criteria the merge went ahead without (`DriverDecision.unverified`). */
  unverified?: CriterionKind[]
  /** What the owner can lift, as of the last decision; absent when nothing. */
  holds?: DriverHold[]
  /** Newest last, capped. */
  pastWork?: PastWork[]
  /** Increases on every write; a writer that read an older `rev` does not overwrite. */
  rev: number
}

export interface JournalEntry {
  at: number
  key: string
  label?: string
  from?: WorkState
  to: WorkState
  rule: RuleId
  /** `state`: a state change. `owner`: something the owner did in the panel. Otherwise the action kind or `alarm`. */
  event: 'state' | 'nudge' | 'run-gates' | 'escalate' | 'alarm' | 'gate-result' | 'owner'
  /** `would`: observe mode, or an action a guard held back. */
  result: 'done' | 'would' | 'failed' | 'unknown'
  mode: DriverMode
  factsKey?: string
  detail?: string
  /** `would` only: the action was due and something held it back, which `detail` names. Absent: it would have gone out now. */
  held?: boolean
}

// ---------------------------------------------------------------------------
// What the panel shows
// ---------------------------------------------------------------------------

export interface DriverSessionView {
  key: string
  label: string
  project: string
  host: string
  worktreePath: string
  branch: string
  agent?: string
  handle?: string
  state: WorkState
  since: number
  rule: RuleId
  reason: string
  next: string | null
  held?: string
  criteria: CriterionResult[]
  criteriaSource?: WorkSource
  /** The work item shown, its revision and tip: an owner action sends them back and is refused when they changed. */
  workKey?: string
  workRev?: number
  tip?: string
  /** Paths of the work's `file-exists` criteria. */
  files?: string[]
  /** The pull request is merged and these criteria were not met by a check of their own. */
  unverified?: CriterionKind[]
  /** Since when nothing moved: the later of `since` and the last progress. What a stall is counted from. */
  quietSince?: number
  /** What the owner can lift with `driver.clearHold`; absent when nothing. */
  holds?: DriverHold[]
  nudges: number
  lastNudgeAt?: number
  prUrl?: string
}

/** One gate of the rules, as the panel shows it. */
export interface DriverGateView {
  id: string
  kind: GateKind
  command: string
  cwd: string
  timeoutSeconds: number
  required: boolean
  /** `''`: the command can run on this machine; other text: why not; absent: that cannot be told here. */
  available?: string
  /** The newest run in this project. `note`: why it does not count (any more), or how it ended. */
  last?: { tip: string; at: number; passed: boolean; durationMs: number; note?: string }
}

export interface DriverGateProjectView {
  project: string
  base: string
  /** The repository the project is pinned to (`owner/name`); absent: the worktree's own remote is asked. */
  repo?: string
  /** The forge host the project is pinned to; absent: any configured forge. */
  host?: string
  /** The project's own completion criteria; absent: the default applies. */
  criteria?: CriterionKind[]
  /** Paths of the project's `file-exists` criteria; absent when it has none. */
  files?: string[]
  /** The project's required gates are left out of its criteria on purpose. */
  gatesWaived?: boolean
  gates: DriverGateView[]
  /** Gate kinds the project should have and lacks (lint, test, ...). */
  missingKinds: GateKind[]
}

export interface DriverGatesView {
  /** The project rules file. */
  file: string
  found: boolean
  /** sha256 of the file's bytes; empty when it is missing. */
  sha256: string
  /** The owner approved exactly these bytes. */
  approved: boolean
  problems: string[]
  projects: DriverGateProjectView[]
  /** The approved rules in force, when the file shown is not those. */
  active?: DriverGateProjectView[]
}

export interface DriverView {
  mode: DriverMode
  /** The driver's loop holds its lock and is scheduled. */
  running: boolean
  lastPassAt: number | null
  lastPassMs: number | null
  /** Seconds between passes, so the panel can tell a late pass. */
  intervalSeconds?: number
  error?: string
  /** What is wrong in the driver's settings; the default is used for each. */
  settingsProblems?: string[]
  actProjects: string[]
  /** The driver may act on chats (`driverDriveChats`). */
  driveChats?: boolean
  /** A pass that has run for too long, and the step it is in; absent when there is none. */
  watchdog?: string
  /** Sessions per state, every state present. */
  counts: Record<string, number>
  /** Sessions with unfinished-looking work and no completion criteria. */
  withoutCriteria: number
  /** When sessions were last judged. A pass that failed before judging leaves it alone; `lastPassAt` is the last attempt. */
  lastObservedAt?: number | null
  /** Driven sessions, most urgent first, capped. */
  sessions: DriverSessionView[]
  /** How many there are when `sessions` was capped. */
  sessionTotal?: number
  /** Sessions code has no further step for (`blocked`, `session_lost`, `unknown` that lasts). */
  escalations: DriverSessionView[]
  /** How many there are when `escalations` was capped. */
  escalationTotal?: number
  gates: DriverGatesView
  /** Newest first, capped. */
  recent: JournalEntry[]
}

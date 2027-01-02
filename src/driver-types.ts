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
import type { AgentState } from './agent-state'
import type { FactSource, ForgeFailure, ForgePart, RequiredRefusal } from './driver-forge-types'
import type { MergeHistory } from './driver-record-types'
export type { PairedWorktree } from './driver-view-types'
import type { NoWorkCode } from './driver-view-types'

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

export interface WorkItem extends MergeHistory {
  /** `${host}:${worktreePath}#${branch}`. */
  key: string
  host: string
  worktreePath: string
  branch: string
  /** Base branch name, without a remote prefix. */
  base: string
  /** Set while `base` is the integration branch the work was merged into: the base it had before. */
  followedFrom?: string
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
  /** The tip the exit routine was asked for. A retry also needs a confirmed delivery for this work and tip. */
  exitAskedTip?: string
  /** The completed merge waiting for retirement, even before a cleanup message is allowed. */
  retirementTip?: string
  /** Uncommitted work seen after a merge. Disappearance cannot prove a clean retirement. */
  retirementDirty?: boolean
  /** Merges of this work that went ahead before its checks were met, one for each pull request, oldest first, capped. */
  uncheckedMerges?: UncheckedMerge[]
  uncheckedMerge?: UncheckedMerge // The one the previous version stored: only read, the next pass moves it.
  createdAt: number
}

/**
 * A merge that went ahead without some of the work's checks. It belongs to one pull request, and only
 * that pull request's own checks, seen met, end it; until the owner acknowledged it, its session is not
 * asked to close out and is listed.
 */
export interface UncheckedMerge {
  /** Number of the pull request. */
  pr: number
  /** The branch tip it was found at. */
  tip: string
  kinds: CriterionKind[]
  at: number
  /** The checks the owner acknowledged as missing. Another one that turns out missing is open again. */
  acknowledged?: { kinds: CriterionKind[]; at: number }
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
  /**
   * The ends of the agent's messages before the last one, newest first: at most three, none from before the owner
   * last wrote, and none in which the redaction finds anything. Set only when the conversation was read and ends with
   * that last message, so an empty list says that there is none; absent: not read, and the last message alone
   * counts. Only to be classified: never stored, shown or sent, but for the words of a blocker.
   */
  earlierMessages?: readonly string[]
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
  /**
   * Why it is not known whether the tree is clean: a file under a git filter looks changed, and the driver
   * runs no filter program. The tree is then neither clean nor dirty, whatever the counts say.
   */
  treeUnknown?: string
  /** The branch of `origin` with the name of this one, tracked or not: a push without `-u` updates it too. Null when there is none. Read it, `ahead` and `tracked` through `remoteBranch` in src/work-item.ts. */
  upstream: string | null
  /** Commits on HEAD that `upstream` lacks; null without one, or when git tracks it and it no longer exists. */
  ahead: number | null
  /** The branch of `origin` under another name that this one is set to track, which may be the base. `ahead` as above. */
  tracked?: { name: string; ahead: number | null }
  /** The remote this branch is set to track when that is not `origin`, the only one the driver reads. */
  otherRemote?: string
  /**
   * The remote git pushes this branch to when a setting names another than `origin`: the branch's own
   * (`branch.<name>.pushRemote`) or the default one (`remote.pushDefault`). Not set beside `otherRemote`.
   */
  pushRemote?: { name: string; from: 'branch' | 'default' }
  /** Why it is not known what `origin` has of the branch: `upstream` and `ahead` were not read. */
  remoteUnread?: string
  /** The base branch the collector resolved (project rules, then the remote's default branch); null when none. */
  base: string | null
  /**
   * The exact ref the base comparisons used, e.g. `origin/main`; null when the base could not be resolved. A
   * base the rules name is never replaced: when it does not resolve, `base` still names it, comparisons are null.
   */
  baseRef?: string | null
  /** Commits on HEAD that the base branch lacks; null when the base could not be resolved. */
  aheadOfBase: number | null
  /** HEAD is contained in the base branch; null when not known. */
  mergedIntoBase: boolean | null
  /**
   * The tip is not in the base but its changes are: the base has the tip's version of every file the branch changed
   * since the merge base (a squash, a cherry-pick, a rebase), as the trees are now. Present only when shown.
   */
  contentInBase?: true
  /** The branch the repository integrates on (`develop`) when the work is on its history. Present only when shown. */
  integrationBranch?: string
  /** The tip is in `integrationBranch`, or it has the tip's version of every file the branch changed. Present only when shown. */
  contentInIntegration?: true
  /** The tip is the integration branch's own tip. Present only when so. */
  atIntegrationTip?: true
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
  /** For a merged pull request, the commit the forge says the merge left on the base. */
  mergeCommit?: string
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
  ciSource?: FactSource // `error`: a request about CI failed, or its answer could not be understood. Absent: it was answered.
  requiredUnread?: RequiredRefusal // The forge does not say which checks are required. `ci` is then judged from the checks that reported.
  /** Names of failed CI checks, capped. */
  ciFailing: string[]
  asOf?: { part: ForgePart; at: number } // Not read in this pass: the merge (`pr`) or its CI state (`ci`) is from the last read, at this time.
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
  /**
   * What the findings mean under the owner's merge rules (`standingOf`). Present only for a verdict with
   * findings whose severities could be read; absent means they are taken as blocking.
   */
  standing?: ReviewStanding
}

/**
 * `before-cap`: a whole round before the last one, where every severity the process names blocks.
 * `at-cap`: the last whole round or later, and `delta`: a delta review, where only the severities the
 * process names block, and in a delta only in the changed files. `blocks`: such a finding exists.
 */
export interface ReviewStanding {
  stage: 'before-cap' | 'at-cap' | 'delta'
  blocks: boolean
  /** The caps of the review process the verdict was read with. */
  wholeCap: number
  deltaCap: number
  /** Delta: the place of this review among the delta reviews after the last whole round (1 for the first). */
  deltaNumber?: number
  /** The first finding that blocks, as the reviewer wrote its line; reviewers' text, data only. */
  finding?: string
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
  /** A run of required gates for this work is in progress. */
  running: boolean
  /** Gates that `gates-pass` does not need, have no result for this tip, and can be run now. Absent when not worked out. */
  advisoryDue?: string[]
  /** A run of advisory gates alone is in progress for this session. The work does not wait for it. */
  advisoryRunning?: boolean
  /** Whose gate job takes the one slot of this machine: the label of that session. Absent when the slot is free or a run of this session's required gates has it. */
  slotHeldBy?: string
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
  /** Git filters came or went while the driver read the tree, now or in an earlier look: a program may have run. */
  gitConfigChanged?: true
  /** Orca names no repository for the session, so there is nothing for git to read. */
  noRepository?: true
  /** `'none'`: the forge was asked and has no pull request for the branch. */
  pr: PrFact | 'none' | null
  /** Why `pr` is null: it was not read (`error`), no forge is set up for the host (`unconfigured`), or the origin is not the pinned one (`not-asked`). */
  prSource: FactSource
  /** `prSource` is `error` because a request to the forge failed: how. Absent when the answers did not settle it. */
  prFailure?: ForgeFailure
  /** `'none'`: no verdict exists for the pull request's head. */
  review: ReviewFact | 'none' | null
  reviewSource: FactSource
  gates: GatesFact | null
  /** The session is gone and so is its worktree: nothing about its work can change any more. */
  worktreeGone?: boolean
  /** The worktree's folder does not exist, whether or not the session is still listed (a worktree retired after its work merged). What was finished before stays finished. */
  folderGone?: true
  /** The folder is gone and Orca's list of worktrees, read whole, no longer has it: removed, not unreadable. */
  worktreeUnlisted?: true
  /** The folder is gone but Orca has not confirmed its removal. */
  retirementProblem?: string
  /** The session is gone and its worktree is on this branch now, not on that of the work; empty: on none. `git` then says what was last seen of the work's own branch, or is null. */
  worktreeOn?: string
  /** `file-exists` criteria: path to "exists and is not empty". A path missing here was not looked at. */
  files: Record<string, boolean>
}

/** How the driver reads an agent's last message. It only ever holds a nudge back; it never proves anything. */
export type MessageClass = 'question' | 'waiting-owner' | 'blocker' | 'none'

/** Who a session is, from Orca. */
export interface SessionIdentity {
  /** Earlier paired pauses used the environment display name instead of the host ID. */
  hostLabel?: string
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
  /** Merged without a check it needed, and the owner has not acknowledged that. */
  | 'merged-unverified'
  | 'done'
  | 'round-cap'
  | 'nudge-cap'
  | 'no-rule'
  /** Orca refused several messages to the session in a row. */
  | 'send-refused'
  /** The pull request targets another branch than the work's base. */
  | 'pr-base-mismatch'
  /** The last delta review the owner's process allows still has a blocking finding; the owner decides. */
  | 'delta-cap'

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
  /** Keep a merged worktree pending until retirement is verified. */
  verifyRetirement?: boolean
  /** Retire the worktree of finished work itself once its session, asked to clean up, is done and idle. */
  retireWhenDue?: boolean
  /** Kinds of nudge the owner switched off, by the rule that sends them. Their states, alarms and escalations stay. */
  disabledRules?: ReadonlySet<RuleId>
  /** Paired hosts (by environment name or ID) whose sessions the driver does not read. Empty: every paired host is read. */
  hostsOff?: ReadonlySet<string>
  /** Paired hosts it may act on, by environment name or ID. Empty: a paired host's sessions are only observed. */
  actHosts?: ReadonlySet<string>
  /** Also close finished sessions the owner started by hand (`driverCloseHandStarted`). Off: only agent-launched ones. */
  closeHandStarted?: boolean
}

/** What can keep a due action back, by name, so that the journal can be counted. In the order they are asked, the budgets last. */
export type GuardId =
  | 'mode'
  | 'rule-off'
  | 'project'
  | 'unreachable'
  | 'prompt'
  | 'prompt-unknown'
  | 'owner-question'
  | 'sibling-busy'
  | 'not-idle'
  | 'idle-time'
  | 'draft'
  | 'earlier-action'
  | 'chat' | 'chat-cut'
  | 'dirty'
  | 'gate-slot'
  | 'exit-asked'
  | 'uncertain'
  | 'renudge-time'
  | 'daily-limit'
  | 'nudge-cap'
  | 'send-refused' | 'no-sender' | 'tree-not-clean' | 'retirement'

/** The step the work itself needs next, also while something about the session hides it (a question, a cut-off turn). */
export interface WorkStep {
  rule: RuleId
  progressKey: string
}

export type DriverAction =
  /** A fixed message to the session. */
  | { kind: 'nudge'; rule: RuleId; subject: string; body: string }
  /** Run these gates on `tip` in the session's worktree. */
  | {
      kind: 'run-gates'
      rule: RuleId
      gates: string[]
      tip: string
      /** Only gates the work does not wait for: their result is recorded, and nobody is asked to fix them. */
      advisory?: boolean
    }
  /** Put the session on the list for the supervisor and the owner. Sent to nobody by the driver. */
  | { kind: 'escalate'; rule: RuleId; summary: string }

export interface DriverAlarm {
  /** `stuck`, `stall`, `idle-turns`, `owner-wait`, `nudge-cap`, `round-cap`, `send-refused`, `no-gates`, `gates-unapproved`, `criterion-unverifiable`, `pr-base-mismatch`, `merged-unverified`, `gate-slot`, `git-config-changed`, `reopened`. */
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
  /** The same by name: every guard that keeps the due action back, the first one first. Absent when none does. */
  guards?: GuardId[]
  /** The step the work itself needs next; absent when code has none. */
  workStep?: WorkStep
  alarms: DriverAlarm[]
  /** Hash of the facts the decision rests on. The same key is never nudged more than `maxNudgesPerFacts` times. */
  factsKey: string
  /** The step that is due and the facts it exists to change, as a hash: what the nudge budget is counted by. Absent when no nudge is due. */
  progressKey?: string
  /** The pull request is merged and these criteria were not met by a check of their own. */
  unverified?: CriterionKind[]
}

// ---------------------------------------------------------------------------
// The journal
// ---------------------------------------------------------------------------

/** A session stopped while its work lacks a criterion: what was due and what kept it back, before any message. No text of the session. */
export interface StopNote {
  /** When it stopped, ms since the epoch. */
  since: number
  /** The step the work itself needed; absent when code had none. `progressKey` is what its messages are counted by. */
  step?: RuleId
  progressKey?: string
  /** What kept the message or gate run back, the first one first. */
  guards: GuardId[]
  /** The rule that let the step wait before any guard was asked: a question to the owner, a prompt, a blocker. Absent with no `guards` either: nothing kept the step back. */
  heldByRule?: RuleId
  /** Idle time still to pass before the driver acts, in seconds. */
  idleLeftSeconds: number
  /** How the agent's last messages were read: the class of the one that decides, which is the last one or one of up to three before it. `offer`: a question about a step code knows. `not-read`: Orca gave none, or only the start of a chat's. */
  message: MessageClass | 'offer' | 'not-read'
  /** The session has no work item, and why. There is no step then, and nothing that could keep one back. */
  noWork?: NoWorkCode
}

export interface JournalEntry {
  at: number
  key: string
  label?: string
  from?: WorkState
  to: WorkState
  rule: RuleId
  /** `state`: a state change. `stop`: a session stopped with work left, or without a work item. `owner`: something the owner did in the panel. `forge`: a forge stopped or began to answer. `folder`: the driver closed its folder to others. Otherwise the action kind or `alarm`. */
  event: 'state' | 'forge' | 'folder' | 'nudge' | 'run-gates' | 'escalate' | 'alarm' | 'gate-result' | 'owner' | 'stop' | 'retire' | 'close'
  /** `would`: observe mode, or an action a guard held back. */
  result: 'done' | 'would' | 'failed' | 'unknown'
  mode: DriverMode
  factsKey?: string
  detail?: string
  /** `stop` only. */
  stop?: StopNote
  /** `would` only: the action was due and something held it back, which `detail` names. Absent: it would have gone out now. */
  held?: boolean
  /** A guard checked by the runner after the decision. */
  guard?: GuardId
}

export type { OpenMerge, DriverSessionView, DriverGateView, DriverGateProjectView, DriverGatesView, DriverView, NoWorkCode, WithoutWorkView } from './driver-view-types'
export type { ChatReading, DriverHold, DriverIntent, DriverRecord, DueStep, GateBinding, NudgeRecord, PastWork, RoundCap } from './driver-record-types'

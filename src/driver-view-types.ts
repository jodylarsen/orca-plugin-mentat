/**
 * What the panel shows of the session driver (docs/session-driver.md section 9): the shape of the
 * view the worker sends. Types only; import them from `driver-types.ts`.
 */
import type { ForgeHostView, ForgePart } from './driver-forge-types'
import type { CriterionKind, CriterionResult, DriverHold, DriverMode, GateKind, JournalEntry, RuleId, WorkSource, WorkState } from './driver-types'

/** A merge without all its checks that the owner has not acknowledged: what `driver.acknowledgeMerge` sends back, and what to show of it. */
export interface OpenMerge {
  workKey: string
  workRev: number
  tip: string
  branch: string
  /** Number of the pull request. */
  pr: number
  unverified: CriterionKind[]
}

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
  /** The state is `unknown` only because this was not read in the last pass, so nothing about the work is confirmed. */
  unread?: ForgePart
  /** Only the merge is left, and the driver does not ask for merges: somebody else's step. */
  waitsForMerge?: true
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
  /** Merges of this session, on this branch and on earlier ones, that wait for the owner's acknowledgement; absent when none. */
  openMerges?: OpenMerge[]
  /** Since when nothing moved: the later of `since` and the last progress. What a stall is counted from. */
  quietSince?: number
  /** Since when it waits for what it waits for now, when that is known. */
  waitSince?: number
  /** Said of a repository that is driven under a name another one, which is excluded, has too. */
  nameNote?: string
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
  /** What the approved rules lack by a check made since; they stay in use, completed, until a corrected file is approved. */
  activeProblems?: string[]
}

/**
 * Why a session has no work item, by name, so that the journal can be counted. `main-checkout`: on the
 * base branch in the repository's main checkout; `base-branch`: the same in a worktree of its own;
 * `tree-unknown`: only a git filter could tell whether the worktree has changes, and none is run.
 */
export type NoWorkCode =
  | 'no-repository'
  | 'git-unread'
  | 'main-checkout'
  | 'base-branch'
  | 'no-change'
  | 'distance-unknown'
  | 'tree-unknown'
  | 'no-branch'
  | 'no-base'
  | 'no-criteria'
  | 'other-session'

/** A session the driver leaves alone because it has no work item, and how often it stopped in the last day. */
export interface WithoutWorkView {
  key: string
  label: string
  /** Empty when Orca names no repository. */
  project: string
  code: NoWorkCode
  /** The code in the owner's words. */
  reason: string
  stops: number
  /** The newest stop. */
  lastAt: number
}

export interface PairedWorktree {
  host: string
  worktreeId: string
  project: string
  branch: string
  idleSince: number
  sessions: number
}

export interface DriverView {
  paired?: PairedWorktree[]
  pairedProblems?: string[]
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
  /** Names in the setting or the approved rules that no project of Orca has, or that several have; absent when there are none. */
  projectProblems?: string[]
  /** The driver may act on chats (`driverDriveChats`). */
  driveChats?: boolean
  /** Kinds of nudge the owner switched off (`driverDisabledRules`). */
  disabledRules?: string[]
  /** A pass that has run for too long, and the step it is in; absent when there is none. */
  watchdog?: string
  /** Sessions per state, every state present. */
  counts: Record<string, number>
  /** Sessions with unfinished-looking work and no completion criteria. */
  withoutCriteria: number
  /** Sessions without a work item that stopped in the last day, most stops first, capped. */
  withoutWork?: WithoutWorkView[]
  /** How many there are when `withoutWork` was capped. */
  withoutWorkTotal?: number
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
  /** The forge hosts the last pass read pull requests from, or would have. */
  forges?: ForgeHostView[]
  /** How the last pass learned the messages of the chats Orca lists only in part, and why some are held: the line that says so. */
  chats?: string
  /** For how many sessions whose last message Orca lists whole the last pass read the agent's messages before it: the line that says so. None of them is held. */
  earlierMessages?: string
  /** Messages of the last pass wait because there is no supervisor session to send them as: the line that says so. */
  noSender?: string
  /** The driver closed its own folder, which others could write in, in the last days: the line that says so. */
  folder?: string
  gates: DriverGatesView
  /** Newest first, capped. */
  recent: JournalEntry[]
}

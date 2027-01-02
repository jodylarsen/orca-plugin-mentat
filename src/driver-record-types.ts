/**
 * The record the session driver keeps of one session (docs/session-driver.md, section 6), as it is on
 * disk. Types only; import them from `driver-types.ts`, which exports them too.
 */
import type { IdleTurns } from './driver-idle-turns'
import type { AgentState } from './agent-state'
import type { MergeRead, UnreadStretch } from './driver-forge-types'
import type { CriterionKind, CriterionResult, DriverAction, GateReceipt, RuleId, WorkItem, WorkState } from './driver-types'

/** What a work item remembers of its merges, besides the marks of those without their checks. */
export interface MergeHistory {
  /** Its pull request as last read, when that was merged. */
  mergeRead?: MergeRead
  /** The work's `rev` when those marks last changed: a view of an older one did not show them as they are. */
  marksRev?: number
}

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
  failedReviewHeads?: string[]
  roundsPr?: number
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

/** What the driver read the agent's last messages as, when it had them from the conversation: a chat's last one whole, and the ones before the last. No text of them but the blocker. */
export interface ChatReading {
  /** sha256 of the parts of Orca's list row that say which message it was. */
  message: string
  /** Key of the work it was judged for. */
  work: string
  /** By the rule it gave, or `neither`. */
  as: 'asked-owner' | 'agent-blocked' | 'neither'
  /** The blocker as it is shown, redacted: only for `agent-blocked`. */
  reason?: string
  /** The rule rests on a message before the last one. Never with `neither`. */
  earlier?: true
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
  /** Set when a turn was cut off (restart, error, limit); cleared at any evidence of a newer turn that did not fail. */
  interruptedAt?: number
  /** The tip then: another one is such evidence. */
  interruptedTip?: string
  /** When a cut-off turn was found to be over, while the last turn Orca reported is still that one. */
  interruptionOverAt?: number
  /** Tips whose required gates failed, heads whose CI failed: one fix round each. Newest last, capped. */
  failedGateTips: string[]
  failedCiHeads: string[]
  /** The same for heads whose review, of the whole pull request or of a delta, has findings. Absent when there is none. */
  failedReviewHeads?: string[]
  /** The pull request those heads were in: the newest one. Its merge ends both counts, an earlier one's says nothing. Absent without such heads. */
  roundsPr?: number
  nudges: NudgeRecord[]
  /** Turns that followed a message and changed nothing (`src/driver-idle-turns.ts`). Absent before the first pass that looked. */
  idleTurns?: IdleTurns
  intent: DriverIntent | null
  /** A run of advisory gates alone. Beside `intent`, because it holds no message back. */
  advisoryRun?: DriverIntent
  receipts: GateReceipt[]
  /** Alarms already raised, as `${kind}:${state}:${factsKey}`, so none repeats. Capped. */
  alarmsRaised: string[]
  /** Facts keys already put on the escalation list. Capped. */
  escalated: string[]
  escalationOpen?: true // What the last state that was judged put on that list still held then.
  lastProgressAt: number
  lastSeenAt: number
  /** The session is gone: when its worktree was first seen on another branch. Absent once it is seen back on the branch of the work. */
  leftBranchAt?: number
  /** The nudge the last decision called for, whether it went out or not. */
  step?: DueStep
  roundCap?: RoundCap // The fix-round cap the work is held at.
  unread?: UnreadStretch
  /**
   * The last reading of the conversation. For a chat it stands in while that same message cannot be read whole; for
   * any session, what a message before the last one held it for goes on holding while the conversation cannot be read.
   */
  chatReading?: ChatReading
  /** What the work waits for in its state (the rule, and which of its reasons) and since when. Only in a state that can stall. */
  wait?: { on: string; since: number }
  /** Criteria the merge went ahead without (`DriverDecision.unverified`). */
  unverified?: CriterionKind[]
  /** The gates of this tip are due and wait for the one gate slot of the machine. */
  slotWait?: { since: number; tip: string }
  /** Until when time passed that does not count towards a stall: a wait for the gate slot, a run of the work's own gates, or a merge of another session that waits for the owner. */
  excusedUntil?: number
  /** The stop of the session that is in the journal already: its status and since when. */
  notedStop?: { status: AgentState; at: number }
  /** When the session stopped without a work item, in the last day, oldest first, capped. */
  noWorkStops?: number[]
  holds?: DriverHold[] // What the owner can lift, as of the last decision; absent when nothing.
  pastWork?: PastWork[] // Newest last, capped.
  /** Increases on every write; a writer that read an older `rev` does not overwrite. */
  rev: number
}

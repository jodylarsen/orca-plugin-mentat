/**
 * The one definition of the states a session's work can be in (docs/session-driver.md, section 4):
 * labels, meanings, entry conditions, the edges of the diagram, the order the panel lists them in,
 * and what kind of change one state after another is. The rules that pick a state are in
 * `session-driver.ts`.
 */
import type { RuleId, WorkState } from './driver-types'
import type { StateMachineView } from './protocol'
import { ANY_STATE } from './session-states'

export interface WorkStateDef {
  /** The words the panel shows for this state. */
  label: string
  /** One sentence, in plain language, for the owner. */
  meaning: string
  /** The facts that put work in this state. */
  enterWhen: string
}

// Keyed by WorkState so the compiler rejects a missing or an invented state.
const STATES: Record<WorkState, WorkStateDef> = {
  needs_commit: {
    label: 'needs a commit',
    meaning: 'The agent stopped with changes it has not committed.',
    enterWhen: 'The session is idle and its worktree has modified or untracked files.'
  },
  gates_due: {
    label: 'gates due',
    meaning: 'The quality gates have not run on the latest commit.',
    enterWhen: 'The tree is clean and a required gate has no receipt for the tip.'
  },
  gates_running: {
    label: 'gates running',
    meaning: 'Mentat is running the quality gates on the latest commit.',
    enterWhen: 'A gate run for this work is in progress.'
  },
  gates_failed: {
    label: 'gates failed',
    meaning: 'A required quality gate failed and the agent has to fix it.',
    enterWhen: 'A required gate failed on the tip and the gate rounds are not used up.'
  },
  needs_push: {
    label: 'needs a push',
    meaning: 'The commits exist only in the worktree.',
    enterWhen: 'No branch of origin that belongs to the work has the latest commit.'
  },
  needs_pr: {
    label: 'needs a pull request',
    meaning: 'The branch is pushed and has no pull request.',
    enterWhen: 'The forge was asked and has no pull request for the branch.'
  },
  ci_pending: {
    label: 'waiting for CI',
    meaning: 'The forge is still checking the pull request.',
    enterWhen: 'CI is running on the head of the pull request, or the forge does not have the local tip yet.'
  },
  conflict: {
    label: 'merge conflict',
    meaning: 'The pull request cannot be merged until the agent resolves a conflict.',
    enterWhen: 'The forge reports a conflict with the base branch.'
  },
  ci_failed: {
    label: 'CI failed',
    meaning: 'CI failed on the pull request and the agent has to fix it.',
    enterWhen: 'CI failed on the exact head and the CI rounds are not used up.'
  },
  review_due: {
    label: 'review due',
    meaning: 'The pull request has not been reviewed as it is now.',
    enterWhen: 'No finished review verdict exists for the exact head of the pull request.'
  },
  review_findings: {
    label: 'review findings',
    meaning: 'The review found problems and the agent has to fix them.',
    enterWhen: 'The verdict for the exact head has findings and the review rounds are not used up.'
  },
  pr_draft: {
    label: 'draft pull request',
    meaning: 'The pull request passes its checks and is still marked as a draft.',
    enterWhen: 'Every earlier criterion is met and the pull request is a draft.'
  },
  merge_ready: {
    label: 'ready to merge',
    meaning: 'Everything before the merge is done.',
    enterWhen: 'Every criterion before the merge is met and the work is not merged.'
  },
  unfinished: {
    label: 'unfinished',
    meaning: 'The agent stopped without producing a file the work has to deliver.',
    enterWhen: 'A file named in the completion criteria is missing or empty.'
  },
  merged: {
    label: 'merged',
    meaning: 'The work is merged and its session is still open.',
    enterWhen: 'Every criterion is met, a merge among them, and Orca still lists the session.'
  },
  done: {
    label: 'done',
    meaning: 'Every completion criterion is met.',
    enterWhen: 'Every criterion is met and there is no session left to close out.'
  },
  working: {
    label: 'working',
    meaning: 'The agent is in the middle of a turn.',
    enterWhen: 'Orca reports the session as working.'
  },
  needs_owner: {
    label: 'needs the owner',
    meaning: 'The session is waiting for an answer from the owner.',
    enterWhen: 'A permission prompt or an owner question is open, the last message asks something, or only acceptance is missing.'
  },
  interrupted: {
    label: 'interrupted',
    meaning: "The agent's last turn was cut off before it ended.",
    enterWhen: 'The turn failed or was interrupted, or the machine or Orca restarted while the agent was working.'
  },
  session_lost: {
    label: 'session lost',
    meaning: 'The work is unfinished and its session cannot be reached.',
    enterWhen: 'Orca no longer lists the session, or cannot reach it, and a criterion is not met.'
  },
  blocked: {
    label: 'blocked',
    meaning: 'Mentat has no further step for this work, so the supervisor or the owner decides.',
    enterWhen: 'The agent reports a blocker, a round or nudge cap is reached, or a criterion can never be checked.'
  },
  unknown: {
    label: 'unknown',
    meaning: 'Mentat could not read a fact it needs to tell where the work stands.',
    enterWhen: 'Reading git, the forge, the review verdict or the gate plan failed.'
  },
  paused: {
    label: 'paused',
    meaning: 'The owner paused the project or the agent.',
    enterWhen: 'The project or the agent is on the pause list.'
  },
  unmanaged: {
    label: 'not driven',
    meaning: 'The driver leaves this session alone.',
    enterWhen: 'The session has a role of its own, its project is excluded, or it has no work item.'
  }
}

export const WORK_STATES: readonly WorkState[] = Object.keys(STATES) as WorkState[]

// Keyed by RuleId for the same reason.
const RULES: Record<RuleId, true> = {
  role: true, 'no-work': true, paused: true, 'permission-wait': true, 'owner-question': true, 'asked-owner': true, 'owner-accept': true,
  'agent-blocked': true, working: true, stuck: true, interrupted: true, 'session-lost': true, 'facts-unknown': true, unverifiable: true,
  continue: true, commit: true, 'run-gates': true, 'gates-running': true, 'fix-gates': true, push: true, 'open-pr': true, 'pr-closed': true,
  'resolve-conflict': true, 'wait-ci': true, 'fix-ci': true, 'run-review': true, 'fix-review': true, undraft: true, merge: true,
  'exit-routine': true, 'merged-unverified': true, done: true, 'round-cap': true, 'nudge-cap': true, 'no-rule': true, 'send-refused': true,
  'pr-base-mismatch': true
}
/** The names of the rules, to check what a file says. */
export const RULE_IDS: readonly RuleId[] = Object.keys(RULES) as RuleId[]

export interface WorkTransition {
  from: WorkState | typeof ANY_STATE
  to: WorkState
  /** What happened, as written on the arrow. */
  label: string
}

/** The edges the diagram shows: the forward path, the fix loops, and what can happen in any state. */
export const WORK_TRANSITIONS: readonly WorkTransition[] = [
  { from: 'needs_commit', to: 'gates_due', label: 'committed' },
  { from: 'gates_due', to: 'gates_running', label: 'gates start' },
  { from: 'gates_running', to: 'needs_push', label: 'gates pass' },
  { from: 'needs_push', to: 'needs_pr', label: 'pushed' },
  { from: 'needs_pr', to: 'ci_pending', label: 'PR opened' },
  { from: 'ci_pending', to: 'review_due', label: 'CI green' },
  { from: 'review_due', to: 'pr_draft', label: 'review clean' },
  { from: 'pr_draft', to: 'merge_ready', label: 'marked ready' },
  { from: 'merge_ready', to: 'merged', label: 'merged' },
  { from: 'merged', to: 'done', label: 'session closed' },
  { from: 'gates_running', to: 'gates_failed', label: 'gate fails' },
  { from: 'gates_failed', to: 'needs_commit', label: 'fixing' },
  { from: 'ci_pending', to: 'ci_failed', label: 'CI fails' },
  { from: 'ci_failed', to: 'needs_commit', label: 'fixing' },
  { from: 'review_due', to: 'review_findings', label: 'findings' },
  { from: 'review_findings', to: 'needs_commit', label: 'fixing' },
  { from: 'ci_pending', to: 'conflict', label: 'base moved' },
  { from: 'conflict', to: 'needs_commit', label: 'resolving' },
  { from: ANY_STATE, to: 'working', label: 'turn starts' },
  { from: ANY_STATE, to: 'paused', label: 'owner pauses' },
  { from: ANY_STATE, to: 'needs_owner', label: 'asks the owner' },
  { from: ANY_STATE, to: 'interrupted', label: 'turn cut off' },
  { from: ANY_STATE, to: 'session_lost', label: 'session gone' },
  { from: ANY_STATE, to: 'blocked', label: 'no step left' },
  { from: ANY_STATE, to: 'unknown', label: 'read fails' },
  { from: ANY_STATE, to: 'unmanaged', label: 'no work item' },
  { from: ANY_STATE, to: 'unfinished', label: 'file missing' }
]

/** The definition as plain JSON, for the panel's state diagram. */
export function workStateMachineView(): StateMachineView {
  return {
    id: 'work-state',
    title: 'Work state',
    note: 'The driver works the state out again from facts on every pass, so work can skip states its criteria do not need.',
    initial: null,
    anyState: ANY_STATE,
    states: WORK_STATES.map((id) => ({ id, ...STATES[id] })),
    transitions: WORK_TRANSITIONS.map((t) => ({ ...t }))
  }
}

/** Never throws: a stored state can be a word nobody knows. */
export function workStateLabel(state: WorkState): string {
  return Object.hasOwn(STATES, state) ? STATES[state].label : STATES.unknown.label
}

// The same as a clause that fits "... when it was last read".
const WAS: Record<WorkState, string> = {
  needs_commit: 'the work needed a commit',
  gates_due: 'the quality gates were due',
  gates_running: 'the quality gates were running',
  gates_failed: 'a quality gate had failed',
  needs_push: 'the work needed a push',
  needs_pr: 'the work needed a pull request',
  ci_pending: 'the work was waiting for CI',
  conflict: 'the pull request had a merge conflict',
  ci_failed: 'CI had failed',
  review_due: 'a review was due',
  review_findings: 'the review had findings',
  pr_draft: 'the pull request was a draft',
  merge_ready: 'the work was ready to merge',
  unfinished: 'the work was unfinished',
  merged: 'the work was merged',
  done: 'the work was done',
  working: 'the session was working',
  needs_owner: 'the session was waiting for the owner',
  interrupted: "the session's last turn had been cut off",
  session_lost: 'the session was lost',
  blocked: 'the work was blocked',
  unknown: 'the state was not known',
  paused: 'the work was paused',
  unmanaged: 'the session was not driven'
}

/** What a remembered state was, as a clause. Never throws, like `workStateLabel`. */
export function workStateWas(state: WorkState): string {
  return Object.hasOwn(WAS, state) ? WAS[state] : WAS.unknown
}

/** Panel order: who needs a person first, then a nudge, then waiting, then nothing to do. */
const URGENCY: readonly (readonly WorkState[])[] = [
  ['blocked'],
  ['session_lost'],
  ['unknown'],
  ['needs_owner'],
  [
    'interrupted',
    'merge_ready',
    'gates_failed',
    'ci_failed',
    'conflict',
    'review_findings',
    'review_due',
    'pr_draft',
    'needs_pr',
    'needs_push',
    'needs_commit',
    'unfinished'
  ],
  ['gates_due', 'gates_running', 'ci_pending'],
  ['working'],
  ['paused'],
  ['merged'],
  ['done'],
  ['unmanaged']
]

/** Lower is shown first. */
export function workStateUrgency(state: WorkState): number {
  const rank = URGENCY.findIndex((group) => group.includes(state))
  return rank === -1 ? URGENCY.length : rank
}

/**
 * States with something to do or to wait for: when one lasts `stallMinutes` without progress, one
 * alarm says so and the session is listed for a decision. `gates_running` has its own time limits,
 * and `blocked` and `session_lost` are listed at once.
 */
export const STALL_STATES: ReadonlySet<WorkState> = new Set<WorkState>([
  'needs_commit',
  'gates_due',
  'gates_failed',
  'needs_push',
  'needs_pr',
  'conflict',
  'ci_pending',
  'ci_failed',
  'review_due',
  'review_findings',
  'pr_draft',
  'merge_ready',
  'unfinished',
  'interrupted',
  'needs_owner',
  'merged',
  'unknown'
])

/** Whether a state in which nothing moved since `quietSince` has lasted too long: at the full `stallMinutes`, not before. */
export function hasStalled(quietSince: number, { now, stallMinutes }: { now: number; stallMinutes: number }): boolean {
  return now - quietSince >= stallMinutes * 60_000
}

/** Work that waits for somebody else's merge is listed once it has waited this long. */
export const MERGE_WAIT_LONG_MINUTES = 24 * 60

/** The pipeline in order. A state missing here holds the work where it is. */
const PIPELINE: readonly WorkState[] = [
  'needs_commit',
  'gates_due',
  'gates_running',
  'gates_failed',
  'needs_push',
  'needs_pr',
  'ci_pending',
  'conflict',
  'ci_failed',
  'review_due',
  'review_findings',
  'pr_draft',
  'merge_ready',
  'unfinished',
  'merged',
  'done'
]
const FINISHED: ReadonlySet<WorkState> = new Set<WorkState>(['merged', 'done'])

export type TransitionKind = 'first' | 'same' | 'forward' | 'back' | 'hold' | 'reopen'

/** What a change of state means. `reopen`: work that counted as finished has a step to do again. */
export function transitionKind(from: WorkState | undefined, to: WorkState): TransitionKind {
  if (from === undefined) return 'first'
  if (from === to) return 'same'
  const toRank = PIPELINE.indexOf(to)
  if (toRank === -1) return 'hold'
  if (FINISHED.has(from) && !FINISHED.has(to)) return 'reopen'
  // Coming out of a hold has rank -1, so it counts as forward.
  return toRank > PIPELINE.indexOf(from) ? 'forward' : 'back'
}

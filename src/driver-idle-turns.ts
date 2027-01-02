/**
 * Turns that change nothing (docs/session-driver.md). A session that is mailed or nudged, runs a turn and
 * leaves commit, pull request, review and owner questions as they were has read its mail and not acted.
 * Pure: the caller passes what it read, and gets the counter for the record.
 */

/** Idle turns after a message that make news. */
export const IDLE_TURNS_AT = 2

export interface IdleTurns {
  /** What counted as progress when the count began; another key starts it again. */
  key: string
  turns: number
  /** The end of the newest turn looked at, so that no turn counts twice. */
  countedEnd: number
  /** When the stretch began: the end of the turn at which the key last changed. The alarm is told once for each stretch. */
  since: number
}

export interface ProgressParts {
  tip?: string
  prHead?: string
  prMerged?: boolean
  reviewHead?: string
  ownerQuestionOpen: boolean
  /** Files changed and files not tracked in the worktree: work that is not committed yet is still work. */
  dirty?: number
  untracked?: number
  /** Commits `origin` lacks of the branch, and whether it has the branch: a push is progress. */
  ahead?: number | null
  pushed?: boolean
  /** What the driver checks of the work: the criteria as `id:status`, and the gates' due list. A step that moves one of them is acting. */
  checks?: string
}

/** Everything a turn may change that counts as acting. */
export const progressKeyOf = (p: ProgressParts): string =>
  JSON.stringify([p.tip ?? '', p.prHead ?? '', p.prMerged === true, p.reviewHead ?? '', p.ownerQuestionOpen, p.dirty ?? -1, p.untracked ?? -1, p.ahead ?? -1, p.pushed === true, p.checks ?? ''])

export interface IdleTurnInput {
  before?: IdleTurns
  progressKey: string
  /** When the newest turn Orca reported ended. */
  lastTurnEndedAt?: number
  /** The turn was cut off (a limit, an error, a restart): it is looked at, and never counted as one that ignored its mail. */
  interrupted?: boolean
  /** When the newest message the driver knows it sent (a recorded nudge) went out. Mail that other sessions send is not a fact the driver has. */
  lastMessageAt?: number
}

/** The counter after this pass. A turn counts when a message came after the last counted turn and before this one ended. */
export function trackIdleTurns({ before, progressKey, lastTurnEndedAt, lastMessageAt, interrupted = false }: IdleTurnInput): IdleTurns {
  // A turn end that lies before one already looked at is a clock or a list that went back: never counted twice.
  const ended = Math.max(lastTurnEndedAt ?? 0, before?.countedEnd ?? 0)
  if (!before || before.key !== progressKey) return { key: progressKey, turns: 0, countedEnd: ended, since: ended }
  if (ended <= before.countedEnd) return before
  const answered = !interrupted && lastMessageAt !== undefined && lastMessageAt >= before.countedEnd && lastMessageAt < ended
  return { ...before, turns: before.turns + (answered ? 1 : 0), countedEnd: ended }
}

/** The alarm's text: what happened and the step to take. Fixed words; it quotes only the count. */
export const idleTurnsDetail = ({ turns }: IdleTurns): string =>
  `${turns} turns after a message left the commit, pull request, review and owner questions as they were: the session reads mail but does not act. Next step: send a direct terminal prompt, or replace the session once the worktree is checked for work that is not committed`

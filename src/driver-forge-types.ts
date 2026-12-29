/**
 * How the session driver's reads of a forge ended (docs/session-driver.md section 2). Types only.
 * None of them has a token, a request header or the text of an answer in it.
 */
import type { PrFact, WorkState } from './driver-types'

/**
 * `ok`: the fact was read. `error`: the read failed, try again next pass. `unconfigured`: nothing can read it
 * until the owner sets it up. `not-asked`: the worktree's origin is not the repository the project's rules name.
 */
export type FactSource = 'ok' | 'error' | 'unconfigured' | 'not-asked'

/** Part of a session's facts: why nothing is known of the work, when the project's rules are for another repository than the worktree's origin. */
export interface PinFact {
  pinProblem?: string
}

/**
 * Why a request brought no fact. `unreachable`: network, TLS, a timeout or a server error. `refused`:
 * the forge does not let the token see it (HTTP 401, 403, 404). `limited`: too many requests.
 * `notUnderstood`: an answer in a form the driver cannot read.
 */
export type ForgeFailure = 'unreachable' | 'refused' | 'limited' | 'notUnderstood'

/** `notSetUp`: no request went out, because the host has no forge or no token. */
export type ForgeOutcome = 'answered' | ForgeFailure | 'notSetUp'

/**
 * The status with which GitHub did not give the list of required checks. A standing answer and no failure.
 * 403: the token may not read it. 404: the base branch has no protection, or the token may not read it.
 */
export type ProtectionRefusal = 403 | 404

/**
 * The same of one pull request. `blocked`: every check that reported is fine, but GitHub blocks the merge, so
 * something required is missing. `undecided`: they are fine, but GitHub has not worked out whether it blocks.
 */
export type RequiredRefusal = ProtectionRefusal | 'blocked' | 'undecided'

/** What became of the reads of one pass at one forge host. */
export interface ForgeHostReads extends Record<ForgeOutcome, number> {
  host: string
  /** Why the most frequent failure happened: redacted, cut to one short line. */
  reason?: string
  /** The forge did not say which checks are required; 403 when both were given. */
  requiredUnread?: ProtectionRefusal
}

/** The same with what has to be known from one pass to the next; kept in the heartbeat. */
export interface ForgeHealth extends ForgeHostReads {
  /** The failure the journal told of last; absent while the forge answers. */
  condition?: ForgeFailure
  /** Passes in a row in which requests went out and none was answered. */
  silentPasses: number
  /** The forge has answered the driver at least once. */
  heard?: boolean
  /** The owner was notified of the outage that lasts. */
  told?: boolean
}

/** One forge host on the Driver tab. */
export interface ForgeHostView extends ForgeHostReads {
  /** What is wrong, in the owner's words. */
  problem?: string
  /** Something to know that is no fault: no forge is set up for this host, or it does not say which checks are required. */
  note?: string
}

/** What has a request of its own, so that it can fail alone: the pull request itself, its CI, its review. */
export type ForgePart = 'pr' | 'ci' | 'review'

/**
 * The merged pull request of a work item as the forge last reported it: the one fact about a pull request
 * that cannot become untrue. It counts only for the tip and the base it was read at.
 */
export interface MergeRead {
  pr: PrFact
  tip: string
  /** The base of the work then. */
  base: string
  /** The repository it was read in; null when git named none. */
  repo: string | null
  at: number
}

/** A stretch of passes in which something the work needs of the forge was not read. */
export interface UnreadStretch {
  tip: string
  /** The first pass at this tip whose state was `unknown` for it, or in which finished work showed what its session says. */
  since: number
  /** The work was finished when it was last read, and nothing read since says otherwise. */
  finished?: 'merged' | 'done'
  /** Only while the state is `unknown` for it: what was not read, and the state before with its tip. The record's clocks are still those of that state. */
  held?: { part: ForgePart; from: WorkState; fromTip?: string }
}

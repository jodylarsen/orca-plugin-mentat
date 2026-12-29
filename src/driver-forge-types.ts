/**
 * How the session driver's reads of a forge ended (docs/session-driver.md section 2). Types only.
 * None of them has a token, a request header or the text of an answer in it.
 */
import type { RuleId, WorkState } from './driver-types'

/**
 * `ok`: the fact was read. `error`: the read failed, try again next pass. `unconfigured`: nothing can read it
 * until the owner sets it up. `not-asked`: the worktree's origin is not the repository the project's rules name.
 */
export type FactSource = 'ok' | 'error' | 'unconfigured' | 'not-asked'

/**
 * Why a request brought no fact. `unreachable`: network, TLS, a timeout or a server error. `refused`:
 * the forge does not let the token see it (HTTP 401, 403, 404). `limited`: too many requests.
 * `notUnderstood`: an answer in a form the driver cannot read.
 */
export type ForgeFailure = 'unreachable' | 'refused' | 'limited' | 'notUnderstood'

/** `notSetUp`: no request went out, because the host has no forge or no token. */
export type ForgeOutcome = 'answered' | ForgeFailure | 'notSetUp'

/** What became of the reads of one pass at one forge host. */
export interface ForgeHostReads extends Record<ForgeOutcome, number> {
  host: string
  /** Why the most frequent failure happened: redacted, cut to one short line. */
  reason?: string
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
  /** Something to know that is no fault: no forge is set up for this host. */
  note?: string
}

/** What has a request of its own, so that it can fail alone: the pull request itself, its CI, its review. */
export type ForgePart = 'pr' | 'ci' | 'review'

/** The last decision about a work item made without a loss. A pass that lost a part it read makes no other one. */
export interface LastRead {
  tip: string
  /** The base and the revision of the work it was made for. */
  base: string
  rev: number
  rule: RuleId
  state: WorkState
  /** A hash of what makes it the same decision. */
  about: string
  /** The parts the criteria rest on that were read. */
  read: ForgePart[]
  /** Nothing was left to do for any criterion. */
  finished?: true
  /** The pull request that had delivered the work. */
  mergedPr?: number
}

/** A part whose request fails now although the remembered decision read it. */
export interface LostPart {
  part: ForgePart
  tip: string
  /** The first pass that lost it. */
  since: number
  /** The state before that, while the state is `unknown` for this alone. The record's clocks are still those of this state. */
  from?: WorkState
}

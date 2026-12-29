/**
 * How the session driver's reads of a forge ended (docs/session-driver.md section 2). Types only.
 * None of them has a token, a request header or the text of an answer in it.
 */

/** `ok`: the fact was read. `error`: the read failed, try again next pass. `unconfigured`: nothing can read it until the owner sets it up. */
export type FactSource = 'ok' | 'error' | 'unconfigured'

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
  /** The forge has answered since the owner was last notified about it. */
  heard?: boolean
}

/** One forge host on the Driver tab. */
export interface ForgeHostView extends ForgeHostReads {
  /** What is wrong, in the owner's words. */
  problem?: string
  /** Something to know that is no fault: no forge is set up for this host. */
  note?: string
}

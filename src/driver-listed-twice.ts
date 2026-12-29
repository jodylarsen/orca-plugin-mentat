/**
 * Sessions Orca lists twice with different facts (docs/session-driver.md section 3): what is kept of
 * their rows, and the words for it. Pure. Which row is right cannot be told, so such a session carries
 * no work, and its worktree is held as soon as one of its rows leaves a doubt.
 */
import type { SessionFact } from './driver-types'

export interface DoubleListing {
  /** What the rows agree on: the one row that stands for the session in the list. */
  agent: unknown
  /** The rows as Orca gave them. */
  rows: readonly unknown[]
}

/** Part of a session's facts: the session that holds its worktree is one Orca lists twice. */
export interface SiblingListing {
  siblingListedTwice?: true
  /** What holds a session of this worktree that Orca lists twice. The work it had stays with it. */
  doubleHeld?: DoubleHold
}

/** `not-known`: the pauses and questions could not be read. */
export type DoubleHold = 'paused' | 'owner-question' | 'not-known'

/** Why a session without work of its own gets none in such a worktree. */
export const DOUBLE_HOLD_TEXT: Readonly<Record<DoubleHold, string>> = {
  paused: 'Another session in this worktree is paused, and Orca lists it twice, so its work stays with it.',
  'owner-question': 'An owner question is open from another session in this worktree, and Orca lists it twice, so its work stays with it.',
  'not-known': 'It is not known whether another session in this worktree, which Orca lists twice, is paused or waits for the owner.'
}

/** Why the guard `sibling-busy` holds. No name: which of the two titles is right is not known either. */
export const siblingReason = ({ siblingListedTwice }: SessionFact & SiblingListing): string =>
  siblingListedTwice ? 'Orca lists another session in this worktree twice with different facts, so it counts as busy' : 'another session in this worktree is in a turn or waits for input'

/** What a stall alarm adds while such a session holds the worktree, or ''. */
export const siblingNote = (session: SessionFact & SiblingListing): string => (session.siblingListedTwice ? ` Held back: ${siblingReason(session)}.` : '')

/** The line for the Driver tab; none without such sessions. */
export const doubleListingProblems = (count: number): string[] =>
  count === 0 ? [] : [`Orca lists ${count === 1 ? '1 session' : `${count} sessions`} twice with different facts; the driver leaves ${count === 1 ? 'it' : 'them'} alone and may hold back other sessions in the same worktree`]

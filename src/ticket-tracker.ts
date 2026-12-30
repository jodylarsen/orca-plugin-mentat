/**
 * What publishing tickets needs from a tracker (ticket-publish.ts). The order, the record, what is sent twice and
 * what never are the publisher's; a tracker reads and makes single calls (ticket-github.ts, ticket-forgejo.ts).
 * Types only.
 */
import type { FailureKind } from './github-cli.ts'

export interface TrackerFailure {
  ok: false
  /** What it means for calling again. */
  kind: FailureKind
  status: number | null
  /** In words an agent may read. */
  problem: string
  /** Whether the call certainly made nothing. */
  madeNothing: boolean
}

export type TrackerAnswer<T> = { ok: true; value: T } | TrackerFailure

/** Asked right before every call: the milliseconds it may take. Throws when the publisher's time or its lock is gone. */
export type Turn = () => number

export interface IssueRef {
  number: number
  url: string
}

export interface IssueTracker {
  /** How answers and refusals call it. */
  name: string
  /** `OWNER/REPO`. */
  repo: string
  /** The repository as the record names it (`issueOf` of ticket-record.ts). */
  recordRepo: string
  /** Throws `TaskRefused` when the account may not be used. */
  requireAccount: (turn: Turn) => Promise<void>
  readRepository: (turn: Turn) => Promise<TrackerAnswer<{ fullName: string; takesIssues: boolean }>>
  /** The issue whose text holds `marker` among the newest ones, or null. */
  findIssue: (marker: string, turn: Turn) => Promise<TrackerAnswer<IssueRef | null>>
  /** Makes one issue, in one call. Null when the answer does not say which. */
  createIssue: (title: string, body: string, limitMs: number) => Promise<TrackerAnswer<IssueRef | null>>
  /** `isHere` is false for an issue that belongs to another repository by now. */
  readIssue: (number: number, turn: Turn) => Promise<TrackerAnswer<{ id: number; isHere: boolean; body: string }>>
  /** The numbers of the issues of this repository that block this one, at least those of `wanted` that do. */
  readBlockers: (number: number, wanted: readonly number[], turn: Turn) => Promise<TrackerAnswer<ReadonlySet<number>>>
  /** `repositoryName` is the full name the tracker itself gives the repository. */
  addBlocker: (number: number, blocker: { number: number; id: number }, repositoryName: string, turn: Turn) => Promise<TrackerAnswer<null>>
}

/** How many of the newest issues are searched for a marker. */
export const LOOKUP_LIMIT = 100

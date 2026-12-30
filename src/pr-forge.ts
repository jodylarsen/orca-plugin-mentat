/**
 * What `pr_open` needs from a forge (pr-mcp.ts). The order of the steps, every condition and every refusal are
 * the tool's; a forge only reads and makes one call to open (pr-github.ts, pr-forgejo.ts). Types only.
 */

/** The work a pull request is for. */
export interface PullWork {
  root: string
  head: string
  branch: string
  /** The branch of origin the work goes into. */
  base: string
  mergeBase: string
}

export interface OpenPr {
  number: number
  url: string
  /** The commit the forge has it at. */
  head: string
  /** Whether the forge shows it as a draft; undefined where the forge takes that from the call. */
  isDraft?: boolean
}

export interface NewPull {
  title: string
  body: string
  draft: boolean
}

export type Read<T> = { ok: true; value: T } | { ok: false; problem: string }

export interface PullForge {
  /** How the refusals call it. */
  name: string
  repo: string
  /** Throws `TaskRefused` when the account may not be used. Asked before everything else. */
  requireAccount: () => Promise<void>
  /** Runs `open`, which opens one and reads it back. Throws `TaskRefused` instead when no other pull request may be opened; no other call of this tool opens one between the look and the end of `open`. */
  withRoom: <T>(open: () => Promise<T>) => Promise<T>
  /** The open pull request of the work's branch into its base, from this repository and not from a fork; null when there is none. */
  findOpen: (work: PullWork) => Promise<Read<OpenPr | null>>
  /** The pull request with this number, or null when it cannot be read or is not the open one of this work. */
  read: (work: PullWork, number: number) => Promise<OpenPr | null>
  /** The commit a branch has on the forge; null when it has no such branch. */
  branchTip: (branch: string) => Promise<Read<string | null>>
  /** Whether the merge base of this commit of the base branch and the work's head is the reviewed one, and what the changes start from otherwise. */
  compare: (work: PullWork, tip: string) => Promise<Read<{ isReviewed: true } | { isReviewed: false; since: string }>>
  /** Makes the one call that opens it. `opened` is what the answer names, `ended` whether the call itself succeeded. */
  open: (work: PullWork, pull: NewPull) => Promise<{ opened: { number: number; url: string } | null; ended: boolean; problem: string }>
}

export const COMMIT_RE = /^[0-9a-f]{40,64}$/

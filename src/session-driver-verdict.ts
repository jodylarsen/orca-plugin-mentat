/**
 * What one rule of the session driver says (docs/session-driver.md, section 4), and the key of the news a
 * verdict is. The rule table and the rules about the agent's words share them.
 */
import { createHash } from 'node:crypto'
import type { ForgePart } from './driver-forge-types'
import type { GitFact, RoundCap, RuleId, WorkItem, WorkState } from './driver-types'
import type { Due } from './session-driver-guards'

/** What one rule says, before the guards. */
export interface Verdict {
  state: WorkState
  rule: RuleId
  reason: string
  next?: string
  due?: Due
  /** Alarm kind that goes with the rule. */
  alarm?: string
  /** Code has no further step: on the list at once. Other states get there when they stall. */
  escalate?: true
  /** An interrupted turn: the rule of the step that follows it. That step's nudge cap holds here too. */
  then?: RuleId
  /** The fix-round cap this verdict rests on. */
  cap?: RoundCap
  /**
   * What the news is about: no alarm and no escalation repeats for one key. Every verdict that escalates
   * sets it, from the work, the tip and what its own rule read (`newsAbout`), so that a forge that stops
   * answering, or answers again, is no news about it. Without one it is all the facts.
   */
  newsKey?: string
  /** Which of the rule's reasons this is, when it has several: the stall time starts again with another one. */
  wait?: 'head' | 'ci' | 'blocked' | 'mergeable' | 'whole-review' | 'merge-base'
  /** The state is `unknown` because this was not read from the forge. */
  unread?: ForgePart
  /** The words that give this verdict stand in a message of the agent before its last one. */
  earlier?: true
}

/** The key of news about one tip of one work item. `read`: the facts the verdict rests on besides these two. */
export function newsAbout(what: string, work: WorkItem | null, git: Pick<GitFact, 'tip'> | null, ...read: readonly unknown[]): string {
  return `${what}:${createHash('sha256').update(JSON.stringify([work?.key, git?.tip, ...read])).digest('hex').slice(0, 16)}`
}

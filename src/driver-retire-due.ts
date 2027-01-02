/**
 * Retiring the worktree of finished work when the session no longer acts (docs/session-driver.md, "Retirement
 * when it is due"). The nudge that asks the session to clean up stays the first step. When it was sent for this
 * very tip and the session has been done for one idle window since, the driver retires the worktree itself through
 * the retirement tool, with every check that tool makes. Pure: the decision only; the call is made in the runner.
 */
import type { ActSettings } from './driver-shared-names'
import { isObserved, isPaused } from './session-driver-guards'
import type { DriverDecision, DriverSettings, GitFact, SessionFacts } from './driver-types'
import type { DriverRecord } from './driver-record-types'

const MINUTE_MS = 60_000

export interface RetireDueInput {
  settings: ActSettings & Pick<DriverSettings, 'idleMinutes' | 'retireWhenDue'>
  project: string
  decision: Pick<DriverDecision, 'state' | 'rule'>
  record: DriverRecord
  facts: Pick<SessionFacts, 'session' | 'holds'> & { git: Pick<GitFact, 'branch' | 'tip' | 'treeUnknown'> | null }
  now: number
}

/** The branch and tip to retire, or null when nothing is due. Never a reason to nudge; only a reason to act on what was already asked. */
export function retireDueTarget({ settings, project, decision, record, facts, now }: RetireDueInput): { branch: string; tip: string } | null {
  if (settings.retireWhenDue !== true || isObserved(settings, project)) return null
  const { work } = record
  const { git, session, holds } = facts
  if (!work || !git || !git.branch || !git.tip || git.treeUnknown !== undefined) return null
  // Only finished work whose cleanup was asked of the session for this tip.
  if (!(decision.state === 'merged' || decision.rule === 'exit-routine') || work.exitAskedTip !== git.tip) return null
  // The newest cleanup nudge decides: a later one that was refused means the session was not asked.
  const asked = [...record.nudges].reverse().find((n) => n.rule === 'exit-routine')
  if (!asked || asked.result === 'failed' || now - asked.at < settings.idleMinutes * MINUTE_MS) return null
  // The session was listed, is done, and has said or held nothing since: only then did the nudge bring nothing.
  // The owner's draft is not a fact of the pass (it is read only when a message is due), so the runner reads it live right before retiring;
  // one the pass did see is still respected.
  if (!session.present || session.status !== 'done' || session.permissionWait !== false || session.ownerDraft === true) return null
  if (session.siblingBusy === true || holds.ownerQuestionOpen || isPaused(holds)) return null
  if (now - Math.max(session.statusSince, session.lastTurnEndedAt ?? 0) < settings.idleMinutes * MINUTE_MS) return null
  return { branch: git.branch, tip: git.tip }
}

/** What `retireNow` answers while another retirement run is in progress: nothing was tried. */
export const RETIRE_BUSY = 'another retirement run is in progress'

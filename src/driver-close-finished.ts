/**
 * Which finished sessions the driver closes (items E and F of the cleanup fixes). Pure: every fact is
 * given, and a fact that was not read keeps the session open. A session is closed only when the rules
 * say it has no work item (`no-work`: no repository, a main checkout, a research or status session, or
 * a duplicate another session of its worktree carries) and ALL of these hold for one idle window:
 * Orca says done for longer than `driverIdleMinutes`; nothing unsent in its terminal; no prompt, no open
 * question, no blocker (Orca `done` excludes its blocked states; the message check reads a reported one); a clean tree with nothing unpushed and no stash; not the supervisor, a
 * coordinator or in an excluded project; and it was launched by an agent, or the owner allowed
 * closing hand-started ones (`driverCloseHandStarted`).
 */
import { classifyLastMessage } from './session-driver-messages'
import { decidingMessage, messagesOf } from './session-driver-messages'
import { idleSince, type CutMessage } from './session-driver-guards'
import type { Provenance } from './session-provenance'
import type { DriverSettings, SessionFacts, SessionIdentity } from './driver-types'

const MINUTE_MS = 60_000

export interface CloseCandidate {
  identity: SessionIdentity
  facts: SessionFacts
  /** The rule the driver decided this session by. */
  rule: string
  /** Set when another session of the worktree carries the work. */
  shadowedBy?: string
  provenance: Provenance
  /** The driver may not act on this session (observe mode, a project it does not act in). */
  observed: boolean
  /** Entries in the repository's stash list; null when not read. */
  stashes: number | null
  /** Another session reports to this one; null when that was not read. */
  coordinator: boolean | null
}

export type KeepReason =
  | 'has-work' | 'observed' | 'role' | 'paused' | 'excluded' | 'coordinator' | 'not-done' | 'idle-time'
  | 'draft' | 'prompt' | 'question' | 'tree' | 'unpushed' | 'stash' | 'no-terminal' | 'hand-started'

export type CloseVerdict = { close: true; reason: 'no-work' | 'duplicate' } | { close: false; why: KeepReason }

export interface CloseSettings {
  idleMinutes: number
  closeHandStarted: boolean
}

const keep = (why: KeepReason): CloseVerdict => ({ close: false, why })

/** Nothing of the session's work is left on disk or only on this machine. */
function treeProblem({ facts }: CloseCandidate, stashes: number | null): KeepReason | null {
  const { git, noRepository } = facts
  if (git === null) return noRepository ? null : 'tree'
  if (git.treeUnknown !== undefined || git.dirty + git.untracked > 0) return 'tree'
  // With a remote branch, it must have every commit; without one, only a branch already in the base has nothing to push.
  const pushed = git.upstream !== null ? git.ahead === 0 : git.mergedIntoBase === true
  if (!pushed) return 'unpushed'
  return stashes === 0 ? null : 'stash'
}

export function judgeClose(c: CloseCandidate, settings: CloseSettings, now: number): CloseVerdict {
  const { facts, identity } = c
  const { session, role, holds } = facts
  if (c.rule !== 'no-work') return keep('has-work')
  if (c.observed) return keep('observed')
  if (!session.present) return keep('not-done')
  if (role.supervisor || role.question || role.briefing || role.unknown) return keep('role')
  if (holds.projectExcluded) return keep('excluded')
  if (holds.projectPaused || holds.agentPaused) return keep('paused')
  if (c.coordinator !== false) return keep('coordinator')
  if (session.kind !== 'terminal' || identity.kind !== 'terminal' || !identity.handle) return keep('no-terminal')
  if (session.rawState !== 'done' || session.status !== 'done') return keep('not-done')
  if (now - idleSince(session) < settings.idleMinutes * MINUTE_MS) return keep('idle-time')
  // Not read in a pass unless a message is due: `null` goes on, and the close reads the screen itself and stops unless it is sure.
  if (session.ownerDraft === true) return keep('draft')
  if (session.permissionWait !== false) return keep('prompt')
  const message = decidingMessage(messagesOf(session))
  if (holds.ownerQuestionOpen || (session as SessionFacts['session'] & CutMessage).messageMayBeCut === true || message.kind !== 'none' || classifyLastMessage(session.lastMessage) !== 'none') return keep('question')
  const tree = treeProblem(c, c.stashes)
  if (tree) return keep(tree)
  // A main checkout is nobody's launch, whatever Orca's worktree record says.
  const agentLaunched = c.provenance === 'agent' && facts.git?.mainCheckout !== true
  if (!agentLaunched && !settings.closeHandStarted) return keep('hand-started')
  return { close: true, reason: c.shadowedBy !== undefined ? 'duplicate' : 'no-work' }
}

/** Settings the planner reads, taken from the driver's. */
export const closeSettingsOf = (s: Pick<DriverSettings, 'idleMinutes' | 'closeHandStarted'>): CloseSettings => ({ idleMinutes: s.idleMinutes, closeHandStarted: s.closeHandStarted === true })

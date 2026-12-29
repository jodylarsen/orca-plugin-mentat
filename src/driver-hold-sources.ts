/**
 * Reads what holds sessions back (docs/session-driver.md section 6): the owner's pauses, the excluded
 * projects and the open owner questions. A source that cannot be read does not cost the others.
 */
import { openQuestions, reasonOf, type HoldSources, type OpenDrafts, type OpenQuestion } from './driver-facts'
import type { ProjectBriefingStatus } from './protocol'

export interface HoldSourceDeps {
  /** `readPausedState`. */
  readPaused: () => { projects: string[]; agents: string[]; error?: string }
  excluded: HoldSources['excluded']
  /** `getBriefingStatuses`. */
  readBriefingStatuses: () => ProjectBriefingStatus[]
  /** `readOpenDrafts`. Without it, holds are an error as soon as any question was ever handed out: it may still be open. */
  readOpenDrafts?: () => OpenDrafts[]
}

/** The open questions as far as the briefing statuses show them, which is up to the first hand-out. */
function pendingAsOpen(statuses: readonly ProjectBriefingStatus[]): OpenDrafts[] {
  return statuses.map(({ project, pendingDrafts, cooldownUntil }) => ({
    project,
    drafts: pendingDrafts,
    // Set by the first question handed out, and never cleared.
    ...(cooldownUntil > 0 ? { error: 'questions were handed out, and whether they are answered was not read' } : {})
  }))
}

interface PausesRead {
  projects: readonly string[]
  agents: readonly string[]
  error?: string
}

function readPauses({ readPaused }: HoldSourceDeps): PausesRead {
  const unread = (err: unknown): PausesRead => ({ projects: [], agents: [], error: reasonOf('paused list', err) })
  try {
    const paused = readPaused()
    return paused.error ? unread(paused.error) : paused
  } catch (err: unknown) {
    return unread(err)
  }
}

interface QuestionsRead {
  open: readonly OpenQuestion[]
  /** The projects whose questions are not known. */
  unread: ReadonlySet<string> | 'all'
  error?: string
}

function readQuestions(deps: HoldSourceDeps): QuestionsRead {
  try {
    const statuses = deps.readBriefingStatuses()
    const drafts = deps.readOpenDrafts ? deps.readOpenDrafts() : pendingAsOpen(statuses)
    const failed = [...statuses, ...drafts].filter((s) => s.error)
    const unread = new Set(failed.map((s) => s.project))
    return {
      open: openQuestions(drafts.filter((d) => !unread.has(d.project))),
      unread,
      ...(failed[0] ? { error: reasonOf(`owner questions of ${failed[0].project}`, failed[0].error) } : {})
    }
  } catch (err: unknown) {
    return { open: [], unread: 'all', error: reasonOf('owner questions', err) }
  }
}

/** Everything that can hold a session back; or why it could not all be read, with what was: the pass then drives nothing. */
export function collectHoldSources(deps: HoldSourceDeps): { sources: HoldSources } | { error: string; read: HoldSources } {
  const pauses = readPauses(deps)
  const questions = readQuestions(deps)
  const sources: HoldSources = {
    pausedProjects: new Set(pauses.projects),
    pausedAgents: new Set(pauses.agents),
    excluded: deps.excluded,
    openQuestionHandles: new Set(questions.open.map((q) => q.handle)),
    openQuestions: questions.open
  }
  const errors = [pauses.error, questions.error].filter((e) => e !== undefined)
  if (errors.length === 0) return { sources }
  return { error: errors.join('; '), read: { ...sources, unread: { pauses: pauses.error !== undefined, questions: questions.unread } } }
}

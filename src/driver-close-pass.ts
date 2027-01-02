/**
 * The pass's step that closes finished sessions (items E and F): plan from what the pass judged, read
 * what the plan needs and the pass does not (who made each worktree, who coordinates, the stash), judge
 * again with every fact, and close through `closeFinishedSession`. Acts only in act mode. Never throws.
 */
import { readList } from './driver-facts'
import { collectGitFact } from './driver-git'
import { closeFinishedSession } from './driver-close-act'
import { closeSettingsOf, judgeClose, type CloseCandidate, type CloseSettings } from './driver-close-finished'
import { entryFor, errorText, journal, type Outcome, type PassRun } from './driver-pass-run'
import { sessionLabel } from './driver-pass-facts'
import { LOCAL_HOST } from './driver-place'
import { idleSince, isObserved } from './session-driver-guards'
import { provenanceOfWorktree, readWorktreeOrigins, type WorktreeOrigins } from './session-provenance'

/** Sessions closed in one pass at most; the rest wait for the next. */
export const MAX_CLOSED_PER_PASS = 10

/** A session whose close failed is not tried again for this long; a close that failed journals once. */
const RETRY_AFTER_MS = 30 * 60_000
/** By driver folder and session: one driver's failures say nothing of another's. */
const failedAt = new Map<string, number>()

const PLACEHOLDER: Pick<CloseCandidate, 'provenance' | 'stashes' | 'coordinator'> = { provenance: 'agent', stashes: 0, coordinator: false }

const candidateOf = (o: Outcome, extra: Pick<CloseCandidate, 'provenance' | 'stashes' | 'coordinator'>, observed: boolean): CloseCandidate => ({
  identity: o.target.identity,
  facts: o.facts,
  rule: o.decision.rule,
  ...(o.target.shadowedBy !== undefined ? { shadowedBy: o.target.shadowedBy } : {}),
  observed,
  ...extra
})

/** Entries of the repository's stash list, or null when git did not say. */
async function stashCount(run: PassRun, worktreePath: string): Promise<number | null> {
  const res = await run.deps.git(worktreePath, ['stash', 'list'])
  return res.code === 0 ? res.stdout.split('\n').filter((line) => line.trim() !== '').length : null
}

async function originsOf(run: PassRun): Promise<WorktreeOrigins | null> {
  const read = await readList(run.deps.cli, ['worktree', 'list', '--environment', 'local', '--limit', '2000'], 'worktrees')
  if (!read.ok) run.errors.push(`closing finished sessions: who made each worktree could not be read (${read.reason}); every session counts as started by hand`)
  return read.ok ? readWorktreeOrigins(read.items) : null
}

async function coordinatorHandles(run: PassRun): Promise<ReadonlySet<string> | null> {
  const links = await run.deps.coordinators?.()
  return links ? new Set(links.values()) : null
}

/** The owner may change the settings while the pass reads: the live ones decide at the moment of the close. */
function stillAllowed(run: PassRun, candidate: CloseCandidate, project: string): boolean {
  const live = run.deps.settingsNow()
  // Local-only: `closeFinishedSessions` takes sessions of this machine alone (`host === LOCAL_HOST`), so no host names are asked.
  return live.mode === 'act' && !isObserved(live, project) && !run.deps.excluded(project, run.deps.memory.repoNames ?? undefined) && judgeClose(candidate, closeSettingsOf(live), run.now).close
}

type Fresh = Pick<CloseCandidate, 'stashes' | 'coordinator'> & { facts: Outcome['facts'] }

/** The tree, the saved entries and the coordinators as they are now: the pass's own facts may be minutes old. Null when one cannot be read. */
async function freshFacts(run: PassRun, o: Outcome): Promise<Fresh | null> {
  const { identity } = o.target
  let facts = o.facts
  if (o.facts.git !== null) {
    const git = await collectGitFact(run.deps.git, identity.worktreePath, o.facts.git.base ?? '')
    if (git === null) return null
    // Another branch or a new commit is another state of the work than the one the rules judged.
    if (git.fact.branch !== o.facts.git.branch || git.fact.tip !== o.facts.git.tip) return null
    facts = { ...o.facts, git: git.fact }
  }
  const coordinators = await coordinatorHandles(run)
  return {
    facts,
    stashes: o.facts.git === null ? 0 : await stashCount(run, identity.worktreePath),
    coordinator: coordinators === null ? null : identity.handle !== undefined && coordinators.has(identity.handle)
  }
}

const retryKey = (run: PassRun, key: string): string => `${run.deps.paths.dir}|${key}`

async function closeOne(run: PassRun, o: Outcome, origins: WorktreeOrigins | null, rules: CloseSettings): Promise<'closed' | 'unknown' | 'no'> {
  const { identity } = o.target
  const fresh = await freshFacts(run, o)
  if (fresh === null || !identity.handle) {
    run.errors.push(`closing ${sessionLabel(identity)}: its tree, stash or coordinators could not be read again, or its branch changed; it stays open`)
    failedAt.set(retryKey(run, identity.key), run.deps.now())
    return 'no'
  }
  if (fresh.stashes === null || fresh.coordinator === null) {
    run.errors.push(`closing ${sessionLabel(identity)}: its ${[fresh.stashes === null ? 'saved stash entries' : '', fresh.coordinator === null ? 'coordinators' : ''].filter(Boolean).join(' and ')} could not be read; it stays open`)
    failedAt.set(retryKey(run, identity.key), run.deps.now())
    return 'no'
  }
  // `isObserved` without host names: local-only, by the `LOCAL_HOST` filter in `closeFinishedSessions`.
  const candidate = candidateOf({ ...o, facts: fresh.facts }, { provenance: provenanceOfWorktree(origins, identity.worktreePath), stashes: fresh.stashes, coordinator: fresh.coordinator }, isObserved(run.deps.settings, identity.project))
  const verdict = judgeClose(candidate, rules, run.now)
  if (!verdict.close || !stillAllowed(run, candidate, identity.project)) return 'no'
  const result = await closeFinishedSession({ cli: run.deps.cli, dir: run.deps.paths.dir, now: run.deps.now, stillAllowed: () => stillAllowed(run, candidate, identity.project) }, {
    host: identity.host, sessionId: identity.sessionId, handle: identity.handle,
    ...(identity.agent ? { agent: identity.agent } : {}), ...(identity.label ? { label: identity.label } : {}),
    project: identity.project, worktreePath: identity.worktreePath, reason: verdict.reason, idleSince: idleSince(o.facts.session)
  })
  // A hold (text typed, activity, permission withdrawn) is the session's own state: no line, no delay. Anything else waits before it is tried again.
  if (!result.closed && result.held) return 'no'
  if (!result.closed) failedAt.set(retryKey(run, identity.key), run.deps.now())
  const done = verdict.reason === 'duplicate' ? 'closed: another session of its worktree carries the work' : 'closed: it has no work item and nothing left to do'
  const detail = result.closed ? done : result.unknown ? `the close was sent and the answer is unknown: ${result.why}` : `not closed: ${result.why}`
  journal(run, [entryFor(run, o, { event: 'close', result: result.closed ? 'done' : result.unknown ? 'unknown' : 'failed', detail })])
  return result.closed ? 'closed' : result.unknown ? 'unknown' : 'no'
}

export async function closeFinishedSessions(run: PassRun): Promise<void> {
  try {
    const { settings } = run.deps
    if (settings.mode !== 'act') return
    const rules: CloseSettings = closeSettingsOf(settings)
    // Cheap look first, with the most permissive values for the facts still to be read.
    // Only sessions of this machine: none of a paired host, so the `isObserved` calls below need no host names.
    const maybe = [...run.outcomes.values()].filter((o) => o.target.identity.host === LOCAL_HOST && o.target.entry !== null &&
      judgeClose(candidateOf(o, PLACEHOLDER, isObserved(settings, o.target.identity.project)), { ...rules, closeHandStarted: true }, run.now).close)
    if (maybe.length === 0) return
    const origins = await originsOf(run)
    let closed = 0
    for (const o of maybe) {
      if (closed >= MAX_CLOSED_PER_PASS) break
      if (!rules.closeHandStarted && provenanceOfWorktree(origins, o.target.identity.worktreePath) !== 'agent') continue
      if (run.now - (failedAt.get(retryKey(run, o.target.identity.key)) ?? -RETRY_AFTER_MS) < RETRY_AFTER_MS) continue
      try {
        if ((await closeOne(run, o, origins, rules)) !== 'no') closed += 1
      } catch (err: unknown) {
        // One session's failure does not stop the others; it waits before its next try.
        run.errors.push(`closing ${o.target.identity.key}: ${errorText(err)}`)
        failedAt.set(retryKey(run, o.target.identity.key), run.deps.now())
      }
    }
  } catch (err: unknown) {
    run.errors.push(`closing finished sessions: ${errorText(err)}`)
  }
}

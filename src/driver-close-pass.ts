/**
 * The pass's step that closes finished sessions (items E and F): plan from what the pass judged, read
 * what the plan needs and the pass does not (who made each worktree, who coordinates, the stash), judge
 * again with every fact, and close through `closeFinishedSession`. Acts only in act mode. Never throws.
 */
import { readList } from './driver-facts'
import { closeFinishedSession } from './driver-close-act'
import { closeSettingsOf, judgeClose, type CloseCandidate, type CloseSettings } from './driver-close-finished'
import { entryFor, errorText, journal, type Outcome, type PassRun } from './driver-pass-run'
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
  return read.ok ? readWorktreeOrigins(read.items) : null
}

async function coordinatorHandles(run: PassRun): Promise<ReadonlySet<string> | null> {
  const links = await run.deps.coordinators?.()
  return links ? new Set(links.values()) : null
}

/** The owner may change the settings while the pass reads: the live ones decide at the moment of the close. */
function stillAllowed(run: PassRun, candidate: CloseCandidate, project: string): boolean {
  const live = run.deps.settingsNow()
  return live.mode === 'act' && !isObserved(live, project) && judgeClose(candidate, closeSettingsOf(live), run.now).close
}

export async function closeFinishedSessions(run: PassRun): Promise<void> {
  try {
    const { settings } = run.deps
    if (settings.mode !== 'act') return
    const rules: CloseSettings = closeSettingsOf(settings)
    // Cheap look first, with the most permissive values for the facts still to be read.
    const maybe = [...run.outcomes.values()].filter((o) => o.target.identity.host === LOCAL_HOST && o.target.entry !== null &&
      judgeClose(candidateOf(o, PLACEHOLDER, isObserved(settings, o.target.identity.project)), { ...rules, closeHandStarted: true }, run.now).close)
    if (maybe.length === 0) return
    const [origins, coordinators] = await Promise.all([originsOf(run), coordinatorHandles(run)])
    let closed = 0
    for (const o of maybe) {
      if (closed >= MAX_CLOSED_PER_PASS) break
      const { identity } = o.target
      if (run.now - (failedAt.get(`${run.deps.paths.dir}|${identity.key}`) ?? -RETRY_AFTER_MS) < RETRY_AFTER_MS) continue
      // Read for each session: another shell may have saved one since the last.
      const stashes = o.facts.git === null ? 0 : await stashCount(run, identity.worktreePath)
      const candidate = candidateOf(o, {
        provenance: provenanceOfWorktree(origins, identity.worktreePath),
        stashes,
        coordinator: coordinators === null ? null : identity.handle !== undefined && coordinators.has(identity.handle)
      }, isObserved(settings, identity.project))
      const verdict = judgeClose(candidate, rules, run.now)
      if (!verdict.close || !identity.handle) continue
      if (!stillAllowed(run, candidate, identity.project)) continue
      const result = await closeFinishedSession({ cli: run.deps.cli, dir: run.deps.paths.dir, now: run.deps.now, stillAllowed: () => stillAllowed(run, candidate, identity.project) }, {
        host: identity.host, sessionId: identity.sessionId, handle: identity.handle,
        ...(identity.agent ? { agent: identity.agent } : {}), ...(identity.label ? { label: identity.label } : {}),
        project: identity.project, worktreePath: identity.worktreePath, reason: verdict.reason, idleSince: idleSince(o.facts.session)
      })
      if (result.closed || result.unknown) closed += 1
      else failedAt.set(`${run.deps.paths.dir}|${identity.key}`, run.now)
      journal(run, [entryFor(run, o, { event: 'close', result: result.closed ? 'done' : result.unknown ? 'unknown' : 'failed', detail: result.closed ? `closed: ${verdict.reason === 'duplicate' ? 'another session of its worktree carries the work' : 'it has no work item and nothing left to do'}` : `not closed: ${result.why}` })])
    }
  } catch (err: unknown) {
    run.errors.push(`closing finished sessions: ${errorText(err)}`)
  }
}

/**
 * The retirement step of a pass: for each session whose finished work was asked to clean up and no longer acts, the
 * worktree is retired through the retirement tool (`retireNow`), which reads everything again and makes every
 * check of a retirement. At most `MAX_RETIREMENTS_PER_PASS` a pass; each is one journal line. Never throws.
 */
import { cleanText } from './driver-scrub'
import { readRecord } from './driver-store'
import { draftProblem } from './driver-pass-look'
import { entryFor, errorText, journal, type Outcome, type PassRun } from './driver-pass-run'
import { RETIRE_BUSY, retireDueTarget } from './driver-retire-due'

export const MAX_RETIREMENTS_PER_PASS = 3
/** A try that did not remove the worktree is not repeated for the same tip for this long. */
export const RETRY_AFTER_MS = 60 * 60_000

export async function retireDue(run: PassRun): Promise<void> {
  const { deps, now } = run
  const { retireNow } = deps
  if (!retireNow || deps.settings.retireWhenDue !== true) return
  let done = 0
  for (const o of run.outcomes.values()) {
    if (done >= MAX_RETIREMENTS_PER_PASS) return
    const target = dueTarget(run, o, now)
    if (!target || deps.mayAct(o.target.identity.project) !== null) continue
    const tried = deps.memory.retireTried.get(o.target.identity.key)
    if (tried && tried.tip === target.tip && now - tried.at < RETRY_AFTER_MS) continue
    // The owner's draft is read now, live: text in it, or not knowing, means the session is left for the next pass, with nothing counted or journaled.
    if ((await draftProblem(run, o.target.identity)) !== null) continue
    done++
    let problem: string | null
    try {
      const project = o.target.identity.project
      problem = await retireNow(o.target.identity, target.branch, target.tip, () => deps.settingsNow().retireWhenDue === true && deps.mayAct(project) === null)
    } catch (err: unknown) {
      problem = `the retirement failed: ${errorText(err)}`
    }
    // Another run was busy: nothing was tried, so nothing is counted, journaled or waited for.
    if (problem === RETIRE_BUSY) return
    if (problem === null) deps.memory.retireTried.delete(o.target.identity.key)
    else deps.memory.retireTried.set(o.target.identity.key, { tip: target.tip, at: now })
    const line = problem === null ? `retired the worktree of the finished work at ${target.tip.slice(0, 8)}` : `did not retire the worktree: ${cleanText(problem)}`
    journal(run, [entryFor(run, o, { event: 'retire', result: problem === null ? 'done' : 'failed', detail: line.slice(0, 400) })])
    run.changed = true
  }
}

function dueTarget(run: PassRun, o: Outcome, now: number): { branch: string; tip: string } | null {
  if (o.recovered || o.retirementHold !== undefined || !o.target.entry) return null
  // The record as it is now: a message this pass sent to the session has made the cleanup request new.
  const { record } = readRecord(run.deps.paths, o.target.identity.key, now)
  if (!record) return null
  return retireDueTarget({
    settings: run.deps.settings, project: o.target.identity.project, decision: o.decision, record,
    facts: { session: o.facts.session, holds: o.facts.holds, git: o.facts.git }, now
  })
}

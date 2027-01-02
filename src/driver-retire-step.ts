/**
 * The retirement step of a pass: for each session whose finished work was asked to clean up and no longer acts, the
 * worktree is retired through the retirement tool (`retireNow`), which reads everything again and makes every
 * check of a retirement. At most `MAX_RETIREMENTS_PER_PASS` a pass; each is one journal line. Never throws.
 */
import { cleanText } from './driver-scrub'
import { entryFor, errorText, journal, type Outcome, type PassRun } from './driver-pass-run'
import { retireDueTarget } from './driver-retire-due'

export const MAX_RETIREMENTS_PER_PASS = 3

export async function retireDue(run: PassRun): Promise<void> {
  const { deps, now } = run
  const { retireNow } = deps
  if (!retireNow || deps.settings.retireWhenDue !== true) return
  let done = 0
  for (const o of run.outcomes.values()) {
    if (done >= MAX_RETIREMENTS_PER_PASS) return
    const target = dueTarget(run, o, now)
    if (!target || deps.mayAct(o.target.identity.project) !== null) continue
    done++
    let problem: string | null
    try {
      problem = await retireNow(o.target.identity, target.branch, target.tip)
    } catch (err: unknown) {
      problem = `the retirement failed: ${errorText(err)}`
    }
    const line = problem === null ? `retired the worktree of the finished work at ${target.tip.slice(0, 8)}` : `did not retire the worktree: ${cleanText(problem)}`
    journal(run, [entryFor(run, o, { event: 'retire', result: problem === null ? 'done' : 'failed', detail: line.slice(0, 400) })])
    run.changed = true
  }
}

function dueTarget(run: PassRun, o: Outcome, now: number): { branch: string; tip: string } | null {
  if (o.recovered || o.retirementHold !== undefined || !o.target.entry) return null
  return retireDueTarget({
    settings: run.deps.settings, project: o.target.identity.project, decision: o.decision, record: o.record,
    facts: { session: o.facts.session, holds: o.facts.holds, git: o.facts.git }, now
  })
}

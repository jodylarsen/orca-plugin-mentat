/**
 * Runs the command plan of one agent tool: each step in order, to the first that fails. A step is
 * a command of the tool or, for Hermes, the skills link. Says what was tried, what a removal took
 * out and what an install made, so that the installer can tell its own removal from the owner's
 * and take back what a failed first install left behind. Never throws.
 */
import { AGENT_PLUGIN_TIMEOUT_MS, hermesServerRemoval, stepLine, stepProblem, tookOut, type AgentDef, type CommandStep, type RunResult } from './agent-plugin-commands'
import { launcherProblem } from './agent-plugin-launcher'
import { makeSkillLink, removeSkillLink, type SkillLinkIo } from './agent-plugin-skill-link'

export interface PlanHost {
  run(executable: string, args: string[], options: { timeoutMs: number; cwd: string }): Promise<RunResult>
  links?: SkillLinkIo
  /** A step of a tool Mentat runs no command of (`isPlaced`): puts Mentat's folder or entries in place, or takes them out. Never throws. */
  place?(what: 'put' | 'remove'): PlaceResult
  /** Where the commands run. */
  stateDir: string
  stableDir: string
  stopped(): boolean
  /** A problem text fit to store and show (`scrubDetail`). */
  scrub(text: string): string
  /** Asked right before a command step, with what was tried so far: '' to go on, or why the plan stops here with nothing more written. */
  guard?(step: CommandStep, soFar: PlanResult): string
}

/** What a place step did. */
export interface PlaceResult {
  /** '' or why it did not do what it was for. */
  problem: string
  /** False when nothing in the tool was changed and nothing was tried: the step is then not among those that ran. */
  acted: boolean
  /** It took Mentat's own thing out and did not put it back. */
  removed?: boolean
  /** What is Mentat's in the tool now, for the record (`identity`); none when nothing was written. */
  identity?: readonly string[]
  /** What the owner should know of a step that went well: what was left because it is not Mentat's. */
  note?: string
  /** Set by a step that held something of Mentat's back: what of Mentat's the tool has after it. The record says that, not what the plugin would bring. */
  holds?: { server: boolean; skills: boolean }
}

export interface PlanResult {
  /** '' or why the plan stopped, scrubbed. */
  problem: string
  /** The steps that were tried, as the log names them: none after the one that failed, none once Mentat is stopping. */
  ran: string[]
  /** A removal step of this run took the plugin out of the tool. */
  removed: boolean
  /** A removal step was started and failed (a time limit, an exit code): whether it took the plugin out is told by the tool's record. */
  removalFailed: boolean
  /** A step that writes the tool's server entry was tried: the entry may be there now. */
  serverTouched: boolean
  /** How many steps that write the server entry were tried, and how many of them went well: what this attempt may have left there. */
  serverTried: number
  serverDone: number
  /** A read-back found the server entry changed by another (`guard`): from then on it is not this attempt's, whatever it looks like later. */
  refused: boolean
  /** This run put the skills link where nothing was. */
  linkMade: boolean
  /** What a place step says is Mentat's in the tool now (`PlaceResult.identity`). */
  identity?: readonly string[]
  /** What a place step that went well left for the owner to know (`PlaceResult.note`). */
  note?: string
  /** What a place step that held something back says the tool has now (`PlaceResult.holds`). */
  holds?: { server: boolean; skills: boolean }
}

const STOPPING = 'Mentat is stopping, so the command was not run'
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A step that is no command: the link to the copy's skills, made or removed. */
function linkStep(host: PlanHost, what: 'make' | 'remove'): { problem: string; made: boolean } {
  if (!host.links) return { problem: 'this Mentat cannot make links', made: false }
  try {
    return what === 'make' ? makeSkillLink(host.links, host.stableDir) : { problem: removeSkillLink(host.links, host.stableDir), made: false }
  } catch (err: unknown) {
    return { problem: errorText(err), made: false }
  }
}

/** A step of a tool Mentat runs no command of. */
function placeStep(host: PlanHost, what: 'put' | 'remove'): PlaceResult {
  if (!host.place) return { problem: 'this Mentat cannot place the plugin for this tool', acted: false }
  try {
    return host.place(what)
  } catch (err: unknown) {
    // What it did before it threw is not known: it counts as tried.
    return { problem: errorText(err), acted: true }
  }
}

async function command(host: PlanHost, executable: string, step: CommandStep): Promise<RunResult> {
  try {
    return await host.run(executable, step.args, { timeoutMs: AGENT_PLUGIN_TIMEOUT_MS, cwd: host.stateDir })
  } catch (err: unknown) {
    return { code: null, stdout: '', stderr: '', timedOut: false, error: errorText(err) }
  }
}

/** A step that writes the tool's server entry. */
export const writesServer = (step: CommandStep): boolean => step.answer === 'hermes-set'

/** Whether a tool's record shows the server entry this attempt writes: its arguments alone, or `whole`. */
export type Shows<Seen> = (seen: Seen, whole: boolean) => boolean

/**
 * Whether the entry is what this attempt's writes may have left: after those that went well (the
 * arguments after one, the whole entry after two), or after the one that was tried and failed,
 * which may have written all the same.
 */
export const leftByWrites = <Seen>(done: Pick<PlanResult, 'serverTried' | 'serverDone'>, shows: Shows<Seen>, seen: Seen): boolean =>
  [done.serverDone, done.serverTried].some((count) => (count === 1 && shows(seen, false)) || (count === 2 && shows(seen, true)))

/** The commands of a plan that the tool's launcher would refuse (`launcherProblem`): a plan with one is not started. */
export const launcherBlocked = (executable: string, steps: readonly CommandStep[]): CommandStep[] => steps.filter((step) => !step.link && !step.place && launcherProblem(executable, step.args) !== '')

/** What the owner is told of a plan that is not started for its launcher. */
export const launcherRefusal = (agent: AgentDef, executable: string, blocked: CommandStep): string =>
  `${agent.label} is started through a .cmd launcher here, and ${launcherProblem(executable, blocked.args)}. Mentat ran no command and left what is in ${agent.label} as it is`

export async function runPlan(host: PlanHost, agent: AgentDef, executable: string, steps: readonly CommandStep[]): Promise<PlanResult> {
  let result: PlanResult = { problem: '', ran: [], removed: false, removalFailed: false, serverTouched: false, serverTried: 0, serverDone: 0, refused: false, linkMade: false }
  // A plan is run whole or not at all: a command the launcher would refuse behind one that ran leaves the tool half changed.
  const blocked = launcherBlocked(executable, steps)
  if (blocked.length) return { ...result, problem: host.scrub(launcherRefusal(agent, executable, blocked[0])) }
  for (const step of steps) {
    if (host.stopped()) return { ...result, problem: STOPPING }
    const line = stepLine(agent.command, step)
    result = { ...result, ran: [...result.ran, line] }
    if (step.link) {
      const done = linkStep(host, step.link)
      if (done.problem) return { ...result, problem: host.scrub(`${line} failed: ${done.problem}`) }
      result = { ...result, linkMade: result.linkMade || done.made }
      continue
    }
    if (step.place) {
      const done = placeStep(host, step.place)
      // A step that changed and tried nothing did not run.
      const ran = done.acted ? result.ran : result.ran.slice(0, -1)
      result = { ...result, ran, removed: result.removed || done.removed === true, ...(done.identity ? { identity: done.identity } : {}), ...(done.note ? { note: host.scrub(done.note) } : {}), ...(done.holds ? { holds: done.holds } : {}) }
      if (done.problem) return { ...result, problem: host.scrub(done.problem.charAt(0).toUpperCase() + done.problem.slice(1)) }
      continue
    }
    const halt = host.guard?.(step, result) ?? ''
    if (halt) return { ...result, ran: result.ran.slice(0, -1), refused: true, problem: host.scrub(halt) }
    const writes = writesServer(step)
    if (writes) result = { ...result, serverTouched: true, serverTried: result.serverTried + 1 }
    const res = await command(host, executable, step)
    const problem = stepProblem(step, res)
    if (problem) return { ...result, removalFailed: step.removal === true && !res.error, problem: host.scrub(`${line} ${problem}`) }
    result = { ...result, removed: result.removed || tookOut(step, res), serverDone: result.serverDone + (writes ? 1 : 0) }
  }
  return result
}

/**
 * After a first install that failed: takes back what this attempt made, the server entry it may
 * have written and the link it put where nothing was, so that no half install stays for the tool
 * to load. Only for an install into a tool that had nothing of Mentat's before; what was there
 * before is never touched. Returns what was tried and '' or why something could not be taken back.
 */
export async function takeBack(host: PlanHost, agent: AgentDef, executable: string, failed: PlanResult): Promise<{ ran: string[]; problem: string }> {
  const problems: string[] = []
  let ran: string[] = []
  if (failed.serverTouched) {
    const undone = await runPlan(host, agent, executable, [hermesServerRemoval()])
    ran = undone.ran
    if (undone.problem) problems.push(undone.problem)
  }
  if (failed.linkMade) {
    const undone = await runPlan(host, agent, executable, [{ args: [], link: 'remove' }])
    ran = [...ran, ...undone.ran]
    if (undone.problem) problems.push(undone.problem)
  }
  return { ran, problem: problems.join('; ') }
}

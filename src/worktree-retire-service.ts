/**
 * `mentat.retireWorktrees`: the command-line request that plans, and with `apply` carries out, the
 * retirement of finished worker worktrees (src/worktree-retire-run.ts). Only the command line may ask
 * (`callerProblem`, as for `mentat.setSetting`): a panel or an agent session cannot make Mentat remove a
 * worktree. That check tells the command line from a panel, not a person from an agent: an agent with a shell
 * can call it too. So an apply must name the fingerprint of a dry run's plan (`planHash`), and acts only on
 * exactly that plan. One run at a time; the handler never throws.
 *
 *   orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"/abs/own/worktree"}'
 *   ... --data '{"callerPath":"...","apply":true,"planHash":"<from the dry run>","finished":["repo/name"]}'
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { nodeGitRunner, type GitRunner } from './driver-git'
import { errorText } from './driver-scrub'
import { callerProblem } from './setting-change'
import { readPausedState, type CliRunner, type SupervisorPaths } from './supervisor-state'
import { readGitView } from './worktree-retire-git'
import { checkRequest, runRetirement, type RetireDeps, type RetireOutcome } from './worktree-retire-run'

export const RETIRE_HOLDS_FILE = 'retire-holds.json'

/** `ok` is false when anything failed; the complete per-worktree results are in `applied` either way. */
export type RetireAnswer = ({ ok: boolean } & RetireOutcome) | { ok: false; error: string }

export interface RetireServiceDeps {
  cli: CliRunner
  paths: SupervisorPaths
  /** The user's home folder; the backlog is `<home>/reports/orca-backlog.md`. */
  home?: string
  git?: GitRunner
  gitView?: RetireDeps['gitView']
  realPath?: RetireDeps['realPath']
  now?: () => Date
  logError: (source: string, err: unknown) => void
}

/**
 * The stored holds: `<stateDir>/retire-holds.json` (`{"holds": ["repo/name", ...]}`) and the projects
 * paused in the panel. Throws when either cannot be read: a hold list that is not known is no list.
 */
export function readStoredHolds(paths: SupervisorPaths): string[] {
  const holds: string[] = []
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(paths.stateDir, RETIRE_HOLDS_FILE), 'utf8'))
    const list = typeof raw === 'object' && raw !== null ? (raw as { holds?: unknown }).holds : undefined
    if (!Array.isArray(list) || list.some((h) => typeof h !== 'string')) throw new Error(`${RETIRE_HOLDS_FILE} must be {"holds": ["repo/name", ...]}`)
    holds.push(...(list as string[]))
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`cannot read ${RETIRE_HOLDS_FILE}: ${err?.message ?? err}`)
  }
  const paused = readPausedState(paths)
  if (paused.error) throw new Error(paused.error)
  return [...holds, ...paused.projects]
}

/** Appends one line to the backlog, starting a new line when the file does not end with one. */
export function appendBacklogLine(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  let prefix = ''
  try {
    const size = fs.statSync(file).size
    if (size > 0) {
      const fd = fs.openSync(file, 'r')
      const last = Buffer.alloc(1)
      fs.readSync(fd, last, 0, 1, size - 1)
      fs.closeSync(fd)
      prefix = last.toString() === '\n' ? '' : '\n'
    }
  } catch {
    // no file yet
  }
  fs.appendFileSync(file, `${prefix}${line}\n`)
}

export function createRetireService(deps: RetireServiceDeps): (input: unknown, context: unknown) => Promise<RetireAnswer> {
  let running = false
  const home = deps.home ?? os.homedir()
  const run: RetireDeps = {
    cli: deps.cli,
    git: deps.git ?? nodeGitRunner,
    gitView: deps.gitView ?? readGitView,
    realPath: deps.realPath ?? ((p) => fs.realpathSync.native(p)),
    readHolds: () => readStoredHolds(deps.paths),
    appendBacklog: (line) => appendBacklogLine(path.join(home, 'reports', 'orca-backlog.md'), line),
    now: deps.now ?? (() => new Date())
  }
  return async (input, context) => {
    const refusal = callerProblem(context)
    if (refusal !== null) return { ok: false, error: refusal }
    if (running) return { ok: false, error: 'another retirement run is in progress; try again when it has finished' }
    running = true
    try {
      const outcome = await runRetirement(run, checkRequest(input))
      for (const a of outcome.applied) if (!a.ok || a.warning) deps.logError('retireWorktrees', new Error(`${a.worktree}: ${a.error ?? a.warning}`))
      return { ok: outcome.failures === 0, ...outcome }
    } catch (err: unknown) {
      deps.logError('retireWorktrees', err)
      return { ok: false, error: errorText(err) }
    } finally {
      running = false
    }
  }
}

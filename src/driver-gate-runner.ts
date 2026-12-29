/**
 * Runs a project's quality gates in a session's worktree and returns the receipts
 * (docs/session-driver.md section 5.2). It decides nothing: `planGates` says which gates are due
 * and the caller stores the receipts.
 *
 * A receipt is given only for a gate after which the tip and the tree were still the ones the run
 * started on. Every dependency is injected.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { formatGuardFindings, scanDiff } from './diff-guards'
import type { GateDef, GateReceipt } from './driver-types'
import { scrubSecrets, type Semaphore, type runTestCommand } from './pr-lifecycle-test'
import { gateCommandHash, isDiffGuardsGate } from './quality-gates'

export type GitRunner = (
  cwd: string,
  args: readonly string[],
  opts?: { timeoutMs?: number }
) => Promise<{ code: number | null; stdout: string; stderr: string }>

export const MAX_GATE_LOG_BYTES = 2 * 1024 * 1024
export const GATE_TAIL_BYTES = 4 * 1024
export const MAX_RECEIPT_TAIL_CHARS = 4000
const GIT_TIMEOUT_MS = 60_000
const MAX_GIT_ERROR_CHARS = 300

export interface GateRunDeps {
  runCommand: typeof runTestCommand
  git: GitRunner
  now: () => number
  /** Folder for this session's gate logs; created when missing. */
  logDir: string
  /** At most one gate run on the machine at a time: a shared semaphore from `createSemaphore(1)`. */
  slot: Semaphore
}

export interface GateRunInput {
  worktreePath: string
  /** Full SHA the gates were planned for. */
  tip: string
  /** Where the branch left its base, for the built-in diff guards. Without it that gate fails. */
  mergeBase?: string
  gates: readonly GateDef[]
  deps: GateRunDeps
}

export interface GateRunOutcome {
  /** One receipt per gate that ran to a result on an unchanged tip and tree. */
  receipts: GateReceipt[]
  /** Why the run stopped early. The gate that was running then, and those after it, have no receipt. */
  voided?: string
}

/** What one gate gave, before the tree is checked again. */
type GateResult = Pick<GateReceipt, 'exit' | 'timedOut' | 'passed' | 'durationMs' | 'logTail'>

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const notRun = (logTail: string): GateResult => ({ exit: null, timedOut: false, passed: false, durationMs: 0, logTail })

/** Run git and return its output. Throws with git's own words when it did not exit 0. */
async function readGit(input: GateRunInput, args: readonly string[]): Promise<string> {
  const { code, stdout, stderr } = await input.deps.git(input.worktreePath, args, { timeoutMs: GIT_TIMEOUT_MS })
  if (code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-'))} failed (exit ${code}): ${stderr.trim().slice(0, MAX_GIT_ERROR_CHARS)}`)
  return stdout
}

/** Why the worktree is not what the run was planned for, or undefined. A read that fails is a reason too. */
async function treeProblem(input: GateRunInput): Promise<string | undefined> {
  try {
    const head = (await readGit(input, ['rev-parse', 'HEAD'])).trim()
    if (head !== input.tip) return `the tip moved from ${input.tip.slice(0, 12)} to ${head.slice(0, 12)}`
    // The option overrides a user's status.showUntrackedFiles, which could hide new files.
    const status = await readGit(input, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'])
    return status.trim() === '' ? undefined : 'the worktree has uncommitted or untracked files'
  } catch (err) {
    return `could not read the worktree: ${errorText(err)}`
  }
}

/** The gate's folder, or undefined when it is not inside the worktree. */
function gateFolder(worktreePath: string, cwd: string): string | undefined {
  const root = path.resolve(worktreePath)
  const folder = path.resolve(root, cwd)
  const relative = path.relative(root, folder)
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : folder
}

async function runDiffGuards(input: GateRunInput, logPath: string): Promise<GateResult> {
  if (!input.mergeBase) return notRun('no merge base known')
  const started = input.deps.now()
  // The last four options override user settings that would change or replace the diff's format.
  const diff = await readGit(input, [
    'diff', '--unified=0', '--no-color', '-M', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `${input.mergeBase}..${input.tip}`
  ])
  const findings = scanDiff(diff)
  const log = scrubSecrets(formatGuardFindings(findings, Number.POSITIVE_INFINITY)).text
  fs.writeFileSync(logPath, log === '' ? 'no findings\n' : `${log}\n`, { mode: 0o600 })
  const passed = findings.length === 0
  return { exit: passed ? 0 : 1, timedOut: false, passed, durationMs: input.deps.now() - started, logTail: scrubSecrets(formatGuardFindings(findings)).text }
}

async function runCommandGate(input: GateRunInput, gate: GateDef, logPath: string): Promise<GateResult> {
  const cwd = gateFolder(input.worktreePath, gate.cwd)
  if (cwd === undefined) return notRun(`not run: the folder ${gate.cwd} is outside the worktree`)
  const result = await input.deps.runCommand({
    argv: gate.argv,
    cwd,
    timeoutMs: gate.timeoutSeconds * 1000,
    logPath,
    maxLogBytes: MAX_GATE_LOG_BYTES,
    tailBytes: GATE_TAIL_BYTES
  })
  const { exit, timedOut, durationMs, spawnError, logError } = result
  const notes = [spawnError && `could not start: ${spawnError}`, logError].filter(Boolean)
  return { exit, timedOut, passed: exit === 0 && !timedOut && !spawnError, durationMs, logTail: [result.logTail, ...notes].filter(Boolean).join('\n') }
}

/** Run one gate. An error on the way is a failed gate, never a missing or passing one. */
async function runGate(input: GateRunInput, gate: GateDef): Promise<GateReceipt> {
  const logPath = path.join(input.deps.logDir, `${input.tip.slice(0, 12)}-${gate.id}.log`)
  let result: GateResult
  try {
    result = isDiffGuardsGate(gate) ? await runDiffGuards(input, logPath) : await runCommandGate(input, gate, logPath)
  } catch (err) {
    result = notRun(`the gate could not be run: ${errorText(err)}`)
  }
  return {
    gateId: gate.id,
    kind: gate.kind,
    tip: input.tip,
    commandHash: gateCommandHash(gate),
    ...result,
    logPath,
    logTail: result.logTail.slice(-MAX_RECEIPT_TAIL_CHARS),
    at: input.deps.now()
  }
}

async function runInSlot(input: GateRunInput): Promise<GateRunOutcome> {
  try {
    fs.mkdirSync(input.deps.logDir, { recursive: true })
  } catch (err) {
    return { receipts: [], voided: `could not make the log folder: ${errorText(err)}` }
  }
  const before = await treeProblem(input)
  if (before) return { receipts: [], voided: before }
  const receipts: GateReceipt[] = []
  for (const gate of input.gates) {
    const receipt = await runGate(input, gate)
    const after = await treeProblem(input)
    if (after) return { receipts, voided: `after gate ${gate.id}: ${after}` }
    receipts.push(receipt)
  }
  return { receipts }
}

/**
 * Run the gates one after another, all of them also after a failure, so one fix round sees every
 * failure. The tip and the tree are read before the first gate and after each one; a moved tip, a
 * tracked change, a new untracked file that is not ignored, or a failed read voids the run from
 * that point.
 */
export async function runGates(input: GateRunInput): Promise<GateRunOutcome> {
  if (input.gates.length === 0) return { receipts: [] }
  return input.deps.slot.run(() => runInSlot(input))
}

/**
 * The result file of one run of the review tool (`--result-file FILE`): one JSON object that
 * says how the run ended, written at the end of every run, also one that stopped before it
 * reviewed anything. It is what another program reads (the MCP server of pr-review-mcp.ts), so
 * that nothing has to parse the printed text. While the run goes on, `FILE.alive` is rewritten
 * every few seconds: a reader that finds no result tells a run that still works from one that died.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports otherwise.
 */
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry } from './pr-review.ts'

export type ResultVerdict = 'clean' | 'findings' | 'error' | 'ci-failed' | 'cannot-run'
export const RESULT_VERDICTS: readonly ResultVerdict[] = ['clean', 'findings', 'error', 'ci-failed', 'cannot-run']

export interface RunResultFile {
  exitCode: number
  verdict: ResultVerdict
  /** The run folder with the answers and verdict.json, or null when the run wrote none. */
  outDir: string | null
  /** The round of the verdict, or null when no reviewer ran. */
  round: number | null
  /** What the review process says to do next, or null. */
  next: string | null
  /** Why, for `error`, `ci-failed` and `cannot-run`; null otherwise. */
  detail: string | null
}

const EXIT_VERDICTS: Record<number, ResultVerdict> = { 0: 'clean', 1: 'findings', 2: 'ci-failed', 3: 'error', 4: 'cannot-run' }
const DETAIL_MAX_CHARS = 4000
export const HEARTBEAT_SUFFIX = '.alive'
export const HEARTBEAT_MS = 5000

/** What a finished run leaves in its result file. The exit code decides the verdict, so the two can never disagree. */
export function resultOf(run: { exitCode: number; verdict?: string; outDir?: string; round?: number; next?: string; detail?: string }): RunResultFile {
  // A `--ci-only` run that passed reviewed nothing: it is not clean, whatever its exit code.
  const verdict: ResultVerdict = run.verdict === 'ci-only' ? 'cannot-run' : (EXIT_VERDICTS[run.exitCode] ?? 'cannot-run')
  const reviewed = verdict === 'clean' || verdict === 'findings'
  const detail = reviewed ? null : (run.detail ?? (run.verdict === 'ci-only' ? 'only CI was checked (--ci-only); nothing was reviewed' : 'the run gave no reason')).slice(0, DETAIL_MAX_CHARS)
  return { exitCode: run.exitCode, verdict, outDir: run.outDir ?? null, round: run.round ?? null, next: run.next ?? null, detail }
}

/** The result of a run that could not start, or broke: exit code 4. */
export function cannotRunResult(detail: string): RunResultFile {
  return resultOf({ exitCode: 4, detail })
}

let tmpCounter = 0

/** Write the result file atomically (a temp file beside it, then a rename), readable by the owner only. */
export function writeResultFile(file: string, result: RunResultFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    renameWithRetry(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Remove what an earlier run left at `file`: its result and its sign of life. Called before a run
 * starts, so that a run that is killed leaves no result, never the earlier one to be read as its
 * own. Throws when either cannot be removed.
 */
export function clearResultFile(file: string): void {
  for (const f of [file, file + HEARTBEAT_SUFFIX]) {
    let why = ''
    try {
      fs.rmSync(f, { force: true })
    } catch (err: any) {
      why = ` (${err?.code || err})`
    }
    // Nothing there is all that is asked for, however the removal ended (a path below a file is no file).
    let there = true
    try {
      fs.lstatSync(f)
    } catch {
      there = false
    }
    if (there) throw new Error(`${f} is still there${why}`)
  }
}

const isText = (x: unknown): x is string => typeof x === 'string'

/** Check a parsed result file. Every field is required and typed, and the verdict must be the exit code's. */
export function validateResult(raw: unknown): { ok: true; result: RunResultFile } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error })
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('the result must be a JSON object')
  const r = raw as Record<string, unknown>
  if (!Number.isInteger(r.exitCode) || EXIT_VERDICTS[r.exitCode as number] === undefined) return bad('exitCode must be 0, 1, 2, 3 or 4')
  if (!isText(r.verdict) || !RESULT_VERDICTS.includes(r.verdict as ResultVerdict)) return bad(`verdict must be one of ${RESULT_VERDICTS.join(', ')}`)
  if (r.verdict !== EXIT_VERDICTS[r.exitCode as number] && r.verdict !== 'cannot-run') return bad(`verdict ${r.verdict} does not go with exit code ${r.exitCode}`)
  if (r.outDir !== null && (!isText(r.outDir) || !r.outDir)) return bad('outDir must be a path or null')
  if (r.round !== null && (!Number.isInteger(r.round) || (r.round as number) <= 0)) return bad('round must be a positive integer or null')
  if (r.next !== null && !isText(r.next)) return bad('next must be text or null')
  if (r.detail !== null && !isText(r.detail)) return bad('detail must be text or null')
  return { ok: true, result: { exitCode: r.exitCode as number, verdict: r.verdict as ResultVerdict, outDir: r.outDir as string | null, round: r.round as number | null, next: r.next as string | null, detail: r.detail as string | null } }
}

/** Read a result file: `missing` while the run has not written it, an error when it cannot be used. Never throws. */
export function readResultFile(file: string): { ok: true; result: RunResultFile } | { ok: false; missing: boolean; error: string } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: any) {
    return { ok: false, missing: err?.code === 'ENOENT', error: `cannot read the result file (${err?.code || err})` }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, missing: false, error: 'the result file is not valid JSON' }
  }
  const checked = validateResult(raw)
  return checked.ok ? checked : { ok: false, missing: false, error: `the result file is invalid: ${checked.error}` }
}

/** The value of `--result-file` in a raw argument list, found without parsing the rest, so that a run with bad arguments still leaves a result. */
export function resultFileArg(argv: readonly string[]): string | undefined {
  const at = argv.indexOf('--result-file')
  const value = at >= 0 ? argv[at + 1] : undefined
  return value !== undefined && value !== '' && !value.startsWith('--') ? value : undefined
}

/** Rewrite `<file>.alive` now and every `HEARTBEAT_MS` until the returned function is called. Failures are ignored: the file is a hint. */
export function startHeartbeat(file: string, now: () => number = Date.now): () => void {
  const alive = file + HEARTBEAT_SUFFIX
  const beat = () => {
    try {
      fs.mkdirSync(path.dirname(alive), { recursive: true, mode: 0o700 })
      fs.writeFileSync(alive, `${process.pid} ${now()}\n`, { mode: 0o600 })
    } catch {
      // a hint only
    }
  }
  beat()
  const timer = setInterval(beat, HEARTBEAT_MS)
  timer.unref()
  return () => clearInterval(timer)
}

/** When the run last said it was alive (ms since the epoch), or null when it never did. */
export function lastHeartbeat(file: string): number | null {
  try {
    const stamp = Number(fs.readFileSync(file + HEARTBEAT_SUFFIX, 'utf8').trim().split(' ')[1])
    return Number.isFinite(stamp) && stamp > 0 ? stamp : null
  } catch {
    return null
  }
}

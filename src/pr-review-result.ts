/**
 * The result file of one run of the review tool (`--result-file FILE`): one JSON object that
 * says how the run ended, written at the end of every run, also one that stopped before it
 * reviewed anything. It is what another program reads (the MCP server of pr-review-mcp.ts), so
 * that nothing has to parse the printed text. While the run goes on, `FILE.alive` is rewritten
 * every few seconds: a reader that finds no result tells a run that still works from one that died.
 * It says only that the run was alive then, never when it ended. That is said by `FILE.done`, written once, right
 * before the result, and staying: a run that left neither has no known end, so its result may be lost.
 * `FILE.head` is written once, before the first reviewer starts, and stays: it names the commit under
 * review, so that a result that is lost or damaged can still be told to be about that commit.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports otherwise.
 */
import fs from 'node:fs'
import path from 'node:path'
import { renameWithRetry, scanForSecrets } from './pr-review.ts'

export type ResultVerdict = 'clean' | 'findings' | 'error' | 'ci-failed' | 'cannot-run'
export const RESULT_VERDICTS: readonly ResultVerdict[] = ['clean', 'findings', 'error', 'ci-failed', 'cannot-run']

export type ReviewScopeKind = 'whole' | 'delta'

/** What was put under review: committed work of a folder, with no forge read, or a pull request read from a forge. */
export type ReviewMode = 'work' | 'pr'
export const isReviewMode = (x: unknown): x is ReviewMode => x === 'work' || x === 'pr'

/** What a run that reached the reviewers showed them. */
export interface ReviewedRange {
  /** The commit that was reviewed. In work mode the HEAD of the folder; for a pull request the head the forge named. */
  head: string
  /** The commit the range is measured from: in work mode the merge base of the base ref and the head; for a pull request its base commit. */
  base: string
  /** The name the base came from (`origin/main`, the pull request's base branch), or null. */
  baseRef: string | null
  /** For a delta review, the earlier reviewed head the changes are counted from; null for a whole review. */
  fromHead: string | null
  scope: ReviewScopeKind
  mode: ReviewMode
  /** For a pull request, the repository it was read from, with its forge (`forgeRepositoryId`). Work mode reads no forge and gives none. */
  repository?: string
}

/** One reviewer's answer, as the run that got it leaves it: it belongs to this run, whatever a later run writes into the shared run folder. */
export interface ResultAnswer {
  reviewer: string
  verdict: 'clean' | 'findings' | 'error'
  text: string
  /** Why the text is not given (it held what looks like a secret), or null. The verdict stands as it was classified. */
  withheld: string | null
}

export interface RunResultFile {
  exitCode: number
  verdict: ResultVerdict
  /** The run folder with the answers and verdict.json, or null when the run wrote none. A later run on the same head writes into the same folder. */
  outDir: string | null
  /** The round of the verdict, or null when no reviewer ran. */
  round: number | null
  /** What the review process says to do next, or null. */
  next: string | null
  /** Why, for `error`, `ci-failed` and `cannot-run`; null otherwise. */
  detail: string | null
  /** What was reviewed (`ReviewedRange`); every one null when the run did not reach the reviewers. */
  head: string | null
  base: string | null
  baseRef: string | null
  fromHead: string | null
  scope: ReviewScopeKind | null
  /** `ReviewedRange.mode`. Missing when the run did not reach the reviewers, and in the results of older versions. */
  mode?: ReviewMode
  /** `ReviewedRange.repository`. */
  repository?: string
  /** The reviewers' answers of this run; empty when none ran. */
  answers: ResultAnswer[]
  /** When the run ended, in ms since the epoch. Missing in the results of older versions. */
  finishedAt?: number
}

const EXIT_VERDICTS: Record<number, ResultVerdict> = { 0: 'clean', 1: 'findings', 2: 'ci-failed', 3: 'error', 4: 'cannot-run' }
const DETAIL_MAX_CHARS = 4000
export const HEARTBEAT_SUFFIX = '.alive'
/** The file beside the result that names the commit under review. */
export const HEAD_SUFFIX = '.head'
export const HEARTBEAT_MS = 5000
/** The file beside the result that says that the run ended, and when. */
export const DONE_SUFFIX = '.done'

const SECRET_REASON_RE = /-shaped string|forge token/
/** Characters of one answer kept in the result file. */
export const RESULT_ANSWER_MAX_CHARS = 400_000
const REVIEWER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/
const ANSWER_VERDICTS: readonly string[] = ['clean', 'findings', 'error']
const COMMIT_RE = /^[0-9a-f]{7,64}$/

/** Why a text must not be passed on: the secret rules it matches (and the forge token, when given), or null. Names the rule, never the match. */
export function secretReason(text: string, knownSecrets: readonly string[] = []): string | null {
  const reasons = scanForSecrets(text, Number.MAX_SAFE_INTEGER, knownSecrets).filter((r) => SECRET_REASON_RE.test(r))
  return reasons.length ? reasons.join('; ') : null
}

/**
 * The reviewers' answers as the result file carries them. An answer that holds what looks like a
 * secret (a reviewer can repeat one from its own surroundings) is withheld: its text is left out
 * and the reason given. Its verdict is not changed: withholding makes no run clean.
 */
export function answersOf(results: readonly { name: string; verdict: 'clean' | 'findings' | 'error'; text: string }[], knownSecrets: readonly string[] = []): ResultAnswer[] {
  return results.map((r) => {
    const withheld = secretReason(r.text, knownSecrets)
    const text = withheld ? '' : r.text.length > RESULT_ANSWER_MAX_CHARS ? `${r.text.slice(0, RESULT_ANSWER_MAX_CHARS)}\n[cut here: ${r.text.length - RESULT_ANSWER_MAX_CHARS} more characters are in the answer file of the run folder]` : r.text
    return { reviewer: r.name, verdict: r.verdict, text, withheld }
  })
}

export interface FinishedRun {
  exitCode: number
  verdict?: string
  outDir?: string
  round?: number
  next?: string
  detail?: string
  reviewed?: ReviewedRange
  answers?: readonly ResultAnswer[]
}

/** What a finished run leaves in its result file. The exit code decides the verdict, so the two can never disagree. */
export function resultOf(run: FinishedRun): RunResultFile {
  // A `--ci-only` run that passed reviewed nothing: it is not clean, whatever its exit code.
  const verdict: ResultVerdict = run.verdict === 'ci-only' ? 'cannot-run' : (EXIT_VERDICTS[run.exitCode] ?? 'cannot-run')
  const reviewed = verdict === 'clean' || verdict === 'findings'
  const detail = reviewed ? null : (run.detail ?? (run.verdict === 'ci-only' ? 'only CI was checked (--ci-only); nothing was reviewed' : 'the run gave no reason')).slice(0, DETAIL_MAX_CHARS)
  const range = run.reviewed
  return {
    exitCode: run.exitCode,
    verdict,
    outDir: run.outDir ?? null,
    round: run.round ?? null,
    next: run.next ?? null,
    detail,
    head: range?.head ?? null,
    base: range?.base ?? null,
    baseRef: range?.baseRef ?? null,
    fromHead: range?.fromHead ?? null,
    scope: range?.scope ?? null,
    ...(range ? { mode: range.mode } : {}),
    ...(range?.repository ? { repository: range.repository } : {}),
    answers: (run.answers ?? []).map((a) => ({ ...a }))
  }
}

/** The result of a run that could not start, or broke: exit code 4. */
export function cannotRunResult(detail: string): RunResultFile {
  return resultOf({ exitCode: 4, detail })
}

let tmpCounter = 0

/** Write `text` to `file` atomically (a temp file beside it, then a rename), readable by the owner only. */
function writeOwnerOnly(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.chmodSync(tmp, 0o600)
    renameWithRetry(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

export const writeResultFile = (file: string, result: RunResultFile): void => writeOwnerOnly(file, JSON.stringify(result, null, 2) + '\n')

/**
 * Leave the result of a run that ended at `finishedAt`, and before it the mark of that end (`FILE.done`): a
 * result that cannot be written, or is lost later, can then still be told to be of that time. A mark that
 * cannot be written is told to `warn` and does not stop the result, which has the time itself. Throws when
 * the result cannot be written.
 */
export function finishResult(file: string, result: RunResultFile, finishedAt: number, warn: (text: string) => void): void {
  try {
    writeOwnerOnly(file + DONE_SUFFIX, `${process.pid} ${finishedAt}\n`)
  } catch (err) {
    warn(`cannot write ${file + DONE_SUFFIX}: ${(err as Error)?.message || err}`)
  }
  writeResultFile(file, { ...result, finishedAt })
}

const DONE_RE = /^\d+ ([1-9]\d{0,15})\n$/

/** When the run ended by its own mark (ms since the epoch), or null when it left none that is whole: then nothing says that it ended. */
export function readEnd(file: string): number | null {
  try {
    const at = DONE_RE.exec(fs.readFileSync(file + DONE_SUFFIX, 'utf8'))?.[1]
    return at === undefined ? null : Number(at)
  } catch {
    return null
  }
}

/** Names the commit a run is about to show its reviewers. Throws when it cannot: without it, a result that is lost later could not be told to be about this commit. */
export const writeReviewedHead = (file: string, head: string): void => writeOwnerOnly(file + HEAD_SUFFIX, `${head}\n`)

/** The commit a run showed its reviewers, whatever became of its result. `missing` when the run reached no reviewer, or is of an older version. Never throws. */
export function readReviewedHead(file: string): { ok: true; head: string } | { ok: false; missing: boolean } {
  try {
    const head = fs.readFileSync(file + HEAD_SUFFIX, 'utf8').trim()
    return COMMIT_RE.test(head) ? { ok: true, head } : { ok: false, missing: false }
  } catch (err) {
    return { ok: false, missing: (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' }
  }
}

/** What is at the completion mark's name: nothing, a mark of this tool, something else, or something that cannot be looked at. */
export type MarkState = { kind: 'absent' | 'ours' | 'foreign' } | { kind: 'unreadable'; code: string }

/**
 * Look at `f`. A link is foreign on every platform (`lstat` first, since `O_NOFOLLOW` does not exist on
 * Windows), the file is opened once and read to its end through that descriptor (never more than a few
 * bytes, and a short read is read on), so that what is judged is what was read. Only "not there" is
 * absent: any other failure to look is `unreadable`, never absent.
 */
export function markState(f: string): MarkState {
  try {
    const st = fs.lstatSync(f)
    if (st.isSymbolicLink() || !st.isFile()) return { kind: 'foreign' }
  } catch (err: any) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unreadable', code: String(err?.code || err) }
  }
  let fd: number
  try {
    fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { kind: 'absent' }
    return err?.code === 'ELOOP' ? { kind: 'foreign' } : { kind: 'unreadable', code: String(err?.code || err) }
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { kind: 'foreign' }
    const buf = Buffer.alloc(65)
    let n = 0
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, n)
      if (got === 0) break // the end of the file
      n += got
    }
    return n <= 64 && DONE_RE.test(buf.toString('utf8', 0, n)) ? { kind: 'ours' } : { kind: 'foreign' }
  } catch (err: any) {
    return { kind: 'unreadable', code: String(err?.code || err) }
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // a failed close after the read says nothing more about the file
    }
  }
}

/** Throws unless nothing, or a mark of this tool, is at `f`. */
function requireOurMark(f: string): void {
  const state = markState(f)
  if (state.kind === 'absent' || state.kind === 'ours') return
  if (state.kind === 'unreadable') throw new Error(`cannot check ${f} (${state.code}), so nothing was removed: name another --result-file`)
  throw new Error(`${f} is there and is not a completion mark of a review, so nothing was removed: name another --result-file`)
}

/**
 * Remove what an earlier run left at `file`: its result, its commit, its sign of life and the mark of its end. Called before a run
 * starts, so that a run that is killed leaves no result, never the earlier one to be read as its
 * own. Throws when one cannot be removed.
 */
export function clearResultFile(file: string): void {
  // The completion marker's name is only reserved by this tool, so a file there that is not one of its
  // marks (a configuration file named `<result>.done`, say) is someone else's: refuse BEFORE removing
  // anything, so that a refusal leaves the earlier result and everything else as it was.
  // The mark goes FIRST, and is looked at twice before it does (once here, once right before its removal), so that every
  // refusal comes before anything else is touched. (Another process of the same user that swaps a file in that moment cannot
  // be told from the owner's own edit: this narrows the window and removes no boundary; nothing outside the result file's own
  // folder is ever touched.)
  requireOurMark(file + DONE_SUFFIX)
  for (const f of [file + DONE_SUFFIX, file, file + HEAD_SUFFIX, file + HEARTBEAT_SUFFIX]) {
    if (f === file + DONE_SUFFIX) requireOurMark(f)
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
  for (const key of ['head', 'base', 'fromHead'] as const) if (r[key] !== null && (!isText(r[key]) || !COMMIT_RE.test(r[key] as string))) return bad(`${key} must be a commit id or null`)
  if (r.baseRef !== null && (!isText(r.baseRef) || !r.baseRef)) return bad('baseRef must be text or null')
  if (r.scope !== null && r.scope !== 'whole' && r.scope !== 'delta') return bad('scope must be whole, delta or null')
  if ((r.scope === null) !== (r.head === null) || (r.scope === null) !== (r.base === null)) return bad('head, base and scope are given together or not at all')
  if ((r.scope === 'delta') !== (r.fromHead !== null)) return bad('fromHead is given for a delta review and for no other')
  if (r.scope === null && r.baseRef !== null) return bad('baseRef needs a reviewed range')
  if (r.mode !== undefined && !isReviewMode(r.mode)) return bad('mode must be work or pr')
  if (r.repository !== undefined && (!isText(r.repository) || !r.repository)) return bad('repository must be text')
  if (r.finishedAt !== undefined && (!Number.isSafeInteger(r.finishedAt) || (r.finishedAt as number) <= 0)) return bad('finishedAt must be a time in milliseconds')
  if (!Array.isArray(r.answers)) return bad('answers must be a list')
  const answers: ResultAnswer[] = []
  for (const raw of r.answers as unknown[]) {
    const a = raw as Record<string, unknown> | null
    if (typeof a !== 'object' || a === null || Array.isArray(a)) return bad('an answer must be an object')
    if (!isText(a.reviewer) || !REVIEWER_NAME_RE.test(a.reviewer)) return bad('the reviewer of an answer must be a reviewer name')
    if (!isText(a.verdict) || !ANSWER_VERDICTS.includes(a.verdict)) return bad('the verdict of an answer must be clean, findings or error')
    if (!isText(a.text)) return bad('the text of an answer must be text')
    if (a.withheld !== null && (!isText(a.withheld) || !a.withheld)) return bad('withheld must be a reason or null')
    answers.push({ reviewer: a.reviewer, verdict: a.verdict as ResultAnswer['verdict'], text: a.text, withheld: a.withheld as string | null })
  }
  return {
    ok: true,
    result: {
      exitCode: r.exitCode as number,
      verdict: r.verdict as ResultVerdict,
      outDir: r.outDir as string | null,
      round: r.round as number | null,
      next: r.next as string | null,
      detail: r.detail as string | null,
      head: r.head as string | null,
      base: r.base as string | null,
      baseRef: r.baseRef as string | null,
      fromHead: r.fromHead as string | null,
      scope: r.scope as ReviewScopeKind | null,
      ...(r.mode === undefined ? {} : { mode: r.mode as ReviewMode }),
      ...(r.repository === undefined ? {} : { repository: r.repository as string }),
      answers,
      ...(r.finishedAt === undefined ? {} : { finishedAt: r.finishedAt as number })
    }
  }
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

/**
 * Rewrite `<file>.alive` now and every `HEARTBEAT_MS` until the returned function is called.
 * Failures are ignored: it is a sign of life and nothing else. That it stops, for whatever reason, is no
 * proof that the run ended; only `finishResult` leaves one.
 */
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

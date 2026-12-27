/**
 * Delta mode of the self-serve PR review: review only what changed since a head
 * that was already reviewed (`--delta-from <fromHead>`).
 *
 * The reviewer input is every changed line of `git diff <fromHead> <head>` plus the
 * full current text of each changed source file that is not on the full-text exclude
 * list. `deltaHash` is the SHA-256 of that exact input. The head-side line ranges of
 * the changed hunks are recorded so a later step can decide mechanically whether a
 * finding lies in the changed lines (`isInChangedLines`).
 *
 * Like the other pr-review files this runs under Node's type stripping, so it uses
 * erasable TypeScript only and imports only `node:` built-ins and pr-review-git.ts. It
 * imports nothing from `pr-review.ts` (which imports the verdict types and validator
 * from here); the binary file types of pr-review-tdd.ts are loaded on first use.
 *
 * git runs only through pr-review-git.ts (an argument list, no shell, a hardened
 * environment, replacement objects and repository programs off). Nothing here reads or
 * needs the forge token, so it can never reach a command line.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isFullTextExcluded, parseExcludeList } from './pr-review-delta-paths.ts'
import { assembleInput, escapePathForPrompt } from './pr-review-delta-prompt.ts'
import { GIT_DIFF_ARGS, GitError, normalizeHunkHeaders, runGit, toplevel, type GitResult } from './pr-review-git.ts'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The default full-text exclude list, as the design's setting
 * `prLifecycleDeltaFullTextExclude` holds it: comma-separated globs. A file that
 * matches is sent as its diff only.
 */
export const DEFAULT_DELTA_FULL_TEXT_EXCLUDE = '*.md,docs/**,**/test/**,**/tests/**,**/tests.*,*.test.*,*_test.*,*_tests.*,*.lock'

/** Head-side lines `start..end` (1-based, inclusive). `deleted` marks a pure deletion, placed at the line where the text was removed. */
export interface DeltaHunk {
  start: number
  end: number
  deleted?: true
}

export type DeltaFileStatus = 'A' | 'M' | 'D' | 'R' | 'T'
const FILE_STATUSES: ReadonlySet<string> = new Set(['A', 'M', 'D', 'R', 'T'])

export interface DeltaFile {
  /** The path at head, or for a deleted file the path it had. */
  path: string
  /** The old path of a rename, else null. */
  oldPath: string | null
  status: DeltaFileStatus
  binary: boolean
  hunks: DeltaHunk[]
}

export interface DeltaCoverage {
  ok: boolean
  problems: string[]
}

/** What a delta verdict.json holds beyond a whole-PR one. `deltaHash` is null only when no input was built. */
export interface DeltaVerdictFields {
  fromHead: string
  deltaHash: string | null
  files: DeltaFile[]
  fullTextFiles: string[]
  coverage: DeltaCoverage | null
}

/** Run error kinds only a delta run can have. */
export type DeltaRunErrorKind = 'not-ancestor' | 'git' | 'coverage'
export const DELTA_RUN_ERROR_KINDS: readonly DeltaRunErrorKind[] = ['not-ancestor', 'git', 'coverage']
/** Error kinds a delta verdict may have with no input built, so with null hashes. */
export const DELTA_NO_INPUT_ERROR_KINDS: ReadonlySet<string> = new Set(['ci', 'not-ancestor', 'git', 'too-large'])

export class DeltaError extends Error {
  kind: 'not-ancestor' | 'git' | 'too-large'
  constructor(kind: 'not-ancestor' | 'git' | 'too-large', message: string) {
    super(message)
    this.kind = kind
  }
}

// ---------------------------------------------------------------------------
// Hunks
// ---------------------------------------------------------------------------

export interface RawHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** The `@@` headers of a patch. A content line always starts with `+`, `-`, space or `\`, so only a real header starts with `@@`. */
export function parseHunkHeaders(patch: string): RawHunk[] {
  const out: RawHunk[] = []
  for (const line of patch.split('\n')) {
    const m = HUNK_RE.exec(line)
    if (!m) continue
    out.push({ oldStart: Number(m[1]), oldCount: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newCount: m[4] === undefined ? 1 : Number(m[4]) })
  }
  return out
}

/**
 * Head-side ranges of `-U0` hunks. A hunk that only removes lines has `newCount` 0 and
 * `newStart` is the head line before the gap (0 at the top of the file); it counts at the
 * line where the text was removed, that line and the one after it (the gap lies between them).
 */
export function headSideHunks(raw: readonly RawHunk[]): DeltaHunk[] {
  return raw.map((h) => (h.newCount > 0 ? { start: h.newStart, end: h.newStart + h.newCount - 1 } : { start: Math.max(h.newStart, 1), end: h.newStart + 1, deleted: true as const }))
}

export { buildDeltaPrompt, drawFence, escapePathForPrompt } from './pr-review-delta-prompt.ts'
export { isFullTextExcluded, isInChangedLines, matchesGlob, parseExcludeList, parseFindingLocation, type FindingLocation } from './pr-review-delta-paths.ts'

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** How git is run. Always `runGit` of pr-review-git.ts, except in tests, which wrap it. */
export type GitRunner = typeof runGit

const COMMIT_ID_RE = /^[0-9a-f]{7,64}$/
/** The most git may print for a list of changed files, or for the diff of a delta that has no cap. */
const GIT_BIG_BUFFER = 256 * 1024 * 1024
/** Room above the cap for what a capped diff adds to the input (the placeholders), so the cap is checked by us, with our message. */
const GIT_CAP_SLACK_BYTES = 1024 * 1024

/** A failure of the git module as the delta's own error: too much output is `too-large`, everything else is `git`. */
function asDeltaError(err: unknown, what: string): DeltaError {
  if (err instanceof DeltaError) return err
  if (err instanceof GitError) return new DeltaError(err.kind === 'too-big' ? 'too-large' : 'git', `${what}: ${err.message}`)
  throw err
}

function gitFailure(what: string, r: GitResult): DeltaError {
  const detail = r.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)
  return new DeltaError('git', `${what} failed (exit ${r.code})${detail ? `: ${detail}` : ''}`)
}

/** Run git and return its result whatever the exit code; a git that cannot run, times out or prints too much is a DeltaError. */
async function gitRaw(run: GitRunner, root: string, what: string, args: readonly string[], opts?: { maxBuffer?: number; input?: string }): Promise<GitResult> {
  try {
    return await run(root, args, opts)
  } catch (err) {
    throw asDeltaError(err, what)
  }
}

/** Run git and return its output; a non-zero exit is a DeltaError. */
async function git(run: GitRunner, root: string, what: string, args: readonly string[], opts?: { maxBuffer?: number; input?: string }): Promise<string> {
  const r = await gitRaw(run, root, what, args, opts)
  if (r.code !== 0) throw gitFailure(what, r)
  return r.stdout
}

/** The full id of the commit `id` names, only when `id` is a prefix of it, so a branch or tag spelled like hex cannot stand for a commit. Null otherwise. */
async function tryResolveCommit(run: GitRunner, repoDir: string, id: string): Promise<string | null> {
  if (!COMMIT_ID_RE.test(id)) return null
  const r = await gitRaw(run, repoDir, 'git rev-parse', ['rev-parse', '--verify', '--quiet', `${id}^{commit}`])
  const full = r.stdout.trim()
  return r.code === 0 && COMMIT_ID_RE.test(full) && full.startsWith(id) ? full : null
}

async function resolveCommit(run: GitRunner, repoDir: string, id: string, label: string): Promise<string> {
  if (!COMMIT_ID_RE.test(id)) throw new DeltaError('git', `${label} ${JSON.stringify(id)} is not a commit id`)
  const full = await tryResolveCommit(run, repoDir, id)
  if (full === null) throw new DeltaError('git', `${label} ${id} is not a commit in ${repoDir}; fetch it into that repository first`)
  return full
}

/**
 * The full id for a `--delta-from` value, so the run folder and `fromHead` are the same however it
 * was typed. When the folder cannot say (it lacks the commit, or is not a repository) the typed
 * value is returned with `resolved: false`.
 */
export async function resolveDeltaFrom(repoDir: string, typed: string, run: GitRunner = runGit): Promise<{ sha: string; resolved: boolean }> {
  try {
    if (!fs.statSync(repoDir).isDirectory()) return { sha: typed, resolved: false }
    const full = await tryResolveCommit(run, repoDir, typed)
    return full === null ? { sha: typed, resolved: false } : { sha: full, resolved: true }
  } catch {
    return { sha: typed, resolved: false }
  }
}

// ---------------------------------------------------------------------------
// Building the delta
// ---------------------------------------------------------------------------

interface RawEntry {
  status: DeltaFileStatus
  oldMode: string
  newMode: string
  oldBlob: string
  newBlob: string
  path: string
  oldPath: string | null
}

/** One change as git lists it, for telling whether two listings hold the same change. */
const entryKey = (e: RawEntry) => [e.status, e.oldMode, e.newMode, e.oldBlob, e.newBlob, e.oldPath ?? '', e.path].join('\t')

/** Parse `git diff --raw -z --no-abbrev`: `:<modes> <shas> <status>\0<path>\0` and, for a rename, a second path. */
function parseRaw(text: string): RawEntry[] {
  const toks = text.split('\0')
  const out: RawEntry[] = []
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    if (!t) continue
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/.exec(t)
    if (!m) throw new DeltaError('git', `unexpected line in git diff --raw output: ${JSON.stringify(t.slice(0, 80))}`)
    const letter = m[5]
    if (!FILE_STATUSES.has(letter)) throw new DeltaError('git', `unexpected change status ${letter} in git diff --raw output`)
    const first = toks[++i]
    if (first === undefined || first === '') throw new DeltaError('git', 'git diff --raw output ended inside an entry')
    if (letter === 'R') {
      const second = toks[++i]
      if (second === undefined || second === '') throw new DeltaError('git', 'git diff --raw output ended inside a rename')
      out.push({ status: 'R', oldMode: m[1], newMode: m[2], oldBlob: m[3], newBlob: m[4], path: second, oldPath: first })
    } else {
      out.push({ status: letter as DeltaFileStatus, oldMode: m[1], newMode: m[2], oldBlob: m[3], newBlob: m[4], path: first, oldPath: null })
    }
  }
  return out
}

/** A name as git writes it in a `diff --git` header: C-quoted only when it holds a quote, a backslash or a control character. */
function gitHeaderName(name: string): string {
  if (!/["\\\x00-\x1f\x7f]/.test(name)) return name
  const escapes: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\x0b': '\\v', '\f': '\\f', '\r': '\\r' }
  let out = '"'
  for (const ch of name) {
    const code = ch.codePointAt(0)!
    out += escapes[ch] ?? (code < 0x20 || code === 0x7f ? '\\' + code.toString(8).padStart(3, '0') : ch)
  }
  return out + '"'
}

function diffHeader(f: Pick<DeltaFile, 'path' | 'oldPath'>): string {
  return `diff --git ${gitHeaderName('a/' + (f.oldPath ?? f.path))} ${gitHeaderName('b/' + f.path)}`
}

/** Split a diff into its `diff --git` sections. A content line starts with `+`, `-`, space or `\`, so a section can only start at a real header. */
function splitSections(diff: string): { header: string; text: string }[] {
  const out: { header: string; text: string }[] = []
  let current: { header: string; lines: string[] } | null = null
  const flush = () => {
    if (current) out.push({ header: current.header, text: current.lines.join('\n') })
  }
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      current = { header: line, lines: [line] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  flush()
  return out
}

const within = (outerStart: number, outerCount: number, innerStart: number, innerCount: number) =>
  innerStart >= outerStart && innerStart + innerCount <= outerStart + outerCount

export interface DeltaBuild {
  /** Full commit ids. */
  fromHead: string
  head: string
  /** `git diff fromHead head` for the text files, then a placeholder line per binary file, as the reviewers get it: hunk headers cut after the closing `@@`, every NUL as `\u0000`. */
  diff: string
  /** The exact reviewer input, in the form `deltaHash` is taken over: the diff, then the full text of each changed source file not on the exclude list. */
  input: string
  /**
   * `input` before the NULs were escaped. Scan this for secrets too: the escape ends in a word
   * character, which hides a token that follows a NUL from the rules that need a word boundary.
   * Equal to `input` when no NUL was found. Never sent, never hashed.
   */
  rawInput: string
  /** Every path and old path of the changed files as git printed them. Scan these for secrets too: the escaped names in the input can hide a token behind an escape. */
  rawPaths: string[]
  /** The same input with `[fence <token>]` in every delimiter line (see `drawFence`). Removing the token gives `input` back. */
  renderInput: (fence: string) => string
  diffHash: string
  deltaHash: string
  files: DeltaFile[]
  /** Paths whose full text is in the input. */
  fullTextFiles: string[]
  /** Changed files sent as their diff only. */
  diffOnlyFiles: string[]
  coverage: DeltaCoverage
}

/** Most changed files a delta may have. A larger one is refused with `too-large`: it is not a delta to review in one go. */
export const MAX_DELTA_FILES = 2000

export interface BuildDeltaOptions {
  repoDir: string
  fromHead: string
  head: string
  /** Globs of files sent as their diff only: a comma-separated string (the setting's form) or a list. Default `DEFAULT_DELTA_FULL_TEXT_EXCLUDE`. An empty list sends every changed text file in full. */
  fullTextExclude?: string | readonly string[]
  /** Refuse with `too-large` when the diff, or the diff plus the full text, is over this many bytes. Default: no cap. */
  maxInputBytes?: number
  /** Refuse with `too-large` beyond this many changed files. Default `MAX_DELTA_FILES`. */
  maxFiles?: number
  /** For tests: wraps `runGit`. */
  git?: GitRunner
}

const GIT_CONCURRENCY = 8
/** git's own test for a binary file looks at this many leading bytes. */
const BINARY_PROBE_BYTES = 8000
const BLOB_ID_CHARS = 12
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(['100644', '100755'])
const GIT_PATH_BATCH_CHARS = 6000

/** `fn` over `items` with a few running at once. The results keep the order of `items`. */
async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const escapeNul = (text: string) => text.replace(/\0/g, '\\u0000')

function excludePatterns(opt: string | readonly string[] | undefined): string[] {
  const text = opt === undefined ? DEFAULT_DELTA_FULL_TEXT_EXCLUDE : typeof opt === 'string' ? opt : opt.join(',')
  const parsed = parseExcludeList(text)
  if (parsed.errors.length) throw new Error(`full-text exclude list: ${parsed.errors.join('; ')}`)
  return parsed.patterns
}

/** Paths in groups short enough for one command line. A rename keeps both its paths in one group. */
function pathBatches(groups: readonly (readonly string[])[]): string[][] {
  const out: string[][] = []
  let current: string[] = []
  let chars = 0
  for (const group of groups) {
    const size = group.reduce((n, p) => n + p.length + 1, 0)
    if (current.length && chars + size > GIT_PATH_BATCH_CHARS) {
      out.push(current)
      current = []
      chars = 0
    }
    current.push(...group)
    chars += size
  }
  if (current.length) out.push(current)
  return out
}

/** The size of each blob in `ids`, null for one that is missing or not a blob. One `git cat-file --batch-check` for all of them. */
async function blobSizes(run: GitRunner, root: string, ids: readonly string[]): Promise<Map<string, number | null>> {
  const sizes = new Map<string, number | null>()
  if (ids.length === 0) return sizes
  const out = await git(run, root, 'git cat-file --batch-check', ['cat-file', '--batch-check'], { input: ids.join('\n') + '\n', maxBuffer: GIT_BIG_BUFFER })
  const answers = out.split('\n').filter((l) => l !== '')
  if (answers.length !== ids.length) throw new DeltaError('git', `git cat-file --batch-check answered ${answers.length} lines for ${ids.length} blobs`)
  ids.forEach((id, i) => {
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(answers[i])
    sizes.set(id, m ? Number(m[1]) : null)
  })
  return sizes
}

/** Whether a NUL byte is in the first 8000 bytes of the blob (git's own test for a binary file). */
async function hasNulInProbe(run: GitRunner, root: string, id: string): Promise<boolean> {
  let head: string
  try {
    head = (await run(root, ['cat-file', 'blob', id], { maxBuffer: BINARY_PROBE_BYTES })).stdout
  } catch (err) {
    if (!(err instanceof GitError) || err.kind !== 'too-big') throw asDeltaError(err, 'git cat-file')
    head = err.partial ?? ''
  }
  return head.slice(0, BINARY_PROBE_BYTES).includes('\0')
}

/** The last extension of a name, lower-cased, or '' when it has none. */
const extensionOf = (p: string) => (p.includes('.') ? p.slice(p.lastIndexOf('.') + 1).toLowerCase() : '')

/**
 * A loader of the file types that are binary by name, which pr-review-tdd.ts holds. It imports
 * on the first call, not at load: pr-review-tdd.ts imports pr-review.ts, which imports this
 * file, so a static import fails when this file is loaded first. A failed import is not kept:
 * the next call tries again.
 */
export function makeKnownBinaryExtensionsLoader(importer: () => Promise<{ KNOWN_BINARY_EXTENSIONS: ReadonlySet<string> }>): () => Promise<ReadonlySet<string>> {
  let known: ReadonlySet<string> | undefined
  return async () => {
    known ??= (await importer()).KNOWN_BINARY_EXTENSIONS
    return known
  }
}
const loadKnownBinaryExtensions = makeKnownBinaryExtensionsLoader(() => import('./pr-review-tdd.ts'))

/** One side of a changed file: a regular file's blob. */
interface Side {
  id: string
  size: number | null
}

/** Every file at `head`, changed or not, as git names it: the list `isInChangedLines` needs to call a file unchanged. */
export async function listHeadPaths(repoDir: string, head: string, run: GitRunner = runGit): Promise<string[]> {
  let root = repoDir
  try {
    root = await toplevel(repoDir)
  } catch (err) {
    if (err instanceof GitError) throw asDeltaError(err, 'git rev-parse --show-toplevel')
  }
  const full = await resolveCommit(run, root, head, 'head')
  const out = await git(run, root, 'git ls-tree', ['ls-tree', '-r', '-z', '--name-only', '--full-tree', full], { maxBuffer: GIT_BIG_BUFFER })
  return out.split('\0').filter((p) => p !== '')
}

/**
 * Build the review input for the changes from `fromHead` to `head` in the repository at
 * `repoDir`, which must hold both commits. Throws `DeltaError` for a commit it does not
 * have, git that fails, times out or prints too much, a `fromHead` that is not an ancestor of
 * `head`, and input over the limits. Everything else is returned, with `coverage` saying
 * whether every changed file and line is in the input.
 *
 * A file is binary by its blobs, as in the TDD evidence: a NUL byte in the first 8000 bytes of
 * a side and then a known binary name, a side that is not valid UTF-8, or a side too large to
 * read. Attributes and git's own say-so do not count (`--text` makes git print every file). A
 * file with a NUL that is valid UTF-8 text is text: its NULs are sent as `\u0000`, after the
 * raw input is kept for the secret scan and before anything is hashed.
 */
export async function buildDelta(opts: BuildDeltaOptions): Promise<DeltaBuild> {
  const run = opts.git ?? runGit
  const patterns = excludePatterns(opts.fullTextExclude)
  const maxBytes = opts.maxInputBytes ?? Number.POSITIVE_INFINITY
  const maxFiles = opts.maxFiles ?? MAX_DELTA_FILES
  const { repoDir } = opts
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) throw new DeltaError('git', `repository folder ${repoDir} does not exist`)
  // Paths are named from the root of the work tree, so a folder inside it (or a symlink to one) works. A folder that
  // is not a work tree is handed on as it is: the first git command then says what is wrong with it.
  let root = repoDir
  try {
    root = await toplevel(repoDir)
  } catch (err) {
    if (err instanceof GitError) throw asDeltaError(err, 'git rev-parse --show-toplevel')
  }
  const fromHead = await resolveCommit(run, root, opts.fromHead, 'fromHead')
  const head = await resolveCommit(run, root, opts.head, 'head')
  const ancestor = await gitRaw(run, root, 'git merge-base --is-ancestor', ['merge-base', '--is-ancestor', fromHead, head])
  if (ancestor.code === 1) {
    throw new DeltaError('not-ancestor', `${fromHead} is not an ancestor of ${head}: the history was rewritten or force-pushed, so there is no delta to review`)
  }
  if (ancestor.code !== 0) {
    const shallow = fs.existsSync(path.join(await gitCommonDir(run, root), 'shallow'))
    throw new DeltaError('git', `git merge-base --is-ancestor failed (exit ${ancestor.code})${shallow ? `: ${repoDir} is a shallow clone, so it cannot decide whether ${fromHead} is an ancestor of ${head}; fetch more history into it` : ancestor.stderr ? `: ${ancestor.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)}` : ''}`)
  }

  const range = [fromHead, head, '--']
  const raw = parseRaw(await git(run, root, 'git diff --raw', ['diff', ...GIT_DIFF_ARGS, '--no-patch', '--raw', '--no-abbrev', '-z', ...range], { maxBuffer: GIT_BIG_BUFFER }))
  if (raw.length > maxFiles) throw new DeltaError('too-large', `the delta changes ${raw.length} files, over the cap of ${maxFiles} files`)
  for (const e of raw) {
    // git printed a byte that is not UTF-8 in this name, so a pathspec cannot name the file and its diff would be silently dropped.
    const odd = [e.path, e.oldPath].find((p) => p !== null && p.includes('\uFFFD'))
    if (odd) throw new DeltaError('git', `the changed path ${JSON.stringify(odd)} is not valid UTF-8, so git cannot be asked for its diff`)
  }

  const problems: string[] = []
  const files: DeltaFile[] = raw.map((e) => ({ path: e.path, oldPath: e.oldPath, status: e.status, binary: false, hunks: [] }))

  // Which files are binary: from the blobs on each side, never from git's say-so or an attribute.
  const wanted = new Set<string>()
  for (const e of raw) {
    if (e.status !== 'A' && REGULAR_FILE_MODES.has(e.oldMode)) wanted.add(e.oldBlob)
    if (e.status !== 'D' && REGULAR_FILE_MODES.has(e.newMode)) wanted.add(e.newBlob)
  }
  const sizeOf = await blobSizes(run, root, [...wanted])
  const sidesFor = (e: RawEntry): Side[] => {
    const sides: Side[] = []
    if (e.status !== 'A' && REGULAR_FILE_MODES.has(e.oldMode)) sides.push({ id: e.oldBlob, size: sizeOf.get(e.oldBlob) ?? null })
    if (e.status !== 'D' && REGULAR_FILE_MODES.has(e.newMode)) sides.push({ id: e.newBlob, size: sizeOf.get(e.newBlob) ?? null })
    return sides
  }
  const knownBinary = await loadKnownBinaryExtensions()
  // A file may stand for a placeholder only when every name it has is a binary name and every side it has is a
  // regular file: a type change (to a symlink or a submodule) is shown in full, and so is a source file with a NUL in it.
  const mayBeBinary = raw.map((e) => {
    const names = [e.path, e.oldPath].filter((p): p is string => p !== null)
    const regular = e.status !== 'T' && (e.status === 'A' || REGULAR_FILE_MODES.has(e.oldMode)) && (e.status === 'D' || REGULAR_FILE_MODES.has(e.newMode))
    return regular && names.every((p) => knownBinary.has(extensionOf(p)))
  })
  const missing = new Set<number>()
  raw.forEach((e, i) => {
    const gone = sidesFor(e).find((s) => s.size === null)
    if (!gone) return
    missing.add(i)
    problems.push(`${e.path}: its blob ${gone.id.slice(0, BLOB_ID_CHARS)} is missing or is not a blob, so its content cannot be checked`)
  })
  // Whatever is not a candidate for a placeholder is sent in full, so its size is a floor under the input: over the cap, stop before reading anything.
  let floor = 0
  raw.forEach((e, i) => {
    if (!mayBeBinary[i] && !missing.has(i) && e.status !== 'D' && REGULAR_FILE_MODES.has(e.newMode) && !isFullTextExcluded(e.path, patterns)) floor += sizeOf.get(e.newBlob) ?? 0
  })
  if (floor > maxBytes) throw new DeltaError('too-large', `the diff and the full text of the changed files add up to more than the cap of ${maxBytes} bytes`)
  await mapPool(raw, GIT_CONCURRENCY, async (e, i) => {
    if (!mayBeBinary[i] || missing.has(i)) return
    for (const s of sidesFor(e)) {
      if ((s.size as number) > 0 && (await hasNulInProbe(run, root, s.id))) {
        files[i].binary = true
        return
      }
    }
  })

  // A file's section is told by its `diff --git` header, and git does not quote a space, so two renames can print one header
  // (`x` -> `a b/t` and `x b/a` -> `t`). Such a delta is refused: neither section may stand for the other.
  const filesByHeader = new Map<string, string[]>()
  for (const f of files) filesByHeader.set(diffHeader(f), [...(filesByHeader.get(diffHeader(f)) ?? []), f.path])
  for (const [header, paths] of filesByHeader) {
    if (paths.length > 1) problems.push(`${paths.length} changed files print the same diff header, so their sections cannot be told apart: ${header.slice(0, 120)}`)
  }

  // The diff of the text files. A binary file gets a one-line placeholder instead: its bytes are never sent.
  const textIdx = files.map((_, i) => i).filter((i) => !files[i].binary)
  const batches = pathBatches(textIdx.map((i) => (raw[i].oldPath === null ? [raw[i].path] : [raw[i].oldPath as string, raw[i].path])))
  const diffBuffer = Number.isFinite(maxBytes) ? maxBytes + GIT_CAP_SLACK_BYTES : GIT_BIG_BUFFER
  let textDiff = ''
  let diffBytes = 0
  // A pathspec that names a file also names everything under a directory of that name, so a file and a directory that
  // swap places print the other's sections too. Each listed file's section is kept once; an unlisted one is kept for the coverage check to name.
  const listedHeaders = new Set(textIdx.map((i) => diffHeader(files[i])))
  const seenHeaders = new Map<string, string[]>()
  const listedEntries = new Set(raw.map(entryKey))
  for (const batch of batches) {
    // A batch pairs renames among the paths it names, which can differ from the full list: what it prints is checked against that list too.
    const batchRaw = parseRaw(await git(run, root, 'git diff --raw', ['diff', ...GIT_DIFF_ARGS, '--no-patch', '--raw', '--no-abbrev', '-z', fromHead, head, '--', ...batch], { maxBuffer: GIT_BIG_BUFFER }))
    for (const e of batchRaw) if (!listedEntries.has(entryKey(e))) problems.push(`${e.path}: a git call printed a change (${e.status}${e.oldPath === null ? '' : ` from ${e.oldPath}`}) that is not in the list of changes`)
    const part = keepFirstSections(normalizeHunkHeaders(await git(run, root, 'git diff', ['diff', ...GIT_DIFF_ARGS, fromHead, head, '--', ...batch], { maxBuffer: diffBuffer })), listedHeaders, seenHeaders, problems)
    textDiff += part
    diffBytes += Buffer.byteLength(escapeNul(part), 'utf8')
    if (diffBytes > maxBytes) throw new DeltaError('too-large', `the delta diff is over the cap of ${maxBytes} bytes`)
  }
  const placeholders = files.flatMap((f, i) => (f.binary ? [binaryPlaceholder(f, raw[i], sizeOf)] : []))
  let rawDiff = textDiff
  if (placeholders.length) rawDiff = (rawDiff && !rawDiff.endsWith('\n') ? rawDiff + '\n' : rawDiff) + placeholders.join('\n') + '\n'
  const diff = escapeNul(rawDiff)
  diffBytes = Buffer.byteLength(diff, 'utf8')
  if (diffBytes > maxBytes) throw new DeltaError('too-large', `the delta diff is ${diffBytes} bytes, over the cap of ${maxBytes} bytes`)

  // Head-side hunk ranges of the text files, from a -U0 diff of each.
  const rawHunks = new Map<string, RawHunk[]>()
  const patches = await mapPool(textIdx, GIT_CONCURRENCY, async (i) => {
    const e = raw[i]
    const pathspec = e.oldPath === null ? [e.path] : [e.oldPath, e.path]
    // Only this file's own sections: its name may also be the directory that held, or now holds, other changed files.
    const out = normalizeHunkHeaders(await git(run, root, `git diff -U0 ${e.path}`, ['diff', ...GIT_DIFF_ARGS, '-U0', fromHead, head, '--', ...pathspec], { maxBuffer: GIT_BIG_BUFFER }))
    return splitSections(out).filter((sec) => sec.header === diffHeader(files[i])).map((sec) => sec.text).join('\n')
  })
  textIdx.forEach((i, k) => {
    const patch = patches[k]
    if (!patch.includes('diff --git ')) problems.push(`${raw[i].path}: git printed no diff for a path it lists as changed`)
    const hunks = parseHunkHeaders(patch)
    rawHunks.set(raw[i].path, hunks)
    files[i].hunks = headSideHunks(hunks)
  })

  // Coverage: every changed text file has a section in the diff, every changed line is in a hunk of it.
  const sections = splitSections(textDiff)
  const byHeader = new Map<string, number[]>()
  sections.forEach((s, i) => byHeader.set(s.header, [...(byHeader.get(s.header) ?? []), i]))
  const claimed = new Set<number>()
  for (const i of textIdx) {
    const f = files[i]
    const mine = (byHeader.get(diffHeader(f)) ?? []).map((n) => ({ s: sections[n], n }))
    if (mine.length === 0) {
      problems.push(`${f.path}: no section for it in the delta diff`)
      continue
    }
    for (const { n } of mine) {
      if (claimed.has(n)) problems.push(`${f.path}: its section of the delta diff is also claimed by another changed file`)
      claimed.add(n)
    }
    const sent = mine.flatMap(({ s }) => parseHunkHeaders(s.text))
    for (const h of rawHunks.get(f.path) ?? []) {
      const covered = sent.some((s) => (h.newCount > 0 ? within(s.newStart, s.newCount, h.newStart, h.newCount) : within(s.oldStart, s.oldCount, h.oldStart, h.oldCount)))
      if (!covered) problems.push(`${f.path}: ${h.newCount > 0 ? `head lines ${h.newStart}-${h.newStart + h.newCount - 1}` : `lines removed at old line ${h.oldStart}`} are not in the delta diff`)
    }
  }
  sections.forEach((s, n) => {
    if (!claimed.has(n)) problems.push(`the delta diff holds a section git diff --raw did not list: ${s.header.slice(0, 120)}`)
  })

  // Full text of each changed text file that is not on the exclude list. Sizes first, so a delta
  // that is too large is refused before its files are loaded.
  const eligible: boolean[] = files.map((f, i) => f.status !== 'D' && !f.binary && REGULAR_FILE_MODES.has(raw[i].newMode) && sizeOf.get(raw[i].newBlob) != null && !isFullTextExcluded(f.path, patterns))
  let total = diffBytes
  for (const [i, ok] of eligible.entries()) if (ok) total += sizeOf.get(raw[i].newBlob) ?? 0
  if (total > maxBytes) throw new DeltaError('too-large', `the diff and the full text of the changed files add up to more than the cap of ${maxBytes} bytes`)
  const texts = await mapPool(files, GIT_CONCURRENCY, async (_f, i): Promise<string | null> => {
    if (!eligible[i]) return null
    return git(run, root, `git cat-file ${files[i].path}`, ['cat-file', 'blob', raw[i].newBlob], { maxBuffer: (sizeOf.get(raw[i].newBlob) ?? 0) + 1024 })
  })
  const rawBlocks: { path: string; text: string }[] = []
  const fullTextFiles: string[] = []
  for (const [i, f] of files.entries()) {
    const text = texts[i]
    if (text === null) continue
    rawBlocks.push({ path: f.path, text })
    fullTextFiles.push(f.path)
  }
  const diffOnlyFiles = files.map((f) => f.path).filter((p) => !fullTextFiles.includes(p))

  const blocks = rawBlocks.map((b) => ({ path: b.path, text: escapeNul(b.text) }))
  const input = assembleInput(diff, blocks, diffOnlyFiles)
  const rawInput = assembleInput(rawDiff, rawBlocks, diffOnlyFiles)
  for (const p of fullTextFiles) if (!input.includes(`===== full text of ${escapePathForPrompt(p)} at head`)) problems.push(`${p}: its full text is not in the input`)

  return {
    fromHead,
    head,
    diff,
    input,
    rawInput,
    rawPaths: files.flatMap((f) => (f.oldPath === null ? [f.path] : [f.path, f.oldPath])),
    renderInput: (fence) => assembleInput(diff, blocks, diffOnlyFiles, fence),
    diffHash: sha256(diff),
    deltaHash: sha256(input),
    files,
    fullTextFiles,
    diffOnlyFiles,
    coverage: { ok: problems.length === 0, problems }
  }
}

/** The one line that stands for a binary file in the diff: its name, the mode, size and start of the blob id on each side. Only a file with regular files on its present sides gets one. */
function binaryPlaceholder(f: DeltaFile, e: RawEntry, sizeOf: ReadonlyMap<string, number | null>): string {
  const before = e.status !== 'A'
  const after = e.status !== 'D'
  const absent = 'absent'
  const name = f.oldPath === null ? escapePathForPrompt(f.path) : `${escapePathForPrompt(f.path)} (renamed from ${escapePathForPrompt(f.oldPath)})`
  const modes = `${before ? e.oldMode : absent} -> ${after ? e.newMode : absent}`
  const sizes = `${before ? (sizeOf.get(e.oldBlob) ?? '?') : absent} -> ${after ? (sizeOf.get(e.newBlob) ?? '?') : absent}`
  const blobs = `${before ? e.oldBlob.slice(0, BLOB_ID_CHARS) : absent}/${after ? e.newBlob.slice(0, BLOB_ID_CHARS) : absent}`
  return `binary file changed: ${name} (mode ${modes}, ${sizes} bytes, blob ${blobs})`
}

/**
 * The sections of one `git diff` output. A listed header that an earlier call already printed is
 * dropped (it is the other file of a file/directory swap, named by this call's pathspec too);
 * every section of a header new to this call is kept, so a type change that prints two sections
 * under one header keeps both. A header that is not listed is kept as it is.
 */
function keepFirstSections(diff: string, listed: ReadonlySet<string>, seen: Map<string, string[]>, problems: string[]): string {
  if (!diff) return diff
  const printedBefore = new Set(seen.keys())
  const kept = splitSections(diff).filter((s) => {
    if (!listed.has(s.header)) return true
    if (printedBefore.has(s.header)) {
      // A repeat is the same section again; one that differs was paired differently, and dropping it would hide a change.
      if (!(seen.get(s.header) ?? []).includes(s.text.trimEnd())) problems.push(`${s.header.slice(0, 120)}: a later git call printed it differently from the one kept, so one of the two is not shown`)
      return false
    }
    seen.set(s.header, [...(seen.get(s.header) ?? []), s.text.trimEnd()])
    return true
  })
  const out = kept.map((s) => s.text).join('\n')
  return out && !out.endsWith('\n') ? out + '\n' : out
}

/** The folder that holds the repository's shared data (`shallow` lives there), or the work tree's `.git` when git cannot say. */
async function gitCommonDir(run: GitRunner, root: string): Promise<string> {
  try {
    const out = (await gitRaw(run, root, 'git rev-parse --git-common-dir', ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim()
    if (out) return out
  } catch {
    // fall through
  }
  return path.join(root, '.git')
}

/** The delta fields of a verdict.json for a finished build. */
export function deltaFieldsOf(build: DeltaBuild): DeltaVerdictFields {
  return { fromHead: build.fromHead, deltaHash: build.deltaHash, files: build.files, fullTextFiles: build.fullTextFiles, coverage: build.coverage }
}

/** The delta fields of a verdict.json for a run that stopped before any input was built. */
export function emptyDeltaFields(fromHead: string): DeltaVerdictFields {
  return { fromHead, deltaHash: null, files: [], fullTextFiles: [], coverage: null }
}

// ---------------------------------------------------------------------------
// Validation of the delta fields of a verdict.json
// ---------------------------------------------------------------------------

const SHA_RE = /^[0-9a-f]{7,64}$/
const SHA256_RE = /^[0-9a-f]{64}$/

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function readHunk(x: unknown): DeltaHunk | null {
  if (!isObject(x) || !Number.isSafeInteger(x.start) || !Number.isSafeInteger(x.end)) return null
  const start = x.start as number
  const end = x.end as number
  if (start < 1 || end < start) return null
  if (x.deleted === undefined) return { start, end }
  return x.deleted === true ? { start, end, deleted: true } : null
}

/**
 * Check the delta fields of a parsed verdict.json and return them normalized. `errorKind`
 * is the verdict's own. The cross-checks with fields outside this group (the hashes being
 * null together, the verdict) are made by the caller.
 */
export function validateDeltaFields(raw: Record<string, unknown>, errorKind: unknown): { ok: true; fields: DeltaVerdictFields } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error })
  if (typeof raw.fromHead !== 'string' || !SHA_RE.test(raw.fromHead)) return bad('fromHead must be a commit SHA')
  if (raw.deltaHash !== null && (typeof raw.deltaHash !== 'string' || !SHA256_RE.test(raw.deltaHash))) return bad('deltaHash must be a SHA-256 hex digest or null')
  if (!Array.isArray(raw.files)) return bad('files must be an array')
  const files: DeltaFile[] = []
  for (const [i, f] of raw.files.entries()) {
    const at = `files[${i}]`
    if (!isObject(f) || typeof f.path !== 'string' || !f.path) return bad(`${at} needs a path`)
    if (f.oldPath !== null && (typeof f.oldPath !== 'string' || !f.oldPath)) return bad(`${at}.oldPath must be a path or null`)
    if (typeof f.status !== 'string' || !FILE_STATUSES.has(f.status)) return bad(`${at}.status must be one of A, M, D, R, T`)
    if ((f.status === 'R') !== (f.oldPath !== null)) return bad(`${at}.oldPath must be set exactly for a rename`)
    if (typeof f.binary !== 'boolean') return bad(`${at}.binary must be true or false`)
    if (!Array.isArray(f.hunks)) return bad(`${at}.hunks must be an array`)
    const hunks: DeltaHunk[] = []
    for (const [j, h] of f.hunks.entries()) {
      const hunk = readHunk(h)
      if (!hunk) return bad(`${at}.hunks[${j}] must be head-side lines 1 <= start <= end, with deleted true or absent`)
      if (hunk.deleted && f.status === 'A') return bad(`${at}.hunks[${j}] cannot be a deletion in an added file`)
      hunks.push(hunk)
    }
    files.push({ path: f.path, oldPath: f.oldPath as string | null, status: f.status as DeltaFileStatus, binary: f.binary, hunks })
  }
  if (!Array.isArray(raw.fullTextFiles) || raw.fullTextFiles.some((p) => typeof p !== 'string')) return bad('fullTextFiles must be an array of paths')
  const fullTextFiles = raw.fullTextFiles as string[]
  const byPath = new Map(files.map((f) => [f.path, f]))
  for (const p of fullTextFiles) {
    const f = byPath.get(p)
    if (!f) return bad(`fullTextFiles names ${p}, which is not in files`)
    if (f.status === 'D' || f.binary) return bad(`fullTextFiles names ${p}, which is ${f.status === 'D' ? 'deleted' : 'binary'} and has no full text`)
  }
  if (errorKind !== 'empty-diff' && typeof raw.head === 'string' && (raw.head.startsWith(raw.fromHead) || raw.fromHead.startsWith(raw.head))) return bad('fromHead must differ from head: a delta from a head to itself is empty')
  if ((raw.verdict === 'clean' || raw.verdict === 'findings') && files.length === 0) return bad('a clean or findings verdict needs changed files, but files is empty')
  let coverage: DeltaCoverage | null = null
  if (raw.coverage !== null) {
    const c = raw.coverage
    if (!isObject(c) || typeof c.ok !== 'boolean' || !Array.isArray(c.problems) || c.problems.some((p) => typeof p !== 'string')) return bad('coverage must be null or { ok, problems }')
    coverage = { ok: c.ok, problems: c.problems as string[] }
    if (coverage.ok && coverage.problems.length) return bad('coverage.ok is true but coverage.problems is not empty')
    if (!coverage.ok && coverage.problems.length === 0) return bad('coverage.ok is false but coverage.problems is empty')
  }
  const deltaHash = raw.deltaHash as string | null
  if (deltaHash === null) {
    if (coverage !== null) return bad('coverage must be null when deltaHash is')
  } else if (coverage === null) {
    return bad('coverage must be set when deltaHash is')
  }
  if (coverage && !coverage.ok && errorKind !== 'coverage') return bad('a failed coverage check must make the verdict an error of kind coverage')
  if (errorKind === 'coverage' && (coverage === null || coverage.ok)) return bad('an error of kind coverage needs a failed coverage check')
  if ((errorKind === 'not-ancestor' || errorKind === 'git') && (deltaHash !== null || files.length || fullTextFiles.length)) {
    return bad(`an error of kind ${errorKind} has no input: deltaHash must be null and files and fullTextFiles empty`)
  }
  return { ok: true, fields: { fromHead: raw.fromHead, deltaHash, files, fullTextFiles, coverage } }
}

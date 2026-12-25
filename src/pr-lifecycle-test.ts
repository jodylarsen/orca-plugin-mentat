// The PR lifecycle engine's test runner (docs/pr-lifecycle-engine.md section 3.2.8).
//
// It runs a repository's full test command and reports the outcome. It does not
// decide anything: the engine turns the result into a receipt.
//
// Constraints (section 16): `node:` built-ins only, no imports of other plugin
// modules, erasable TypeScript, and no shell. The test runner never receives a
// forge or reviewer token: the child's environment is an allowlist.

import { execFile as nodeExecFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

// ---------------------------------------------------------------------------
// Options and result
// ---------------------------------------------------------------------------

export interface TestRunOptions {
  /** The command and its arguments. Never run through a shell. */
  argv: readonly string[]
  /** Optional prefix put before `argv`, such as a container runner. */
  wrapper?: readonly string[]
  cwd: string
  /** Where allowlisted variables are taken from. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
  /** Variable names passed on top of the allowlist, even when they look secret. */
  envExtraNames?: readonly string[]
  timeoutMs: number
  logPath: string
  /** Size cap for the stored log. The head and the end are kept. */
  maxLogBytes: number
  /** A regular expression with exactly one capture group, matched against the log. */
  coverageRegex?: string
  /** How many bytes of the (scrubbed) log's end `logTail` holds. Default 16 KiB. */
  tailBytes?: number
  /** Time between the polite kill signal and the hard kill on POSIX. Default 2000. */
  killGraceMs?: number
  /** How long to wait for the output pipes to close after the command exits. Default 2000. */
  closeGraceMs?: number
}

export interface TestRunResult {
  /** The exit code. Null when the command was killed, timed out or never started. */
  exit: number | null
  timedOut: boolean
  signal: string | null
  durationMs: number
  logPath: string
  /** A percentage from `coverageRegex`, or undefined when there is no match. */
  coverage?: number
  /** The end of the log, with secrets redacted. Safe to show or hand to an agent. */
  logTail: string
  /** The log hit `maxLogBytes` and the middle was dropped. */
  truncated: boolean
  /** How many secret-shaped strings were redacted from the log. */
  redactions: number
  /** Set when the command could not be started. The log file may not exist then. */
  spawnError?: string
  /** Set when the log could not be written or read back. */
  logError?: string
}

const DEFAULT_TAIL_BYTES = 16 * 1024
const MAX_RETAINED_TAIL_BYTES = 32 * 1024
const DEFAULT_KILL_GRACE_MS = 2000
const DEFAULT_CLOSE_GRACE_MS = 2000
const MAX_COVERAGE_LINE_CHARS = 4096

// ---------------------------------------------------------------------------
// Child environment
// ---------------------------------------------------------------------------

const ENV_NAMES = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'TMPDIR', 'TMP', 'TEMP'])
const ENV_PREFIXES = ['LC_', 'XDG_']
const WINDOWS_ENV_NAMES = new Set(
  [
    'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'APPDATA', 'LOCALAPPDATA',
    'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
    'CommonProgramW6432', 'HOMEDRIVE', 'HOMEPATH', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'
  ].map((n) => n.toUpperCase())
)
const ENV_NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_()]*$/
const SECRET_NAME_RE = /token|secret|passw|credential|cookie|api[_-]?key|private[_-]?key|auth|(?:^|[_-])key(?:$|[_-])/i

/** True for a variable name that looks like it holds a token, key, secret or password. */
export function isSecretLikeName(name: string): boolean {
  return SECRET_NAME_RE.test(name)
}

function allowlisted(name: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    const upper = name.toUpperCase()
    return ENV_NAMES.has(upper) || WINDOWS_ENV_NAMES.has(upper) || ENV_PREFIXES.some((p) => upper.startsWith(p))
  }
  return ENV_NAMES.has(name) || ENV_PREFIXES.some((p) => name.startsWith(p))
}

/**
 * The child's environment: the allowlist taken from `source`, minus any name
 * that looks like a secret, plus the names the caller listed explicitly. Windows
 * names are matched without regard to case, as Windows itself does. `extraValues`
 * are the values added for the caller's extra names, as found in `source`, so the
 * log scrub can redact them whatever spelling the caller used.
 */
export function buildTestEnv(
  source: Readonly<Record<string, string | undefined>>,
  extraNames: readonly string[] = [],
  platform: NodeJS.Platform = process.platform
): { env: Record<string, string>; extraValues: string[] } {
  const env: Record<string, string> = {}
  const extraValues: string[] = []
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (allowlisted(name, platform) && !isSecretLikeName(name)) env[name] = value
  }
  for (const wanted of extraNames) {
    if (!ENV_NAME_SHAPE.test(wanted)) continue
    const actual = platform === 'win32' ? Object.keys(source).find((n) => n.toUpperCase() === wanted.toUpperCase()) : wanted
    const value = actual === undefined ? undefined : source[actual]
    if (actual === undefined || value === undefined) continue
    env[actual] = value
    extraValues.push(value)
  }
  return { env, extraValues }
}

// ---------------------------------------------------------------------------
// Secret scrub
// ---------------------------------------------------------------------------
//
// The scrub runs synchronously over the whole stored log after the command has
// exited, outside any timeout, and the log is the command's own output. Every rule
// must therefore be linear in the input:
//
// - Text is scrubbed one line at a time, and a line over MAX_SCRUB_LINE_CHARS is
//   replaced by a marker without running any pattern on it.
// - A rule that starts with a token prefix has a lookbehind over the token's own
//   alphabet, so it can start only at the beginning of a run of those characters
//   and a run is scanned about once. No rule has two unbounded runs of overlapping
//   classes, and every run that is followed by something that can fail is bounded.
// - The name=value rule finds the separator first, then looks back at most
//   MAX_NAME_CHARS characters for the name, so the name is never matched by a
//   pattern that can backtrack.

const REDACTED = '[REDACTED]'
const MIN_KNOWN_SECRET_LENGTH = 8
const MAX_SCRUB_LINE_CHARS = 16 * 1024
const MAX_NAME_CHARS = 128

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

/** Remove ANSI colour and cursor sequences, so they cannot hide or split a secret. */
function stripAnsi(text: string): string {
  return text.includes('\u001b') ? text.replace(ANSI_RE, '') : text
}

interface ScrubRule {
  re: RegExp
  replace: (match: string, ...groups: string[]) => string
}

const whole = (): string => REDACTED

const SCRUB_RULES: readonly ScrubRule[] = [
  { re: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{30,}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{40,}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_])[sr]k_live_[A-Za-z0-9]{16,}/g, replace: whole },
  { re: /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g, replace: whole },
  { re: /(?<![A-Za-z0-9_-])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{30,}/g, replace: whole },
  { re: /(?<![A-Za-z0-9-])xox[abposr]-[A-Za-z0-9-]{10,}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/g, replace: whole },
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: whole },
  {
    re: /(?<![A-Za-z0-9_])(authorization[ \t]{0,8}[:=][ \t]{0,8})([^\r\n]+)/gi,
    replace: (_m, head, value) => (value.trim() === REDACTED ? `${head}${value}` : `${head}${REDACTED}`)
  },
  { re: /(?<![A-Za-z0-9_])(bearer|basic)([ \t]+)[A-Za-z0-9._~+/=-]{12,}/gi, replace: (_m, scheme, space) => `${scheme}${space}${REDACTED}` },
  {
    re: /(:\/\/[^\s/:@]{1,128}:)([^\s/@]{1,256})@/g,
    replace: (m, head, password) => (password === REDACTED ? m : `${head}${REDACTED}@`)
  }
]

const SECRET_KEYWORD_RE = /token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credential/i
const NAME_CHAR_RE = /[A-Za-z0-9_.-]/
// A separator with an optional closing quote before it and an optional opening quote after it,
// followed by at least three value characters. Spaces are bounded so a run of spaces stays linear.
const SEPARATOR_RE = /["']?[ \t]{0,8}[=:][ \t]{0,8}["']?(?=[^\s"']{3})/g
const VALUE_RE = /[^\s"']+/y

/** The name just before `end`: at most MAX_NAME_CHARS characters of [A-Za-z0-9_.-]. */
function nameBefore(line: string, end: number): string {
  let start = end
  while (start > 0 && end - start < MAX_NAME_CHARS && NAME_CHAR_RE.test(line[start - 1])) start--
  return line.slice(start, end)
}

/** Redact the value of any `name=value` or `name: value` whose name looks like a secret. */
function scrubNameValues(line: string, onRedact: () => void): string {
  if (!/[=:]/.test(line)) return line
  let out = ''
  let copied = 0
  SEPARATOR_RE.lastIndex = 0
  for (let m = SEPARATOR_RE.exec(line); m; m = SEPARATOR_RE.exec(line)) {
    const valueStart = m.index + m[0].length
    if (!SECRET_KEYWORD_RE.test(nameBefore(line, m.index))) continue
    VALUE_RE.lastIndex = valueStart
    const value = VALUE_RE.exec(line)?.[0] ?? ''
    if (value === REDACTED || (value.length < 6 && /^[0-9]+$/.test(value))) continue // already done, or a count such as "tokens: 100"
    out += line.slice(copied, valueStart) + REDACTED
    copied = valueStart + value.length
    SEPARATOR_RE.lastIndex = copied
    onRedact()
  }
  return copied === 0 ? line : out + line.slice(copied)
}

function scrubLine(line: string, onRedact: () => void): string {
  let out = line
  for (const rule of SCRUB_RULES) {
    out = out.replace(rule.re, (...args: unknown[]) => {
      const groups = args.slice(0, -2) as string[] // the last two are the offset and the whole input
      const replaced = rule.replace(groups[0], ...groups.slice(1))
      if (replaced !== groups[0]) onRedact()
      return replaced
    })
  }
  return scrubNameValues(out, onRedact)
}

/**
 * Redact secret-shaped strings from text, and strip colour codes first. `knownSecrets`
 * are exact values to redact too (values shorter than 8 characters are ignored, since
 * they would match ordinary text). Returns the cleaned text and how many redactions
 * were made. Linear in the size of the text.
 */
export function scrubSecrets(text: string, knownSecrets: readonly string[] = []): { text: string; count: number } {
  let count = 0
  const onRedact = (): void => void count++
  let out = stripAnsi(text)
  const known = [...new Set(knownSecrets.filter((s) => s.length >= MIN_KNOWN_SECRET_LENGTH))].sort((a, b) => b.length - a.length)
  for (const secret of known) {
    const pieces = out.split(secret)
    if (pieces.length > 1) {
      count += pieces.length - 1
      out = pieces.join(REDACTED)
    }
  }

  const result: string[] = []
  let inPrivateKey = false
  for (const line of out.split('\n')) {
    if (inPrivateKey) {
      inPrivateKey = !(line.includes('-----END ') && line.includes('PRIVATE KEY-----'))
      continue // the body of a private key is dropped, not marked line by line
    }
    const begin = line.indexOf('-----BEGIN ')
    const startsKey = begin >= 0 && line.indexOf('PRIVATE KEY-----', begin) >= 0
    if (startsKey) {
      inPrivateKey = line.indexOf('-----END ', begin) < 0
      count++
      result.push(line.length > MAX_SCRUB_LINE_CHARS ? REDACTED : scrubLine(line.slice(0, begin), onRedact) + REDACTED)
    } else if (line.length > MAX_SCRUB_LINE_CHARS) {
      count++
      result.push(`[REDACTED: ${line.length} character line omitted]`)
    } else {
      result.push(scrubLine(line, onRedact))
    }
  }
  return { text: result.join('\n'), count }
}

// ---------------------------------------------------------------------------
// Command identity, preconditions and the slot semaphore
// ---------------------------------------------------------------------------

/**
 * The hash that, with the tip, keys a test run (section 3.2.8: a `(tip, command
 * hash)` pair that has a result is never run again). The encoding is JSON, so
 * `['a b']` and `['a', 'b']` differ.
 */
export function commandHash(argv: readonly string[], wrapper: readonly string[] = []): string {
  return createHash('sha256').update(JSON.stringify({ wrapper, argv })).digest('hex')
}

export interface TestRunPreconditionInput {
  state: string
  hasFullReceipt: boolean
  worktreeClean: boolean
  tipMatches: boolean
  liveTerminals: number
  slotFree: boolean
  commandConfigured: boolean
}

export type TestRunBlockCode =
  | 'ready'
  | 'no-command'
  | 'wrong-state'
  | 'has-receipt'
  | 'dirty-worktree'
  | 'tip-moved'
  | 'live-terminal'
  | 'no-slot'

export interface TestRunPreconditionResult {
  ok: boolean
  code: TestRunBlockCode
  reason: string
}

/**
 * Whether the engine may start a test run now (section 3.2.8). Pure. A missing
 * command is reported first because it needs an alarm and the agent's receipt,
 * where every other block just waits one pass.
 */
export function testRunPreconditions(input: TestRunPreconditionInput): TestRunPreconditionResult {
  const block = (code: TestRunBlockCode, reason: string): TestRunPreconditionResult => ({ ok: false, code, reason })
  if (!input.commandConfigured) return block('no-command', 'no test command is configured for this repository')
  if (input.state !== 'testing') return block('wrong-state', `the record is in state ${input.state}, not testing`)
  if (input.hasFullReceipt) return block('has-receipt', 'a full receipt already exists on this tip')
  if (!input.worktreeClean) return block('dirty-worktree', 'the worktree has uncommitted changes')
  if (!input.tipMatches) return block('tip-moved', 'the worktree tip is not the recorded tip')
  if (input.liveTerminals > 0) return block('live-terminal', `${input.liveTerminals} live terminal(s) in the worktree`)
  if (!input.slotFree) return block('no-slot', 'every engine test slot is in use')
  return { ok: true, code: 'ready', reason: 'every precondition holds' }
}

export interface Semaphore {
  readonly maxRuns: number
  readonly inUse: number
  readonly waiting: number
  /** True when `tryAcquire` would succeed now. */
  readonly available: boolean
  acquire(): Promise<() => void>
  tryAcquire(): (() => void) | null
  run<T>(fn: () => Promise<T> | T): Promise<T>
}

/** A counting semaphore with a FIFO queue, for `prLifecycleMaxTestRuns`. */
export function createSemaphore(maxRuns: number): Semaphore {
  if (!Number.isInteger(maxRuns) || maxRuns < 1) throw new RangeError(`maxRuns must be a positive integer, got ${maxRuns}`)
  let inUse = 0
  const queue: Array<(release: () => void) => void> = []

  const makeRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = queue.shift()
      if (next) next(makeRelease())
      else inUse--
    }
  }

  const sem: Semaphore = {
    maxRuns,
    get inUse() {
      return inUse
    },
    get waiting() {
      return queue.length
    },
    get available() {
      return inUse < maxRuns
    },
    tryAcquire() {
      if (inUse >= maxRuns) return null
      inUse++
      return makeRelease()
    },
    acquire() {
      const now = sem.tryAcquire()
      if (now) return Promise.resolve(now)
      return new Promise((resolve) => queue.push(resolve))
    },
    async run<T>(fn: () => Promise<T> | T): Promise<T> {
      const release = await sem.acquire()
      try {
        return await fn()
      } finally {
        release()
      }
    }
  }
  return sem
}

// ---------------------------------------------------------------------------
// Killing the process tree
// ---------------------------------------------------------------------------

export interface KillDeps {
  platform?: NodeJS.Platform
  kill?: (pid: number, signal: NodeJS.Signals) => void
  execFile?: (file: string, args: readonly string[]) => void
}

/**
 * Kill a command and everything it started. On Windows that is `taskkill /T /F`.
 * Elsewhere the command was spawned as a process group leader, so a negative pid
 * signals the whole group: `soft` sends SIGTERM and `hard` sends SIGKILL.
 * A group that is already gone is not an error.
 */
export function killProcessTree(pid: number, mode: 'soft' | 'hard', deps: KillDeps = {}): void {
  const platform = deps.platform ?? process.platform
  if (platform === 'win32') {
    const args = ['/PID', String(pid), '/T', '/F']
    if (deps.execFile) deps.execFile('taskkill', args)
    else nodeExecFile('taskkill', args, { windowsHide: true }, () => {})
    return
  }
  const kill = deps.kill ?? ((p: number, s: NodeJS.Signals) => void process.kill(p, s))
  const signal: NodeJS.Signals = mode === 'soft' ? 'SIGTERM' : 'SIGKILL'
  try {
    kill(-pid, signal)
  } catch (err: any) {
    if (err?.code === 'ESRCH') return
    try {
      kill(pid, signal)
    } catch {
      // The process is gone or not ours to signal; nothing more can be done.
    }
  }
}

/**
 * A `.cmd` or `.bat` launcher cannot be started without a shell on Windows
 * (Node refuses it, since running it through `cmd.exe` is a shell injection
 * route). Section 3.2.8 forbids a shell, so such a command is refused with this
 * reason. Returns undefined when the command can be spawned.
 */
export function windowsBatchProblem(command: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(command)) return undefined
  return `${command} is a batch launcher, which needs a shell to run and the test runner never uses one; configure the underlying executable instead (for example node with the script path)`
}

// ---------------------------------------------------------------------------
// Log sink: keep the head, keep the end, drop the middle
// ---------------------------------------------------------------------------

interface LogSink {
  write(chunk: Buffer): void
  finish(): { truncated: boolean; error?: string }
}

function createLogSink(logPath: string, maxBytes: number): LogSink {
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  const fd = fs.openSync(logPath, 'w', 0o600)
  const tailLimit = Math.min(MAX_RETAINED_TAIL_BYTES, Math.floor(maxBytes / 2))
  const headLimit = maxBytes - tailLimit
  let headBytes = 0
  let tail: Buffer = Buffer.alloc(0)
  let dropped = 0
  let error: string | undefined

  const writeFd = (buf: Buffer): void => {
    if (error || buf.length === 0) return
    try {
      let offset = 0
      while (offset < buf.length) offset += fs.writeSync(fd, buf, offset, buf.length - offset)
    } catch (err: any) {
      error = `could not write the log: ${err?.code || err}`
    }
  }

  return {
    write(chunk) {
      let rest = chunk
      if (headBytes < headLimit) {
        const take = Math.min(headLimit - headBytes, chunk.length)
        writeFd(chunk.subarray(0, take))
        headBytes += take
        rest = chunk.subarray(take)
      }
      if (rest.length === 0) return
      tail = Buffer.concat([tail, rest])
      if (tail.length > tailLimit) {
        dropped += tail.length - tailLimit
        tail = tail.subarray(tail.length - tailLimit)
      }
    },
    finish() {
      if (dropped > 0) writeFd(Buffer.from(`\n[... ${dropped} bytes omitted by the log cap ...]\n`))
      writeFd(tail)
      try {
        fs.closeSync(fd)
      } catch (err: any) {
        error ??= `could not close the log: ${err?.code || err}`
      }
      return { truncated: dropped > 0, error }
    }
  }
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

/** Compile a coverage regex. It must have exactly one capture group. Throws otherwise. */
export function compileCoverageRegex(source: string): RegExp {
  const re = new RegExp(source)
  const groups = (new RegExp(`${source}|`).exec('') as RegExpExecArray).length - 1
  if (groups !== 1) throw new Error(`the coverage regex needs exactly one capture group, found ${groups}`)
  return re
}

/** The last match's percentage, or undefined. Lines are matched one at a time, with long lines skipped. */
function parseCoverage(text: string, re: RegExp): number | undefined {
  let found: number | undefined
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    if (line.length > MAX_COVERAGE_LINE_CHARS) continue
    const match = re.exec(line)
    if (!match) continue
    const value = Number.parseFloat(match[1])
    if (Number.isFinite(value) && value >= 0 && value <= 100) found = value
  }
  return found
}

function tailOf(text: string, bytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= bytes) return text
  let start = buf.length - bytes
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++ // do not start inside a multi-byte character
  return buf.subarray(start).toString('utf8')
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

function argvProblem(argv: readonly string[], full: readonly string[]): string | undefined {
  if (argv.length === 0 || argv[0] === '') return 'the command is empty' // checked before the wrapper is put in front
  if (full.some((a) => typeof a !== 'string' || a.includes('\0'))) return 'an argument is not a string or contains a NUL byte'
  return windowsBatchProblem(full[0])
}

interface ChildOutcome {
  code: number | null
  signal: string | null
  timedOut: boolean
  spawnError?: string
}

/**
 * Run a test command and report how it went. Never throws for a failing, hung
 * or missing command: those are results. It throws only for options that are
 * wrong in code (a bad coverage regex, a non-positive timeout or log cap).
 */
export async function runTestCommand(opts: TestRunOptions): Promise<TestRunResult> {
  const coverageRe = opts.coverageRegex ? compileCoverageRegex(opts.coverageRegex) : undefined
  if (!(opts.timeoutMs > 0) || !Number.isFinite(opts.timeoutMs)) throw new RangeError('timeoutMs must be a positive number')
  if (!Number.isInteger(opts.maxLogBytes) || opts.maxLogBytes < 1) throw new RangeError('maxLogBytes must be a positive integer')

  const started = performance.now()
  const elapsed = (): number => Math.round(performance.now() - started)
  const failed = (spawnError: string): TestRunResult => ({
    exit: null,
    timedOut: false,
    signal: null,
    durationMs: elapsed(),
    logPath: opts.logPath,
    logTail: '',
    truncated: false,
    redactions: 0,
    spawnError
  })

  const full = [...(opts.wrapper ?? []), ...opts.argv]
  const problem = argvProblem(opts.argv, full)
  if (problem) return failed(problem)

  const { env, extraValues: knownSecrets } = buildTestEnv(opts.env ?? process.env, opts.envExtraNames ?? [])

  let sink: LogSink
  try {
    sink = createLogSink(opts.logPath, opts.maxLogBytes)
  } catch (err: any) {
    return failed(`could not open the log: ${err?.code || err}`)
  }

  const outcome = await superviseChild(full, opts, env, sink)
  const written = sink.finish()
  if (outcome.spawnError) return { ...failed(outcome.spawnError), logError: written.error }

  const log = readBack(opts.logPath, coverageRe, knownSecrets, opts.tailBytes ?? DEFAULT_TAIL_BYTES)
  return {
    exit: outcome.timedOut ? null : outcome.code,
    timedOut: outcome.timedOut,
    signal: outcome.signal,
    durationMs: elapsed(),
    logPath: opts.logPath,
    coverage: log.coverage,
    logTail: log.tail,
    truncated: written.truncated,
    redactions: log.redactions,
    logError: written.error ?? log.error
  }
}

function readBack(
  logPath: string,
  coverageRe: RegExp | undefined,
  knownSecrets: readonly string[],
  tailBytes: number
): { tail: string; coverage?: number; redactions: number; error?: string } {
  let raw: string
  try {
    raw = fs.readFileSync(logPath, 'utf8')
  } catch (err: any) {
    return { tail: '', redactions: 0, error: `could not read the log back: ${err?.code || err}` }
  }
  const coverage = coverageRe ? parseCoverage(raw, coverageRe) : undefined
  const cleaned = scrubSecrets(raw, knownSecrets) // strips colour codes first, so the stored log and the tail agree
  let error: string | undefined
  if (cleaned.text !== raw) {
    try {
      fs.writeFileSync(logPath, cleaned.text, { mode: 0o600 })
    } catch (err: any) {
      error = `could not rewrite the scrubbed log: ${err?.code || err}`
    }
  }
  return { tail: tailOf(cleaned.text, tailBytes), coverage, redactions: cleaned.count, error }
}

/** Spawn the command, stream its output to the sink, enforce the timeout and kill the tree. */
function superviseChild(
  full: readonly string[],
  opts: TestRunOptions,
  env: Record<string, string>,
  sink: LogSink
): Promise<ChildOutcome> {
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  const closeGraceMs = opts.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
  const posix = process.platform !== 'win32'

  return new Promise<ChildOutcome>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(full[0], full.slice(1), {
        cwd: opts.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: posix, // its own process group, so a negative pid reaches every descendant
        windowsHide: true
      })
    } catch (err: any) {
      resolve({ code: null, signal: null, timedOut: false, spawnError: String(err?.code || err?.message || err) })
      return
    }

    let timedOut = false
    let settled = false
    let exitInfo: { code: number | null; signal: string | null } | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let escalateTimer: ReturnType<typeof setTimeout> | undefined
    let closeTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (extra: Partial<ChildOutcome> = {}): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(escalateTimer)
      clearTimeout(closeTimer)
      if (timedOut && child.pid !== undefined) killProcessTree(child.pid, 'hard') // stragglers that ignored the polite signal
      resolve({ code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, timedOut, ...extra })
    }

    child.stdout?.on('data', (chunk: Buffer) => sink.write(chunk))
    child.stderr?.on('data', (chunk: Buffer) => sink.write(chunk))

    child.on('error', (err: any) => {
      if (child.pid === undefined) settle({ spawnError: String(err?.code || err?.message || err) })
    })

    child.on('exit', (code, signal) => {
      exitInfo = { code, signal }
      clearTimeout(timeoutTimer)
      // A leftover process that inherited the pipes keeps `close` from firing: stop waiting, then clean up.
      closeTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        if (posix && child.pid !== undefined) killProcessTree(child.pid, 'hard')
        settle()
      }, closeGraceMs)
    })

    child.on('close', (code, signal) => {
      exitInfo ??= { code, signal }
      settle()
    })

    timeoutTimer = setTimeout(() => {
      timedOut = true
      if (child.pid === undefined) return
      killProcessTree(child.pid, posix ? 'soft' : 'hard')
      if (posix) escalateTimer = setTimeout(() => killProcessTree(child.pid as number, 'hard'), killGraceMs)
    }, opts.timeoutMs)
  })
}

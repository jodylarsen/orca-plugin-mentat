/**
 * Self-serve PR review for owner agents: wait for CI on a PR's live head, then
 * ask each configured reviewer CLI for a read-only, tool-free review of the
 * base...head diff, and report CLEAN only when every reviewer says "No findings."
 *
 * This module is imported both by the plugin worker (to mirror settings into a
 * config file) and by `pr-review-cli.ts`, which Node runs directly with type
 * stripping. It must therefore import only `node:` builtins (and the sibling
 * `pr-review-*.ts` files, which follow the same rule) and use erasable
 * TypeScript syntax only.
 *
 * The forge token is read from the configured file inside the CLI process and
 * is never printed, logged, written or passed to a reviewer.
 */
import { joinQueue, leaveQueue, waitingAhead, type QueueNote } from './pr-review-queue.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ReviewProcess } from './pr-review-process.ts'
import { PR_OPEN_SETTING_KEYS, parsePrOpenSettings, type PrOpenSettings } from './pr-review-open-settings.ts'
import { DELTA_NO_INPUT_ERROR_KINDS, DELTA_RUN_ERROR_KINDS, validateDeltaFields, type DeltaRunErrorKind, type DeltaVerdictFields } from './pr-review-delta.ts'

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ReviewerName = 'codex' | 'claude' | 'google'
export const REVIEWER_NAMES: readonly ReviewerName[] = ['codex', 'claude', 'google']

export interface ReviewerSpec {
  name: ReviewerName
  command: string
  model: string
}

export interface PrReviewConfig {
  forgeApiUrl: string
  tokenFile: string
  /** True when `prReviewTokenFile` is set to something that is no usable path: `tokenFile` is then empty, but a token is meant to be configured. */
  tokenFileInvalid?: boolean
  reviewers: ReviewerSpec[]
  slots: number
  ciWaitMinutes: number
  noCiGraceMinutes: number
  ciPollSeconds: number
  reviewerTimeoutMinutes: number
  maxDiffKb: number
  /** What holds back the tools that open pull requests and issues (`pr-review-open-settings.ts`). The review itself does not use it. */
  prOpen: PrOpenSettings
  /** The owner's review process (`pr-review-process.ts`). The shell entry always sets it; without one a run uses the plain prompt and has no round cap. */
  process?: ReviewProcess
}

interface IntSetting {
  key: string
  field: 'slots' | 'ciWaitMinutes' | 'noCiGraceMinutes' | 'ciPollSeconds' | 'reviewerTimeoutMinutes' | 'maxDiffKb'
  fallback: number
  min: number
  max: number
}

const INT_SETTINGS: readonly IntSetting[] = [
  { key: 'prReviewSlots', field: 'slots', fallback: 3, min: 1, max: 8 },
  { key: 'prReviewCiWaitMinutes', field: 'ciWaitMinutes', fallback: 45, min: 1, max: 240 },
  { key: 'prReviewNoCiGraceMinutes', field: 'noCiGraceMinutes', fallback: 5, min: 0, max: 60 },
  { key: 'prReviewCiPollSeconds', field: 'ciPollSeconds', fallback: 30, min: 5, max: 300 },
  { key: 'prReviewReviewerTimeoutMinutes', field: 'reviewerTimeoutMinutes', fallback: 15, min: 1, max: 60 },
  { key: 'prReviewMaxDiffKb', field: 'maxDiffKb', fallback: 300, min: 10, max: 2000 }
]

const REVIEWER_KEYS: Record<ReviewerName, { command: string; model: string }> = {
  codex: { command: 'prReviewCodexCommand', model: 'prReviewCodexModel' },
  claude: { command: 'prReviewClaudeCommand', model: 'prReviewClaudeModel' },
  google: { command: 'prReviewGoogleCommand', model: 'prReviewGoogleModel' }
}

export const PR_REVIEW_SETTING_KEYS: readonly string[] = [
  'prReviewForgeApiUrl',
  'prReviewTokenFile',
  ...REVIEWER_NAMES.flatMap((n) => [REVIEWER_KEYS[n].command, REVIEWER_KEYS[n].model]),
  ...INT_SETTINGS.map((s) => s.key),
  ...PR_OPEN_SETTING_KEYS
]

/** A bare executable name, an absolute path, or a `~/` path. No spaces or shell syntax. */
const COMMAND_RE = /^(?:~\/|\/)?[A-Za-z0-9_.+\-/]{1,200}$/
export const MODEL_RE = /^[A-Za-z0-9_.:@+\-/]{1,100}$/
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

function str(raw: Record<string, unknown>, key: string): string {
  const v = raw[key]
  return typeof v === 'string' ? v.trim() : ''
}

function parseForgeUrl(value: string, errors: string[]): string {
  if (!value) return ''
  let url: URL
  try {
    url = new URL(value)
  } catch {
    errors.push('prReviewForgeApiUrl is not a valid URL')
    return ''
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))
  if (!secure) {
    errors.push('prReviewForgeApiUrl must use https (http is allowed only for localhost)')
    return ''
  }
  if (url.username || url.password || url.search || url.hash) {
    errors.push('prReviewForgeApiUrl must not contain credentials, a query or a fragment')
    return ''
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}

/** An absolute path of the platform, or one below the home folder. On Windows `C:x` and a device path (`\\.\`, `\\?\`) are neither. */
function isPathSetting(value: string, platform: NodeJS.Platform): boolean {
  if (value.startsWith('~/')) return true
  if (platform !== 'win32') return value.startsWith('/')
  if (/^[\\/]{2}[.?][\\/]/.test(value)) return false
  return /^(?:\/|~\\|[A-Za-z]:[\\/]|\\\\[^\\/])/.test(value)
}

function parsePathSetting(key: string, value: string, errors: string[], platform: NodeJS.Platform): string {
  if (!value) return ''
  if (value.includes('\0') || value.length > 400 || !isPathSetting(value, platform)) {
    errors.push(`${key} must be an absolute or ~/ path`)
    return ''
  }
  return value
}

function readIntSetting(raw: Record<string, unknown>, s: IntSetting, errors: string[]): number {
  const v = raw[s.key]
  if (v === undefined || v === null || v === '') return s.fallback
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    errors.push(`${s.key} must be an integer; using ${s.fallback}`)
    return s.fallback
  }
  if (v < s.min || v > s.max) {
    const clamped = Math.max(s.min, Math.min(s.max, v))
    errors.push(`${s.key} must be between ${s.min} and ${s.max}; using ${clamped}`)
    return clamped
  }
  return v
}

/** Validate the raw plugin settings. Invalid values fall back to safe defaults and are reported. */
export function parsePrReviewSettings(raw: Record<string, unknown>, platform: NodeJS.Platform = process.platform): { config: PrReviewConfig; errors: string[] } {
  const errors: string[] = []
  const reviewers: ReviewerSpec[] = []
  for (const name of REVIEWER_NAMES) {
    const keys = REVIEWER_KEYS[name]
    const command = str(raw, keys.command)
    const model = str(raw, keys.model)
    if (!command) continue
    const relativeWithSlash = command.includes('/') && !command.startsWith('/') && !command.startsWith('~/')
    if (!COMMAND_RE.test(command) || relativeWithSlash || command.split('/').includes('..')) {
      errors.push(`${keys.command} must be a bare executable name or an absolute path; ${name} reviewer disabled`)
      continue
    }
    if (model && !MODEL_RE.test(model)) {
      errors.push(`${keys.model} contains unsupported characters; ${name} reviewer disabled`)
      continue
    }
    reviewers.push({ name, command, model })
  }
  const tokenFile = parsePathSetting('prReviewTokenFile', str(raw, 'prReviewTokenFile'), errors, platform)
  const prOpen = parsePrOpenSettings(raw)
  errors.push(...prOpen.problems)
  const config: PrReviewConfig = {
    forgeApiUrl: parseForgeUrl(str(raw, 'prReviewForgeApiUrl'), errors),
    tokenFile,
    ...(!tokenFile && str(raw, 'prReviewTokenFile') ? { tokenFileInvalid: true } : {}),
    reviewers,
    slots: 0,
    ciWaitMinutes: 0,
    noCiGraceMinutes: 0,
    ciPollSeconds: 0,
    reviewerTimeoutMinutes: 0,
    maxDiffKb: 0,
    prOpen
  }
  for (const s of INT_SETTINGS) config[s.field] = readIntSetting(raw, s, errors)
  return { config, errors }
}

/** What is wrong with `value` for the one setting `key`, or null. The other settings have no say in it. */
export function prReviewSettingProblem(key: string, value: string | number | boolean, platform: NodeJS.Platform = process.platform): string | null {
  // A model is only looked at together with a command.
  const reviewer = REVIEWER_NAMES.find((name) => REVIEWER_KEYS[name].model === key)
  const raw = { ...(reviewer ? { [REVIEWER_KEYS[reviewer].command]: reviewer } : {}), [key]: value }
  return parsePrReviewSettings(raw, platform).errors.find((error) => error.startsWith(`${key} `)) ?? null
}

/** What must still be configured before a review can run. */
export function configProblems(config: PrReviewConfig): string[] {
  const problems: string[] = []
  if (!config.forgeApiUrl) problems.push('set prReviewForgeApiUrl (the forge API base, e.g. https://forge.example/api/v1)')
  if (!config.tokenFile) problems.push('set prReviewTokenFile (a file holding the forge API token)')
  if (!config.reviewers.length) problems.push('set at least one reviewer command (prReviewCodexCommand, prReviewClaudeCommand or prReviewGoogleCommand)')
  return problems
}

export function expandHome(p: string, home = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const isWindows = platform === 'win32'
  return p.startsWith('~/') || (isWindows && p.startsWith('~\\')) ? (isWindows ? path.win32 : path.posix).join(home, p.slice(2)) : p
}

// ---------------------------------------------------------------------------
// Config file + shell shim written by the worker
// ---------------------------------------------------------------------------

export const PR_REVIEW_CONFIG_FILE = 'pr-review.json'
export const PR_REVIEW_SHIM = path.join('bin', 'mentat-pr-review')

function writeAtomic(file: string, content: string, mode: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content, { mode })
  fs.chmodSync(tmp, mode)
  fs.renameSync(tmp, file)
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

/**
 * Mirror the PR review settings into `<stateDir>/pr-review.json` (no secrets: the
 * token is a file path) and, when the CLI's location is known, write the
 * `<stateDir>/bin/mentat-pr-review` shim that any agent shell can run.
 */
export function writePrReviewConfig(
  stateDir: string,
  rawSettings: Record<string, unknown>,
  cliPath: string | null
): { configPath: string; shimPath: string | null; errors: string[] } {
  const settings: Record<string, unknown> = {}
  for (const key of PR_REVIEW_SETTING_KEYS) {
    const v = rawSettings[key]
    // A limit of the wrong type is passed on, so that the tools refuse: left out it would look like "off".
    if (typeof v === 'string' || typeof v === 'number' || (PR_OPEN_SETTING_KEYS.includes(key) && v !== undefined)) settings[key] = v
  }
  const { errors } = parsePrReviewSettings(settings)
  const configPath = path.join(stateDir, PR_REVIEW_CONFIG_FILE)
  writeAtomic(configPath, JSON.stringify({ version: 1, cli: cliPath, settings }, null, 2) + '\n', 0o600)
  let shimPath: string | null = null
  if (cliPath) {
    shimPath = path.join(stateDir, PR_REVIEW_SHIM)
    const shim = [
      '#!/bin/sh',
      '# Generated by the Mentat Orca plugin from its settings; do not edit.',
      `exec "\${MENTAT_NODE:-node}" --use-system-ca ${shQuote(cliPath)} --config ${shQuote(configPath)} "$@"`,
      ''
    ].join('\n')
    writeAtomic(shimPath, shim, 0o700)
  }
  return { configPath, shimPath, errors }
}

export function readPrReviewConfig(configPath: string): { config: PrReviewConfig; errors: string[] } {
  let parsed: any
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (err: any) {
    throw new Error(`cannot read ${configPath} (${err?.code || 'invalid JSON'}); open Mentat in Orca so it writes its settings`)
  }
  const settings = parsed && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings) ? parsed.settings : {}
  return parsePrReviewSettings(settings)
}

/** Read the forge token inside this process. Errors never include the file's content. */
export function readTokenFile(tokenFile: string): string {
  const p = expandHome(tokenFile)
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    throw new Error(`token file ${p} does not exist`)
  }
  if (!st.isFile() || st.size > 4096) throw new Error(`token file ${p} is not a regular file under 4 KiB`)
  const token = fs.readFileSync(p, 'utf8').trim()
  if (!/^[\x21-\x7e]{8,512}$/.test(token)) throw new Error(`token file ${p} does not hold a single token`)
  return token
}

// ---------------------------------------------------------------------------
// Secret scan and size cap
// ---------------------------------------------------------------------------

const SECRET_RULES: readonly { name: string; re: RegExp }[] = [
  { name: 'private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{40,}/ },
  { name: 'AWS access key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'OpenAI/Anthropic API key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{30,}/ },
  { name: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}/ }
]

/**
 * Check text before it leaves this machine for a reviewer. Reports rule names
 * only, never the matched text.
 */
export function scanForSecrets(text: string, maxBytes: number, knownSecrets: readonly string[] = []): string[] {
  const problems: string[] = []
  if (!text.trim()) problems.push('the diff is empty')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes) problems.push(`the review input is ${bytes} bytes, over the ${maxBytes}-byte cap`)
  for (const rule of SECRET_RULES) if (rule.re.test(text)) problems.push(`it contains a ${rule.name}-shaped string`)
  if (knownSecrets.some((s) => s.length >= 8 && text.includes(s))) problems.push('it contains the forge token')
  return problems
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

export type ReviewVerdict = 'clean' | 'findings' | 'error'

/** Why one reviewer produced no review. `quota` is the provider refusing for rate or quota (HTTP 429). */
export type ProviderErrorKind = 'quota' | 'timeout' | 'spawn' | 'empty' | 'reviewer-error'

export interface ReviewerResult {
  name: string
  verdict: ReviewVerdict
  text: string
  detail?: string
  /** Set exactly when `verdict` is 'error'. */
  errorKind?: ProviderErrorKind
  /** The reviewer process's exit code and stderr, set when it ran and failed (`null` code: killed or never started). Raw: redact before use. */
  failure?: { exitCode: number | null; stderr: string; /** When a refusal that names a relative time came (ms since the epoch). */ at?: number }
}

const ATX_HEADING_RE = /^\s{0,3}#{1,6}(?:\s|$)/
const BOLD_LINE_RE = /^\s*(?:\*\*|__)[^*_]+(?:\*\*|__)\s*:?\s*$/
const SETEXT_RE = /^\s{0,3}(?:=+|-+)\s*$/
const MAX_SKIPPED_HEADINGS = 3

function startsClean(line: string): boolean {
  return /^no findings(?:\b|$)/i.test(line.replace(/^[\s>#*_`~-]+/, ''))
}

/** Tool names reviewers have been seen to write out as text when they wanted a tool they do not have. */
const TOOL_NAME_LINE_RE =
  /^\s*(?:Bash|Read|Write|Edit|MultiEdit|Grep|Glob|LS|WebFetch|WebSearch|Task|NotebookEdit|TodoWrite|read_file|read_many_files|run_shell_command|shell|write_file|replace|list_directory|glob|search_file_content|google_web_search|web_fetch)\s*$/
const JSON_ARGS_LINE_RE = /^\s*\{\s*"[A-Za-z_]+"\s*:/
const XML_TOOL_RE = /<(?:function_calls|invoke\s+name=|tool_use\b|tool_call\b)/
const INTENT_ONLY_RE = /^(?:let me|let's|i(?:'ll| will| need to| would need to| am going to|'m going to)|first,? i)\b/i
const SEVERITY_RE = /\b(?:critical|high|medium|low|severity)\b/i
const INTENT_ONLY_MAX_CHARS = 300

function hasPseudoToolCall(text: string): boolean {
  if (XML_TOOL_RE.test(text)) return true
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  return lines.some((line, i) => TOOL_NAME_LINE_RE.test(line) && i + 1 < lines.length && JSON_ARGS_LINE_RE.test(lines[i + 1]))
}

/**
 * Why an answer is not a review at all, or null when it is one. Attempted tool
 * use is rejected even beside "No findings.", like the codex tool-use guard.
 */
export function answerProblem(text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return 'returned an empty answer'
  if (hasPseudoToolCall(text)) return 'attempted tool use instead of reviewing the diff'
  const t = text.trim()
  if (t.length <= INTENT_ONLY_MAX_CHARS && INTENT_ONLY_RE.test(t) && !SEVERITY_RE.test(t)) {
    return 'gave no review, only a statement of what it would do'
  }
  return null
}

/**
 * Classify a reviewer's answer. An answer that is empty, attempts tool use or
 * holds no review is an error, never clean and never findings. A clean answer
 * starts with "No findings", optionally after up to three heading lines.
 */
export function classifyAnswer(text: string): ReviewVerdict {
  if (answerProblem(text) !== null) return 'error'
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  let skipped = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    if (startsClean(line)) return 'clean'
    if (skipped >= MAX_SKIPPED_HEADINGS) return 'findings'
    if (ATX_HEADING_RE.test(line) || BOLD_LINE_RE.test(line)) {
      skipped++
      continue
    }
    if (i + 1 < lines.length && SETEXT_RE.test(lines[i + 1])) {
      skipped++
      i++
      continue
    }
    return 'findings'
  }
  return 'findings'
}

export interface ProcessOutcome {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: string
}

const CODEX_TOOL_ITEMS = new Set(['command_execution', 'mcp_tool_call', 'file_change', 'web_search'])
const GOOGLE_ALLOWED_TOOLS = new Set(['read_file'])

function errorResult(name: string, detail: string, errorKind: ProviderErrorKind, text = ''): ReviewerResult {
  return { name, verdict: 'error', text, detail, errorKind }
}

/** `providerReported` marks an error the provider itself reported, as opposed to output we could not use. */
type ParsedAnswer = { text: string } | { error: string; providerReported?: boolean }

const QUOTA_RE = /\b429\b|RESOURCE_EXHAUSTED|quota (?:exceeded|exhausted)|exceeded your (?:current )?quota|rate.?limit|too many requests/i
const QUOTA_TEXT_CHARS = 4000

/**
 * The error a provider reported on stdout, as opposed to a review it wrote. The three CLIs
 * report errors as structured data there: a JSON object with an `error` (Google), a Claude
 * result with `is_error`, or an `error` / `turn.failed` event in Codex's JSONL. Reviewer
 * prose is never returned, so a review that discusses rate limits cannot read as a quota refusal.
 */
function providerErrorText(stdout: string): string {
  const parts: string[] = []
  const take = (x: any) => {
    if (!x || typeof x !== 'object') return
    if (x.error) parts.push(typeof x.error === 'string' ? x.error : JSON.stringify(x.error))
    if (x.type === 'error' || x.type === 'turn.failed') parts.push(JSON.stringify(x))
    if (x.is_error === true && typeof x.result === 'string') parts.push(x.result)
  }
  try {
    take(JSON.parse(stdout))
  } catch {
    for (const line of stdout.split('\n')) {
      try {
        take(JSON.parse(line))
      } catch {
        // not an event line
      }
    }
  }
  return parts.join('\n')
}

/** A quota refusal shows in stderr or in the provider's own error report, never in reviewer prose. */
function refusedForQuota(outcome: ProcessOutcome): boolean {
  return [outcome.stderr, providerErrorText(outcome.stdout)].some((t) => QUOTA_RE.test(t.slice(0, QUOTA_TEXT_CHARS)))
}

function parseCodex(stdout: string): ParsedAnswer {
  const messages: string[] = []
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return { error: 'unparseable codex JSONL output' }
    }
    if (ev?.type === 'error' || ev?.type === 'turn.failed') return { error: `codex reported ${ev.type}`, providerReported: true }
    const item = ev?.item
    if (item && CODEX_TOOL_ITEMS.has(item.type)) return { error: `review rejected: codex used a tool (${item.type})` }
    if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) messages.push(item.text)
  }
  // The final agent message is the answer; earlier ones are progress notes.
  return { text: messages.length ? messages[messages.length - 1] : '' }
}

function parseClaude(stdout: string): ParsedAnswer {
  let out: any
  try {
    out = JSON.parse(stdout)
  } catch {
    return { error: 'unparseable claude JSON output' }
  }
  if (out?.is_error === true || (typeof out?.subtype === 'string' && out.subtype !== 'success')) {
    return { error: `claude reported an error (${out?.subtype || 'is_error'})`, providerReported: true }
  }
  if (typeof out?.result !== 'string') return { error: 'claude output has no result text' }
  return { text: out.result }
}

function parseGoogle(stdout: string): ParsedAnswer {
  let out: any
  try {
    out = JSON.parse(stdout)
  } catch {
    return { error: 'unparseable google JSON output' }
  }
  if (out?.error) return { error: 'google reported an error', providerReported: true }
  const byName = out?.stats?.tools?.byName
  if (byName && typeof byName === 'object') {
    for (const [tool, stats] of Object.entries<any>(byName)) {
      const calls = typeof stats === 'number' ? stats : Number(stats?.count ?? stats?.calls ?? 0)
      if (calls > 0 && !GOOGLE_ALLOWED_TOOLS.has(tool)) return { error: `review rejected: google used a tool (${tool})` }
    }
  }
  if (typeof out?.response !== 'string') return { error: 'google output has no response text' }
  return { text: out.response }
}

/** Turn a reviewer process outcome into a verdict. Anything but a well-formed answer is an error. */
export function parseReviewerOutput(name: ReviewerName, outcome: ProcessOutcome): ReviewerResult {
  if (outcome.spawnError) return errorResult(name, `could not start ${name}: ${outcome.spawnError}`, 'spawn')
  if (outcome.timedOut) return errorResult(name, `${name} timed out`, 'timeout')
  if (outcome.code !== 0) {
    return errorResult(name, `${name} exited ${outcome.code}`, refusedForQuota(outcome) ? 'quota' : 'reviewer-error')
  }
  const parsed = name === 'codex' ? parseCodex(outcome.stdout) : name === 'claude' ? parseClaude(outcome.stdout) : parseGoogle(outcome.stdout)
  if ('error' in parsed) {
    // Only a provider's own error report can be a quota refusal: a rejected review (tool use) or garbled output cannot.
    return errorResult(name, parsed.error, parsed.providerReported && refusedForQuota(outcome) ? 'quota' : 'reviewer-error')
  }
  const problem = answerProblem(parsed.text)
  if (problem) return errorResult(name, `${name} ${problem}`, parsed.text.trim() ? 'reviewer-error' : 'empty', parsed.text)
  return { name, verdict: classifyAnswer(parsed.text), text: parsed.text }
}

/** findings beat error (they are actionable), error beats clean, and no reviewers is an error. */
export function overallVerdict(results: readonly ReviewerResult[]): ReviewVerdict {
  if (!results.length) return 'error'
  if (results.some((r) => r.verdict === 'findings')) return 'findings'
  if (results.some((r) => r.verdict === 'error')) return 'error'
  return 'clean'
}

// ---------------------------------------------------------------------------
// verdict.json: the machine-readable result of one review run
// ---------------------------------------------------------------------------

export const VERDICT_FILE = 'verdict.json'
export const VERDICT_SCHEMA = 1

/**
 * Why a run ended before any reviewer saw the diff. `ci` is a failed, errored or timed-out CI. `tdd-evidence` is a
 * `--tdd-red` run whose red commit, repository or failing-tests file could not be used (see pr-review-tdd.ts).
 * The delta kinds (`not-ancestor`, `git`, `coverage`) occur only in a delta verdict.
 */
export type RunErrorKind = 'ci' | 'secrets' | 'too-large' | 'empty-diff' | 'tdd-evidence' | DeltaRunErrorKind
export type VerdictErrorKind = ProviderErrorKind | RunErrorKind

/**
 * What a `--tdd-red` run sent besides the diff: the red commit, the hash of the test diff
 * `red..head` as the reviewers saw it, and the hash of the failing test names and opt-outs.
 */
export interface TddRedRecord {
  red: string
  testDiffHash: string
  evidenceHash: string
}

export interface ProviderVerdict {
  name: string
  verdict: ReviewVerdict
  /** Non-null exactly when `verdict` is 'error'. */
  errorKind: ProviderErrorKind | null
  detail?: string
}

/**
 * What the engine reads. The identity of a whole-PR verdict is
 * `(repo, number, head, diffHash)`; `diffHash` is the SHA-256 of the diff text the
 * reviewers were sent. `diffHash` is null only for a run that stopped before the diff was
 * fetched: error kind `ci` (stopped at CI) or `tdd-evidence` (stopped at the cheap --tdd-red checks).
 * `round` is the count of distinct heads of this PR with a
 * verdict file that reached the reviewers, or null for a run that did not.
 *
 * A delta verdict (`kind: 'delta'`, see `pr-review-delta.ts`) is keyed on
 * `(repo, number, fromHead, head, deltaHash)`. Its `diffHash` is the SHA-256 of the delta
 * diff alone, and `deltaHash` of the whole reviewer input. Both are null together, only
 * for a run that built no input (`ci`, `not-ancestor`, `git`, `too-large`).
 */
interface VerdictCommon {
  schema: typeof VERDICT_SCHEMA
  repo: string
  number: number
  head: string
  base: string
  diffHash: string | null
  round: number | null
  ci: CiOutcome | null
  verdict: ReviewVerdict
  /** Non-null exactly when `verdict` is 'error'. */
  errorKind: VerdictErrorKind | null
  providers: ProviderVerdict[]
  /** Present only for a run that reached the reviewers with `--tdd-red`; absent otherwise. */
  tddRed?: TddRedRecord
  startedAt: string
  finishedAt: string
}

export interface WholeVerdictFile extends VerdictCommon {
  kind: 'whole'
}

export interface DeltaVerdictFile extends VerdictCommon, DeltaVerdictFields {
  kind: 'delta'
}

export type VerdictFile = WholeVerdictFile | DeltaVerdictFile

/**
 * One design document a branch review read: a repository-relative path and, when only a section
 * was sent, its heading text and `lines`, the 1-based inclusive `[first, last]` line ranges of
 * the matching sections (a heading that occurs twice gives two ranges). `lines` is null exactly
 * when the whole file was sent.
 */
export interface BranchArtifact {
  path: string
  heading: string | null
  lines: [number, number][] | null
}

/**
 * The verdict of a branch (design) review, which has no PR. Its identity is
 * `(repo, branch, tip, designHash)`; `designHash` is the SHA-256 of the exact review
 * input, and is never null because the input is built before any refusal. `since` is
 * the tip of the last design review whose diff was added to the input, or null.
 * `round` is non-null exactly when a reviewer ran. A branch run has no CI, so it has
 * no `ci`, no `head`, no `base`, no `number` and no `diffHash`, and its error kind is
 * never `ci`.
 */
export interface BranchVerdictFile {
  schema: typeof VERDICT_SCHEMA
  kind: 'branch'
  repo: string
  branch: string
  tip: string
  since: string | null
  designHash: string
  artifacts: BranchArtifact[]
  round: number | null
  verdict: ReviewVerdict
  /** Non-null exactly when `verdict` is 'error'. Never 'ci'. */
  errorKind: VerdictErrorKind | null
  providers: ProviderVerdict[]
  startedAt: string
  finishedAt: string
}

/**
 * The verdict of a work review (`--work`): committed work on a local branch, with no pull request
 * and no forge. `repo` is the repository key (`OWNER/REPO` of `origin`, else `local/<folder>`),
 * `branch` the checked-out branch, or `HEAD` when none is. `base` is the merge base of `baseRef`
 * and `head`, the commit the diff starts at. `fromHead` is null for a review of the whole diff
 * `base..head` and the head reviewed last for a delta review of `fromHead..head`. `diffHash` is
 * the SHA-256 of the diff the reviewers were sent, null only when none was built (`git`,
 * `too-large`). `round` is non-null exactly when a reviewer ran. It has no `number` and no `ci`.
 */
export interface WorkVerdictFile {
  schema: typeof VERDICT_SCHEMA
  kind: 'work'
  repo: string
  branch: string
  head: string
  base: string
  baseRef: string
  fromHead: string | null
  diffHash: string | null
  round: number | null
  verdict: ReviewVerdict
  /** Non-null exactly when `verdict` is 'error'. Never 'ci'. */
  errorKind: VerdictErrorKind | null
  providers: ProviderVerdict[]
  startedAt: string
  finishedAt: string
}

/** Every kind of verdict.json a reader may meet. Narrow on `kind`. */
export type AnyVerdictFile = VerdictFile | BranchVerdictFile | WorkVerdictFile

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

const PROVIDER_ERROR_KINDS: ReadonlySet<string> = new Set(['quota', 'timeout', 'spawn', 'empty', 'reviewer-error'])
const RUN_ERROR_KINDS: ReadonlySet<string> = new Set(['ci', 'secrets', 'too-large', 'empty-diff', 'tdd-evidence', ...DELTA_RUN_ERROR_KINDS])
const DELTA_ONLY_ERROR_KINDS: ReadonlySet<string> = new Set(DELTA_RUN_ERROR_KINDS)
const VERDICTS: ReadonlySet<string> = new Set(['clean', 'findings', 'error'])
const CI_OUTCOMES: ReadonlySet<string> = new Set(['success', 'warning', 'failure', 'error', 'none', 'timeout'])
const SHA_RE = /^[0-9a-f]{7,64}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const DETAIL_MAX_CHARS = 500

/** The error kind of a whole run: the one kind every failed reviewer shares, else 'reviewer-error'. */
export function overallErrorKind(results: readonly ReviewerResult[]): ProviderErrorKind | null {
  if (overallVerdict(results) !== 'error') return null
  const kinds = new Set(results.filter((r) => r.verdict === 'error').map((r) => r.errorKind ?? 'reviewer-error'))
  return kinds.size === 1 ? [...kinds][0] : 'reviewer-error'
}

/** Which refusal a failed `scanForSecrets` was, secrets first because they matter most. */
export function scanErrorKind(problems: readonly string[]): RunErrorKind {
  if (problems.some((p) => /-shaped string|forge token/.test(p))) return 'secrets'
  if (problems.some((p) => /-byte cap/.test(p))) return 'too-large'
  return 'empty-diff'
}

export function providerVerdicts(results: readonly ReviewerResult[], redact: readonly string[] = []): ProviderVerdict[] {
  return results.map((r) => {
    const out: ProviderVerdict = { name: r.name, verdict: r.verdict, errorKind: r.verdict === 'error' ? (r.errorKind ?? 'reviewer-error') : null }
    if (r.detail) {
      // Redact before cutting: a secret that straddles the cut would otherwise leave its prefix.
      let detail = r.detail
      for (const secret of redact) if (secret.length >= 8) detail = detail.split(secret).join('[redacted]')
      out.detail = detail.slice(0, DETAIL_MAX_CHARS)
    }
    return out
  })
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isTimestamp(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0 && !Number.isNaN(Date.parse(x))
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string }

/** The fields every kind shares: verdict, errorKind and providers, which must agree with each other. */
function validateOutcome(
  raw: Record<string, unknown>,
  runKinds: ReadonlySet<string>
): Checked<{ verdict: ReviewVerdict; errorKind: VerdictErrorKind | null; providers: ProviderVerdict[] }> {
  const bad = (error: string) => ({ ok: false as const, error })
  if (typeof raw.verdict !== 'string' || !VERDICTS.has(raw.verdict)) return bad('verdict must be clean, findings or error')
  const verdict = raw.verdict as ReviewVerdict
  const errorKind = raw.errorKind
  if (verdict === 'error') {
    if (typeof errorKind !== 'string' || !(PROVIDER_ERROR_KINDS.has(errorKind) || runKinds.has(errorKind))) return bad('errorKind must name the error when verdict is error')
  } else if (errorKind !== null) {
    return bad(`errorKind must be null when verdict is ${verdict}`)
  }
  if (!Array.isArray(raw.providers)) return bad('providers must be an array')
  const providers: ProviderVerdict[] = []
  for (const p of raw.providers) {
    if (!isObject(p) || typeof p.name !== 'string' || !p.name) return bad('providers entries need a name')
    if (typeof p.verdict !== 'string' || !VERDICTS.has(p.verdict)) return bad(`providers ${p.name}: verdict must be clean, findings or error`)
    const kind = p.errorKind
    if (p.verdict === 'error' ? typeof kind !== 'string' || !PROVIDER_ERROR_KINDS.has(kind) : kind !== null) {
      return bad(`providers ${p.name}: errorKind must be set exactly when its verdict is error`)
    }
    const entry: ProviderVerdict = { name: p.name, verdict: p.verdict as ReviewVerdict, errorKind: kind as ProviderErrorKind | null }
    if (typeof p.detail === 'string') entry.detail = p.detail
    providers.push(entry)
  }
  if (providers.length === 0) {
    if (verdict !== 'error' || typeof errorKind !== 'string' || !runKinds.has(errorKind)) {
      return bad(`providers may be empty only for a run that stopped before the reviewers, with an error kind of ${[...runKinds].join(', ')}`)
    }
  } else {
    if (typeof errorKind === 'string' && runKinds.has(errorKind)) return bad(`providers must be empty for an error of kind ${errorKind}`)
    const expected = overallVerdict(providers.map((p) => ({ name: p.name, verdict: p.verdict, text: '' })))
    if (expected !== verdict) return bad(`providers say ${expected}, but verdict is ${verdict}`)
  }
  return { ok: true, value: { verdict, errorKind: errorKind as VerdictErrorKind | null, providers } }
}

const BRANCH_ONLY_FIELDS = ['branch', 'tip', 'since', 'designHash', 'artifacts'] as const
const WHOLE_ONLY_FIELDS = ['number', 'head', 'base', 'diffHash', 'ci', 'tddRed'] as const
const BRANCH_RUN_ERROR_KINDS: ReadonlySet<string> = new Set(['secrets', 'too-large', 'empty-diff'])
const MAX_BRANCH_ARTIFACTS = 50

/**
 * Why a design-document path cannot be a branch review artifact, or null when it can:
 * repository-relative, forward slashes only, no empty, `.` or `..` segment, no drive or
 * UNC prefix, no control character and nothing under `.git`.
 */
export function artifactPathProblem(p: string): string | null {
  if (!p) return 'the path is empty'
  if (/[\u0000-\u001f\u007f]/.test(p)) return 'the path has a control character'
  if (p.includes('\\')) return 'use forward slashes, not backslashes, in the path'
  if (p.startsWith('/')) return 'the path is absolute; give it relative to the repository root'
  if (/^[A-Za-z]:/.test(p)) return 'the path has a drive prefix; give it relative to the repository root'
  const segments = p.split('/')
  if (segments.some((seg) => seg === '')) return 'the path has an empty segment (a doubled or trailing slash)'
  if (segments.some((seg) => seg === '.' || seg === '..')) return 'the path has a . or .. segment and must stay inside the repository'
  if (segments.some((seg) => seg.toLowerCase() === '.git')) return 'the path is inside .git'
  return null
}

/**
 * Why `branch` cannot be a branch name, or null. The rules of `git check-ref-format` in the part
 * that matters here, plus: no space, control or invisible character of any kind (Unicode
 * categories Z and C), so a name cannot pass for a sentence or hide text, at most 255 characters,
 * and not `HEAD`. Used by the tool before it asks git, and by the verdict validator.
 */
export function branchNameProblem(branch: string): string | null {
  if (!branch) return 'the branch name is empty'
  if (branch.length > 255) return 'the branch name is longer than 255 characters'
  if (branch.startsWith('-')) return 'the branch name starts with -'
  if (/[\p{Z}\p{C}]/u.test(branch)) return 'the branch name has a space, control or invisible character'
  if (/[~^:?*[\\]/.test(branch)) return 'the branch name has one of ~ ^ : ? * [ \\'
  if (branch.toLowerCase() === 'head') return 'the branch name HEAD is not allowed: it names the checked-out commit, not a branch'
  if (branch.includes('..') || branch.includes('@{') || branch.includes('//') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch === '@') return 'the branch name is not a valid git ref name'
  if (branch.split('/').some((part) => part.startsWith('.') || part.endsWith('.lock'))) return 'the branch name is not a valid git ref name'
  return null
}

function validateBranchLines(path: string, heading: string | null, lines: unknown): string | null {
  if (heading === null) return lines === null ? null : `artifacts ${path}: lines must be null for a whole file`
  if (!Array.isArray(lines) || lines.length === 0) return `artifacts ${path}: lines must be a non-empty list of [first, last] line pairs for a section`
  for (const pair of lines) {
    if (!Array.isArray(pair) || pair.length !== 2) return `artifacts ${path}: lines must hold [first, last] pairs`
    const [from, to] = pair
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) return `artifacts ${path}: lines needs whole numbers with 1 <= first <= last`
  }
  return null
}

function validateBranchArtifacts(raw: unknown): Checked<BranchArtifact[]> {
  const bad = (error: string) => ({ ok: false as const, error })
  if (!Array.isArray(raw) || raw.length === 0) return bad('artifacts must be a non-empty array')
  if (raw.length > MAX_BRANCH_ARTIFACTS) return bad(`artifacts may hold at most ${MAX_BRANCH_ARTIFACTS} entries`)
  const seen = new Set<string>()
  const out: BranchArtifact[] = []
  for (const a of raw) {
    if (!isObject(a) || typeof a.path !== 'string') return bad('artifacts entries need a path')
    const problem = artifactPathProblem(a.path)
    if (problem) return bad(`artifacts path ${JSON.stringify(a.path)}: ${problem}`)
    if (a.heading !== null && (typeof a.heading !== 'string' || !a.heading.trim())) return bad(`artifacts ${a.path}: heading must be null or a non-empty string`)
    const linesProblem = validateBranchLines(a.path, a.heading as string | null, a.lines)
    if (linesProblem) return bad(linesProblem)
    const key = JSON.stringify([a.path, a.heading])
    if (seen.has(key)) return bad(`artifacts lists ${a.path} twice with the same heading`)
    seen.add(key)
    out.push({ path: a.path, heading: a.heading as string | null, lines: a.lines === null ? null : (a.lines as [number, number][]).map(([from, to]) => [from, to] as [number, number]) })
  }
  return { ok: true, value: out }
}

function validateBranchVerdict(raw: Record<string, unknown>): { ok: true; verdict: BranchVerdictFile } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error })
  for (const f of WHOLE_ONLY_FIELDS) if (f in raw) return bad(`${f} belongs to a whole-PR verdict, not a branch verdict`)
  if (typeof raw.repo !== 'string') return bad('repo must be OWNER/REPO')
  try {
    repoPath(raw.repo)
  } catch {
    return bad('repo must be OWNER/REPO')
  }
  if (typeof raw.branch !== 'string') return bad('branch must be a branch name')
  const branchProblem = branchNameProblem(raw.branch)
  if (branchProblem) return bad(`branch must be a branch name: ${branchProblem}`)
  if (typeof raw.tip !== 'string' || !SHA_RE.test(raw.tip)) return bad('tip must be a commit SHA')
  if (raw.since !== null && (typeof raw.since !== 'string' || !SHA_RE.test(raw.since))) return bad('since must be a commit SHA or null')
  if (typeof raw.designHash !== 'string' || !SHA256_RE.test(raw.designHash)) return bad('designHash must be a SHA-256 hex digest')
  const artifacts = validateBranchArtifacts(raw.artifacts)
  if (!artifacts.ok) return bad(artifacts.error)
  const outcome = validateOutcome(raw, BRANCH_RUN_ERROR_KINDS)
  if (!outcome.ok) return bad(outcome.error)
  const { verdict, errorKind, providers } = outcome.value
  if (providers.length > 0 ? !Number.isInteger(raw.round) || (raw.round as number) <= 0 : raw.round !== null) {
    return bad('round must be a positive integer exactly when a reviewer ran, and null otherwise')
  }
  if (!isTimestamp(raw.startedAt)) return bad('startedAt must be a timestamp')
  if (!isTimestamp(raw.finishedAt)) return bad('finishedAt must be a timestamp')
  if (Date.parse(raw.finishedAt) < Date.parse(raw.startedAt)) return bad('finishedAt must not be before startedAt')
  return {
    ok: true,
    verdict: {
      schema: VERDICT_SCHEMA,
      kind: 'branch',
      repo: raw.repo,
      branch: raw.branch,
      tip: raw.tip,
      since: raw.since as string | null,
      designHash: raw.designHash,
      artifacts: artifacts.value,
      round: raw.round as number | null,
      verdict,
      errorKind,
      providers,
      startedAt: raw.startedAt,
      finishedAt: raw.finishedAt
    }
  }
}

const WORK_FIELDS: ReadonlySet<string> = new Set(['schema', 'kind', 'repo', 'branch', 'head', 'base', 'baseRef', 'fromHead', 'diffHash', 'round', 'verdict', 'errorKind', 'providers', 'startedAt', 'finishedAt'])
const WORK_RUN_ERROR_KINDS: ReadonlySet<string> = new Set(['secrets', 'too-large', 'empty-diff', 'git', 'coverage'])
const WORK_NO_DIFF_ERROR_KINDS: ReadonlySet<string> = new Set(['git', 'too-large'])
/** What a work verdict's `branch` is when no branch is checked out. `branchNameProblem` refuses it as a name, so it cannot be one. */
export const WORK_DETACHED_BRANCH = 'HEAD'

/**
 * Why `ref` cannot be the base of a work review, or null. Only what a branch, tag or commit id
 * is spelled with: it starts with a letter or digit, so it is never an option, and it has no
 * `:`, `@{`, `..`, `^`, `~`, space or control character, so git can read it as a ref and as nothing else.
 */
export function workBaseProblem(ref: string): string | null {
  if (typeof ref !== 'string' || !ref) return 'the base is empty'
  if (ref.length > 255) return 'the base is longer than 255 characters'
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref)) return 'the base must be a branch, tag or commit id: letters, digits, ".", "_", "/" and "-" only, starting with a letter or digit'
  if (ref.includes('..') || ref.includes('//') || ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock')) return 'the base is not a valid git ref name'
  return null
}

function validateWorkVerdict(raw: Record<string, unknown>): { ok: true; verdict: WorkVerdictFile } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error })
  for (const f of Object.keys(raw)) if (!WORK_FIELDS.has(f)) return bad(`${f} does not belong to a work verdict`)
  if (typeof raw.repo !== 'string') return bad('repo must be OWNER/REPO or local/NAME')
  try {
    repoPath(raw.repo)
  } catch {
    return bad('repo must be OWNER/REPO or local/NAME')
  }
  if (typeof raw.branch !== 'string') return bad('branch must be a branch name')
  const branchProblem = raw.branch === WORK_DETACHED_BRANCH ? null : branchNameProblem(raw.branch)
  if (branchProblem) return bad(`branch must be a branch name or ${WORK_DETACHED_BRANCH}: ${branchProblem}`)
  if (typeof raw.head !== 'string' || !SHA_RE.test(raw.head)) return bad('head must be a commit SHA')
  if (typeof raw.base !== 'string' || !SHA_RE.test(raw.base)) return bad('base must be a commit SHA')
  if (typeof raw.baseRef !== 'string') return bad('baseRef must be a ref name')
  const baseProblem = workBaseProblem(raw.baseRef)
  if (baseProblem) return bad(`baseRef must be a ref name: ${baseProblem}`)
  if (raw.fromHead !== null && (typeof raw.fromHead !== 'string' || !SHA_RE.test(raw.fromHead))) return bad('fromHead must be a commit SHA or null')
  const outcome = validateOutcome(raw, WORK_RUN_ERROR_KINDS)
  if (!outcome.ok) return bad(outcome.error)
  const { verdict, errorKind, providers } = outcome.value
  if (raw.diffHash === null) {
    if (typeof errorKind !== 'string' || !WORK_NO_DIFF_ERROR_KINDS.has(errorKind)) return bad('diffHash may be null only for an error of kind git or too-large')
  } else if (typeof raw.diffHash !== 'string' || !SHA256_RE.test(raw.diffHash)) {
    return bad('diffHash must be a SHA-256 hex digest')
  }
  if (providers.length > 0 ? !Number.isInteger(raw.round) || (raw.round as number) <= 0 : raw.round !== null) {
    return bad('round must be a positive integer exactly when a reviewer ran, and null otherwise')
  }
  if (!isTimestamp(raw.startedAt)) return bad('startedAt must be a timestamp')
  if (!isTimestamp(raw.finishedAt)) return bad('finishedAt must be a timestamp')
  if (Date.parse(raw.finishedAt) < Date.parse(raw.startedAt)) return bad('finishedAt must not be before startedAt')
  return {
    ok: true,
    verdict: {
      schema: VERDICT_SCHEMA,
      kind: 'work',
      repo: raw.repo,
      branch: raw.branch,
      head: raw.head,
      base: raw.base,
      baseRef: raw.baseRef,
      fromHead: raw.fromHead as string | null,
      diffHash: raw.diffHash as string | null,
      round: raw.round as number | null,
      verdict,
      errorKind,
      providers,
      startedAt: raw.startedAt,
      finishedAt: raw.finishedAt
    }
  }
}

/** Check a parsed verdict.json. Each message names the field at fault. */
export function validateVerdict(raw: unknown): { ok: true; verdict: AnyVerdictFile } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error })
  if (!isObject(raw)) return bad('verdict must be a JSON object')
  if (raw.schema !== VERDICT_SCHEMA) return bad(`schema must be ${VERDICT_SCHEMA}, got ${JSON.stringify(raw.schema)}`)
  if (raw.kind === 'branch') return validateBranchVerdict(raw)
  if (raw.kind === 'work') return validateWorkVerdict(raw)
  if (raw.kind !== 'whole' && raw.kind !== 'delta') return bad(`kind must be "whole", "delta", "branch" or "work", got ${JSON.stringify(raw.kind)}`)
  const isDelta = raw.kind === 'delta'
  for (const f of BRANCH_ONLY_FIELDS) if (f in raw) return bad(`${f} belongs to a branch verdict, not a whole-PR verdict`)
  if (typeof raw.repo !== 'string') return bad('repo must be OWNER/REPO')
  try {
    repoPath(raw.repo)
  } catch {
    return bad('repo must be OWNER/REPO')
  }
  if (!Number.isInteger(raw.number) || (raw.number as number) <= 0) return bad('number must be a positive integer')
  if (typeof raw.head !== 'string' || !SHA_RE.test(raw.head)) return bad('head must be a commit SHA')
  if (typeof raw.base !== 'string' || !SHA_RE.test(raw.base)) return bad('base must be a commit SHA')
  const outcome = validateOutcome(raw, RUN_ERROR_KINDS)
  if (!outcome.ok) return bad(outcome.error)
  const { verdict, errorKind, providers } = outcome.value
  if (typeof errorKind === 'string' && DELTA_ONLY_ERROR_KINDS.has(errorKind) && !isDelta) return bad(`errorKind ${errorKind} is valid only in a delta verdict`)
  if (raw.diffHash === null) {
    if (isDelta) {
      if (typeof errorKind !== 'string' || !DELTA_NO_INPUT_ERROR_KINDS.has(errorKind)) return bad('diffHash and deltaHash may be null only for an error of kind ci, not-ancestor, git or too-large')
    } else if (errorKind !== 'ci' && errorKind !== 'tdd-evidence') {
      return bad('diffHash may be null only for an error of kind ci or tdd-evidence')
    }
  } else if (typeof raw.diffHash !== 'string' || !SHA256_RE.test(raw.diffHash)) {
    return bad('diffHash must be a SHA-256 hex digest')
  }
  if (raw.round !== null && (!Number.isInteger(raw.round) || (raw.round as number) <= 0)) return bad('round must be a positive integer or null')
  if (raw.ci !== null && (typeof raw.ci !== 'string' || !CI_OUTCOMES.has(raw.ci))) return bad('ci must be a CI outcome or null')
  let tddRed: TddRedRecord | undefined
  if (raw.tddRed !== undefined) {
    const t = raw.tddRed
    if (!isObject(t)) return bad('tddRed must be an object with red, testDiffHash and evidenceHash')
    if (typeof t.red !== 'string' || !SHA_RE.test(t.red)) return bad('tddRed.red must be a commit SHA')
    if (typeof t.testDiffHash !== 'string' || !SHA256_RE.test(t.testDiffHash)) return bad('tddRed.testDiffHash must be a SHA-256 hex digest')
    if (typeof t.evidenceHash !== 'string' || !SHA256_RE.test(t.evidenceHash)) return bad('tddRed.evidenceHash must be a SHA-256 hex digest')
    tddRed = { red: t.red, testDiffHash: t.testDiffHash, evidenceHash: t.evidenceHash }
  }
  if (!isTimestamp(raw.startedAt)) return bad('startedAt must be a timestamp')
  if (!isTimestamp(raw.finishedAt)) return bad('finishedAt must be a timestamp')
  const rest = {
    diffHash: raw.diffHash as string | null,
    round: raw.round as number | null,
    ci: raw.ci as CiOutcome | null,
    verdict,
    errorKind,
    providers,
    startedAt: raw.startedAt,
    finishedAt: raw.finishedAt
  }
  if (!isDelta) {
    return { ok: true, verdict: { schema: VERDICT_SCHEMA, kind: 'whole', repo: raw.repo, number: raw.number as number, head: raw.head, base: raw.base, ...rest, ...(tddRed ? { tddRed } : {}) } }
  }
  const delta = validateDeltaFields(raw, errorKind)
  if (!delta.ok) return bad(delta.error)
  if ((raw.diffHash === null) !== (delta.fields.deltaHash === null)) return bad('diffHash and deltaHash must both be set or both be null')
  const { fromHead, deltaHash, files, fullTextFiles, coverage } = delta.fields
  return {
    ok: true,
    verdict: { schema: VERDICT_SCHEMA, kind: 'delta', repo: raw.repo, number: raw.number as number, head: raw.head, base: raw.base, fromHead, deltaHash, ...rest, files, fullTextFiles, coverage }
  }
}

/** Parse and validate the text of a verdict.json. Never throws. */
export function parseVerdictFile(text: string): { ok: true; verdict: AnyVerdictFile } | { ok: false; error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'not valid JSON' }
  }
  return validateVerdict(raw)
}

/** Read and validate a verdict.json. A missing, unreadable or invalid file is `ok: false`, never a throw. */
export function readVerdictFile(file: string): { ok: true; verdict: AnyVerdictFile } | { ok: false; error: string } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: any) {
    return { ok: false, error: `cannot read ${file} (${err?.code || err})` }
  }
  return parseVerdictFile(text)
}

const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_ATTEMPTS = 6
const RENAME_BACKOFF_MS = 20

/** Windows refuses a rename while a scanner or reader holds either file, so retry briefly there. */
export function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to)
      return
    } catch (err: any) {
      if (process.platform !== 'win32' || !RENAME_RETRY_CODES.has(err?.code) || attempt >= RENAME_ATTEMPTS) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_BACKOFF_MS * attempt)
    }
  }
}

let verdictTmpCounter = 0

/**
 * Write `<dir>/verdict.json` atomically (temp file in the same folder, then rename) with
 * mode 0600. The verdict is validated first, so an invalid one is never written.
 * It is written last, after the answer files. A run removes the previous verdict.json
 * when it starts (see `clearVerdictFile`), so a file that exists was written by the latest
 * run on that folder, and no file means that run did not finish or could not write one.
 */
export function writeVerdictFile(dir: string, verdict: AnyVerdictFile): string {
  const checked = validateVerdict(verdict)
  if (!checked.ok) throw new Error(`refusing to write an invalid verdict: ${checked.error}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, VERDICT_FILE)
  const tmp = `${file}.${process.pid}.${++verdictTmpCounter}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(checked.verdict, null, 2) + '\n', { mode: 0o600 })
    renameWithRetry(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  return file
}

/**
 * Delete a verdict.json left by an earlier run on the same folder. A run calls this before
 * it reviews anything, so a rerun that dies early cannot leave the old verdict to be read as
 * its own. A missing file is fine; any other failure is returned for the caller to report.
 */
export function clearVerdictFile(dir: string): Error | null {
  try {
    fs.unlinkSync(path.join(dir, VERDICT_FILE))
    return null
  } catch (err: any) {
    return err?.code === 'ENOENT' ? null : err
  }
}

/**
 * The round of a review on `head`: the distinct heads of this PR with a verdict file
 * in `runsDir` that reached the reviewers, plus `head`. A second run on one head is
 * not a new round, and a run that stopped before the reviewers is not a round.
 */
export function reviewRound(runsDir: string, repo: string, number: number, head: string): number {
  const prefix = `${repo.replace('/', '__')}-${number}-`
  const heads = new Set([head])
  let entries: string[] = []
  try {
    entries = fs.readdirSync(runsDir)
  } catch {
    return heads.size
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue
    const read = readVerdictFile(path.join(runsDir, entry, VERDICT_FILE))
    if (read.ok && (read.verdict.kind === 'whole' || read.verdict.kind === 'delta') && read.verdict.repo === repo && read.verdict.number === number && read.verdict.providers.length > 0) heads.add(read.verdict.head)
  }
  return heads.size
}

// ---------------------------------------------------------------------------
// Reviewer invocation
// ---------------------------------------------------------------------------

export interface ReviewerInvocation {
  command: string
  args: string[]
  stdin: string
  files: { name: string; content: string }[]
}

const GOOGLE_INSTRUCTION =
  'Read only review.txt via read_file, in chunks as needed, then complete the review it asks for. ' +
  'No shell, writes, other files, network or other tools.'

export function reviewerInvocation(spec: ReviewerSpec, prompt: string, timeoutMinutes: number): ReviewerInvocation {
  const model = spec.model ? ['--model', spec.model] : []
  const command = expandHome(spec.command)
  if (spec.name === 'codex') {
    return {
      command,
      args: ['exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--sandbox', 'read-only',
        '-c', 'features.shell_tool=false', ...model, '--json', '-'],
      stdin: prompt,
      files: []
    }
  }
  if (spec.name === 'claude') {
    return {
      command,
      args: ['-p', ...model, '--tools', '', '--no-session-persistence', '--disable-slash-commands',
        '--strict-mcp-config', '--output-format', 'json'],
      stdin: prompt,
      files: []
    }
  }
  return {
    command,
    args: ['--sandbox', '--disable-slash-commands', ...model, '--print-timeout', `${Math.max(1, timeoutMinutes - 2)}m`,
      '--output-format', 'json', '-p', GOOGLE_INSTRUCTION],
    stdin: '',
    files: [{ name: 'review.txt', content: prompt }]
  }
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024

export function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; stdin: string; timeoutMs: number }
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const finish = (o: ProcessOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(o)
    }
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, opts.timeoutMs)
    child.stdout.on('data', (c) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += c.toString()
    })
    child.stderr.on('data', (c) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += c.toString()
    })
    child.on('error', (err: any) => finish({ code: null, stdout, stderr, timedOut, spawnError: err?.code || String(err) }))
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut }))
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin)
  })
}

// ---------------------------------------------------------------------------
// Forge client (Forgejo / Gitea API v1)
// ---------------------------------------------------------------------------

export type FetchFn = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal; redirect?: 'error' }) => Promise<{
  ok: boolean
  status: number
  json(): Promise<any>
  text(): Promise<string>
}>

export class ForgeHttpError extends Error {
  status: number
  constructor(status: number, apiPath: string) {
    super(`forge API returned HTTP ${status} for ${apiPath}`)
    this.status = status
  }
}

export interface ForgeClient {
  json(apiPath: string): Promise<any>
  text(apiPath: string): Promise<string>
}

export function createForgeClient(apiUrl: string, token: string, fetchFn: FetchFn, timeoutMs = 45_000): ForgeClient {
  const call = async (apiPath: string, accept: string) => {
    const res = await fetchFn(new URL(apiPath, apiUrl).toString(), {
      headers: { Authorization: `token ${token}`, Accept: accept },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    })
    if (!res.ok) throw new ForgeHttpError(res.status, apiPath)
    return res
  }
  return {
    json: async (p) => (await call(p, 'application/json')).json(),
    text: async (p) => (await call(p, 'text/plain')).text()
  }
}

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/

export function repoPath(full: string): string {
  if (!REPO_RE.test(full) || full.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error(`repository must look like OWNER/REPO, got ${JSON.stringify(full)}`)
  }
  const [owner, repo] = full.split('/')
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
}

// ---------------------------------------------------------------------------
// CI state machine
// ---------------------------------------------------------------------------

export type CiOutcome = 'success' | 'warning' | 'failure' | 'error' | 'none' | 'timeout'

export interface CiStatus {
  state: string
  count: number
}

export interface CiWaitOptions {
  waitMs: number
  graceMs: number
  pollMs: number
  now: () => number
  sleep: (ms: number) => Promise<void>
  maxConsecutiveErrors?: number
  onPoll?: (status: CiStatus | null, elapsedMs: number) => void
}

const SETTLED_CI = new Set(['success', 'warning', 'failure', 'error'])

/**
 * Poll the combined commit status until it settles. A head with no statuses
 * after the grace period is 'none'; one still pending after waitMs is 'timeout'.
 * An unknown settled state counts as 'error'. Up to maxConsecutiveErrors fetch
 * failures in a row are retried.
 */
export async function waitForCi(getStatus: () => Promise<CiStatus>, opts: CiWaitOptions): Promise<CiOutcome> {
  const start = opts.now()
  const maxErrors = opts.maxConsecutiveErrors ?? 3
  let errors = 0
  for (;;) {
    let status: CiStatus | null = null
    try {
      status = await getStatus()
      errors = 0
    } catch (err) {
      errors++
      if (errors >= maxErrors) throw err
    }
    const elapsed = opts.now() - start
    opts.onPoll?.(status, elapsed)
    if (status && status.count > 0 && status.state && status.state !== 'pending') {
      return SETTLED_CI.has(status.state) ? (status.state as CiOutcome) : 'error'
    }
    if (status && status.count === 0 && elapsed >= opts.graceMs) return 'none'
    if (elapsed >= opts.waitMs) return 'timeout'
    await opts.sleep(opts.pollMs)
  }
}

export function ciBlocksReview(outcome: CiOutcome): boolean {
  return outcome === 'failure' || outcome === 'error' || outcome === 'timeout'
}

export async function fetchCiStatus(forge: ForgeClient, repo: string, sha: string): Promise<CiStatus> {
  const st = await forge.json(`${repoPath(repo)}/commits/${encodeURIComponent(sha)}/status`)
  const statuses = Array.isArray(st?.statuses) ? st.statuses : []
  const count = statuses.length || (Number.isInteger(st?.total_count) ? st.total_count : 0)
  return { state: typeof st?.state === 'string' ? st.state : '', count }
}

const LOG_TAIL_LINES = 120

function listOf(v: any, key: string): any[] {
  if (Array.isArray(v)) return v
  return Array.isArray(v?.[key]) ? v[key] : []
}

/** The commit a run tested: Forgejo names it commit_sha, Gitea head_sha. */
export function runCommitSha(run: any): string | undefined {
  const sha = run?.commit_sha ?? run?.head_sha
  return typeof sha === 'string' ? sha : undefined
}

/** Failing status contexts plus the tails of failing job logs for this head. Best effort. */
export async function failingCiReport(forge: ForgeClient, repo: string, sha: string): Promise<string> {
  const base = repoPath(repo)
  const out: string[] = []
  try {
    const st = await forge.json(`${base}/commits/${encodeURIComponent(sha)}/status`)
    for (const s of listOf(st, 'statuses')) {
      if (s?.status === 'success' || s?.state === 'success') continue
      out.push(`status ${s?.context ?? '?'}: ${s?.status ?? s?.state ?? '?'} ${s?.description ?? ''} ${s?.target_url ?? ''}`.trim())
    }
  } catch (err: any) {
    out.push(`(statuses unavailable: ${err?.message || err})`)
  }
  try {
    const runs = listOf(await forge.json(`${base}/actions/runs?limit=50`), 'workflow_runs')
    for (const run of runs) {
      if (runCommitSha(run) !== sha || !Number.isInteger(run?.id)) continue
      const jobs = listOf(await forge.json(`${base}/actions/runs/${run.id}/jobs`), 'jobs')
      for (const j of jobs) {
        const state = j?.conclusion || j?.status
        if (state === 'success' || state === 'skipped' || !Number.isInteger(j?.id)) continue
        let log: string
        try {
          log = (await forge.text(`${base}/actions/jobs/${j.id}/logs`)).split('\n').slice(-LOG_TAIL_LINES).join('\n')
        } catch (err: any) {
          log = `(log unavailable: ${err?.message || err})`
        }
        out.push(`===== job ${j?.name ?? j.id} (${state})\n${log}`)
      }
    }
  } catch (err: any) {
    out.push(`(job logs unavailable: ${err?.message || err})`)
  }
  return out.join('\n') || '(no failing statuses or job logs found for this head; check the run list)'
}

// ---------------------------------------------------------------------------
// Concurrency slots (flock), shared by every agent on this machine
// ---------------------------------------------------------------------------

function tryFlock(file: string): Promise<ChildProcess | null> {
  return new Promise((resolve, reject) => {
    const child = spawn('flock', ['-n', '-x', file, 'sh', '-c', 'echo LOCKED; exec cat'], { stdio: ['pipe', 'pipe', 'ignore'] })
    let buf = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(null)
    }, 5000)
    child.stdout?.on('data', (c) => {
      buf += c.toString()
      if (buf.includes('LOCKED')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', () => {
      clearTimeout(timer)
      if (!buf.includes('LOCKED')) resolve(null)
    })
  })
}

/** What `acquireSlot` may be given besides the directory: the run's place in line, and what tests replace. */
export interface SlotOptions {
  /** The run's place in line (`newOrder`), the same for every ask of one run. Without one the run is not in the line and takes any free slot. */
  order?: string
  now?: () => number
  /** Told at every poll while the run waits, and with null once it has a slot. */
  onQueued?: (note: QueueNote | null) => void
  tryLock?: (file: string) => Promise<(() => void) | null>
}

/** A run ahead that is taking a slot is looked for again this often, this many times, before the run settles into waiting. */
const QUICK_LOOK_MS = 250
const QUICK_LOOKS = 8

const flockRelease = (holder: ChildProcess) => () => {
  holder.stdin?.end()
  holder.kill('SIGTERM')
}

/**
 * Wait for one of `slots` lock files under dir; the returned function releases it. A run with a place in
 * line (`options.order`) takes a slot only when no live run that started before it is still waiting.
 */
export async function acquireSlot(
  dir: string,
  slots: number,
  sleep: (ms: number) => Promise<void>,
  onWait?: () => void,
  pollMs = 20_000,
  options: SlotOptions = {}
): Promise<() => void> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const now = options.now ?? Date.now
  const { order } = options
  const lock = options.tryLock ?? (async (file: string) => {
    const holder = await tryFlock(file)
    return holder ? flockRelease(holder) : null
  })
  const since = now()
  const quietly = (f: () => void): void => {
    try {
      f()
    } catch {
      // the line and the notes are help for others: a failure to tidy them never costs the run the slot it holds
    }
  }
  try {
    for (;;) {
      if (order) joinQueue(dir, order, now())
      let ahead = order ? waitingAhead(dir, order, now()) : 0
      // With several slots the run ahead may be in the middle of taking one: look again shortly before calling it a wait.
      for (let look = 0; ahead > 0 && ahead < slots && look < QUICK_LOOKS; look++) {
        await sleep(QUICK_LOOK_MS)
        ahead = waitingAhead(dir, order as string, now())
      }
      if (!ahead) {
        for (let i = 0; i < slots; i++) {
          const release = await lock(path.join(dir, `.slot${i}`))
          if (release) {
            quietly(() => { if (order) leaveQueue(dir, order) })
            quietly(() => options.onQueued?.(null))
            return release
          }
        }
      }
      quietly(() => options.onQueued?.({ position: ahead + 1, waitedMs: now() - since }))
      onWait?.()
      await sleep(pollMs)
    }
  } catch (err) {
    quietly(() => { if (order) leaveQueue(dir, order) })
    quietly(() => options.onQueued?.(null))
    throw err
  }
}

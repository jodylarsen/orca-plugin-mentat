/**
 * The review process: the one definition of how an adversarial review is run and what
 * its result means. It holds the stances the reviewers take (lenses), which reviewers
 * take part and how many must, how many whole-PR rounds there are before reviews turn
 * into delta reviews, how many delta reviews there are before the decision goes to the
 * owner, and which severities block at each stage.
 *
 * The owner edits it in Mentat's Review tab. The worker stores it as
 * `<stateDir>/review-process.json`, beside `pr-review.json`, and the review tool reads it
 * from there at every run. A field that is missing or invalid falls back to its default,
 * and is reported: the defaults are the stricter rules.
 *
 * Like the other `pr-review-*.ts` files this one is run by Node directly: `node:` builtins
 * and sibling `pr-review-*.ts` imports only, erasable TypeScript only.
 */
import fs from 'node:fs'
import path from 'node:path'
import { deltaCapStep } from './pr-review-delta-cap.ts'
import { MODEL_RE, VERDICT_FILE, readVerdictFile, renameWithRetry, sha256Hex, type PrReviewConfig, type ReviewVerdict, type ReviewerName, type ReviewerSpec } from './pr-review.ts'

export type Severity = 'critical' | 'high' | 'medium' | 'low'
export const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low']
const REVIEWERS: readonly ReviewerName[] = ['codex', 'claude', 'google']

/** One stance a reviewer takes. Its instructions go into the reviewers' prompt as written. */
export interface ReviewLens {
  id: string
  title: string
  instructions: string
  enabled: boolean
}

/** Which severities block, by stage. A finding whose severity is not on the list is filed as a follow-up. */
export interface BlockingRules {
  /** Whole-PR rounds before the last one. */
  beforeCap: Severity[]
  /** The last whole-PR round. */
  atCap: Severity[]
  /** Delta reviews, and there only for findings in the changed lines. */
  delta: Severity[]
}

export interface ReviewProcess {
  schema: 1
  lenses: ReviewLens[]
  /** A reviewer switched off here takes no part, even with a command configured. */
  reviewers: Record<ReviewerName, boolean>
  /** A review with fewer reviewers than this does not run. */
  minReviewers: number
  /** First pass over the full change. Zero keeps the single-phase process. */
  fastRounds: number
  fastModels: Record<ReviewerName, string>
  phaseTwoClaude: string
  /** Whole-PR rounds on one pull request. Every later head gets a delta review. */
  wholeRoundCap: number
  /**
   * Delta reviews of one pull request, or of one line of work. When the last of them is not clean the
   * session does not fix and review again by itself: the owner decides. No later head is reviewed,
   * whole or delta, unless the caller says that the owner allowed one more (`--delta-after-cap`).
   * Counting and wording are in pr-review-delta-cap.ts.
   */
  deltaReviewCap: number
  blocking: BlockingRules
  /** Free text for the reviewers, after the lenses. */
  extraInstructions: string
}

export const REVIEW_PROCESS_FILE = 'review-process.json'
export const REVIEW_PROCESS_SCHEMA = 1
export const MAX_LENSES = 8
export const MAX_LENS_TITLE_CHARS = 80
export const MAX_LENS_INSTRUCTION_CHARS = 1200
export const MAX_EXTRA_INSTRUCTION_CHARS = 2000
export const MAX_WHOLE_ROUND_CAP = 10
export const MAX_DELTA_REVIEW_CAP = 20
const LENS_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
/**
 * Characters the owner could not see in the panel: controls, format characters (zero-width,
 * direction marks, the tag block), unassigned and private-use code points, lone surrogates, line
 * and paragraph separators, variation selectors and the fillers that draw as nothing. Newline and
 * tab are allowed in multi-line text.
 */
const HIDDEN_CHAR_RE = /[\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|[^\P{Cc}\n\t]/u
const LINE_BREAK_RE = /[\n\t]/

const DEFAULT_LENSES: readonly ReviewLens[] = [
  {
    id: 'break-it',
    title: 'Break it',
    instructions:
      'Assume the change is wrong. Look for an input, a state, an ordering of events or a failure of something it calls that makes it give a wrong result, lose data, hang or crash. Report a defect only with the concrete case that shows it.',
    enabled: true
  },
  {
    id: 'claims',
    title: 'Claims against evidence',
    instructions:
      'Treat every statement by the author as unverified. Check each one against the diff. Report a test that would also pass without the change, a check that cannot fail, an assertion or threshold that was loosened or a test that was removed or skipped to make the checks pass, a new code path that no test runs, and a claim the diff does not support.',
    enabled: true
  },
  {
    id: 'attacker',
    title: 'Attacker',
    instructions:
      'Read the change as someone who controls its inputs: file names, paths, text from other programs and from models, configuration, the network. Report injection, a path that leaves its folder, a secret that is printed or stored, a missing permission check, a check that is made and then acted on after the thing checked can have changed, a request sent to an address the input chose, untrusted data turned back into objects or code, and anything that fails open.',
    enabled: true
  },
  {
    id: 'regression',
    title: 'What it broke',
    instructions:
      'Look at what the change removes or alters: a guard, a default, an error path, a caller that relied on the old behaviour. Report what worked before and does not now.',
    enabled: true
  },
  {
    id: 'silent-failure',
    title: 'Silent failure',
    instructions:
      'Assume something this change calls has failed. Follow each error to where a person or a caller would see it. Report an error that is swallowed, turned into an empty or default value, logged and then ignored, or reported as success; a wait with no limit; and a half-done change that is not undone. Name the failure and what the caller sees in its place.',
    enabled: true
  },
  {
    id: 'other-path',
    title: 'The other path',
    instructions:
      'Look for the place this change should also have touched: the other platform, mode, caller, schema, serializer, mock or error branch that handles the same thing. Report a pair that what you were given shows to disagree, and a later step that undoes an earlier one. That a sibling you were not given might be wrong is not a finding: at most name it in one line after your findings, as something to check.',
    enabled: true
  }
]

/**
 * What each severity means and what a blocking finding must show. Fixed text, not the owner's:
 * which severities block is decided from these words, so every reviewer must use them alike.
 * The reviewers have no tools, so a finding they cannot prove is reported as unverified, never
 * dropped: doubt must not hide a possible Critical.
 */
export const SEVERITY_RULES: readonly string[] = [
  'Grade each finding by what happens to the person or program that relies on what is under review:',
  '- Critical: data is lost or corrupted, there is a security impact, or the main use of the change does not work.',
  '- High: a wrong result, a crash or a hang on a common path, with no reasonable way around it.',
  '- Medium: wrong behaviour in an edge case, or a way around it exists.',
  '- Low: cosmetic, wording, or a minor inconvenience.',
  'A Critical or High finding must give the failure scenario and say why what is already there does not prevent it. For code that is the input or state, the steps and the outcome, and why the guards (types, validation, a caller\'s check, a framework default) do not catch it. For a document that is the statements that cannot both hold, or the case it leaves undecided, and what goes wrong for whoever builds from it. If you cannot name what triggers a defect, you are matching a pattern, not reviewing: say so in the finding.',
  'You have no tools and see only what is in this prompt. When something you were given points to a defect, but whether it is one depends on text you were not given, keep the severity it would have if you are right, mark it "unverified" and name what you could not check. Do not lower or drop a possible Critical or High because you are unsure. That text you were not given could be wrong is not a finding by itself.',
  'Do not report style, naming or a preference as a defect. A review with no findings is a valid review: do not invent one.'
]

export function defaultReviewProcess(): ReviewProcess {
  return {
    schema: REVIEW_PROCESS_SCHEMA,
    lenses: DEFAULT_LENSES.map((l) => ({ ...l })),
    reviewers: { codex: true, claude: true, google: true },
    minReviewers: 1,
    fastRounds: 10,
    fastModels: { codex: 'gpt-6.2-sol', claude: 'sonnet', google: 'gemini-helium-low' },
    phaseTwoClaude: 'opus',
    wholeRoundCap: 3,
    deltaReviewCap: 5,
    blocking: { beforeCap: [...SEVERITIES], atCap: ['critical', 'high'], delta: ['critical', 'high'] },
    extraInstructions: ''
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function textProblem(value: unknown, max: number, multiline: boolean): string | null {
  if (typeof value !== 'string') return 'must be text'
  if (value.length > max) return `must be at most ${max} characters`
  const hidden = HIDDEN_CHAR_RE.exec(value)
  if (hidden) {
    const code = hidden[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
    return `holds a control or invisible character (U+${code} after "${value.slice(Math.max(0, hidden.index - 12), hidden.index).replace(/\s+/g, ' ')}"); an emoji with a variation selector or a joiner counts as one`
  }
  if (!multiline && LINE_BREAK_RE.test(value)) return 'must be one line'
  return null
}

function parseLens(raw: unknown, where: string, seen: Set<string>, errors: string[]): ReviewLens | null {
  if (!isObject(raw)) {
    errors.push(`${where} must be an object; left out`)
    return null
  }
  if (typeof raw.id !== 'string' || !LENS_ID_RE.test(raw.id)) {
    errors.push(`${where}.id must be lower-case letters, digits and hyphens (at most 40); left out`)
    return null
  }
  if (seen.has(raw.id)) {
    errors.push(`${where}.id "${raw.id}" is used twice; the second is left out`)
    return null
  }
  const titleProblem = textProblem(raw.title, MAX_LENS_TITLE_CHARS, false)
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (titleProblem || !title) {
    errors.push(`${where}.title ${titleProblem ?? 'must not be empty'}; left out`)
    return null
  }
  const instructionProblem = textProblem(raw.instructions, MAX_LENS_INSTRUCTION_CHARS, true)
  const instructions = typeof raw.instructions === 'string' ? raw.instructions.trim() : ''
  if (instructionProblem || !instructions) {
    errors.push(`${where}.instructions ${instructionProblem ?? 'must not be empty'}; left out`)
    return null
  }
  seen.add(raw.id)
  return { id: raw.id, title, instructions, enabled: raw.enabled !== false }
}

function parseLenses(raw: unknown, fallback: ReviewLens[], errors: string[]): ReviewLens[] {
  if (raw === undefined) return fallback
  if (!Array.isArray(raw)) {
    errors.push('lenses must be a list; using the default lenses')
    return fallback
  }
  if (raw.length > MAX_LENSES) errors.push(`lenses holds more than ${MAX_LENSES}; the rest are left out`)
  const seen = new Set<string>()
  const lenses: ReviewLens[] = []
  raw.slice(0, MAX_LENSES).forEach((item, i) => {
    const lens = parseLens(item, `lenses[${i}]`, seen, errors)
    if (lens) lenses.push(lens)
  })
  return lenses
}

/** A list of severities. It must name `critical`: no stage may let a Critical finding through. */
function parseSeverities(raw: unknown, where: string, fallback: Severity[], errors: string[]): Severity[] {
  if (raw === undefined) return fallback
  if (!Array.isArray(raw) || raw.some((s) => !SEVERITIES.includes(s as Severity))) {
    errors.push(`${where} must be a list of critical, high, medium, low; using ${fallback.join(', ')}`)
    return fallback
  }
  if (!raw.includes('critical')) {
    errors.push(`${where} must include critical; using ${fallback.join(', ')}`)
    return fallback
  }
  return SEVERITIES.filter((s) => raw.includes(s))
}

function parseWhole(raw: unknown, where: string, min: number, max: number, fallback: number, errors: string[]): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    errors.push(`${where} must be a whole number from ${min} to ${max}; using ${fallback}`)
    return fallback
  }
  return raw
}

/** Validate a stored or submitted review process. Never throws: every invalid part falls back to its default and is named in `errors`. */
export function parseReviewProcess(raw: unknown): { process: ReviewProcess; errors: string[] } {
  const d = defaultReviewProcess()
  if (!isObject(raw)) return { process: d, errors: ['the review process must be a JSON object; using the defaults'] }
  const errors: string[] = []
  if (raw.schema !== undefined && raw.schema !== REVIEW_PROCESS_SCHEMA) errors.push(`schema must be ${REVIEW_PROCESS_SCHEMA}; reading it as ${REVIEW_PROCESS_SCHEMA}`)
  const reviewers = { ...d.reviewers }
  if (raw.reviewers !== undefined) {
    if (!isObject(raw.reviewers)) errors.push('reviewers must be an object; every reviewer stays on')
    else {
      for (const name of REVIEWERS) {
        const v = raw.reviewers[name]
        if (v === undefined) continue
        if (typeof v !== 'boolean') errors.push(`reviewers.${name} must be true or false; it stays on`)
        else reviewers[name] = v
      }
    }
  }
  const blockingRaw = raw.blocking
  if (blockingRaw !== undefined && !isObject(blockingRaw)) errors.push('blocking must be an object; using the default rules')
  const b = isObject(blockingRaw) ? blockingRaw : {}
  let extraInstructions = d.extraInstructions
  if (raw.extraInstructions !== undefined) {
    const problem = textProblem(raw.extraInstructions, MAX_EXTRA_INSTRUCTION_CHARS, true)
    if (problem) errors.push(`extraInstructions ${problem}; left out`)
    else extraInstructions = (raw.extraInstructions as string).trim()
  }
  const model = (value: unknown, fallback: string, key: string) => {
    if (value === undefined) return fallback
    if (typeof value === 'string' && MODEL_RE.test(value) && !value.startsWith('-')) return value
    errors.push(key + ' must be a model name of 1 to 100 characters')
    return fallback
  }
  const fastModels = { ...d.fastModels }
  if (raw.fastModels !== undefined) {
    if (!isObject(raw.fastModels)) errors.push('fastModels must be an object')
    else for (const name of REVIEWERS) fastModels[name] = model(raw.fastModels[name], fastModels[name], 'fastModels.' + name)
  }
  const process: ReviewProcess = {
    fastRounds: parseWhole(raw.fastRounds, 'fastRounds', 0, 10, d.fastRounds, errors),
    fastModels,
    phaseTwoClaude: model(raw.phaseTwoClaude, d.phaseTwoClaude, 'phaseTwoClaude'),
    schema: REVIEW_PROCESS_SCHEMA,
    lenses: parseLenses(raw.lenses, d.lenses, errors),
    reviewers,
    minReviewers: parseWhole(raw.minReviewers, 'minReviewers', 1, REVIEWERS.length, d.minReviewers, errors),
    wholeRoundCap: parseWhole(raw.wholeRoundCap, 'wholeRoundCap', 1, MAX_WHOLE_ROUND_CAP, d.wholeRoundCap, errors),
    // A file stored before this limit existed has none: it gets the default, and that is no problem of the file.
    deltaReviewCap: parseWhole(raw.deltaReviewCap, 'deltaReviewCap', 1, MAX_DELTA_REVIEW_CAP, d.deltaReviewCap, errors),
    blocking: {
      beforeCap: parseSeverities(b.beforeCap, 'blocking.beforeCap', d.blocking.beforeCap, errors),
      atCap: parseSeverities(b.atCap, 'blocking.atCap', d.blocking.atCap, errors),
      delta: parseSeverities(b.delta, 'blocking.delta', d.blocking.delta, errors)
    },
    extraInstructions
  }
  return { process, errors }
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/** What identifies one stored state of the process: a hash of the file's text, or of nothing when there is no file. */
function revisionOf(text: string | null): string {
  return sha256Hex(text === null ? 'none' : `file:${text}`)
}

export interface StoredReviewProcess {
  process: ReviewProcess
  /** Problems of the stored file. With any, the review tool does not run: a rule the owner set may be the part that was lost. */
  errors: string[]
  stored: boolean
  /** Changes whenever the stored file does. A save names the revision its form was drawn from. */
  revision: string
}

/** Read `<stateDir>/review-process.json`. No file is the default process; an unreadable or invalid one is the defaults for the bad parts, plus an error for each. */
export function readReviewProcessFile(stateDir: string): StoredReviewProcess {
  const file = path.join(stateDir, REVIEW_PROCESS_FILE)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { process: defaultReviewProcess(), errors: [], stored: false, revision: revisionOf(null) }
    return { process: defaultReviewProcess(), errors: [`cannot read ${file} (${code ?? 'error'})`], stored: true, revision: revisionOf(`unreadable:${code}`) }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { process: defaultReviewProcess(), errors: [`${file} is not valid JSON`], stored: true, revision: revisionOf(text) }
  }
  return { ...parseReviewProcess(raw), stored: true, revision: revisionOf(text) }
}

/**
 * Store a review process atomically, readable by the owner only. It is validated first: a
 * process with any error is refused, never stored in part. With `baseRevision`, the save is
 * refused when the stored file is no longer the one the caller's form was drawn from.
 */
export function writeReviewProcessFile(stateDir: string, raw: unknown, baseRevision?: string): { process: ReviewProcess; file: string } {
  const { process: checked, errors } = parseReviewProcess(raw)
  if (errors.length) throw new Error(`review process not saved: ${errors.join('; ')}`)
  if (baseRevision !== undefined && readReviewProcessFile(stateDir).revision !== baseRevision) {
    throw new Error('review process not saved: it was changed elsewhere since this form was opened. Discard your changes to see what is stored now, then edit again.')
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = path.join(stateDir, REVIEW_PROCESS_FILE)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(checked, null, 2) + '\n', { mode: 0o600 })
    renameWithRetry(tmp, file)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
  return { process: checked, file }
}

/** What the Review tab shows. `config` is the review tool's parsed settings: a reviewer is configured when it has a usable command. */
export function reviewProcessView(stateDir: string, config: PrReviewConfig): {
  process: ReviewProcess
  defaults: ReviewProcess
  errors: string[]
  stored: boolean
  revision: string
  reviewers: { name: ReviewerName; label: string; configured: boolean }[]
  limits: { lenses: number; lensTitleChars: number; lensInstructionChars: number; extraInstructionChars: number; wholeRoundCap: number; deltaReviewCap: number; reviewers: number }
} {
  const read = readReviewProcessFile(stateDir)
  const labels: Record<ReviewerName, string> = { codex: 'Codex', claude: 'Claude', google: 'Google' }
  return {
    ...read,
    defaults: defaultReviewProcess(),
    reviewers: REVIEWERS.map((name) => ({ name, label: labels[name], configured: config.reviewers.some((r) => r.name === name) })),
    limits: {
      lenses: MAX_LENSES,
      lensTitleChars: MAX_LENS_TITLE_CHARS,
      lensInstructionChars: MAX_LENS_INSTRUCTION_CHARS,
      extraInstructionChars: MAX_EXTRA_INSTRUCTION_CHARS,
      wholeRoundCap: MAX_WHOLE_ROUND_CAP,
      deltaReviewCap: MAX_DELTA_REVIEW_CAP,
      reviewers: REVIEWERS.length
    }
  }
}

// ---------------------------------------------------------------------------
// Applying it to a run
// ---------------------------------------------------------------------------

/** The config a run uses under this process: reviewers switched off are gone, and the process travels with it. */
export function applyReviewProcess(config: PrReviewConfig, process: ReviewProcess): PrReviewConfig {
  return { ...config, reviewers: config.reviewers.filter((r) => process.reviewers[r.name]), process }
}

/** Why the reviewers at hand do not satisfy the process, or null. */
export function reviewerShortfall(config: PrReviewConfig): string | null {
  const need = config.process?.minReviewers ?? 1
  const have = config.reviewers.length
  if (have >= need) return null
  return `the review process needs ${need} reviewer${need === 1 ? '' : 's'} and ${have === 0 ? 'none is' : `only ${have} ${have === 1 ? 'is' : 'are'}`} configured and switched on`
}

/**
 * The stance section put in front of a review prompt. It comes before the paragraph that
 * declares everything after it data, so it reads as instructions. Empty when no lens is on
 * and there is no extra text.
 */
export function stanceSection(process: ReviewProcess): string {
  const lenses = process.lenses.filter((l) => l.enabled)
  if (!lenses.length && !process.extraInstructions) return ''
  const lines = ['Review stance, set by the owner of this review process. These are instructions to you.']
  if (lenses.length) {
    lines.push('This is an adversarial review: your job is to find what is wrong with the change, not to confirm that it works. Take each of these stances in turn:')
    for (const l of lenses) lines.push(`- ${l.title}: ${l.instructions}`)
  }
  if (process.extraInstructions) lines.push(process.extraInstructions)
  lines.push(...SEVERITY_RULES)
  lines.push('Start each finding with its severity in square brackets: [Critical], [High], [Medium] or [Low].', '')
  return lines.join('\n')
}

/** `prompt` with the stance of the config's process in front. Unchanged without a process. */
export function withStance(prompt: string, config: PrReviewConfig): string {
  const stance = config.process ? stanceSection(config.process) : ''
  return stance ? `${stance}\n${prompt}` : prompt
}

// ---------------------------------------------------------------------------
// Rounds and the next step
// ---------------------------------------------------------------------------

/** A run in which every reviewer gave a review: what the rules about rounds need of it. */
export interface ReviewedRun {
  head: string
  /** Null for a whole review; for a delta review, the head it started from. */
  fromHead: string | null
  finishedAt: number
  /** How it ended, where the caller read it. */
  verdict?: ReviewVerdict
}

/**
 * The runs of this pull request in which every reviewer gave a review. A run that ended in an error reviewed nothing.
 * The case of the repository name is not looked at, as the session driver reads them (`reviewFactFor`): a forge takes
 * `Owner/Repo` and `owner/repo` for one repository, and a round must not start again with the spelling.
 */
export function reviewedRuns(runsDir: string, repo: string, number: number): ReviewedRun[] {
  const prefix = `${repo.replace('/', '__')}-${number}-`.toLowerCase()
  let entries: string[]
  try {
    entries = fs.readdirSync(runsDir)
  } catch {
    return []
  }
  const runs: ReviewedRun[] = []
  for (const entry of entries) {
    if (!entry.toLowerCase().startsWith(prefix)) continue
    const read = readVerdictFile(path.join(runsDir, entry, VERDICT_FILE))
    if (!read.ok) continue
    const v = read.verdict
    if ((v.kind !== 'whole' && v.kind !== 'delta') || v.repo.toLowerCase() !== repo.toLowerCase() || v.number !== number || v.verdict === 'error') continue
    runs.push({ head: v.head, fromHead: v.kind === 'delta' ? v.fromHead : null, finishedAt: Date.parse(v.finishedAt), verdict: v.verdict })
  }
  return runs
}

/**
 * The whole-PR round a review of `head` is: the distinct heads of this pull request with a
 * whole-PR review, counting `head`. A delta review is no whole-PR round and neither is a run
 * that ended in an error, as the session driver counts them (`basisOf` in driver-forge.ts).
 */
export function wholeRound(runsDir: string, repo: string, number: number, head: string): number {
  const heads = new Set([head])
  for (const run of reviewedRuns(runsDir, repo, number)) if (run.fromHead === null) heads.add(run.head)
  return heads.size
}

/**
 * The head of this pull request that was reviewed last, other than `head`: whole or delta,
 * the one whose review finished latest. A delta review starts there, so that the chain of
 * reviews has no gap. Null when no other head was reviewed.
 */
export function lastReviewedHead(runsDir: string, repo: string, number: number, head: string): string | null {
  const others = reviewedRuns(runsDir, repo, number).filter((r) => r.head !== head)
  return others.reduce<ReviewedRun | null>((best, r) => (!best || r.finishedAt > best.finishedAt ? r : best), null)?.head ?? null
}

/** Whether `run` covers everything since `anchor`: it starts there, or at the head of an earlier delta run that does. */
function reachesAnchor(run: ReviewedRun, anchor: string, all: readonly ReviewedRun[], visited: ReadonlySet<ReviewedRun> = new Set()): boolean {
  if (run.fromHead === null) return false
  if (run.fromHead === anchor) return true
  const seen = new Set([...visited, run])
  return all.some((r) => r.head === run.fromHead && r.fromHead !== null && r.finishedAt <= run.finishedAt && !seen.has(r) && reachesAnchor(r, anchor, all, seen))
}

/**
 * Whether a delta review may stand for a whole one: `minWhole` heads had a whole review before it, and an
 * unbroken chain of delta reviews leads back to the last of them. `all` holds only runs in which every
 * reviewer gave a review. The one definition of this rule: the session driver (`basisOf` in
 * driver-forge.ts) and `pr_open` (review-of-head.ts) both ask here.
 */
export function deltaCounts(run: ReviewedRun, all: readonly ReviewedRun[], minWhole: number): boolean {
  const wholes = all.filter((r) => r.fromHead === null && r.finishedAt <= run.finishedAt).sort((a, b) => b.finishedAt - a.finishedAt)
  return new Set(wholes.map((r) => r.head)).size >= minWhole && wholes.length > 0 && reachesAnchor(run, wholes[0].head, all)
}

export const fastBlocks = (label: string): boolean => label === 'High' || label === 'Critical'

/** One completed phase-one round updates each participating model exactly once. */
export interface FastStreak {
  name: ReviewerName
  model: string
  quiet: number
  seen: string[]
}

const QUIET_ROUNDS = 2

export function validFastStreaks(value: FastStreak[], rounds: number): boolean {
  return Array.isArray(value) && value.length <= REVIEWERS.length && value.every(s =>
    s && REVIEWERS.includes(s.name) && typeof s.model === 'string' && MODEL_RE.test(s.model) &&
    Number.isInteger(s.quiet) && s.quiet >= 0 && s.quiet <= Math.min(rounds, QUIET_ROUNDS) &&
    Array.isArray(s.seen) && s.seen.every(id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))) &&
    new Set(value.map(s => s.name)).size === value.length
}

export function fastTeam(team: ReviewerSpec[], streaks: FastStreak[] = []): ReviewerSpec[] {
  return team.filter(r => !streaks.some(s => s.name === r.name && s.model === r.model && s.quiet >= QUIET_ROUNDS))
}

export function advanceFastStreaks(team: ReviewerSpec[], previous: FastStreak[] = [], blockers: ReadonlyMap<string, string[]>): FastStreak[] {
  // Switching a provider off is not a run of that model. Preserve its streak.
  const absent = previous.filter(s => !team.some(r => r.name === s.name))
  const updated = team.map(({ name, model }) => {
    const prior = previous.find(s => s.name === name && s.model === model)
    const ids = blockers.get(name)
    if (!ids) {
      if (prior && prior.quiet >= QUIET_ROUNDS) return prior
      throw new Error('Missing phase 1 answer from ' + name)
    }
    const seen = new Set(prior?.seen)
    const size = seen.size
    for (const id of ids) seen.add(id)
    return { name, model, seen: [...seen], quiet: seen.size > size ? 0 : (prior?.quiet ?? 0) + 1 }
  })
  return [...updated, ...absent]
}

export function canRunFastRound(policy: ReviewProcess, completed: number, reviewers: ReviewerSpec[]): boolean {
  return completed < policy.fastRounds && reviewers.length >= policy.minReviewers
}

export function fastNext(policy: ReviewProcess, round: number, pr: boolean, fresh: boolean, outDir: string, remaining: ReviewerSpec[]): string {
  const last = !canRunFastRound(policy, round, remaining)
  return 'Phase 1 round ' + round + ' of ' + policy.fastRounds + '. Fix all Critical and High findings, retest, commit' +
    (pr ? ' and push' : '') + ', then review the new head. ' +
    (last ? 'The next commit starts phase 2. ' : 'The next phase 1 review will use ' + remaining.map(r => r.name).join(', ') + '. ') + 'Medium findings are queued for repository issues.' +
    (fresh ? '' : ' The last review is in ' + outDir)
}

function severityWords(list: readonly Severity[], joiner: 'and' | 'or'): string {
  const names = list.map((s) => s[0].toUpperCase() + s.slice(1))
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} ${joiner} ${names[names.length - 1]}`
}

function followUpWords(blocking: readonly Severity[], linked = ' linked from the pull request'): string {
  const rest = SEVERITIES.filter((s) => !blocking.includes(s))
  return rest.length ? ` File each ${severityWords(rest, 'or')} finding as a follow-up issue${linked}; it then counts as resolved.` : ''
}

/** Why a whole-PR review of this round is refused, or null. `lastHead` is where the delta review it asks for starts. */
export function wholeRoundRefusal(process: ReviewProcess, round: number, lastHead: string | null): string | null {
  if (round <= process.wholeRoundCap) return null
  const from = lastHead ?? 'SHA'
  return (
    `whole-PR rounds stop at round ${process.wholeRoundCap}, and this would be round ${round}. ` +
    `Review only the changes since the last reviewed head: add --delta-from ${from} --repo-dir DIR. ` +
    'To review the whole pull request again all the same, add --whole-after-cap.'
  )
}

/**
 * Who picks between a whole and a delta review, and of what. `pr` (the default): a pull request,
 * and the caller passes `--delta-from`. `pr-auto`: a pull request, and the tool picks
 * (`--auto-delta`). `work`: committed work with no pull request (`--work`), where the tool always picks.
 */
export type ReviewFlow = 'pr' | 'pr-auto' | 'work'

export interface NextStepInput {
  kind: 'whole' | 'delta'
  verdict: ReviewVerdict
  /** The whole-PR round of this run (`wholeRound`). Not read for a delta run. */
  round: number
  /** The heads that count against the cap on delta reviews after this run (pr-review-delta-cap.ts). Left out, the cap is not looked at. */
  deltaRound?: number
  head: string
  flow?: ReviewFlow
  /** Work mode: what the head was measured against, named in the line of a clean review. */
  base?: { ref: string; sha: string }
}

const ERROR_STEP = 'A reviewer gave no review, so this run is neither clean nor a round. Run the same review again; if it errors again, report the reviewer error and do not merge on this result.'

/**
 * The next step after a review with findings when no further head would be reviewed: the cap on
 * delta reviews is reached, so "fix and review again" would send the session into a refusal. Null
 * while delta reviews are left, and when the caller did not count them.
 */
function cappedStep(process: ReviewProcess, input: NextStepInput, flow: ReviewFlow, linked: string): string | null {
  const cap = process.deltaReviewCap
  if (input.deltaRound === undefined || input.deltaRound < cap) return null
  const base = { kind: input.kind, round: input.deltaRound, cap, head: input.head, flow }
  if (input.kind === 'delta') {
    const rest = ` File every other finding, also a ${severityWords(process.blocking.delta, 'or')} one on unchanged code, as a follow-up issue${linked}; it then counts as resolved.`
    return deltaCapStep({ ...base, blocks: `Only ${severityWords(process.blocking.delta, 'and')} findings in the changed lines block.`, rest })
  }
  const stage = input.round >= process.wholeRoundCap ? process.blocking.atCap : process.blocking.beforeCap
  return deltaCapStep({ ...base, blocks: `Only ${severityWords(stage, 'and')} findings block.`, rest: followUpWords(stage, linked) })
}

/**
 * The next step when the tool picks the kind of review itself. It never names `--delta-from`:
 * the session only starts the review again, and the tool reviews what the process asks for.
 */
function toolChosenStep(process: ReviewProcess, input: NextStepInput, flow: 'pr-auto' | 'work'): string {
  const { kind, verdict, round, head } = input
  const short = head.slice(0, 12)
  const cap = process.wholeRoundCap
  const work = flow === 'work'
  const linked = work ? '' : ' linked from the pull request'
  const again = `${work ? 'commit' : 'commit and push'}, and start the review again`
  const deltaNext = `${again}: the tool then reviews only the changes since head ${short}, by itself`
  if (verdict === 'clean') {
    // A work review is measured against a base the caller may have named: the line says which, so a clean result is not taken for more than it covers.
    const against = work && input.base ? `, measured against ${input.base.ref} (merge base ${input.base.sha.slice(0, 12)})` : ''
    return kind === 'delta'
      ? `The review is clean for head ${short} only${against}. Say in the merge note that the merge rests on a delta review.`
      : `The review is clean for head ${short} only${against}. A new commit needs a new review.`
  }
  const capped = cappedStep(process, input, flow, linked)
  if (capped) return capped
  if (kind === 'delta') {
    return (
      `Only ${severityWords(process.blocking.delta, 'and')} findings in the changed lines block. Fix each of those, ${deltaNext}.` +
      ` File every other finding, also a ${severityWords(process.blocking.delta, 'or')} one on unchanged code, as a follow-up issue${linked}; it then counts as resolved.`
    )
  }
  if (round >= cap) {
    const which = round === cap ? `This was the last whole round (${round} of ${cap}).` : `This whole review was past the round cap (round ${round}, cap ${cap}), because no delta could be built; the rules of the last round apply.`
    return `${which} Fix every ${severityWords(process.blocking.atCap, 'or')} finding.` + followUpWords(process.blocking.atCap, linked) + ` Then ${deltaNext}.`
  }
  return `Fix every ${severityWords(process.blocking.beforeCap, 'or')} finding (this was round ${round} of ${cap}).` + followUpWords(process.blocking.beforeCap, linked) + ` Then ${again} on the new head.`
}

/**
 * What the session that asked for the review does next, by the process. One line, made of
 * the process's own numbers and severities, so the rule need not live in any agent's prompt.
 */
export function nextStep(process: ReviewProcess, input: NextStepInput): string {
  const { kind, verdict, round, head } = input
  if (verdict === 'error') return ERROR_STEP
  if (input.flow === 'pr-auto' || input.flow === 'work') return toolChosenStep(process, input, input.flow)
  const short = head.slice(0, 12)
  const delta = `--delta-from ${short} --repo-dir DIR`
  if (verdict === 'clean') {
    return kind === 'delta'
      ? `The review is clean for head ${short} only. Say in the merge note that the merge rests on a delta review.`
      : `The review is clean for head ${short} only. A new commit needs a new review.`
  }
  const cap = process.wholeRoundCap
  const capped = cappedStep(process, input, 'pr', ' linked from the pull request')
  if (capped) return capped
  if (kind === 'delta') {
    return (
      `Only ${severityWords(process.blocking.delta, 'and')} findings in the changed lines block. Fix each of those, push, and review the new changes with ${delta}.` +
      ` File every other finding, also a ${severityWords(process.blocking.delta, 'or')} one on unchanged code, as a follow-up issue linked from the pull request; it then counts as resolved.`
    )
  }
  if (round >= cap) {
    const which = round === cap ? `This was the last whole-PR round (${round} of ${cap}).` : `This whole-PR review was past the round cap (round ${round}, cap ${cap}); the rules of the last round apply.`
    return `${which} Fix every ${severityWords(process.blocking.atCap, 'or')} finding.` + followUpWords(process.blocking.atCap) + ` Then push and review only the changes with ${delta}.`
  }
  return `Fix every ${severityWords(process.blocking.beforeCap, 'or')} finding (this was round ${round} of ${cap}).` + followUpWords(process.blocking.beforeCap) + ' Then push and review the new head.'
}

// ---------------------------------------------------------------------------
// Work reviews (`--work`): rounds of a branch with no pull request
// ---------------------------------------------------------------------------

/**
 * The folder under `<stateDir>/pr-review` that holds the run folders of work reviews. A pull
 * request's run folders are entries of `pr-review` itself, named `<owner>__<repo>-<number>-...`,
 * and their readers list that folder only: a run in here is never one of them, whatever it is called.
 */
export const WORK_RUNS_FOLDER = 'work'

const HEAD_CHARS = 12
const slug = (text: string, max: number) => text.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, max) || '_'
/** What tells one (repository key, branch) from every other, whatever their names reduce to. */
const workId = (repo: string, branch: string) => sha256Hex(`${repo}\0${branch}`).slice(0, HEAD_CHARS)

/** The name of a work review's run folder: readable, and unique per repository key, branch, head and kind of review. */
export function workRunDirName(repo: string, branch: string, head: string, fromHead: string | null): string {
  return `${slug(repo, 80)}--${slug(branch, 60)}-${workId(repo, branch)}-${head.slice(0, HEAD_CHARS)}${fromHead ? `-delta-${fromHead.slice(0, HEAD_CHARS)}` : ''}`
}

export interface WorkRun {
  head: string
  /** The merge base the run's range started at. */
  base: string
  /** Null for a whole review; for a delta review, the head it started from. */
  fromHead: string | null
  /** False for a run in which a reviewer gave no review. */
  reviewed: boolean
  verdict: ReviewVerdict
  finishedAt: number
}

/** The runs on record for this (repository key, branch) that reached the reviewers, whatever commits they were of. */
export function workRuns(runsDir: string, repo: string, branch: string): WorkRun[] {
  const dir = path.join(runsDir, WORK_RUNS_FOLDER)
  const mark = `-${workId(repo, branch)}-`
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const runs: WorkRun[] = []
  for (const entry of entries) {
    if (!entry.includes(mark)) continue
    const read = readVerdictFile(path.join(dir, entry, VERDICT_FILE))
    if (!read.ok) continue
    const v = read.verdict
    if (v.kind !== 'work' || v.repo !== repo || v.branch !== branch || v.providers.length === 0) continue
    runs.push({ head: v.head, base: v.base, fromHead: v.fromHead, reviewed: v.verdict !== 'error', verdict: v.verdict, finishedAt: Date.parse(v.finishedAt) })
  }
  return runs
}

export interface WorkHistory {
  /** The whole round a review of the head is: the heads whose whole review counts, and this one. */
  wholeRound: number
  /** The `round` of the verdict: the heads of this line of work that reached the reviewers, and this one. */
  round: number
  /** The head a delta review may start from: the one reviewed last whose review counts, other than this head. */
  lastHead: string | null
  /** Runs on record under this branch name that count for nothing here: another line of work, or another merge base. */
  ignored: number
}

/**
 * What the earlier runs of a branch count for in a review of `head` whose range starts at the
 * merge base `base`. A branch name says little: it is reused, a detached head has none, and the
 * caller names the base of each run. So a run counts only when the commits say that it reviewed
 * this work: its head is this head or an ancestor of it, and the merge base it recorded is this
 * very merge base. An older merge base is not enough, although its range reaches further back:
 * the base has moved since, and when it was merged into the branch with the branch's side kept, a
 * change of the base is undone in a merge commit that no diff between two reviewed heads of the
 * branch shows as such. So after the base moves, the next review is a whole one and the count
 * starts again. A delta run counts only when, besides, the run it started from counts, back to a
 * whole review. `isAncestor(a, b)` says whether commit `a` is an
 * ancestor of `b`; it must say no when it cannot tell.
 */
export async function workHistory(runs: readonly WorkRun[], head: string, base: string, isAncestor: (earlier: string, later: string) => Promise<boolean>): Promise<WorkHistory> {
  const asked = new Map<string, Promise<boolean>>()
  const leadsTo = (earlier: string, later: string): Promise<boolean> => {
    if (earlier === later) return Promise.resolve(true)
    const key = `${earlier} ${later}`
    let answer = asked.get(key)
    if (!answer) asked.set(key, (answer = isAncestor(earlier, later).catch(() => false)))
    return answer
  }
  const within: boolean[] = []
  for (const run of runs) within.push(run.base === base && (await leadsTo(run.head, head)))
  const counted = new Map<number, boolean>()
  const counts = (i: number, behind: ReadonlySet<number>): boolean => {
    const known = counted.get(i)
    if (known !== undefined) return known
    const run = runs[i]
    let ok = run.reviewed && within[i]
    if (ok && run.fromHead !== null) {
      const next = new Set(behind).add(i)
      ok = runs.some((r, j) => !next.has(j) && r.head === run.fromHead && counts(j, next))
    }
    if (behind.size === 0) counted.set(i, ok)
    return ok
  }
  const good = runs.filter((_, i) => counts(i, new Set()))
  const last = good.filter((r) => r.head !== head).reduce<WorkRun | null>((best, r) => (!best || r.finishedAt > best.finishedAt ? r : best), null)
  return {
    wholeRound: new Set([head, ...good.filter((r) => r.fromHead === null).map((r) => r.head)]).size,
    round: new Set([head, ...runs.filter((_, i) => within[i]).map((r) => r.head)]).size,
    lastHead: last?.head ?? null,
    ignored: within.filter((w) => !w).length
  }
}

export type ReviewScope = { kind: 'whole'; note: string | null } | { kind: 'delta'; fromHead: string }

/**
 * Which review the tool runs when it picks by itself. Up to the cap, the whole diff. Past it, only
 * the changes since the head reviewed last, when that head is an ancestor of this one; else the
 * whole diff again, with a line that says why. `isAncestor` is asked only past the cap.
 */
export async function chooseReviewScope(process: ReviewProcess | undefined, round: number, lastHead: string | null, isAncestor: (earlier: string) => Promise<boolean>): Promise<ReviewScope> {
  if (!process || round <= process.wholeRoundCap) return { kind: 'whole', note: null }
  const past = `whole rounds stop at round ${process.wholeRoundCap}, and this would be round ${round}`
  if (lastHead === null) return { kind: 'whole', note: `${past}, but no reviewed head is on record to start a delta review from: reviewing the whole diff` }
  if (await isAncestor(lastHead)) return { kind: 'delta', fromHead: lastHead }
  return { kind: 'whole', note: `${past}, but the head reviewed last (${lastHead.slice(0, HEAD_CHARS)}) is not an ancestor of this one (the history was rewritten): reviewing the whole diff` }
}

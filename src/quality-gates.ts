/**
 * Quality gates of the session driver: the project rules file and the gate plan for one tip
 * (docs/session-driver.md section 5).
 *
 * Pure: text and receipts in, a plan or a view out. `driver-gate-runner.ts` runs the gates.
 * Everything here fails closed. A rules file with any problem yields no rules at all, a gate
 * without a receipt for the exact tip and command is due, and nothing is planned while the owner
 * has not approved the file.
 */
import { createHash } from 'node:crypto'
import type { CriterionKind, DriverGateProjectView, DriverGatesView, DriverPolicyConfig, GateDef, GateKind, GateReceipt, GatesFact, ProjectPolicy } from './driver-types'
import { DIFF_GUARDS_VERSION } from './diff-guards'
import { commandHash } from './pr-lifecycle-test'
import { clashingNames, findProjectName, isWritableName, writableName } from './project-name'
import { prerequisiteProblems } from './work-item'

export const POLICY_SCHEMA = 1
/** The command name of the gate the driver runs in-process (`diff-guards.ts`). */
export const DIFF_GUARDS_COMMAND = 'mentat:diff-guards'
export const DEFAULT_GATE_TIMEOUT_SECONDS = 900
export const MAX_GATE_TIMEOUT_SECONDS = 4 * 3600
/**
 * A record holds at most 500 receipts (`driver-store.ts`) and keeps those of two tips, so 20 gates
 * leave room for the receipts of twelve versions of every command.
 */
export const MAX_GATES_PER_PROJECT = 20
/** A gate that could not be started says nothing about the commit, so it is run again after this time. */
export const BROKEN_GATE_RETRY_MS = 30 * 60_000
export const MAX_POLICY_FILES = 20
export const MAX_POLICY_PATH_CHARS = 200

// Records, so the type-checker fails when a kind is added to the contract and not here.
const GATE_KIND_SET: Record<GateKind, true> = {
  format: true,
  lint: true,
  typecheck: true,
  'static-analysis': true,
  security: true,
  test: true,
  build: true,
  guard: true,
  custom: true
}
const CRITERION_KIND_SET: Record<CriterionKind, true> = {
  committed: true,
  pushed: true,
  'gates-pass': true,
  'pr-open': true,
  'ci-green': true,
  'review-clean': true,
  'pr-merged': true,
  'merged-to-base': true,
  'file-exists': true,
  'owner-accepted': true
}
export const GATE_KINDS: readonly GateKind[] = Object.keys(GATE_KIND_SET) as GateKind[]

const FILE_KEYS = ['schema', 'projects']
const PROJECT_KEYS = ['base', 'criteria', 'files', 'gatesWaived', 'repo', 'host', 'gates']
const GATE_KEYS = ['id', 'kind', 'argv', 'cwd', 'timeoutSeconds', 'required']
const GATE_ID_RE = /^[A-Za-z0-9._-]{1,40}$/
/** Control, format, private-use and unassigned characters: the owner cannot see them. */
const INVISIBLE_RE = /[\p{C}\p{Zl}\p{Zp}]/u
const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const HOST_RE = /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::(\d{1,5}))?$/
const MAX_PORT = 65_535

// ---------------------------------------------------------------------------
// The rules file
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>
type Report = (problem: string) => void

const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

function reportUnknownKeys(value: JsonObject, known: readonly string[], report: Report): void {
  for (const key of Object.keys(value)) if (!known.includes(key)) report(`unknown key ${JSON.stringify(key)}`)
}

/** True for the gate the driver runs in-process: its whole command is the reserved name. */
export function isDiffGuardsGate(gate: Pick<GateDef, 'argv'>): boolean {
  return gate.argv.length === 1 && gate.argv[0] === DIFF_GUARDS_COMMAND
}

function readArgv(value: unknown, report: Report): string[] {
  const valid = Array.isArray(value) && value.length > 0 && value.every((a) => typeof a === 'string' && !a.includes('\0')) && value[0] !== ''
  if (valid) return [...(value as string[])]
  report('argv must be a list of strings without NUL, starting with the command')
  return []
}

/** A path that stays below the folder it is relative to, on every system. */
function isRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    !value.includes('\\') &&
    !value.startsWith('/') &&
    !/^[A-Za-z]:/.test(value) &&
    !value.split('/').includes('..') &&
    !INVISIBLE_RE.test(value)
  )
}

function readCwd(value: unknown, report: Report): string {
  if (value === undefined) return '.'
  if (isRelativePath(value)) return value
  report('cwd must be a folder relative to the worktree, with forward slashes and without ".."')
  return '.'
}

function readTimeout(value: unknown, report: Report): number {
  if (value === undefined) return DEFAULT_GATE_TIMEOUT_SECONDS
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_GATE_TIMEOUT_SECONDS) return value
  report(`timeoutSeconds must be a whole number from 1 to ${MAX_GATE_TIMEOUT_SECONDS}`)
  return DEFAULT_GATE_TIMEOUT_SECONDS
}

function readGate(value: unknown, index: number, reportProject: Report): GateDef | null {
  if (!isObject(value)) {
    reportProject(`gate ${index + 1}: must be an object`)
    return null
  }
  const { id, kind, required } = value
  const name = typeof id === 'string' ? `gate ${JSON.stringify(id)}` : `gate ${index + 1}`
  const report: Report = (problem) => reportProject(`${name}: ${problem}`)
  reportUnknownKeys(value, GATE_KEYS, report)
  const idOk = typeof id === 'string' && GATE_ID_RE.test(id)
  if (!idOk) report('id must be 1 to 40 letters, digits, "-", "_" or "."')
  const kindOk = typeof kind === 'string' && Object.hasOwn(GATE_KIND_SET, kind)
  if (!kindOk) report(`kind must be one of ${GATE_KINDS.join(', ')}`)
  if (required !== undefined && typeof required !== 'boolean') report('required must be true or false')
  const argv = readArgv(value.argv, report)
  const cwd = readCwd(value.cwd, report)
  const timeoutSeconds = readTimeout(value.timeoutSeconds, report)
  if (argv[0] === DIFF_GUARDS_COMMAND) {
    if (argv.length > 1) report(`${DIFF_GUARDS_COMMAND} takes no arguments`)
    if (kindOk && kind !== 'guard') report(`${DIFF_GUARDS_COMMAND} must have kind "guard"`)
  }
  return idOk && kindOk ? { id, kind: kind as GateKind, argv, cwd, timeoutSeconds, required: required !== false } : null
}

function readGates(value: unknown, report: Report): GateDef[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    report('gates must be a list')
    return []
  }
  if (value.length > MAX_GATES_PER_PROJECT) report(`a project may have at most ${MAX_GATES_PER_PROJECT} gates, this one has ${value.length}`)
  const gates = value.map((g: unknown, i) => readGate(g, i, report)).filter((g): g is GateDef => g !== null)
  // Compared without case, because the ID names the log file and some file systems ignore case.
  const seen = new Set<string>()
  for (const { id } of gates) {
    if (seen.has(id.toLowerCase())) report(`gate ${JSON.stringify(id)}: the id is used more than once (case is ignored)`)
    seen.add(id.toLowerCase())
  }
  return gates
}

/** An empty list is a problem: work with no criteria would count as finished at once. */
function readCriteria(value: unknown, report: Report): CriterionKind[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    report('criteria must be a list with at least one criterion')
    return undefined
  }
  const isKnown = (c: unknown): c is CriterionKind => typeof c === 'string' && Object.hasOwn(CRITERION_KIND_SET, c)
  for (const c of value as unknown[]) if (!isKnown(c)) report(`unknown criterion ${JSON.stringify(c)}`)
  return (value as unknown[]).filter(isKnown)
}

/** A path that names a file: no empty or `.` part, so one file has one spelling. */
const isFilePath = (value: unknown): value is string =>
  isRelativePath(value) && value.length <= MAX_POLICY_PATH_CHARS && !value.split('/').some((part) => part === '' || part === '.')

function readFiles(value: unknown, report: Report): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    report('files must be a list with at least one path')
    return undefined
  }
  if (value.length > MAX_POLICY_FILES) report(`files may list at most ${MAX_POLICY_FILES} paths, this one lists ${value.length}`)
  for (const file of value as unknown[]) {
    if (!isFilePath(file)) report(`files: ${JSON.stringify(file)} must be a file relative to the worktree, with forward slashes, without "." or ".." parts, at most ${MAX_POLICY_PATH_CHARS} characters`)
  }
  return (value as unknown[]).filter(isFilePath)
}

function readWaiver(value: unknown, report: Report): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  report('gatesWaived must be true or false')
  return undefined
}

/** Rules that are valid one by one and cannot hold together: something nothing waits for, or a wait for what cannot come. */
function reportContradictions({ criteria, files, gatesWaived, gates }: ProjectPolicy, report: Report): void {
  const hasRequired = gates.some((g) => g.required)
  const waitsForGates = criteria?.includes('gates-pass') ?? false
  const waitsForFiles = criteria?.includes('file-exists') ?? false
  if (criteria && hasRequired && !waitsForGates && !gatesWaived) {
    report('it has required gates, but its criteria leave out "gates-pass"; add it, or set "gatesWaived": true to leave it out on purpose')
  }
  if (waitsForGates && !hasRequired) report('its criteria name "gates-pass", but it has no required gate')
  if (waitsForFiles && !files) report('its criteria name "file-exists", but "files" lists no path')
  if (files && !waitsForFiles) report('it lists files, but its criteria do not name "file-exists"')
}

/**
 * What follows the remote's or the worktree's current branch: a pull request against it would be one
 * against a branch called `HEAD`. In lower case: where file names ignore case, git finds `HEAD` under `head` too.
 */
const NO_BRANCH: readonly string[] = ['head', 'origin/head', '@', 'origin/@']

function readBase(value: unknown, report: Report): string {
  if (value === undefined) return ''
  if (typeof value === 'string' && NO_BRANCH.includes(value.toLowerCase())) {
    report('base must be the name of a branch, not HEAD; name the branch, or leave the base out for the default branch')
    return ''
  }
  if (typeof value === 'string' && !value.startsWith('-') && !/\s/.test(value) && !INVISIBLE_RE.test(value)) return value
  report('base must be a branch name')
  return ''
}

function readRepo(value: unknown, report: Report): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string' && REPO_RE.test(value) && !value.split('/').some((part) => part === '.' || part === '..')) return value
  report('repo must be "owner/name"')
  return undefined
}

function readHost(value: unknown, report: Report): string | undefined {
  if (value === undefined) return undefined
  const host = typeof value === 'string' ? value.toLowerCase() : ''
  const match = HOST_RE.exec(host)
  if (match && (match[1] === undefined || (Number(match[1]) >= 1 && Number(match[1]) <= MAX_PORT))) return host
  report('host must be a host name; a ":port" after it is allowed and not compared')
  return undefined
}

function readProject(slug: string, value: unknown, reportFile: Report, reportGap: Report): ProjectPolicy {
  let sound = true
  const report: Report = (problem) => {
    sound = false
    reportFile(`project ${JSON.stringify(slug)}: ${problem}`)
  }
  if (!isWritableName(slug)) {
    const accepted = writableName(slug)
    report(`the slug must be 1 to 80 lower-case letters, digits, ".", "_" or "-", with a letter or digit among them${accepted ? `; write ${JSON.stringify(accepted)}` : ''}`)
  }
  if (!isObject(value)) {
    report('must be an object')
    return { base: '', gates: [] }
  }
  reportUnknownKeys(value, PROJECT_KEYS, report)
  const criteria = readCriteria(value.criteria, report)
  const files = readFiles(value.files, report)
  const gatesWaived = readWaiver(value.gatesWaived, report)
  const repo = readRepo(value.repo, report)
  const host = readHost(value.host, report)
  const policy: ProjectPolicy = {
    base: readBase(value.base, report),
    ...(criteria ? { criteria } : {}),
    ...(files ? { files } : {}),
    ...(gatesWaived === undefined ? {} : { gatesWaived }),
    ...(repo ? { repo } : {}),
    ...(host ? { host } : {}),
    gates: readGates(value.gates, report)
  }
  // Only once every part was read: a part that was dropped would look like one that is missing.
  if (sound) reportContradictions(policy, report)
  for (const gap of prerequisiteProblems(criteria ?? [])) reportGap(`project ${JSON.stringify(slug)}: ${gap}`)
  return policy
}

function parseJson(text: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(text) as unknown }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

interface ParsedPolicy {
  config: DriverPolicyConfig
  problems: string[]
}

/**
 * Read rules the owner has approved. `gaps` are the criteria that others need and the rules leave out
 * (`prerequisiteProblems`): `defaultWorkCriteria` adds them, so they do not make approved rules
 * useless. Any other problem yields an empty config, as in `parsePolicy`.
 */
export function parseApprovedPolicy(text: string): ParsedPolicy & { gaps: string[] } {
  const reject = (...problems: string[]): ParsedPolicy & { gaps: string[] } => ({ config: { projects: {} }, problems, gaps: [] })
  // One byte order mark, as some Windows tools write, is no part of the rules. The hash covers it.
  const parsed = parseJson(text.replace(/^\uFEFF/, ''))
  if ('error' in parsed) return reject(`not valid JSON: ${parsed.error}`)
  const root = parsed.value
  if (!isObject(root)) return reject('the file must hold a JSON object')
  if (root.schema !== POLICY_SCHEMA) return reject(`schema must be ${POLICY_SCHEMA}`)

  const problems: string[] = []
  const gaps: string[] = []
  const report: Report = (problem) => void problems.push(problem)
  const reportGap: Report = (gap) => void gaps.push(gap)
  reportUnknownKeys(root, FILE_KEYS, report)
  if (!isObject(root.projects)) return reject(...problems, 'projects must be an object')
  const projects = Object.fromEntries(Object.entries(root.projects).map(([slug, value]) => [slug, readProject(slug, value, report, reportGap)]))
  for (const names of clashingNames(Object.keys(projects))) report(`projects ${names.map((n) => JSON.stringify(n)).join(' and ')}: these names stand for the same project; keep one of them`)
  return problems.length > 0 ? reject(...problems) : { config: { projects }, problems, gaps }
}

/**
 * Read the project rules file. Never throws. Every departure from the schema is a problem that
 * names the project and gate, and a file with any problem yields an empty config, so a half-valid
 * file never runs anything.
 */
export function parsePolicy(text: string): ParsedPolicy {
  const { config, problems, gaps } = parseApprovedPolicy(text)
  return gaps.length > 0 ? { config: { projects: {} }, problems: gaps } : { config, problems }
}

/** The rules of one project under any spelling of its name, or null. Only the file's own entries count, so a name such as `constructor` finds nothing by accident. */
export function projectPolicy(config: DriverPolicyConfig, project: string): ProjectPolicy | null {
  const name = findProjectName(Object.keys(config.projects), project)
  return name === undefined ? null : config.projects[name]
}

export function policySha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

// ---------------------------------------------------------------------------
// The plan for one tip
// ---------------------------------------------------------------------------

/** What a result of the built-in diff guards rests on besides the merge base. */
export interface GuardsContext {
  /** Every approved gate of the project: the guards report a change to what these run. */
  projectGates?: readonly GateDef[]
  guardsVersion?: number
}

/** What the guards know the project's gates by, in one order. The guards themselves run no file. */
const gatesInOneSpelling = (gates: readonly GateDef[]): unknown[] =>
  gates.filter((g) => !isDiffGuardsGate(g)).map(({ id, argv, cwd }) => [id, argv, cwd]).sort(([a], [b]) => (String(a) < String(b) ? -1 : 1))

/**
 * The command's hash with its folder, so moving a gate to another folder voids its receipts. The
 * built-in diff guards read a diff, not only the tip, so theirs also covers the merge base, the
 * version of the guards and the project's gates; every other gate ignores these.
 */
export function gateCommandHash(gate: GateDef, mergeBase?: string | null, { projectGates = [], guardsVersion = DIFF_GUARDS_VERSION }: GuardsContext = {}): string {
  const guarded = isDiffGuardsGate(gate) ? { guards: guardsVersion, mergeBase: mergeBase || null, gates: gatesInOneSpelling(projectGates) } : {}
  return createHash('sha256')
    .update(JSON.stringify({ command: commandHash(gate.argv), cwd: gate.cwd, ...guarded }))
    .digest('hex')
}

/** Which of lint, test and a static check (typecheck or static-analysis) the project lacks. */
export function missingGateKinds(policy: ProjectPolicy): GateKind[] {
  const has = (...kinds: GateKind[]): boolean => policy.gates.some((g) => kinds.includes(g.kind))
  const missing: GateKind[] = []
  if (!has('lint')) missing.push('lint')
  if (!has('test')) missing.push('test')
  if (!has('typecheck', 'static-analysis')) missing.push('static-analysis')
  return missing
}

/** What a receipt is held against besides the gate and the tip. */
export interface ReceiptContext {
  /** The merge base of the tip now. Without one no receipt of the diff guards counts. */
  mergeBase?: string | null
  /** The time now, ms since the epoch, for the retry of gates that could not be run. Absent: none is retried. */
  now?: number
}

/** The gate could not be run at all, and its wait before the next attempt is over. */
const isRetryDue = (r: GateReceipt, now: number | undefined): boolean =>
  !r.passed && r.exit === null && !r.timedOut && now !== undefined && now - r.at >= BROKEN_GATE_RETRY_MS

/** A receipt that says `passed` and gives a result that is not a pass. It proves nothing either way. */
const contradictsItself = (r: GateReceipt): boolean => r.passed && (r.exit !== 0 || r.timedOut)

/**
 * The newest receipt of a gate for this tip and its current command, or undefined when there is none
 * or it cannot be used; an older one is not taken in its place. On a tie the later entry wins.
 */
function newestReceipt(gate: GateDef, projectGates: readonly GateDef[], tip: string, receipts: readonly GateReceipt[], { mergeBase }: ReceiptContext): GateReceipt | undefined {
  const isGuards = isDiffGuardsGate(gate)
  if (isGuards && !mergeBase) return undefined
  const hash = gateCommandHash(gate, mergeBase, { projectGates })
  const newest = receipts
    .filter((r) => r.gateId === gate.id && r.tip === tip && r.commandHash === hash && (!isGuards || r.mergeBase === mergeBase))
    .reduce<GateReceipt | undefined>((last, r) => (last && last.at > r.at ? last : r), undefined)
  return newest && !contradictsItself(newest) ? newest : undefined
}

export interface GatePlanInput extends ReceiptContext {
  policy: ProjectPolicy | null
  approved: boolean
  tip: string
  receipts: readonly GateReceipt[]
  running: boolean
}

/** Whether the gate is to be run on this tip: it has no usable receipt, or it could not be run and has waited. */
const isDue = (receipt: GateReceipt | undefined, now: number | undefined): boolean => !receipt || isRetryDue(receipt, now)

/**
 * What the gates say about one tip. `configured` means the project has a required gate. While the
 * rules are not approved nothing is due or failing; the caller treats `gates-pass` as unknown.
 * Pass every receipt and `now`: which gates that could not be run are due again is decided here.
 */
export function planGates(input: GatePlanInput): GatesFact {
  const { approved, tip, running, now } = input
  const gates = input.policy?.gates ?? []
  const base: GatesFact = { configured: gates.some((g) => g.required), approved, tip, due: [], failing: [], advisoryFailing: [], running }
  if (!approved) return base
  const results = gates.map((gate) => ({ gate, receipt: newestReceipt(gate, gates, tip, input.receipts, input) }))
  const required = results.filter(({ gate }) => gate.required)
  const retryDue = required.flatMap(({ gate, receipt }) => (receipt && isRetryDue(receipt, now) ? [gate.id] : []))
  const noMergeBase = input.mergeBase ? [] : gates.filter((g) => g.required && isDiffGuardsGate(g)).map((g) => g.id)
  return {
    ...base,
    ...(retryDue.length > 0 ? { retryDue } : {}),
    ...(noMergeBase.length > 0 ? { noMergeBase } : {}),
    due: required.filter(({ receipt }) => isDue(receipt, now)).map(({ gate }) => gate.id),
    failing: required.flatMap(({ gate, receipt }) =>
      receipt && !receipt.passed && !isRetryDue(receipt, now)
        ? [{ id: gate.id, kind: gate.kind, exit: receipt.exit, timedOut: receipt.timedOut, logTail: receipt.logTail }]
        : []
    ),
    advisoryFailing: results.filter(({ gate, receipt }) => !gate.required && receipt && !receipt.passed).map(({ gate }) => gate.id)
  }
}

/** Gates that `gates-pass` does not need and that have no receipt for the tip: the advisory ones, and the required ones of a project that waived them. */
export function dueAdvisoryGates(policy: ProjectPolicy | null, tip: string, receipts: readonly GateReceipt[], context: ReceiptContext = {}): string[] {
  const gates = policy?.gates ?? []
  return gates.filter((g) => (!g.required || policy?.gatesWaived === true) && isDue(newestReceipt(g, gates, tip, receipts, context), context.now)).map((g) => g.id)
}

/** `dueAdvisoryGates` that a run can settle now: a diff guard needs a merge base. */
export function runnableAdvisoryGates(policy: ProjectPolicy | null, tip: string, receipts: readonly GateReceipt[], context: ReceiptContext): string[] {
  const guards = new Set((policy?.gates ?? []).filter(isDiffGuardsGate).map((g) => g.id))
  return dueAdvisoryGates(policy, tip, receipts, context).filter((id) => context.mergeBase || !guards.has(id))
}

// ---------------------------------------------------------------------------
// The panel's view
// ---------------------------------------------------------------------------

/** Quote text, with every UTF-16 unit outside printable ASCII as an escape. */
const quote = (text: string): string => JSON.stringify(text).replace(/[^\x20-\x7e]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * Text as the owner reads it before approving. Outside printable ASCII there are blanks, characters
 * that draw nothing and letters that look like others, so text with any of them is shown escaped.
 */
const displayText = (text: string): string => (/[^\x20-\x7e]/.test(text) ? quote(text) : text)

/** One argument of a command: also quoted when it is not one plain word. */
const displayArg = (arg: string): string => (arg === '' || /[\s"'`]/.test(arg) ? quote(arg) : displayText(arg))

/** The pinned host as the owner reads it before approving. */
const displayHost = (host: string): string => host.replace(/:(\d+)$/, ' (its port $1 is not compared)')

function projectView(project: string, policy: ProjectPolicy): DriverGateProjectView {
  return {
    project,
    base: displayText(policy.base),
    ...(policy.repo ? { repo: policy.repo } : {}),
    ...(policy.host ? { host: displayHost(policy.host) } : {}),
    ...(policy.criteria ? { criteria: policy.criteria } : {}),
    ...(policy.files ? { files: policy.files.map(displayArg) } : {}),
    ...(policy.gatesWaived ? { gatesWaived: true } : {}),
    gates: policy.gates.map(({ id, kind, argv, cwd, timeoutSeconds, required }) => ({ id, kind, command: argv.map(displayArg).join(' '), cwd: displayText(cwd), timeoutSeconds, required })),
    missingKinds: missingGateKinds(policy)
  }
}

/** The projects of a set of rules for the panel. */
export const projectViews = (config: DriverPolicyConfig): DriverGateProjectView[] => Object.entries(config.projects).map(([slug, policy]) => projectView(slug, policy))

/** The rules file for the panel. `text` is null when the file does not exist, which is not a problem. */
export function gatesView(input: { file: string; text: string | null; approvedSha256: string }): DriverGatesView {
  const { file, text, approvedSha256 } = input
  if (text === null) return { file, found: false, sha256: '', approved: false, problems: [], projects: [] }
  const { config, problems } = parsePolicy(text)
  const sha256 = policySha256(text)
  return {
    file,
    found: true,
    sha256,
    approved: problems.length === 0 && sha256 === approvedSha256,
    problems,
    projects: projectViews(config)
  }
}

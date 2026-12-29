/**
 * Ask policy: fewer questions to the owner, with no new authority.
 *
 * Three inputs go into every supervisor check:
 * - earlier answers: ledger answers to other items that name the same PR or
 *   ticket as an item about to be asked (a likely re-ask);
 * - standing defaults: owner-written, per-project rules for routine choices,
 *   read from `<defaults dir>/<project>.json`. A default that reads as a grant
 *   of reserved authority (merge, deploy, spend, credentials, deletion, ...) is
 *   refused and reported, never applied;
 * - ask batches: non-urgent questions wait for the next batch slot inside a
 *   local-time window (by default hourly, 07:30 to 22:30); urgent ones do not wait.
 *
 * Nothing here decides anything. It finds facts and states rules; the
 * supervisor still has to stay inside the authority the owner granted.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DecisionDraft, LedgerEvent } from './protocol'

/** Marker that tells the check the prompt already carries the ask policy. */
export const ASK_POLICY_MARKER = 'Asking the owner (Mentat ask policy)'

export function askPolicyInstructions(defaultsDir: string): string {
  return `${ASK_POLICY_MARKER}: these rules exist to ask the owner less. They never widen what you may do: anything the guardrails reserve for the owner (approving or merging outside a rule the owner wrote, deploying, spending, credentials, permissions, deleting or closing anything, destructive or production changes) still needs the owner's explicit answer.
- A brief is a question. Mentat hands out every open item in the decisions file that has a complete brief, so do the lookup and apply the standing defaults before you write one, and record the answer for an item that turns out to be settled.
- Look up before you ask. Search the whole decision ledger and every project's briefs for the item's ID and for each PR, branch, commit and ticket the question names, including answers given in other sessions. If the owner already answered it, act on that answer after re-checking live state, and do not ask again. If a question on the same item is still open, add to it instead of opening another. Re-ask only when a fact the answer rested on has changed: say what changed and use a new ID (<ID>-R2).
- Read the standing defaults. Each project may have owner-written defaults in ${defaultsDir}/<project>.json; Mentat lists them, and any it refused, in each check. A default settles routine choices of the kind it describes and nothing else. Never write or edit a standing default yourself: propose one in a brief and let the owner add it.
- Decide and report. When an existing rule, an earlier answer or a standing default settles the choice, or the only sensible option is to wait or do nothing, do not ask: act within that authority, name the rule or answer you relied on in the ledger detail and in your report, and move on.
- You never ask. Never put a question to the owner in your own session by any means: no question tool, no prompt left waiting in your terminal, no message of yours that waits for the owner's reply. Every question is asked by another session, and each item by one session only:
  - A question about one task is asked by the session working on that task. Mail that session the item's ID, the path of its brief, the options and your recommendation, and tell it to ask the owner there and mail you the owner's answer in the owner's words under that ID.
  - A question that spans tasks or projects, or whose session is gone, is asked by a new session started in your own project and worktree, never in another one. Mentat gives the command in each check. Give it the same material and the same instruction, and put all such questions of one batch into one new session.
  - A question another session wants answered stays with that session: it asks the owner itself, at the time the ask digest allows, and reports the answer to you. Record each answer in the ledger when the asking session reports it.
- Batch the rest. Follow the ask-digest line Mentat adds to each check. While no batch is due, record the blocker and write the brief as usual but hand no question out. When a batch is due, hand out every open question, each labelled with its ID, with reminders whose date has come: one message per task session carrying all of its questions, and one new session for all the cross-task ones. When Mentat's note in a check says it hands the batch out itself, leave those questions to it and hand out only what it does not cover. Outside the batch window nothing non-urgent is handed out; it waits for the first batch of the next window. Hand one out at once, at any hour and inside or outside the window, only for an urgent item: a security exposure, a risk of data loss, a live outage, or a deadline today.
- Recommend what the owner is likely to choose. For hardening or safety scope, lead with the thorough option. When the only cost of fixing a reviewer's finding is another review round, fix it instead of asking whether to decline it.`
}

/** One owner-written standing default for a project. */
export interface StandingDefault {
  id: string
  rule: string
  /** When the owner decided it (ISO 8601), when given. */
  since?: string
  /** Where the owner decided it (ledger id, message id, document), when given. */
  source?: string
}

export interface RefusedDefault {
  id: string
  reason: string
}

export interface StandingDefaultsRead {
  defaults: StandingDefault[]
  refused: RefusedDefault[]
  error?: string
}

const DEFAULT_ID_RE = /^[A-Za-z0-9_.-]{1,60}$/
const MAX_RULE_CHARS = 300
const MAX_DEFAULTS_PER_PROJECT = 50
const PROJECT_SLUG_RE = /^[a-z0-9-]+$/

/**
 * Words that mark a reserved kind of authority. A standing default containing
 * one is refused: such authority is granted in the owner's own rules, not in a
 * file any agent on the machine can write. Deliberately broad; a refused
 * default costs one question, a wrongly accepted one costs a grant.
 */
// Long stems match anywhere in a word (automerge, redeploy, reauthorize); short words need word boundaries.
const RESERVED_STEM_RE =
  /\w*(?:merg|approv|deploy|releas|publish|spend|purchas|budget|credential|secret|token|password|passphrase|rotat|permission|grant|authori[sz]|whitelist|allowlist|admin|sudo|delet|remov|clos|destroy|purg|prun|wip(?:e|ing)|forc|reset|rewrit|overwrit|restart|reboot|shutdown|revok|terminat|uninstall|disabl|migrat|production)\w*/i
const RESERVED_WORD_RE = /\b(?:pay\w*|buy\w*|costs?|access|root|drop\w*|kill\w*|apply\w*|tags?|tagging|prod|land\w*|ship\w*|push\w*|main|master|trunk)\b/i

export function reservedTerm(rule: string): string | null {
  const stem = RESERVED_STEM_RE.exec(rule)
  const word = RESERVED_WORD_RE.exec(rule)
  const m = stem && word ? (stem.index <= word.index ? stem : word) : stem || word
  return m ? m[0] : null
}

export function standingDefaultsPath(defaultsDir: string, project: string): string {
  return path.join(defaultsDir, `${project}.json`)
}

function optionalString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined
}

/** Validate one raw entry: a default, or the reason it was refused. */
export function checkStandingDefault(raw: unknown, index: number): StandingDefault | RefusedDefault {
  const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const id = typeof entry.id === 'string' && DEFAULT_ID_RE.test(entry.id) ? entry.id : `#${index + 1}`
  if (id.startsWith('#')) return { id, reason: 'missing or invalid "id"' }
  const rule = typeof entry.rule === 'string' ? entry.rule.trim() : ''
  if (!rule) return { id, reason: 'missing "rule"' }
  if (rule.length > MAX_RULE_CHARS) return { id, reason: `"rule" is longer than ${MAX_RULE_CHARS} characters` }
  const term = reservedTerm(rule)
  if (term) {
    return { id, reason: `mentions "${term}", a reserved kind of authority; grant it in the owner's own rules instead` }
  }
  const since = optionalString(entry.since)
  const source = optionalString(entry.source)
  return { id, rule, ...(since ? { since } : {}), ...(source ? { source } : {}) }
}

/** Read a project's standing defaults. A missing file is no defaults, not an error. */
export function readStandingDefaults(defaultsDir: string, project: string): StandingDefaultsRead {
  if (!PROJECT_SLUG_RE.test(project)) return { defaults: [], refused: [], error: `invalid project name "${project}"` }
  const file = standingDefaultsPath(defaultsDir, project)
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { defaults: [], refused: [] }
    return { defaults: [], refused: [], error: `${file}: ${err instanceof Error ? err.message : String(err)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (err: unknown) {
    return { defaults: [], refused: [], error: `${file}: not valid JSON (${err instanceof Error ? err.message : String(err)})` }
  }
  if (!Array.isArray(parsed)) return { defaults: [], refused: [], error: `${file}: expected a JSON array` }
  const defaults: StandingDefault[] = []
  const refused: RefusedDefault[] = []
  const seen = new Set<string>()
  parsed.slice(0, MAX_DEFAULTS_PER_PROJECT).forEach((raw, i) => {
    const checked = checkStandingDefault(raw, i)
    if ('reason' in checked) {
      refused.push(checked)
    } else if (seen.has(checked.id)) {
      refused.push({ id: checked.id, reason: 'duplicate "id"' })
    } else {
      seen.add(checked.id)
      defaults.push(checked)
    }
  })
  if (parsed.length > MAX_DEFAULTS_PER_PROJECT) {
    refused.push({ id: `#${MAX_DEFAULTS_PER_PROJECT + 1}+`, reason: `only the first ${MAX_DEFAULTS_PER_PROJECT} entries are read` })
  }
  return { defaults, refused }
}

const PR_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[#!](\d+)\b/g
const PR_URL_RE = /https:\/\/[^\s/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pulls?|merge_requests|-\/merge_requests)\/(\d+)\b/g
const OP_RE = /\b(?:OP|WP)[ #:-]?(\d+)\b/g
// A tracker key that is not the stem of a longer item id (ABC-12 yes, ABC-12-B1 no).
const TRACKER_RE = /\b([A-Z][A-Z0-9]+-\d+)\b(?!-)/g
// Names of standards, algorithms and models look like tracker keys but are not tickets.
const NOT_A_TICKET_RE =
  /^(?:UTF|UCS|SHA|MD|AES|RSA|ECDSA|ED|HMAC|PBKDF|ISO|IEC|IEEE|RFC|ECMA|ES|TLS|SSL|HTTP|IPV|PR|MR|GPT|GLM|BF|FP|INT|UINT|X|TIER|V|P|S|H|R)-/

export interface RefOptions {
  /** Count tracker keys such as ABC-12 (default true). Free text gives false matches, so pass false for prose. */
  trackerKeys?: boolean
}

/** PR and ticket references in text, normalised so the same PR or ticket compares equal. */
export function extractRefs(text: string, options: RefOptions = {}): Set<string> {
  const refs = new Set<string>()
  const s = String(text || '')
  for (const m of s.matchAll(PR_URL_RE)) refs.add(`${m[1].toLowerCase()}#${m[2]}`)
  for (const m of s.matchAll(PR_RE)) refs.add(`${m[1].toLowerCase()}#${m[2]}`)
  for (const m of s.matchAll(OP_RE)) refs.add(`OP${m[1]}`)
  if (options.trackerKeys !== false) {
    for (const m of s.matchAll(TRACKER_RE)) {
      if (!/^(?:OP|WP)-/.test(m[1]) && !NOT_A_TICKET_RE.test(m[1])) refs.add(m[1])
    }
  }
  return refs
}

/** References a draft names: PRs and tickets anywhere, tracker keys only where cited in "sources". */
function draftRefs(d: DecisionDraft): Set<string> {
  const sources = Array.isArray(d.sources) ? d.sources.map(String).join(' ') : ''
  const prose = [d.title, d.summary, d.question, d.context, d.evidence].map((v) => (typeof v === 'string' ? v : '')).join(' ')
  return new Set([...extractRefs(prose, { trackerKeys: false }), ...extractRefs(sources)])
}

export interface PriorAnswer {
  project: string
  id: string
  answeredProject: string
  answeredId: string
  at: number
  sharedRef: string
  detail: string
}

const PRIOR_DETAIL_CHARS = 200

/**
 * For each item about to be asked, answers already in the ledger for a
 * different item that names the same PR or ticket. These are hints for the
 * lookup step, not decisions: the supervisor must read the answer and judge
 * whether it covers the new question.
 */
export function findPriorAnswers(
  pending: Array<{ project: string; draft: DecisionDraft }>,
  ledger: LedgerEvent[]
): PriorAnswer[] {
  // The ledger is written by agents too: tolerate lines with missing ids or a bad time.
  const answers = ledger
    .filter((e) => e && e.kind === 'answer')
    .map((e) => ({ e, ids: Array.isArray(e.ids) ? e.ids.map(String) : [] }))
    .map((a) => ({ ...a, refs: extractRefs([a.ids.join(' '), String(a.e.detail ?? ''), String(a.e.scope ?? '')].join(' ')) }))
    .filter((a) => a.refs.size > 0)
  const out: PriorAnswer[] = []
  for (const { project, draft } of pending) {
    const id = String(draft.id)
    const refs = draftRefs(draft)
    if (refs.size === 0) continue
    // Latest answer first: it is the one most likely to still hold.
    const match = [...answers].reverse().find((a) => !a.ids.includes(id) && [...refs].some((r) => a.refs.has(r)))
    if (!match) continue
    const sharedRef = [...refs].find((r) => match.refs.has(r)) as string
    out.push({
      project,
      id,
      answeredProject: String(match.e.project ?? ''),
      answeredId: match.ids.join(', ') || 'unknown',
      at: Number.isFinite(match.e.at) ? match.e.at : 0,
      sharedRef,
      detail: String(match.e.detail || '').replace(/\s+/g, ' ').trim().slice(0, PRIOR_DETAIL_CHARS)
    })
  }
  return out
}

/** Local calendar date, YYYY-MM-DD. */
export function localDate(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** A batch window in local time, as minutes after midnight, and the minutes between batches. */
export interface DigestWindow {
  start: number
  end: number
  interval: number
}

export const DEFAULT_DIGEST_WINDOW: DigestWindow = { start: 7 * 60 + 30, end: 22 * 60 + 30, interval: 60 }
export const MIN_DIGEST_INTERVAL = 15
export const MAX_DIGEST_INTERVAL = 720
/** How long after its time a batch can still go out, at least: checks run on a clock, not exactly on the slot. */
const MIN_SLOT_GRACE_MINUTES = 15

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** "HH:MM" (24-hour) to minutes after midnight, or null when it is not one. */
export function parseClock(raw: unknown): number | null {
  const m = typeof raw === 'string' ? CLOCK_RE.exec(raw.trim()) : null
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

export function formatClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * The batch window from settings. A window must start before it ends on the
 * same day; anything invalid falls back to the default for that part, and an
 * end that is not after the start gives the whole default window.
 */
export function digestWindow(startRaw: unknown, endRaw: unknown, intervalRaw: unknown): DigestWindow {
  const start = parseClock(startRaw) ?? DEFAULT_DIGEST_WINDOW.start
  const end = parseClock(endRaw) ?? DEFAULT_DIGEST_WINDOW.end
  const n = Number(intervalRaw)
  const interval =
    Number.isInteger(n) && n >= MIN_DIGEST_INTERVAL && n <= MAX_DIGEST_INTERVAL ? n : DEFAULT_DIGEST_WINDOW.interval
  if (end <= start) return { ...DEFAULT_DIGEST_WINDOW, interval }
  return { start, end, interval }
}

/** Batch times of one day, in minutes after midnight: start, start + interval, ... up to end. */
export function digestSlots(w: DigestWindow): number[] {
  const out: number[] = []
  for (let m = w.start; m <= w.end; m += w.interval) out.push(m)
  return out
}

/** Local wall-clock time on the calendar day of `dayMs`; the Date constructor applies DST for that day. */
function atLocal(dayMs: number, minutes: number): number {
  const d = new Date(dayMs)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(minutes / 60), minutes % 60).getTime()
}

export interface DigestStatus {
  due: boolean
  /** Key of the batch this check carries ("YYYY-MM-DD HH:MM", local), when due. */
  slotKey?: string
  /** When the next batch goes out: "HH:MM" today or "HH:MM tomorrow". */
  next: string
  /** True outside the batch window, when non-urgent questions wait for the next window. */
  outsideWindow: boolean
}

/**
 * Whether this check carries a batch. A batch is due from its time until the
 * grace runs out (the larger of 15 minutes and one clock interval, never more
 * than the batch interval), unless that batch was already sent. A batch that
 * no check reached in time is skipped, never sent late at night.
 */
export function digestStatus(nowMs: number, w: DigestWindow, lastSlotKey: string, clockIntervalSeconds = 600): DigestStatus {
  const graceMinutes = Math.min(w.interval, Math.max(MIN_SLOT_GRACE_MINUTES, Math.ceil(clockIntervalSeconds / 60)))
  const slots = digestSlots(w)
  const today = localDate(nowMs)
  const times = slots.map((m) => ({ m, at: atLocal(nowMs, m) }))
  const current = [...times].reverse().find((t) => t.at <= nowMs)
  const upcoming = times.find((t) => t.at > nowMs)
  const next = upcoming ? formatClock(upcoming.m) : `${formatClock(slots[0])} tomorrow`
  const lastAt = times[times.length - 1].at
  const outsideWindow = nowMs < times[0].at || nowMs >= lastAt + graceMinutes * 60_000
  if (current && nowMs < current.at + graceMinutes * 60_000) {
    const slotKey = `${today} ${formatClock(current.m)}`
    if (slotKey !== lastSlotKey) return { due: true, slotKey, next, outsideWindow: false }
  }
  return { due: false, next, outsideWindow }
}

/** Key of the last batch sent ("YYYY-MM-DD HH:MM"), or '' when none or unreadable. */
export function readDigestSlot(file: string): string {
  try {
    const v = fs.readFileSync(file, 'utf8').trim()
    return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v) ? v : ''
  } catch {
    // No batch sent yet: an empty key makes the current batch due.
    return ''
  }
}

export function writeDigestSlot(file: string, slotKey: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${slotKey}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

export interface AskNoteInput {
  /** Folder of the supervisor session's worktree, where a session for cross-task questions is started. */
  supervisorWorktree?: string
  digestEnabled: boolean
  window: DigestWindow
  status: DigestStatus
  priorAnswers: PriorAnswer[]
  defaults: Array<{ project: string } & StandingDefaultsRead>
  /** True when Mentat itself hands the open questions out with this check; the supervisor then hands out urgent ones only. */
  handoffByMentat?: boolean
}

const NOTE_LIST_LIMIT = 20

function limited(lines: string[]): string[] {
  if (lines.length <= NOTE_LIST_LIMIT) return lines
  return [...lines.slice(0, NOTE_LIST_LIMIT), `- ...and ${lines.length - NOTE_LIST_LIMIT} more`]
}

function scheduleText(w: DigestWindow): string {
  const every = w.interval === 60 ? 'hourly' : `every ${w.interval} minutes`
  return `${every} from ${formatClock(w.start)} to ${formatClock(w.end)} local time`
}

const URGENT_TEXT =
  'Urgent items (a security exposure, a risk of data loss, a live outage, a deadline today) are handed to the session that asks them at once, at any hour; record each as sent in the ledger under its ID in the same step, so it is not handed out again.'

const URGENT_BY_YOU =
  'Only an urgent item (a security exposure, a risk of data loss, a live outage, a deadline today) do you hand to the session that asks it yourself, at once; record it as sent in the ledger under its ID in the same step, so Mentat does not hand it out again.'

function digestLine(input: AskNoteInput): string {
  if (!input.digestEnabled) {
    return input.handoffByMentat
      ? `Ask digest: off. Mentat hands every open question with a complete brief to the session that asks it, at each check: after the lookup step write the brief and leave the hand-out to Mentat. ${URGENT_BY_YOU}`
      : 'Ask digest: off. Hand an open question to the session that asks it when it arises, after the lookup step.'
  }
  const { status } = input
  if (status.due && input.handoffByMentat) {
    const at = status.slotKey ? status.slotKey.slice(11) : ''
    return `Ask digest: the ${at} batch is due in this check, and Mentat hands it out itself: every open question with a complete brief goes to the session that asks it, as listed below. Hand out nothing of that batch yourself. A question you write up during this check waits for the next batch. ${URGENT_BY_YOU} Batches go out ${scheduleText(input.window)}.`
  }
  if (status.due) {
    const at = status.slotKey ? status.slotKey.slice(11) : ''
    return `Ask digest: the ${at} batch is due in this check. Hand out every open owner question, each labelled with its ID, plus any reminders whose time has come: one message per task session with all of its questions, and one new session for all the cross-task ones. Batches go out ${scheduleText(input.window)}.`
  }
  const hold = status.outsideWindow
    ? `Outside the batch window (${scheduleText(input.window)}): hold every non-urgent question until the ${status.next} batch.`
    : `No batch due (batches go out ${scheduleText(input.window)}; the next is at ${status.next}): hold non-urgent questions.`
  return `Ask digest: ${hold} Record the blocker and write the brief, but hand no question out yet. ${URGENT_TEXT}`
}

const SHOWN_FIELD_CHARS = 120

/** A ledger or brief field for Mentat's own text: one line, no control characters, bounded. Agents write these fields. */
export function oneLine(v: unknown): string {
  return String(v ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SHOWN_FIELD_CHARS)
}

function answeredAt(ms: number): string {
  return Number.isFinite(ms) && ms > 0 && !Number.isNaN(new Date(ms).getTime()) ? new Date(ms).toISOString() : 'at an unknown time'
}

/**
 * Quoted for the shell the agent runs it in. POSIX: single quotes, an inner one closed and reopened.
 * Windows: the agent's shell may be PowerShell or Git Bash, which disagree about an apostrophe inside
 * single quotes, so a path without `"`, `$` or a backtick, and not ending in a backslash, goes in
 * double quotes, which both read the same way; any other path keeps the PowerShell form.
 */
function quotedPath(p: string, windows: boolean): string {
  if (!windows) return `'${p.replace(/'/g, `'\\''`)}'`
  return /["$`]/.test(p) || p.endsWith('\\') ? `'${p.replace(/'/g, "''")}'` : `"${p}"`
}

/**
 * Who asks: never the supervisor. Added to every check, so it also holds for a prompt version
 * written when the supervisor was the one asker. The command names the supervisor's own worktree.
 */
export function askDelegationLine(supervisorWorktree?: string, windows = process.platform === 'win32'): string {
  const where = supervisorWorktree
    ? `\`orca agent launch --environment local --worktree path:${quotedPath(supervisorWorktree, windows)} --surface terminal --prompt <one line naming the file>\`, with the agent, model and effort from the Mentat launch preferences`
    : '`orca agent launch` with `--worktree` set to the worktree of your own session (`orca worktree current`), with the agent, model and effort from the Mentat launch preferences'
  return (
    'Who asks (this replaces any rule above that makes you the one who asks the owner): never ask the owner in this session. ' +
    'A question about one task goes by mail to the session working on that task, which asks the owner there. ' +
    `A question across tasks or projects, or about a task whose session is gone, goes to a new session in your own project and worktree: ${where}. ` +
    'Write the questions to a file and name that file in the prompt; never put question text on the command line, where the shell would read quotes and `$` in it. ' +
    'Each asking session mails you the answer in the owner\'s words; you record it.'
  )
}

/** The per-check ask note added after the prompt. */
export function formatAskNote(input: AskNoteInput): string {
  const parts: string[] = [`Ask policy for this check. ${digestLine(input)}`, askDelegationLine(input.supervisorWorktree)]
  if (input.priorAnswers.length > 0) {
    const lines = input.priorAnswers.map(
      (p) =>
        `- ${oneLine(p.project)}/${oneLine(p.id)}: ${oneLine(p.answeredProject)}/${oneLine(p.answeredId)} was answered ${answeredAt(p.at)} and also names ${oneLine(p.sharedRef)}: ${oneLine(p.detail).slice(0, PRIOR_DETAIL_CHARS)}`
    )
    parts.push(
      `Possible earlier answers. Each item below names the same PR or ticket as an item the owner already answered; read that answer before asking:\n${limited(lines).join('\n')}`
    )
  }
  const defaultLines = input.defaults.flatMap((d) => d.defaults.map((x) => `- ${d.project}/${x.id}: ${x.rule}`))
  if (defaultLines.length > 0) {
    parts.push(`Standing defaults (owner-written; they settle routine choices only):\n${limited(defaultLines).join('\n')}`)
  }
  const refusedLines = input.defaults.flatMap((d) => [
    ...d.refused.map((x) => `- ${d.project}/${x.id}: ${x.reason}`),
    ...(d.error ? [`- ${d.project}: ${d.error}`] : [])
  ])
  if (refusedLines.length > 0) {
    parts.push(`Refused standing defaults (ignored; tell the owner in your report):\n${limited(refusedLines).join('\n')}`)
  }
  return parts.join('\n\n')
}

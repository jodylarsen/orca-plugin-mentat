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
 * - the daily ask digest: non-urgent questions wait for one batched set a day.
 *
 * Nothing here decides anything. It finds facts and states rules; the
 * supervisor still has to stay inside the authority the owner granted.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { DecisionDraft, LedgerEvent } from './protocol'

/** Marker that tells the tick the prompt already carries the ask policy. */
export const ASK_POLICY_MARKER = 'Asking the owner (Mentat ask policy)'

export function askPolicyInstructions(defaultsDir: string): string {
  return `${ASK_POLICY_MARKER}: these rules exist to ask the owner less. They never widen what you may do: anything the guardrails reserve for the owner (approving or merging outside a rule the owner wrote, deploying, spending, credentials, permissions, deleting or closing anything, destructive or production changes) still needs the owner's explicit answer.
- Look up before you ask. Search the whole decision ledger and every project's briefs for the item's ID and for each PR, branch, commit and ticket the question names, including answers given in other sessions. If the owner already answered it, act on that answer after re-checking live state, and do not ask again. If a question on the same item is still open, add to it instead of opening another. Re-ask only when a fact the answer rested on has changed: say what changed and use a new ID (<ID>-R2).
- Read the standing defaults. Each project may have owner-written defaults in ${defaultsDir}/<project>.json; Mentat lists them, and any it refused, in each check. A default settles routine choices of the kind it describes and nothing else. Never write or edit a standing default yourself: propose one in a brief and let the owner add it.
- Decide and report. When an existing rule, an earlier answer or a standing default settles the choice, or the only sensible option is to wait or do nothing, do not ask: act within that authority, name the rule or answer you relied on in the ledger detail and in your report, and move on.
- Batch the rest. Follow the ask-digest line Mentat adds to each check. While the digest is not due, record the blocker and write the brief as usual but do not interrupt the owner. When it is due, put every open question into one batched set, each labelled with its ID, and include reminders whose date has come. Interrupt at once only for an urgent item: a security exposure, a risk of data loss, a live outage, or a deadline today.
- One asker. Only you ask the owner. A question another session or agent wants answered comes to you and joins the digest; do not let two sessions ask the same item.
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

/** The digest is due once a day, at or after `hour` local time, if today's has not been sent. */
export function isDigestDue(nowMs: number, hour: number, lastDigestDate: string): boolean {
  return new Date(nowMs).getHours() >= hour && lastDigestDate !== localDate(nowMs)
}

export function readDigestDate(file: string): string {
  try {
    const v = fs.readFileSync(file, 'utf8').trim()
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''
  } catch {
    // No digest sent yet: an empty date makes the next one due.
    return ''
  }
}

export function writeDigestDate(file: string, date: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${date}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

export interface AskNoteInput {
  digestEnabled: boolean
  digestHour: number
  digestDue: boolean
  priorAnswers: PriorAnswer[]
  defaults: Array<{ project: string } & StandingDefaultsRead>
}

const NOTE_LIST_LIMIT = 20

function limited(lines: string[]): string[] {
  if (lines.length <= NOTE_LIST_LIMIT) return lines
  return [...lines.slice(0, NOTE_LIST_LIMIT), `- ...and ${lines.length - NOTE_LIST_LIMIT} more`]
}

function digestLine(input: AskNoteInput): string {
  const hh = String(input.digestHour).padStart(2, '0')
  if (!input.digestEnabled) {
    return 'Ask digest: off. Ask an open question when it arises, after the lookup step.'
  }
  if (input.digestDue) {
    return "Ask digest: due in this check. Put every open owner question into one batched question set, each labelled with its ID, plus any reminders whose date has come. This is today's only batch."
  }
  return `Ask digest: not due (daily, at or after ${hh}:00 local). Hold non-urgent questions: record the blocker and write the brief, but do not ask yet.`
}

function answeredAt(ms: number): string {
  return Number.isFinite(ms) && ms > 0 && !Number.isNaN(new Date(ms).getTime()) ? new Date(ms).toISOString() : 'at an unknown time'
}

/** The per-check ask note added after the prompt. */
export function formatAskNote(input: AskNoteInput): string {
  const parts: string[] = [`Ask policy for this check. ${digestLine(input)}`]
  if (input.priorAnswers.length > 0) {
    const lines = input.priorAnswers.map(
      (p) =>
        `- ${p.project}/${p.id}: ${p.answeredProject}/${p.answeredId} was answered ${answeredAt(p.at)} and also names ${p.sharedRef}: ${p.detail}`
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

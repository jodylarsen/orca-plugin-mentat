// Builds the `.mentat` blocker/decision document the custom editor shows.
// Pure apart from the injected commit lookup: every input is passed in explicitly.
//
// Safety contract (see the LWI-337-ttl incident): an item's `scope` is the verbatim ledger text,
// and option labels/recommendations name the item only by its id with fixed wording. Derived
// prose (titles, summaries, context) is secondary and comes from the item's own detail.
import pathMod from 'node:path'
import type { CommitLookup } from './git-commits'
import type {
  DecisionDraft,
  LedgerEvent,
  MindMapNode,
  OrchestrationMessageSummary,
  ProjectBriefingStatus,
  SupervisorSnapshot
} from './protocol'
import { opScopeMatchesProject } from './supervisor-state'
import { indexRow, rowText, type TrackerIndex } from './ticket-index'

export type OptionAction = 'proceed' | 'hold' | 'close'
export const OPTION_ACTIONS: readonly OptionAction[] = ['proceed', 'hold', 'close']

export interface DocOption {
  key: string
  action: OptionAction
  label: string
  pros: string
  cons: string
  confidence?: string
}

export interface BlockerCard {
  id: string
  /** Full, verbatim text of what is being decided (latest ledger `block` detail, or the tracker row). */
  scope: string
  detail: string
  url?: string
  triageComment?: string
  businessTitle: string
  confidence: number
  recommendation: string
  options: DocOption[]
  plainSummary: string
}

export type DecisionItem = Omit<DecisionDraft, 'options'> & { id: string; scope: string; options: DocOption[] }

interface RoadmapEntry {
  id: string
  title: string
  status: string
  owner: string
  url?: string
}

export interface BlockerDocument {
  project: string
  hasPlan: boolean
  openprojectUrl: string
  projectSummary: string[]
  blockers: BlockerCard[]
  decisions: DecisionItem[]
  roadmap: { inFlight: RoadmapEntry[]; backlog: RoadmapEntry[] }
  taskDescriptions: Record<string, string>
  recentAgents: Array<{ label: string; state: string; branch: string | null }>
  recentMessages: OrchestrationMessageSummary[]
  recentLedger: LedgerEvent[]
}

export interface BlockerDocumentInput {
  project: string
  brief: ProjectBriefingStatus | undefined
  /** Ledger events of this project only, oldest first. */
  ledgerEvents: LedgerEvent[]
  snapshot: Pick<SupervisorSnapshot, 'nodes' | 'messages'>
  planLines: string[]
  opIndex: TrackerIndex
  openprojectUrl: string
  lookupCommits: CommitLookup
}

const RECENT_MESSAGE_LIMIT = 8
const RECENT_LEDGER_LIMIT = 8
const DESCRIPTION_CHARS = 360
const SUMMARY_CHARS = 240
const CONTEXT_CHARS = 220
const TITLE_WORDS = 5
const RESTRICTED_CONFIDENCE = 60

const BUILTIN_TERMS: Record<string, string> = {
  'NO-GO': 'Stop / do not proceed: safety or verification gates have not been cleared.',
  etcd: 'Distributed key-value store used by Kubernetes for cluster state.',
  PXE: 'Preboot Execution Environment (network-boot provisioning for bare-metal servers).',
  PBS: 'Proxmox Backup Server (encrypted incremental VM/host backups).',
  CRDB: 'CockroachDB (distributed SQL database).',
  ET: 'Eastern Time (America/New_York timezone).',
  VM: 'Virtual Machine.',
  QA: 'Quality Assurance / verification testing.',
  UI: 'User Interface.',
  DB: 'Database.',
  WIP: 'Work in progress (active branch or pull request not yet ready to merge).',
  CI: 'Continuous Integration automated build and test checks.'
}

/**
 * Language in an item's request (or its description) that forbids or limits action; approval must
 * not be recommended. Deliberately broad: a false match only puts hold first, a miss can recommend
 * an unsafe proceed. Matched against normalised text (see normaliseForRestriction). Each
 * alternative is literal words with bounded optional parts, so matching stays linear.
 */
const RESTRICTIVE_RE = new RegExp(
  '\\b(?:' +
    [
      'no live (?:operations?|ops|changes?)',
      'does not authori[sz]e',
      'not authori[sz]ed',
      '(?:not|nothing is|nothing) (?:yet )?approved',
      'read[- ]only',
      'do not',
      "don't",
      'must not',
      'may not',
      'never',
      'no apply',
      'no changes?',
      'dry[- ]run(?: only)?',
      'plan(?:ning)?[- ]only',
      'no[- ]go',
      'without (?:\\w+ )?(?:approval|sign[- ]?off)',
      'awaiting (?:\\w+ )?(?:approval|sign[- ]?off)',
      'requires? (?:\\w+ )?(?:approval|sign[- ]?off)',
      '(?:sign[- ]?off|approval):? (?:is )?(?:still )?pending',
      'pending (?:\\w+ )?(?:approval|sign[- ]?off)'
    ].join('|') +
    ')\\b',
  'i'
)

/** Curly quotes and apostrophes to straight ones, and every run of Unicode whitespace to one space. */
function normaliseForRestriction(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201B\u2032`]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/\s+/gu, ' ')
}

/** The restrictive phrase found in `text` (lower case), or null when there is none. */
export function restrictionMatch(text: string): string | null {
  const match = RESTRICTIVE_RE.exec(normaliseForRestriction(text))
  return match ? match[0].toLowerCase() : null
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by',
  'from', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'does', 'do',
  'did', 'should', 'would', 'could', 'can', 'will', 'also', 'after', 'before',
  'into', 'under', 'over', 'about', 'that', 'this', 'these', 'those', 'its', 'it'
])

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function slugProject(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
}

/** Prose only: never used for scope, option labels or recommendations. */
function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function stripTech(s: string): string {
  return s
    .replace(/[*`|]/g, '')
    .replace(/\b[0-9a-f]{7,12}\b/gi, '')
    .replace(/§\s*\d+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function humanizeTech(text: string): string {
  return stripTech(text)
    .replace(/\bPRs?\b/g, 'change request')
    .replace(/\bCI\b/g, 'automated build checks')
    .replace(/\bfmt,\s*clippy\b/gi, 'formatting and code-quality checks')
    .replace(/\bdisposition\b/gi, 'final decision')
    .replace(/\bmain\b/g, 'the main codebase')
    .replace(/\s*\(OpenProject #\d+.*?\)/gi, '')
    .replace(/\s*\(On hold\)/gi, '')
    .trim()
}

function stripDecisionPrefix(text: string): string {
  return text.replace(/^\s*decision\s*(?:\([^)]*\))?\s*:\s*/i, '').trim()
}

function makeShortBusinessTitle(text: string): string {
  const cleaned = stripDecisionPrefix(humanizeTech(text))
    .replace(/^backlog:\s*/i, '')
    .replace(/^\[[^\]]+\]\s*/g, '')
    .replace(/['’]s\b/gi, '')
    .replace(/[()?:;"'.,/\\]+/g, ' ')
    .trim()
  const words = cleaned.split(/\s+/).filter(Boolean)
  const meaningful = words.filter((w) => !STOP_WORDS.has(w.toLowerCase()))
  const chosen = (meaningful.length >= 3 ? meaningful : words).slice(0, TITLE_WORDS)
  if (chosen.length === 0) return 'Blocked Item'
  return chosen
    .map((w) => (w.length <= 3 && /^[A-Z0-9-]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
}

// ---------------------------------------------------------------- inputs

export function findProjectNode(nodes: Record<string, MindMapNode>, project: string): MindMapNode | undefined {
  return Object.values(nodes).find((n) => n.kind === 'project' && slugProject(n.label) === project)
}

function projectChildren(nodes: Record<string, MindMapNode>, projNode: MindMapNode | undefined): MindMapNode[] {
  return (projNode?.childrenIds || []).map((id) => nodes[id]).filter((n): n is MindMapNode => Boolean(n))
}

/** Repo folder for commit lookups: the project's worktree, a child agent's, else ~/Developer/<project>. */
export function projectRepoDir(nodes: Record<string, MindMapNode>, project: string, home: string): string {
  const projNode = findProjectNode(nodes, project)
  const fromNodes = projNode?.worktreePath || projectChildren(nodes, projNode).map((n) => n.worktreePath).find(Boolean)
  return fromNodes || pathMod.join(home, 'Developer', project)
}

/** Detail of the most recent ledger `block` event for `id`, verbatim. */
export function latestBlockDetail(ledgerEvents: LedgerEvent[], id: string): string | undefined {
  for (let i = ledgerEvents.length - 1; i >= 0; i--) {
    const ev = ledgerEvents[i]
    if (ev.kind === 'block' && (ev.ids || []).includes(id) && ev.detail) return ev.detail
  }
  return undefined
}

interface BaseBlocker {
  id: string
  detail: string
  scope: string
  url?: string
  triageComment?: string
}

function trackerBlocker(id: string, row: unknown[], detail: string): BaseBlocker {
  return {
    id,
    detail,
    scope: detail,
    url: rowText(row, 5) || undefined,
    triageComment: rowText(row, 7) || undefined
  }
}

/** Fixed scope for an item Mentat knows nothing about; its wording keeps the card on hold. */
export function unknownScope(id: string): string {
  return `No ledger detail or tracker row was found for ${id}. Do not act on it until its request is known.`
}

function baseBlocker(id: string, ledgerEvents: LedgerEvent[], opIndex: TrackerIndex): BaseBlocker {
  const ledgerDetail = latestBlockDetail(ledgerEvents, id)
  if (ledgerDetail) return { id, detail: ledgerDetail, scope: ledgerDetail }
  if (/^OP\d+$/i.test(id)) {
    const row = indexRow(opIndex, id.slice(2)) ?? indexRow(opIndex, id)
    if (row) {
      const detail = `${rowText(row, 1) || id} (OpenProject #${id.slice(2)}, status: ${rowText(row, 2) || 'On hold'})`
      return trackerBlocker(id, row, detail)
    }
  } else {
    const row = indexRow(opIndex, id)
    if (row) {
      const detail = `${rowText(row, 1) || id} (${rowText(row, 6) || 'Tracker'} ${id}, status: ${rowText(row, 2) || 'On hold'})`
      return trackerBlocker(id, row, detail)
    }
  }
  return { id, detail: 'Blocked (no ledger detail)', scope: unknownScope(id) }
}

// ---------------------------------------------------------------- references

interface References {
  ids: Set<string>
  hexCommits: Set<string>
  terms: Record<string, string>
}

function extractRefs(text: string, project: string, refs: References): void {
  for (const m of text.matchAll(/\b(?:OP|WP)[ #:-]*(\d+(?:\/\d+)*)\b/gi)) {
    const prefix = m[0].slice(0, 2).toUpperCase()
    for (const num of m[1].split('/')) refs.ids.add(`${prefix}${num}`)
  }
  for (const m of text.matchAll(/\bPR[ #:-]*(\d+)\b/gi)) refs.ids.add(`PR${m[1]}`)
  for (const m of text.matchAll(/\b(?:G\d+|B\d+|T\d+|[A-Z]{2,}-[A-Z0-9-]+)\b/g)) refs.ids.add(m[0])
  for (const m of text.matchAll(/\b([0-9a-f]{7,12})\b/gi)) {
    if (/[a-f]/i.test(m[1]) && /\d/.test(m[1])) refs.hexCommits.add(m[1])
  }
  for (const term of Object.keys(BUILTIN_TERMS)) {
    if (new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i').test(text)) refs.terms[term] = BUILTIN_TERMS[term]
  }
  for (const m of text.matchAll(/§\s*(\d+)/g)) {
    refs.terms[`§${m[1]}`] = `Section ${m[1]} of the ${project} implementation plan.`
  }
}

function draftTasks(d: DecisionDraft): string[] {
  const list = Array.isArray(d.tasks) ? d.tasks : String(d.tasks || '').split(/[,\s]+/)
  return list.map((t) => String(t).trim()).filter(Boolean)
}

function collectReferences(
  input: BlockerDocumentInput,
  blockers: BaseBlocker[],
  agents: Array<{ label: string }>,
  messages: OrchestrationMessageSummary[]
): References {
  const refs: References = { ids: new Set(), hexCommits: new Set(), terms: {} }
  const { project, brief, ledgerEvents } = input
  for (const b of blockers) {
    refs.ids.add(b.id)
    extractRefs(b.detail, project, refs)
  }
  for (const d of brief?.pendingDrafts || []) {
    refs.ids.add(String(d.id))
    for (const t of draftTasks(d)) refs.ids.add(t)
    extractRefs(`${d.evidence || ''} ${d.question || ''} ${d.recommendation || ''} ${d.impact || ''} ${d.parallel || ''}`, project, refs)
  }
  for (const ev of ledgerEvents.slice(-RECENT_LEDGER_LIMIT)) extractRefs(`${(ev.ids || []).join(' ')} ${ev.detail}`, project, refs)
  for (const m of messages) extractRefs(`${m.subject} ${m.body}`, project, refs)
  for (const a of agents) extractRefs(a.label, project, refs)
  return refs
}

const PLAN_HOLD_RE = /hold|block|await|require|leave|verify|reopen/i

/** Plan note for an id: the most relevant plan line naming exactly that id ('' when none). */
export function makePlanNoteFinder(planLines: string[]): (refId: string) => string {
  return (refId) => {
    const numOnly = refId.replace(/^OP/i, '')
    const escaped = escapeRegExp(refId)
    const alt = /^\d+$/.test(numOnly) ? `(?:${escaped}|OP-?${numOnly})` : escaped
    const re = new RegExp(`(?:^|\\b|\\[|\\*|\\|\\s*)${alt}(?:\\b|\\]|\\*|:|\\s*·)`, 'i')
    const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
    if (hits.length === 0) return ''
    const defines = new RegExp(`\\b${alt}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i')
    const best =
      hits.find((l) => l.trim().startsWith('|') && PLAN_HOLD_RE.test(l)) ||
      hits.find((l) => PLAN_HOLD_RE.test(l)) ||
      hits.find((l) => defines.test(l)) ||
      hits[0]
    const trimmed = best.trim()
    if (trimmed.startsWith('|')) {
      const cols = trimmed.split('|').map((c) => c.trim()).filter(Boolean)
      return cols.length > 0 ? cols[cols.length - 1] : trimmed
    }
    return trimmed.replace(/^[-*]\s+/, '')
  }
}

function ticketDescription(num: string, row: unknown[], note = ''): string {
  const assignee = rowText(row, 3) ? `, Assignee: ${rowText(row, 3)}` : ''
  return `OpenProject ticket #${num}: "${rowText(row, 1)}" (Status: ${rowText(row, 2)}${assignee})${note ? ` — ${note}` : ''}`
}

function describeRef(refId: string, planLines: string[], opIndex: TrackerIndex, findPlanNote: (id: string) => string): string {
  const opMatch = refId.match(/^(?:OP|WP)[ #:-]*(\d+)$/i)
  const opRow = opMatch ? indexRow(opIndex, opMatch[1]) : undefined
  if (opMatch && opRow) return ticketDescription(opMatch[1], opRow, findPlanNote(refId))
  const escaped = escapeRegExp(refId)
  const re = new RegExp(`(?:^|\\b|\\[|\\*)${escaped}(?:\\b|\\]|\\*|:)`, 'i')
  const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
  if (hits.length > 0) {
    const defines = new RegExp(`\\b${escaped}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i')
    const best = hits.find((l) => defines.test(l)) || hits[0]
    return best.replace(/^[\s#*-]+/, '').trim().slice(0, DESCRIPTION_CHARS)
  }
  const dashNum = refId.match(/^[A-Z]+-(\d+)$/)?.[1]
  const dashRow = dashNum ? indexRow(opIndex, dashNum) : undefined
  if (dashNum && dashRow) return ticketDescription(dashNum, dashRow)
  if (!refId.includes('-')) return ''
  const partRes = refId.split('-').filter(Boolean).map((p) => new RegExp(`\\b${escapeRegExp(p)}\\b`, 'i'))
  const kwHit = planLines.find((line) => partRes.every((r) => r.test(line)))
  return kwHit ? kwHit.replace(/^[\s#*-]+/, '').trim().slice(0, DESCRIPTION_CHARS) : ''
}

async function resolveDescriptions(
  refs: References,
  input: BlockerDocumentInput,
  findPlanNote: (id: string) => string
): Promise<Record<string, string>> {
  const out: Record<string, string> = { ...refs.terms }
  for (const refId of refs.ids) {
    const desc = describeRef(refId, input.planLines, input.opIndex, findPlanNote)
    if (desc) out[refId] = desc
  }
  const hashes = [...refs.hexCommits]
  let commits: Record<string, string> = {}
  try {
    commits = hashes.length > 0 ? await input.lookupCommits(hashes) : {}
  } catch {
    commits = {} // lookups are best effort by contract; the generic description below still applies
  }
  for (const hash of hashes) {
    out[hash] = commits[hash] || `Short identifier ${hash} (agent session or commit reference).`
  }
  return out
}

// ---------------------------------------------------------------- options

/**
 * Labels are specific but built only from the item's id, fixed wording for the action, and the
 * item's own request quoted verbatim and in full. Never from summaries, plans, agents or other items.
 */
export function withRequest(text: string, scope: string): string {
  return scope.trim() ? `${text}: "${scope}"` : text
}

function option(action: OptionAction, label: string, pros: string, cons: string, key: string = action): DocOption {
  return { key, action, label, pros, cons }
}

// ---------------------------------------------------------------- blocker cards

interface CardFacts {
  b: BaseBlocker
  combined: string
  planNote: string
  ticketDetails: string[]
  assignees: string[]
  ownerLabel: string
  rawTopic: string
  shortTitle: string
  itemSummary: string
  triageClean: string
  isTriageInfoRequest: boolean
  isDecisionQuestion: boolean
}

interface CardBody {
  businessTitle: string
  confidence: number
  sentences: string[]
  recommendation: string
  options: DocOption[]
}

function ticketFacts(detail: string, id: string, opIndex: TrackerIndex): { details: string[]; assignees: string[] } {
  const nums = new Set<string>()
  if (/^OP\d+$/i.test(id)) nums.add(id.slice(2))
  for (const m of detail.matchAll(/\b(?:OP|WP|OpenProject)[ #:-]*(\d+(?:\/\d+)*)\b/gi)) {
    for (const n of (m[1] || '').split('/')) if (n) nums.add(n)
  }
  const details: string[] = []
  const assignees = new Set<string>()
  for (const n of nums) {
    const row = indexRow(opIndex, n)
    if (!row || !rowText(row, 1)) continue
    const status = rowText(row, 2) ? ` (${rowText(row, 2)})` : ''
    details.push(`${rowText(row, 1)}${status}`)
    if (rowText(row, 3)) assignees.add(rowText(row, 3))
  }
  return { details, assignees: [...assignees] }
}

const TRIAGE_REQUEST_RE =
  /\b(?:must answer|still has to decide|need(?:s)? (?:your|human|owner|an?) (?:answer|decision|input|confirmation)|provide|specify|clarify|\(a\)|\(1\)|\?)\b/i

function cardFacts(b: BaseBlocker, opIndex: TrackerIndex, planNote: string, taskDescription: string | undefined): CardFacts {
  const tickets = ticketFacts(b.detail, b.id, opIndex)
  // Title and topic come only from this blocker's own detail, never from plans, agents or other items.
  const rawTopic = stripDecisionPrefix(humanizeTech(b.detail))
  const itemSummary = stripDecisionPrefix(
    tickets.details.length > 0
      ? humanizeTech(tickets.details.slice(0, 3).join('; '))
      : planNote
        ? clip(humanizeTech(planNote), SUMMARY_CHARS)
        : taskDescription
          ? clip(humanizeTech(taskDescription), CONTEXT_CHARS)
          : clip(rawTopic, SUMMARY_CHARS)
  )
  const triageRaw = (b.triageComment || '').trim()
  const triageClean = triageRaw ? humanizeTech(triageRaw.replace(/\*\*/g, '')) : ''
  return {
    b,
    combined: `${b.detail} ${planNote}`.toLowerCase(),
    planNote,
    ticketDetails: tickets.details,
    assignees: tickets.assignees,
    ownerLabel: tickets.assignees.length > 0 ? tickets.assignees.join(', ') : 'the assigned engineer',
    rawTopic,
    shortTitle: makeShortBusinessTitle(rawTopic),
    itemSummary,
    triageClean,
    isTriageInfoRequest: Boolean(triageClean) && TRIAGE_REQUEST_RE.test(triageRaw),
    isDecisionQuestion: /\bdecision\s*(?:\([^)]*\))?\s*:/i.test(b.detail) || /\?\s*$/.test(rawTopic)
  }
}

function triageCard(f: CardFacts): CardBody {
  const id = f.b.id
  return {
    businessTitle: f.shortTitle,
    confidence: 80,
    sentences: [`Task: ${f.itemSummary}.`, `Triage information requested: ${f.triageClean}`],
    recommendation: `Provide the requested information in the response field below so ${f.ownerLabel} can proceed with ${id}.`,
    options: [
      option(
        'hold',
        `Keep ${id} on hold until you provide the information triage asked for; nothing is done on it meanwhile`,
        'Prevents guessing or acting on incomplete requirements.',
        `Leaves ${id} paused until you supply the requested details.`
      )
    ]
  }
}

function archiveCard(f: CardFacts): CardBody {
  const id = f.b.id
  return {
    businessTitle: 'Archive Access for Past Reviews',
    confidence: 80,
    sentences: [
      'An automated code-review tool left late comments on a previously closed change, and the team needs to check whether any of those issues still affect the live product.',
      'Work is blocked because the team does not currently have access to the historical archive where those review comments are stored.',
      'Decide whether to grant archive access so an engineer can complete the check, or close this follow-up as no longer needed.'
    ],
    recommendation: `Grant archive access (or export the review comments) so ${f.ownerLabel} can verify ${id}, or close ${id} if the check is no longer needed.`,
    options: [
      option(
        'proceed',
        withRequest(`Grant archive access for ${id} so an engineer audits the past review comments, as requested`, f.b.scope),
        'Confirms whether any unreviewed comments found bugs still present in the live product.',
        'Requires granting or exporting archive access before work can resume.'
      ),
      option(
        'close',
        `Close ${id} without granting archive access or checking the historical review comments`,
        'Clears the blocker immediately with no extra access setup.',
        'Leaves any unverified comments from the closed change unchecked.'
      )
    ]
  }
}

function ciFailureCard(f: CardFacts): CardBody {
  const id = f.b.id
  return {
    businessTitle: 'Verify Merged Server Build Failure',
    confidence: 80,
    sentences: [
      'A code change passed all checks on the developer’s machine and was merged, but an automated server build check failed and the tracking item is still on hold.',
      'Decide whether the team should re-open an investigation into the server build failure or close this item as resolved.'
    ],
    recommendation: `Close ${id} as resolved if the merged code is working, or proceed with ${id} if you want ${f.ownerLabel} to verify why the server build check failed.`,
    options: [
      option(
        'close',
        `Close ${id} as resolved: keep the merged change and do not re-investigate the failed server build check`,
        'Clears the hold immediately since the fix passed local checks and is already merged.',
        'Does not investigate why the automated server build check failed.'
      ),
      option(
        'proceed',
        withRequest(`Re-open the investigation for ${id} into why the server build check failed`, f.b.scope),
        'Identifies and fixes any underlying build or environment issue on the server.',
        'Spends engineering time investigating an already-merged change.'
      )
    ]
  }
}

function decisionQuestionCard(f: CardFacts): CardBody {
  const id = f.b.id
  const cleanQ = f.rawTopic.replace(/\?+$/, '').trim()
  const sentences = [`Question for you: ${cleanQ.charAt(0).toUpperCase()}${cleanQ.slice(1)}?`]
  if (f.planNote) sentences.push(`Plan context: ${clip(humanizeTech(f.planNote), CONTEXT_CHARS)}.`)
  return {
    businessTitle: f.shortTitle,
    confidence: 75,
    sentences,
    recommendation: `Choose Proceed if you want ${f.ownerLabel} to carry out ${id} exactly as the request describes, or Close to drop ${id} without making the change.`,
    options: [
      option(
        'proceed',
        withRequest(`Yes: approve ${id} and have ${f.ownerLabel} carry out exactly what it asks`, f.b.scope),
        `Authorizes the request and unblocks ${f.ownerLabel} to execute it.`,
        'Applies the change exactly as the request describes.'
      ),
      option(
        'close',
        withRequest(`No: close ${id} and leave everything as it is, without doing what it asks`, f.b.scope),
        'Leaves the current environment untouched and clears the item.',
        'Skips the requested change.'
      ),
      option(
        'hold',
        `Not yet: keep ${id} on hold and answer the question later; other independent work continues`,
        'Defers the decision while other independent work continues.',
        `Leaves ${f.ownerLabel} paused on ${id}.`
      )
    ]
  }
}

function identityConflictCard(f: CardFacts): CardBody {
  const id = f.b.id
  return {
    businessTitle: f.shortTitle || 'Order & Identity Conflict',
    confidence: 75,
    sentences: [
      `Task: ${f.itemSummary}.`,
      'Two plans disagree on the order of changes or whether existing identities should be preserved. Choose which approach to follow so work can resume safely.'
    ],
    recommendation: `Preserve existing identities for ${id} unless you explicitly want a clean rebuild.`,
    options: [
      option(
        'proceed',
        `Proceed with ${id} on the incremental plan, preserving every existing identity`,
        'Avoids breaking services that depend on current identities.',
        'Carries forward existing state rather than starting fresh.',
        'proceed-preserve-identities'
      ),
      option(
        'proceed',
        `Proceed with ${id} by rebuilding from scratch with fresh identities`,
        'Produces a uniform setup with no legacy identity baggage.',
        'Risks disrupting dependent services unless they are updated together.',
        'proceed-rebuild-identities'
      )
    ]
  }
}

function prerequisiteCard(f: CardFacts): CardBody {
  const id = f.b.id
  const status = f.planNote
    ? `Blocker status (plan): ${clip(humanizeTech(f.planNote), CONTEXT_CHARS)}.`
    : 'This item is waiting on the stated prerequisite or verification run to pass before proceeding.'
  return {
    businessTitle: f.shortTitle,
    confidence: 75,
    sentences: [`Task: ${f.itemSummary}.`, status],
    recommendation: `Keep ${id} on hold until the required check passes, or proceed with ${id} if you have already verified it.`,
    options: [
      option(
        'hold',
        `Keep ${id} on hold until the prerequisite check it is waiting for has passed`,
        'Prevents premature changes while waiting on the required verification run.',
        `Leaves ${id} paused until the check completes.`
      ),
      option(
        'proceed',
        withRequest(`Release the hold on ${id} now, without waiting for the prerequisite check`, f.b.scope),
        `Unblocks ${f.ownerLabel} to continue immediately.`,
        'Proceeds without waiting for the prerequisite check to complete.'
      )
    ]
  }
}

function deploymentCard(f: CardFacts): CardBody {
  const id = f.b.id
  return {
    businessTitle: f.shortTitle || 'Deployment Gate',
    confidence: 65,
    sentences: [`Task: ${f.itemSummary}. Work is paused at a deployment or release gate; review the exact request before proceeding.`],
    recommendation: `Review the readiness of ${id} before approving deployment, or keep ${id} on hold.`,
    options: [
      option(
        'hold',
        `Hold the deployment of ${id}; nothing goes to live systems until it is verified`,
        'Prevents premature changes to live systems.',
        `Delays release of ${id}.`
      ),
      option(
        'proceed',
        withRequest(`Approve deploying ${id} to live systems exactly as requested`, f.b.scope),
        `Releases ${id} as the exact request describes.`,
        'Applies changes directly to live infrastructure.'
      )
    ]
  }
}

function authorizationCard(f: CardFacts): CardBody {
  const id = f.b.id
  const sentences = [`Task: ${f.itemSummary}. Work is paused pending your permission, credential approval, or policy sign-off.`]
  if (f.planNote && f.ticketDetails.length > 0) sentences.push(`Next step once unblocked (plan): ${clip(humanizeTech(f.planNote), CONTEXT_CHARS)}.`)
  return {
    businessTitle: f.shortTitle || 'Authorization Required',
    confidence: 75,
    sentences,
    recommendation: `Grant what ${id} asks for (permission, access, or sign-off) only if the exact request is acceptable, so ${f.ownerLabel} can continue.`,
    options: [
      option(
        'proceed',
        withRequest(`Grant the permission, access or sign-off that ${id} asks for, and resume it`, f.b.scope),
        `Unblocks ${f.ownerLabel} to complete ${id}.`,
        'Grants the requested permission, access, or credential scope.'
      ),
      option(
        'hold',
        `Keep ${id} on hold without granting any access; other independent work continues`,
        'Maintains strict access boundaries until reviewed.',
        `Leaves ${id} paused.`
      )
    ]
  }
}

function defaultCard(f: CardFacts, taskDescription: string | undefined): CardBody {
  const id = f.b.id
  const sentences: string[] = []
  if (f.ticketDetails.length > 0) sentences.push(`This item is on hold: ${humanizeTech(f.ticketDetails.slice(0, 3).join('; '))}.`)
  else if (f.planNote) sentences.push(`This item is on hold (plan): ${clip(humanizeTech(f.planNote), SUMMARY_CHARS)}.`)
  else if (taskDescription) sentences.push(`This item is on hold: ${clip(humanizeTech(taskDescription), CONTEXT_CHARS)}.`)
  else sentences.push('This item is paused and awaiting your decision.')
  if (f.planNote && f.ticketDetails.length > 0) sentences.push(`Next step once unblocked (plan): ${clip(humanizeTech(f.planNote), CONTEXT_CHARS)}.`)
  return {
    businessTitle: f.shortTitle,
    confidence: 75,
    sentences,
    recommendation: `Proceed with ${id} to unblock ${f.ownerLabel}, or keep ${id} on hold while other work continues.`,
    options: [
      option(
        'proceed',
        withRequest(`Proceed with ${id}, doing exactly what it asks and nothing more`, f.b.scope),
        `Unblocks ${f.ownerLabel} to execute ${id}.`,
        'Proceeds under the current plan scope without further changes.'
      ),
      option(
        'hold',
        `Keep ${id} on hold and focus on other work until you revisit it`,
        'Keeps parallel work moving while deferring this item.',
        `Leaves ${id} paused until you revisit it.`
      )
    ]
  }
}

const DEPLOY_RE = /deploy|deployment|release|publish|rollout/
const DEPLOY_NEGATIVE_RE = /\b(?:fail|failed|error|broken|do not|don't|never|block|hold|pending|incomplete)\b/

function classifyCard(f: CardFacts, taskDescription: string | undefined): CardBody {
  if (f.isTriageInfoRequest) return triageCard(f)
  if (/archive access|closed .*pr|late findings|cursor/.test(f.combined)) return archiveCard(f)
  if (/ci job fails|pass locally|reopen diagnosis|leave disposition/.test(f.combined)) return ciFailureCard(f)
  if (f.isDecisionQuestion) return decisionQuestionCard(f)
  if (/\b(?:conflict|disagree)\b.*\b(?:order|identity)\b/i.test(f.combined)) return identityConflictCard(f)
  if (/\bhold until\b|\bwait(?:ing)? (?:for|on|until)\b|\buntil\b.*\bpasses?\b/i.test(f.b.detail)) return prerequisiteCard(f)
  if (DEPLOY_RE.test(f.combined) && !DEPLOY_NEGATIVE_RE.test(f.combined)) return deploymentCard(f)
  if (/approval|approve|permission|credential|secret|access/.test(f.combined)) return authorizationCard(f)
  return defaultCard(f, taskDescription)
}

/** When the request or its description limits action, never recommend approval; put hold first. */
function applyRestriction(body: CardBody, id: string, text: string): CardBody {
  const phrase = restrictionMatch(text)
  if (!phrase) return body
  const hold = body.options.find((o) => o.action === 'hold') ??
    option('hold', `Keep ${id} on hold; nothing is done on it until you answer again`, 'Respects the limits stated in the exact request.', `Leaves ${id} paused.`)
  return {
    ...body,
    confidence: Math.min(body.confidence, RESTRICTED_CONFIDENCE),
    recommendation:
      `The exact request for ${id}, or its tracker or plan description, restricts action ("${phrase}"). Do not treat this card as an approval: ` +
      `read the exact request above, then keep ${id} on hold or give a custom answer that stays within those limits.`,
    options: [hold, ...body.options.filter((o) => o !== hold)]
  }
}

function buildCard(b: BaseBlocker, opIndex: TrackerIndex, findPlanNote: (id: string) => string, descriptions: Record<string, string>): BlockerCard {
  const facts = cardFacts(b, opIndex, findPlanNote(b.id), descriptions[b.id])
  const restrictionText = [b.scope, descriptions[b.id] ?? '', ...facts.ticketDetails].join(' ')
  const body = applyRestriction(classifyCard(facts, descriptions[b.id]), b.id, restrictionText)
  const sentences = facts.assignees.length > 0 ? [...body.sentences, `Assigned to: ${facts.assignees.join(', ')}.`] : body.sentences
  return {
    ...b,
    businessTitle: body.businessTitle,
    confidence: body.confidence,
    recommendation: body.recommendation,
    options: body.options,
    plainSummary: sentences.join(' ')
  }
}

// ---------------------------------------------------------------- decisions

function optionSlug(raw: string, fallback: string): string {
  const slug = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || fallback
}

const MIN_RECOMMENDED_LABEL = 4

function normaliseWords(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function draftOptionLabel(key: string, value: unknown): string {
  const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  return obj ? String(obj.label || obj.title || key) : String(value)
}

/**
 * Index of the option the recommendation names: the label equals the recommendation's first
 * clause, or the recommendation starts with the whole label. -1 when none or more than one match.
 */
export function recommendedOptionIndex(labels: string[], recommendation: string): number {
  const rec = normaliseWords(recommendation)
  const head = normaliseWords(recommendation.split(/[.,;:]/)[0] || '')
  if (!rec) return -1
  const hits = labels
    .map((label, i) => ({ label: normaliseWords(label), i }))
    .filter(({ label }) => label.length >= MIN_RECOMMENDED_LABEL && (label === head || rec === label || rec.startsWith(`${label} `)))
  return hits.length === 1 ? hits[0].i : -1
}

function decisionOption(key: string, value: unknown, label: string, isRec: boolean, recommendation: string, impact: string): DocOption {
  const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  const pros = obj?.pros ? String(obj.pros) : isRec ? `Recommended path: ${recommendation}` : `Alternative approach: ${label}`
  const cons = obj?.cons
    ? String(obj.cons)
    : isRec
      ? `Impact note: ${impact || 'Verify downstream tasks.'}`
      : `Diverges from primary recommendation (${impact || 'check dependencies'}).`
  return { key, action: 'proceed', label, pros, cons, ...(isRec ? { confidence: 'Recommended' } : {}) }
}

/**
 * A decision draft's options are its own answers to choose between, so their labels are the
 * draft's option text (never other items' text). Only `proceed` is offered: a decision cannot
 * close a ticket. No option is marked Recommended when its question, evidence or recommendation restricts action.
 */
function decisionItem(d: DecisionDraft): DecisionItem {
  const rec = String(d.recommendation || '')
  const impact = String(d.impact || '')
  const id = String(d.id)
  const question = String(d.question ?? '').trim()
  const scope = question ? String(d.question) : String(d.evidence ?? '').trim() ? String(d.evidence) : unknownScope(id)
  const entries: Array<[string, unknown]> = Array.isArray(d.options)
    ? d.options.map((v, i) => [`option-${i + 1}`, v])
    : Object.entries(d.options || {}).map(([k, v], i) => [optionSlug(k, `option-${i + 1}`), v])
  const labels = entries.map(([key, value]) => draftOptionLabel(key, value))
  const restricted = restrictionMatch([question, String(d.evidence ?? ''), rec].join(' ')) !== null
  const recIndex = restricted ? -1 : recommendedOptionIndex(labels, rec)
  return {
    ...d,
    id,
    scope,
    options: entries.map(([key, value], i) => decisionOption(key, value, labels[i], i === recIndex, rec, impact))
  }
}

// ---------------------------------------------------------------- roadmap and summary

function buildRoadmap(project: string, agents: MindMapNode[], opIndex: TrackerIndex): BlockerDocument['roadmap'] {
  const inFlight: RoadmapEntry[] = []
  const backlog: RoadmapEntry[] = []
  for (const a of agents) {
    if (a.state === 'working' || a.state === 'waiting' || a.state === 'blocked') {
      inFlight.push({ id: a.branch || a.agentType || 'agent', title: a.label, status: a.state, owner: a.agentType || 'agent' })
    }
  }
  for (const [opId, row] of Object.entries(opIndex)) {
    if (!Array.isArray(row) || !opScopeMatchesProject(rowText(row, 0), project)) continue
    const status = rowText(row, 2) || 'Backlog'
    const lowerStatus = status.toLowerCase()
    if (/closed|done|rejected|resolved/.test(lowerStatus)) continue
    const entry = {
      id: /^\d+$/.test(opId) ? `OP${opId}` : opId,
      title: rowText(row, 1),
      status,
      owner: rowText(row, 3) || 'Unassigned',
      url: rowText(row, 5) || undefined
    }
    if (/progress|review|scheduled|active/.test(lowerStatus)) inFlight.push(entry)
    else backlog.push(entry)
  }
  return { inFlight, backlog }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function projectSummary(
  project: string,
  agents: Array<{ state: string }>,
  blockers: BlockerCard[],
  pendingDrafts: number,
  inFlight: RoadmapEntry[]
): string[] {
  const working = agents.filter((a) => a.state === 'working').length
  const waiting = agents.filter((a) => a.state === 'waiting' || a.state === 'blocked').length
  const completed = agents.filter((a) => a.state === 'done' || a.state === 'idle').length
  const lines = [
    `${project} currently has ${plural(working, 'active workstream')}, ${waiting} waiting for input, and ${plural(completed, 'completed session')}.`
  ]
  if (blockers.length > 0 || pendingDrafts > 0) {
    lines.push(
      `There ${blockers.length === 1 ? 'is' : 'are'} ${plural(blockers.length, 'blocked item')} and ${plural(pendingDrafts, 'pending decision')} awaiting your review.`
    )
  } else {
    lines.push('There are currently no blocked items or pending decisions requiring your sign-off.')
  }
  const topInFlight = inFlight.slice(0, 3).map((r) => stripTech(r.title)).filter(Boolean)
  if (topInFlight.length > 0) lines.push(`Active priorities underway: ${topInFlight.join('; ')}.`)
  const topBlocked = blockers.slice(0, 3).map((b) => stripTech(b.businessTitle)).filter(Boolean)
  if (topBlocked.length > 0) lines.push(`Top items on hold or blocked: ${topBlocked.join('; ')}.`)
  return lines
}

// ---------------------------------------------------------------- entry points

export async function buildBlockerDocument(input: BlockerDocumentInput): Promise<BlockerDocument> {
  const { project, brief, ledgerEvents, snapshot, opIndex } = input
  const projNode = findProjectNode(snapshot.nodes, project)
  const agentNodes = projectChildren(snapshot.nodes, projNode)
  const recentAgents = agentNodes.map((a) => ({ label: a.label, state: a.state, branch: a.branch || null }))
  const termHandles = new Set(agentNodes.map((n) => n.terminalHandle).filter(Boolean))
  const recentMessages = snapshot.messages
    .filter((m) => termHandles.has(m.from) || termHandles.has(m.to) || m.subject.toLowerCase().includes(project))
    .slice(0, RECENT_MESSAGE_LIMIT)

  const bases = (brief?.activeBlockers || []).map((id) => baseBlocker(id, ledgerEvents, opIndex))
  const findPlanNote = makePlanNoteFinder(input.planLines)
  const refs = collectReferences(input, bases, recentAgents, recentMessages)
  const taskDescriptions = await resolveDescriptions(refs, input, findPlanNote)
  const blockers = bases.map((b) => buildCard(b, opIndex, findPlanNote, taskDescriptions))
  const roadmap = buildRoadmap(project, agentNodes, opIndex)
  const pendingDrafts = brief?.pendingDrafts || []

  return {
    project,
    hasPlan: brief?.hasPlan ?? false,
    openprojectUrl: input.openprojectUrl,
    projectSummary: projectSummary(project, recentAgents, blockers, pendingDrafts.length, roadmap.inFlight),
    blockers,
    decisions: pendingDrafts.map(decisionItem),
    roadmap,
    taskDescriptions,
    recentAgents,
    recentMessages,
    recentLedger: ledgerEvents.slice(-RECENT_LEDGER_LIMIT).reverse()
  }
}

/** For each item id in the document, the option actions it offered. */
export function issuedActions(doc: Pick<BlockerDocument, 'blockers' | 'decisions'>): Map<string, Set<OptionAction>> {
  const out = new Map<string, Set<OptionAction>>()
  for (const item of [...doc.blockers, ...doc.decisions]) {
    out.set(item.id, new Set(item.options.map((o) => o.action)))
  }
  return out
}

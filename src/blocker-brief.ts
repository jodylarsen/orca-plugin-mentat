/**
 * Owner briefs for blockers and decisions.
 *
 * Briefs are written by the supervisor LLM (see BRIEF_INSTRUCTIONS) into
 * decisions/<project>.json. Mentat never writes brief text itself: it shows
 * the brief as written, checks that its cited sources exist, and reports
 * briefs that are missing or incomplete so the supervisor can fix them.
 */
import type { DecisionDraft, LedgerEvent } from './protocol'

/** Marker that tells buildCheckBody the prompt already carries the brief rules. */
export const BRIEF_RULES_MARKER = 'Owner briefs (Mentat schema)'

export function briefInstructions(decisionsDir: string): string {
  return `${BRIEF_RULES_MARKER}:
Every item waiting on the owner (a decision, approval, access, review, missing input, or a blocker only the owner can clear) needs a brief that you write yourself for that specific item. Mentat shows it as written and adds no text of its own.
- Write each brief as one entry in the JSON array ${decisionsDir}/<project>.json, keyed by the same stable "id" used in the ledger and in your messages. Update the entry when facts change. Keep the file a valid JSON array and write it atomically (temp file, then rename).
- Fields: "id"; "title" (at most 10 plain words); "summary" (2-4 sentences: what is blocked, why it cannot proceed without the owner, what waits on it); "context" (the background needed to decide without opening anything else: current state, what was already tried or decided, constraints); "question" (the one decision or action asked of the owner); "options" (2-4 real alternatives, each {"label", "pros", "cons"}; add "action": "close" only to an option that closes the tracker issue); "recommendation" (which option and why, starting "Option N:"); "tasks"; "impact"; "parallel" (what continues meanwhile); "evidence"; "waiting_on"; "since" (ISO 8601); "sources" (every message id, commit SHA, PR or issue reference, file path and URL the facts come from; write each as a bare value: msg_<id>, a commit SHA, owner/repo#N or owner/repo!N, a tracker key such as OP123 or ABC-12, a path, or a full URL); "verified_at" (ISO 8601 time you checked them).
- No fabricated content. Every statement must come from a source you read this check and list in "sources". If something is unknown, write "unknown" and what would establish it. Do not invent options, pros, cons, deadlines or confidence figures. Do not add a "keep on hold" option; Mentat always offers one.
- Verify before writing: re-read each cited message, commit, PR, issue and file, and confirm the item is still waiting (no answer in the ledger, not resolved upstream). Mentat checks that cited message ids, commits and files exist and flags any it cannot find.
- For an item raised by an agent that reports it is blocked or waiting on the owner, add "terminal" with that agent's terminal handle so Mentat links the brief to the agent.
- Write the brief no later than the check in which you record the blocker or send the question. Mentat lists items whose brief is missing or incomplete at the start of each check; fix those first.`
}

export type SourceKind = 'message' | 'commit' | 'file' | 'url' | 'ticket' | 'other'
export type SourceStatus = 'found' | 'not-found' | 'unchecked'

export interface BriefSource {
  ref: string
  kind: SourceKind
  status: SourceStatus
}

export interface BriefOption {
  label: string
  pros?: string
  cons?: string
  action?: 'proceed' | 'close'
  recommended: boolean
}

export interface SourceMessage {
  id: string
  subject: string
  body: string
  from: string
  to: string
  at: number
}

export interface BriefFact {
  label: string
  text: string
}

export type BriefStatus = 'complete' | 'incomplete' | 'missing'

export interface AgentRef {
  handle: string
  host: string
  label: string
  state: 'blocked' | 'waiting'
  /** The agent's own latest message, as written. */
  message: string
}

export interface BlockerView {
  id: string
  kind: 'blocker' | 'decision' | 'agent'
  agent?: AgentRef
  briefStatus: BriefStatus
  problems: string[]
  title?: string
  summary?: string
  context?: string
  question?: string
  options: BriefOption[]
  recommendation?: string
  facts: BriefFact[]
  sources: BriefSource[]
  verifiedAt?: string
  blockDetail?: string
  sourceMessages: SourceMessage[]
  history: Array<{ kind: string; at: number; detail: string }>
  url?: string
  triageComment?: string
}

export interface SourceCheckers {
  messageExists: (id: string) => boolean
  commitExists: (sha: string) => Promise<boolean>
  fileExists: (p: string) => boolean
  ticketExists: (ref: string) => boolean
}

const MESSAGE_RE = /\bmsg_[0-9a-f]{6,}\b/gi
const MIN_OPTIONS = 2

function text(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim() || undefined
  if (Array.isArray(v)) {
    const joined = v.map((x) => String(x).trim()).filter(Boolean).join(', ')
    return joined || undefined
  }
  return undefined
}

function stringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  if (typeof v === 'string' && v.trim()) return [v.trim()]
  return []
}

export function findMessageIds(source: string): string[] {
  return Array.from(new Set(Array.from(String(source || '').matchAll(MESSAGE_RE), (m) => m[0])))
}

export function classifySource(ref: string): SourceKind {
  const r = ref.trim()
  if (/^msg_[0-9a-f]{6,}$/i.test(r)) return 'message'
  if (/^https?:\/\//i.test(r)) return 'url'
  if (/^[0-9a-f]{7,40}$/i.test(r) && /[a-f]/i.test(r)) return 'commit'
  if (
    /^(?:OP|WP)[ #:-]*\d+$/i.test(r) ||
    /^[A-Z][A-Z0-9]+-\d+$/.test(r) ||
    /^#\d+$/.test(r) ||
    /^[\w.-]+\/[\w.-]+[#!]\d+$/.test(r)
  ) {
    return 'ticket'
  }
  if (r.includes('/') || /\.[a-z0-9]{1,8}$/i.test(r)) return 'file'
  return 'other'
}

/** The option index the recommendation names ("Option 2: ..." or "2, because ..."), if any. */
function recommendedIndex(recommendation: string | undefined, labels: string[]): number {
  if (!recommendation) return -1
  const byNumber = recommendation.match(/^\s*(?:option\s*)?\(?(\d+)\)?(?=[\s.,:;)]|$)/i)
  if (byNumber) {
    const idx = Number(byNumber[1]) - 1
    return idx >= 0 && idx < labels.length ? idx : -1
  }
  const rec = recommendation.toLowerCase()
  return labels.findIndex((l) => {
    const label = l.toLowerCase()
    return Boolean(label) && rec.startsWith(label) && !/[a-z0-9]/.test(rec.charAt(label.length))
  })
}

export function normalizeOptions(raw: unknown, recommendation?: string): BriefOption[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : []
  const base = list
    .map((o) => {
      if (o && typeof o === 'object') {
        const obj = o as Record<string, unknown>
        const label = text(obj.label) ?? text(obj.title)
        if (!label) return null
        return {
          label,
          pros: text(obj.pros),
          cons: text(obj.cons),
          action: obj.action === 'close' ? ('close' as const) : ('proceed' as const),
          explicit: obj.recommended === true
        }
      }
      const label = text(o)
      return label ? { label, pros: undefined, cons: undefined, action: 'proceed' as const, explicit: false } : null
    })
    .filter((o): o is NonNullable<typeof o> => o !== null)
  const anyExplicit = base.some((o) => o.explicit)
  const recIdx = anyExplicit ? -1 : recommendedIndex(recommendation, base.map((o) => o.label))
  return base.map(({ explicit, ...o }, i) => ({ ...o, recommended: anyExplicit ? explicit : i === recIdx }))
}

/** Fields the brief rules require; legacy drafts without them are shown but flagged. */
export function briefProblems(draft: DecisionDraft | undefined): string[] {
  if (!draft) return ['no brief written']
  const d = draft as unknown as Record<string, unknown>
  const problems: string[] = []
  for (const key of ['summary', 'context', 'question', 'recommendation', 'verified_at']) {
    if (!text(d[key])) problems.push(`no ${key.replace('_', ' ')}`)
  }
  if (normalizeOptions(d.options).length < MIN_OPTIONS) problems.push(`fewer than ${MIN_OPTIONS} options`)
  if (stringList(d.sources).length === 0) problems.push('no sources')
  return problems
}

export interface BuildViewInput {
  id: string
  kind?: 'blocker' | 'decision' | 'agent'
  agent?: AgentRef
  draft?: DecisionDraft
  blockDetail?: string
  url?: string
  triageComment?: string
  ledgerEvents: LedgerEvent[]
  messages: Map<string, SourceMessage>
  sourceStatus?: Map<string, SourceStatus>
}

/** Message ids a view should show: cited by the brief, the blocker note, or a ledger event for this id. */
export function referencedMessageIds(input: Omit<BuildViewInput, 'messages'>): string[] {
  const d = (input.draft ?? {}) as unknown as Record<string, unknown>
  const related = input.ledgerEvents.filter((e) => (e.ids || []).map(String).includes(input.id))
  const haystack = [
    input.blockDetail ?? '',
    input.agent?.message ?? '',
    stringList(d.sources).join(' '),
    text(d.evidence) ?? '',
    ...related.map((e) => e.detail)
  ].join(' ')
  return findMessageIds(haystack)
}

export function buildBlockerView(input: BuildViewInput): BlockerView {
  const d = input.draft as unknown as Record<string, unknown> | undefined
  const related = input.ledgerEvents.filter((e) => (e.ids || []).map(String).includes(input.id))
  const sourceMessages = referencedMessageIds(input)
    .map((id) => input.messages.get(id))
    .filter((m): m is SourceMessage => Boolean(m))
  const base = {
    id: input.id,
    kind: input.kind ?? 'blocker',
    agent: input.agent,
    blockDetail: input.blockDetail,
    sourceMessages,
    history: related.map((e) => ({ kind: e.kind, at: e.at, detail: e.detail })),
    url: input.url,
    triageComment: input.triageComment
  }
  if (!d) {
    return { ...base, briefStatus: 'missing', problems: briefProblems(undefined), options: [], facts: [], sources: [] }
  }

  const recommendation = text(d.recommendation)
  const facts: BriefFact[] = (
    [
      ['Waiting on', d.waiting_on],
      ['Since', d.since],
      ['Affected tasks', d.tasks],
      ['Impact', d.impact],
      ['Parallel work', d.parallel],
      ['Evidence', d.evidence]
    ] as Array<[string, unknown]>
  )
    .map(([label, v]) => ({ label, text: text(v) ?? '' }))
    .filter((f) => f.text)

  const sources = stringList(d.sources).map((ref) => ({
    ref,
    kind: classifySource(ref),
    status: input.sourceStatus?.get(ref) ?? ('unchecked' as SourceStatus)
  }))
  const notFound = sources.filter((s) => s.status === 'not-found').map((s) => s.ref)
  const problems = [...briefProblems(input.draft), ...(notFound.length ? [`sources not found: ${notFound.join(', ')}`] : [])]

  return {
    ...base,
    briefStatus: problems.length === 0 ? 'complete' : 'incomplete',
    problems,
    title: text(d.title),
    summary: text(d.summary),
    context: text(d.context),
    question: text(d.question),
    options: normalizeOptions(d.options, recommendation),
    recommendation,
    facts,
    sources,
    verifiedAt: text(d.verified_at)
  }
}

/** Check each cited source; URLs and unrecognised references stay unchecked. */
export async function verifySources(refs: string[], checkers: SourceCheckers): Promise<Map<string, SourceStatus>> {
  const out = new Map<string, SourceStatus>()
  await Promise.all(
    Array.from(new Set(refs)).map(async (ref) => {
      const kind = classifySource(ref)
      let status: SourceStatus = 'unchecked'
      try {
        if (kind === 'message') status = checkers.messageExists(ref) ? 'found' : 'not-found'
        else if (kind === 'commit') status = (await checkers.commitExists(ref)) ? 'found' : 'not-found'
        else if (kind === 'file' && !/[*?{}]/.test(ref)) status = checkers.fileExists(ref) ? 'found' : 'not-found'
        else if (kind === 'ticket' && checkers.ticketExists(ref)) status = 'found'
      } catch {
        status = 'unchecked'
      }
      out.set(ref, status)
    })
  )
  return out
}

export interface BriefGap {
  project: string
  id: string
  problems: string[]
}

/** The brief linked to an agent by its terminal handle, if any. */
export function draftForAgent(drafts: DecisionDraft[], handle: string): DecisionDraft | undefined {
  return drafts.find((d) => text((d as unknown as Record<string, unknown>).terminal) === handle)
}

/** Agents that report they are blocked but that no brief names by terminal handle. */
export function agentBlockerGaps(agents: AgentRef[], drafts: DecisionDraft[]): BriefGap[] {
  return agents
    .filter((a) => a.state === 'blocked' && !draftForAgent(drafts, a.handle))
    .map((a) => ({
      project: `agent "${a.label}"`,
      id: a.handle,
      problems: ['reports it is blocked', 'no brief written; add one with "terminal" set to this handle']
    }))
}

/** Prompt note listing owner items whose brief is missing or incomplete; empty when none. */
export function formatBriefGapNote(gaps: BriefGap[], max = 20): string {
  if (gaps.length === 0) return ''
  const lines = gaps.slice(0, max).map((g) => `- ${g.project} ${g.id}: ${g.problems.join('; ')}`)
  const more = gaps.length > max ? `\n- and ${gaps.length - max} more` : ''
  return `Owner briefs missing or incomplete. Write or fix these this check, following "${BRIEF_RULES_MARKER}":\n${lines.join('\n')}${more}`
}

/** Pending decisions that are not the brief of an active blocker with the same id. */
export function separateDecisionCount(
  briefings: Array<{ activeBlockers: string[]; pendingDrafts: Array<{ id?: unknown }> }>
): number {
  return briefings.reduce(
    (acc, b) => acc + b.pendingDrafts.filter((d) => !b.activeBlockers.includes(String(d.id))).length,
    0
  )
}

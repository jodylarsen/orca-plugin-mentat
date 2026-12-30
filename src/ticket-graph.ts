/**
 * Checks a breakdown of work into tickets and puts them in the order they are published in
 * (docs/tickets-and-prs.md). Pure. It refuses and never repairs: what is published is what was sent.
 * Node runs this without Orca's loader (the MCP server imports it): `node:` builtins and `.ts` suffixes only.
 */

export const MAX_TICKETS = 100
export const MAX_TITLE_CHARS = 200
export const MAX_BUILD_CHARS = 20_000
export const MAX_ACCEPTANCE = 50
export const MAX_CRITERION_CHARS = 500
/** The most blockers GitHub takes for one issue. */
export const MAX_BLOCKERS = 50
export const MAX_PARENT_CHARS = 300
export const TICKET_KEY_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$'
const KEY_RE = new RegExp(TICKET_KEY_PATTERN)
const MAX_PROBLEMS = 40
/** Control characters other than tab, line feed and carriage return. */
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/
const LINE_BREAK_RE = /[\n\r\u2028\u2029]/

export interface Ticket {
  key: string
  title: string
  whatToBuild: string
  acceptance: readonly string[]
  /** Keys of the tickets that must be done before this one starts. */
  blockedBy: readonly string[]
}

export interface Breakdown {
  /** Blockers first, otherwise in the order given. */
  tickets: readonly Ticket[]
  parent?: string
}

export type TicketCheck = { ok: true; breakdown: Breakdown } | { ok: false; problems: string[] }

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const shown = (x: unknown): string => JSON.stringify(String(x).slice(0, 60))

/** What is wrong with one text, or null. */
export function textProblem(value: unknown, name: string, max: number, oneLine: boolean): string | null {
  if (typeof value !== 'string' || value.trim() === '') return `${name} is required`
  if (value.length > max) return `${name} is longer than ${max} characters`
  if (oneLine && LINE_BREAK_RE.test(value)) return `${name} must be one line`
  return CONTROL_RE.test(value) ? `${name} has control characters` : null
}

const unknownFields = (value: Record<string, unknown>, allowed: readonly string[], where: string): string[] =>
  Object.keys(value).filter((k) => !allowed.includes(k)).map((k) => `${where} takes no field ${shown(k)}; it takes ${allowed.join(', ')}`)

function ticketProblems(raw: unknown, index: number): string[] {
  if (!isRecord(raw)) return [`ticket ${index + 1} must be an object`]
  const hasKey = typeof raw.key === 'string' && KEY_RE.test(raw.key)
  const name = hasKey ? (raw.key as string) : `ticket ${index + 1}`
  const found: (string | null)[] = [
    hasKey ? null : 'key must be 1 to 40 letters, digits, "-" or "_", starting with a letter or digit',
    textProblem(raw.title, 'title', MAX_TITLE_CHARS, true),
    textProblem(raw.whatToBuild, 'whatToBuild', MAX_BUILD_CHARS, false)
  ]
  if (!Array.isArray(raw.acceptance) || raw.acceptance.length === 0) found.push('at least one acceptance criterion is required')
  else if (raw.acceptance.length > MAX_ACCEPTANCE) found.push(`at most ${MAX_ACCEPTANCE} acceptance criteria are taken`)
  else found.push(...raw.acceptance.map((c, i) => textProblem(c, `acceptance criterion ${i + 1}`, MAX_CRITERION_CHARS, true)))
  if (!Array.isArray(raw.blockedBy) || raw.blockedBy.some((k) => typeof k !== 'string')) found.push('blockedBy must be a list of ticket keys; an empty list when nothing blocks it')
  else if (raw.blockedBy.length > MAX_BLOCKERS) found.push(`blockedBy takes at most ${MAX_BLOCKERS} keys`)
  return [...unknownFields(raw, ['key', 'title', 'whatToBuild', 'acceptance', 'blockedBy'], name), ...found.filter((p) => p !== null).map((p) => `${name}: ${p}`)]
}

function edgeProblems(tickets: readonly Ticket[]): string[] {
  const keys = new Set(tickets.map((t) => t.key))
  const repeated = [...keys].filter((key) => tickets.filter((t) => t.key === key).length > 1).map((key) => `key ${shown(key)} is used by more than one ticket`)
  const edges = tickets.flatMap((t) =>
    [...new Set(t.blockedBy)].flatMap((blocker) => {
      if (blocker === t.key) return [`${t.key}: a ticket cannot block itself`]
      if (!keys.has(blocker)) return [`${t.key}: blockedBy names ${shown(blocker)}, which is no ticket of this breakdown`]
      return t.blockedBy.filter((b) => b === blocker).length > 1 ? [`${t.key}: blockedBy names ${shown(blocker)} twice`] : []
    })
  )
  return [...repeated, ...edges]
}

/** Blockers first; of the tickets that are free, the one given first. `left` holds what a cycle keeps from being placed. */
function inOrder(tickets: readonly Ticket[]): { order: Ticket[]; left: Ticket[] } {
  const order: Ticket[] = []
  const placed = new Set<string>()
  let left = [...tickets]
  for (;;) {
    const next = left.find((t) => t.blockedBy.every((b) => placed.has(b)))
    if (!next) return { order, left }
    order.push(next)
    placed.add(next.key)
    left = left.filter((t) => t !== next)
  }
}

/** One cycle among tickets that each still wait for another of them. */
function cycleText(left: readonly Ticket[]): string {
  const byKey = new Map(left.map((t) => [t.key, t]))
  const path: string[] = []
  let at = left[0]
  while (!path.includes(at.key)) {
    path.push(at.key)
    at = byKey.get(at.blockedBy.find((b) => byKey.has(b)) as string) as Ticket
  }
  const cycle = [...path.slice(path.indexOf(at.key)), at.key]
  return `the tickets block each other in a circle: ${cycle.slice(1).map((key, i) => `${cycle[i]} is blocked by ${key}`).join(', ')}`
}

const bounded = (problems: string[]): string[] => (problems.length <= MAX_PROBLEMS ? problems : [...problems.slice(0, MAX_PROBLEMS), `${problems.length - MAX_PROBLEMS} more problems are not listed`])

export function checkTickets(input: unknown): TicketCheck {
  if (!isRecord(input)) return { ok: false, problems: ['a breakdown must be an object with a list "tickets"'] }
  const { tickets: raw, parent } = input
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, problems: ['tickets must be a list of at least one ticket'] }
  if (raw.length > MAX_TICKETS) return { ok: false, problems: [`a breakdown may have at most ${MAX_TICKETS} tickets`] }
  const parentProblem = parent === undefined ? null : textProblem(parent, 'parent', MAX_PARENT_CHARS, true)
  const shape = [...unknownFields(input, ['tickets', 'parent'], 'the breakdown'), ...(parentProblem ? [parentProblem] : []), ...raw.flatMap(ticketProblems)]
  // Edges are read only of tickets whose key and blockers have the right shape; the others are reported already.
  const readable = raw.filter((t): t is Ticket => isRecord(t) && typeof t.key === 'string' && KEY_RE.test(t.key) && Array.isArray(t.blockedBy) && t.blockedBy.every((b) => typeof b === 'string'))
  const edges = readable.length === raw.length ? edgeProblems(readable) : []
  if (shape.length + edges.length > 0) return { ok: false, problems: bounded([...shape, ...edges]) }
  const { order, left } = inOrder(readable)
  if (left.length > 0) return { ok: false, problems: [cycleText(left)] }
  const tickets = order.map(({ key, title, whatToBuild, acceptance, blockedBy }) => ({ key, title, whatToBuild, acceptance: [...acceptance], blockedBy: [...blockedBy] }))
  return { ok: true, breakdown: { tickets, ...(parent === undefined ? {} : { parent: parent as string }) } }
}

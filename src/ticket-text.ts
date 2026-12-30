/**
 * The text of a published ticket: a local file or a GitHub issue, by the templates of the `to-tickets`
 * skill. Pure: the words are the agent's, the shape is this module's (docs/tickets-and-prs.md).
 * Node runs this without Orca's loader.
 */
import type { Ticket } from './ticket-graph.ts'

const NO_BLOCKERS = 'None (can start immediately)'
const MAX_SLUG_CHARS = 60

/** A file name's part from a title: small letters, digits and hyphens; '' when the title has none of them. */
export const slugOf = (title: string): string =>
  title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, MAX_SLUG_CHARS).replace(/-+$/, '')

/** The numbers of the tickets, `01` first; as wide as the last one needs, and at least two digits. */
export const ticketNumber = (index: number, total: number): string => String(index + 1).padStart(Math.max(2, String(total).length), '0')

const checklist = (ticket: Ticket): string => ticket.acceptance.map((c) => `- [ ] ${c.trim()}`).join('\n')

export interface TicketFile {
  name: string
  text: string
}

/** One file per ticket. `tickets` are in publishing order, blockers first. */
export function localTickets(tickets: readonly Ticket[], parent?: string): TicketFile[] {
  const label = new Map(tickets.map((t, i) => [t.key, `${ticketNumber(i, tickets.length)} (${t.title.trim()})`]))
  return tickets.map((t, i) => {
    const number = ticketNumber(i, tickets.length)
    const sections = [
      `# ${number}: ${t.title.trim()}`,
      ...(parent === undefined ? [] : [`**Parent:** ${parent.trim()}`]),
      `**What to build:** ${t.whatToBuild.trim()}`,
      `**Blocked by:** ${t.blockedBy.map((key) => label.get(key)).join(', ') || NO_BLOCKERS}`,
      '**Status:** ready',
      checklist(t)
    ]
    return { name: `${number}-${slugOf(t.title) || t.key.toLowerCase()}.md`, text: `${sections.join('\n\n')}\n` }
  })
}

const MARKER_HASH_CHARS = 16
export const ticketMarkerStart = (run: string, key: string): string => `<!-- mentat-ticket ${run} ${key} `
/** An invisible line that tells one publishing of one ticket with one text (`hash`) from every other issue of the repository. */
export const ticketMarker = (run: string, key: string, hash: string): string => `${ticketMarkerStart(run, key)}${hash.slice(0, MARKER_HASH_CHARS)} -->`

export function issueBody(ticket: Ticket, blockers: readonly number[], marker: string, parent?: string): string {
  const sections = [
    ...(parent === undefined ? [] : [`## Parent\n\n${parent.trim()}`]),
    `## What to build\n\n${ticket.whatToBuild.trim()}`,
    `## Acceptance criteria\n\n${checklist(ticket)}`,
    `## Blocked by\n\n${blockers.length ? blockers.map((n) => `- #${n}`).join('\n') : NO_BLOCKERS}`,
    marker
  ]
  return `${sections.join('\n\n')}\n`
}

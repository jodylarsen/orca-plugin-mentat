/**
 * The ticket tools of the `mentat` MCP server (docs/tickets-and-prs.md). The agent writes the words of the
 * tickets; code checks the graph, orders it, writes the text around the words and publishes.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import path from 'node:path'
import { publishTarget, type ForgeIo } from './forge-origin.ts'
import { refuseOutward, type GhRunner } from './github-cli.ts'
import type { GitRunner } from './pr-review-work-git.ts'
import { publicText, refuseSecrets } from './public-text.ts'
import { TaskRefused, type TaskScope } from './task-store.ts'
import { SLUG_PATTERN, ticketFolder, withFolderLock, writeTicketFiles } from './ticket-folder.ts'
import { MAX_ACCEPTANCE, MAX_BLOCKERS, MAX_BUILD_CHARS, MAX_CRITERION_CHARS, MAX_PARENT_CHARS, MAX_TICKETS, MAX_TITLE_CHARS, TICKET_KEY_PATTERN, checkTickets, type Breakdown } from './ticket-graph.ts'
import { forgejoTracker } from './ticket-forgejo.ts'
import { githubTracker } from './ticket-github.ts'
import { publishIssues } from './ticket-publish.ts'
import { localTickets } from './ticket-text.ts'
import type { ToolDefinition, ToolGroup } from './tool-group.ts'

export interface TicketToolsIo {
  /** The state folder of Mentat. */
  stateDir: string
  /** Where the calling session works. Worked out by the server, never taken from the call. */
  scope: () => Promise<TaskScope>
  now: () => number
  git: GitRunner
  gh: GhRunner
  /** The forge in the owner's settings, for an `origin` that is not on github.com. */
  forge: ForgeIo
  /** Secrets of this machine that must not be sent out. Throws `TaskRefused` when one is configured and cannot be read. */
  knownSecrets: () => readonly string[]
  /** Why this session may send nothing out, or null (`outwardProblem` of task-mcp.ts). */
  outwardProblem: () => Promise<string | null>
}

const TARGETS = ['files', 'github', 'forgejo'] as const

const breakdownProperties = {
  tickets: {
    type: 'array',
    minItems: 1,
    maxItems: MAX_TICKETS,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'title', 'whatToBuild', 'acceptance', 'blockedBy'],
      properties: {
        key: { type: 'string', pattern: TICKET_KEY_PATTERN, description: 'Your own short name for the ticket, which blockedBy of the others uses.' },
        title: { type: 'string', maxLength: MAX_TITLE_CHARS },
        whatToBuild: { type: 'string', maxLength: MAX_BUILD_CHARS, description: 'The end-to-end behaviour this ticket makes work, from the user\'s perspective.' },
        acceptance: { type: 'array', minItems: 1, maxItems: MAX_ACCEPTANCE, items: { type: 'string', maxLength: MAX_CRITERION_CHARS }, description: 'Each a check that can be run, on one line.' },
        blockedBy: { type: 'array', maxItems: MAX_BLOCKERS, items: { type: 'string' }, description: 'Keys of the tickets that must be done first; an empty list when there are none.' }
      }
    }
  },
  parent: { type: 'string', maxLength: MAX_PARENT_CHARS, description: 'The title and reference of the issue or spec this breakdown comes from.' }
}

export const TICKET_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'tickets_check',
    title: 'Check a ticket breakdown',
    description:
      'Checks a breakdown of work into tickets and publishes nothing: unique keys, known blockers, no circle, a title and at least one acceptance criterion each, sizes. ' +
      'Returns { ok: true, order } with the tickets in publishing order, blockers first, or { ok: false, problems } with every problem found.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', additionalProperties: false, required: ['tickets'], properties: breakdownProperties }
  },
  {
    name: 'tickets_publish',
    title: 'Publish a ticket breakdown',
    description:
      'Checks the breakdown as tickets_check does and publishes it, blockers first. target "files" writes one file per ticket under .scratch/<slug>/issues/ of your worktree and never writes over one. ' +
      'target "github" makes one issue per ticket in the repository that origin names, which must be on github.com; target "forgejo" does the same on the Forgejo forge the owner has set, which origin must be on. ' +
      'Calling it again with the same arguments makes nothing twice; when the answer is status "incomplete", do that. Status "published_with_problems" means every issue is made and names its blockers, and the tracker refused some of its own blocked-by edges for good: report failed_edges and do not call again. Published issues are not changed.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['target', 'slug', 'tickets'],
      properties: { target: { type: 'string', enum: [...TARGETS] }, slug: { type: 'string', pattern: SLUG_PATTERN, description: 'The short name of the feature.' }, ...breakdownProperties }
    }
  }
]

function checked(input: Record<string, unknown>): Breakdown {
  const check = checkTickets(input)
  if (!check.ok) throw new TaskRefused(`Nothing was published. The breakdown has problems:\n- ${check.problems.join('\n- ')}`)
  return check.breakdown
}

export function createTicketTools(io: TicketToolsIo): ToolGroup {
  async function publish({ target, slug, ...input }: Record<string, unknown>): Promise<unknown> {
    if (target !== 'files' && target !== 'github' && target !== 'forgejo') throw new TaskRefused('target must be "files", "github" or "forgejo"')
    const breakdown = checked(input)
    const scope = await io.scope()
    if (scope.project === '(none)') throw new TaskRefused('this session works in no git work tree, so there is no place to publish tickets from')
    const root = scope.worktreePath
    if (target === 'files') {
      const files = localTickets(breakdown.tickets, breakdown.parent).map((f) => ({ ...f, text: publicText(f.text) }))
      for (const file of files) refuseSecrets(file.text, `Ticket ${file.name}`, io.knownSecrets())
      const folder = ticketFolder(root, slug)
      const written = await withFolderLock(folder, async () => writeTicketFiles(folder, files))
      return { status: 'published', files: written.map((file, i) => ({ key: breakdown.tickets[i].key, path: path.relative(root, file).split(path.sep).join('/') })) }
    }
    await refuseOutward(io.outwardProblem, 'tickets_publish')
    const place = await publishTarget(io.git, root, 'tickets_publish', io.forge)
    if (place.forge !== target) throw new TaskRefused(`target is ${JSON.stringify(target)}, and origin is on ${place.forge === 'github' ? 'github.com' : `the forge at ${place.host}`}. Nothing was published: use target ${JSON.stringify(place.forge)}, or "files".`)
    const tracker = place.forge === 'github' ? githubTracker(place.repo, (args, timeoutMs) => io.gh(args, root, timeoutMs)) : forgejoTracker(place)
    const folder = ticketFolder(root, slug)
    return withFolderLock(folder, (lock) => publishIssues({ stateDir: io.stateDir, tracker, now: io.now, knownSecrets: io.knownSecrets, isMine: lock.isMine }, folder, breakdown))
  }

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name === 'tickets_publish') return publish(args)
    if (name !== 'tickets_check') throw new TaskRefused(`there is no ticket tool ${name.slice(0, 60)}`)
    const check = checkTickets(args)
    return check.ok ? { ok: true, order: check.breakdown.tickets.map(({ key, title, blockedBy }) => ({ key, title, blockedBy })) } : check
  }

  return {
    definitions: TICKET_TOOL_DEFINITIONS,
    instructions: 'Publish a breakdown of work into tickets with tickets_check and tickets_publish, as the to-tickets skill says.',
    call
  }
}

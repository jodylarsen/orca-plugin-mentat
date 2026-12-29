/**
 * What the owner is told about the forges (docs/session-driver.md section 7): the lines on the Driver
 * tab, a journal line when a failure starts, changes or ends, and one notification for each outage that
 * lasts, also one that began before the first answer. Pure: the runner reads the counts and does the telling.
 */
import { FORGE_FAILURES, MAX_FORGE_HOSTS, mainFailure } from './driver-forge-reads'
import type { ForgeFailure, ForgeHealth, ForgeHostReads, ForgeHostView } from './driver-forge-types'

/** Passes in a row without any answer after which the owner is notified, once (`told`): the next notification needs an answer first. */
export const SILENT_PASSES_TO_NOTIFY = 3

const NO_COUNTS = { answered: 0, unreachable: 0, refused: 0, limited: 0, notUnderstood: 0, notSetUp: 0 } as const

const requestsOf = (reads: ForgeHostReads): number => reads.answered + failedOf(reads)
const failedOf = (reads: ForgeHostReads): number => FORGE_FAILURES.reduce((sum, f) => sum + reads[f], 0)

const WHAT: Record<ForgeFailure, string> = {
  unreachable: 'could not be reached in the last pass',
  refused: 'refused the driver in the last pass',
  limited: 'limited the number of requests in the last pass',
  notUnderstood: 'gave answers the driver could not read in the last pass'
}

/** The problem line about one forge, or null when it answered everything or was not asked. */
export function forgeProblem(reads: ForgeHostReads): string | null {
  const main = mainFailure(reads)
  if (!main) return null
  const failed = failedOf(reads)
  const others = failed - reads[main]
  const also = others > 0 ? ` ${others} more failed in another way.` : ''
  const rest = reads.answered === 0 ? 'Pull request, CI and review facts are unknown until it answers.' : 'The pull request, CI and review facts it did not give are unknown.'
  return `The forge at ${reads.host} ${WHAT[main]} (${reads[main]} of ${requestsOf(reads)} requests)${reads.reason ? `: ${reads.reason}` : ''}.${also} ${rest}`
}

/** What is worth knowing about a forge and is no fault of it, or null. */
function forgeNote({ host, notSetUp, requiredUnread }: ForgeHostReads, why: string): string | null {
  if (notSetUp > 0) return `No forge is set up for ${host}${why}; pull requests there are not read.`
  if (!requiredUnread) return null
  const what = requiredUnread === 403
    ? `The token for ${host} may not read which checks are required (HTTP 403).`
    : `${host} did not say which checks are required (HTTP 404): the base branch has no protection, or the token may not read it.`
  return `${what} CI is judged from the checks that reported.`
}

/** What the tab shows: the hosts the last pass had to do with. */
export function forgeViews(reads: readonly ForgeHostReads[]): ForgeHostView[] {
  return reads
    .filter((r) => requestsOf(r) + r.notSetUp > 0)
    .map((r) => {
      const { host, answered, unreachable, refused, limited, notUnderstood, notSetUp, reason } = r
      const problem = forgeProblem(r)
      const why = reason && !problem ? ` (${reason})` : ''
      const note = forgeNote(r, why)
      return { host, answered, unreachable, refused, limited, notUnderstood, notSetUp, ...(reason ? { reason } : {}), ...(problem ? { problem } : {}), ...(note ? { note } : {}) }
    })
}

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0

/** The entries of a stored heartbeat that can be used. Losing one costs a repeated line, nothing else. */
export function storedForges(value: unknown): ForgeHealth[] {
  if (!Array.isArray(value)) return []
  return (value as unknown[]).filter((entry): entry is ForgeHealth => {
    if (typeof entry !== 'object' || entry === null) return false
    const { host, reason, condition, silentPasses, ...rest } = entry as Record<string, unknown>
    const counts = Object.keys(NO_COUNTS).map((key) => rest[key])
    const isKnown = condition === undefined || (FORGE_FAILURES as readonly unknown[]).includes(condition)
    return typeof host === 'string' && (reason === undefined || typeof reason === 'string') && isKnown && [...counts, silentPasses].every(isCount)
  })
}

/** A forge that was not asked in this pass: nothing is known anew. */
function notAsked({ host, condition, silentPasses, heard, told }: ForgeHealth): ForgeHealth {
  return { host, ...NO_COUNTS, silentPasses, ...(condition ? { condition } : {}), ...(heard ? { heard } : {}), ...(told ? { told } : {}) }
}

export const forgesNotAsked = (stored: unknown): ForgeHealth[] => storedForges(stored).map(notAsked)

export interface ForgeNews {
  host: string
  text: string
}

interface Tracked {
  health: ForgeHealth
  journal?: string
  notify?: string
}

function trackOne(reads: ForgeHostReads, before: ForgeHealth | undefined): Tracked {
  const { condition: was, silentPasses = 0, heard = false, told = false } = before ?? {}
  // Without a request, as when every answer was still in the cache, nothing was learned.
  if (requestsOf(reads) === 0) return { health: { ...reads, silentPasses, ...(was ? { condition: was } : {}), ...(heard ? { heard } : {}), ...(told ? { told } : {}) } }
  const condition = mainFailure(reads)
  const silent = reads.answered === 0 ? silentPasses + 1 : 0
  const problem = forgeProblem(reads)
  // The heartbeat keeps that it was told, so neither a longer outage nor a restart repeats it.
  const isDue = silent >= SILENT_PASSES_TO_NOTIFY && !told && problem !== null
  const since = heard ? `No answer for ${silent} passes in a row.` : `No answer since the driver first asked (${silent} passes in a row).`
  const health: ForgeHealth = { ...reads, silentPasses: silent, ...(condition ? { condition } : {}), ...(heard || reads.answered > 0 ? { heard: true } : {}), ...(isDue || (told && silent > 0) ? { told: true } : {}) }
  const line = condition === was ? undefined : (problem ?? `The forge at ${reads.host} ${heard ? 'answers again' : 'answers'} (${reads.answered} requests).`)
  return { health, ...(line ? { journal: line } : {}), ...(isDue ? { notify: `${since} ${problem}` } : {}) }
}

/** The state after a pass, and what is news about it. `stored` is the state the last heartbeat has. */
export function trackForges(stored: unknown, reads: readonly ForgeHostReads[]): { forges: ForgeHealth[]; journal: ForgeNews[]; notify: ForgeNews[] } {
  const before = new Map(storedForges(stored).map((f) => [f.host, f]))
  const tracked = reads.map((r) => trackOne(r, before.get(r.host)))
  const asked = new Set(reads.map((r) => r.host))
  const others = [...before.values()].filter((f) => !asked.has(f.host)).map(notAsked)
  const told = (pick: (t: Tracked) => string | undefined): ForgeNews[] => tracked.flatMap((t) => (pick(t) ? [{ host: t.health.host, text: pick(t)! }] : []))
  return { forges: [...tracked.map((t) => t.health), ...others].slice(0, MAX_FORGE_HOSTS), journal: told((t) => t.journal), notify: told((t) => t.notify) }
}

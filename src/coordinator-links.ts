/**
 * Whose workers there are, and the one rule by which a paused coordinator pauses them: the mind map draws
 * them as paused and the driver holds them (docs/session-driver.md section 6). A worker is paused when the
 * session that coordinates it is, or that one's coordinator, and so on.
 */

/** The projects the mind map makes up for sessions Orca places in no repository. */
export const FOLDER_AGENTS_LABEL = 'Workspace & Folder Agents'
export const HIDDEN_FOLDER_AGENTS_LABEL = 'Hidden Folder Agents'

/** By the terminal handle of a worker, that of its coordinator. */
export type CoordinatorLinks = ReadonlyMap<string, string>

export interface Coordinator {
  handle: string
  /** The projects its session may belong to: a pause of one of them pauses it. Empty when it is not listed. */
  projects: readonly string[]
}

/** By the terminal handle of a worker. */
export type Coordinators = ReadonlyMap<string, Coordinator>

/** Whether a coordinator of the session at `handle`, at any distance, is paused. Links that go round end. */
export function isPausedWithCoordinator(handle: string, coordinators: Coordinators, isPaused: (coordinator: Coordinator) => boolean, seen: ReadonlySet<string> = new Set()): boolean {
  const coordinator = coordinators.get(handle)
  if (!coordinator || seen.has(handle)) return false
  return isPaused(coordinator) || isPausedWithCoordinator(coordinator.handle, coordinators, isPaused, new Set([...seen, handle]))
}

type Row = Readonly<Record<string, unknown>>
const rowOf = (value: unknown): Row => (typeof value === 'object' && value !== null ? (value as Row) : {})
const firstText = (...values: readonly unknown[]): string => String(values.find(Boolean) ?? '')

/** The terminal of a row of `worker-list`; '' when it has none. */
export const workerHandle = (worker: unknown): string => {
  const { terminal, agentTerminalHandle, resource } = rowOf(worker)
  return firstText(terminal, agentTerminalHandle, rowOf(resource).terminalHandle)
}

/** Orca lists the newest first, and a terminal can be used for one worker after the other: its first row counts. */
export function newestOfEach(workers: readonly unknown[]): unknown[] {
  const seen = new Set<string>()
  return workers.filter((worker) => {
    const handle = workerHandle(worker)
    const isNew = !seen.has(handle)
    seen.add(handle)
    return handle === '' || isNew
  })
}

/** The links in the rows of `run-list` and `worker-list`. `supervisor`: its handles; its workers are nested under their projects, and it is never paused as a session. */
export function coordinatorLinks(runs: readonly unknown[], workers: readonly unknown[], supervisor: ReadonlySet<string>): Map<string, string> {
  const byRun = new Map(runs.map(rowOf).map((run) => [firstText(run.id), firstText(run.coordinator_handle)]))
  return new Map(
    newestOfEach(workers).flatMap((worker): Array<[string, string]> => {
      const { coordinatedFrom, projection, runId } = rowOf(worker)
      const [handle, coordinator] = [workerHandle(worker), firstText(coordinatedFrom, rowOf(projection).parent, runId && byRun.get(String(runId)))]
      return handle && coordinator && handle !== coordinator && !supervisor.has(coordinator) ? [[handle, coordinator]] : []
    })
  )
}

export const withProjects = (links: CoordinatorLinks, projectsOf: (handle: string) => readonly string[]): Map<string, Coordinator> =>
  new Map([...links].map(([worker, handle]) => [worker, { handle, projects: projectsOf(handle) }]))

// ---------------------------------------------------------------------------
// Orca's lists
// ---------------------------------------------------------------------------

export const RUN_LIST_ARGS: readonly string[] = ['orchestration', 'run-list', '--environment', 'local', '--full']
export const WORKER_LIST_ARGS: readonly string[] = ['orchestration', 'worker-list', '--environment', 'local', '--include-remote', '--full']
/** Further pages read after the first, newest rows first, before a list is taken as cut short. */
export const LIST_EXTRA_PAGES = 4

export interface ListedRows {
  rows: unknown[]
  /** A page could not be read. */
  failed: boolean
  /** Orca has more pages than were read. */
  hasMore: boolean
}

/** The rows under `key`, page by page. `read` gives null for a call that failed. */
export async function readPages(read: (args: string[]) => Promise<unknown>, args: readonly string[], key: string, pagesLeft: number = LIST_EXTRA_PAGES, cursor?: string): Promise<ListedRows> {
  const reply = rowOf(await read([...args, ...(cursor ? ['--cursor', cursor] : [])]))
  const rows = reply[key]
  if (!Array.isArray(rows)) return { rows: [], failed: true, hasMore: false }
  const page = rowOf(reply.page)
  const next = firstText(reply.nextCursor, page.nextCursor)
  if (!next || pagesLeft === 0) return { rows, failed: false, hasMore: next !== '' || page.hasMore === true }
  const rest = await readPages(read, args, key, pagesLeft - 1, next)
  return { ...rest, rows: [...rows, ...rest.rows] }
}

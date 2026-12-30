/**
 * Joins the tasks the agents keep (`task-store.ts`) to the session driver's records by work key, so a
 * project's leader sees what each task's session is doing from facts. Pure: the caller reads the files
 * (`readTaskFile`, `listRecords`). A task's own status is what the agent says; the session is what the
 * driver judged, and the two are shown side by side, never merged (docs/tasks.md).
 */
import { cleanText } from './driver-scrub'
import type { DriverRecord, WorkState } from './driver-types'
import type { Task, TaskStatus } from './task-store'

export type TaskFlag = 'no-session' | 'session-lost' | 'work-landed' | 'needs-owner'

export interface TaskRow {
  id: string
  subject: string
  status: TaskStatus
  owner?: string
  workKey: string
  branch: string
  /** What the driver judged of the session carrying this work, or null when no record has this work key. */
  session: { state: WorkState; since: number; reason: string } | null
  flags: TaskFlag[]
}

/** Work that is over: tasks still open on it are stale. */
const LANDED: readonly WorkState[] = ['merged', 'done']

const isOpen = (status: TaskStatus): boolean => status === 'pending' || status === 'in_progress'

export function joinTasks(tasks: readonly Task[], records: readonly DriverRecord[]): TaskRow[] {
  const byKey = new Map<string, DriverRecord>()
  for (const record of records) if (record.work) byKey.set(record.work.key, record)
  return tasks
    .filter((task) => task.status !== 'deleted')
    .map((task) => {
      const record = byKey.get(task.workKey)
      const flags: TaskFlag[] = []
      if (isOpen(task.status)) {
        if (!record) flags.push('no-session')
        else if (record.state === 'session_lost') flags.push('session-lost')
        else if (LANDED.includes(record.state)) flags.push('work-landed')
        else if (record.state === 'needs_owner') flags.push('needs-owner')
      }
      return {
        id: task.id,
        subject: task.subject,
        status: task.status,
        ...(task.owner === undefined ? {} : { owner: task.owner }),
        workKey: task.workKey,
        branch: task.scope.branch,
        session: record ? { state: record.state, since: record.stateSince, reason: record.reason } : null,
        flags
      }
    })
}

export const MAX_TASK_DIGEST_CHARS = 6_000

/** Text an agent wrote: secrets and the home folder out first, then cut, so that a cut cannot hide a secret from the scrub. */
const oneLine = (text: string, max: number): string => cleanText(text).replace(/\s+/g, ' ').trim().slice(0, max)

/** The tasks grouped by work, work that needs attention first, as the leader's check shows them. Bounded. */
export function taskDigest(rows: readonly TaskRow[]): string {
  const groups = new Map<string, TaskRow[]>()
  for (const row of rows) groups.set(row.workKey, [...(groups.get(row.workKey) ?? []), row])
  const attention = (list: TaskRow[]): number => (list.some((r) => r.flags.length > 0) ? 0 : 1)
  const ordered = [...groups.entries()].sort((a, b) => attention(a[1]) - attention(b[1]))
  const lines: string[] = []
  let used = 0
  let shown = 0
  for (const [, list] of ordered) {
    const first = list[0]
    const head = `${first.branch || first.workKey}: ${first.session ? `${first.session.state} (${oneLine(first.session.reason, 120)})` : 'no session'}`
    const body = list.map((r) => `  ${r.id} [${r.status}] ${oneLine(r.subject, 120)}${r.flags.length ? ` <${r.flags.join(', ')}>` : ''}`)
    const block = [head, ...body].join('\n')
    if (used + block.length + 1 > MAX_TASK_DIGEST_CHARS - 40) break
    lines.push(block)
    used += block.length + 1
    shown += 1
  }
  if (lines.length === 0) return ''
  if (shown < ordered.length) lines.push(`${ordered.length - shown} more not shown`)
  return lines.join('\n')
}

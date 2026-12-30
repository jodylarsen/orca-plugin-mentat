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

/** Room kept for the line that says how many tasks are left out. */
const OMITTED_LINE_CHARS = 40
/** What a piece of work gets at least while there is room: its heading and a row or two. */
const MIN_GROUP_CHARS = 400

const headOf = ([first]: readonly TaskRow[]): string =>
  `${oneLine(first.branch || first.workKey, 120)}: ${first.session ? `${first.session.state} (${oneLine(first.session.reason, 120)})` : 'no session'}`
const lineOf = (r: TaskRow): string => `  ${r.id} [${r.status}] ${oneLine(r.subject, 120)}${r.flags.length ? ` <${r.flags.join(', ')}>` : ''}`
const wholeBlock = (list: readonly TaskRow[]): string => [headOf(list), ...list.map(lineOf)].join('\n')

/** One piece of work in at most `room` characters: its heading and as many rows as fit, open tasks first when not all do. Null when not even one row fits. */
function groupBlock(list: readonly TaskRow[], room: number): { text: string; shown: number } | null {
  const whole = wholeBlock(list)
  if (whole.length <= room) return { text: whole, shown: list.length }
  const lines = [headOf(list)]
  let used = lines[0].length
  for (const row of [...list.filter((r) => isOpen(r.status)), ...list.filter((r) => !isOpen(r.status))]) {
    const line = lineOf(row)
    if (used + line.length + 1 > room) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.length > 1 ? { text: lines.join('\n'), shown: lines.length - 1 } : null
}

/** How many characters each list may take: a short one what it needs, a long one an equal share of what the short ones leave. */
function shares(lists: readonly TaskRow[][], total: number): Map<TaskRow[], number> {
  const needs = lists.map((list) => ({ list, need: wholeBlock(list).length + 1 })).sort((a, b) => a.need - b.need)
  const out = new Map<TaskRow[], number>()
  let left = total
  for (const [i, { list, need }] of needs.entries()) {
    const room = Math.min(need, Math.max(MIN_GROUP_CHARS, Math.floor(left / (needs.length - i))))
    out.set(list, room)
    left = Math.max(0, left - room)
  }
  return out
}

/**
 * The tasks grouped by work, work that needs attention first, as the leader's check shows them. Bounded:
 * a long list is cut row by row, so that it hides no other work, and the last line counts every task left out.
 */
export function taskDigest(rows: readonly TaskRow[]): string {
  if (rows.length === 0) return ''
  const groups = new Map<string, TaskRow[]>()
  for (const row of rows) groups.set(row.workKey, [...(groups.get(row.workKey) ?? []), row])
  const attention = (list: TaskRow[]): number => (list.some((r) => r.flags.length > 0) ? 0 : 1)
  const ordered = [...groups.values()].sort((a, b) => attention(a) - attention(b))
  const blocks: string[] = []
  let left = MAX_TASK_DIGEST_CHARS - OMITTED_LINE_CHARS
  let shown = 0
  const rooms = shares(ordered, left)
  for (const list of ordered) {
    const block = groupBlock(list, Math.min(left, rooms.get(list) as number) - 1)
    if (!block) break
    blocks.push(block.text)
    left -= block.text.length + 1
    shown += block.shown
  }
  if (shown < rows.length) blocks.push(`${rows.length - shown} more not shown`)
  return blocks.join('\n')
}

/**
 * What is wrong with a stored task file (docs/tasks.md). Pure. A file that breaks one of these rules is
 * refused whole and never repaired: a number used twice or a wrong `nextId` would let one session's plan
 * take the place of another session's tasks. Node runs this without Orca's loader.
 */
import { TASK_STATUSES, workKeyOf, type Task, type TaskScope } from './task-store.ts'

const ID_RE = /^[1-9]\d{0,9}$/

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isText = (x: unknown): x is string => typeof x === 'string'
const isOptional = (x: unknown, is: (x: unknown) => boolean): boolean => x === undefined || is(x)
const isIdList = (x: unknown): boolean => Array.isArray(x) && x.every((id) => isText(id) && ID_RE.test(id)) && new Set(x).size === x.length

/** A scope that says whose the task is: a plan takes over and deletes by these fields. The branch is empty for a detached head. */
const isScope = (x: unknown, project: string): x is TaskScope => isRecord(x) && [x.host, x.worktreePath].every((v) => isText(v) && v !== '') && isText(x.branch) && x.project === project

/** The first field of a task that has not the form this module's writer gives it, or null. */
function wrongField(t: Record<string, unknown>, project: string): string | null {
  const checks: Record<string, boolean> = {
    subject: isText(t.subject) && t.subject.trim() !== '',
    description: isText(t.description),
    activeForm: isOptional(t.activeForm, isText),
    status: (TASK_STATUSES as readonly unknown[]).includes(t.status),
    owner: isOptional(t.owner, isText),
    metadata: isOptional(t.metadata, isRecord),
    blocks: isIdList(t.blocks),
    blockedBy: isIdList(t.blockedBy),
    scope: isScope(t.scope, project),
    workKey: isScope(t.scope, project) && t.workKey === workKeyOf(t.scope),
    createdBy: isText(t.createdBy),
    createdAt: Number.isFinite(t.createdAt),
    updatedAt: Number.isFinite(t.updatedAt)
  }
  return Object.keys(checks).find((name) => !checks[name]) ?? null
}

function shapeProblem(tasks: readonly unknown[], project: string): string | null {
  const seen = new Set<string>()
  for (const [i, t] of tasks.entries()) {
    if (!isRecord(t) || !isText(t.id) || !ID_RE.test(t.id)) return `entry ${i + 1} of its tasks has no task number`
    if (seen.has(t.id)) return `task number ${t.id} is there twice`
    seen.add(t.id)
    const field = wrongField(t, project)
    if (field) return `task ${t.id} has no valid ${field}`
  }
  return null
}

/** Each dependency is recorded on both tasks, names tasks that are there and not deleted, and none closes a loop. */
function dependencyProblem(tasks: readonly Task[]): string | null {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  for (const task of tasks) {
    if (task.status === 'deleted' && task.blocks.length + task.blockedBy.length > 0) return `task ${task.id} is deleted and still has dependencies`
    for (const [side, other] of [['blocks', 'blockedBy'], ['blockedBy', 'blocks']] as const) {
      const wrong = task[side].find((id) => !byId.get(id)?.[other].includes(task.id))
      if (wrong !== undefined) return `task ${task.id} names task ${wrong} in ${side}, which ${byId.has(wrong) ? `does not name it in ${other}` : 'is not there'}`
    }
  }
  const waiting = new Map(tasks.map((t) => [t.id, t.blockedBy.length]))
  const free = tasks.filter((t) => t.blockedBy.length === 0)
  // Grows while it is walked: a task is free once every task that blocks it was.
  for (const task of free) {
    for (const id of task.blocks) {
      waiting.set(id, (waiting.get(id) as number) - 1)
      if (waiting.get(id) === 0) free.push(byId.get(id) as Task)
    }
  }
  return free.length < tasks.length ? 'its tasks block each other in a circle' : null
}

/** Why `raw` is no task file of `project`, or null when it is one. */
export function taskFileProblem(raw: unknown, project: string): string | null {
  if (!isRecord(raw) || raw.schema !== 1 || !Array.isArray(raw.tasks)) return 'it has an unknown shape'
  if (raw.project !== project) return 'it names another project'
  if (!isRecord(raw.explanations) || !Object.values(raw.explanations).every(isText)) return 'its explanations have an unknown shape'
  const problem = shapeProblem(raw.tasks, project)
  if (problem) return problem
  const tasks = raw.tasks as Task[]
  const { nextId } = raw
  if (!Number.isSafeInteger(nextId) || (nextId as number) < 1) return 'its nextId is no task number'
  const used = tasks.find((t) => Number(t.id) >= (nextId as number))
  return used ? `its nextId is ${nextId}, and task ${used.id} is there already` : dependencyProblem(tasks)
}

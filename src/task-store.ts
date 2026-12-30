/**
 * The task lists of the agent sessions, kept by Mentat so that its own code can read them (docs/tasks.md).
 * Pure operations on one project's file, and the locked read-modify-write that stores it. Node runs this
 * module without Orca's loader (the MCP server imports it), so: `node:` builtins only and `.ts` suffixes.
 * A task's status is what the agent says; the session driver's state for the same `workKey` is the fact.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { lockHolderText, sleepSync, tryLock, type HeldLock } from './lock-file.ts'
import { taskFileProblem } from './task-file-check.ts'
import { renameWithRetry } from './pr-review.ts'

export const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'deleted'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export interface TaskScope {
  host: string
  /** The canonical name of the repository, as in the `excludedProjects` setting; `(none)` outside one. */
  project: string
  /** With links resolved. */
  worktreePath: string
  branch: string
}

export interface Task {
  id: string
  subject: string
  description: string
  activeForm?: string
  status: TaskStatus
  owner?: string
  metadata?: Record<string, unknown>
  blocks: string[]
  blockedBy: string[]
  scope: TaskScope
  /** `${host}:${worktreePath}#${branch}`: the key of the session driver's work item for this branch, and only that: two scopes can have one key, so whose a task is, is told by `scope` (`isSameWork`). */
  workKey: string
  /** The agent tool that made it. */
  createdBy: string
  createdAt: number
  updatedAt: number
}

export interface TaskFile {
  schema: 1
  project: string
  nextId: number
  /** The last explanation sent with a whole-list replacement, by the piece of work (`ownerId`). */
  explanations: Record<string, string>
  /** The tasks of one piece of work stand in the order of its plan. */
  tasks: Task[]
}

/** What a list shows of a task. `blocked` is true only while a task that blocks it is not completed or deleted. */
export interface TaskSummary {
  id: string
  subject: string
  status: TaskStatus
  owner?: string
  blockedBy: string[]
  blocked: boolean
  workKey: string
}

/** A call that is refused: the reason is what the agent reads. */
export class TaskRefused extends Error {}

export const MAX_SUBJECT_CHARS = 200
export const MAX_DESCRIPTION_CHARS = 20_000
export const MAX_ACTIVE_FORM_CHARS = 200
export const MAX_OWNER_CHARS = 100
export const MAX_METADATA_CHARS = 8_000
export const MAX_EXPLANATION_CHARS = 2_000
export const MAX_OPEN_TASKS = 500
export const MAX_PLAN_STEPS = 100

/** Numbers of tasks have at most ten digits. */
const MAX_TASK_NUMBER = 9_999_999_999
const LOCK_WAIT_MS = 5_000
const FILE_MODE = 0o600
const DIR_MODE = 0o700

export const workKeyOf = (scope: WorkScope): string => `${scope.host}:${scope.worktreePath}#${scope.branch}`

type WorkScope = Pick<TaskScope, 'host' | 'worktreePath' | 'branch'>

/** Whether two scopes are one piece of work. Never compare work keys for that: a `#` in a path or a branch gives two of them the same key. */
export const isSameWork = (a: WorkScope, b: WorkScope): boolean => a.host === b.host && a.worktreePath === b.worktreePath && a.branch === b.branch

/** One text per piece of work, which no other has. */
const ownerId = ({ host, worktreePath, branch }: WorkScope): string => JSON.stringify([host, worktreePath, branch])

export const emptyTaskFile = (project: string): TaskFile => ({ schema: 1, project, nextId: 1, explanations: {}, tasks: [] })

// ---------------------------------------------------------------------------
// Checking what the agent sent
// ---------------------------------------------------------------------------

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

function onlyKeys(input: Record<string, unknown>, allowed: readonly string[], tool: string): void {
  const extra = Object.keys(input).find((k) => !allowed.includes(k))
  if (extra !== undefined) throw new TaskRefused(`${tool} has no argument ${JSON.stringify(extra.slice(0, 60))}; it takes ${allowed.join(', ')}`)
}

function text(value: unknown, name: string, max: number, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new TaskRefused(`${name} is required`)
    return undefined
  }
  if (typeof value !== 'string') throw new TaskRefused(`${name} must be text`)
  if (required && value.trim() === '') throw new TaskRefused(`${name} is required`)
  if (value.length > max) throw new TaskRefused(`${name} is longer than ${max} characters`)
  return value
}

function metadataOf(value: unknown, name = 'metadata'): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TaskRefused('metadata must be an object')
  if (JSON.stringify(value).length > MAX_METADATA_CHARS) throw new TaskRefused(`${name} is longer than ${MAX_METADATA_CHARS} characters`)
  return value
}

function statusOf(value: unknown, name = 'status', allowDone = false): TaskStatus {
  const status = allowDone && value === 'done' ? 'completed' : value
  if (typeof status !== 'string' || !(TASK_STATUSES as readonly string[]).includes(status)) {
    throw new TaskRefused(`${name} must be one of ${TASK_STATUSES.join(', ')}${allowDone ? ' (or done)' : ''}`)
  }
  return status as TaskStatus
}

function idOf(value: unknown, name = 'taskId'): string {
  if (typeof value !== 'string' || !/^[0-9]{1,10}$/.test(value)) throw new TaskRefused(`${name} must be a task number as text`)
  return value
}

const idList = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value)) throw new TaskRefused(`${name} must be a list of task numbers`)
  return [...new Set(value.map((id) => idOf(id, name)))]
}

const isOpen = (task: Task): boolean => task.status === 'pending' || task.status === 'in_progress'

/** Refuses a change that leaves more open tasks than allowed, unless it leaves no more than there were. */
function checkCapacity(before: TaskFile, after: TaskFile): void {
  const count = (file: TaskFile): number => file.tasks.filter(isOpen).length
  if (count(after) > MAX_OPEN_TASKS && count(after) > count(before)) throw new TaskRefused(`this project may have at most ${MAX_OPEN_TASKS} open tasks; complete or delete some first`)
}

function find(file: TaskFile, id: string): Task {
  const task = file.tasks.find((t) => t.id === id)
  if (!task) throw new TaskRefused(`there is no task ${id}`)
  return task
}

// ---------------------------------------------------------------------------
// Operations: each returns a new file and leaves the one it was given as it was
// ---------------------------------------------------------------------------

/** The file's next number, never one a task has already. */
function nextIdOf(file: TaskFile): string {
  const id = String(file.nextId)
  if (!Number.isSafeInteger(file.nextId) || file.nextId < 1 || file.nextId > MAX_TASK_NUMBER || file.tasks.some((t) => t.id === id)) throw new TaskRefused(`no task was made: the next task number, ${id}, cannot be used`)
  return id
}

function newTask(file: TaskFile, scope: TaskScope, subject: string, createdBy: string, now: number): Task {
  return { id: nextIdOf(file), subject, description: '', status: 'pending', blocks: [], blockedBy: [], scope, workKey: workKeyOf(scope), createdBy, createdAt: now, updatedAt: now }
}

export function createTask(
  file: TaskFile,
  scope: TaskScope,
  input: unknown,
  createdBy: string,
  now: number
): { file: TaskFile; task: Task } {
  if (!isRecord(input)) throw new TaskRefused('task_create takes an object')
  onlyKeys(input, ['subject', 'description', 'activeForm', 'metadata'], 'task_create')
  const subject = text(input.subject, 'subject', MAX_SUBJECT_CHARS, true) as string
  const description = text(input.description, 'description', MAX_DESCRIPTION_CHARS, false) ?? ''
  const activeForm = text(input.activeForm, 'activeForm', MAX_ACTIVE_FORM_CHARS, false)
  const metadata = metadataOf(input.metadata)
  const task: Task = { ...newTask(file, scope, subject, createdBy, now), description, ...(activeForm === undefined ? {} : { activeForm }), ...(metadata === undefined ? {} : { metadata }) }
  const next = { ...file, nextId: file.nextId + 1, tasks: [...file.tasks, task] }
  checkCapacity(file, next)
  return { file: next, task }
}

export function getTask(file: TaskFile, id: unknown): Task {
  return find(file, idOf(id))
}

/** The tasks that are not deleted; with `owner`, only those of that piece of work. */
export function listTasks(file: TaskFile, { owner }: { owner?: TaskScope }): TaskSummary[] {
  const open = new Set(file.tasks.filter(isOpen).map((t) => t.id))
  return file.tasks
    .filter((t) => t.status !== 'deleted' && (owner === undefined || isSameWork(t.scope, owner)))
    .map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      ...(t.owner === undefined ? {} : { owner: t.owner }),
      blockedBy: t.blockedBy,
      blocked: t.blockedBy.some((id) => open.has(id)),
      workKey: t.workKey
    }))
}

/** Whether `from` can reach `to` along `blocks`: adding the edge `to` blocks `from` would then close a loop. */
function reaches(tasks: readonly Task[], from: string, to: string): boolean {
  const seen = new Set<string>()
  const walk = (id: string): boolean => {
    if (id === to) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (tasks.find((t) => t.id === id)?.blocks ?? []).some(walk)
  }
  return walk(from)
}

/** Adds the edge `blocker` blocks `blocked`, on both tasks. */
function link(tasks: Task[], blocker: string, blocked: string, now: number): Task[] {
  if (blocker === blocked) throw new TaskRefused(`task ${blocker} cannot block itself`)
  for (const id of [blocker, blocked]) {
    const task = tasks.find((t) => t.id === id)
    if (!task) throw new TaskRefused(`there is no task ${id}`)
    if (task.status === 'deleted') throw new TaskRefused(`task ${id} is deleted, so it takes no dependency`)
  }
  if (reaches(tasks, blocked, blocker)) throw new TaskRefused(`task ${blocker} cannot block task ${blocked}: that would make a loop`)
  return tasks.map((t) => {
    if (t.id === blocker && !t.blocks.includes(blocked)) return { ...t, blocks: [...t.blocks, blocked], updatedAt: now }
    if (t.id === blocked && !t.blockedBy.includes(blocker)) return { ...t, blockedBy: [...t.blockedBy, blocker], updatedAt: now }
    return t
  })
}

/** Marks the task deleted and takes its dependencies away on both sides, so that restoring it later finds none of them half there. */
function markDeleted(tasks: readonly Task[], id: string, now: number): Task[] {
  return tasks.map((t) => {
    if (t.id === id) return { ...t, status: 'deleted', blocks: [], blockedBy: [], updatedAt: now }
    if (!t.blocks.includes(id) && !t.blockedBy.includes(id)) return t
    return { ...t, blocks: t.blocks.filter((x) => x !== id), blockedBy: t.blockedBy.filter((x) => x !== id), updatedAt: now }
  })
}

export function updateTask(file: TaskFile, input: unknown, now: number): { file: TaskFile; task: Task; updated: string[] } {
  if (!isRecord(input)) throw new TaskRefused('task_update takes an object')
  onlyKeys(input, ['taskId', 'status', 'subject', 'description', 'activeForm', 'owner', 'metadata', 'addBlocks', 'addBlockedBy'], 'task_update')
  const id = idOf(input.taskId)
  const current = find(file, id)
  const patch: Partial<Task> = {}
  const updated: string[] = []
  const set = <K extends keyof Task>(key: K, value: Task[K] | undefined): void => {
    if (value === undefined) return
    patch[key] = value
    updated.push(key)
  }
  if (input.status !== undefined) set('status', statusOf(input.status))
  set('subject', text(input.subject, 'subject', MAX_SUBJECT_CHARS, false))
  if (patch.subject !== undefined && patch.subject.trim() === '') throw new TaskRefused('subject is required')
  set('description', text(input.description, 'description', MAX_DESCRIPTION_CHARS, false))
  set('activeForm', text(input.activeForm, 'activeForm', MAX_ACTIVE_FORM_CHARS, false))
  set('owner', text(input.owner, 'owner', MAX_OWNER_CHARS, false))
  // Metadata keys are merged, as the agent tools do; a key set to null is removed.
  const metadata = metadataOf(input.metadata)
  if (metadata !== undefined) {
    const merged = Object.fromEntries(Object.entries({ ...current.metadata, ...metadata }).filter(([, value]) => value !== null))
    set('metadata', metadataOf(merged, 'metadata with the keys the task has already'))
  }
  const blocks = input.addBlocks === undefined ? [] : idList(input.addBlocks, 'addBlocks')
  const blockedBy = input.addBlockedBy === undefined ? [] : idList(input.addBlockedBy, 'addBlockedBy')
  if (blocks.length > 0) updated.push('addBlocks')
  if (blockedBy.length > 0) updated.push('addBlockedBy')
  if (updated.length === 0) throw new TaskRefused('there is nothing to change: send at least one field besides taskId')
  let tasks = file.tasks.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: now } : t))
  for (const blocked of blocks) tasks = link(tasks, id, blocked, now)
  for (const blocker of blockedBy) tasks = link(tasks, blocker, id, now)
  if (patch.status === 'deleted') tasks = markDeleted(tasks, id, now)
  const next = { ...file, tasks }
  checkCapacity(file, next)
  return { file: next, task: find(next, id), updated }
}

interface PlanStep {
  subject: string
  status: TaskStatus
  /** What the call gave; a field left out keeps what the task has. */
  given: Partial<Pick<Task, 'description' | 'activeForm'>>
}

function planStep(raw: unknown, at: string): PlanStep {
  if (!isRecord(raw)) throw new TaskRefused(`${at} must be an object`)
  onlyKeys(raw, ['subject', 'status', 'description', 'activeForm'], at)
  const status = statusOf(raw.status, `${at} status`, true)
  if (status === 'deleted') throw new TaskRefused(`${at} cannot be deleted: leave a step out of the plan to delete it`)
  const description = text(raw.description, `${at} description`, MAX_DESCRIPTION_CHARS, false)
  const activeForm = text(raw.activeForm, `${at} activeForm`, MAX_ACTIVE_FORM_CHARS, false)
  return {
    subject: text(raw.subject, `${at} subject`, MAX_SUBJECT_CHARS, true) as string,
    status,
    given: { ...(description === undefined ? {} : { description }), ...(activeForm === undefined ? {} : { activeForm }) }
  }
}

const sameSubject = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Replaces the calling session's whole list (the bulk call of `TodoWrite`, `update_plan` and
 * `update_steps`). A step whose subject is listed already keeps its task; one left out is deleted. The
 * tasks are stored in the order of the steps. Tasks of other sessions are not touched.
 */
export function replacePlan(file: TaskFile, scope: TaskScope, input: unknown, createdBy: string, now: number): { file: TaskFile; tasks: TaskSummary[] } {
  if (!isRecord(input)) throw new TaskRefused('task_plan takes an object')
  onlyKeys(input, ['steps', 'explanation'], 'task_plan')
  if (!Array.isArray(input.steps)) throw new TaskRefused('steps must be a list')
  if (input.steps.length > MAX_PLAN_STEPS) throw new TaskRefused(`a plan may have at most ${MAX_PLAN_STEPS} steps`)
  const explanation = text(input.explanation, 'explanation', MAX_EXPLANATION_CHARS, false)
  const steps = input.steps.map((raw, index) => planStep(raw, `step ${index + 1}`))
  // Tasks are told apart by number from here on.
  if (new Set(file.tasks.map((t) => t.id)).size < file.tasks.length) throw new TaskRefused('no plan was stored: two tasks have the same number')
  const mine = file.tasks.filter((t) => isSameWork(t.scope, scope) && t.status !== 'deleted')
  const taken = new Set<string>()
  const kept = steps.map((step) => {
    const same = mine.find((t) => !taken.has(t.id) && sameSubject(t.subject, step.subject))
    if (same) taken.add(same.id)
    return same
  })
  // What the plan leaves out goes first: only the list as it ends up has to fit.
  let next = file
  for (const task of mine) if (!taken.has(task.id)) next = { ...next, tasks: markDeleted(next.tasks, task.id, now) }
  const planned: Task[] = []
  for (const [i, step] of steps.entries()) {
    const change = { ...step.given, status: step.status, updatedAt: now }
    const same = kept[i]
    if (same) planned.push({ ...find(next, same.id), ...change })
    else {
      const task = { ...newTask(next, scope, step.subject, createdBy, now), ...change }
      next = { ...next, nextId: next.nextId + 1 }
      planned.push(task)
    }
  }
  const ids = new Set(planned.map((t) => t.id))
  next = { ...next, tasks: [...next.tasks.filter((t) => !ids.has(t.id)), ...planned] }
  checkCapacity(file, next)
  if (explanation !== undefined) next = { ...next, explanations: { ...next.explanations, [ownerId(scope)]: explanation } }
  return { file: next, tasks: listTasks(next, { owner: scope }) }
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const safeName = (project: string): string => {
  const readable = project.toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 80) || '_'
  let hash = 5381
  for (const ch of project) hash = ((hash * 33) ^ ch.charCodeAt(0)) >>> 0
  return `${readable}~${hash.toString(16)}`
}

export const tasksDir = (stateDir: string): string => path.join(stateDir, 'tasks')
export const taskFilePath = (stateDir: string, project: string): string => path.join(tasksDir(stateDir), `${safeName(project)}.json`)

/** The text of the project's file, or null when there is none. */
function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException
    if (code === 'ENOENT') return null
    throw new TaskRefused(`the task file for this project could not be read (${code ?? 'unknown error'} for ${file})`)
  }
}

/** A damaged file stays where it is, so that every call is refused until the owner has dealt with it: an empty list in its place would use the task numbers again. */
function parseTaskFile(text: string | null, file: string, project: string): TaskFile {
  if (text === null) return emptyTaskFile(project)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // undefined, which no JSON text gives
  }
  const problem = parsed === undefined ? 'it is not JSON' : taskFileProblem(parsed, project)
  if (problem === null) return parsed as TaskFile
  throw new TaskRefused(`the task file for this project is damaged (${problem}), and no task was read or changed. Every task call is refused until the owner repairs ${file} or moves it away; without it the list starts again from task 1.`)
}

/** The project's file, or an empty list when there is none. A file that cannot be read or is damaged is refused. */
export const readTaskFile = (file: string, project: string): TaskFile => parseTaskFile(readText(file), file, project)

/** Runs `fn` holding the lock. Waits for a holder that is alive, never longer than `waitMs`. */
function withLock<T>(lockFile: string, waitMs: number, fn: (lock: HeldLock) => T): T {
  const deadline = Date.now() + waitMs
  let lock: HeldLock | null = null
  for (;;) {
    let problem = ''
    try {
      lock = tryLock(lockFile)
      if (lock) break
    } catch (err) {
      // On Windows a file that is just being removed fails for a moment, so an error too is tried again until the deadline.
      problem = (err as NodeJS.ErrnoException).code ?? 'unknown error'
    }
    if (Date.now() >= deadline) throw new TaskRefused(problem ? `the task file could not be locked (${problem} for ${lockFile}); no task was changed` : `the task file is busy; try again (${lockHolderText(lockFile)})`)
    sleepSync(10 + Math.floor(Math.random() * 20))
  }
  try {
    return fn(lock)
  } finally {
    lock.release()
  }
}

let tmpCounter = 0

/**
 * Replaces the file in one step, when it still has the text this change was made from (`before`; null for
 * no file). The look and the rename are one step under a lock of their own: a writer whose first lock was
 * removed by hand can then not get between them, and whoever comes second finds another text and is refused.
 */
function commit(file: string, before: string | null, value: TaskFile, waitMs: number, isMine: () => boolean): void {
  tmpCounter += 1
  const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { encoding: 'utf8', mode: FILE_MODE })
    withLock(`${file}.commit`, waitMs, (step) => {
      if (!isMine() || !step.isMine() || readText(file) !== before) throw new TaskRefused('another session changed the tasks at the same time, so this change was not stored; call again')
      renameWithRetry(tmp, file)
    })
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Reads the project's file inside its lock, lets `fn` change it, and writes the result when it is another
 * file than the one read. Every change of a task file goes through here: several sessions write one file.
 * A writer that lost its lock, or whose file was changed under it, stores nothing and is refused, and so
 * is a result that the next call would refuse to read. `fn` must not call out to anything slow.
 */
export function changeTaskFile<T>(stateDir: string, project: string, fn: (file: TaskFile) => { file: TaskFile; result: T }, waitMs: number = LOCK_WAIT_MS): T {
  fs.mkdirSync(tasksDir(stateDir), { recursive: true, mode: DIR_MODE })
  const file = taskFilePath(stateDir, project)
  return withLock(`${file}.lock`, waitMs, (lock) => {
    const text = readText(file)
    const before = parseTaskFile(text, file, project)
    const { file: after, result } = fn(before)
    if (after === before) return result
    const problem = taskFileProblem(after, project)
    if (problem) throw new TaskRefused(`this change was not stored, because it would damage the task file: ${problem}`)
    commit(file, text, after, waitMs, lock.isMine)
    return result
  })
}

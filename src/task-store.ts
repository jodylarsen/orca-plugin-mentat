/**
 * The task lists of the agent sessions, kept by Mentat so that its own code can read them (docs/tasks.md).
 * Pure operations on one project's file, and the locked read-modify-write that stores it. Node runs this
 * module without Orca's loader (the MCP server imports it), so: `node:` builtins only and `.ts` suffixes.
 * A task's status is what the agent says; the session driver's state for the same `workKey` is the fact.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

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
  /** `${host}:${worktreePath}#${branch}`: the key of the session driver's work item for this branch. */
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
  /** The last explanation sent with a whole-list replacement, by work key. */
  explanations: Record<string, string>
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

const MAX_ID_CHARS = 10
const LOCK_WAIT_MS = 5_000
const LOCK_STALE_MS = 30_000
const FILE_MODE = 0o600
const DIR_MODE = 0o700

export const workKeyOf = (scope: Pick<TaskScope, 'host' | 'worktreePath' | 'branch'>): string => `${scope.host}:${scope.worktreePath}#${scope.branch}`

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

function metadataOf(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TaskRefused('metadata must be an object')
  if (JSON.stringify(value).length > MAX_METADATA_CHARS) throw new TaskRefused(`metadata is longer than ${MAX_METADATA_CHARS} characters`)
  return value
}

function statusOf(value: unknown, allowDone = false): TaskStatus {
  const status = allowDone && value === 'done' ? 'completed' : value
  if (typeof status !== 'string' || !(TASK_STATUSES as readonly string[]).includes(status)) {
    throw new TaskRefused(`status must be one of ${TASK_STATUSES.join(', ')}${allowDone ? ' (or done)' : ''}`)
  }
  return status as TaskStatus
}

function idOf(value: unknown, name = 'taskId'): string {
  if (typeof value !== 'string' || !/^[0-9]{1,10}$/.test(value) || value.length > MAX_ID_CHARS) throw new TaskRefused(`${name} must be a task number as text`)
  return value
}

const idList = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value)) throw new TaskRefused(`${name} must be a list of task numbers`)
  return [...new Set(value.map((id) => idOf(id, name)))]
}

const openCount = (file: TaskFile): number => file.tasks.filter((t) => t.status !== 'deleted').length

function find(file: TaskFile, id: string): Task {
  const task = file.tasks.find((t) => t.id === id)
  if (!task) throw new TaskRefused(`there is no task ${id}`)
  return task
}

// ---------------------------------------------------------------------------
// Operations: each returns a new file and leaves the one it was given as it was
// ---------------------------------------------------------------------------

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
  if (openCount(file) >= MAX_OPEN_TASKS) throw new TaskRefused(`this project already has ${MAX_OPEN_TASKS} open tasks; complete or delete some first`)
  const task: Task = {
    id: String(file.nextId),
    subject,
    description,
    ...(activeForm === undefined ? {} : { activeForm }),
    status: 'pending',
    ...(metadata === undefined ? {} : { metadata }),
    blocks: [],
    blockedBy: [],
    scope,
    workKey: workKeyOf(scope),
    createdBy,
    createdAt: now,
    updatedAt: now
  }
  return { file: { ...file, nextId: file.nextId + 1, tasks: [...file.tasks, task] }, task }
}

export function getTask(file: TaskFile, id: unknown): Task {
  return find(file, idOf(id))
}

const isOpen = (task: Task): boolean => task.status !== 'completed' && task.status !== 'deleted'

export function listTasks(file: TaskFile, filter: { workKey?: string }): TaskSummary[] {
  return file.tasks
    .filter((t) => t.status !== 'deleted' && (filter.workKey === undefined || t.workKey === filter.workKey))
    .map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      ...(t.owner === undefined ? {} : { owner: t.owner }),
      blockedBy: t.blockedBy,
      blocked: t.blockedBy.some((id) => file.tasks.some((o) => o.id === id && isOpen(o))),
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
  if (!tasks.some((t) => t.id === blocker)) throw new TaskRefused(`there is no task ${blocker}`)
  if (!tasks.some((t) => t.id === blocked)) throw new TaskRefused(`there is no task ${blocked}`)
  if (reaches(tasks, blocked, blocker)) throw new TaskRefused(`task ${blocker} cannot block task ${blocked}: that would make a loop`)
  return tasks.map((t) => {
    if (t.id === blocker && !t.blocks.includes(blocked)) return { ...t, blocks: [...t.blocks, blocked], updatedAt: now }
    if (t.id === blocked && !t.blockedBy.includes(blocker)) return { ...t, blockedBy: [...t.blockedBy, blocker], updatedAt: now }
    return t
  })
}

function withoutTask(tasks: readonly Task[], id: string, now: number): Task[] {
  return tasks.map((t) => (t.blocks.includes(id) || t.blockedBy.includes(id) ? { ...t, blocks: t.blocks.filter((x) => x !== id), blockedBy: t.blockedBy.filter((x) => x !== id), updatedAt: now } : t))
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
    const merged = { ...(current.metadata ?? {}), ...metadata }
    for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key]
    set('metadata', merged)
  }
  const blocks = input.addBlocks === undefined ? [] : idList(input.addBlocks, 'addBlocks')
  const blockedBy = input.addBlockedBy === undefined ? [] : idList(input.addBlockedBy, 'addBlockedBy')
  if (blocks.length > 0) updated.push('addBlocks')
  if (blockedBy.length > 0) updated.push('addBlockedBy')
  if (updated.length === 0) throw new TaskRefused('there is nothing to change: send at least one field besides taskId')
  let tasks = file.tasks.map((t) => (t.id === id ? { ...t, ...patch, updatedAt: now } : t))
  for (const blocked of blocks) tasks = link(tasks, id, blocked, now)
  for (const blocker of blockedBy) tasks = link(tasks, blocker, id, now)
  if (patch.status === 'deleted') tasks = withoutTask(tasks, id, now)
  return { file: { ...file, tasks }, task: tasks.find((t) => t.id === id) as Task, updated }
}

/**
 * Replaces the calling session's whole list (the bulk call of `TodoWrite`, `update_plan` and
 * `update_steps`). A step whose subject is listed already keeps its task; one left out is deleted. Tasks of
 * other sessions are not touched.
 */
export function replacePlan(file: TaskFile, scope: TaskScope, input: unknown, createdBy: string, now: number): { file: TaskFile; tasks: TaskSummary[] } {
  if (!isRecord(input)) throw new TaskRefused('task_plan takes an object')
  onlyKeys(input, ['steps', 'explanation'], 'task_plan')
  if (!Array.isArray(input.steps)) throw new TaskRefused('steps must be a list')
  if (input.steps.length > MAX_PLAN_STEPS) throw new TaskRefused(`a plan may have at most ${MAX_PLAN_STEPS} steps`)
  const explanation = text(input.explanation, 'explanation', MAX_EXPLANATION_CHARS, false)
  const steps = input.steps.map((raw, index) => {
    if (!isRecord(raw)) throw new TaskRefused(`step ${index + 1} must be an object`)
    onlyKeys(raw, ['subject', 'status', 'activeForm'], `step ${index + 1}`)
    return {
      subject: text(raw.subject, `step ${index + 1} subject`, MAX_SUBJECT_CHARS, true) as string,
      status: statusOf(raw.status ?? 'pending', true),
      activeForm: text(raw.activeForm, `step ${index + 1} activeForm`, MAX_ACTIVE_FORM_CHARS, false)
    }
  })
  const key = workKeyOf(scope)
  const mine = file.tasks.filter((t) => t.workKey === key && t.status !== 'deleted')
  const taken = new Set<string>()
  let next = file
  const kept = steps.map((step) => {
    const same = mine.find((t) => !taken.has(t.id) && t.subject.trim().toLowerCase() === step.subject.trim().toLowerCase())
    if (same) {
      taken.add(same.id)
      next = { ...next, tasks: next.tasks.map((t) => (t.id === same.id ? { ...t, status: step.status, ...(step.activeForm === undefined ? {} : { activeForm: step.activeForm }), updatedAt: now } : t)) }
      return same.id
    }
    const made = createTask(next, scope, { subject: step.subject, ...(step.activeForm === undefined ? {} : { activeForm: step.activeForm }) }, createdBy, now)
    next = { ...made.file, tasks: made.file.tasks.map((t) => (t.id === made.task.id ? { ...t, status: step.status } : t)) }
    taken.add(made.task.id)
    return made.task.id
  })
  for (const task of mine) {
    if (taken.has(task.id)) continue
    next = { ...next, tasks: withoutTask(next.tasks.map((t) => (t.id === task.id ? { ...t, status: 'deleted' as const, updatedAt: now } : t)), task.id, now) }
  }
  if (explanation !== undefined) next = { ...next, explanations: { ...next.explanations, [key]: explanation } }
  return { file: next, tasks: listTasks(next, { workKey: key }).filter((t) => kept.includes(t.id)) }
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

function isTaskFile(raw: unknown): raw is TaskFile {
  return isRecord(raw) && raw.schema === 1 && typeof raw.project === 'string' && typeof raw.nextId === 'number' && isRecord(raw.explanations) && Array.isArray(raw.tasks)
}

function setAside(file: string, now: number, why: string): never {
  const aside = `${file}.corrupt-${now}`
  try {
    fs.renameSync(file, aside)
  } catch {
    // It stays where it is; the refusal below still says so.
  }
  throw new TaskRefused(`the task file for this project could not be read (${why}); it was kept as ${path.basename(aside)} and no task was changed`)
}

/** The project's file, or an empty list when there is none. A file that cannot be read is moved aside and refused. */
export function readTaskFile(file: string, project: string, now: number = Date.now()): TaskFile {
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyTaskFile(project)
    throw new TaskRefused(`the task file for this project could not be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return setAside(file, now, 'it is not JSON')
  }
  return isTaskFile(parsed) ? parsed : setAside(file, now, 'it has an unknown shape')
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Runs `fn` holding the project's lock: a file created exclusively. A lock whose process is gone, or that is older than the stale time, is taken over. */
function withLock<T>(lockFile: string, fn: () => T): T {
  const token = `${process.pid}:${Math.random().toString(36).slice(2)}`
  const started = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(lockFile, token, { flag: 'wx', mode: FILE_MODE })
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    let holder = ''
    let age = 0
    try {
      holder = fs.readFileSync(lockFile, 'utf8')
      age = Date.now() - fs.statSync(lockFile).mtimeMs
    } catch {
      continue // it was released just now
    }
    const pid = Number(holder.split(':')[0])
    if ((age > LOCK_STALE_MS || !Number.isInteger(pid) || !processAlive(pid)) && fs.existsSync(lockFile)) {
      try {
        if (fs.readFileSync(lockFile, 'utf8') === holder) fs.unlinkSync(lockFile)
      } catch {
        // another process took it over first
      }
      continue
    }
    if (Date.now() - started > LOCK_WAIT_MS) throw new TaskRefused('the task file is busy; try again')
    sleepSync(10 + Math.floor(Math.random() * 20))
  }
  try {
    return fn()
  } finally {
    try {
      if (fs.readFileSync(lockFile, 'utf8') === token) fs.unlinkSync(lockFile)
    } catch {
      // already gone
    }
  }
}

let tmpCounter = 0

function writeAtomic(file: string, value: unknown): void {
  tmpCounter += 1
  const tmp = `${file}.tmp.${process.pid}.${tmpCounter}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { encoding: 'utf8', mode: FILE_MODE })
  fs.renameSync(tmp, file)
}

/**
 * Reads the project's file inside its lock, lets `fn` change it, and writes the result when it is another
 * file than the one read. Every change of a task file goes through here: several sessions write one file.
 * `fn` must not call out to anything slow.
 */
export function changeTaskFile<T>(stateDir: string, project: string, fn: (file: TaskFile) => { file: TaskFile; result: T }, now: number = Date.now()): T {
  const dir = tasksDir(stateDir)
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  const file = taskFilePath(stateDir, project)
  return withLock(`${file}.lock`, () => {
    const before = readTaskFile(file, project, now)
    const { file: after, result } = fn(before)
    if (after !== before) writeAtomic(file, after)
    return result
  })
}

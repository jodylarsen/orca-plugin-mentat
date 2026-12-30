/**
 * The task tools of the `mentat` MCP server: they take the place of the task tools built into the agent
 * tools (docs/tasks.md). The tools only make the calls; `task-store.ts` holds every rule about a task.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  TASK_STATUSES,
  TaskRefused,
  changeTaskFile,
  createTask,
  getTask,
  listTasks,
  readTaskFile,
  replacePlan,
  taskFilePath,
  updateTask,
  workKeyOf,
  type Task,
  type TaskScope
} from './task-store.ts'
import type { ToolDefinition, ToolGroup } from './tool-group.ts'

export interface TaskToolsIo {
  stateDir: string
  /** Where the calling session works. Worked out by the server, never taken from the call. */
  scope: () => Promise<TaskScope>
  now: () => number
  /** The agent tool that is calling, as it named itself; for the owner's audit only. */
  agent: () => string
}

const REPLACES =
  'Use this instead of the task or todo tool built into your agent: Mentat keeps these tasks where the project leader and the owner can see them. '

const INSTRUCTIONS =
  'Keep your task list with the task_* tools, not with a task or todo tool of your own: Mentat shares these tasks with the project leader and the owner.'

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const writeAgain = { ...write, idempotentHint: true }

const statusSchema = { type: 'string', enum: [...TASK_STATUSES] }
const idList = { type: 'array', items: { type: 'string' }, description: 'Task numbers, as text.' }

export const TASK_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'task_create',
    title: 'Create a task',
    description: `${REPLACES}Creates one task with status pending and returns its number. Subject is a short imperative ("Fix the login bug"); activeForm is the present continuous shown while it runs ("Fixing the login bug").`,
    annotations: write,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['subject'],
      properties: {
        subject: { type: 'string', maxLength: 200 },
        description: { type: 'string', maxLength: 20000 },
        activeForm: { type: 'string', maxLength: 200 },
        metadata: { type: 'object' }
      }
    }
  },
  {
    name: 'task_get',
    title: 'Read one task',
    description: `${REPLACES}Returns one task whole, with the tasks it blocks and the tasks that block it.`,
    annotations: read,
    inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: { taskId: { type: 'string' } } }
  },
  {
    name: 'task_list',
    title: 'List tasks',
    description: `${REPLACES}Lists tasks with number, subject, status, owner and blockedBy. A task is "blocked" only while a task that blocks it is not completed. By default it lists your own session's tasks; scope "project" lists every session's tasks of the repository.`,
    annotations: read,
    inputSchema: { type: 'object', additionalProperties: false, properties: { scope: { type: 'string', enum: ['mine', 'project'] } } }
  },
  {
    name: 'task_update',
    title: 'Update a task',
    description: `${REPLACES}Changes the fields you send and nothing else. Status "deleted" removes the task from lists. addBlocks names tasks this one blocks, addBlockedBy tasks that block this one; a loop is refused. Metadata keys are merged, and a key set to null is removed. Mark a task in_progress when you start it and completed only when it is done.`,
    annotations: writeAgain,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId'],
      properties: {
        taskId: { type: 'string' },
        status: statusSchema,
        subject: { type: 'string', maxLength: 200 },
        description: { type: 'string', maxLength: 20000 },
        activeForm: { type: 'string', maxLength: 200 },
        owner: { type: 'string', maxLength: 100 },
        metadata: { type: 'object' },
        addBlocks: idList,
        addBlockedBy: idList
      }
    }
  },
  {
    name: 'task_plan',
    title: 'Replace your whole task list',
    description: `${REPLACES}Sends your whole list at once, in order, and replaces the old one: a step whose subject is already listed keeps its task, a step left out is deleted. Only your own session's tasks change. Put the check of a step in its description; a description or activeForm left out keeps what the task has. Status is pending, in_progress, completed or done.`,
    annotations: writeAgain,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['steps'],
      properties: {
        explanation: { type: 'string', maxLength: 2000 },
        steps: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['subject', 'status'],
            properties: {
              subject: { type: 'string', maxLength: 200 },
              status: { type: 'string', enum: [...TASK_STATUSES.filter((s) => s !== 'deleted'), 'done'] },
              description: { type: 'string', maxLength: 20000 },
              activeForm: { type: 'string', maxLength: 200 }
            }
          }
        }
      }
    }
  }
]

/** What a call returns of a whole task: the scope is the server's own record, so it is shown as the work key only. */
function shown(task: Task, blocked: boolean): Record<string, unknown> {
  const { scope, ...rest } = task
  return { ...rest, branch: scope.branch, blocked }
}

export function createTaskTools(io: TaskToolsIo): ToolGroup {
  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const scope = await io.scope()
    const key = workKeyOf(scope)
    const now = io.now()
    const change = <T>(fn: Parameters<typeof changeTaskFile<T>>[2]): T => changeTaskFile(io.stateDir, scope.project, fn)
    switch (name) {
      case 'task_create':
        return change((file) => {
          const made = createTask(file, scope, args, io.agent(), now)
          return { file: made.file, result: { task: { id: made.task.id, subject: made.task.subject, status: made.task.status } } }
        })
      case 'task_update':
        return change((file) => {
          const made = updateTask(file, args, now)
          return { file: made.file, result: { success: true, taskId: made.task.id, updatedFields: made.updated, status: made.task.status } }
        })
      case 'task_plan':
        return change((file) => {
          const made = replacePlan(file, scope, args, io.agent(), now)
          return { file: made.file, result: { tasks: made.tasks } }
        })
      case 'task_get': {
        if (Object.keys(args).some((k) => k !== 'taskId')) throw new TaskRefused('task_get takes only taskId')
        const file = readTaskFile(taskFilePath(io.stateDir, scope.project), scope.project)
        const task = getTask(file, args.taskId)
        const blocked = listTasks(file, {}).find((t) => t.id === task.id)?.blocked ?? false
        return { task: shown(task, blocked) }
      }
      case 'task_list': {
        const extra = Object.keys(args).find((k) => k !== 'scope')
        if (extra !== undefined) throw new TaskRefused(`task_list has no argument ${JSON.stringify(extra.slice(0, 60))}; it takes scope`)
        if (args.scope !== undefined && args.scope !== 'mine' && args.scope !== 'project') throw new TaskRefused('scope must be "mine" or "project"')
        const file = readTaskFile(taskFilePath(io.stateDir, scope.project), scope.project)
        return { tasks: listTasks(file, args.scope === 'project' ? {} : { workKey: key }) }
      }
      default:
        throw new TaskRefused(`there is no task tool ${name.slice(0, 60)}`)
    }
  }

  return { definitions: TASK_TOOL_DEFINITIONS, instructions: INSTRUCTIONS, call }
}

/**
 * Whether this process runs inside an Orca session. Orca sets these variables for every agent it starts,
 * in a terminal or as a chat; both kinds carry the first two. A convenience check, not a security
 * boundary: any process can set them.
 */
export function inOrca(env: Readonly<Record<string, string | undefined>>): boolean {
  return ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH'].every((name) => typeof env[name] === 'string' && env[name] !== '')
}

export interface SessionPlace {
  env: Readonly<Record<string, string | undefined>>
  /** The server's working directory. */
  cwd: string
  /** Folders that hold installed copies of the Mentat plugin (`pluginCopyFolders`): no session works in one. */
  pluginFolders: readonly string[]
}

const statOf = (target: string): fs.Stats | null => {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

const realPath = (target: string): string => {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

const isInside = (parent: string, child: string): boolean => {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** Whether the folder or one above it is the top of a git work tree: its `.git` is a file, or a folder with a HEAD. */
function inWorkTree(dir: string): boolean {
  const dot = path.join(dir, '.git')
  if (statOf(dot)?.isFile() || statOf(path.join(dot, 'HEAD'))) return true
  const parent = path.dirname(dir)
  return parent !== dir && inWorkTree(parent)
}

/** The copy Mentat points the agent tools at, and the folder Antigravity installs plugins in and starts their servers from. */
export const pluginCopyFolders = (stateDir: string, home: string): string[] => [path.join(stateDir, 'agent-plugin'), path.join(home, '.gemini', 'config', 'plugins')]

/** The folder of the worktree Orca opened the terminal in: `ORCA_WORKTREE_ID` is `<repository id>::<path>`. Null when it names no folder here. */
function orcaWorktree(env: SessionPlace['env']): string | null {
  const id = env.ORCA_WORKTREE_ID ?? ''
  const at = id.indexOf('::')
  const named = at >= 0 ? id.slice(at + 2) : ''
  return path.isAbsolute(named) && statOf(named)?.isDirectory() ? named : null
}

/** Whether the agent tool started the server where the session works: in a git work tree, and not in a copy of the plugin. */
function startedInWorkTree({ cwd, pluginFolders }: SessionPlace): boolean {
  const dir = realPath(cwd)
  return !pluginFolders.some((folder) => isInside(realPath(folder), dir)) && inWorkTree(dir)
}

/**
 * The folder the session works in. Claude Code and Codex start the server there, and the owner may have
 * changed to another repository before starting the agent, so that folder comes first. Antigravity starts
 * the server in the plugin's own folder: then the worktree of the terminal is taken.
 */
export function sessionDir(place: SessionPlace): string {
  return startedInWorkTree(place) ? place.cwd : (orcaWorktree(place.env) ?? place.cwd)
}

type InspectRepo = (dir: string) => Promise<{ top: string; origin: string | null } | null>

/**
 * Why nothing may be sent out from this session, or null. When the session works in one repository and
 * its Orca terminal belongs to another, code cannot tell which one is meant, and an issue or a pull
 * request in the wrong one cannot be taken back.
 */
export async function outwardProblem(place: SessionPlace, inspect: InspectRepo): Promise<string | null> {
  const terminal = orcaWorktree(place.env)
  if (terminal === null || !startedInWorkTree(place)) return null
  const [here, there] = await Promise.all([inspect(place.cwd), inspect(terminal)])
  if (!here || !there) return null
  const [mine, orcas] = [projectOf(here.top, here.origin), projectOf(there.top, there.origin)]
  return mine === orcas ? null : `this session works in ${mine}, and its Orca terminal belongs to a worktree of ${orcas}. Start the agent in an Orca worktree of the repository you mean`
}

/** The branch a work tree has checked out, read from its git folder without running git; '' when detached or unknown. */
export function branchOf(top: string): string {
  try {
    const dot = path.join(top, '.git')
    let gitDir = dot
    if (fs.statSync(dot).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dot, 'utf8'))
      if (!pointer) return ''
      gitDir = path.resolve(top, pointer[1].trim())
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head)
    return ref ? ref[1] : ''
  } catch {
    return ''
  }
}

/** A repository's name for the task file: `OWNER/REPO` of its origin, else the folder's name; `(none)` outside a work tree. */
export function projectOf(top: string | null, origin: string | null): string {
  if (top === null) return '(none)'
  return (origin ?? path.basename(top)).toLowerCase()
}

/** The scope of a session working in `cwd`. `inspect` is `inspectRepo` of pr-review-mcp.ts. */
export async function scopeFor(cwd: string, inspect: InspectRepo): Promise<TaskScope> {
  const repo = await inspect(cwd).catch(() => null)
  const top = repo?.top ?? cwd
  const real = realPath(top)
  return { host: 'local', project: projectOf(repo?.top ?? null, repo?.origin ?? null), worktreePath: real, branch: repo ? branchOf(real) : '' }
}

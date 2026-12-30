import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  TaskRefused,
  changeTaskFile,
  createTask,
  emptyTaskFile,
  getTask,
  listTasks,
  readTaskFile,
  replacePlan,
  taskFilePath,
  updateTask,
  workKeyOf,
  type TaskFile,
  type TaskScope
} from './task-store'

const scope: TaskScope = { host: 'local', project: 'acme/app', worktreePath: '/w/app', branch: 'feat/a' }
const other: TaskScope = { ...scope, worktreePath: '/w/app-2', branch: 'feat/b' }
const now = 1_000

const made = (file: TaskFile, subject: string, who: TaskScope = scope): TaskFile => createTask(file, who, { subject, description: `${subject} in detail` }, 'claude', now).file

const dirs: string[] = []
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-tasks-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('task store: creating and reading', () => {
  it('numbers tasks per project and never reuses a number, even after a delete', () => {
    let file = made(made(emptyTaskFile('acme/app'), 'one'), 'two')
    assert.deepEqual(file.tasks.map((t) => t.id), ['1', '2'])
    file = updateTask(file, { taskId: '2', status: 'deleted' }, now).file
    file = made(file, 'three')
    assert.deepEqual(file.tasks.map((t) => t.id), ['1', '2', '3'])
  })

  it('records where a task was made from the scope the server worked out, with the work key of the driver', () => {
    const { task } = createTask(emptyTaskFile('acme/app'), scope, { subject: 'a', description: 'b' }, 'codex', now)
    assert.equal(task.workKey, 'local:/w/app#feat/a')
    assert.equal(task.workKey, workKeyOf(scope))
    assert.equal(task.createdBy, 'codex')
    assert.equal(task.status, 'pending')
    assert.deepEqual(task.blocks, [])
  })

  it('refuses a task without a subject, an unknown field, and text over the limit', () => {
    const file = emptyTaskFile('acme/app')
    assert.throws(() => createTask(file, scope, { subject: '', description: 'x' }, 'claude', now), TaskRefused)
    assert.throws(() => createTask(file, scope, { subject: 'a', description: 'x', status: 'completed' } as never, 'claude', now), /no argument "status"/)
    assert.throws(() => createTask(file, scope, { subject: 'a'.repeat(201), description: 'x' }, 'claude', now), /subject is longer than 200/)
  })

  it('lists the tasks of one work key by default and hides deleted ones', () => {
    let file = made(made(made(emptyTaskFile('acme/app'), 'mine'), 'theirs', other), 'gone')
    file = updateTask(file, { taskId: '3', status: 'deleted' }, now).file
    assert.deepEqual(listTasks(file, { workKey: workKeyOf(scope) }).map((t) => t.subject), ['mine'])
    assert.deepEqual(listTasks(file, {}).map((t) => t.subject), ['mine', 'theirs'])
  })

  it('answers a missing task with a reason instead of an empty answer', () => {
    assert.throws(() => getTask(emptyTaskFile('acme/app'), '9'), /no task 9/)
  })
})

describe('task store: updating', () => {
  it('changes only the fields named and says which changed', () => {
    const file = made(emptyTaskFile('acme/app'), 'a')
    const { file: next, task, updated } = updateTask(file, { taskId: '1', status: 'in_progress', activeForm: 'Doing a', owner: 'worker-1' }, 2_000)
    assert.deepEqual(updated, ['status', 'activeForm', 'owner'])
    assert.equal(task.subject, 'a')
    assert.equal(task.updatedAt, 2_000)
    assert.equal(file.tasks[0].status, 'pending', 'the old file is not changed')
    assert.equal(next.tasks[0].owner, 'worker-1')
  })

  it('keeps both sides of a dependency in step and removes them when a task is deleted', () => {
    let file = made(made(emptyTaskFile('acme/app'), 'first'), 'second')
    file = updateTask(file, { taskId: '2', addBlockedBy: ['1'] }, now).file
    assert.deepEqual(getTask(file, '1').blocks, ['2'])
    assert.deepEqual(getTask(file, '2').blockedBy, ['1'])
    file = updateTask(file, { taskId: '1', status: 'deleted' }, now).file
    assert.deepEqual(getTask(file, '2').blockedBy, [])
  })

  it('refuses a dependency on itself, on a task that is not there and one that would make a loop', () => {
    let file = made(made(emptyTaskFile('acme/app'), 'a'), 'b')
    assert.throws(() => updateTask(file, { taskId: '1', addBlocks: ['1'] }, now), /itself/)
    assert.throws(() => updateTask(file, { taskId: '1', addBlocks: ['7'] }, now), /no task 7/)
    file = updateTask(file, { taskId: '1', addBlocks: ['2'] }, now).file
    assert.throws(() => updateTask(file, { taskId: '2', addBlocks: ['1'] }, now), /loop/)
  })

  it('shows a task as blocked only while a task that blocks it is open', () => {
    let file = made(made(emptyTaskFile('acme/app'), 'a'), 'b')
    file = updateTask(file, { taskId: '2', addBlockedBy: ['1'] }, now).file
    assert.equal(listTasks(file, {}).find((t) => t.id === '2')?.blocked, true)
    file = updateTask(file, { taskId: '1', status: 'completed' }, now).file
    assert.equal(listTasks(file, {}).find((t) => t.id === '2')?.blocked, false)
  })

  it('refuses an unknown status and an update that changes nothing', () => {
    const file = made(emptyTaskFile('acme/app'), 'a')
    assert.throws(() => updateTask(file, { taskId: '1', status: 'done' }, now), /status must be one of/)
    assert.throws(() => updateTask(file, { taskId: '1' }, now), /nothing to change/)
  })
})

describe('task store: replacing the whole list', () => {
  const plan = (file: TaskFile, steps: Array<{ subject: string; status: string; activeForm?: string }>, who: TaskScope = scope): TaskFile =>
    replacePlan(file, who, { steps, explanation: 'why' }, 'codex', now).file

  it('creates the steps in order and reads done as completed', () => {
    const file = plan(emptyTaskFile('acme/app'), [{ subject: 'a', status: 'done' }, { subject: 'b', status: 'in_progress' }])
    assert.deepEqual(listTasks(file, { workKey: workKeyOf(scope) }).map((t) => [t.subject, t.status]), [['a', 'completed'], ['b', 'in_progress']])
    assert.equal(file.explanations[workKeyOf(scope)], 'why')
  })

  it('keeps the id of a step that is still listed and marks the ones left out as deleted', () => {
    let file = plan(emptyTaskFile('acme/app'), [{ subject: 'a', status: 'pending' }, { subject: 'b', status: 'pending' }])
    file = plan(file, [{ subject: 'b', status: 'completed' }, { subject: 'c', status: 'pending' }])
    assert.equal(getTask(file, '2').status, 'completed')
    assert.equal(getTask(file, '1').status, 'deleted')
    assert.equal(getTask(file, '3').subject, 'c')
  })

  it("never touches another session's tasks", () => {
    let file = made(emptyTaskFile('acme/app'), 'theirs', other)
    file = plan(file, [{ subject: 'mine', status: 'pending' }])
    assert.equal(getTask(file, '1').status, 'pending')
    assert.equal(getTask(file, '1').subject, 'theirs')
  })

  it('refuses a step without a subject or with an unknown status, and changes nothing', () => {
    const file = made(emptyTaskFile('acme/app'), 'a')
    assert.throws(() => plan(file, [{ subject: '', status: 'pending' }]), TaskRefused)
    assert.throws(() => plan(file, [{ subject: 'x', status: 'finished' }]), /status must be one of/)
  })
})

describe('task store: the file', () => {
  it('writes and reads back, one file for each project', () => {
    const dir = tmp()
    changeTaskFile(dir, 'acme/app', (file) => ({ file: made(file, 'a'), result: null }))
    assert.equal(readTaskFile(taskFilePath(dir, 'acme/app'), 'acme/app').tasks.length, 1)
    assert.notEqual(taskFilePath(dir, 'acme/app'), taskFilePath(dir, 'acme/other'))
    assert.ok(path.dirname(taskFilePath(dir, '../../etc')).startsWith(dir), 'a project name cannot leave the folder')
  })

  it('moves a file it cannot read aside and refuses, never starts again from an empty list', () => {
    const dir = tmp()
    const file = taskFilePath(dir, 'acme/app')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ not json')
    assert.throws(() => changeTaskFile(dir, 'acme/app', (f) => ({ file: f, result: null })), /could not be read/)
    assert.ok(fs.readdirSync(path.dirname(file)).some((n) => n.includes('.corrupt-')))
  })

  it('does not write when nothing changed', () => {
    const dir = tmp()
    changeTaskFile(dir, 'acme/app', (file) => ({ file, result: null }))
    assert.equal(fs.existsSync(taskFilePath(dir, 'acme/app')), false)
  })

  it('gives every task of two processes writing at once its own number', () => {
    const dir = tmp()
    const store = fileURLToPath(new URL('./task-store.ts', import.meta.url))
    const script = `
      import { changeTaskFile, createTask } from ${JSON.stringify(store)}
      const scope = { host: 'local', project: 'acme/app', worktreePath: '/w/' + process.argv[1], branch: 'b' }
      for (let i = 0; i < 25; i++) {
        changeTaskFile(${JSON.stringify(dir)}, 'acme/app', (file) => ({ file: createTask(file, scope, { subject: process.argv[1] + i, description: 'x' }, 'claude', Date.now()).file, result: null }))
      }`
    const children = ['a', 'b'].map((name) => {
      const done = new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, name], { stdio: 'inherit' })
        child.on('error', reject)
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${name} exited ${code}`))))
      })
      return done
    })
    return Promise.all(children).then(() => {
      const file = readTaskFile(taskFilePath(dir, 'acme/app'), 'acme/app')
      assert.equal(file.tasks.length, 50)
      assert.equal(new Set(file.tasks.map((t) => t.id)).size, 50)
    })
  })
})

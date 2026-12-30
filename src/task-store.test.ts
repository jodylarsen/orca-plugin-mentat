import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import nodeFs, * as fs from 'node:fs'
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
  MAX_OPEN_TASKS,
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

  it('leaves no half of a dependency behind when a deleted task is restored', () => {
    let file = made(made(made(emptyTaskFile('acme/app'), 'first'), 'second'), 'third')
    file = updateTask(file, { taskId: '1', addBlocks: ['2'], addBlockedBy: ['3'] }, now).file
    file = updateTask(file, { taskId: '1', status: 'deleted' }, now).file
    file = updateTask(file, { taskId: '1', status: 'pending' }, now).file
    assert.deepEqual(file.tasks.map((t) => [t.id, t.blocks, t.blockedBy]), [['1', [], []], ['2', [], []], ['3', [], []]])
  })

  it('takes no dependency on a deleted task, or for one', () => {
    let file = made(made(emptyTaskFile('acme/app'), 'a'), 'b')
    file = updateTask(file, { taskId: '1', status: 'deleted' }, now).file
    assert.throws(() => updateTask(file, { taskId: '2', addBlockedBy: ['1'] }, now), /task 1 is deleted/)
    assert.throws(() => updateTask(file, { taskId: '1', addBlocks: ['2'] }, now), /task 1 is deleted/)
    assert.deepEqual(updateTask(file, { taskId: '1', status: 'pending', addBlocks: ['2'] }, now).task.blocks, ['2'], 'restored in the same call')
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

  const subjects = (file: TaskFile): string[] => listTasks(file, { workKey: workKeyOf(scope) }).map((t) => t.subject)
  const steps = (...names: string[]) => names.map((subject) => ({ subject, status: 'pending' }))

  it('keeps the order of the newest plan and the numbers of the tasks, and the tasks of other sessions as they were', () => {
    let file = plan(made(emptyTaskFile('acme/app'), 'theirs', other), steps('a', 'b'))
    const theirs = getTask(file, '1')
    const result = replacePlan(file, scope, { steps: steps('b', 'a') }, 'codex', now)
    assert.deepEqual(result.tasks.map((t) => [t.subject, t.id]), [['b', '3'], ['a', '2']])
    file = plan(result.file, steps('b', 'new', 'a'))
    assert.deepEqual(subjects(file), ['b', 'new', 'a'], 'a step put before one that exists stays there')
    file = updateTask(file, { taskId: '3', status: 'completed' }, now).file
    assert.deepEqual(subjects(file), ['b', 'new', 'a'], 'an update moves nothing')
    assert.deepEqual(getTask(file, '1'), theirs)
  })

  it('takes a description with a step, and keeps the one it has when a later plan leaves it out', () => {
    let file = plan(emptyTaskFile('acme/app'), [{ subject: 'a', status: 'pending', description: 'npm test passes' } as never])
    assert.equal(getTask(file, '1').description, 'npm test passes')
    file = plan(file, [{ subject: 'a', status: 'in_progress' }])
    assert.equal(getTask(file, '1').description, 'npm test passes')
    file = plan(file, [{ subject: 'a', status: 'in_progress', description: 'npm test and lint' } as never])
    assert.equal(getTask(file, '1').description, 'npm test and lint')
    assert.throws(() => plan(file, [{ subject: 'a', status: 'pending', description: 3 } as never]), /step 1 description must be text/)
  })

  it('refuses a deleted step: leaving it out deletes it', () => {
    assert.throws(() => plan(emptyTaskFile('acme/app'), [{ subject: 'a', status: 'deleted' }]), /leave a step out/)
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

  it('refuses every call while the file is damaged, names it, leaves it as it is and starts no empty list', () => {
    const dir = tmp()
    const file = taskFilePath(dir, 'acme/app')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const text of ['{ not json', 'null', '[]', '{"schema":2}']) {
      fs.writeFileSync(file, text)
      for (let call = 1; call <= 3; call++) {
        assert.throws(() => changeTaskFile(dir, 'acme/app', (f) => ({ file: made(f, 'x'), result: null })), (err: Error) => err instanceof TaskRefused && err.message.includes(file), `${text}, call ${call}`)
        assert.throws(() => readTaskFile(file, 'acme/app'), /damaged/)
      }
      assert.equal(fs.readFileSync(file, 'utf8'), text)
    }
    fs.renameSync(file, `${file}.old`)
    changeTaskFile(dir, 'acme/app', (f) => ({ file: made(f, 'x'), result: null }))
    assert.equal(readTaskFile(file, 'acme/app').tasks.length, 1, 'the owner has moved it away')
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

describe('task store: how many tasks may be open', () => {
  const many = (count: number, who: TaskScope = scope): TaskFile =>
    Array.from({ length: count }, (_, i) => `step ${i}`).reduce((file, subject) => made(file, subject, who), emptyTaskFile('acme/app'))
  const full = many(MAX_OPEN_TASKS)

  it('counts open tasks only, so completed ones make room', () => {
    assert.throws(() => made(full, 'one more'), /at most 500 open tasks/)
    const file = updateTask(full, { taskId: '1', status: 'completed' }, now).file
    const again = made(file, 'one more')
    assert.equal(again.tasks.length, MAX_OPEN_TASKS + 1)
    assert.throws(() => updateTask(again, { taskId: '1', status: 'pending' }, now), /at most 500 open tasks/, 'reopening counts')
    assert.equal(updateTask(again, { taskId: '2', status: 'in_progress' }, now).task.status, 'in_progress')
    assert.equal(updateTask(file, { taskId: '1', status: 'pending' }, now).task.status, 'pending', 'there is room for it')
  })

  it('takes a plan that ends with room, whatever it replaces, and refuses one that does not', () => {
    const others = many(MAX_OPEN_TASKS - 2, other)
    const steps = (...names: string[]) => ({ steps: names.map((subject) => ({ subject, status: 'pending' })) })
    const atLimit = replacePlan(others, scope, steps('a', 'b'), 'codex', now).file
    assert.deepEqual(replacePlan(atLimit, scope, steps('c'), 'codex', now).tasks.map((t) => t.subject), ['c'])
    assert.deepEqual(replacePlan(atLimit, scope, steps('c', 'd'), 'codex', now).tasks.map((t) => t.subject), ['c', 'd'])
    assert.throws(() => replacePlan(atLimit, scope, steps('a', 'b', 'c'), 'codex', now), /at most 500 open tasks/)
    const done = replacePlan(atLimit, scope, { steps: [{ subject: 'a', status: 'done' }, { subject: 'b', status: 'pending' }, { subject: 'c', status: 'pending' }] }, 'codex', now)
    assert.equal(done.tasks.length, 3)
  })
})

describe('task store: the lock', () => {
  const add = (dir: string, subject: string, waitMs?: number): void => {
    changeTaskFile(dir, 'acme/app', (file) => ({ file: made(file, subject), result: null }), waitMs)
  }
  const stored = (dir: string): string[][] => readTaskFile(taskFilePath(dir, 'acme/app'), 'acme/app').tasks.map((t) => [t.id, t.subject])
  /** As long ago as a writer suspended in the middle would have taken its lock. */
  const age = (file: string, ms: number): void => {
    const then = new Date(Date.now() - ms)
    fs.utimesSync(file, then, then)
  }

  it('waits for a writer that is alive however old its lock is, and never takes its place', () => {
    const dir = tmp()
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    changeTaskFile(dir, 'acme/app', (file) => {
      age(lock, 45_000)
      assert.throws(() => add(dir, 'B', 100), /busy; try again/)
      return { file: made(file, 'A'), result: null }
    })
    assert.deepEqual(stored(dir), [['1', 'A']])
    add(dir, 'B')
    assert.deepEqual(stored(dir), [['1', 'A'], ['2', 'B']])
  })

  it('stores nothing for a writer that lost its lock while it was suspended', () => {
    const dir = tmp()
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    const suspended = (): null =>
      changeTaskFile(dir, 'acme/app', (file) => {
        fs.rmSync(lock)
        add(dir, 'B')
        return { file: made(file, 'A'), result: null }
      })
    assert.throws(suspended, (err: Error) => err instanceof TaskRefused && /not stored; call again/.test(err.message))
    assert.deepEqual(stored(dir), [['1', 'B']])
    assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((n) => n.includes('.tmp.')), [])
  })

  it("leaves another writer's lock where it is when it has lost its own", () => {
    const dir = tmp()
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    changeTaskFile(dir, 'acme/app', (file) => {
      fs.writeFileSync(lock, `${process.pid}:another`)
      return { file, result: null }
    })
    assert.equal(fs.readFileSync(lock, 'utf8'), `${process.pid}:another`)
  })

  it('takes over the lock of a process that is gone, and one from before the machine was started', () => {
    const dir = tmp()
    add(dir, 'a')
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    fs.writeFileSync(lock, `${2 ** 30}:gone`)
    add(dir, 'b')
    fs.writeFileSync(lock, `${process.pid}:reused id`)
    age(lock, (os.uptime() + 3600) * 1000)
    add(dir, 'c')
    assert.deepEqual(stored(dir).map(([, subject]) => subject), ['a', 'b', 'c'])
    assert.equal(fs.existsSync(lock), false)
  })

  it('gives a lock that is not written yet some time, then takes it over', () => {
    const dir = tmp()
    add(dir, 'a')
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    fs.writeFileSync(lock, '')
    assert.throws(() => add(dir, 'b', 50), /busy/)
    age(lock, 15_000)
    add(dir, 'b')
    assert.equal(stored(dir).length, 2)
  })

  it('gives up on a lock it cannot read, with the reason, instead of trying for ever', () => {
    const dir = tmp()
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    fs.mkdirSync(lock, { recursive: true })
    assert.throws(() => add(dir, 'a', 100), (err: Error) => err instanceof TaskRefused && /could not be locked \(EISDIR/.test(err.message))
  })

  it('tries the last step again when Windows refuses it for a moment', () => {
    const dir = tmp()
    const real = nodeFs.renameSync
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    let calls = 0
    nodeFs.renameSync = (from, to) => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('in use'), { code: 'EPERM' })
      real(from, to)
    }
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    try {
      add(dir, 'a')
    } finally {
      nodeFs.renameSync = real
      Object.defineProperty(process, 'platform', platform)
    }
    assert.equal(calls, 2)
    assert.deepEqual(stored(dir), [['1', 'a']])
  })
})

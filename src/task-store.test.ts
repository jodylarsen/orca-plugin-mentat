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
    assert.deepEqual(listTasks(file, { owner: scope }).map((t) => t.subject), ['mine'])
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

describe('task store: the size of metadata', () => {
  it('counts what the task has already, so that no number of updates makes it grow past the limit', () => {
    let file = made(emptyTaskFile('acme/app'), 'a')
    const add = (key: string, value: unknown): void => {
      file = updateTask(file, { taskId: '1', metadata: { [key]: value } }, now).file
    }
    add('a', 'x'.repeat(5_000))
    assert.throws(() => add('b', 'x'.repeat(5_000)), (err: Error) => err instanceof TaskRefused && /metadata with the keys the task has already is longer than 8000/.test(err.message))
    assert.deepEqual(Object.keys(getTask(file, '1').metadata ?? {}), ['a'])
    file = updateTask(file, { taskId: '1', metadata: { a: null, b: 'x'.repeat(5_000) } }, now).file
    assert.deepEqual(Object.keys(getTask(file, '1').metadata ?? {}), ['b'], 'a key removed in the same call makes room')
  })
})

describe('task store: two pieces of work with one work key', () => {
  const one: TaskScope = { ...scope, worktreePath: '/w/app', branch: 'a#b' }
  const two: TaskScope = { ...scope, worktreePath: '/w/app#a', branch: 'b' }
  const step = (subject: string) => ({ subject, status: 'pending' })
  const planOf = (file: TaskFile, who: TaskScope, subjects: string[], explanation = who.branch): TaskFile => replacePlan(file, who, { steps: subjects.map(step), explanation }, 'codex', now).file

  it('tells them apart by worktree and branch, so a plan of one neither lists, takes over nor deletes tasks of the other', () => {
    assert.equal(workKeyOf(one), 'local:/w/app#a#b')
    assert.equal(workKeyOf(one), workKeyOf(two))
    const both = planOf(planOf(emptyTaskFile('acme/app'), one, ['same', 'mine']), two, ['same'])
    assert.deepEqual(listTasks(both, { owner: one }).map((t) => t.id), ['1', '2'])
    assert.deepEqual(listTasks(both, { owner: two }).map((t) => t.id), ['3'])
    assert.deepEqual(Object.values(both.explanations).sort(), ['a#b', 'b'], 'nor its explanation')
    const emptied = replacePlan(both, two, { steps: [] }, 'codex', now)
    assert.deepEqual(emptied.tasks, [])
    assert.deepEqual(listTasks(emptied.file, {}).map((t) => t.id), ['1', '2'])
  })

  it('tells hosts apart too', () => {
    const far: TaskScope = { ...one, host: 'far' }
    const file = planOf(planOf(emptyTaskFile('acme/app'), one, ['a']), far, [])
    assert.deepEqual(listTasks(file, { owner: one }).map((t) => t.id), ['1'])
  })
})

describe('task store: replacing the whole list', () => {
  const plan = (file: TaskFile, steps: Array<{ subject: string; status: string; activeForm?: string }>, who: TaskScope = scope): TaskFile =>
    replacePlan(file, who, { steps, explanation: 'why' }, 'codex', now).file

  it('creates the steps in order and reads done as completed', () => {
    const file = plan(emptyTaskFile('acme/app'), [{ subject: 'a', status: 'done' }, { subject: 'b', status: 'in_progress' }])
    assert.deepEqual(listTasks(file, { owner: scope }).map((t) => [t.subject, t.status]), [['a', 'completed'], ['b', 'in_progress']])
    assert.deepEqual(Object.values(file.explanations), ['why'])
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

  const subjects = (file: TaskFile): string[] => listTasks(file, { owner: scope }).map((t) => t.subject)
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

  it('takes no step without a status, which would open completed work again, and then changes no step', () => {
    const dir = tmp()
    const send = (list: unknown[]): unknown => changeTaskFile(dir, 'acme/app', (file) => ({ file: replacePlan(file, scope, { steps: list }, 'codex', now).file, result: null }))
    send([{ subject: 'a', status: 'completed' }, { subject: 'b', status: 'pending' }])
    const before = fs.readFileSync(taskFilePath(dir, 'acme/app'), 'utf8')
    for (const step of [{ subject: 'a' }, { subject: 'a', status: null }, { subject: 'a', status: undefined }, { subject: 'a', status: '' }]) {
      assert.throws(() => send([{ subject: 'b', status: 'completed' }, step]), /step 2 status must be one of/)
      assert.equal(fs.readFileSync(taskFilePath(dir, 'acme/app'), 'utf8'), before)
    }
  })

  it('refuses a step whose number a task has already, and never drops that task', () => {
    const file = { ...made(emptyTaskFile('acme/app'), 'theirs', other), nextId: 1 }
    assert.throws(() => plan(file, steps('mine')), /next task number, 1, cannot be used/)
    assert.throws(() => made(file, 'mine'), /next task number, 1, cannot be used/)
    const twice: TaskFile = { ...file, nextId: 2, tasks: [...file.tasks, ...made(emptyTaskFile('acme/app'), 'mine').tasks] }
    assert.throws(() => plan(twice, steps('mine')), /two tasks have the same number/)
    assert.throws(() => made({ ...file, nextId: 10_000_000_000 }, 'x'), /cannot be used/)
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

  /** Three tasks of two sessions, the first of which blocks the second, and a deleted one. */
  const sound = (): TaskFile => {
    let file = made(made(made(made(emptyTaskFile('acme/app'), 'theirs', other), 'b'), 'c'), 'gone')
    file = updateTask(file, { taskId: '1', addBlocks: ['2'] }, now).file
    return updateTask(file, { taskId: '4', status: 'deleted' }, now).file
  }
  const damages: Array<[string, (file: any) => void, RegExp]> = [
    ['nextId set back', (f) => (f.nextId = 1), /its nextId is 1, and task 1 is there already/],
    ['nextId equal to the highest number', (f) => (f.nextId = 4), /its nextId is 4, and task 4/],
    ['nextId that is no safe integer', (f) => (f.nextId = 2 ** 53), /nextId is no task number/],
    ['nextId with a fraction', (f) => (f.nextId = 7.5), /nextId is no task number/],
    ['a number twice', (f) => (f.tasks[2].id = '1'), /task number 1 is there twice/],
    ['a number of another form', (f) => (f.tasks[2].id = '03'), /entry 3 of its tasks has no task number/],
    ['a task that is none', (f) => (f.tasks[2] = null), /entry 3/],
    ['a dependency on one side only', (f) => (f.tasks[1].blockedBy = []), /task 1 names task 2 in blocks, which does not name it in blockedBy/],
    ['the other side only', (f) => (f.tasks[0].blocks = []), /task 2 names task 1 in blockedBy, which does not name it in blocks/],
    ['a dependency on no task', (f) => (f.tasks[2].blocks = ['9']), /task 3 names task 9 in blocks, which is not there/],
    ['a dependency twice', (f) => (f.tasks[0].blocks = ['2', '2']), /task 1 has no valid blocks/],
    ['a circle', (f) => ((f.tasks[0].blockedBy = ['2']), (f.tasks[1].blocks = ['1'])), /in a circle/],
    ['a deleted task with a dependency', (f) => (f.tasks[0].status = 'deleted'), /task 1 is deleted and still has dependencies/],
    ['another project', (f) => (f.project = 'acme/other'), /names another project/],
    ['explanations that are no text', (f) => (f.explanations = { a: 1 }), /explanations/],
    ['a scope that names no worktree', (f) => ((f.tasks[1].scope.worktreePath = ''), (f.tasks[1].workKey = `local:#${f.tasks[1].scope.branch}`)), /task 2 has no valid scope/],
    ['a scope of another project', (f) => (f.tasks[1].scope.project = 'acme/other'), /task 2 has no valid scope/],
    ['another branch than the work key', (f) => (f.tasks[1].scope.branch = 'x'), /task 2 has no valid workKey/],
    ...(['subject', 'description', 'status', 'blocks', 'blockedBy', 'scope', 'workKey', 'createdBy', 'createdAt', 'updatedAt'] as const).map((name): [string, (file: any) => void, RegExp] => [`no ${name}`, (f) => delete f.tasks[1][name], new RegExp(`task 2 has no valid ${name}`)]),
    ...(['activeForm', 'owner', 'metadata'] as const).map((name): [string, (file: any) => void, RegExp] => [`${name} of another type`, (f) => (f.tasks[1][name] = null), new RegExp(`task 2 has no valid ${name}`)])
  ]

  it('refuses a file whose tasks do not fit together, keeps it as it is and names what is wrong', () => {
    const dir = tmp()
    const file = taskFilePath(dir, 'acme/app')
    changeTaskFile(dir, 'acme/app', () => ({ file: sound(), result: null }))
    assert.equal(readTaskFile(file, 'acme/app').tasks.length, 4)
    for (const [name, damage, what] of damages) {
      const broken = structuredClone(sound())
      damage(broken)
      const text = JSON.stringify(broken)
      fs.writeFileSync(file, text)
      const refusal = (err: Error): boolean => err instanceof TaskRefused && what.test(err.message) && err.message.includes(file)
      assert.throws(() => readTaskFile(file, 'acme/app'), refusal, name)
      assert.throws(() => changeTaskFile(dir, 'acme/app', (f) => ({ file: replacePlan(f, scope, { steps: steps('new') }, 'codex', now).file, result: null })), refusal, name)
      assert.equal(fs.readFileSync(file, 'utf8'), text, name)
    }
  })

  const steps = (...names: string[]) => names.map((subject) => ({ subject, status: 'pending' }))

  it('stores no change that it would refuse to read', () => {
    const dir = tmp()
    assert.throws(() => changeTaskFile(dir, 'acme/app', (f) => ({ file: { ...made(f, 'a'), nextId: 1 }, result: null })), /was not stored, because it would damage/)
    assert.deepEqual(fs.readdirSync(path.dirname(taskFilePath(dir, 'acme/app'))), [])
  })

  it('does not write when nothing changed', () => {
    const dir = tmp()
    changeTaskFile(dir, 'acme/app', (file) => ({ file, result: null }))
    assert.equal(fs.existsSync(taskFilePath(dir, 'acme/app')), false)
  })

  it('gives every task of processes writing at once its own number, while dead locks are taken over', () => {
    const dir = tmp()
    const lock = `${taskFilePath(dir, 'acme/app')}.lock`
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    const store = fileURLToPath(new URL('./task-store.ts', import.meta.url))
    const script = `
      import { writeFileSync } from 'node:fs'
      import { randomBytes } from 'node:crypto'
      import { changeTaskFile, createTask } from ${JSON.stringify(store)}
      const scope = { host: 'local', project: 'acme/app', worktreePath: '/w/' + process.argv[1], branch: 'b' }
      for (let i = 0; i < 25; i++) {
        writeFileSync(${JSON.stringify(lock)} + '.${2 ** 30}.' + randomBytes(8).toString('hex'), '')
        changeTaskFile(${JSON.stringify(dir)}, 'acme/app', (file) => ({ file: createTask(file, scope, { subject: process.argv[1] + i, description: 'x' }, 'claude', Date.now()).file, result: null }))
      }`
    const children = ['a', 'b', 'c'].map((name) => {
      const done = new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, name], { stdio: 'inherit' })
        child.on('error', reject)
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${name} exited ${code}`))))
      })
      return done
    })
    return Promise.all(children).then(() => {
      const file = readTaskFile(taskFilePath(dir, 'acme/app'), 'acme/app')
      assert.equal(file.tasks.length, 75)
      assert.equal(new Set(file.tasks.map((t) => t.id)).size, 75)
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

  const lockOf = (dir: string): string => `${taskFilePath(dir, 'acme/app')}.lock`
  const claims = (dir: string): string[] => fs.readdirSync(path.dirname(lockOf(dir))).filter((n) => /\.(?:lock|commit)\b/.test(n)).map((n) => path.join(path.dirname(lockOf(dir)), n))
  /** The claim of a process, as `tryLock` leaves it. */
  const plant = (dir: string, pid: number, name = 'a'): string => {
    const file = `${lockOf(dir)}.${pid}.${name.repeat(16)}`
    fs.writeFileSync(file, '')
    return file
  }
  const GONE = 2 ** 30

  it('waits for a writer that is alive however old its lock is, and never takes its place', () => {
    const dir = tmp()
    changeTaskFile(dir, 'acme/app', (file) => {
      age(claims(dir)[0], 45_000)
      assert.throws(() => add(dir, 'B', 100), new RegExp(`busy; try again \\(process ${process.pid} holds `))
      return { file: made(file, 'A'), result: null }
    })
    assert.deepEqual(stored(dir), [['1', 'A']])
    add(dir, 'B')
    assert.deepEqual(stored(dir), [['1', 'A'], ['2', 'B']])
    assert.deepEqual(claims(dir), [])
  })

  it('stores nothing for a writer whose lock was removed while it was suspended', () => {
    const dir = tmp()
    const suspended = (): null =>
      changeTaskFile(dir, 'acme/app', (file) => {
        for (const claim of claims(dir)) fs.rmSync(claim)
        add(dir, 'B')
        return { file: made(file, 'A'), result: null }
      })
    assert.throws(suspended, (err: Error) => err instanceof TaskRefused && /not stored; call again/.test(err.message))
    assert.deepEqual(stored(dir), [['1', 'B']])
    assert.deepEqual(fs.readdirSync(path.dirname(lockOf(dir))).filter((n) => n.includes('.tmp.')), [])
  })

  /** Runs `use` with `at` called before every step on a file that the lock and the store take. */
  const interleaved = (at: (step: 'rename' | 'rm', file: string, go: () => void) => void, use: () => void): void => {
    const { renameSync, rmSync } = nodeFs
    nodeFs.renameSync = (from, to) => at('rename', String(to), () => renameSync(from, to))
    nodeFs.rmSync = (file, options) => at('rm', String(file), () => rmSync(file, options))
    try {
      use()
    } finally {
      Object.assign(nodeFs, { renameSync, rmSync })
    }
  }

  it('lets no late takeover of a dead lock remove the lock of a writer that is about to store', () => {
    const dir = tmp()
    add(dir, 'first')
    const dead = plant(dir, GONE)
    const target = taskFilePath(dir, 'acme/app')
    let takeover: (() => void) | null = null
    const happened: string[] = []
    interleaved(
      (step, file, go) => {
        if (file === dead && !takeover) {
          // B has seen the dead lock and is about to clear it. A runs first, from the same observation.
          takeover = go
          add(dir, 'A')
          happened.push('A stored')
          return
        }
        if (step === 'rename' && file === target && happened.length === 0) {
          // A has passed its last look. Now B's step goes on, and C comes.
          happened.push('A at its rename')
          takeover?.()
          assert.throws(() => add(dir, 'C', 60), /busy/)
          happened.push('C refused')
        }
        go()
      },
      () => add(dir, 'B')
    )
    assert.deepEqual(happened, ['A at its rename', 'C refused', 'A stored'])
    assert.deepEqual(stored(dir).map(([, subject]) => subject), ['first', 'A', 'B'], 'whoever was told that its task is stored has it stored')
  })

  it('lets no writer between the last look and the rename of another, even when the lock was removed by hand', () => {
    const dir = tmp()
    add(dir, 'first')
    let isFirst = true
    interleaved(
      (step, file, go) => {
        if (step === 'rename' && isFirst) {
          isFirst = false
          for (const claim of claims(dir).filter((c) => c.includes('.lock.'))) fs.unlinkSync(claim)
          assert.throws(() => add(dir, 'C', 60), /busy; .*\.commit\./)
        }
        go()
      },
      () => add(dir, 'A')
    )
    add(dir, 'C')
    assert.deepEqual(stored(dir).map(([, subject]) => subject), ['first', 'A', 'C'])
  })

  it('gives way when another claim appears between its look and its own claim', () => {
    const dir = tmp()
    add(dir, 'first')
    const { writeFileSync } = nodeFs
    let rival = ''
    nodeFs.writeFileSync = (...args) => {
      if (!rival && String(args[0]).includes('.lock.')) rival = plant(dir, process.pid, 'b')
      return writeFileSync(...args)
    }
    try {
      assert.throws(() => add(dir, 'x', 50), /busy/)
    } finally {
      nodeFs.writeFileSync = writeFileSync
    }
    assert.deepEqual(claims(dir), [rival], 'it took its own claim back and left the other')
  })

  it("leaves another writer's lock where it is when it has lost its own", () => {
    const dir = tmp()
    let another = ''
    changeTaskFile(dir, 'acme/app', (file) => {
      for (const claim of claims(dir)) fs.rmSync(claim)
      another = plant(dir, process.pid)
      return { file, result: null }
    })
    assert.deepEqual(claims(dir), [another])
  })

  it('takes over the lock of a process that is gone, and one from before the machine was started', () => {
    const dir = tmp()
    add(dir, 'a')
    plant(dir, GONE)
    plant(dir, GONE, 'b')
    add(dir, 'b')
    age(plant(dir, process.pid), (os.uptime() + 3600) * 1000)
    add(dir, 'c')
    assert.deepEqual(stored(dir).map(([, subject]) => subject), ['a', 'b', 'c'])
    assert.deepEqual(claims(dir), [])
  })

  it('takes a lock file whose holder it cannot tell for held, and names it', () => {
    const dir = tmp()
    add(dir, 'a')
    for (const name of ['', '.x', '.0.aaaaaaaaaaaaaaaa', `.${process.pid}`]) {
      const file = `${lockOf(dir)}${name}`
      fs.writeFileSync(file, `${GONE}:gone`)
      assert.throws(() => add(dir, 'b', 30), (err: Error) => /busy; try again \(an unknown process holds /.test(err.message) && err.message.includes(`${file};`))
      assert.equal(fs.existsSync(file), true)
      fs.rmSync(file)
    }
  })

  it('gives up on a lock it cannot make, with the reason, instead of trying for ever', () => {
    const dir = tmp()
    const { writeFileSync } = nodeFs
    nodeFs.writeFileSync = () => {
      throw Object.assign(new Error('no'), { code: 'EACCES' })
    }
    try {
      assert.throws(() => add(dir, 'a', 100), (err: Error) => err instanceof TaskRefused && /could not be locked \(EACCES/.test(err.message))
    } finally {
      nodeFs.writeFileSync = writeFileSync
    }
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

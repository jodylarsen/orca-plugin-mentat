import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DriverRecord, WorkState } from './driver-types'
import { WORK_STATES } from './work-states'
import { MAX_TASK_DIGEST_CHARS, joinTasks, taskDigest } from './task-join'
import { createTask, emptyTaskFile, updateTask, type Task, type TaskFile, type TaskScope } from './task-store'

const scope = (branch: string): TaskScope => ({ host: 'local', project: 'acme/app', worktreePath: '/w/app', branch })
const KEY_A = 'local:/w/app#feat/a'

function tasksOf(...made: Array<[string, string, string?]>): Task[] {
  let file: TaskFile = emptyTaskFile('acme/app')
  for (const [branch, subject, status] of made) {
    const created = createTask(file, scope(branch), { subject }, 'claude', 1)
    file = created.file
    if (status) file = updateTask(file, { taskId: created.task.id, status }, 2).file
  }
  return file.tasks
}

/** The record of the work with this key, in the worktree `/w/app`. */
const record = (key: string, state: WorkState, extra: Partial<DriverRecord> = {}): DriverRecord =>
  ({ schema: 1, key: `local:${key}`, host: 'local', sessionId: key, kind: 'terminal', work: { key, host: 'local', worktreePath: '/w/app', branch: key.replace('local:/w/app#', '') } as DriverRecord['work'], state, stateSince: 10, rule: 'none', reason: `state is ${state}`, next: null, criteria: [], failedGateTips: [], failedCiHeads: [], ...extra }) as DriverRecord

describe('joining tasks to the session driver', () => {
  it("takes a task's session facts from the driver record with the same work key, never from the task", () => {
    const rows = joinTasks(tasksOf(['feat/a', 'one', 'completed']), [record(KEY_A, 'working')])
    assert.equal(rows[0].status, 'completed')
    assert.deepEqual(rows[0].session, { state: 'working', since: 10, reason: 'state is working' })
    assert.deepEqual(rows[0].flags, [], 'a task that is done on a branch still being worked on is normal')
  })

  it('flags an open task whose work key has no driver record as without a session', () => {
    const rows = joinTasks(tasksOf(['feat/a', 'one']), [])
    assert.equal(rows[0].session, null)
    assert.deepEqual(rows[0].flags, ['no-session'])
  })

  it('does not flag a completed task without a session, since the work may be over', () => {
    assert.deepEqual(joinTasks(tasksOf(['feat/a', 'one', 'completed']), [])[0].flags, [])
  })

  it('flags an open task on work that landed, a lost session and a session waiting on the owner', () => {
    const open = tasksOf(['feat/a', 'one'])
    assert.deepEqual(joinTasks(open, [record(KEY_A, 'merged')])[0].flags, ['work-landed'])
    assert.deepEqual(joinTasks(open, [record(KEY_A, 'done')])[0].flags, ['work-landed'])
    assert.deepEqual(joinTasks(open, [record(KEY_A, 'session_lost')])[0].flags, ['session-lost'])
    assert.deepEqual(joinTasks(open, [record(KEY_A, 'needs_owner')])[0].flags, ['needs-owner'])
  })

  it('joins no session to a work key that means two pieces of work, and says so', () => {
    const one: TaskScope = { ...scope('a#b'), worktreePath: '/w/app' }
    const two: TaskScope = { ...scope('b'), worktreePath: '/w/app#a' }
    const first = createTask(emptyTaskFile('acme/app'), one, { subject: 'one' }, 'claude', 1).file
    const { tasks } = createTask(first, two, { subject: 'two' }, 'claude', 1).file
    const work = record('local:/w/app#a#b', 'merged')
    const rows = joinTasks(tasks, [work])
    assert.deepEqual(rows.map((r) => [r.session, r.flags]), [[null, ['ambiguous-key']], [null, ['ambiguous-key']]])
    const text = taskDigest(rows)
    assert.match(text, /^a#b: not joined, .*\n {2}1 \[pending\] one <ambiguous-key>$/m, 'each has a heading of its own')
    assert.match(text, /^b: not joined, .*\n {2}2 \[pending\] two <ambiguous-key>$/m)
    // Also when only one of them has tasks: the record says whose it is.
    assert.equal(joinTasks([tasks[0]], [work])[0].session?.state, 'merged')
    assert.deepEqual(joinTasks([tasks[1]], [work])[0].flags, ['ambiguous-key'])
  })

  it('ignores a driver record that has no work item, and deleted tasks', () => {
    const tasks = tasksOf(['feat/a', 'one'], ['feat/a', 'two', 'deleted'])
    const rows = joinTasks(tasks, [record(KEY_A, 'working', { work: null })])
    assert.deepEqual(rows.map((r) => r.id), ['1'])
    assert.equal(rows[0].session, null)
  })
})

describe('the digest of tasks for a leader', () => {
  it('groups tasks by work and puts what needs attention first', () => {
    const tasks = tasksOf(['feat/a', 'build it', 'in_progress'], ['feat/b', 'orphan'])
    const text = taskDigest(joinTasks(tasks, [record(KEY_A, 'working')]))
    assert.ok(text.indexOf('feat/b') < text.indexOf('feat/a'), 'the work without a session comes first')
    assert.match(text, /no session/)
    assert.match(text, /1 \[in_progress\] build it/)
  })

  it('is empty when there are no tasks and never longer than its limit', () => {
    assert.equal(taskDigest([]), '')
    const many: Array<[string, string]> = Array.from({ length: 400 }, (_, i) => [`feat/${i}`, `task number ${i} with a long subject`])
    const text = taskDigest(joinTasks(tasksOf(...many), []))
    assert.ok(text.length <= MAX_TASK_DIGEST_CHARS)
    assert.match(text, /more not shown/)
  })

  const lineCounts = (text: string): { rows: number; omitted: number } => ({ rows: text.split('\n').filter((l) => /^ {2}\d+ \[/.test(l)).length, omitted: Number(/^(\d+) more not shown$/m.exec(text)?.[1] ?? 0) })

  it('cuts one long list row by row, keeps its flags, and counts what it leaves out', () => {
    const steps: Array<[string, string]> = Array.from({ length: 100 }, (_, i) => ['feat/a', `${String(i).padStart(3, '0')} ${'x'.repeat(96)}`])
    const text = taskDigest(joinTasks(tasksOf(...steps), []))
    assert.ok(text.length <= MAX_TASK_DIGEST_CHARS)
    assert.match(text, /^feat\/a: no session\n {2}1 \[pending\] 000 x+ <no-session>\n/)
    const { rows, omitted } = lineCounts(text)
    assert.ok(rows > 30, String(rows))
    assert.equal(rows + omitted, 100)
  })

  it('shows open tasks before completed ones when it has to cut', () => {
    const steps: Array<[string, string, string?]> = [...Array.from({ length: 99 }, (_, i): [string, string, string] => ['feat/a', `${i} ${'x'.repeat(96)}`, 'completed']), ['feat/a', 'the open one']]
    assert.match(taskDigest(joinTasks(tasksOf(...steps), [])), /the open one <no-session>/)
  })

  it('lets a long list hide no other work', () => {
    const steps: Array<[string, string]> = [...Array.from({ length: 100 }, (_, i): [string, string] => ['feat/a', `${i} ${'x'.repeat(96)}`]), ['feat/b', 'other work'], ['feat/c', 'third work']]
    const text = taskDigest(joinTasks(tasksOf(...steps), []))
    assert.match(text, /other work <no-session>/)
    assert.match(text, /third work <no-session>/)
    const { rows, omitted } = lineCounts(text)
    assert.equal(rows + omitted, 102)
    assert.ok(text.length > MAX_TASK_DIGEST_CHARS / 2, 'the room the others do not need is used')
  })

  /** Pieces of work with one open task each and every text as long as it is shown; `states` go round. */
  const wide = (count: number, states: readonly WorkState[], subject = 's'.repeat(120)): string => {
    const branches = Array.from({ length: count }, (_, i) => `${String(i).padStart(3, '0')}${'b'.repeat(117)}`)
    const records = branches.map((branch, i) => record(`local:/w/app#${branch}`, states[i % states.length], { reason: 'r'.repeat(120) }))
    return taskDigest(joinTasks(tasksOf(...branches.map((b): [string, string] => [b, subject])), records))
  }

  it('shows work with the longest heading and row there can be, instead of nothing', () => {
    for (const count of [1, 14, 15, 16, 40]) {
      const text = wide(count, ['needs_owner', 'session_lost', 'merged', ...WORK_STATES])
      const { rows, omitted } = lineCounts(text)
      assert.ok(rows >= Math.min(count, 13), `${rows} of ${count}`)
      assert.equal(rows + omitted, count)
      assert.ok(text.length <= MAX_TASK_DIGEST_CHARS)
    }
  })

  it('gives a list that has to share the room its heading and one row at the least, also with the longest number, state, status and flag', () => {
    for (const state of WORK_STATES) {
      const groups = Array.from({ length: 30 }, (_, g) => Array.from({ length: 50 }, (_, i) => ({ id: String(9_000_000_000 + g * 100 + i), subject: 's'.repeat(120), status: 'in_progress' as const, workKey: `k${g}`, branch: `${g}`.padEnd(120, 'b'), session: { state, since: 1, reason: 'r'.repeat(120) }, flags: ['session-lost' as const] })))
      const { rows, omitted } = lineCounts(taskDigest(groups.flat()))
      assert.ok(rows >= 12, `${state}: ${rows}`)
      assert.equal(rows + omitted, 1500)
    }
  })

  it('goes on with shorter work after a piece that does not fit in what is left', () => {
    const short = Array.from({ length: 8 }, (_, i): [string, string] => [`feat/${i}`, `short ${i}`])
    const long = Array.from({ length: 16 }, (_, i): [string, string] => [`${String(i).padStart(2, '0')}${'b'.repeat(118)}`, 's'.repeat(120)])
    const records = long.map(([branch]) => record(`local:/w/app#${branch}`, 'needs_owner', { reason: 'r'.repeat(120) }))
    const text = taskDigest(joinTasks(tasksOf(...long, ...short), records))
    assert.match(text, /short 0/)
    assert.equal(lineCounts(text).rows + lineCounts(text).omitted, 24)
  })

  it('counts every task left out of many pieces of work, and scrubs a branch name', () => {
    const many: Array<[string, string]> = Array.from({ length: 400 }, (_, i) => [`feat/${i}`, `task ${i}`])
    const text = taskDigest(joinTasks(tasksOf(...many), []))
    const { rows, omitted } = lineCounts(text)
    assert.equal(rows + omitted, 400)
    const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    assert.doesNotMatch(taskDigest(joinTasks(tasksOf([`feat/${secret}`, 'x']), [])), new RegExp(secret))
  })

  it('redacts a secret in a task subject before it reaches the leader', () => {
    const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
    const tasks = tasksOf(['feat/a', `use token ${secret} to push`])
    assert.doesNotMatch(taskDigest(joinTasks(tasks, [])), new RegExp(secret))
  })

  it('shows no text a session wrote beyond the task subject and the driver reason', () => {
    const tasks = tasksOf(['feat/a', 'x'])
    const withBody = createTask(emptyTaskFile('acme/app'), scope('feat/a'), { subject: 'x', description: 'SECRET-BODY' }, 'claude', 1).task
    assert.doesNotMatch(taskDigest(joinTasks([withBody, ...tasks], [])), /SECRET-BODY/)
  })
})

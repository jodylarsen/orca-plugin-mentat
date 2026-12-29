import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { WorkState } from './driver-types'
import { ANY_STATE } from './session-states'
import { WORK_STATES, WORK_TRANSITIONS, transitionKind, workStateLabel, workStateMachineView, workStateUrgency } from './work-states'

describe('work state machine', () => {
  const view = workStateMachineView()
  const ids = new Set(view.states.map((s) => s.id))

  it('shows every state with a label, a meaning and an entry condition', () => {
    assert.equal(view.id, 'work-state')
    assert.equal(view.anyState, ANY_STATE)
    assert.equal(ids.size, 24)
    assert.deepEqual([...ids].sort(), [...WORK_STATES].sort())
    for (const s of view.states) assert.ok(s.label && s.meaning.endsWith('.') && s.enterWhen.endsWith('.'), s.id)
  })

  it('names only existing states in its transitions, each pair once, and reaches every state', () => {
    const pairs = new Set<string>()
    for (const t of view.transitions) {
      assert.ok(t.from === ANY_STATE || ids.has(t.from), t.from)
      assert.ok(ids.has(t.to), t.to)
      assert.ok(t.label)
      pairs.add(`${t.from}>${t.to}`)
    }
    assert.equal(pairs.size, WORK_TRANSITIONS.length)
    const reached = new Set(view.transitions.flatMap((t) => [t.from, t.to]))
    for (const id of ids) assert.ok(reached.has(id), id)
  })

  it('orders states by urgency', () => {
    const order: WorkState[] = ['blocked', 'session_lost', 'unknown', 'needs_owner', 'needs_commit', 'ci_pending', 'working', 'paused', 'merged', 'done', 'unmanaged']
    const ranks = order.map(workStateUrgency)
    for (let i = 1; i < ranks.length; i++) assert.ok(ranks[i - 1] < ranks[i], `${order[i - 1]} before ${order[i]}`)
    assert.ok(workStateUrgency('merge_ready') < workStateUrgency('gates_running'))
  })

  it('labels states', () => assert.equal(workStateLabel('needs_pr'), 'needs a pull request'))

  const kinds: Array<[WorkState | undefined, WorkState, ReturnType<typeof transitionKind>]> = [
    [undefined, 'needs_commit', 'first'],
    ['ci_pending', 'ci_pending', 'same'],
    ['needs_commit', 'gates_due', 'forward'],
    ['needs_commit', 'needs_pr', 'forward'],
    ['ci_pending', 'ci_failed', 'forward'],
    ['ci_failed', 'needs_commit', 'back'],
    ['merge_ready', 'ci_pending', 'back'],
    ['merge_ready', 'merged', 'forward'],
    ['merged', 'done', 'forward'],
    ['done', 'merged', 'back'],
    ['working', 'needs_push', 'forward'],
    ['needs_push', 'working', 'hold'],
    ['done', 'unknown', 'hold'],
    ['done', 'needs_commit', 'reopen'],
    ['merged', 'merge_ready', 'reopen'],
    ['unfinished', 'merge_ready', 'forward'],
    ['done', 'unfinished', 'reopen']
  ]
  for (const [from, to, kind] of kinds) it(`${from ?? 'nothing'} to ${to} is ${kind}`, () => assert.equal(transitionKind(from, to), kind))
})

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  DEFAULT_SELF_REVIEW_EVERY_WAKES,
  INITIAL_WAKE_STATE,
  afterWake,
  countWake,
  decideWake,
  readWakeState,
  wakesUntilSelfReview,
  writeWakeState,
  type WakeFacts,
  type WakeState
} from './wake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
function tempFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-wake-'))
  dirs.push(d)
  return path.join(d, 'wake-state.json')
}

const state = (over: Partial<WakeState> = {}): WakeState => ({ ...INITIAL_WAKE_STATE, ...over })
const facts = (over: Partial<WakeFacts> = {}): WakeFacts => ({
  mode: 'auto',
  supervisor: 'idle',
  supervisorState: 'done',
  completed: 10,
  requested: 10,
  state: state({ wakes: 1 }),
  selfReviewEveryWakes: 50,
  nowMs: 1_000_000,
  ...over
})

describe('wake decision', () => {
  it('defaults to a self-review every 50 wakes', () => {
    assert.equal(DEFAULT_SELF_REVIEW_EVERY_WAKES, 50)
  })

  it('sends the next check when the supervisor is idle and nothing else is due', () => {
    assert.deepEqual(decideWake(facts()), { action: 'check', cycle: 11, launch: false })
  })

  // Each row: the facts that differ from an idle supervisor at wake 1, and the decision.
  const auto: Array<[string, Partial<WakeFacts>, ReturnType<typeof decideWake>]> = [
    ['waits while the last check is still open', { requested: 11 }, { action: 'skipped', message: 'Check 11 is already requested (completed=10).' }],
    ['waits while the supervisor is busy', { supervisor: 'busy', supervisorState: 'working' }, { action: 'skipped', message: 'Supervisor is currently working. Nothing sent.' }],
    ['sends a self-review on the 50th wake since the last one', { state: state({ wakes: 50 }) }, { action: 'self-review' }],
    ['sends no self-review before the 50th wake', { state: state({ wakes: 49 }) }, { action: 'check', cycle: 11, launch: false }],
    ['counts wakes from the last self-review', { state: state({ wakes: 120, lastReviewWake: 80 }) }, { action: 'check', cycle: 11, launch: false }],
    ['uses the configured interval', { state: state({ wakes: 5 }), selfReviewEveryWakes: 5 }, { action: 'self-review' }],
    ['sends a due self-review even while a check is open', { state: state({ wakes: 50 }), requested: 11 }, { action: 'self-review' }],
    ['compacts on the first idle wake after a self-review', { state: state({ wakes: 51, lastReviewWake: 50, compactPending: true }) }, { action: 'compact' }],
    ['compacts before a self-review that is due again', { state: state({ wakes: 100, lastReviewWake: 50, compactPending: true }) }, { action: 'compact' }],
    ['does not compact while the self-review is still running', { supervisor: 'busy', supervisorState: 'working', state: state({ wakes: 51, lastReviewWake: 50, compactPending: true }) }, { action: 'skipped', message: 'Supervisor is currently working. Nothing sent.' }],
    ['launches a supervisor with the next check when none is connected', { supervisor: 'offline' }, { action: 'check', cycle: 11, launch: true }],
    ['launches nothing while the last check is still open', { supervisor: 'offline', requested: 11 }, { action: 'skipped', message: 'Check 11 is already requested (completed=10).' }],
    ['sends no self-review until a check has completed since the last one', { state: state({ wakes: 50, lastReviewCheck: 10 }) }, { action: 'check', cycle: 11, launch: false }],
    ['waits for the open check instead of reviewing nothing new', { state: state({ wakes: 50, lastReviewCheck: 10 }), requested: 11 }, { action: 'skipped', message: 'Check 11 is already requested (completed=10).' }],
    ['holds /compact for 30 s after the self-review went out', { nowMs: 1_000_000, state: state({ wakes: 51, lastReviewWake: 50, compactPending: true, lastReviewAtMs: 990_000 }) }, { action: 'skipped', message: 'Self-review sent 10 s ago; /compact waits until it has had 30 s to start.' }],
    ['compacts once the 30 s have passed', { nowMs: 1_000_000, state: state({ wakes: 51, lastReviewWake: 50, compactPending: true, lastReviewAtMs: 970_000 }) }, { action: 'compact' }],
    ['reviews after a reset of the completed counter instead of waiting to pass the old count', { completed: 3, requested: 3, state: state({ wakes: 50, lastReviewCheck: 200 }) }, { action: 'self-review' }],
    ['leaves a due self-review for when a supervisor is connected', { supervisor: 'offline', state: state({ wakes: 50 }) }, { action: 'check', cycle: 11, launch: true }]
  ]
  for (const [name, over, want] of auto) {
    it(name, () => assert.deepEqual(decideWake(facts(over)), want))
  }

  it('forced actions skip the counters but not the supervisor state', () => {
    assert.deepEqual(decideWake(facts({ mode: 'self-review' })), { action: 'self-review' })
    assert.deepEqual(decideWake(facts({ mode: 'compact' })), { action: 'compact' })
    assert.deepEqual(decideWake(facts({ mode: 'check', requested: 11 })), { action: 'check', cycle: 11, launch: false })
    assert.deepEqual(decideWake(facts({ mode: 'self-review', supervisor: 'offline' })), {
      action: 'skipped',
      message: 'Supervisor terminal is offline; skipping self-review.'
    })
    assert.deepEqual(decideWake(facts({ mode: 'compact', supervisor: 'busy', supervisorState: 'working' })), {
      action: 'skipped',
      message: 'Supervisor is currently working. Nothing sent.'
    })
  })

  it('treats a bad interval as the default instead of reviewing every wake or never', () => {
    for (const bad of [0, -3, Number.NaN, 2.5]) {
      assert.deepEqual(decideWake(facts({ selfReviewEveryWakes: bad, state: state({ wakes: 49 }) })), { action: 'check', cycle: 11, launch: false })
      assert.deepEqual(decideWake(facts({ selfReviewEveryWakes: bad, state: state({ wakes: 50 }) })), { action: 'self-review' })
    }
  })

  it('says how many wakes are left until the next self-review', () => {
    assert.equal(wakesUntilSelfReview(state({ wakes: 0 }), 50), 50)
    assert.equal(wakesUntilSelfReview(state({ wakes: 49 }), 50), 1)
    assert.equal(wakesUntilSelfReview(state({ wakes: 70, lastReviewWake: 50 }), 50), 30)
    assert.equal(wakesUntilSelfReview(state({ wakes: 200, lastReviewWake: 50 }), 50), 0)
  })
})

describe('wake sequence', () => {
  // An always-idle supervisor that finishes each check before the next wake, one wake a minute.
  function simulate(every: number, wakesToRun: number): string[] {
    let st: WakeState = { ...INITIAL_WAKE_STATE }
    let completed = 0
    let requested = 0
    const sent: string[] = []
    for (let i = 1; i <= wakesToRun; i++) {
      st = countWake(st)
      const nowMs = i * 60_000
      const decision = decideWake({ mode: 'auto', supervisor: 'idle', completed, requested, state: st, selfReviewEveryWakes: every, nowMs })
      st = afterWake(st, decision, completed, nowMs)
      if (decision.action === 'check') requested = completed = decision.cycle
      sent.push(decision.action === 'check' ? `check ${decision.cycle}` : decision.action)
    }
    return sent
  }

  it('keeps sending checks between self-reviews at the smallest interval', () => {
    assert.deepEqual(simulate(1, 9), ['check 1', 'self-review', 'compact', 'check 2', 'self-review', 'compact', 'check 3', 'self-review', 'compact'])
  })

  it('sends one self-review per interval and checks in between', () => {
    const sent = simulate(5, 20)
    // Reviews at wakes 5, 10, 15 and 20; the wakes they and their /compact take count toward the interval.
    assert.equal(sent.filter((a) => a === 'self-review').length, 4)
    assert.equal(sent.filter((a) => a.startsWith('check')).length, 13)
  })
})

describe('wake state', () => {
  it('counts a wake and records what it sent', () => {
    const counted = countWake(state({ wakes: 49 }))
    assert.equal(counted.wakes, 50)
    assert.deepEqual(afterWake(counted, { action: 'self-review' }, 12, 5_000), {
      wakes: 50,
      lastReviewWake: 50,
      lastReviewCheck: 12,
      compactPending: true,
      lastReviewAtMs: 5_000
    })
    assert.deepEqual(afterWake(state({ wakes: 51, lastReviewWake: 50, compactPending: true }), { action: 'compact' }, 12, 9_000), {
      wakes: 51,
      lastReviewWake: 50,
      lastReviewCheck: 0,
      compactPending: false,
      lastReviewAtMs: 0
    })
    // A freshly launched supervisor starts with an empty context: nothing left to compact.
    assert.deepEqual(afterWake(state({ compactPending: true }), { action: 'check', cycle: 3, launch: true }, 2, 0).compactPending, false)
    assert.deepEqual(afterWake(state({ compactPending: true }), { action: 'check', cycle: 3, launch: false }, 2, 0).compactPending, true)
    const skip = state({ wakes: 7 })
    assert.equal(afterWake(skip, { action: 'skipped', message: 'x' }, 2, 0), skip)
  })

  it('round-trips through the state file and starts from the old review counter', () => {
    const file = tempFile()
    assert.deepEqual(readWakeState(file, 6), { state: { ...INITIAL_WAKE_STATE, lastReviewCheck: 6 } })
    writeWakeState(file, state({ wakes: 3, lastReviewWake: 2, lastReviewCheck: 9, compactPending: true, lastReviewAtMs: 42 }))
    assert.deepEqual(readWakeState(file, 6), { state: { wakes: 3, lastReviewWake: 2, lastReviewCheck: 9, compactPending: true, lastReviewAtMs: 42 } })
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['wake-state.json'])
  })

  it('reports a corrupt state file and starts over instead of stopping checks', () => {
    const file = tempFile()
    fs.writeFileSync(file, '{"wakes":"lots"}')
    const res = readWakeState(file, 0)
    assert.deepEqual(res.state, INITIAL_WAKE_STATE)
    fs.writeFileSync(file, '{"wakes":3,"lastReviewWake":2,"lastReviewCheck":9,"compactPending":false}')
    assert.deepEqual(readWakeState(file, 0), { state: { wakes: 3, lastReviewWake: 2, lastReviewCheck: 9, compactPending: false, lastReviewAtMs: 0 } })
    assert.match(res.error ?? '', /wake-state\.json/)
    fs.writeFileSync(file, 'not json')
    assert.match(readWakeState(file, 0).error ?? '', /wake-state\.json/)
  })
})

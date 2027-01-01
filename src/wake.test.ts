import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  DEFAULT_SELF_REVIEW_EVERY_WAKES,
  MAX_CHECK_RESENDS,
  INITIAL_WAKE_STATE,
  afterWake,
  countWake,
  decideWake,
  readWakeState,
  resendNote,
  wakeLimits,
  wakesUntilSelfReview,
  writeWakeState,
  type WakeDecision,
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

const MINUTE = 60_000
const TIMEOUT_MS = 30 * MINUTE
const BUSY_WARN_MS = 60 * MINUTE
const BUSY_GAP_MS = 30 * MINUTE

const state = (over: Partial<WakeState> = {}): WakeState => ({ ...INITIAL_WAKE_STATE, ...over })
const facts = (over: Partial<WakeFacts> = {}): WakeFacts => ({
  mode: 'auto',
  supervisor: 'idle',
  supervisorState: 'done',
  completed: 10,
  requested: 10,
  state: state({ wakes: 1 }),
  selfReviewEveryWakes: 50,
  openCheckTimeoutMs: TIMEOUT_MS,
  busyWarnMs: BUSY_WARN_MS,
  busyGapMs: BUSY_GAP_MS,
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
    ['waits while the last check is still open', { requested: 11 }, { action: 'skipped', reason: 'check-open', message: 'Check 11 is already requested (completed=10).' }],
    ['waits while the supervisor is busy', { supervisor: 'busy', supervisorState: 'working' }, { action: 'skipped', reason: 'busy', newRun: true, message: 'Supervisor is currently working. Nothing sent.' }],
    ['sends a self-review on the 50th wake since the last one', { state: state({ wakes: 50 }) }, { action: 'self-review' }],
    ['sends no self-review before the 50th wake', { state: state({ wakes: 49 }) }, { action: 'check', cycle: 11, launch: false }],
    ['counts wakes from the last self-review', { state: state({ wakes: 120, lastReviewWake: 80 }) }, { action: 'check', cycle: 11, launch: false }],
    ['uses the configured interval', { state: state({ wakes: 5 }), selfReviewEveryWakes: 5 }, { action: 'self-review' }],
    ['sends a due self-review even while a check is open', { state: state({ wakes: 50 }), requested: 11 }, { action: 'self-review' }],
    ['compacts on the first idle wake after a self-review', { state: state({ wakes: 51, lastReviewWake: 50, compactPending: true }) }, { action: 'compact' }],
    ['compacts before a self-review that is due again', { state: state({ wakes: 100, lastReviewWake: 50, compactPending: true }) }, { action: 'compact' }],
    ['does not compact while the self-review is still running', { supervisor: 'busy', supervisorState: 'working', state: state({ wakes: 51, lastReviewWake: 50, compactPending: true }) }, { action: 'skipped', reason: 'busy', newRun: true, message: 'Supervisor is currently working. Nothing sent.' }],
    ['launches a supervisor with the next check when none is connected', { supervisor: 'offline' }, { action: 'check', cycle: 11, launch: true }],
    ['launches nothing while the last check is still open', { supervisor: 'offline', requested: 11 }, { action: 'skipped', reason: 'check-open', message: 'Check 11 is already requested (completed=10).' }],
    ['sends no self-review until a check has completed since the last one', { state: state({ wakes: 50, lastReviewCheck: 10 }) }, { action: 'check', cycle: 11, launch: false }],
    ['waits for the open check instead of reviewing nothing new', { state: state({ wakes: 50, lastReviewCheck: 10 }), requested: 11 }, { action: 'skipped', reason: 'check-open', message: 'Check 11 is already requested (completed=10).' }],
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
      reason: 'busy',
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
      const decision = decideWake({ mode: 'auto', supervisor: 'idle', completed, requested, state: st, selfReviewEveryWakes: every, openCheckTimeoutMs: TIMEOUT_MS, busyWarnMs: BUSY_WARN_MS, busyGapMs: BUSY_GAP_MS, nowMs })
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
      ...INITIAL_WAKE_STATE,
      wakes: 50,
      lastReviewWake: 50,
      lastReviewCheck: 12,
      compactPending: true,
      lastReviewAtMs: 5_000
    })
    assert.deepEqual(afterWake(state({ wakes: 51, lastReviewWake: 50, compactPending: true }), { action: 'compact' }, 12, 9_000), {
      ...INITIAL_WAKE_STATE,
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
    const saved: WakeState = {
      wakes: 3, lastReviewWake: 2, lastReviewCheck: 9, compactPending: true, lastReviewAtMs: 42,
      sentCheck: 10, checkSentAtMs: 43, checkResends: 2, skippedSinceMs: 44, busyWarnedAtMs: 45, lastBusySkipMs: 46
    }
    writeWakeState(file, saved)
    assert.deepEqual(readWakeState(file, 6), { state: saved })
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['wake-state.json'])
  })

  it('reports a corrupt state file and starts over instead of stopping checks', () => {
    const file = tempFile()
    fs.writeFileSync(file, '{"wakes":"lots"}')
    const res = readWakeState(file, 0)
    assert.deepEqual(res.state, INITIAL_WAKE_STATE)
    fs.writeFileSync(file, '{"wakes":3,"lastReviewWake":2,"lastReviewCheck":9,"compactPending":false}')
    assert.deepEqual(readWakeState(file, 0), { state: state({ wakes: 3, lastReviewWake: 2, lastReviewCheck: 9 }) })
    for (const field of ['sentCheck', 'checkSentAtMs', 'checkResends', 'skippedSinceMs', 'busyWarnedAtMs', 'lastBusySkipMs']) {
      const bad = tempFile()
      fs.writeFileSync(bad, JSON.stringify({ ...INITIAL_WAKE_STATE, wakes: 3, [field]: 'soon' }))
      assert.match(readWakeState(bad, 0).error ?? '', /Corrupt/, field)
    }
    assert.match(res.error ?? '', /wake-state\.json/)
    fs.writeFileSync(file, 'not json')
    assert.match(readWakeState(file, 0).error ?? '', /wake-state\.json/)
  })
})

const NOW = 1_000 * MINUTE
/** An open check 11, sent `ms` ago and re-sent `resends` times. */
const openFor = (ms: number, resends = 0, over: Partial<WakeState> = {}): Partial<WakeFacts> => ({
  requested: 11,
  nowMs: NOW,
  state: state({ wakes: 1, sentCheck: 11, checkSentAtMs: NOW - ms, checkResends: resends, ...over })
})
const WAITING: WakeDecision = { action: 'skipped', reason: 'check-open', message: 'Check 11 is already requested (completed=10).' }
const resent = (minutes: number, n: number, launch = false): WakeDecision => ({
  action: 'check',
  cycle: 11,
  launch,
  resend: true,
  warning: `Check 11 was not recorded as completed ${minutes} minutes after it was sent; sending it again (re-send ${n} of 3).`
})

describe('an open check past its timeout', () => {
  const rows: Array<[string, Partial<WakeFacts>, WakeDecision]> = [
    ['waits one millisecond before the timeout', openFor(TIMEOUT_MS - 1), WAITING],
    ['is sent again at the timeout', openFor(TIMEOUT_MS), resent(30, 1)],
    ['is sent again a third time', openFor(TIMEOUT_MS + MINUTE, 2), resent(31, 3)],
    ['waits before the third re-send has had its time', openFor(TIMEOUT_MS - 1, 3), WAITING],
    ['relaunches an offline supervisor', { ...openFor(TIMEOUT_MS), supervisor: 'offline' }, resent(30, 1, true)],
    ['does not relaunch before the timeout', { ...openFor(TIMEOUT_MS - 1), supervisor: 'offline' }, WAITING],
    ['is not sent again when its send time is unknown', openFor(NOW), WAITING],
    ['is not judged by the send time of another check', openFor(TIMEOUT_MS, 0, { sentCheck: 9 }), WAITING],
    ['is not judged by a send time in the future', openFor(-MINUTE), WAITING],
    ['still comes after an owed /compact', openFor(TIMEOUT_MS, 0, { compactPending: true }), { action: 'compact' }],
    ['still comes after a due self-review', openFor(TIMEOUT_MS, 0, { wakes: 50 }), { action: 'self-review' }],
    ['is not sent again to a busy supervisor', { ...openFor(TIMEOUT_MS), supervisor: 'busy', supervisorState: 'working' }, { action: 'skipped', reason: 'busy', newRun: true, message: 'Supervisor is currently working. Nothing sent.' }],
    ['changes nothing for a forced check', { ...openFor(TIMEOUT_MS, 3), mode: 'check' }, { action: 'check', cycle: 11, launch: false }]
  ]
  for (const [name, over, want] of rows) {
    it(name, () => assert.deepEqual(decideWake(facts(over)), want))
  }

  for (const supervisor of ['idle', 'offline'] as const) {
    it(`stops after ${MAX_CHECK_RESENDS} re-sends and warns at every wake (${supervisor})`, () => {
      for (const ms of [TIMEOUT_MS, 5 * TIMEOUT_MS]) {
        const d = decideWake(facts({ ...openFor(ms, 3), supervisor }))
        assert.equal(d.action, 'skipped')
        assert.ok(d.action === 'skipped' && d.warning)
        assert.match(d.message, /does not complete checks: check 11 was sent again 3 times/)
      }
    })
  }

  it('starts the timer at the first wake that sees an open check of unknown age, and only then', () => {
    const first = afterWake(state(), WAITING, 10, NOW)
    assert.deepEqual(first, state({ sentCheck: 11, checkSentAtMs: NOW }))
    assert.equal(afterWake(first, WAITING, 10, NOW + MINUTE), first)
    assert.deepEqual(decideWake(facts({ requested: 11, state: first, nowMs: NOW + TIMEOUT_MS })), resent(30, 1))
  })

  it('counts re-sends of one check, and starts over with the next or a forced one', () => {
    const sent = afterWake(state(), { action: 'check', cycle: 11, launch: false }, 10, NOW)
    assert.deepEqual(sent, state({ sentCheck: 11, checkSentAtMs: NOW }))
    const again = afterWake(sent, resent(30, 1), 10, NOW + TIMEOUT_MS)
    assert.deepEqual(again, state({ sentCheck: 11, checkSentAtMs: NOW + TIMEOUT_MS, checkResends: 1 }))
    const next = afterWake(again, { action: 'check', cycle: 12, launch: false }, 11, NOW + 2 * TIMEOUT_MS)
    assert.deepEqual(next, state({ sentCheck: 12, checkSentAtMs: NOW + 2 * TIMEOUT_MS }))
    const forced = afterWake({ ...again, checkResends: 3 }, { action: 'check', cycle: 11, launch: false }, 10, NOW + 3 * TIMEOUT_MS)
    assert.equal(forced.checkResends, 0)
    // `completed` moved past the recorded check while a later one is open: that one gets its own timer.
    assert.deepEqual(afterWake({ ...again, checkResends: 3 }, WAITING, 11, NOW), state({ sentCheck: 12, checkSentAtMs: NOW }))
  })

  it('goes out four times in all when it is never completed, then only warns', () => {
    let st: WakeState = { ...INITIAL_WAKE_STATE }
    let requested = 0
    const log: string[] = []
    for (let i = 1; i <= 30; i++) {
      st = countWake(st)
      const nowMs = NOW + i * 10 * MINUTE
      const d = decideWake(facts({ completed: 0, requested, state: st, nowMs }))
      if (d.action === 'check') requested = d.cycle
      if (d.action === 'check') log.push(`${i}:${d.resend ? 'resend' : 'new'}`)
      else if (d.action === 'skipped' && d.warning) log.push(`${i}:warn`)
      st = afterWake(st, d, 0, nowMs)
    }
    assert.deepEqual(log.slice(0, 5), ['1:new', '4:resend', '7:resend', '10:resend', '13:warn'])
    assert.equal(log.slice(4).length, 18)
    assert.ok(log.slice(4).every((l) => l.endsWith(':warn')))
  })

  it('names the check, its age and the re-send in the note for the supervisor', () => {
    assert.equal(
      resendNote(state({ sentCheck: 11, checkSentAtMs: NOW - 42 * MINUTE, checkResends: 1 }), 11, NOW),
      'Check 11 was sent 42 minutes ago and is not recorded as completed. Finish it now and record it with the check_complete tool of the mentat MCP server (cycle 11), or, in a session with no such tool, write 11 and a newline to the completed file. (Re-send 2 of 3.)'
    )
  })
})

describe('a supervisor that stays busy', () => {
  const busyFor = (ms: number, warnedAgo?: number, lastSkipAgo = 10 * MINUTE): Partial<WakeFacts> => ({
    supervisor: 'busy',
    supervisorState: 'waiting',
    nowMs: NOW,
    state: state({
      wakes: 1,
      skippedSinceMs: NOW - ms,
      busyWarnedAtMs: warnedAgo === undefined ? 0 : NOW - warnedAgo,
      lastBusySkipMs: NOW - lastSkipAgo
    })
  })
  const rows: Array<[string, Partial<WakeFacts>, boolean]> = [
    ['says nothing on the first busy wake', { ...busyFor(0), state: state({ wakes: 1 }) }, false],
    ['says nothing one millisecond before the limit', busyFor(BUSY_WARN_MS - 1), false],
    ['warns at the limit', busyFor(BUSY_WARN_MS), true],
    ['does not warn again within the limit', busyFor(3 * BUSY_WARN_MS, BUSY_WARN_MS - 1), false],
    ['warns again once the limit has passed since the last warning', busyFor(3 * BUSY_WARN_MS, BUSY_WARN_MS), true],
    ['warns when the last busy skip is exactly the allowed gap ago', busyFor(BUSY_WARN_MS, undefined, BUSY_GAP_MS), true],
    ['starts over when no wake ran for longer than the allowed gap', busyFor(BUSY_WARN_MS, undefined, BUSY_GAP_MS + 1), false],
    ['starts over with state that has no time of the last busy skip', busyFor(BUSY_WARN_MS, undefined, NOW), false],
    ['never warns for a forced action', { ...busyFor(BUSY_WARN_MS), mode: 'check' }, false]
  ]
  for (const [name, over, warns] of rows) {
    it(name, () => {
      const d = decideWake(facts(over))
      assert.ok(d.action === 'skipped' && d.reason === 'busy')
      assert.equal(d.warning === true, warns)
      if (warns) assert.match(d.message, /has been waiting at every wake for \d+ minutes/)
    })
  }

  it('records the run of busy skips and ends it at any other wake', () => {
    const skip: WakeDecision = { action: 'skipped', reason: 'busy', message: 'x' }
    const first = afterWake(state(), { ...skip, newRun: true }, 10, NOW)
    assert.deepEqual(first, state({ skippedSinceMs: NOW, lastBusySkipMs: NOW }))
    assert.deepEqual(afterWake(first, skip, 10, NOW + MINUTE), { ...first, lastBusySkipMs: NOW + MINUTE })
    const warned = afterWake(first, { ...skip, warning: true }, 10, NOW + BUSY_WARN_MS)
    assert.deepEqual(warned, state({ skippedSinceMs: NOW, busyWarnedAtMs: NOW + BUSY_WARN_MS, lastBusySkipMs: NOW + BUSY_WARN_MS }))
    const others: WakeDecision[] = [
      WAITING,
      { action: 'skipped', message: 'x' },
      { action: 'compact' },
      { action: 'self-review' },
      { action: 'check', cycle: 11, launch: false }
    ]
    for (const d of others) {
      const after = afterWake(warned, d, 10, NOW + 2 * BUSY_WARN_MS)
      assert.deepEqual([after.skippedSinceMs, after.busyWarnedAtMs, after.lastBusySkipMs], [0, 0, 0], d.action)
    }
  })

  it('does not count 15 hours without a wake as busy time', () => {
    const wakeAt = (st: WakeState, nowMs: number) => {
      const d = decideWake(facts({ supervisor: 'busy', supervisorState: 'working', state: st, nowMs }))
      return { d, st: afterWake(st, d, 10, nowMs) }
    }
    const later = NOW + 15 * 60 * MINUTE
    const evening = wakeAt(state(), NOW)
    const morning = wakeAt(evening.st, later)
    assert.ok(morning.d.action === 'skipped' && !morning.d.warning)
    assert.deepEqual(morning.st, state({ skippedSinceMs: later, lastBusySkipMs: later }))
  })
})

describe('wake limits', () => {
  it('reads minutes, holds them to their range and replaces a bad value by the default', () => {
    const limits = (c?: number, b?: number) => {
      const { busyGapMs, ...rest } = wakeLimits({ intervalSeconds: 600, checkTimeoutMinutes: c, supervisorBusyWarnMinutes: b })
      return rest
    }
    assert.deepEqual(limits(), { openCheckTimeoutMs: 30 * MINUTE, busyWarnMs: 60 * MINUTE })
    assert.deepEqual(limits(5, 10), { openCheckTimeoutMs: 5 * MINUTE, busyWarnMs: 10 * MINUTE })
    assert.deepEqual(limits(0, 1), { openCheckTimeoutMs: 5 * MINUTE, busyWarnMs: 10 * MINUTE })
    assert.deepEqual(limits(9999, 9999), { openCheckTimeoutMs: 1440 * MINUTE, busyWarnMs: 1440 * MINUTE })
    assert.deepEqual(limits(Number.NaN, 2.5), { openCheckTimeoutMs: 30 * MINUTE, busyWarnMs: 60 * MINUTE })
  })
  it('allows three wake intervals between busy wakes, and at least 15 minutes', () => {
    const gap = (intervalSeconds: number) => wakeLimits({ intervalSeconds }).busyGapMs
    assert.equal(gap(60), 15 * MINUTE)
    assert.equal(gap(300), 15 * MINUTE)
    assert.equal(gap(600), 30 * MINUTE)
    assert.equal(gap(3600), 180 * MINUTE)
    assert.equal(gap(Number.NaN), 15 * MINUTE)
  })
})

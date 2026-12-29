import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { ARCHIVE_DAYS, GATE_LOG_DAYS, cleanUpDriverFiles } from './driver-cleanup'
import { acquireDriverLock } from './driver-lock'
import { createLockKeeper, LOCK_REFRESH_MS } from './driver-lock-keeper'
import { MAX_POLICY_BYTES, readApprovedPolicy } from './driver-policy-store'
import { EVENT_GAP_MS, NOTE_HEADING, POKE_DELAY_MS, createDriverService, type DriverService, type DriverServiceDeps } from './driver-service'
import { driverSettingsFrom } from './driver-settings'
import { appendJournal, driverPaths, readHeartbeat, readJournalTail, writeRecord, type DriverPaths } from './driver-store'
import type { PluginSettings } from './protocol'
import type { TestRunResult } from './pr-lifecycle-test'
import { policySha256 } from './quality-gates'
import { FakeWorld, HOUR, MINUTE, T0, passDeps, pluginSettings, recordOf, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'

const DIRTY = tree({ dirty: 1 })
const INTERVAL = 120_000
const RULES = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [{ id: 'lint', kind: 'lint', argv: ['lint'] }, { id: 'test', kind: 'test', argv: ['test'] }] } } })

const dirs: string[] = []
const services: DriverService[] = []
afterEach(() => {
  while (services.length) services.pop()!.stop()
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** Timers that fire only when the test moves the clock. */
function fakeTimers(world: FakeWorld) {
  let next = 0
  const pending = new Map<number, { at: number; task: () => void }>()
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r))
  }
  return {
    pending,
    setTimer: (task: () => void, ms: number): unknown => {
      pending.set(++next, { at: world.now + ms, task })
      return next
    },
    clearTimer: (id: unknown): void => void pending.delete(id as number),
    settle,
    advance: async (ms: number): Promise<void> => {
      const end = world.now + ms
      for (;;) {
        const due = [...pending].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at)[0]
        if (!due) break
        pending.delete(due[0])
        world.now = Math.max(world.now, due[1].at)
        due[1].task()
        await settle()
      }
      world.now = end
      await settle()
    }
  }
}

const RAN: TestRunResult = { exit: 0, timedOut: false, signal: null, durationMs: 3000, logPath: '', logTail: 'ok', truncated: false, redactions: 0 }

function setup(plugin: Partial<PluginSettings> = {}, ...list: Array<[FakeSession, FakeTree]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-service-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const timers = fakeTimers(world)
  const policyFile = path.join(dir, 'rules.json')
  const state = { plugin: pluginSettings({ driverMode: 'act', driverActProjects: 'example', driverPolicyFile: policyFile, ...plugin }) }
  const errors: string[] = []
  const views: boolean[] = []
  const gateCalls: Array<{ argv: readonly string[]; finish: (r?: Partial<TestRunResult>) => void }> = []
  const { cli, git, prLookup, reviewLookup, roles, holds, excluded, sendNudge, senderProblem, worktreeExists, notify, requestKey } = passDeps(world, dir)
  const deps: DriverServiceDeps = {
    paths: driverPaths(dir),
    settings: () => driverSettingsFrom(state.plugin, dir),
    now: () => world.now,
    uptime: () => 30 * 24 * 3600,
    pid: process.pid,
    facts: { cli, git, prLookup, reviewLookup, roles, holds, excluded },
    sendNudge,
    senderProblem,
    worktreeExists,
    notify,
    requestKey,
    runCommand: ({ argv }) => new Promise((resolve) => gateCalls.push({ argv, finish: (r = {}) => resolve({ ...RAN, ...r }) })),
    logError: (_source, err) => void errors.push(String(err)),
    onView: (changed) => void views.push(changed),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  }
  const service = createDriverService(deps)
  services.push(service)
  // Orca's status is read once a pass; the lists are read again before a message.
  const passes = (): number => calls
  let calls = 0
  world.onCli = (args) => void (calls += args[0] === 'status' ? 1 : 0)
  return { dir, world, timers, state, errors, views, gateCalls, deps, service, policyFile, passes }
}

const otherProcess = (paths: DriverPaths, now: number) => {
  const res = acquireDriverLock(paths.lockPath, HOUR, { now: () => now, pid: process.ppid, isAlive: () => true })
  assert.ok(res.ok)
  return res.lock
}

describe('the timer', () => {
  it('runs the first pass after a few seconds and the next an interval after it ended', async () => {
    const s = setup({}, [session('s1'), tree()])
    assert.equal(s.service.view(), undefined)
    s.service.start()
    s.service.start()
    assert.equal(s.timers.pending.size, 1)
    await s.timers.advance(POKE_DELAY_MS)
    assert.equal(s.passes(), 1)
    assert.deepEqual([s.service.view()?.running, s.service.view()?.lastPassAt], [true, T0 + POKE_DELAY_MS])
    await s.timers.advance(INTERVAL - 1)
    assert.equal(s.passes(), 1)
    await s.timers.advance(1)
    assert.equal(s.passes(), 2)
  })

  it('reads the settings at each pass', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.start()
    s.state.plugin = { ...s.state.plugin, driverIntervalSeconds: 600 }
    await s.timers.advance(POKE_DELAY_MS + INTERVAL)
    assert.equal(s.passes(), 1)
    s.state.plugin = { ...s.state.plugin, driverMode: 'off' }
    assert.equal(s.service.view()?.mode, 'off', 'the view follows the settings at once')
    await s.timers.advance(600_000)
    assert.equal(s.passes(), 1)
    assert.deepEqual([s.service.view()?.sessions, await s.service.passNow()], [[], { ok: false, error: 'The driver is off.' }])
  })

  it('folds several pokes into one early pass', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    for (let i = 0; i < 4; i++) {
      s.service.poke('test')
      await s.timers.advance(1_000)
    }
    await s.timers.advance(POKE_DELAY_MS)
    assert.equal(s.passes(), 2)
  })

  it('keeps a distance between passes that session events ask for', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    for (let i = 0; i < 29; i++) {
      s.service.onAgentStatusEvent({ paneKey: 'p', state: 'done' })
      await s.timers.advance(1_000)
    }
    assert.equal(s.passes(), 1)
    await s.timers.advance(EVENT_GAP_MS - 29_000)
    assert.equal(s.passes(), 2)
  })

  it('never runs two passes at once', async () => {
    const s = setup({}, [session('s1'), tree()])
    let open = 0
    let most = 0
    const roles = s.deps.facts.roles
    const service = createDriverService({
      ...s.deps,
      facts: {
        ...s.deps.facts,
        roles: async (lists) => {
          most = Math.max(most, ++open)
          await new Promise((r) => setImmediate(r))
          open -= 1
          return roles(lists)
        }
      }
    })
    services.push(service)
    const all = await Promise.all([service.passNow(), service.passNow(), service.passNow()])
    assert.deepEqual([all.map((r) => r.ok), most, s.passes()], [[true, true, true], 1, 3])
  })

  it('starts nothing after stop, and sends nothing from a pass that still runs', async () => {
    const s = setup({}, [session('s1'), DIRTY])
    s.service.start()
    s.world.onCli = (args) => {
      if (args[0] === 'agent') s.service.stop()
    }
    await s.timers.advance(POKE_DELAY_MS)
    assert.deepEqual([s.world.sent.length, s.timers.pending.size], [0, 0])
    s.service.poke('late')
    assert.equal(s.timers.pending.size, 0)
    assert.equal((await s.service.passNow()).ok, false)
    assert.equal((await s.service.accept('local:s1')).ok, false)
    assert.equal(fs.existsSync(s.deps.paths.lockPath), false)
  })

  it('reports a pass that took too long with the next one', async () => {
    const s = setup({ driverMode: 'observe' }, [session('s1'), tree()])
    s.world.onCli = (args) => {
      if (args[0] !== 'agent') return
      s.world.now += 11 * MINUTE
      s.world.onCli = () => {}
    }
    await s.service.passNow()
    await s.service.passNow()
    assert.match(readHeartbeat(s.deps.paths)?.errors.join() ?? '', /took 11 minutes/)
  })
})

describe('the limits over a reload', () => {
  it('counts the messages of the last hour from the journal', async () => {
    const s = setup({}, [session('s1'), DIRTY])
    const entry = { key: 'local:x', to: 'needs_commit', rule: 'commit', event: 'nudge', mode: 'act' } as const
    appendJournal(s.deps.paths, Array.from({ length: 12 }, () => ({ ...entry, at: T0 - MINUTE, result: 'done' as const })))
    await s.service.passNow()
    assert.equal(s.world.sent.length, 0)
    s.world.now += HOUR
    await s.service.passNow()
    assert.equal(s.world.sent.length, 1)
  })

  const many = (count: number): Array<[FakeSession, FakeTree]> => Array.from({ length: count }, (_, i) => [session(`s${i}`, { updatedAt: T0 - HOUR - i * MINUTE }), DIRTY])

  it('is one hourly limit for two windows that take turns', async () => {
    const s = setup({}, ...many(30))
    const other = createDriverService(s.deps)
    services.push(other)
    for (let i = 0; i < 5; i++) {
      for (const service of [s.service, other]) {
        await service.passNow()
        s.world.now += 30_000
      }
    }
    assert.equal(s.world.sent.length, 12)
  })

  it('holds after a reload when the journal has moved on or was rotated', async () => {
    const s = setup({}, ...many(30))
    for (let i = 0; i < 4; i++) {
      await s.service.passNow()
      s.world.now += MINUTE
    }
    assert.equal(s.world.sent.length, 12)
    const line = { key: 'local:x', to: 'working', rule: 'working', event: 'state', mode: 'act', result: 'done', at: s.world.now } as const
    appendJournal(s.deps.paths, Array.from({ length: 501 }, () => line))
    const reloaded = createDriverService(s.deps)
    services.push(reloaded)
    await reloaded.passNow()
    fs.renameSync(s.deps.paths.journalPath, `${s.deps.paths.journalPath}.1`)
    const again = createDriverService(s.deps)
    services.push(again)
    await again.passNow()
    assert.equal(s.world.sent.length, 12)
  })

  it('counts a message a stopped process may have sent', async () => {
    const s = setup({}, ...many(30))
    await s.service.passNow()
    for (let i = 0; i < 10; i++) {
      const record = recordOf(s.dir, `s${i}`)
      writeRecord(s.deps.paths, { ...record, intent: { action: 'nudge', rule: 'commit', factsKey: 'k', requestKey: `lost-${i}`, startedAt: s.world.now } }, record.rev)
    }
    s.world.now += MINUTE
    await s.service.passNow()
    await s.service.passNow()
    assert.equal(s.world.sent.length, 3, '3 sent, 10 that may have been')
  })

  it('sends nothing when the ledger cannot be written', async () => {
    const s = setup({}, [session('s1'), DIRTY])
    fs.mkdirSync(path.join(s.deps.paths.dir, 'deliveries.json'), { recursive: true })
    await s.service.passNow()
    assert.equal(s.world.sent.length, 0)
    assert.match(s.service.view()?.error ?? '', /how many messages/)
  })

  it('sends nothing once the mode was switched during the pass', async () => {
    const s = setup({}, [session('s1'), DIRTY])
    let lists = 0
    s.world.onCli = (args) => {
      if (args[0] === 'agent' && ++lists === 2) s.state.plugin = { ...s.state.plugin, driverMode: 'observe' }
    }
    await s.service.passNow()
    assert.equal(s.world.sent.length, 0)
  })
})

describe('turn outcomes', () => {
  const pane = 'tab-s1:leaf-s1'
  it('takes a failed turn as cut off until the session works again', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.onAgentStatusEvent({ paneKey: pane, state: 'done', mainAgent: { state: 'done', outcome: 'failure' } })
    await s.service.passNow()
    assert.equal(recordOf(s.dir, 's1').state, 'interrupted')
    s.world.sessions[0].state = 'working'
    s.service.onAgentStatusEvent({ paneKey: pane, state: 'working', mainAgent: { state: 'working' } })
    await s.service.passNow()
    s.world.sessions[0].state = 'done'
    await s.service.passNow()
    assert.notEqual(recordOf(s.dir, 's1').state, 'interrupted')
  })

  it('takes a later turn that ended well, between two passes, as the end of an interruption', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.onAgentStatusEvent({ paneKey: pane, state: 'done', mainAgent: { state: 'done', outcome: 'failure' } })
    await s.service.passNow()
    assert.equal(recordOf(s.dir, 's1').state, 'interrupted')
    s.world.now += MINUTE
    s.service.onAgentStatusEvent({ paneKey: pane, state: 'working', mainAgent: { state: 'working' } })
    s.service.onAgentStatusEvent({ paneKey: pane, state: 'done', mainAgent: { state: 'done', outcome: 'success' } })
    await s.service.passNow()
    assert.notEqual(recordOf(s.dir, 's1').state, 'interrupted')
  })

  it('ignores an event it cannot read', () => {
    const s = setup()
    for (const payload of [null, undefined, 'x', { state: 'working' }]) assert.doesNotThrow(() => s.service.onAgentStatusEvent(payload))
  })
})

describe('the gate job', () => {
  const started = async () => {
    // The gate runner looks at the folder itself.
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-gates-')))
    dirs.push(worktree)
    const s = { ...setup({ driverRunGates: true }, [session('s1', { worktree }), tree()]), worktree }
    fs.writeFileSync(s.policyFile, RULES)
    assert.deepEqual(await s.service.approvePolicy(policySha256(RULES)), { ok: true })
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    assert.deepEqual(s.gateCalls.map((c) => c.argv), [['lint']])
    return s
  }

  it('stores the receipts at the end, clears the intent and brings the next pass forward', async () => {
    const s = await started()
    assert.ok(fs.existsSync(s.deps.paths.lockPath), 'the lock is held while it runs')
    assert.equal(recordOf(s.dir, 's1').intent?.action, 'run-gates')
    s.gateCalls[0].finish()
    await s.timers.settle()
    s.gateCalls[1].finish({ exit: 1, logTail: 'one test failed' })
    await s.timers.settle()
    const record = recordOf(s.dir, 's1')
    assert.deepEqual([record.intent, record.receipts.map((r) => [r.gateId, r.passed])], [null, [['lint', true], ['test', false]]])
    const lines = readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'gate-result').reverse()
    assert.deepEqual(lines.map((e) => [e.result, e.detail]), [['done', 'lint: passed in 3 s'], ['failed', 'test: failed with exit code 1 after 3 s']])
    assert.equal(fs.existsSync(s.deps.paths.lockPath), false)
    await s.timers.advance(POKE_DELAY_MS)
    assert.equal(recordOf(s.dir, 's1').state, 'gates_failed')
  })

  it('keeps passes going meanwhile, with the session shown as running its gates', async () => {
    const s = await started()
    await s.timers.advance(20 * MINUTE)
    assert.equal(recordOf(s.dir, 's1').state, 'gates_running')
    assert.equal(s.gateCalls.length, 1)
    const other = acquireDriverLock(s.deps.paths.lockPath, 10 * MINUTE, { now: () => s.world.now, pid: 1, isAlive: () => true })
    assert.equal(other.ok, false, 'the lock was refreshed')
  })

  it('stores what it has when the tip moved, and says why it stopped', async () => {
    const s = await started()
    s.gateCalls[0].finish()
    await s.timers.settle()
    s.world.trees.set(s.worktree, tree({ tip: 'd'.repeat(40) }))
    s.gateCalls[1].finish()
    await s.timers.settle()
    assert.deepEqual(recordOf(s.dir, 's1').receipts.map((r) => r.gateId), ['lint'])
    assert.match(readJournalTail(s.deps.paths, 5).find((e) => e.event === 'gate-result' && e.result === 'unknown')?.detail ?? '', /given up: after gate test: the tip moved/)
  })

  it('waits before it runs gates again that were given up at the same commit', async () => {
    const s = await started()
    s.world.trees.set(s.worktree, tree({ untracked: 1 }))
    s.gateCalls[0].finish()
    await s.timers.settle()
    s.world.trees.set(s.worktree, tree())
    await s.timers.advance(20 * MINUTE)
    assert.equal(s.gateCalls.length, 1)
    assert.match(s.service.view()?.error ?? '', /Session s1: the last gate run was given up: after gate lint: the worktree has uncommitted/)
    await s.timers.advance(20 * MINUTE)
    assert.equal(s.gateCalls.length, 2)
  })

  const whileRunning: Array<[string, (s: Awaited<ReturnType<typeof started>>) => void, RegExp]> = [
    ['the driver is switched off', (s) => void (s.state.plugin = { ...s.state.plugin, driverMode: 'off' }), /the mode is now off/],
    ['gate runs are switched off', (s) => void (s.state.plugin = { ...s.state.plugin, driverRunGates: false }), /gate runs are off/],
    ['the project is taken off the list', (s) => void (s.state.plugin = { ...s.state.plugin, driverActProjects: '' }), /no longer act/],
    ['the project is paused', (s) => void s.world.paused.add('example'), /paused/],
    ['the pauses cannot be read', (s) => void (s.world.holdError = 'damaged'), /damaged/],
    ['other rules are approved', (s) => approveOther(s), /rules/]
  ]
  const approveOther = (s: Awaited<ReturnType<typeof started>>): void => {
    const text = RULES.replace('"test"]', '"test","--all"]')
    fs.writeFileSync(s.policyFile, text)
    void s.service.approvePolicy(policySha256(text))
  }
  for (const [name, change, why] of whileRunning) {
    it(`starts no further command once ${name}, and keeps the result it has`, async () => {
      const s = await started()
      change(s)
      s.gateCalls[0].finish()
      await s.timers.settle()
      assert.equal(s.gateCalls.length, 1)
      const record = recordOf(s.dir, 's1')
      assert.deepEqual([record.intent, record.receipts.map((r) => r.gateId)], [null, ['lint']])
      assert.match(readJournalTail(s.deps.paths, 5).find((e) => e.event === 'gate-result' && e.result === 'unknown')?.detail ?? '', why)
    })
  }

  it('goes on without a wait after a run that was called off', async () => {
    const s = await started()
    s.world.paused.add('example')
    s.gateCalls[0].finish()
    await s.timers.settle()
    s.world.paused.clear()
    await s.timers.advance(INTERVAL)
    assert.deepEqual(s.gateCalls.map((c) => c.argv), [['lint'], ['test']])
  })

  it('stores nothing and starts nothing once another process has the lock, and leaves its intent alone', async () => {
    const s = await started()
    fs.rmSync(s.deps.paths.lockPath)
    otherProcess(s.deps.paths, s.world.now)
    const record = recordOf(s.dir, 's1')
    writeRecord(s.deps.paths, { ...record, intent: { ...record.intent!, requestKey: 'theirs' } }, record.rev)
    s.gateCalls[0].finish()
    await s.timers.settle()
    const after = recordOf(s.dir, 's1')
    assert.deepEqual([s.gateCalls.length, after.receipts, after.intent?.requestKey], [1, [], 'theirs'])
  })

  it('stops when the lock was lost and taken again by a pass of this process', async () => {
    const s = await started()
    fs.rmSync(s.deps.paths.lockPath)
    const lock = otherProcess(s.deps.paths, s.world.now)
    await s.timers.advance(LOCK_REFRESH_MS)
    lock.release()
    await s.service.passNow()
    s.gateCalls[0].finish()
    await s.timers.settle()
    assert.deepEqual([s.gateCalls.map((c) => c.argv).filter(([name]) => name === 'test').length, recordOf(s.dir, 's1').receipts], [0, []])
  })

  it('drops the result after stop and starts no further command', async () => {
    const s = await started()
    s.service.stop()
    s.gateCalls[0].finish()
    await s.timers.settle()
    assert.deepEqual([s.gateCalls.length, recordOf(s.dir, 's1').receipts], [1, []])
    assert.equal(fs.existsSync(s.deps.paths.lockPath), false)
  })
})

describe("the owner's actions", () => {
  const known = async () => {
    const s = setup({ driverMode: 'observe' }, [session('s1'), DIRTY], [session('s2'), tree({ aheadOfBase: 0 })])
    await s.service.passNow()
    return s
  }

  it('sets the criteria of one piece of work and shows them at once', async () => {
    const s = await known()
    assert.deepEqual(await s.service.setCriteria('local:s1', ['committed', 'owner-accepted']), { ok: true })
    const row = s.service.view()?.sessions[0]
    assert.deepEqual([row?.criteriaSource, row?.criteria.map((c) => [c.id, c.kind, c.status])], ['owner', [['C1', 'committed', 'unmet'], ['C2', 'owner-accepted', 'unknown']]])
    assert.deepEqual(await s.service.accept('local:s1'), { ok: true })
    assert.equal(recordOf(s.dir, 's1').work?.acceptedAt, T0)
    s.world.trees.set('/work/s1', tree())
    await s.service.passNow()
    assert.equal(recordOf(s.dir, 's1').state, 'done')
  })

  const refusedCriteria: Array<[string, unknown, unknown, RegExp]> = [
    ['an unknown session', 'local:nobody', ['committed'], /not known/],
    ['a key with path characters', 'local:../../s1', ['committed'], /not known/],
    ['a key that is no text', { key: 1 }, ['committed'], /not known/],
    ['a session without work', 'local:s2', ['committed'], /no work/],
    ['an unknown criterion', 'local:s1', ['perfect'], /unknown criterion/],
    ['a file criterion', 'local:s1', ['file-exists'], /needs a path/],
    ['no criteria', 'local:s1', [], /no completion criteria/],
    ['criteria that are no list', 'local:s1', 'committed', /list of names/]
  ]
  for (const [name, key, criteria, why] of refusedCriteria) {
    it(`refuses ${name}`, async () => {
      const s = await known()
      const before = JSON.stringify(recordOf(s.dir, 's1'))
      const res = await s.service.setCriteria(key, criteria)
      assert.ok(!res.ok)
      assert.match(res.error, why)
      assert.equal(JSON.stringify(recordOf(s.dir, 's1')), before)
    })
  }

  it('accepts only work that asks for it', async () => {
    const s = await known()
    assert.match(JSON.stringify(await s.service.accept('local:s1')), /does not ask for your acceptance/)
  })

  it('says that the driver is busy while another process holds the lock', async () => {
    const s = await known()
    fs.writeFileSync(s.policyFile, RULES)
    const lock = otherProcess(s.deps.paths, T0)
    for (const res of [await s.service.setCriteria('local:s1', ['committed']), await s.service.approvePolicy(policySha256(RULES))]) {
      assert.match(JSON.stringify(res), /busy in another Orca window/)
    }
    const pass = await s.service.passNow()
    assert.match(pass.error ?? '', /another process/)
    assert.equal(s.service.view()?.sessions.length, 1, 'the view of the last pass stays')
    lock.release()
    assert.equal((await s.service.passNow()).ok, true)
  })

  it('approves the rules it was shown, and only those', async () => {
    const s = await known()
    fs.writeFileSync(s.policyFile, RULES)
    for (const bad of [undefined, 7, 'abc', policySha256(RULES).toUpperCase(), policySha256('other')]) assert.equal((await s.service.approvePolicy(bad)).ok, false)
    assert.equal(readApprovedPolicy(s.deps.paths).approved, null)
    assert.deepEqual(await s.service.approvePolicy(policySha256(RULES)), { ok: true })
    assert.equal(s.service.view()?.gates.approved, true)
    fs.writeFileSync(s.policyFile, ' '.repeat(MAX_POLICY_BYTES + 1))
    assert.equal((await s.service.approvePolicy(policySha256(RULES))).ok, false)
  })
})

describe('the note for the supervisor', () => {
  it('lists what code cannot decide, and nothing otherwise', async () => {
    const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()], [session('s2'), tree()])
    assert.equal(s.service.note(), '')
    await s.service.passNow()
    const note = s.service.note()
    assert.ok(note.startsWith(NOTE_HEADING))
    assert.match(note, /facts the driver read[\s\S]*You decide[\s\S]*Do not ask the owner[\s\S]*no access/)
    s.world.sessions[0].message = 'Done.'
    await s.service.passNow()
    assert.equal(s.service.note(), '')
  })

  it('is empty once the last pass is old or the driver is off', async () => {
    const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
    await s.service.passNow()
    s.state.plugin = { ...s.state.plugin, driverMode: 'off' }
    assert.equal(s.service.note(), '')
    s.state.plugin = { ...s.state.plugin, driverMode: 'act' }
    assert.notEqual(s.service.note(), '')
    s.world.now += HOUR
    assert.equal(s.service.note(), '')
  })
})

describe('the lock keeper', () => {
  const keeperOf = (s: ReturnType<typeof setup>, errors: string[] = []) =>
    createLockKeeper({ lockPath: s.deps.paths.lockPath, staleMs: () => 10 * MINUTE, lockDeps: { now: () => s.world.now }, setTimer: s.timers.setTimer, clearTimer: s.timers.clearTimer, onError: (e) => void errors.push(e) })

  it('gives the lock back when the last user is done', () => {
    const s = setup()
    const keeper = keeperOf(s)
    const [a, b] = [keeper.hold(), keeper.hold()]
    assert.ok(a.ok && b.ok)
    a.release()
    a.release()
    assert.equal(fs.existsSync(s.deps.paths.lockPath), true)
    b.release()
    assert.deepEqual([fs.existsSync(s.deps.paths.lockPath), s.timers.pending.size], [false, 0])
  })

  it('notices a lock that was taken over and leaves the new one alone', async () => {
    const s = setup()
    const keeper = keeperOf(s)
    const held = keeper.hold()
    assert.ok(held.ok)
    fs.rmSync(s.deps.paths.lockPath)
    otherProcess(s.deps.paths, s.world.now)
    await s.timers.advance(LOCK_REFRESH_MS)
    assert.match(keeper.lost() ?? '', /took the driver lock over/)
    held.release()
    assert.equal(fs.existsSync(s.deps.paths.lockPath), true)
  })

  it('treats a refresh that throws as a lost lock', async () => {
    const s = setup()
    const errors: string[] = []
    const keeper = keeperOf(s, errors)
    assert.ok(keeper.hold().ok)
    fs.rmSync(s.deps.paths.lockPath)
    fs.mkdirSync(s.deps.paths.lockPath)
    await s.timers.advance(LOCK_REFRESH_MS)
    assert.match(keeper.lost() ?? '', /could not be refreshed/)
    assert.equal(errors.length, 1)
  })
})

describe('the clean-up', () => {
  const DAY = 24 * HOUR
  const put = (file: string, ageDays: number): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'x')
    const at = new Date(T0 - ageDays * DAY)
    fs.utimesSync(file, at, at)
    return file
  }

  it('removes old logs and archived records, once a day, and follows no link', () => {
    const { deps, dir } = setup()
    const { gateLogsDir, archiveDir } = deps.paths
    const oldLog = put(path.join(gateLogsDir, 's1', 'old.log'), GATE_LOG_DAYS + 1)
    const newLog = put(path.join(gateLogsDir, 's2', 'new.log'), GATE_LOG_DAYS - 1)
    const oldRecord = put(path.join(archiveDir, 'a.json.1'), ARCHIVE_DAYS + 1)
    const newRecord = put(path.join(archiveDir, 'b.json.2'), ARCHIVE_DAYS - 1)
    const outside = put(path.join(dir, 'elsewhere', 'keep.log'), 100)
    fs.symlinkSync(path.dirname(outside), path.join(gateLogsDir, 'linked'))
    const run = (now: number) => cleanUpDriverFiles({ paths: deps.paths, now, onError: (e) => assert.fail(e) })
    assert.equal(run(T0), true)
    assert.deepEqual([oldLog, path.dirname(oldLog), newLog, oldRecord, newRecord, outside].map((f) => fs.existsSync(f)), [false, false, true, false, true, true])
    put(oldRecord, ARCHIVE_DAYS + 1)
    assert.equal(run(T0 + DAY - 1), false)
    assert.equal(run(T0 + DAY), true)
    assert.equal(fs.existsSync(oldRecord), false)
  })

  it('reports a failure and goes on', () => {
    const { deps } = setup()
    const old = put(path.join(deps.paths.archiveDir, 'a.json.1'), 40)
    const errors: string[] = []
    const files = { readdir: fs.readdirSync as (d: string) => string[], lstat: fs.lstatSync as never, rmdir: () => {}, unlink: () => { throw new Error('not allowed') } }
    assert.equal(cleanUpDriverFiles({ paths: deps.paths, now: T0, files, onError: (e) => void errors.push(e) }), true)
    assert.match(errors.join(), /not allowed/)
    assert.ok(fs.existsSync(old))
  })
})

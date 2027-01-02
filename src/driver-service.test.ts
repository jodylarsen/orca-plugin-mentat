import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import nodeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, afterEach, before, describe, it, type TestContext } from 'node:test'
import { ARCHIVE_DAYS, GATE_LOG_DAYS, cleanUpDriverFiles } from './driver-cleanup'
import { acquireDriverLock } from './driver-lock'
import { createLockKeeper, LOCK_REFRESH_MS } from './driver-lock-keeper'
import { MAX_POLICY_BYTES, readApprovedPolicy } from './driver-policy-store'
import { EVENT_GAP_MS, MAX_CHECK_NOTE_CHARS, NOTE_HEADING, POKE_DELAY_MS, createDriverService, type DriverService, type DriverServiceDeps } from './driver-service'
import { driverSettingsFrom } from './driver-settings'
import { appendJournal, driverPaths, readHeartbeat, readJournalTail, writeRecord, type DriverPaths } from './driver-store'
import { LONG_PASS_MS } from './driver-watchdog'
import type { PluginSettings } from './protocol'
import type { TestRunResult } from './pr-lifecycle-test'
import { policySha256 } from './quality-gates'
import { agentRow, FakeWorld, HOUR, MINUTE, T0, pluginSettings, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const DIRTY = tree({ dirty: 1 })
const INTERVAL = 120_000
const RULES = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [{ id: 'lint', kind: 'lint', argv: ['lint'] }, { id: 'test', kind: 'test', argv: ['test'] }] } } })

const dirs: string[] = []
const services: DriverService[] = []
// A folder that is there: with a missing one in PATH the driver looks the made-up programs up itself.
const ownPath = process.env.PATH
before(() => void (process.env.PATH = path.dirname(fs.realpathSync(process.execPath))))
after(() => void (process.env.PATH = ownPath))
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
  const state = { plugin: pluginSettings({ driverMode: 'act', driverActProjects: 'example', driverPolicyFile: policyFile, driverNudgeMerge: true, ...plugin }) }
  const errors: string[] = []
  const views: boolean[] = []
  const gateCalls: Array<{ argv: readonly string[]; finish: (r?: Partial<TestRunResult>) => void }> = []
  const { cli, git, prLookup, forgeMeter, reviewLookup, roles, holds, retirementProblem, excluded, sendNudge, senderProblem, worktreeExists, notify, requestKey } = passDeps(world, dir)
  const deps: DriverServiceDeps = {
    paths: driverPaths(dir),
    settings: () => driverSettingsFrom(state.plugin, dir),
    now: () => world.now,
    uptime: () => 30 * 24 * 3600,
    pid: process.pid,
    facts: { cli, git, prLookup, forgeMeter, reviewLookup, roles, holds, retirementProblem, excluded, worktreeExists },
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
    assert.equal((await s.service.accept({ key: 'local:s1' })).ok, false)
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
      if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) s.state.plugin = { ...s.state.plugin, driverMode: 'observe' }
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

/** What somebody else could write into the heartbeat about the folder. */
function plant({ heartbeatPath }: DriverPaths, folder: Record<string, unknown>): void {
  const beat: unknown = JSON.parse(fs.readFileSync(heartbeatPath, 'utf8'))
  fs.writeFileSync(heartbeatPath, JSON.stringify({ ...(beat as object), folder }))
}

describe('the gate job', () => {
  const started = async (rules = RULES, prepare: (world: FakeWorld, paths: DriverPaths) => void = () => {}) => {
    // The gate runner looks at the folder itself.
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-gates-')))
    dirs.push(worktree)
    const s = { ...setup({ driverRunGates: true }, [session('s1', { worktree }), tree()]), worktree }
    prepare(s.world, s.deps.paths)
    fs.writeFileSync(s.policyFile, rules)
    assert.deepEqual(await s.service.approvePolicy(policySha256(rules)), { ok: true })
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    if (rules === RULES && s.world.gitConfig() === '') assert.deepEqual(s.gateCalls.map((c) => c.argv), [['lint']])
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

  it('keeps the folders of the driver to the owner, also those that were open', { skip: process.platform === 'win32' && 'Windows has no such modes' }, async () => {
    const s = await started(RULES, (_world, { dir, gateLogsDir }) => {
      fs.mkdirSync(gateLogsDir, { recursive: true })
      for (const d of [dir, gateLogsDir]) fs.chmodSync(d, 0o755)
    })
    const { dir, gateLogsDir } = s.deps.paths
    assert.deepEqual([dir, gateLogsDir, ...fs.readdirSync(gateLogsDir).map((f) => path.join(gateLogsDir, f))].map((p) => fs.statSync(p).mode & 0o777), [0o700, 0o700, 0o700])
  })

  describe('with a folder that others could write to and the driver closed', { skip: process.platform === 'win32' && 'Windows has no such modes' }, () => {
    const lines = (s: ReturnType<typeof setup>) => readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'folder')
    const TEXT = /the driver's folder .* could be changed by other users of this machine\. The driver closed it on \d{4}-\d\d-\d\d at \d\d:\d\d UTC\. .*approved project rules/

    it('tells of it once, and keeps the line with its time', async () => {
      const s = setup({ driverMode: 'observe' }, [session('s1'), tree()])
      fs.mkdirSync(s.deps.paths.dir)
      fs.chmodSync(s.deps.paths.dir, 0o777)
      for (let pass = 0; pass < 2; pass++) {
        await s.service.passNow()
        s.world.now += MINUTE
        assert.deepEqual([s.world.notes.length, lines(s).length], [1, 1], `pass ${pass + 1}`)
        for (const text of [s.world.notes[0], lines(s)[0].detail ?? '', s.service.view()?.folder ?? '']) assert.match(text, TEXT)
        assert.deepEqual([lines(s)[0].at, readHeartbeat(s.deps.paths)?.folder?.closedAt], [T0, T0])
        assert.deepEqual(readHeartbeat(s.deps.paths)?.errors, [])
      }
      const again = createDriverService(s.deps) // after a reload
      services.push(again)
      await again.passNow()
      assert.match(again.view()?.folder ?? '', TEXT)
      assert.deepEqual([s.world.notes.length, lines(s).length], [1, 1])
    })

    it('tells of one closed outside a pass with the next pass', async () => {
      const s = setup({}, [session('s1'), tree()])
      await s.service.passNow()
      fs.chmodSync(s.deps.paths.dir, 0o777)
      s.service.note()
      assert.equal(fs.statSync(s.deps.paths.dir).mode & 0o777, 0o700)
      s.world.now += MINUTE
      await s.service.passNow()
      assert.deepEqual([s.world.notes.length, lines(s).length], [1, 1])
    })

    for (const [name, planted] of [['far in the future', { closedAt: T0 + 1000 * HOUR, toldAt: T0 + 1000 * HOUR }], ['a moment ago', { closedAt: T0, toldAt: T0 }]] as const) {
      it(`tells of it although the heartbeat in that folder says that it was told, ${name}`, async () => {
        const s = setup({}, [session('s1'), tree()])
        await s.service.passNow()
        plant(s.deps.paths, planted)
        fs.chmodSync(s.deps.paths.dir, 0o777)
        for (let pass = 0; pass < 3; pass++) {
          s.world.now += MINUTE
          await s.service.passNow()
        }
        assert.deepEqual([s.world.notes.length, lines(s).length], [1, 1])
        assert.equal(readHeartbeat(s.deps.paths)?.folder?.closedAt, T0 + MINUTE)
      })
    }

    it('shows no closing that is still to come', async () => {
      const s = setup({}, [session('s1'), tree()])
      await s.service.passNow()
      plant(s.deps.paths, { closedAt: T0 + HOUR })
      await s.service.passNow()
      assert.deepEqual([s.service.view()?.folder, readHeartbeat(s.deps.paths)?.folder], [undefined, undefined])
    })

    it('notifies once a day at most of one that keeps being opened, whatever becomes of the heartbeat', async () => {
      const s = setup({}, [session('s1'), tree()])
      await s.service.passNow()
      for (let pass = 0; pass < 3; pass++) {
        s.world.now += MINUTE
        fs.rmSync(s.deps.paths.heartbeatPath)
        fs.chmodSync(s.deps.paths.dir, 0o777)
        await s.service.passNow()
      }
      assert.deepEqual([s.world.notes.length, lines(s).length], [1, 3])
    })

    it('says nothing of one that others could only read', async () => {
      const s = setup({}, [session('s1'), tree()])
      fs.mkdirSync(s.deps.paths.dir)
      fs.chmodSync(s.deps.paths.dir, 0o755)
      await s.service.passNow()
      assert.deepEqual([s.world.notes, lines(s), s.service.view()?.folder], [[], [], undefined])
    })
  })

  describe('with a folder that cannot be closed to others', { skip: process.platform === 'win32' && 'Windows has no such modes' }, () => {
    /** The mode of the driver's folder stays as it is, as on a file system without modes. */
    const stuck = (t: TestContext, dir: string): { free: () => void } => {
      const chmod = nodeFs.chmodSync
      const mocked = t.mock.method(nodeFs, 'chmodSync', (p: fs.PathLike, mode: fs.Mode) => {
        if (p !== dir) chmod(p, mode)
      })
      return { free: () => mocked.mock.restore() }
    }
    const opened = async (t: TestContext, mode: number) => {
      const s = setup({ driverRunGates: true }, [session('s1', { worktree: fs.realpathSync(os.tmpdir()) }), tree()], [session('s2'), DIRTY])
      fs.writeFileSync(s.policyFile, RULES)
      assert.deepEqual(await s.service.approvePolicy(policySha256(RULES)), { ok: true })
      fs.chmodSync(s.deps.paths.dir, mode)
      return { ...s, ...stuck(t, s.deps.paths.dir) }
    }

    it('sends nothing and runs no gate while others may write there, says why, and acts again once it is closed', async (t) => {
      const s = await opened(t, 0o777)
      await s.service.passNow()
      await s.timers.settle()
      assert.deepEqual([s.world.sent.length, s.gateCalls.length], [0, 0])
      const why = /the driver's folder .* can be changed by other users of this machine/
      assert.match(readHeartbeat(s.deps.paths)?.errors.join('\n') ?? '', why)
      assert.match(s.service.view()?.error ?? '', why)
      const held = readJournalTail(s.deps.paths, 50).filter((e) => e.held)
      assert.deepEqual([...new Set(held.map((e) => e.event))].sort(), ['nudge', 'run-gates'])
      for (const { detail } of held) assert.match(detail ?? '', why)
      s.free()
      await s.service.passNow()
      await s.timers.settle()
      assert.deepEqual([s.world.sent.length, s.gateCalls.length], [1, 1])
      assert.deepEqual(readHeartbeat(s.deps.paths)?.errors, [])
    })

    it('raises nothing about a session while others may write there, and tells of the folder once', async (t) => {
      const s = await opened(t, 0o777)
      s.world.sessions[1].message = 'BLOCKED: no access'
      await s.service.passNow()
      await s.service.passNow()
      assert.equal(s.service.view()?.escalations.length, 1, 'control: the panel lists it')
      assert.equal(s.service.note(), '')
      assert.equal(s.world.notes.length, 1, s.world.notes.join('\n'))
      assert.match(s.world.notes[0], /the driver's folder .* can be changed by other users .* sends and runs nothing/)
      assert.deepEqual(readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'escalate'), [])
      s.free()
      await s.service.passNow()
      assert.match(s.service.note(), /no access/)
      assert.equal(s.world.notes.filter((n) => /no access/.test(n)).length, 1, 'what was kept back is told then')
    })

    it('raises nothing about a session after an owner action either, in the view as after the pass', async (t) => {
      const s = setup({}, [session('s1'), tree()])
      await s.service.passNow()
      const row = () => s.service.view()!.sessions.find((x) => x.key === 'local:s1')!
      const act = (workRev = row().workRev) => s.service.setCriteria({ key: 'local:s1', workKey: row().workKey, workRev, criteria: ['committed'] })
      assert.deepEqual(await act(), { ok: true })
      await s.service.passNow()
      assert.equal(row().state, 'done')
      const notes = s.world.notes.length
      fs.chmodSync(s.deps.paths.dir, 0o777)
      const { free } = stuck(t, s.deps.paths.dir)
      s.world.trees.set('/work/s1', DIRTY)
      s.world.now += MINUTE
      await s.service.passNow()
      const shown = () => { const { counts, sessions, escalations } = s.service.view()!; return { counts, sessions, escalations } }
      const after = shown()
      assert.equal(row().state, 'done', 'that the work is open again is news, so the pass keeps it to itself')
      const refused = await act((row().workRev ?? 0) + 7)
      assert.ok(!refused.ok)
      assert.match(refused.error, /changed since/)
      assert.deepEqual([shown(), s.service.note()], [after, ''])
      assert.deepEqual(await act(), { ok: true })
      assert.deepEqual([row().state, s.service.view()!.escalations, s.service.note()], ['done', [], ''])
      assert.equal(s.world.notes.length, notes + 1, 'only the folder was told of')
      free()
      await s.service.passNow()
      assert.equal(row().state, 'needs_commit', 'control: a pass that may tell shows it')
    })

    it('is told of by itself, not also as a driver that can do nothing, however long it lasts', async (t) => {
      const s = await opened(t, 0o777)
      for (let pass = 0; pass < 5; pass++) await s.service.passNow()
      assert.equal(s.world.notes.length, 1, s.world.notes.join('\n'))
      assert.match(s.world.notes[0], /the driver's folder/)
    })

    it('neither ends nor lengthens a stretch in which the driver could do nothing for another reason', async (t) => {
      const s = setup({}, [session('s1'), tree()])
      const { dir } = s.deps.paths
      s.world.holdError = 'the paused projects could not be read'
      for (let pass = 0; pass < 2; pass++) await s.service.passNow()
      fs.chmodSync(dir, 0o777)
      const { free } = stuck(t, dir)
      for (let pass = 0; pass < 3; pass++) await s.service.passNow()
      assert.equal(readHeartbeat(s.deps.paths)?.standstill?.passes, 2)
      assert.equal(s.world.notes.length, 1)
      free()
      fs.chmodSync(dir, 0o700)
      await s.service.passNow()
      assert.equal(s.world.notes.length, 2)
      assert.match(s.world.notes[1], /sends and starts nothing: .*paused projects.* 3 passes in a row/)
    })

    it('is told of once also while the heartbeat cannot be written', async (t) => {
      const s = await opened(t, 0o777)
      fs.mkdirSync(path.join(s.deps.paths.heartbeatPath, 'in-the-way'), { recursive: true })
      for (let pass = 0; pass < 4; pass++) await s.service.passNow()
      assert.equal(s.world.notes.length, 1, s.world.notes.join('\n'))
    })

    it('is told of although the heartbeat in that folder says that it was, and once however often that is deleted', async (t) => {
      const s = await opened(t, 0o777)
      await s.service.passNow()
      s.free()
      await s.service.passNow()
      const { dir, heartbeatPath } = s.deps.paths
      const before = s.world.notes.length
      plant(s.deps.paths, { unsafe: true })
      fs.chmodSync(dir, 0o777)
      stuck(t, dir)
      for (let pass = 0; pass < 3; pass++) {
        await s.service.passNow()
        fs.rmSync(heartbeatPath)
      }
      const told = s.world.notes.slice(before)
      assert.equal(told.length, 1, told.join('\n'))
      assert.match(told[0], /can be changed by other users/)
    })

    it('is told of once more after a restart, because only the process itself is believed', async (t) => {
      const s = await opened(t, 0o777)
      await s.service.passNow()
      const again = createDriverService(s.deps)
      services.push(again)
      for (let pass = 0; pass < 3; pass++) await again.passNow()
      assert.equal(s.world.notes.length, 2)
    })

    it('gives the check no row of such a pass later, after one that could not read the sessions', async (t) => {
      const s = await opened(t, 0o777)
      s.world.sessions[1].message = 'BLOCKED: no access'
      await s.service.passNow()
      s.free()
      s.world.truncated = true
      await s.service.passNow()
      assert.equal(s.service.note(), '')
      s.world.truncated = false
      await s.service.passNow()
      assert.match(s.service.note(), /no access/)
    })

    it('raises nothing about a session when the folder is opened in the middle of a pass, and tells it later', async (t) => {
      const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
      const { prLookup } = s.deps.facts
      let undo = (): void => {}
      s.deps.facts.prLookup = (...args) => {
        fs.chmodSync(s.deps.paths.dir, 0o777)
        undo = stuck(t, s.deps.paths.dir).free
        return prLookup(...args)
      }
      await s.service.passNow()
      assert.equal(s.world.notes.length, 1, s.world.notes.join('\n'))
      assert.match(s.world.notes[0], /the driver's folder .* can be changed/)
      assert.match(readHeartbeat(s.deps.paths)?.errors.join('\n') ?? '', /can be changed by other users/)
      undo()
      assert.equal(s.service.note(), '', 'the rows are of that pass')
      s.deps.facts.prLookup = prLookup
      await s.service.passNow()
      assert.equal(s.world.notes.filter((n) => /no access/.test(n)).length, 1, s.world.notes.join('\n'))
      assert.match(s.service.note(), /no access/)
    })

    describe('when it is opened in the middle of a pass', () => {
      /** `onOpen` runs when the owner is told of the folder: after the sessions were judged, before anything about them is told, sent or started. */
      const openedMidPass = async (t: TestContext, s: ReturnType<typeof setup>, onOpen: (free: () => void) => void) => {
        const { prLookup } = s.deps.facts
        const { notify } = s.deps
        let free = (): void => {}
        s.deps.facts.prLookup = (...args) => {
          s.deps.facts.prLookup = prLookup
          fs.chmodSync(s.deps.paths.dir, 0o777)
          free = stuck(t, s.deps.paths.dir).free
          return prLookup(...args)
        }
        s.deps.notify = (title, body) => {
          notify(title, body)
          s.deps.notify = notify
          onOpen(free)
        }
        await s.service.passNow()
        free()
        await s.timers.settle()
      }
      const blocked = () => setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
      const told = (s: ReturnType<typeof setup>): number => s.world.notes.filter((n) => /no access/.test(n)).length
      const onlyTheFolder = (s: ReturnType<typeof setup>): void => {
        assert.equal(s.world.notes.length, 1, s.world.notes.join('\n'))
        assert.match(s.world.notes[0], /the driver's folder .* can be changed/)
      }
      /** Another process changes a record between the read and the write, this many times. */
      const stale = (t: TestContext, { sessionsDir }: DriverPaths, times: number): (() => void) => {
        const read = nodeFs.readFileSync
        let reads = 0
        const mocked = t.mock.method(nodeFs, 'readFileSync', (...args: Parameters<typeof read>) => {
          const text = read(...args)
          if (path.dirname(String(args[0])) !== sessionsDir || ++reads % 2 === 1 || reads > 2 * times) return text
          return JSON.stringify({ ...(JSON.parse(String(text)) as object), rev: 99 })
        })
        return () => mocked.mock.restore()
      }

      it('raises nothing about a session when its record cannot be written, and tells it with the first safe pass', async (t) => {
        const s = blocked()
        const { sessionsDir } = s.deps.paths
        await openedMidPass(t, s, () => {
          fs.renameSync(sessionsDir, `${sessionsDir}-aside`)
          fs.writeFileSync(sessionsDir, 'in the way')
        })
        onlyTheFolder(s)
        assert.match(readHeartbeat(s.deps.paths)?.errors.join('\n') ?? '', /the driver's records: /)
        fs.rmSync(sessionsDir)
        fs.renameSync(`${sessionsDir}-aside`, sessionsDir)
        for (let pass = 0; pass < 3; pass++) await s.service.passNow()
        assert.equal(told(s), 1, s.world.notes.join('\n'))
      })

      it('tells it with the first safe pass when another process kept changing the record', async (t) => {
        const s = blocked()
        let settle = (): void => {}
        await openedMidPass(t, s, () => void (settle = stale(t, s.deps.paths, 5)))
        settle()
        onlyTheFolder(s)
        for (let pass = 0; pass < 3; pass++) await s.service.passNow()
        assert.equal(told(s), 1, s.world.notes.join('\n'))
      })

      it('takes the news back in the record itself when it was changed once, so that a restart loses nothing', async (t) => {
        const s = blocked()
        let settle = (): void => {}
        await openedMidPass(t, s, () => void (settle = stale(t, s.deps.paths, 1)))
        settle()
        onlyTheFolder(s)
        const again = createDriverService(s.deps)
        services.push(again)
        await again.passNow()
        assert.equal(told(s), 1, s.world.notes.join('\n'))
      })

      it('sends no message and starts no gate that was due in that pass, also when it is private again by then', async (t) => {
        const s = setup({ driverRunGates: true }, [session('s1', { worktree: fs.realpathSync(os.tmpdir()) }), tree()], [session('s2'), DIRTY])
        fs.writeFileSync(s.policyFile, RULES)
        assert.deepEqual(await s.service.approvePolicy(policySha256(RULES)), { ok: true })
        await openedMidPass(t, s, (free) => {
          free()
          fs.chmodSync(s.deps.paths.dir, 0o700)
        })
        onlyTheFolder(s)
        assert.deepEqual([s.world.sent.length, s.gateCalls.length], [0, 0])
        await s.service.passNow()
        await s.timers.settle()
        assert.deepEqual([s.world.sent.length, s.gateCalls.length], [1, 1], 'control: both were due')
      })
    })

    it('gives the check nothing after a pass that found it open and broke off, until one has judged the sessions over a safe folder', async (t) => {
      const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
      await s.service.passNow()
      assert.match(s.service.note(), /no access/)
      fs.chmodSync(s.deps.paths.dir, 0o777)
      const { free } = stuck(t, s.deps.paths.dir)
      s.world.truncated = true
      await s.service.passNow()
      const row = s.service.view()!.sessions[0]
      assert.deepEqual(await s.service.setCriteria({ key: row.key, workKey: row.workKey, workRev: row.workRev, criteria: ['pushed'] }), { ok: true })
      free()
      fs.chmodSync(s.deps.paths.dir, 0o700)
      assert.equal(s.service.note(), '')
      await s.service.passNow()
      assert.equal(s.service.note(), '', 'that pass judged no session')
      s.world.truncated = false
      await s.service.passNow()
      assert.match(s.service.note(), /no access/)
    })

    it('gives the check nothing while a pass that found it open still runs', async (t) => {
      const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
      await s.service.passNow()
      const { prLookup } = s.deps.facts
      fs.chmodSync(s.deps.paths.dir, 0o777)
      const { free } = stuck(t, s.deps.paths.dir)
      const notes: string[] = []
      s.deps.facts.prLookup = (...args) => {
        free()
        fs.chmodSync(s.deps.paths.dir, 0o700)
        notes.push(s.service.note())
        return prLookup(...args)
      }
      s.world.now += MINUTE
      await s.service.passNow()
      assert.ok(notes.length > 0)
      assert.deepEqual([...new Set(notes)], [''])
    })

    it('gives the check nothing from the moment others may write there', async (t) => {
      const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
      await s.service.passNow()
      assert.match(s.service.note(), /no access/)
      fs.chmodSync(s.deps.paths.dir, 0o777)
      stuck(t, s.deps.paths.dir)
      assert.equal(s.service.note(), '')
    })

    it('only tells of a folder that others may read', async (t) => {
      const s = await opened(t, 0o755)
      await s.service.passNow()
      await s.timers.settle()
      assert.deepEqual([s.world.sent.length, s.gateCalls.length], [1, 1])
      assert.match(readHeartbeat(s.deps.paths)?.errors.join('\n') ?? '', /can be read by other users of this machine/)
    })

    it('starts no further gate of a run that began before', async (t) => {
      const s = await started()
      fs.chmodSync(s.deps.paths.dir, 0o777)
      stuck(t, s.deps.paths.dir)
      s.gateCalls[0].finish()
      await s.timers.settle()
      assert.equal(s.gateCalls.length, 1)
      assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), /called off: the driver's folder/)
    })
  })

  it('starts no gate, and no further one, while the rules file is something else than a file', async () => {
    const s = await started()
    const swap = (make: () => void): void => {
      fs.rmSync(s.policyFile, { recursive: true })
      make()
    }
    swap(() => fs.mkdirSync(s.policyFile))
    s.gateCalls[0].finish()
    await s.timers.settle()
    assert.equal(s.gateCalls.length, 1)
    assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), /called off: the project rules file cannot be used: .*not a regular file/)
    await s.service.passNow()
    await s.timers.settle()
    assert.equal(s.gateCalls.length, 1)
    assert.match(readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'run-gates').map((e) => e.detail).join('\n'), /the project rules file cannot be used/)
    assert.match(s.service.view()?.gates.problems.join() ?? '', /not a regular file/)
    swap(() => fs.writeFileSync(s.policyFile, RULES))
    await s.service.passNow()
    await s.timers.settle()
    assert.equal(s.gateCalls.length, 2)
  })

  it('starts no further gate once another repository has the same name for the driver', async () => {
    const s = await started()
    s.world.repos = ['example', 'Example']
    await s.service.passNow()
    s.gateCalls[0].finish()
    await s.timers.settle()
    assert.equal(s.gateCalls.length, 1)
    assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), /called off: the driver may no longer act in this project/)
  })

  it('starts no further gate once something holds the session back, an owner question like a pause', async () => {
    for (const [hold, why] of [
      [(w: FakeWorld) => w.questions.add('term_s1'), /called off: an owner question from this session is open/],
      [(w: FakeWorld) => w.paused.add('example'), /called off: the project is paused/]
    ] as const) {
      const s = await started()
      hold(s.world)
      s.gateCalls[0].finish()
      await s.timers.settle()
      assert.equal(s.gateCalls.length, 1)
      assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), why)
    }
  })

  describe('that is held by something new during its first gate', () => {
    const THREE = JSON.stringify({ schema: 1, projects: { example: { base: 'main', repo: 'owner/repo', gates: ['lint', 'test', 'build'].map((id) => ({ id, kind: id === 'test' ? 'test' : 'lint', argv: [id] })) } } })
    /** `s2` runs the gates in the worktree of `s1`, which Orca lists twice. */
    const beside = async () => {
      const s = await started(THREE, (world) => {
        const [s1] = world.sessions
        world.add([session('s2', { worktree: s1.worktree, updatedAt: T0 - 2 * HOUR }), world.trees.get(s1.worktree)!])
        world.extraAgents = [{ ...agentRow(s1), title: 'Another title', paneKey: 'tab-b:leaf-b' }]
      })
      assert.deepEqual([s.gateCalls.length, recordOf(s.dir, 's2').intent?.action], [1, 'run-gates'])
      return s
    }
    type Started = Awaited<ReturnType<typeof beside>>
    const changes: Array<[string, (s: Started) => void, RegExp]> = [
      ['the double is paused under a pane only one row names', (s) => s.world.pausedAgents.add('agent:local:tab-b:leaf-b'), /worktree is paused/],
      ['the double has an open owner question', (s) => s.world.questions.add('term_s1'), /owner question/],
      ['its own session has an open owner question', (s) => s.world.questions.add('term_s2'), /owner question/],
      ['the origin is another repository', (s) => { for (const t of s.world.trees.values()) t.origin = 'https://forge.example/other/repo.git' }, /rules name "owner\/repo"/],
      ['another repository gets the same name', (s) => { s.world.repos = ['example', 'Example'] }, /no project for this repository/],
      ['the sessions cannot be listed', (s) => { s.world.truncated = true }, /agent list|terminal list/]
    ]
    for (const [name, change, why] of changes) {
      it(`starts no further gate when ${name}, and is called off, not failed`, async () => {
        const s = await beside()
        change(s)
        s.gateCalls[0].finish()
        await s.timers.settle()
        assert.equal(s.gateCalls.length, 1)
        const record = recordOf(s.dir, 's2')
        assert.deepEqual([record.intent, record.receipts.map((r) => [r.gateId, r.passed])], [null, [['lint', true]]])
        const results = readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'gate-result')
        assert.deepEqual(results.map((e) => e.result).sort(), ['done', 'unknown'])
        assert.match(results.map((e) => e.detail).join('\n'), why)
        assert.match(results.map((e) => e.detail).join('\n'), /called off/)
      })
    }

    it('goes on beside a double that nothing holds', async () => {
      const s = await beside()
      for (const i of [0, 1, 2]) {
        s.gateCalls[i].finish()
        await s.timers.settle()
      }
      assert.deepEqual(recordOf(s.dir, 's2').receipts.map((r) => r.gateId), ['lint', 'test', 'build'])
    })
  })

  describe('with a secret in what a gate or git printed', () => {
    const SECRET = 'ghp_' + 'a'.repeat(36)
    /** The secret is in no file of the driver, view, note, message, notification or logged error. */
    const assertClean = (s: Awaited<ReturnType<typeof started>>): void => {
      const { dir } = s.deps.paths
      const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => path.join(dir, f)).filter((f) => fs.statSync(f).isFile())
      assert.ok(files.length >= 4)
      const seen: Array<[string, string]> = [...files.map((f): [string, string] => [path.relative(dir, f), fs.readFileSync(f, 'utf8')]), ['view', JSON.stringify(s.service.view())], ['note', s.service.note()], ['messages', JSON.stringify(s.world.sent)], ['notifications', s.world.notes.join()], ['errors', s.errors.join()]]
      for (const [where, text] of seen) assert.doesNotMatch(text, /ghp_a/, where)
    }

    it('keeps it out of the receipt, the message, the gates view and the journal', async () => {
      const s = await started()
      s.gateCalls[0].finish({ exit: 1, logTail: `fetch with ${SECRET} was refused`, logError: `the log for ${SECRET} was not written` })
      await s.timers.settle()
      s.gateCalls[1].finish()
      await s.timers.settle()
      assert.match(recordOf(s.dir, 's1').receipts[0].logTail, /fetch with \[REDACTED.*\n.*the log for \[REDACTED/)
      await s.timers.advance(POKE_DELAY_MS)
      assert.match(s.world.sent[0].body, /fetch with \[REDACTED/)
      assert.ok(s.service.view()?.gates.active?.[0].gates[0].last ?? s.service.view()?.gates.projects[0].gates[0].last)
      assertClean(s)
    })

    it('keeps it out of the reason of gates that could not be started', async () => {
      const s = await started()
      for (const i of [0, 1]) {
        s.gateCalls[i].finish({ exit: null, logTail: '', spawnError: `spawn ${SECRET} ENOENT` })
        await s.timers.settle()
      }
      await s.timers.advance(POKE_DELAY_MS)
      assert.match(JSON.stringify(recordOf(s.dir, 's1')), /could not start: spawn \[REDACTED/)
      assertClean(s)
    })

    for (const [name, answer] of [
      ['an error of git', { code: 128, stdout: '', stderr: `${'x'.repeat(280)} fatal: ${SECRET} refused` }],
      ['the name of a file the gate left', { code: 0, stdout: `${SECRET}.txt\0`, stderr: '' }]
    ] as const) {
      it(`keeps ${name} out of the line about a run that was given up`, async () => {
        const s = await started()
        const git = s.world.git.bind(s.world)
        Object.assign(s.world, { git: async (cwd: string, args: readonly string[]) => (args.includes('--others') ? answer : git(cwd, args)) })
        s.gateCalls[0].finish()
        await s.timers.settle()
        await s.timers.advance(POKE_DELAY_MS)
        assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), /the gate run was given up: after gate lint/)
        assertClean(s)
      })
    }

    /** Longer than what is kept of a line, with the start of the secret inside: the cut leaves a piece no pattern knows. */
    const cutAt = (chars: number, before = ''): string => `${before.padEnd(chars - 20, 'x')} ${SECRET}`

    it('keeps the piece a cut would leave out of what the diff guards quote', async () => {
      const guards = JSON.stringify({ schema: 1, projects: { example: { base: 'main', gates: [{ id: 'guards', kind: 'guard', argv: ['mentat:diff-guards'] }] } } })
      const added = cutAt(200, "it.skip('")
      const diff = `diff --git a/src/a.test.ts b/src/a.test.ts\n--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -0,0 +1 @@\n+${added}\n`
      const s = await started(guards, (world) => {
        const git = world.git.bind(world)
        Object.assign(world, { git: async (cwd: string, args: readonly string[]) => (args.includes('diff') ? { code: 0, stdout: diff, stderr: '' } : git(cwd, args)) })
      })
      const [receipt] = recordOf(s.dir, 's1').receipts
      assert.deepEqual([receipt.gateId, receipt.passed], ['guards', false])
      assert.match(receipt.logTail, /skip-marker src\/a\.test\.ts:1: it\.skip\(/)
      await s.timers.advance(POKE_DELAY_MS)
      assert.match(s.world.sent[0].body, /it\.skip\(/)
      assertClean(s)
    })

    it('keeps a key of the git configuration out of the line about a run that was given up', async () => {
      const s = await started(RULES, (world) => {
        let reads = 0
        // The pass and the second look read the repository, each with two listings; what comes after is the look of the run itself.
        world.gitConfig = () => (++reads > 4 ? `${cutAt(80, 'filter.x=')}.clean\ncat\0` : '')
      })
      assert.equal(s.gateCalls.length, 0)
      assert.match(readJournalTail(s.deps.paths, 50).map((e) => e.detail).join('\n'), /given up: could not read the worktree: the git configuration defines a filter program/)
      assertClean(s)
    })

    it('keeps the piece a cut would leave out of an error of the session list', async () => {
      const s = await started()
      s.world.onCli = (args) => {
        if (args[0] === 'agent') throw new Error(cutAt(200 - 'agent list: '.length))
      }
      await s.timers.advance(INTERVAL)
      assert.match(s.service.view()?.error ?? '', /agent list: x/)
      assertClean(s)
    })
  })

  it('runs the gates of a project that has only advisory ones, and keeps a failure to itself', async () => {
    const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-gates-')))
    dirs.push(worktree)
    const s = setup({ driverRunGates: true }, [session('s1', { worktree }), tree()])
    s.world.pr = pullRequest({ ci: 'pending' })
    const rules = RULES.replaceAll('"kind"', '"required":false,"kind"')
    fs.writeFileSync(s.policyFile, rules)
    assert.deepEqual(await s.service.approvePolicy(policySha256(rules)), { ok: true })
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    assert.deepEqual(s.gateCalls.map((c) => c.argv), [['lint']])
    // The work goes on meanwhile: the message about the next step is not held back, and does not end the run.
    s.world.pr = pullRequest({ ci: 'success' })
    await s.timers.advance(INTERVAL)
    assert.equal(s.world.sent.length, 1)
    s.gateCalls[0].finish({ exit: 1, logTail: 'two warnings' })
    await s.timers.settle()
    s.gateCalls[1].finish()
    await s.timers.settle()
    const record = recordOf(s.dir, 's1')
    assert.deepEqual([record.advisoryRun, record.receipts.map((r) => [r.gateId, r.passed])], [undefined, [['lint', false], ['test', true]]])
    await s.timers.advance(20 * MINUTE)
    assert.deepEqual([s.world.sent.length, s.gateCalls.length, s.errors, s.service.view()?.escalations], [1, 2, [], []])
    assert.deepEqual(s.service.view()?.gates.projects[0].gates.map((g) => g.last?.passed), [false, true])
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

  /** What the panel sends: the work of the row the owner looks at. */
  const shown = (s: { service: DriverService }, key = 'local:s1') => {
    const row = s.service.view()?.sessions.find((r) => r.key === key)
    return { key, workKey: row?.workKey, workRev: row?.workRev }
  }
  const accepting = (s: { service: DriverService }) => ({ ...shown(s), tip: s.service.view()?.sessions[0].tip })
  const owner = (s: { deps: DriverServiceDeps }) => readJournalTail(s.deps.paths, 50).filter((e) => e.event === 'owner').reverse()

  it('sets the criteria of one piece of work and shows them at once', async () => {
    const s = await known()
    assert.deepEqual(await s.service.setCriteria({ ...shown(s), criteria: ['committed', 'owner-accepted'] }), { ok: true })
    const row = s.service.view()?.sessions[0]
    assert.deepEqual([row?.criteriaSource, row?.criteria.map((c) => [c.id, c.kind, c.status])], ['owner', [['C1', 'committed', 'unmet'], ['C2', 'owner-accepted', 'unmet']]])
    assert.deepEqual(await s.service.accept(accepting(s)), { ok: true })
    assert.equal(s.service.view()?.sessions[0].criteria[1].status, 'met')
    assert.equal(recordOf(s.dir, 's1').work?.acceptedAt, T0)
    s.world.trees.set('/work/s1', tree())
    await s.service.passNow()
    assert.equal(recordOf(s.dir, 's1').state, 'done')
  })

  it('journals what the owner did, and shows it at once', async () => {
    const s = await known()
    fs.writeFileSync(s.policyFile, RULES)
    await s.service.setCriteria({ ...shown(s), criteria: ['file-exists', 'owner-accepted'], files: ['docs/a.md'] })
    await s.service.accept(accepting(s))
    await s.service.approvePolicy(policySha256(RULES))
    s.service.modeChanged('off')
    const details = owner(s).map((e) => `${e.key} ${e.result} ${e.detail}`)
    assert.equal(details.length, 4)
    assert.match(details[0], /^local:s1 done .*file-exists, owner-accepted; files: docs\/a\.md/)
    assert.match(details[1], /^local:s1 done .*accepted.*aaaaaaaaaaaa/)
    assert.match(details[2], /approved/)
    assert.match(details[3], /mode.*off/)
    assert.deepEqual(s.service.view()?.recent.filter((e) => e.event === 'owner').length, 4)
  })

  it('takes several files, each with its own result', async () => {
    const s = await known()
    await s.service.setCriteria({ ...shown(s), criteria: ['file-exists'], files: ['a.md', 'b.md'] })
    const { workRev, files, criteria } = s.service.view()!.sessions[0]
    assert.deepEqual([workRev, files, criteria.length], [1, ['a.md', 'b.md'], 2])
    const record = recordOf(s.dir, 's1')
    writeRecord(s.deps.paths, { ...record, criteria: [{ id: 'C1', kind: 'file-exists', status: 'met', evidence: 'a.md' }, { id: 'C2', kind: 'file-exists', status: 'unmet', evidence: 'b.md' }] }, record.rev)
    await s.service.setCriteria({ ...shown(s), criteria: ['file-exists'], files: ['b.md', 'c.md', 'a.md'] })
    assert.deepEqual(recordOf(s.dir, 's1').criteria.map((c) => c.status), ['unmet', 'unknown', 'met'])
  })

  it('acknowledges a merge without its checks, and only then asks the session to close out', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    await s.service.passNow()
    const [merge] = s.service.view()?.escalations[0].openMerges ?? []
    const request = { key: 'local:s1', workKey: merge.workKey, workRev: merge.workRev, tip: merge.tip }
    assert.equal((await s.service.acknowledgeMerge({ ...request, tip: 'b'.repeat(40) })).ok, false)
    assert.deepEqual([s.world.sent.length, owner(s)], [0, []])
    assert.deepEqual(await s.service.acknowledgeMerge(request), { ok: true })
    assert.deepEqual(owner(s).map((e) => e.detail), ['acknowledged that PR #7 of feat-x was merged without ci-green'])
    assert.equal(s.service.view()?.sessions[0].openMerges, undefined)
    await s.service.passNow()
    assert.match(s.world.sent[0].body, /exit routine/)
    assert.deepEqual(s.service.view()?.escalations, [])
  })

  const refusedCriteria: Array<[string, Record<string, unknown>, RegExp]> = [
    ['an unknown session', { key: 'local:nobody' }, /not known/],
    ['a key with path characters', { key: 'local:../../s1' }, /not known/],
    ['a key that is no text', { key: { key: 1 } }, /not known/],
    ['a session without work', { key: 'local:s2' }, /no work item/],
    ['a request without the work', { workKey: undefined }, /which work/],
    ['a request without the revision', { workRev: undefined }, /which work/],
    ['a revision that is text', { workRev: '0' }, /which work/],
    ['other work', { workKey: 'local:/work/s1#other' }, /other work/],
    ['another revision', { workRev: 4 }, /changed since/],
    ['an unknown criterion', { criteria: ['perfect'] }, /unknown criterion/],
    ['a file criterion without a file', { criteria: ['file-exists'] }, /needs a path/],
    ['files that are no list of texts', { criteria: ['file-exists'], files: [1] }, /list of paths/],
    ['a path out of the worktree', { criteria: ['file-exists'], files: ['../x'] }, /relative to the worktree/],
    ['an absolute path', { criteria: ['file-exists'], files: ['/etc/x'] }, /relative to the worktree/],
    ['a file without its criterion', { criteria: ['committed'], files: ['a.md'] }, /file-exists/],
    ['no criteria', { criteria: [] }, /no completion criteria/],
    ['criteria that are no list', { criteria: 'committed' }, /list of names/],
    ['a pull request nobody has to push', { criteria: ['committed', 'pr-merged'] }, /"pushed" is missing/],
    ['a merge of what nobody has to commit', { criteria: ['merged-to-base'] }, /"committed" is missing/]
  ]
  for (const [name, change, why] of refusedCriteria) {
    it(`refuses ${name}`, async () => {
      const s = await known()
      const before = JSON.stringify(recordOf(s.dir, 's1'))
      const res = await s.service.setCriteria({ ...shown(s), criteria: ['committed'], ...change })
      assert.ok(!res.ok)
      assert.match(res.error, why)
      assert.equal(JSON.stringify(recordOf(s.dir, 's1')), before)
      assert.deepEqual(owner(s), [])
    })
  }

  it('refuses a request that is no object', async () => {
    const s = await known()
    for (const request of [null, undefined, 'local:s1', []]) assert.equal((await s.service.setCriteria(request)).ok, false)
  })

  it('accepts only work that asks for it, at the commit that was shown', async () => {
    const s = await known()
    assert.match(JSON.stringify(await s.service.accept(accepting(s))), /does not ask for your acceptance/)
    await s.service.setCriteria({ ...shown(s), criteria: ['owner-accepted'] })
    const seen = accepting(s)
    for (const tip of [undefined, 'd'.repeat(40)]) assert.match(JSON.stringify(await s.service.accept({ ...seen, tip })), /another commit/)
    s.world.trees.set('/work/s1', tree({ tip: 'd'.repeat(40) }))
    await s.service.passNow()
    assert.match(JSON.stringify(await s.service.accept(seen)), /another commit/)
    assert.equal(recordOf(s.dir, 's1').work?.acceptedAt, undefined)
  })

  it('shows the work as it is now after a refusal, also when another window changed it', async () => {
    const s = await known()
    const seen = shown(s)
    const other = createDriverService(s.deps)
    services.push(other)
    await other.passNow()
    assert.deepEqual(await other.setCriteria({ ...seen, criteria: ['owner-accepted'] }), { ok: true })
    assert.equal(s.service.view()?.sessions[0].workRev, 0)
    const views = s.views.length
    assert.match(JSON.stringify(await s.service.setCriteria({ ...seen, criteria: ['committed'] })), /changed since/)
    assert.deepEqual([s.service.view()?.sessions[0].workRev, s.views.length], [1, views + 1])
  })

  it('clears the hold of an uncertain message and of a cap, one at a time', async () => {
    const s = setup({}, [session('s1'), DIRTY])
    s.world.sendResult = new Error('timed out')
    await s.service.passNow()
    s.world.sendResult = { result: 'sent' }
    s.world.now += 70 * MINUTE
    await s.service.passNow()
    assert.deepEqual([s.world.sent.length, s.service.view()?.sessions[0].holds, s.service.view()?.escalations[0]?.holds], [1, ['uncertain'], ['uncertain']])
    for (const [hold, why] of [['cap', /no longer held/], ['both', /hold must be/], [undefined, /hold must be/]] as const) {
      assert.match(JSON.stringify(await s.service.clearHold({ ...shown(s), hold })), why)
    }
    assert.deepEqual(await s.service.clearHold({ ...shown(s), hold: 'uncertain' }), { ok: true })
    assert.equal(s.service.view()?.sessions[0].holds, undefined)
    assert.match(owner(s)[0].detail ?? '', /uncertain/)
    for (let i = 0; i < 3; i++) {
      await s.service.passNow()
      s.world.now += 70 * MINUTE
    }
    assert.deepEqual([s.world.sent.length, s.service.view()?.sessions[0].holds], [3, ['cap']])
    assert.deepEqual(await s.service.clearHold({ ...shown(s), hold: 'cap' }), { ok: true })
    await s.service.passNow()
    assert.equal(s.world.sent.length, 4)
  })

  it('takes merged work off the list when the owner drops the check it was merged without', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    await s.service.passNow()
    assert.deepEqual(s.service.view()?.escalations.map((r) => r.unverified), [['ci-green']])
    await s.service.setCriteria({ ...shown(s), criteria: ['committed', 'pushed', 'pr-merged'] })
    await s.service.passNow()
    assert.deepEqual(s.service.view()?.escalations, [])
  })

  it('says that the driver is busy while another process holds the lock', async () => {
    const s = await known()
    fs.writeFileSync(s.policyFile, RULES)
    const lock = otherProcess(s.deps.paths, T0)
    for (const res of [await s.service.setCriteria({ ...shown(s), criteria: ['committed'] }), await s.service.approvePolicy(policySha256(RULES))]) {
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
    fs.writeFileSync(s.policyFile, RULES.replace('["lint"]', '["lint","--all"]'))
    await s.service.passNow()
    const { gates, error } = s.service.view()!
    assert.deepEqual([gates.projects[0].gates[0].command, gates.active?.[0].gates[0].command, typeof gates.active?.[0].gates[0].available], ['lint --all', 'lint', 'string'])
    assert.match(error ?? '', /differs from the approved copy/)
    fs.writeFileSync(s.policyFile, ' '.repeat(MAX_POLICY_BYTES + 1))
    assert.equal((await s.service.approvePolicy(policySha256(RULES))).ok, false)
  })
})

describe('when the sessions were last judged', () => {
  const observed = (s: ReturnType<typeof setup>) => [s.service.view()?.lastObservedAt, s.service.view()?.lastPassAt, s.service.view()?.sessions.length, s.service.view()?.sessionTotal]

  it('keeps the rows of the last look while they are fresh, and not longer', async () => {
    const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
    await s.service.passNow()
    assert.deepEqual(observed(s), [T0, T0, 1, 1])
    s.world.truncated = true
    s.world.now += 9 * MINUTE
    assert.equal((await s.service.passNow()).ok, false)
    assert.deepEqual(observed(s), [T0, T0 + 9 * MINUTE, 1, 1])
    assert.notEqual(s.service.note(), '')
    s.world.now += 2 * MINUTE
    await s.service.passNow()
    assert.deepEqual(observed(s), [T0, T0 + 11 * MINUTE, 0, 0])
    assert.deepEqual([s.service.view()?.counts.blocked, s.service.view()?.escalations, s.service.view()?.escalationTotal, s.service.note()], [0, [], 0, ''])
  })

  it('never says that the sessions were judged when they were not', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.world.truncated = true
    await s.service.passNow()
    assert.equal(s.service.view()?.lastObservedAt, null)
  })

  it('does not take a pass with the driver off for a look at the sessions', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    s.state.plugin = { ...s.state.plugin, driverMode: 'off' }
    await s.timers.advance(INTERVAL)
    assert.deepEqual(observed(s), [T0 + POKE_DELAY_MS, T0 + POKE_DELAY_MS + INTERVAL, 0, 0])
  })

  it('counts every session in the note and the totals, however many the lists show', async () => {
    const many = Array.from({ length: 105 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`, { message: 'BLOCKED: no access' }), tree()])
    const s = setup({}, ...many)
    await s.service.passNow()
    const view = s.service.view()
    assert.deepEqual([view?.sessions.length, view?.sessionTotal, view?.escalations.length, view?.escalationTotal], [100, 105, 100, 105])
    assert.match(s.service.note(), /Sessions: 105 /)
    assert.match(s.service.note(), /\.\.\.and \d+ more; the Driver tab lists them all\.$/)
  })
})

describe('a pass that does not end', () => {
  const hung = () => {
    const s = setup({}, [session('s1'), tree()])
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const { roles } = s.deps.facts
    const service = createDriverService({ ...s.deps, facts: { ...s.deps.facts, roles: (lists) => gate.then(() => roles(lists)) } })
    services.push(service)
    return { ...s, service, release }
  }

  it('is reported once, with the step it is in, and a pass asked for does not wait for it', async () => {
    const s = hung()
    s.service.start()
    const asked = s.timers.advance(POKE_DELAY_MS).then(() => s.service.passNow())
    await s.timers.settle()
    await s.timers.advance(LONG_PASS_MS)
    const res = await asked
    assert.equal(res.ok, false)
    assert.match(res.error ?? '', /10 minutes/)
    assert.match(s.service.view()?.watchdog ?? '', /10 minutes.*reading the sessions/)
    assert.deepEqual([s.service.view()?.lastPassAt, s.service.view()?.lastObservedAt], [null, null])
    await s.timers.advance(2 * LONG_PASS_MS)
    assert.match(s.service.view()?.watchdog ?? '', /30 minutes/)
    assert.equal(s.world.notes.length, 1)
    assert.match((await s.service.passNow()).error ?? '', /30 minutes/)
    s.release()
    await s.timers.settle()
    assert.deepEqual([s.service.view()?.watchdog, s.service.view()?.sessions.length], [undefined, 1])
  })

  it('is notified again only after a pass that ended in time, in observe mode too', async () => {
    const s = setup({ driverMode: 'observe' }, [session('s1'), tree()])
    const { roles } = s.deps.facts
    let release: (() => void) | null = null
    /** The next read of the roles waits: only the first of a pass. */
    let slow = false
    const service = createDriverService({ ...s.deps, facts: { ...s.deps.facts, roles: async (lists) => {
      if (slow) {
        slow = false
        await new Promise<void>((resolve) => (release = resolve))
      }
      return roles(lists)
    } } })
    services.push(service)
    const slowPass = async (): Promise<void> => {
      slow = true
      const pass = service.passNow()
      await s.timers.settle()
      await s.timers.advance(LONG_PASS_MS)
      assert.ok(service.view()?.watchdog)
      release?.()
      await pass
      await s.timers.settle()
    }
    await slowPass()
    await slowPass()
    assert.equal(s.world.notes.length, 1, 'the same condition')
    await service.passNow()
    await slowPass()
    assert.equal(s.world.notes.length, 2)
  })

  it('leaves no timer behind when the driver stops', async () => {
    const s = hung()
    s.service.start()
    await s.timers.advance(POKE_DELAY_MS)
    s.service.stop()
    s.release()
    await s.timers.settle()
    assert.equal(s.timers.pending.size, 0)
  })
})

describe('the note for the supervisor', () => {
  it('says which projects the driver itself moves on, so that the supervisor does not', async () => {
    const s = setup({}, [session('s1'), tree()])
    await s.service.passNow()
    const note = s.service.note()
    assert.ok(note.startsWith(NOTE_HEADING))
    assert.match(note, /driver sends the next step.*need not: example\..*chats.*None is stuck/)
    s.state.plugin = { ...s.state.plugin, driverDriveChats: true }
    assert.match(s.service.note(), /Chats receive no terminal prompts\./)
    assert.doesNotMatch(s.service.note(), /nothing to chats|kinds of next step/)
    s.state.plugin = { ...s.state.plugin, driverDisabledRules: 'merge' }
    assert.match(s.service.note(), /does not send these kinds of next step: merge\./)
    s.state.plugin = { ...s.state.plugin, driverDisabledRules: '', driverNudgeMerge: false }
    assert.match(s.service.note(), /does not send these kinds of next step: merge\./)
    s.state.plugin = { ...s.state.plugin, driverMode: 'observe' }
    assert.equal(s.service.note(), '')
    s.state.plugin = { ...s.state.plugin, driverMode: 'act', driverActProjects: '' }
    assert.equal(s.service.note(), '')
  })

  it('does not name a project whose name several repositories have, nor its sessions', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.world.repos = ['example', 'EXAMPLE']
    await s.service.passNow()
    assert.equal(s.service.note(), '')
  })

  it('names nothing while the repositories cannot be read, also after they could', async () => {
    const s = setup({}, [session('s1'), tree()])
    s.world.pr = pullRequest({ closed: true })
    await s.service.passNow()
    const told = s.world.notes.length
    assert.match(s.service.note(), /example/)
    s.world.add([session('s2', { project: 'Example.' }), tree()])
    s.world.repos = null
    s.world.now += HOUR
    await s.service.passNow()
    assert.deepEqual([s.service.note(), s.world.notes.length - told], ['', 0])
    assert.match(s.service.view()?.error ?? '', /the repositories could not be read/)
  })

  it('does not say so while the driver sends nothing', async () => {
    const s = setup({}, [session('s1'), tree()])
    fs.mkdirSync(s.deps.paths.sessionsDir, { recursive: true })
    fs.writeFileSync(path.join(s.deps.paths.sessionsDir, 'damaged.json'), '{')
    await s.service.passNow()
    assert.equal(s.service.note(), '')
  })

  it('lists what code cannot decide, and nothing otherwise', async () => {
    const s = setup({}, [session('s1', { message: 'BLOCKED: no access' }), tree()])
    assert.equal(s.service.note(), '')
    await s.service.passNow()
    const note = s.service.note()
    assert.ok(note.startsWith(NOTE_HEADING))
    assert.match(note, /facts the driver read[\s\S]*You decide[\s\S]*Do not ask the owner[\s\S]*no access/)
    s.world.sessions[0].message = 'Done.'
    await s.service.passNow()
    assert.match(s.service.note(), /None is stuck now\.$/)
    assert.doesNotMatch(s.service.note(), /Sessions:|no access/)
  })

  it('is nothing at all in observe mode, however much is stuck', async () => {
    const s = setup({ driverMode: 'observe' }, [session('s1', { message: 'BLOCKED: no access' }), tree()], [session('s2'), tree({ upstream: null, ahead: null })])
    await s.service.passNow()
    s.world.now += 10 * HOUR
    await s.service.passNow()
    assert.equal(s.service.view()?.escalations.length, 2, 'control: the panel lists them')
    assert.equal(s.service.note(), '')
  })

  it('says nothing about a session of a project the driver only observes', async () => {
    const blocked = { message: 'BLOCKED: no access' }
    const s = setup({}, [session('s1', blocked), tree()], [session('s2', { ...blocked, project: 'watched', title: 'Watched one' }), tree({ branch: 'feat-watched' })])
    await s.service.passNow()
    assert.equal(s.service.view()?.escalations.length, 2, 'control: the panel lists both')
    assert.match(s.service.note(), /Sessions: 1 blocked\.[\s\S]*^1\. blocked[\s\S]*Session s1/m)
    assert.doesNotMatch(s.service.note(), /watched|Watched|^2\. /m)
    s.world.sessions[0].message = 'Done.'
    await s.service.passNow()
    assert.doesNotMatch(s.service.note(), /watched|Watched|Sessions:/)
    s.state.plugin = { ...s.state.plugin, driverActProjects: 'elsewhere' }
    assert.doesNotMatch(s.service.note(), /watched|Watched|Sessions:/)
  })

  it('keeps to its size with many projects and long texts, and says what it left out', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `project-${String(i).padStart(2, '0')}-${'x'.repeat(40)}`)
    const list = names.map((project, i): [FakeSession, FakeTree] => [session(`s${i}`, { project, title: 'T'.repeat(300), message: `BLOCKED: ${'r'.repeat(250)}` }), tree({ branch: 'b'.repeat(200) })])
    const s = setup({ driverActProjects: names.join(',') }, ...list)
    await s.service.passNow()
    const note = s.service.note()
    assert.ok(note.length <= MAX_CHECK_NOTE_CHARS, String(note.length))
    assert.match(note, /and 20 more, named on the Driver tab\./)
    const shown = note.match(/^\d+\. blocked/gm)?.length ?? 0
    assert.ok(shown > 0 && note.endsWith(`...and ${30 - shown} more; the Driver tab lists them all.`))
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

describe('paired worktrees', () => {
  it('keeps the paired supervisor note empty before the first pass', () => {
    const s = setup({ driverMode: 'act', driverActProjects: 'example', includePairedHosts: true, driverPairedHosts: true })
    assert.equal(s.service.view(), undefined)
    assert.equal(s.service.note(), '')
  })

  it('puts idle paired work in the next check without treating its path as local or sending an unverified nudge', async () => {
    const s = setup({ includePairedHosts: true, driverPairedHosts: true })
    const local = s.deps.facts.cli
    const agent = { state: 'done', stateStartedAt: T0 - HOUR, address: 'term_1', orcaSessionId: 'remote1', paneKey: 'pane1', agentWait: null }
    const tree = { repo: 'example', repoId: 'r', worktreeId: 'r::/work/s1', workspaceKind: 'git', branch: 'refs/heads/fix-alert', isMainWorktree: false, defaultBranch: false, isArchived: false, hostId: 'local', agents: [agent] }
    let truncated = false
    const hosts = [{ name: 'Mac mini', id: 'builder' }, { id: 'local', name: 'workstation' }]
    const trees = [tree]
    const repos = [{ id: 'r', displayName: 'example' }]
    s.deps.facts.cli = async (args, options) => {
      if (args.join(' ') === 'environment list') return { environments: hosts }
      if (args[0] === 'repo' && args.includes('builder')) return { repos }
      if (args.includes('builder')) {
        assert.deepEqual(args, ['worktree', 'ps', '--environment', 'builder', '--agent-wait', '--limit', '2000'])
        return { worktrees: trees, truncated }
      }
      return local(args, options)
    }
    await s.service.passNow()
    assert.match(s.service.note(), /Mac mini.*example.*fix-alert.*r::\/work\/s1/)
    const holds = s.deps.facts.holds
    s.deps.facts.holds = (lists, names) => lists ? holds(lists, names) : { error: 'unavailable' }
    assert.match(s.service.note(), /verify holds/)
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.deps.facts.holds = holds
    trees.push({ ...tree, agents: [{ ...agent, state: 'working' }] })
    await s.service.passNow()
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    trees.pop()
    agent.stateStartedAt = s.world.now - 9 * MINUTE
    await s.service.passNow()
    s.world.now += 2 * MINUTE
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    agent.stateStartedAt = T0 - HOUR
    hosts[0].name = 'renamed'
    s.world.pausedAgents.add('builder:term_1')
    await s.service.passNow()
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.world.pausedAgents.clear()
    assert.match(s.service.note(), /renamed.*fix-alert/)
    agent.address = 'orca_session_id:remote1'
    await s.service.passNow()
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.state.plugin.driverDriveChats = true
    assert.match(s.service.note(), /fix-alert/)
    s.world.pausedAgents.add('agent:renamed:pane1')
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.world.pausedAgents.clear()
    agent.address = 'term_1'
    hosts[0].name = 'Mac mini'
    s.deps.facts.holds = (lists, names) => {
      const read = holds(lists, names)
      if (lists?.paired && 'sources' in read) read.sources.unread = { pauses: true, questions: 'all' }
      return read
    }
    await s.service.passNow()
    assert.match(s.service.view()?.pairedProblems?.join() ?? '', /verify holds/)
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.deps.facts.holds = holds
    await s.service.passNow()
    assert.equal(s.service.view()?.paired?.length, 1)
    assert.equal(s.service.view()?.sessionTotal, 0)
    assert.deepEqual(s.world.sent, [])
    s.world.questions.add('term_1')
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.world.questions.clear()
    s.world.pausedAgents.add('agent:builder:pane1')
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    await s.service.passNow()
    s.world.pausedAgents.clear()
    assert.match(s.service.note(), /Last observed .*UTC[\s\S]*fix-alert/)
    s.state.plugin.driverMode = 'observe'
    assert.equal(s.service.note(), '')
    s.state.plugin.driverMode = 'act'
    tree.agents.push({ ...agent, state: 'working', orcaSessionId: 'remote2' })
    await s.service.passNow()
    assert.deepEqual(s.service.view()?.paired, [])
    tree.agents.pop()
    await s.service.passNow()
    assert.match(s.service.note(), /fix-alert/)
    s.state.plugin.driverActProjects = 'other'
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    s.state.plugin.driverActProjects = 'app-web'
    tree.repo = repos[0].displayName = 'App Web'
    await s.service.passNow()
    assert.match(s.service.note(), /app web.*fix-alert/)
    tree.repo = repos[0].displayName = 'app.web'
    repos.push({ id: 'r2', displayName: 'app-web' })
    await s.service.passNow()
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    repos.pop()
    await s.service.passNow()
    assert.match(s.service.note(), /fix-alert/)
    hosts[0].name = 'station'
    truncated = true
    await s.service.passNow()
    assert.deepEqual(s.service.view()?.paired, [])
    assert.doesNotMatch(s.service.note(), /fix-alert/)
    assert.match(s.service.view()?.pairedProblems?.join() ?? '', /truncated/)
    assert.match(s.service.note(), /station.*truncated/)
  })
})

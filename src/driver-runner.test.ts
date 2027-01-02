import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { collectRoleSources, createProtectedMemory, readTextIfPresent } from './driver-facts'
import { createPrFactCache } from './driver-forge'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail, readRecord, writeRecord } from './driver-store'
import type { GateDef, GateReceipt, JournalEntry, PrFact, ProjectPolicy } from './driver-types'
import { DIFF_GUARDS_COMMAND, gateCommandHash } from './quality-gates'
import { BASE_SHA, EMPTY_POLICY, FakeWorld, HOUR, MINUTE, T0, TIP, actSettings, agentRow, policyWith, pullRequest, session, terminalRow, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordFiles, recordOf, supervisorIs } from './fixtures/driver-fakes-pass'
import type { FetchFn } from './pr-review'
import { applyOwnerAction, sessionView, withIntent, withOwnerAccepted, withOwnerCriteria, withReceipts } from './session-driver'
import { buildCriteria } from './work-item'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const DIRTY = tree({ dirty: 2 })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const GUARDS: GateDef = { ...LINT, id: 'guards', kind: 'guard', argv: ['guards'], required: false }
const WITH_GATES = policyWith({ example: { base: 'main', gates: [LINT, GUARDS] } })
const gateSettings = actSettings({ driverRunGates: true })

function setup(...list: Array<[FakeSession, FakeTree]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-pass-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const deps = passDeps(world, dir)
  const pass = (over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => runDriverPass({ ...deps, ...(over.settings ? { settingsNow: () => world.settingsNow ?? over.settings! } : {}), ...over })
  const journal = (event?: JournalEntry['event']): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => !event || e.event === event)
  return { dir, world, deps, pass, journal }
}

describe('what a pass sends', () => {
  it('requests full session cleanup once per merged tip, only after retirement and the final driver check', async () => {
    const { world, pass, journal, dir } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const checked: string[][] = []
    const held = await pass({ retirementProblem: async (who, branch, tip) => {
      checked.push([who.sessionId, who.worktreePath, branch, tip])
      return 'retirement held: ignored-files'
    } })
    assert.deepEqual(checked, [['s1', '/work/s1', 'feat-x', TIP]])
    assert.equal(journal('nudge').at(-1)?.guard, 'retirement')
    assert.match(held.view.sessions[0].held ?? '', /ignored-files/)
    assert.match(journal('nudge').at(-1)?.detail ?? '', /ignored-files/)
    assert.equal(recordOf(dir, 's1').intent, null)
    await pass({ retirementProblem: undefined })
    await pass({ retirementProblem: async () => { throw new Error('unavailable') } })
    assert.equal(world.sent.length, 0)
    assert.equal(recordOf(dir, 's1').work?.exitAskedTip, undefined)
    await pass()
    world.now += HOUR
    await pass()
    assert.equal(world.sent.length, 1)
    assert.match(world.sent[0].body, /entire Mentat cleanup-merged-worktree skill.*removal/)
    assert.match(world.sent[0].body, /update memories, backlog, and tickets/)
    assert.ok(world.sent[0].body.includes(TIP))
    assert.equal(recordOf(dir, 's1').work?.exitAskedTip, TIP)
  })

  it('verifies cleanup, checks retirement again on one retry and escalates an unchanged worktree', async () => {
    const { world, pass, dir } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings })
    world.now += HOUR
    await pass({ settings })
    assert.equal(world.sent.length, 1)
    world.now += MINUTE
    await pass({ settings, retirementProblem: async () => 'ignored files' })
    assert.equal(world.sent.length, 1)
    await pass({ settings })
    assert.equal(world.sent.length, 2)
    world.now += HOUR + MINUTE
    const stalled = await pass({ settings })
    assert.equal(world.sent.length, 2)
    assert.match(stalled.view.escalations[0]?.reason ?? '', /cleanup/i)
    world.sessions = []
    world.now += 10 * 24 * HOUR
    const lost = await pass({ settings })
    assert.match(lost.view.escalations[0]?.reason ?? '', /worktree/i)
    assert.equal(recordOf(dir, 's1').state, 'blocked')
    world.trees.clear()
    assert.equal((await pass({ settings })).view.escalations.length, 0)
    assert.equal(world.sent.length, 2)
  })

  it('does not call a remaining worktree done when the merged session disappears before cleanup', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings, retirementProblem: async () => 'held' })
    world.sessions = []
    const lost = await pass({ settings })
    assert.match(lost.view.escalations[0]?.reason ?? '', /worktree/i)
    assert.equal(world.sent.length, 0)
  })

  it('requires both an absent folder and a complete Orca list before retiring a merged worktree', async () => {
    const { world, pass, dir, deps } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
    world.now += MINUTE
    assert.match((await pass({ settings })).view.escalations[0]?.reason ?? '', /still lists/)
    world.worktrees = []
    const short = await pass({ settings, cli: async (args, opts) =>
      args.slice(0, 2).join(' ') === 'worktree list' ? { worktrees: [], truncated: true } : deps.cli(args, opts) })
    assert.match(short.view.escalations[0]?.reason ?? '', /could not verify/i)
    await pass({ settings })
    assert.ok(recordOf(dir, 's1').work)
    await pass({ settings })
    assert.throws(() => recordOf(dir, 's1'), /no record/)
  })

  it('retains retirement over a daily cap even before the first request, and ignores other hosts', async () => {
    const { world, pass, dir } = setup([session('s1'), tree()])
    const settings = actSettings({ driverVerifyRetirement: true, driverMaxNudgesPerDay: 1 })
    world.pr = pullRequest({ ci: 'success', mergeable: 'yes' })
    await pass({ settings })
    assert.equal(world.sent.length, 1)
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    world.now += 2 * MINUTE
    await pass({ settings })
    assert.equal(world.sent.length, 1)
    assert.equal(recordOf(dir, 's1').rule, 'nudge-cap')
    world.sessions = []
    world.trees.clear()
    world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
    world.now += 2 * MINUTE
    assert.match((await pass({ settings })).view.escalations[0]?.reason ?? '', /still lists/)
    world.worktrees = [{ hostId: 'other', path: '/work/s1' }]
    await pass({ settings })
    assert.ok(recordOf(dir, 's1').work)
    await pass({ settings })
    assert.throws(() => recordOf(dir, 's1'), /no record/)
  })

  it('keeps retirement across activation and stale registrations beyond the archive deadline', async () => {
    const { world, pass, dir } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass({ settings: actSettings({ driverDisabledRules: 'exit-routine' }) })
    assert.equal(world.sent.length, 0)
    const settings = actSettings({ driverVerifyRetirement: true })
    world.sessions = []
    world.trees.clear()
    world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
    await pass({ settings })
    world.now += 48 * HOUR
    assert.match((await pass({ settings })).view.escalations[0]?.reason ?? '', /still lists/)
    assert.equal(recordOf(dir, 's1').work?.retirementTip, TIP)
  })

  it('does not retire lost edits made after the cleanup request', async () => {
    const { world, pass, dir } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings })
    assert.equal(world.sent.length, 1)
    world.trees.set('/work/s1', DIRTY)
    await pass({ settings })
    assert.equal(recordOf(dir, 's1').state, 'needs_commit')
    world.sessions = []
    world.trees.clear()
    await pass({ settings })
    await pass({ settings })
    assert.equal(recordOf(dir, 's1').state, 'session_lost')
  })

  it('requires a subsequent retirement pass if registration returns during the final session read', async () => {
    const { world, pass, dir, deps } = setup([session('s1'), tree()])
    const settings = actSettings({ driverVerifyRetirement: true })
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    let scans = 0
    await pass({ settings, cli: async (args, opts) => {
      const command = args.slice(0, 2).join(' ')
      if (command === 'worktree list') scans++
      if (scans === 2 && command === 'agent list') world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
      return deps.cli(args, opts)
    } })
    assert.ok(recordOf(dir, 's1').work)
    assert.match((await pass({ settings })).view.escalations[0]?.reason ?? '', /still lists/)
    world.worktrees = []
    await pass({ settings })
    assert.ok(recordOf(dir, 's1').work)
    await pass({ settings })
    assert.throws(() => recordOf(dir, 's1'), /no record/)
  })

  it('keeps retirement pending when a folder returns during the registration read', async () => {
    const { world, pass, dir, deps } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    await pass({ settings, cli: async (args, opts) => {
      if (args.slice(0, 2).join(' ') === 'worktree list') world.trees.set('/work/s1', tree())
      return deps.cli(args, opts)
    } })
    assert.equal(recordOf(dir, 's1').state, 'blocked')
  })

  it('retains retirement if a session comes back during the final registration read', async () => {
    const { world, pass, dir, deps } = setup([session('s1'), tree()])
    const settings = actSettings({ driverVerifyRetirement: true })
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    let lists = 0
    await pass({ settings, cli: async (args, opts) => {
      if (args.slice(0, 2).join(' ') === 'worktree list' && ++lists === 2) world.sessions.push(session('s1'))
      return deps.cli(args, opts)
    } })
    assert.ok(recordOf(dir, 's1').work)
  })

  it('rechecks registration when a worktree returns during the retirement session read', async () => {
    const { world, pass, deps } = setup([session('s1'), tree()])
    const settings = actSettings({ driverVerifyRetirement: true })
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    let checked = false
    const result = await pass({ settings, cli: async (args, opts) => {
      const command = args.slice(0, 2).join(' ')
      if (command === 'worktree list') checked = true
      if (checked && command === 'agent list') world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
      return deps.cli(args, opts)
    } })
    assert.match(result.view.escalations[0]?.reason ?? '', /still lists/)
  })

  it('rechecks the session before retirement and keeps the work if the list fails or the session returns', async () => {
    for (const back of [true, false]) {
      const { world, pass, dir, deps } = setup([session('s1'), tree()])
      world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
      const settings = actSettings({ driverVerifyRetirement: true })
      await pass({ settings })
      world.sessions = []
      world.trees.clear()
      let checked = false
      const result = await pass({ settings, cli: async (args, opts) => {
        const command = args.slice(0, 2).join(' ')
        if (command === 'worktree list') checked = true
        if (checked && command === 'agent list') {
          if (!back) throw new Error('agent list unavailable')
          world.sessions.push(session('s1'))
        }
        return deps.cli(args, opts)
      } })
      assert.ok(checked)
      if (!back) assert.match(result.view.escalations[0]?.reason ?? '', /could not verify/)
      assert.ok(recordOf(dir, 's1').work)
    }
  })

  it('flags a leftover registration when a session and folder vanish between passes without presuming a merge', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    const settings = actSettings({ driverVerifyRetirement: true })
    world.pr = pullRequest({ ci: 'pending' })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
    const result = await pass({ settings })
    assert.match(result.view.escalations[0]?.reason ?? '', /still lists/)
    assert.doesNotMatch(result.view.escalations[0]?.reason ?? '', /merged/)
  })

  it('does not infer retirement from a merged PR for an older tip', async () => {
    const { world, pass, dir } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success', head: BASE_SHA })
    const settings = actSettings({ driverVerifyRetirement: true })
    await pass({ settings })
    world.sessions = []
    world.trees.clear()
    world.worktrees = [{ hostId: 'local', path: '/work/s1' }]
    world.now += 30 * 24 * HOUR
    await pass({ settings })
    assert.throws(() => recordOf(dir, 's1'), /no record/)
  })

  it('keeps uncertain cleanup delivery on hold even when verification is enabled', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const settings = actSettings({ driverVerifyRetirement: true })
    world.sendResult = new Error('lost the reply')
    await pass({ settings })
    world.now += 2 * HOUR
    const second = await pass({ settings })
    assert.equal(world.sent.length, 1)
    assert.ok(second.view.escalations[0]?.holds?.includes('uncertain'))
  })

  it('checks driver holds again after the slow retirement read', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass({ retirementProblem: async () => {
      world.settingsNow = actSettings({ driverMode: 'off' })
      return null
    } })
    assert.equal(world.sent.length, 0)
  })

  it('sees a retirement hold added while the driver was confirming the merge', async () => {
    const { world, deps, pass, journal } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    let reads = 0
    await pass({
      prLookup: async (...args) => { reads++; return deps.prLookup(...args) },
      retirementProblem: async () => reads >= 2 ? 'retirement held: hold' : null
    })
    assert.equal(world.sent.length, 0)
    assert.equal(journal('nudge').at(-1)?.guard, 'retirement')
  })

  for (const tracks of [null, 'origin/main']) {
    it(`asks for no push of a branch that origin has at the tip, and for one that it lacks: tracks ${tracks ?? 'nothing'}`, async () => {
      const { dir, world, pass } = setup([session('s1'), tree({ tracks })], [session('s2'), tree({ tracks, upstream: null, ahead: null })])
      await pass()
      assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's2').state], ['needs_pr', 'needs_push'])
      assert.deepEqual(world.sent.map((n) => [n.identity.sessionId, /push your commits to the branch "feat-x" on origin/.test(n.body)]).sort(), [['s1', false], ['s2', true]])
    })
  }

  it('sends the next step to an idle session with uncommitted work, once', async () => {
    const { dir, world, pass, journal } = setup([session('s1'), DIRTY])
    const res = await pass()
    assert.deepEqual([res.sent, res.errors, res.view.error], [1, [], undefined])
    assert.equal(world.sent[0].identity.handle, 'term_s1')
    assert.match(world.sent[0].body, /[Cc]ommit/)
    const record = recordOf(dir, 's1')
    assert.equal(record.intent, null)
    assert.deepEqual(record.nudges.map((n) => [n.result, n.requestId, n.rule]), [['sent', 'req-1', 'commit']])
    assert.deepEqual(journal('nudge').map((e) => e.result), ['done'])
    world.now += 2 * MINUTE
    assert.equal((await pass()).sent, 0)
  })

  it('sends nothing in observe mode and journals the step once', async () => {
    const { world, pass, journal } = setup([session('s1'), DIRTY])
    const settings = actSettings({ driverMode: 'observe' })
    await pass({ settings })
    world.now += 2 * MINUTE
    await pass({ settings })
    assert.equal(world.sent.length, 0)
    const would = journal('nudge')
    assert.deepEqual(would.map((e) => [e.result, e.mode]), [['would', 'observe']])
    assert.match(would[0].detail ?? '', /observe mode; next: .*commit/)
  })

  it('does not say in observe mode that it would push a session that only just stopped', async () => {
    const { world, pass, journal } = setup([session('s1', { updatedAt: T0 - MINUTE }), DIRTY])
    const settings = actSettings({ driverMode: 'observe' })
    await pass({ settings })
    assert.equal(journal('nudge').length, 0)
    world.now += 15 * MINUTE
    await pass({ settings })
    assert.equal(journal('nudge').length, 1)
  })

  it('sends nothing in a project the owner did not list', async () => {
    const { world, pass, journal } = setup([session('s1', { project: 'other' }), DIRTY])
    await pass()
    assert.equal(world.sent.length, 0)
    assert.match(journal('nudge')[0].detail ?? '', /may not act in project "other"/)
  })

  it('starts the idle time again when a turn ran between two passes', async () => {
    const { world, pass } = setup([session('s1', { updatedAt: T0 - MINUTE }), DIRTY])
    await pass()
    world.now += 12 * MINUTE
    world.sessions[0].updatedAt = world.now - MINUTE
    assert.equal((await pass()).sent, 0)
  })

  const calledOff: Array<[string, (w: FakeWorld) => void, RegExp]> = [
    ['the session started working', (w) => void (w.sessions[0].state = 'working'), /not idle|now working/],
    ['the owner has a draft', (w) => void (w.sessions[0].draft = 'wait'), /unsent text/],
    ['the draft could not be read', (w) => void (w.sessions[0].screen = 'none'), /could not tell/],
    ['the project was paused', (w) => void w.paused.add('example'), /paused/],
    ['the pauses cannot be read any more', (w) => void (w.holdError = 'damaged'), /damaged/],
    ['a prompt opened', (w) => void (w.sessions[0].waiting = true), /prompt|owner/],
    ['the work was committed', (w) => void w.trees.set('/work/s1', tree()), /now/],
    ['the session is gone', (w) => void (w.sessions = []), /no longer lists/],
    ['the driver was stopped', (w) => void (w.stopReason = 'the driver was stopped'), /stopped/]
  ]
  for (const [name, change, why] of calledOff) {
    it(`calls the message off when ${name} in between`, async () => {
      const { dir, world, pass, journal } = setup([session('s1'), DIRTY])
      let lists = 0
      world.onCli = (args) => {
        if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) change(world)
      }
      const res = await pass()
      assert.deepEqual([res.sent, world.sent.length], [0, 0])
      assert.equal(recordOf(dir, 's1').intent, null)
      assert.deepEqual(recordOf(dir, 's1').nudges, [])
      assert.match(journal('nudge')[0].detail ?? '', why)
      assert.equal(journal('nudge')[0].result, 'would')
    })
  }

  it('checks settings, holds and service shutdown synchronously at release and cancels without spending a nudge', async () => {
    for (const change of ['pause', 'observe', 'stop']) {
      const { world, pass, dir, journal } = setup([session('s1'), DIRTY])
      const result = await pass({ sendNudge: async request => {
        assert.equal(request.authorizationProblem(), null)
        if (change === 'pause') world.pausedAgents.add('term_s1')
        if (change === 'observe') world.settingsNow = actSettings({ driverMode: 'observe' })
        if (change === 'stop') world.stopReason = 'stopped'
        const why = request.authorizationProblem()
        assert.ok(why)
        return { result: 'failed', held: true, detail: why }
      } })
      assert.match(result.view.sessions[0].held ?? '', /paused|settings changed|stopped/, change)
      assert.equal(world.nudgeTimes.length, 0)
      assert.equal(recordOf(dir, 's1').intent, null)
      assert.deepEqual(recordOf(dir, 's1').nudges, [])
      assert.equal(journal('nudge').at(-1)?.held, true)
    }
  })

  it('does not diagnose a driver-wide standstill for one stale pane beside a healthy worker', async () => {
    const { world, pass, dir } = setup([session('s1'), DIRTY], [session('s2', { state: 'working' }), tree()])
    await pass({ cli: async (args, options) => {
      const result = await world.cli(args, options)
      if (args[0] === 'terminal' && args[1] === 'list') delete result.terminals[0].ptyId
      return result
    } })
    assert.equal(readHeartbeat(driverPaths(dir))?.standstill, undefined)
    assert.equal(world.sent.length, 0)
  })

  it('cancels on a status change during the second look even when the worker is idle again', async () => {
    const { world, pass, dir } = setup([session('s1'), DIRTY])
    let version = 0
    world.onCli = args => { if (args[0] === 'agent' && args[1] === 'list') version++ }
    const { view } = await pass({
      inputVersion: () => version,
      sendNudge: async request => ({ result: 'failed', held: true, detail: request.authorizationProblem() ?? 'unexpected' })
    })
    assert.match(view.sessions[0].held ?? '', /changed during the second look/)
    assert.equal(recordOf(dir, 's1').intent, null)
  })

  it('reports repeated verification timeouts as a driver standstill', async () => {
    const { world, pass, dir } = setup([session('s1'), DIRTY])
    for (let i = 0; i < 4; i++) {
      await pass({ sendNudge: async () => ({ result: 'failed', held: true, verificationTimeout: true, detail: 'terminal verification timed out' }) })
      world.now += 2 * MINUTE
    }
    assert.equal(recordOf(dir, 's1').nudges.length, 0)
    assert.equal(world.notes.filter(n => n.includes('verification of worker input timed out')).length, 1)
  })

  it('records one hold without an intent or refusal while a terminal lacks a process binding', async () => {
    const { world, pass, journal, dir } = setup([session('s1'), DIRTY])
    const cli = async (args: string[], options?: { stdin?: string }) => {
      const result = await world.cli(args, options)
      if (args[0] === 'terminal' && args[1] === 'list') delete result.terminals[0].ptyId
      return result
    }
    await pass({ cli })
    await pass({ cli })
    assert.equal(world.sent.length, 0)
    assert.deepEqual(recordOf(dir, 's1').nudges, [])
    assert.equal(journal('nudge').length, 1)
    assert.match(journal('nudge')[0].detail ?? '', /live worker process/)
    assert.equal(readHeartbeat(driverPaths(dir))?.standstill?.passes, 2)
  })

  it('sees a draft started while the final permission check was in progress', async () => {
    const { world, pass, journal } = setup([session('s1'), DIRTY])
    let reads = 0
    world.onCli = (args) => {
      if (args[0] === 'worktree' && args[1] === 'ps' && ++reads === 2) world.sessions[0].draft = 'wait'
    }
    await pass()
    assert.equal(world.sent.length, 0)
    assert.match(journal('nudge')[0].detail ?? '', /unsent text/)
  })

  // The first message takes a second, as it does: what was read for it is young when the second is due.
  const betweenTwo: Array<[string, (w: FakeWorld) => void, RegExp]> = [
    ['became the supervisor', (w) => void (w.roles = { ...w.roles, supervisorHandles: ['term_s2'] }), /alone|other work|not driven/i],
    ['became a question session', (w) => void (w.roles = { ...w.roles, askSessions: ['term_s2'] }), /alone|not driven/i],
    ['became a briefing session', (w) => void (w.roles = { ...w.roles, briefingHandles: ['term_s2'] }), /alone|not driven/i],
    ['started working', (w) => void (w.sessions[1].state = 'working'), /not idle|now working/],
    ['is in a project that was paused', (w) => void w.paused.add('example'), /paused/],
    ['has an open owner question', (w) => void w.questions.add('term_s2'), /needs the owner/],
    ['waits on a prompt', (w) => void (w.sessions[1].waiting = true), /prompt|owner/],
    ['has a draft of the owner', (w) => void (w.sessions[1].draft = 'wait'), /unsent text/],
    ['must be idle for longer', (w) => void (w.settingsNow = actSettings({ driverIdleMinutes: 600 })), /idle for/],
    ['is in another project now', (w) => void (w.sessions[1].project = 'other'), /project/],
    ['has another terminal now', (w) => void (w.sessions[1].handle = 'term_new'), /terminal|unsent/]
  ]
  for (const [name, change, why] of betweenTwo) {
    it(`does not send to the second session when it ${name} while the first message goes out`, async () => {
      const { world, pass, journal } = setup([session('s1', { updatedAt: T0 - 2 * HOUR }), DIRTY], [session('s2'), DIRTY])
      world.onSend = () => {
        world.now += 1_000
        change(world)
      }
      await pass()
      assert.deepEqual(world.sent.map((s) => s.identity.sessionId), ['s1'])
      assert.match(journal('nudge').at(-1)?.detail ?? '', why)
    })
  }

  it('calls every message off when the project is paused while the first draft is looked for', async () => {
    const { world, pass } = setup([session('s1'), DIRTY], [session('s2'), DIRTY])
    world.onCli = (args) => {
      world.now += 500
      if (args[1] === 'read') world.paused.add('example')
    }
    await pass()
    assert.equal(world.sent.length, 0)
  })

  it('uses rules the owner approved during the pass', async () => {
    const { world, pass } = setup([session('s1'), DIRTY])
    let lists = 0
    world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) world.policy = policyWith({ example: { base: 'main', criteria: ['pushed'], gates: [] } })
    }
    await pass()
    assert.equal(world.sent.length, 0)
  })

  it('sends at most 3 messages a pass, longest idle first, and 12 an hour', async () => {
    const list = Array.from({ length: 16 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`, { updatedAt: T0 - HOUR - i * MINUTE }), DIRTY])
    const { world, pass } = setup(...list)
    await pass()
    assert.deepEqual(world.sent.map((s) => s.identity.sessionId), ['s15', 's14', 's13'])
    for (let i = 0; i < 6; i++) {
      world.now += 2 * MINUTE
      await pass()
    }
    assert.equal(world.sent.length, 12)
    world.now += HOUR - 10 * MINUTE
    await pass()
    assert.equal(world.sent.length, 15)
  })

  it('records a send that broke as unknown, and one Orca refused as failed without repeating it at once', async () => {
    const broken = setup([session('s1'), DIRTY])
    broken.world.sendResult = new Error('timed out')
    await broken.pass()
    assert.deepEqual(recordOf(broken.dir, 's1').nudges.map((n) => n.result), ['unknown'])
    assert.equal(broken.world.nudgeTimes.length, 1)

    const refused = setup([session('s1'), DIRTY])
    refused.world.sendResult = { result: 'failed', detail: 'terminal_handle_stale' }
    await refused.pass()
    refused.world.now += 2 * MINUTE
    await refused.pass()
    assert.equal(refused.world.sent.length, 1)
    assert.deepEqual([recordOf(refused.dir, 's1').nudges.length, refused.world.nudgeTimes.length], [1, 0])
    refused.world.now += HOUR
    await refused.pass()
    assert.equal(refused.world.sent.length, 2)
  })

  it('does not let refused messages use up the messages of a pass', async () => {
    const list = Array.from({ length: 4 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`, { updatedAt: T0 - HOUR - i * MINUTE }), DIRTY])
    const { world, pass } = setup(...list)
    world.onSend = ({ identity }) => void (world.sendResult = identity.sessionId === 's0' ? { result: 'sent' } : { result: 'failed', detail: 'refused' })
    const res = await pass()
    assert.deepEqual([world.sent.length, res.sent, world.nudgeTimes.length], [4, 1, 1])
  })

  it('tries a bounded number of messages in a pass when Orca refuses them all', async () => {
    const list = Array.from({ length: 20 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`), DIRTY])
    const { world, pass } = setup(...list)
    world.sendResult = { result: 'failed', detail: 'refused' }
    await pass()
    assert.equal(world.sent.length, 10)
  })

  it('waits after a refusal also when other facts moved, and not when the step did', async () => {
    const { world, pass } = setup([session('s1'), DIRTY])
    world.sendResult = { result: 'failed', detail: 'refused' }
    await pass()
    // CI has nothing to do with the commit that is due.
    world.pr = pullRequest({ ci: 'failure', ciFailing: ['build'] })
    world.now += 2 * MINUTE
    await pass()
    assert.equal(world.sent.length, 1)
    world.trees.set('/work/s1', tree({ dirty: 1, tip: 'd'.repeat(40) }))
    world.now += 2 * MINUTE
    await pass()
    assert.equal(world.sent.length, 2)
  })

  it('counts a message an earlier process may have sent and sends none in its place', async () => {
    const { dir, world, deps, pass, journal } = setup([session('s1'), DIRTY])
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    const record = recordOf(dir, 's1')
    const intent = { action: 'nudge' as const, rule: 'commit' as const, factsKey: 'another-key', requestKey: 'k', startedAt: T0 }
    writeRecord(deps.paths, withIntent(record, intent), record.rev)
    world.now += 2 * MINUTE
    assert.equal((await pass()).sent, 0)
    const after = recordOf(dir, 's1')
    assert.deepEqual([after.intent, after.nudges.map((n) => n.result)], [null, ['unknown']])
    assert.equal(journal('nudge').at(-1)?.result, 'unknown')
  })
})

describe('observe mode', () => {
  type Script = (w: FakeWorld, pass: number) => void
  const eligible = (count: number): Array<[FakeSession, FakeTree]> => Array.from({ length: count }, (_, i) => [session(`s${i}`, { updatedAt: T0 - HOUR - i * MINUTE }), DIRTY])

  /** What went out, or would have, as "<pass> <event> <session>", over the same world. */
  async function trace(mode: 'observe' | 'act', list: () => Array<[FakeSession, FakeTree]>, script: Script, passes: number, gap: number): Promise<{ out: string[]; held: string[] }> {
    const s = setup(...list())
    const out: string[] = []
    const held: string[] = []
    let read = 0
    for (let i = 0; i < passes; i++) {
      script(s.world, i)
      await s.pass({ settings: actSettings({ driverMode: mode, driverRunGates: true }) })
      const lines = s.journal().filter((e) => e.event === 'nudge' || e.event === 'run-gates')
      for (const e of lines.slice(read)) {
        const went = mode === 'act' ? e.result === 'done' : e.result === 'would' && !e.held
        if (went) out.push(`${i} ${e.event} ${e.key}`)
        else held.push(`${e.key}: ${e.detail}`)
      }
      read = lines.length
      s.world.now += gap
    }
    if (mode === 'observe') assert.deepEqual([s.world.sent.length, s.world.started.length, s.world.nudgeTimes.length, [...recordFiles(s.dir).values()].filter((r) => !r.includes('"nudges":[]')).length], [0, 0, 0, 0])
    return { out, held }
  }

  const worlds: Array<[string, () => Array<[FakeSession, FakeTree]>, Script, number, number]> = [
    ['one session over a day', () => eligible(1), () => {}, 60, 25 * MINUTE],
    ['a day of moving work, past the daily limit', () => eligible(1), (w, i) => void w.trees.set('/work/s0', tree({ dirty: 1, tip: i.toString(16).padStart(40, '0') })), 40, 30 * MINUTE],
    ['more than a pass and an hour may take', () => eligible(20), () => {}, 14, 10 * MINUTE],
    ['drafts that come and go', () => eligible(3), (w, i) => void (w.sessions[1].draft = i < 3 ? 'wait' : null), 6, 2 * MINUTE],
    ['a pause for a while', () => eligible(2), (w, i) => void (i < 2 ? w.paused.add('example') : w.paused.clear()), 5, 2 * MINUTE],
    ['no supervisor for a while', () => eligible(2), (w, i) => void (w.noSender = i < 3 ? 'there is no supervisor' : null), 8, 20 * MINUTE],
    ['never a supervisor', () => eligible(2), (w) => void (w.noSender = 'there is no supervisor'), 8, 35 * MINUTE],
    ['finished work', () => [[session('s0'), tree()]], (w) => void (w.pr = pullRequest({ merged: true, closed: true, ci: 'success' })), 8, 65 * MINUTE],
    ['chats, a busy worktree and an owner question', () => [[session('c', { kind: 'chat' }), DIRTY], [session('a', { worktree: '/work/ab' }), DIRTY], [session('b', { worktree: '/work/ab', state: 'working' }), DIRTY], [session('q', { message: 'Which database do you want?' }), DIRTY], [session('ok'), DIRTY]], () => {}, 4, 5 * MINUTE],
    ['gates for two sessions', () => [[session('s0'), tree()], [session('s1', { updatedAt: T0 - 2 * HOUR }), tree()]], (w) => void (w.policy = WITH_GATES), 1, MINUTE]
  ]
  for (const [name, list, script, passes, gap] of worlds) {
    it(`says it would do exactly what act mode does: ${name}`, async () => {
      const [act, observe] = [await trace('act', list, script, passes, gap), await trace('observe', list, script, passes, gap)]
      assert.deepEqual(observe.out, act.out)
      if (!['never a supervisor'].includes(name)) assert.ok(act.out.length > 0, 'the world gives act mode something to do')
    })
  }

  it('says why a message would not go out', async () => {
    const drafts = await trace('observe', () => eligible(1), (w) => void (w.sessions[0].draft = 'wait'), 3, 2 * MINUTE)
    assert.deepEqual([drafts.out, drafts.held.length], [[], 1])
    assert.match(drafts.held[0], /unsent text/)
    const many = await trace('observe', () => eligible(4), () => {}, 1, MINUTE)
    assert.equal(many.out.length, 3)
    assert.match(many.held[0], /3 messages went out in this pass/)
    const alone = await trace('observe', () => eligible(1), (w) => void (w.noSender = 'there is no supervisor'), 1, MINUTE)
    assert.match(alone.held[0], /there is no supervisor/)
  })

  it('does not count towards the limits of act mode', async () => {
    const { world, pass } = setup(...eligible(3))
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    await pass()
    assert.equal(world.sent.length, 3)
  })
})

describe('when a pass sends nothing at all', () => {
  const ended: Array<[string, (w: FakeWorld) => void, RegExp]> = [
    ['a truncated list', (w) => void (w.truncated = true), /truncated/],
    ['an unknown supervisor', (w) => void (w.roles = { ...w.roles, supervisorHandles: null }), /supervisor/],
    ['a memory of protected sessions that cannot be read', (w) => void (w.roles = { ...w.roles, protectedSessions: null }), /protected sessions/],
    ['no memory of protected sessions at all', (w) => void (w.roles = { ...w.roles, protectedSessions: undefined }), /protected sessions/],
    ['unreadable question sessions', (w) => void (w.roles = { ...w.roles, askSessions: null }), /question sessions/],
    ['a damaged approved copy of the rules', (w) => void (w.policy = { ...EMPTY_POLICY, error: 'the approved copy is damaged' }), /damaged/]
  ]
  for (const [name, change, why] of ended) {
    it(`ends early on ${name}, with no record touched`, async () => {
      const { dir, world, pass } = setup([session('s1'), DIRTY])
      change(world)
      const res = await pass()
      assert.match(res.error ?? '', why)
      assert.match(res.view.error ?? '', why)
      assert.deepEqual([world.sent.length, recordFiles(dir).size], [0, 0])
      assert.match(readHeartbeat(driverPaths(dir))?.errors[0] ?? '', why)
    })
  }

  for (const [name, change] of [
    ['the holds', (w: FakeWorld) => void (w.holdError = 'paused list: damaged')],
    ['the permission prompts', (w: FakeWorld) => void (w.waitsFail = true)]
  ] as const) {
    it(`still decides when ${name} cannot be read`, async () => {
      const { dir, world, pass } = setup([session('s1'), DIRTY])
      change(world)
      const res = await pass()
      assert.equal(recordOf(dir, 's1').state, 'needs_commit')
      assert.equal(world.sent.length, 0)
      assert.ok(res.view.error)
    })
  }

  it('leaves everything alone while another process holds the lock', async () => {
    const { dir, world, pass } = setup([session('s1'), DIRTY])
    world.lockHeld = true
    const res = await pass()
    assert.match(res.skipped ?? '', /another process holds the driver lock/)
    assert.deepEqual([res.view.running, world.sent.length, recordFiles(dir).size, readHeartbeat(driverPaths(dir))], [false, 0, 0, null])
  })

  it('reads nothing when it is off', async () => {
    const { world, pass } = setup([session('s1'), DIRTY])
    world.onCli = () => assert.fail('no call expected')
    const res = await pass({ settings: actSettings({ driverMode: 'off' }) })
    assert.deepEqual([res.view.mode, res.view.sessions, res.error], ['off', [], undefined])
  })

  it('never throws when git, the forge or the store fails', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ fails: true })], [session('s2'), tree()])
    const res = await pass({ prLookup: () => Promise.reject(new Error('secret answer')) })
    assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's2').state], ['unknown', 'unknown'])
    assert.doesNotMatch(JSON.stringify(res), /secret answer/)
    world.trees.set('/work/s1', DIRTY)
    fs.rmSync(driverPaths(dir).dir, { recursive: true })
    fs.writeFileSync(driverPaths(dir).dir, 'a file where the folder should be')
    const broken = await pass()
    assert.equal(world.sent.length, 0)
    assert.ok(broken.errors.length > 0)
  })
})

describe('restarts', () => {
  const working = (): [FakeSession, FakeTree] => [session('s1', { state: 'working' }), tree()]

  it('takes a turn that ended with Orca as cut off', async () => {
    const { dir, world, pass } = setup(working())
    await pass()
    world.now += 2 * MINUTE
    world.runtimeId = 'runtime-2'
    world.sessions[0].state = 'done'
    await pass()
    assert.equal(recordOf(dir, 's1').state, 'interrupted')
  })

  it('notices the restart also after a pass that could not judge the sessions', async () => {
    const { dir, world, pass } = setup(working())
    await pass()
    world.now += 2 * MINUTE
    world.runtimeId = 'runtime-2'
    world.sessions[0].state = 'done'
    world.truncated = true
    await pass()
    world.truncated = false
    world.now += 2 * MINUTE
    await pass()
    assert.equal(recordOf(dir, 's1').state, 'interrupted')
  })

  it('does not take a reload of the plugin, or an unreadable ID, as a restart', async () => {
    for (const id of ['runtime-1', null]) {
      const { dir, world, deps, pass } = setup(working())
      await pass()
      world.now += 2 * MINUTE
      world.runtimeId = id
      world.sessions[0].state = 'done'
      await runDriverPass(passDeps(world, dir, { settings: deps.settings }))
      assert.notEqual(recordOf(dir, 's1').state, 'interrupted')
    }
  })
})

describe('which sessions are driven', () => {
  const shared = '/work/shared'
  it('drives one session of a worktree and keeps to it', async () => {
    const { dir, world, pass } = setup([session('s1', { worktree: shared, updatedAt: T0 - HOUR }), DIRTY], [session('s2', { worktree: shared, updatedAt: T0 - 2 * HOUR }), DIRTY])
    const res = await pass()
    assert.deepEqual([recordOf(dir, 's1').work?.branch, recordOf(dir, 's2').state], ['feat-x', 'unmanaged'])
    assert.match(recordOf(dir, 's2').reason, /Session s1/)
    assert.deepEqual(res.view.sessions.map((s) => s.key), ['local:s1'])
    world.now += 2 * MINUTE
    world.sessions[1].updatedAt = world.now
    await pass()
    assert.ok(recordOf(dir, 's1').work, 'newer activity in the other session does not move the work')
  })

  const busy: Array<[string, (w: FakeWorld) => void]> = [
    ['is in a turn', (w) => void (w.sessions[1].state = 'working')],
    ['waits for input', (w) => void (w.sessions[1].state = 'waiting')],
    ['is parked on a prompt', (w) => void (w.sessions[1].waiting = true)],
    ['has a role and is in a turn', (w) => void Object.assign(w.sessions[1], { state: 'working', handle: 'term_sup' })],
    ['is a chat in a turn', (w) => void Object.assign(w.sessions[1], { state: 'working', kind: 'chat' })],
    [
      'has made no report yet',
      (w) => {
        const fresh = session('new', { worktree: shared })
        w.extraAgents.push({ ...agentRow(fresh), orcaSessionId: undefined, state: undefined, mainAgentState: undefined })
        w.extraTerminals.push(terminalRow(fresh))
      }
    ]
  ]
  for (const [name, change] of busy) {
    it(`sends nothing while another session of the worktree ${name}`, async () => {
      const { dir, world, pass, journal } = setup([session('s1', { worktree: shared }), DIRTY], [session('s2', { worktree: shared, updatedAt: T0 - 2 * HOUR }), DIRTY])
      change(world)
      await pass()
      assert.deepEqual([world.sent.length, recordOf(dir, 's1').state], [0, 'needs_commit'])
      assert.match(journal('nudge')[0].detail ?? '', /another session in this worktree/)
    })

    it(`calls the message off when another session of the worktree ${name} in between`, async () => {
      const { world, pass } = setup([session('s1', { worktree: shared }), DIRTY], [session('s2', { worktree: shared, updatedAt: T0 - 2 * HOUR }), DIRTY])
      let lists = 0
      world.onCli = (args) => {
        if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) change(world)
      }
      await pass()
      assert.equal(world.sent.length, 0)
    })
  }

  it('is not held by a session of the worktree whose terminal is gone', async () => {
    const { world, pass } = setup([session('s1', { worktree: shared }), DIRTY], [session('s2', { worktree: shared, state: 'working', connected: false }), DIRTY])
    await pass()
    assert.deepEqual(world.sent.map((s) => s.identity.sessionId), ['s1'])
  })

  it('decides again right before the message which session carries the work', async () => {
    const { world, deps, pass, journal } = setup([session('s1', { worktree: shared }), DIRTY], [session('s2', { worktree: shared, connected: false }), DIRTY])
    // s2 has the work; it cannot be reached until the second look.
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    const mine = readRecord(deps.paths, 'local:s1', T0).record!
    let lists = 0
    world.onCli = (args) => {
      if (args[0] !== 'agent' || args[1] !== 'list' || ++lists !== 2) return
      world.sessions[1].connected = true
      world.sessions[1].updatedAt = T0 - 30 * MINUTE
      const theirs = readRecord(deps.paths, 'local:s2', T0).record!
      writeRecord(deps.paths, { ...theirs, work: mine.work }, theirs.rev)
      const now = readRecord(deps.paths, 'local:s1', T0).record!
      writeRecord(deps.paths, { ...now, work: null }, now.rev)
    }
    await pass()
    assert.equal(world.sent.length, 0)
    assert.match(journal('nudge').at(-1)?.detail ?? '', /called off: .*Session s2/)
  })

  it('holds enabled chats before recording a delivery intent when the transport needs a terminal', async () => {
    const { dir, world, pass, journal } = setup([session('s1', { kind: 'chat' }), DIRTY])
    world.noSender = 'no supervisor'
    const { view } = await pass({ settings: actSettings({ driverDriveChats: true }), chatNudgeProblem: 'no terminal' })
    assert.equal(view.sessions[0].held, 'no terminal')
    assert.deepEqual(readHeartbeat(driverPaths(dir))?.noSender, { held: 0, passes: 0 })
    assert.equal(world.sent.length, 0)
    assert.equal(recordOf(dir, 's1').intent, null)
    assert.equal(journal('nudge').at(-1)?.held, true)
    assert.match(journal('nudge').at(-1)?.detail ?? '', /no terminal/)
  })

  it('observes chats and sends to them only when the owner said so', async () => {
    const { dir, world, pass, journal } = setup([session('s1', { kind: 'chat' }), DIRTY])
    for (const driverMode of ['observe', 'act'] as const) {
      await pass({ settings: actSettings({ driverMode }) })
      assert.deepEqual([world.sent.length, recordOf(dir, 's1').state], [0, 'needs_commit'])
      const line = journal('nudge').at(-1)
      assert.deepEqual([line?.result, line?.held], ['would', true])
      assert.match(line?.detail ?? '', /chats are not driven/)
      world.now += 2 * MINUTE
    }
    await pass({ settings: actSettings({ driverDriveChats: true }) })
    assert.equal(world.sent.length, 1)
  })

  it('runs no gates for a chat either while chats are not driven', async () => {
    const { world, pass } = setup([session('s1', { kind: 'chat' }), tree()])
    world.policy = WITH_GATES
    await pass({ settings: gateSettings })
    assert.equal(world.started.length, 0)
    await pass({ settings: actSettings({ driverRunGates: true, driverDriveChats: true }) })
    assert.equal(world.started.length, 1)
  })

  it("hands the owner's criteria on when another session takes the work over", async () => {
    const { dir, world, deps, pass } = setup([session('s1', { worktree: shared }), DIRTY], [session('s2', { worktree: shared, updatedAt: T0 - 2 * HOUR }), DIRTY])
    await pass()
    const record = recordOf(dir, 's1')
    writeRecord(deps.paths, withOwnerCriteria(record, buildCriteria(['committed', 'owner-accepted']), T0), record.rev)
    world.sessions[0].connected = false
    world.now += 2 * MINUTE
    await pass()
    const { work } = recordOf(dir, 's2')
    assert.deepEqual([work?.source, work?.criteria.map((c) => c.kind)], ['owner', ['committed', 'owner-accepted']])
    assert.equal(recordOf(dir, 's1').work, null)
  })

  for (const [role, sources] of [
    ['supervisor', { supervisorHandles: ['term_s1'] }],
    ['question', { askSessions: ['term_s1'] }],
    ['briefing', { briefingHandles: ['term_s1'] }]
  ] as const) {
    it(`leaves a ${role} session alone also when it comes back under another handle, after a reload`, async () => {
      const { dir, world, deps } = setup([session('s1'), DIRTY])
      world.roles = { ...world.roles, ...sources }
      const file = path.join(dir, 'protected.json')
      // A new memory for each pass, as after a reload of the plugin.
      const roles: DriverPassDeps['roles'] = (lists) =>
        collectRoleSources(
          {
            findSupervisor: supervisorIs(...(world.roles.supervisorHandles ?? [])),
            readAskSessions: () => JSON.stringify(world.roles.askSessions),
            readBriefingRecord: async () => ({ sessions: { b1: world.roles.briefingHandles } }),
            protectedMemory: createProtectedMemory({ read: () => readTextIfPresent(file), write: (text) => fs.writeFileSync(file, text), now: () => world.now })
          },
          lists
        )
      await runDriverPass({ ...deps, roles })
      world.sessions[0].handle = 'term_new'
      world.now += 2 * MINUTE
      await runDriverPass({ ...deps, roles })
      assert.deepEqual([world.sent.length, recordOf(dir, 's1').rule], [0, 'role'])
    })
  }

  it('hands on the acceptance, the fix rounds and the receipts too, whichever session is looked at first', async () => {
    for (const [first, second] of [['s1', 's2'], ['s2', 's1']]) {
      const { dir, world, deps, pass } = setup([session(first, { worktree: shared, updatedAt: T0 - 2 * HOUR }), tree()], [session(second, { worktree: shared, updatedAt: T0 - 2 * HOUR }), tree()])
      const s1 = world.sessions.find((s) => s.id === 's1')!
      s1.updatedAt = T0 - HOUR
      await pass({ settings: actSettings({ driverMode: 'observe' }) })
      const before = recordOf(dir, 's1')
      const accepted = withOwnerAccepted(withOwnerCriteria(before, buildCriteria(['committed', 'pushed', 'owner-accepted']), T0), T0)
      const receipt: GateReceipt = { gateId: 'lint', kind: 'lint', tip: TIP, commandHash: 'h', exit: 0, timedOut: false, passed: true, durationMs: 1, logPath: '', logTail: '', at: T0 }
      writeRecord(deps.paths, { ...withReceipts(accepted, [receipt]), failedCiHeads: ['1', '2', '3'] }, before.rev)
      await pass()
      assert.equal(recordOf(dir, 's1').state, 'done')
      s1.connected = false
      world.now += 2 * MINUTE
      const { view } = await pass()
      const [from, to] = [recordOf(dir, 's1'), recordOf(dir, 's2')]
      assert.deepEqual([to.state, to.work?.acceptedTip, to.failedCiHeads.length, to.receipts.map((r) => r.gateId)], ['done', TIP, 3, ['lint']])
      assert.deepEqual([from.work, from.pastWork], [null, undefined])
      assert.deepEqual(view.sessions.map((s) => s.key), ['local:s2'])
    }
  })

  it('leaves a session alone that Orca lists twice with different facts, and does not take it for lost', async () => {
    const { dir, world, pass } = setup([session('s1'), DIRTY])
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    // The rows agree on nothing that says which worktree or terminal is the session's.
    world.extraAgents = [{ ...agentRow(world.sessions[0]), worktreeId: '/repos/example::/work/other', terminalHandle: 'term_b', paneKey: 'tab-b:leaf-b' }]
    world.now += 2 * MINUTE
    const res = await pass()
    assert.deepEqual([world.sent.length, res.view.escalations.length], [0, 0])
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([world.sent.length, fs.readdirSync(driverPaths(dir).sessionsDir).length], [0, 1], 'and its record is kept')
    assert.notEqual(recordOf(dir, 's1').state, 'session_lost')
  })

  it('forgets the times of sessions and panes that are gone, and keeps an event that came during the listing', async () => {
    const { world, deps, pass } = setup([session('s1'), DIRTY], [session('s2'), DIRTY])
    await pass()
    deps.memory.turnOutcomes.set('tab-s2:leaf-s2', { outcome: 'success', at: T0 })
    world.sessions = world.sessions.slice(0, 1)
    world.onCli = (args) => void (args[0] === 'terminal' && deps.memory.turnOutcomes.set('tab-new:leaf-new', { outcome: 'success', at: T0 }))
    world.now += 2 * MINUTE
    await pass()
    assert.deepEqual([[...deps.memory.statusSince.keys()], [...deps.memory.turnOutcomes.keys()]], [['local:s1'], ['tab-new:leaf-new']])
  })

  it('leaves sessions with a role, and sessions of another host, alone', async () => {
    const { dir, world, pass } = setup([session('sup'), DIRTY], [session('far', { host: 'paired' }), DIRTY])
    await pass()
    assert.equal(recordOf(dir, 'sup').rule, 'role')
    assert.throws(() => recordOf(dir, 'far'), /no record/)
    assert.equal(world.sent.length, 0)
  })

  it('reports lost work, and archives the record a day after the session was seen when the worktree is gone', async () => {
    const { dir, world, pass, journal } = setup([session('s1'), DIRTY])
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    world.sessions = []
    world.now += 2 * MINUTE
    const res = await pass()
    assert.equal(recordOf(dir, 's1').state, 'session_lost')
    assert.deepEqual([res.view.escalations.length, world.notes.length, journal('escalate').length], [1, 1, 1])
    world.now += 2 * MINUTE
    await pass()
    assert.equal(world.notes.length, 1, 'told once')
    world.trees.clear()
    world.now += 24 * HOUR
    const later = await pass()
    assert.throws(() => recordOf(dir, 's1'), /no record/)
    assert.equal(fs.readdirSync(driverPaths(dir).archiveDir).length, 1)
    assert.equal(later.view.escalations.length, 0)
  })

  it('keeps work that was merged without its checks until the owner acknowledged it, whatever became of its session', async () => {
    const { dir, world, deps, pass, journal } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    const res = await pass()
    assert.deepEqual([res.sent, res.view.escalations.length, journal('nudge').length], [0, 1, 0])
    world.sessions = []
    world.trees.clear()
    for (const wait of [2 * MINUTE, 25 * HOUR, 100 * HOUR]) {
      world.now += wait
      const { view, errors } = await pass()
      assert.deepEqual([view.escalations.map((s) => [s.state, s.openMerges?.length]), errors], [[['done', 1]], []])
    }
    assert.equal(world.notes.length, 1, 'told once')
    const record = recordOf(dir, 's1')
    const [merge] = sessionView(record).openMerges ?? []
    const done = applyOwnerAction(record, merge, { kind: 'acknowledge' }, world.now)
    assert.ok(done.ok)
    writeRecord(deps.paths, done.record, record.rev)
    world.now += 2 * MINUTE
    assert.equal((await pass()).view.escalations.length, 0)
    assert.throws(() => recordOf(dir, 's1'), /no record/)
  })

  it('lists such a merge also after the session went to the base branch and closed', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    await pass()
    world.trees.set('/work/s1', tree({ branch: 'main', aheadOfBase: 0 }))
    world.now += 2 * MINUTE
    assert.deepEqual((await pass()).view.escalations.map((s) => s.openMerges?.[0].branch), ['feat-x'])
    world.sessions = []
    world.now += 48 * HOUR
    assert.deepEqual((await pass()).view.escalations.map((s) => s.openMerges?.[0].branch), ['feat-x'])
  })

  it('gives such a session no other branch the owner opens in its worktree afterwards', async () => {
    const { dir, world, pass, journal } = setup([session('s1'), tree()])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    await pass()
    world.trees.set('/work/s1', tree({ branch: 'main', aheadOfBase: 0 }))
    world.now += 2 * MINUTE
    await pass()
    world.sessions = []
    world.pr = 'none'
    for (const branch of ['feat-y', 'feat-x']) {
      world.trees.set('/work/s1', tree({ branch, tip: BASE_SHA, dirty: 1 }))
      world.now += 2 * MINUTE
      const { view } = await pass()
      const record = recordOf(dir, 's1')
      assert.deepEqual([record.state, record.work, view.escalations.map((s) => s.openMerges?.map((m) => m.branch))], ['unmanaged', null, [['feat-x']]], branch)
    }
    assert.deepEqual([journal('escalate'), world.notes.length], [[], 1])
  })

  it('gives a session that is gone no work it did not have', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ aheadOfBase: 0 })])
    await pass()
    world.sessions = []
    world.trees.set('/work/s1', DIRTY)
    world.now += 2 * MINUTE
    await pass()
    assert.equal(recordOf(dir, 's1').state, 'unmanaged')
  })
})

describe('the pull request', () => {
  const API = 'https://forge.example/api/v1'
  const forge = (state: { ci: string; closed: boolean; head: string }): FetchFn => async (url) => {
    const pull = { number: 7, html_url: 'https://forge.example/owner/repo/pulls/7', state: state.closed ? 'closed' : 'open', merged: false, draft: false, mergeable: true, updated_at: '2026-01-01T00:00:00Z', head: { label: 'feat-x', ref: 'feat-x', sha: state.head, repo_id: 1 }, base: { ref: 'main', sha: BASE_SHA, repo_id: 1 } }
    const body = (): unknown => {
      if (url.includes('/status')) return { state: state.ci, statuses: [{ context: 'build', status: state.ci }] }
      if (/\/pulls\/\d+/.test(url)) return pull
      if (url.includes('/pulls')) return url.includes('state=closed') === state.closed ? [pull] : []
      return []
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => body(), text: async () => JSON.stringify(body()) } as unknown as Awaited<ReturnType<FetchFn>>
  }
  const readyToMerge = () => {
    const s = setup([session('s1'), tree()])
    const state = { ci: 'success', closed: false, head: TIP }
    const prLookup = createPrFactCache({ fetchFn: forge(state), githubToken: () => null, gitea: { apiUrl: API, token: () => 'x' }, now: () => s.world.now })
    return { ...s, state, prLookup }
  }

  it('is merged on a fresh look', async () => {
    const { world, pass, prLookup } = readyToMerge()
    await pass({ prLookup })
    assert.deepEqual(world.sent.map((s) => /merge/i.test(s.subject + s.body)), [true])
  })

  for (const [name, change] of [
    ['CI turned red', { ci: 'failure' }],
    ['it was closed', { closed: true }],
    ['it got another head', { head: 'e'.repeat(40) }]
  ] as const) {
    it(`is read again before the message, past the cache: none goes out when ${name}`, async () => {
      const { world, pass, prLookup, state } = readyToMerge()
      let lists = 0
      world.onCli = (args) => {
        world.now += 100
        // Right before the lists of the second look: whatever is read after them must be new too.
        if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) Object.assign(state, change)
      }
      await pass({ prLookup })
      assert.equal(world.sent.length, 0)
    })
  }

  // What the owner set before a missing `committed` was refused: only the guard on the tree keeps these messages back.
  const NO_COMMIT = buildCriteria(['pushed', 'pr-open', 'ci-green', 'pr-merged'])
  const LAST_LOOK: Array<[string, Partial<FakeSession>, Partial<PrFact>]> = [
    ['the merge', {}, {}],
    ['the answer to an offer to merge', { message: 'Shall I merge it?' }, {}],
    ['the message to a cut-off turn', { state: 'error' }, {}],
    ['the exit routine', {}, { merged: true, closed: true }]
  ]
  for (const [name, over, pull] of LAST_LOOK) {
    it(`is asked for only when the tree is still clean at the second look: ${name}`, async () => {
      for (const isOwners of [false, true]) {
        for (const isDirtied of [false, true]) {
          const { dir, world, deps, pass, journal } = setup([session('s1', { ...over, updatedAt: T0 }), tree()])
          world.pr = pullRequest({ ci: 'success', ...pull })
          await pass()
          assert.equal(world.sent.length, 0, 'it has not been idle for long')
          const record = recordOf(dir, 's1')
          if (isOwners) writeRecord(deps.paths, withOwnerCriteria(record, NO_COMMIT, T0), record.rev)
          world.now += 2 * HOUR
          let lists = 0
          world.onCli = (args) => {
            if (isDirtied && args[0] === 'agent' && args[1] === 'list' && ++lists === 2) for (const [place, t] of world.trees) world.trees.set(place, { ...t, dirty: 1 })
          }
          await pass()
          assert.equal(world.sent.length, isDirtied ? 0 : 1)
          if (isDirtied) assert.match(journal('nudge').at(-1)?.detail ?? '', isOwners ? /called off: the worktree is not clean/ : /called off: the work is now/)
        }
      }
    })
  }

  const LOOSE = 'This was blocked on the missing token earlier; everything is pushed now.'
  const OVER_MERGED: Array<[string, Partial<FakeSession>, string]> = [
    ['a blocker that is over, state done', { message: LOOSE }, 'exit-routine'],
    ['a blocker that is over, state idle', { state: 'idle', message: LOOSE }, 'exit-routine'],
    ["Orca's own status", { state: 'blocked', message: LOOSE }, 'agent-blocked'],
    ['the line the messages ask for', { message: 'BLOCKED: missing access' }, 'agent-blocked']
  ]
  for (const [name, over, rule] of OVER_MERGED) {
    it(`is merged, and the session shows ${name}: ${rule}`, async () => {
      const { dir, world, pass, journal } = setup([session('s1', over), tree()])
      world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
      const isAsked = rule === 'exit-routine'
      await pass()
      const record = recordOf(dir, 's1')
      assert.deepEqual([record.rule, record.state], [rule, isAsked ? 'merged' : 'blocked'])
      assert.deepEqual(world.sent.map((n) => /exit routine/.test(n.subject)), isAsked ? [true] : [])
      assert.equal(journal('escalate').length, isAsked ? 0 : 1)
    })
  }

  it('is blocked by the same words while the work is not finished', async () => {
    const { dir, world, pass } = setup([session('s1', { message: LOOSE }), DIRTY])
    await pass()
    assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['agent-blocked', 0])
  })

  it('is looked up when the branch was deleted at the merge', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ ahead: null })])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    const res = await pass()
    assert.deepEqual(world.prAsked.slice(0, 1), ['forge.example owner/repo feat-x'])
    assert.equal(recordOf(dir, 's1').state, 'merged')
    assert.equal(res.view.sessions[0].prUrl, world.pr.url)
  })

  it('is found for a clean branch whose work was merged before the driver saw it', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ aheadOfBase: 0, merged: true })], [session('s2', { project: 'other' }), tree({ aheadOfBase: 0, branch: 'main' })])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await pass()
    assert.equal(recordOf(dir, 's1').state, 'merged')
    assert.equal(recordOf(dir, 's2').state, 'unmanaged')
    assert.ok(world.prAsked.every((asked) => asked.endsWith('feat-x')), 'not asked for the base branch')
  })

  it('makes no work of a clean branch without a merged pull request', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ aheadOfBase: 0 })])
    await pass()
    assert.deepEqual([recordOf(dir, 's1').state, world.prAsked.length], ['unmanaged', 1])
  })

  it('is not asked for when the origin is not the repository the rules name', async () => {
    const { dir, world, pass } = setup([session('s1'), tree()])
    const pinned: ProjectPolicy = { base: 'main', gates: [], repo: 'owner/other' }
    world.policy = policyWith({ example: pinned })
    const res = await pass()
    assert.deepEqual([world.prAsked, recordOf(dir, 's1').state], [[], 'unknown'])
    assert.match(res.view.error ?? '', /Session s1: the project's rules are for another repository: the worktree's origin is "forge\.example\/owner\/repo", the project's rules name "owner\/other"/)
  })

  it('takes no rules from a project with the name of a built-in property', async () => {
    const { dir, pass } = setup([session('s1', { project: 'constructor' }), DIRTY])
    await pass()
    assert.equal(recordOf(dir, 's1').state, 'needs_commit')
  })
})

describe('gate runs', () => {
  it('starts one job, with the advisory gates that are due, and lets the second session wait', async () => {
    const { dir, world, pass, journal } = setup([session('s1', { updatedAt: T0 - 2 * HOUR }), tree()], [session('s2'), tree()])
    world.policy = WITH_GATES
    const res = await pass({ settings: gateSettings })
    assert.deepEqual([res.started, world.started.length], [1, 1])
    const [job] = world.started
    assert.deepEqual([job.key, job.tip, job.gates.map((g) => g.id)], ['local:s1', TIP, ['lint', 'guards']])
    assert.equal(recordOf(dir, 's1').intent?.action, 'run-gates')
    assert.deepEqual(journal('run-gates').map((e) => [e.key, e.result]), [['local:s1', 'done'], ['local:s2', 'would']])
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.deepEqual([recordOf(dir, 's1').state, world.started.length], ['gates_running', 1])
    assert.ok(recordOf(dir, 's1').intent, 'the intent stays while the job runs')
  })

  it('starts nothing in a worktree whose git configuration came to have a filter that cannot be switched off', async () => {
    const { dir, world, pass, journal } = setup([session('s1'), tree()])
    world.policy = WITH_GATES
    // Readable for the pass, no longer for the second look.
    let asked = 0
    world.gitConfig = () => (++asked > 2 ? 'filter.x=y.clean\ncat\0' : '')
    const res = await pass({ settings: gateSettings })
    assert.deepEqual([res.started, world.started.length, recordOf(dir, 's1').intent ?? null], [0, 0, null])
    assert.match(journal('run-gates')[0].detail ?? '', /called off: the work is now unknown/)
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.match(recordOf(dir, 's1').reason, /filter program .*\(filter\.x=y\.clean\)/, 'the next pass says why')
  })

  it('starts nothing, required or advisory, while a changed file is under a git filter', async () => {
    for (const policy of [WITH_GATES, policyWith({ example: { base: 'main', gates: [{ ...LINT, required: false }] } })]) {
      const { dir, world, pass } = setup([session('s1'), tree({ dirty: 1, filtered: true })])
      world.policy = policy
      world.gitConfig = () => 'filter.lfs.clean\ngit-lfs clean\0'
      const res = await pass({ settings: gateSettings })
      assert.deepEqual([res.started, res.sent, recordOf(dir, 's1').state], [0, 0, 'unknown'])
      assert.match(recordOf(dir, 's1').reason, /"file0" may have changed; only the git filter "lfs" can tell/)
      // Restored: the next pass goes on as ever, with the gates or the step that comes before advisory ones.
      world.trees.set('/work/s1', tree())
      world.now += 2 * MINUTE
      const next = await pass({ settings: gateSettings })
      assert.equal(next.started + next.sent, 1)
    }
  })

  const REQUIRED_GUARD: GateDef = { ...LINT, id: 'diff', kind: 'guard', argv: [DIFF_GUARDS_COMMAND] }
  const passedOn = (gate: GateDef, mergeBase: string): GateReceipt => ({ gateId: gate.id, kind: gate.kind, tip: TIP, commandHash: gateCommandHash(gate, mergeBase), mergeBase, exit: 0, timedOut: false, passed: true, durationMs: 1, logPath: '', logTail: '', at: T0 })

  it('does not run a diff guard again that passed for the tip and the merge base, and does for another merge base', async () => {
    const { dir, world, deps, pass } = setup([session('s1'), tree()])
    world.policy = policyWith({ example: { base: 'main', gates: [REQUIRED_GUARD] } })
    await pass({ settings: gateSettings })
    assert.deepEqual([world.started.length, world.started[0].mergeBase], [1, BASE_SHA])
    world.job = null
    const record = recordOf(dir, 's1')
    writeRecord(deps.paths, withReceipts(withIntent(record, null), [passedOn(REQUIRED_GUARD, BASE_SHA)]), record.rev)
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.equal(world.started.length, 1)
    assert.notEqual(recordOf(dir, 's1').state, 'gates_due')
    world.trees.set('/work/s1', tree({ mergeBase: 'f'.repeat(40) }))
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.equal(world.started.length, 2)
  })

  it('starts no diff guard while the merge base is not known, and runs the other gates', async () => {
    const { dir, world, pass } = setup([session('s1'), tree({ mergeBase: null })])
    world.policy = policyWith({ example: { base: 'main', gates: [REQUIRED_GUARD] } })
    await pass({ settings: gateSettings })
    assert.deepEqual([world.started.length, recordOf(dir, 's1').state], [0, 'gates_due'])
    world.policy = policyWith({ example: { base: 'main', gates: [LINT, REQUIRED_GUARD, { ...REQUIRED_GUARD, id: 'advice', required: false }] } })
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.deepEqual(world.started.map((r) => r.gates.map((g) => g.id)), [['lint']])
  })

  it('binds the run to what was decided', async () => {
    const { dir, world, pass } = setup([session('s1'), tree()])
    world.policy = WITH_GATES
    await pass({ settings: gateSettings })
    const intent = recordOf(dir, 's1').intent
    assert.equal(intent?.requestKey, world.started[0].requestKey)
    assert.deepEqual(intent?.binding, {
      project: 'example',
      worktreePath: path.resolve('/work/s1'),
      branch: 'feat-x',
      tip: TIP,
      policySha256: WITH_GATES.approvedSha256,
      commands: { lint: gateCommandHash(LINT), guards: gateCommandHash(GUARDS) }
    })
  })

  const TWO_PROJECTS = policyWith({ example: { base: 'main', gates: [LINT] }, other: { base: 'main', gates: [{ ...LINT, argv: ['lint-other'] }] } })
  const rebound: Array<[string, (w: FakeWorld) => void, RegExp]> = [
    ['the session moved to another project at the same commit', (w) => void Object.assign(w.sessions[0], { project: 'other', worktree: '/work/other' }), /another project or worktree/],
    ['the worktree is on another branch at the same commit', (w) => void w.trees.set('/work/s1', tree({ branch: 'feat-y', upstream: 'origin/feat-y' })), /branch/],
    ['the tip moved', (w) => void w.trees.set('/work/s1', tree({ tip: 'd'.repeat(40) })), /tip|commit/],
    ['other rules were approved', (w) => void (w.policy = { ...TWO_PROJECTS, approvedSha256: 'e'.repeat(64) }), /rules/],
    ['a command changed', (w) => void (w.policy = policyWith({ example: { base: 'main', gates: [{ ...LINT, argv: ['lint', '--all'] }] } })), /command/],
    ['gate runs were switched off', (w) => void (w.settingsNow = actSettings()), /./]
  ]
  for (const [name, change, why] of rebound) {
    it(`calls the run off when ${name} in between`, async () => {
      const { dir, world, pass, journal } = setup([session('s1'), tree()])
      world.trees.set('/work/other', tree())
      world.policy = TWO_PROJECTS
      let lists = 0
      world.onCli = (args) => {
        if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) change(world)
      }
      await pass({ settings: actSettings({ driverRunGates: true, driverActProjects: 'example,other' }) })
      assert.deepEqual([world.started.length, recordOf(dir, 's1').intent], [0, null])
      assert.match(journal('run-gates')[0].detail ?? '', why)
    })
  }

  it('clears the intent of a run that is not the job in flight', async () => {
    const { dir, world, pass } = setup([session('s1'), tree()])
    world.policy = WITH_GATES
    await pass({ settings: gateSettings })
    world.job = { ...world.job!, requestKey: 'another run' }
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.equal(recordOf(dir, 's1').intent, null)
  })

  it('takes a run as due again when its job is gone', async () => {
    const { world, pass } = setup([session('s1'), tree()])
    world.policy = WITH_GATES
    await pass({ settings: gateSettings })
    world.job = null
    world.now += 2 * MINUTE
    await pass({ settings: gateSettings })
    assert.equal(world.started.length, 2)
  })
})

describe('secrets in what the driver reads', () => {
  const SECRET = 'ghp_' + 'a'.repeat(36)

  it('reach no record, journal line, heartbeat, view, message or notification', async () => {
    const { dir, world, pass } = setup(
      [session('s1', { message: `BLOCKED: the push with ${SECRET} was refused` }), tree()],
      [session('s2', { title: `Use ${SECRET}` }), tree()],
      [session('s3'), DIRTY]
    )
    world.pr = pullRequest({ ci: 'failure', ciFailing: [`build ${SECRET}`], url: `https://forge.example/pulls/7?token=${SECRET}` })
    world.onSend = () => {
      throw new Error(`refused for ${SECRET}`)
    }
    const res = await pass()
    assert.ok(world.sent.length > 0 && world.notes.length > 0)
    assert.equal(recordOf(dir, 's1').state, 'blocked')
    assert.match(recordOf(dir, 's1').reason, /the push with \[REDACTED/)
    const files = fs.readdirSync(driverPaths(dir).dir, { recursive: true, encoding: 'utf8' }).map((f) => path.join(driverPaths(dir).dir, f)).filter((f) => fs.statSync(f).isFile())
    assert.ok(files.length >= 5)
    for (const text of [...files.map((f) => fs.readFileSync(f, 'utf8')), JSON.stringify([res.view, res.rows, res.errors]), JSON.stringify(world.sent), world.notes.join()]) {
      assert.doesNotMatch(text, /ghp_a/)
    }
  })

  describe('when the git filters change while git is read', () => {
    const NEW_FILTER = 'filter.new.clean\nx\0'
    const alarmsIn = (list: JournalEntry[]) => list.filter((e) => e.detail?.startsWith('git-config-changed'))

    it('takes no fact from it and raises one alarm, however many passes it lasts', async () => {
      const { dir, world, pass, journal } = setup([session('s1'), DIRTY])
      let asked = 0
      // Each second listing has a filter the first one had not.
      world.gitConfig = () => (++asked % 2 === 0 ? NEW_FILTER : '')
      for (let i = 0; i < 3; i++) {
        const res = await pass()
        assert.deepEqual([res.sent, recordOf(dir, 's1').state], [0, 'unknown'])
        assert.match(recordOf(dir, 's1').reason, /Git was not read: the repository's git configuration changed while it was read/)
        world.now += 2 * MINUTE
      }
      assert.equal(alarmsIn(journal('alarm')).length, 1)
      assert.equal(world.notes.length, 1)
      assert.match(world.notes[0], /filter program may have run once/)
      world.gitConfig = () => NEW_FILTER
      assert.equal((await pass()).sent, 1, 'unchanged between the listings: read as ever')
    })

    it('calls an action off when the second look finds it, and tells at the next pass, once', async () => {
      const { world, pass, journal } = setup([session('s1'), DIRTY])
      let asked = 0
      world.gitConfig = () => (++asked === 4 ? NEW_FILTER : '')
      assert.equal((await pass()).sent, 0)
      assert.match(journal('nudge')[0].detail ?? '', /called off/)
      for (let i = 0; i < 2; i++) {
        world.now += 2 * MINUTE
        await pass()
      }
      assert.equal(alarmsIn(journal('alarm')).length, 1)
      assert.equal(world.sent.length, 1)
    })

    it('says nothing about a session with a role', async () => {
      const { world, pass } = setup([session('sup'), DIRTY])
      let asked = 0
      world.gitConfig = () => (++asked % 2 === 0 ? NEW_FILTER : '')
      await pass()
      assert.deepEqual(world.notes, [])
    })
  })

  it('says why git was not read', async () => {
    const { dir, world, pass } = setup([session('s1'), DIRTY])
    world.gitConfig = () => 'filter.x=y.clean\ncat\0'
    await pass()
    assert.match(recordOf(dir, 's1').reason, /Git was not read: .*filter program .*\(filter\.x=y\.clean\)/)
  })
})

describe('what a pass writes', () => {
  it('leaves the records alone when nothing changed', async () => {
    const { dir, world, pass, journal } = setup([session('s1', { updatedAt: T0 - MINUTE }), DIRTY], [session('s2'), tree({ aheadOfBase: 0 })])
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    const before = recordFiles(dir)
    const lines = journal().length
    world.now += 2 * MINUTE
    const res = await pass({ settings: actSettings({ driverMode: 'observe' }) })
    assert.deepEqual([recordFiles(dir), res.changed, journal().length], [before, false, lines])
    world.now += 10 * MINUTE
    await pass({ settings: actSettings({ driverMode: 'observe' }) })
    assert.equal(recordOf(dir, 's2').lastSeenAt, world.now)
  })

  it('folds many notifications into five', async () => {
    const list = Array.from({ length: 8 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`, { message: 'BLOCKED: no access' }), tree()])
    const { world, pass } = setup(...list)
    await pass()
    assert.equal(world.notes.length, 5)
    assert.match(world.notes[4], /and 4 more/)
  })

  it('notifies about no session in observe mode, counts what it left out and lists it all the same', async () => {
    const list = Array.from({ length: 8 }, (_, i): [FakeSession, FakeTree] => [session(`s${i}`, { message: 'BLOCKED: no access' }), tree()])
    const { dir, world, pass, journal } = setup(...list)
    const observe = { settings: actSettings({ driverMode: 'observe' }) }
    const { view } = await pass(observe)
    assert.deepEqual([world.notes, readHeartbeat(driverPaths(dir))?.notNotified], [[], 8])
    assert.deepEqual([view.escalations.length, journal('escalate').length], [8, 8])
    world.now += 2 * MINUTE
    await pass(observe)
    assert.deepEqual([world.notes, readHeartbeat(driverPaths(dir))?.notNotified], [[], 0], 'the same news once')
    await pass()
    assert.deepEqual([world.notes, readHeartbeat(driverPaths(dir))?.notNotified], [[], undefined])
  })

  it('counts every state and lists the driven sessions by urgency', async () => {
    const { pass } = setup([session('s1'), DIRTY], [session('s2', { message: 'BLOCKED: no access' }), tree()], [session('s3', { project: 'none' }), tree({ branch: 'main', dirty: 1 })])
    const { view } = await pass()
    assert.deepEqual([view.counts.blocked, view.counts.needs_commit, view.counts.unmanaged, view.counts.done], [1, 1, 1, 0])
    assert.deepEqual(view.sessions.map((s) => s.state), ['blocked', 'needs_commit'])
    assert.deepEqual([view.escalations.map((s) => s.key), view.withoutCriteria], [['local:s2'], 1])
    assert.ok(view.recent.length > 0 && view.recent[0].at >= view.recent.at(-1)!.at)
    assert.deepEqual([view.intervalSeconds, view.settingsProblems, view.actProjects], [120, [], ['example']])
  })

  it('lists merged work that lacks a check, and work where nothing moves', async () => {
    const { world, pass } = setup([session('s1', { state: 'working' }), tree()], [session('s2'), tree()])
    await pass()
    world.now += 3 * HOUR
    assert.deepEqual((await pass()).view.escalations.map((s) => s.key), ['local:s2'])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    assert.ok((await pass()).view.escalations.every((s) => s.unverified?.includes('ci-green')))
  })

  it('writes Orca\'s runtime into the heartbeat, and takes a damaged one for no heartbeat', async () => {
    const { deps, pass } = setup([session('s1'), tree()])
    await pass()
    assert.equal(readHeartbeat(deps.paths)?.runtimeId, 'runtime-1')
    fs.writeFileSync(deps.paths.heartbeatPath, JSON.stringify({ ...readHeartbeat(deps.paths), runtimeId: 7 }))
    assert.equal(readHeartbeat(deps.paths), null)
  })

  it('says when the rules file is not the approved one', async () => {
    const { world, pass } = setup()
    world.policy = { ...WITH_GATES, changed: true }
    assert.match((await pass()).view.error ?? '', /differs from the approved copy; the approved copy is in use/)
  })
})

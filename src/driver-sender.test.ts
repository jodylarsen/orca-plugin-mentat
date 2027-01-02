/** With no known supervisor session, messages wait; it is no refusal by Orca (docs/session-driver.md section 4.2). */
import { NO_SENDER as NOBODY } from './driver-delivery'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { DriverPassDeps } from './driver-pass-run'
import { runDriverPass, type DriverPassResult } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail } from './driver-store'
import type { JournalEntry } from './driver-types'
import { FakeWorld, MINUTE, actSettings, session, tree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(sessions = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-sender-'))
  dirs.push(dir)
  const world = new FakeWorld()
  for (let i = 1; i <= sessions; i++) world.add([session(`s${i}`), tree({ dirty: 1 })])
  const deps = passDeps(world, dir)
  let previousView: DriverPassResult['view'] | undefined
  const pass = async (over: Partial<DriverPassDeps> = {}): Promise<DriverPassResult> => {
    const res = await runDriverPass({ ...deps, ...(over.settings ? { settingsNow: () => over.settings! } : {}), ...(previousView ? { previousView } : {}), ...over })
    previousView = res.view
    world.now += 2 * MINUTE
    return res
  }
  const journal = (event: JournalEntry['event']): JournalEntry[] => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === event)
  const beat = () => readHeartbeat(driverPaths(dir))
  return { dir, world, pass, journal, beat }
}

describe('without a known supervisor session', () => {
  it('a message waits, uncounted, and goes in the first pass that has one', async () => {
    const { dir, world, pass, journal } = setup()
    world.noSender = NOBODY
    for (let i = 0; i < 35; i++) assert.equal((await pass()).sent, 0)
    assert.deepEqual([world.sent, recordOf(dir, 's1').nudges, recordOf(dir, 's1').state], [[], [], 'needs_commit'])
    assert.deepEqual(journal('nudge').map((e) => [e.result, e.held, e.detail?.startsWith(NOBODY)]), [['would', true, true]])
    assert.deepEqual(journal('stop').map((e) => e.stop?.guards), [['no-sender']])
    world.noSender = null
    assert.equal((await pass()).sent, 1)
    assert.deepEqual(recordOf(dir, 's1').nudges.map((n) => n.result), ['sent'])
    assert.deepEqual(journal('escalate'), [])
  })

  it('is no refusal when the session goes away while the message is looked at again', async () => {
    const { dir, world, pass } = setup()
    world.onCli = (args) => {
      if (args[1] === 'read') world.noSender = NOBODY
    }
    for (let i = 0; i < 5; i++) {
      world.noSender = null
      await pass()
    }
    assert.deepEqual([world.sent, recordOf(dir, 's1').nudges, recordOf(dir, 's1').intent, world.delivered.size], [[], [], null, 0])
  })

  it('a real refusal by Orca counts as before', async () => {
    const { dir, world, pass } = setup()
    world.sendResult = { result: 'failed', detail: 'no such terminal' }
    for (let i = 0; i < 50; i++) await pass()
    assert.deepEqual([world.sent.length, recordOf(dir, 's1').state, recordOf(dir, 's1').rule], [3, 'blocked', 'send-refused'])
  })

  it('the heartbeat and the tab say so in one line, and the owner is notified once for each stretch', async () => {
    const { world, pass, beat } = setup(2)
    world.noSender = NOBODY
    const first = await pass()
    assert.match(first.view.noSender ?? '', /^2 messages wait: there is no supervisor session/)
    assert.equal(beat()?.noSender?.text, first.view.noSender)
    await pass()
    assert.deepEqual(world.notes, [])
    for (let i = 0; i < 4; i++) await pass()
    assert.equal(world.notes.length, 1)
    assert.match(world.notes[0], /2 messages wait.*3 passes in a row/)

    world.noSender = null
    assert.equal((await pass()).view.noSender, undefined)
    assert.equal(beat()?.noSender, undefined)
    for (const s of world.sessions) world.trees.set(s.worktree, tree({ dirty: 1, tip: 'd'.repeat(40) }))
    world.noSender = NOBODY
    for (let i = 0; i < 4; i++) await pass()
    assert.equal(world.notes.length, 2)
  })

  it('a pass with nothing to send, or one that broke off, neither ends the stretch nor lengthens it', async () => {
    const { world, pass, beat } = setup()
    world.noSender = NOBODY
    await pass()
    world.sessions[0].state = 'working'
    assert.equal((await pass()).view.noSender, undefined)
    assert.deepEqual([beat()?.noSender?.passes, beat()?.noSender?.held], [1, 0])
    world.truncated = true
    await pass()
    assert.equal(beat()?.noSender?.passes, 1)
    assert.deepEqual(world.notes, [])
  })

  it('is a fault with the count and since when, in the error log once, told once, and cleared by a send', async () => {
    const { world, pass, beat } = setup(2)
    world.noSender = NOBODY
    const first = await pass()
    const since = world.now - 2 * MINUTE
    assert.match(first.view.noSender ?? '', new RegExp(`2 messages wait: .* 2 delivery attempts withheld since ${new Date(since).toISOString()}\\.$`))
    for (let i = 0; i < 5; i++) await pass()
    assert.deepEqual([beat()?.noSender?.since, beat()?.noSender?.total], [since, 12])
    assert.equal(world.logged.length, 1)
    assert.match(world.logged[0], /^Driver fault: 2 messages wait/)
    assert.equal(world.notes.length, 1)
    world.noSender = null
    assert.equal((await pass()).sent, 2)
    assert.equal(beat()?.noSender, undefined)
    assert.equal(world.logged.length, 1)
  })

  it('a stored time that is no date does not stop the report', async () => {
    const { world, pass, dir } = setup()
    world.noSender = NOBODY
    await pass()
    const file = driverPaths(dir).heartbeatPath
    const beat = JSON.parse(fs.readFileSync(file, 'utf8'))
    beat.noSender.since = 1e20
    fs.writeFileSync(file, JSON.stringify(beat))
    assert.match((await pass()).view.noSender ?? '', /delivery attempts withheld since/)
  })

  it('observe mode says nothing about it but the held line', async () => {
    const { world, pass, beat, journal } = setup()
    world.noSender = NOBODY
    for (let i = 0; i < 4; i++) assert.equal((await pass({ settings: actSettings({ driverMode: 'observe' }) })).view.noSender, undefined)
    assert.deepEqual([world.notes, beat()?.noSender], [[], undefined])
    assert.deepEqual(journal('nudge').map((e) => e.held), [true])
  })
})

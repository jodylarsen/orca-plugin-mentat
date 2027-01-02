/**
 * News of the driver (an escalation, an alarm) goes to the supervisor session by mail when it is raised, once for
 * each cause, whether or not a scheduled check runs (docs/session-driver.md section 7). Shapes are from the journal:
 * a session Orca no longer lists whose work is unfinished is `session-lost`, escalated.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import type { PluginSettings } from './protocol'
import { FakeWorld, HOUR, MINUTE, actSettings, passDeps, session, tree } from './fixtures/driver-fakes'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** A session that was judged once and is gone since. */
async function gone(over: Partial<PluginSettings> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-news-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1'), tree({ dirty: 1 })])
  const deps = passDeps(world, dir, { settings: actSettings(over) })
  await runDriverPass(deps)
  world.sessions = []
  const pass = async (wait: number) => {
    world.now += wait
    return runDriverPass(deps)
  }
  return { world, pass, deps }
}

describe('mail of the driver\'s news to the supervisor', () => {
  it('goes out when an escalation is raised, and names the session and the reason', async () => {
    const { world, pass } = await gone()
    await pass(2 * HOUR)
    assert.equal(world.mails.length, 1)
    assert.match(world.mails[0].subject, /driver/i)
    assert.match(world.mails[0].body, /s1|session/i)
    assert.match(world.mails[0].body, /cannot be reached|no longer lists/i)
  })
  it('is sent once for one cause, however many passes follow', async () => {
    const { world, pass } = await gone()
    await pass(2 * HOUR)
    for (let i = 0; i < 4; i++) await pass(10 * MINUTE)
    assert.equal(world.mails.length, 1)
  })
  it('is tried again in the next pass when Orca refused it, and then once only', async () => {
    const { world, pass } = await gone()
    world.mailResult = { result: 'failed', detail: 'no supervisor session' }
    await pass(2 * HOUR)
    await pass(MINUTE)
    assert.equal(world.mails.length, 2)
    world.mailResult = { result: 'sent' }
    await pass(MINUTE)
    await pass(MINUTE)
    assert.equal(world.mails.length, 3)
    await pass(MINUTE)
    assert.equal(world.mails.length, 3)
  })
  it('is never repeated when it may have arrived', async () => {
    const { world, pass } = await gone()
    world.mailResult = { result: 'unknown', detail: 'timed out' }
    await pass(2 * HOUR)
    await pass(MINUTE)
    await pass(MINUTE)
    assert.equal(world.mails.length, 1)
  })
  it('does not stop a pass when the send throws', async () => {
    const { world, pass } = await gone()
    world.mailResult = new Error('boom')
    const { errors } = await pass(2 * HOUR)
    assert.equal(world.mails.length, 1)
    assert.ok(errors.some((e) => /boom/.test(e)))
  })
  it('goes out in no pass of a session the driver only observes', async () => {
    const { world, pass } = await gone({ driverMode: 'observe' })
    await pass(2 * HOUR)
    assert.equal(world.mails.length, 0)
  })
  it('waits while there is no supervisor session to send as, and then goes out once', async () => {
    const { world, pass } = await gone()
    world.noSender = 'there is no supervisor session'
    await pass(2 * HOUR)
    await pass(MINUTE)
    assert.equal(world.mails.length, 0)
    world.noSender = null
    await pass(MINUTE)
    await pass(MINUTE)
    assert.equal(world.mails.length, 1)
  })
  it('puts several sessions in one mail', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-news-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('s1'), tree({ dirty: 1 })])
    world.add([session('s2'), tree({ dirty: 1 })])
    const deps = passDeps(world, dir, { settings: actSettings() })
    await runDriverPass(deps)
    world.sessions = []
    world.now += 2 * HOUR
    await runDriverPass(deps)
    assert.equal(world.mails.length, 1)
    assert.match(world.mails[0].body, /s1/)
    assert.match(world.mails[0].body, /s2/)
  })
})

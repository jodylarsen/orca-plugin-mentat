/** Whole passes over one forge outage: what the journal, the records and the owner get of it. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import { FakeWorld, MINUTE, passDeps, pullRequest, recordOf, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const OTHER_TIP = 'd'.repeat(40)

function setup(...list: Array<[FakeSession, FakeTree]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-outage-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add(...list)
  const deps = passDeps(world, dir)
  const pass = async (minutes = 2) => {
    world.now += minutes * MINUTE
    return runDriverPass(deps)
  }
  /** Every alarm and escalation in the journal so far, oldest first. */
  const told = (): string[] =>
    readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === 'alarm' || e.event === 'escalate').map((e) => `${e.key} ${e.event} ${e.detail}`)
  const lists = (...ids: string[]) => ids.map((id) => recordOf(dir, id)).map((r) => [r.escalated, r.alarmsRaised])
  return { dir, world, pass, told, lists }
}

describe('a pass in which the forge refuses every request', () => {
  it('raises nothing that was raised before, nor does the pass after it', async () => {
    const { dir, world, pass, told, lists } = setup(
      [session('lost', { connected: false }), tree({ ahead: 2 })],
      [session('blocked', { message: 'BLOCKED: no access' }), tree()],
      [session('busy', { state: 'working' }), tree()],
      [session('no-ci'), tree()]
    )
    const ids = ['lost', 'blocked', 'busy', 'no-ci']
    world.pr = pullRequest({ ci: 'none' })
    await pass()
    await pass(100)
    assert.deepEqual(ids.map((id) => recordOf(dir, id).rule), ['session-lost', 'agent-blocked', 'working', 'unverifiable'])
    const before = { told: told(), lists: lists(...ids), notes: world.notes.length }
    assert.equal(before.told.filter((line) => line.includes(' escalate ')).length, 3)
    assert.equal(before.told.filter((line) => line.includes(' alarm stuck')).length, 1)

    world.pr = null
    await pass()
    assert.equal(recordOf(dir, 'no-ci').state, 'unknown')
    assert.deepEqual({ told: told(), lists: lists(...ids), notes: world.notes.length }, before)
    world.pr = pullRequest({ ci: 'none' })
    await pass()
    assert.deepEqual({ told: told(), lists: lists(...ids), notes: world.notes.length }, before)

    world.trees.set('/work/lost', tree({ ahead: 3, tip: OTHER_TIP }))
    await pass()
    await pass()
    assert.deepEqual(told().slice(before.told.length).map((line) => line.split(' ').slice(0, 2)), [['local:lost', 'escalate']])
  })
})

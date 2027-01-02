/** The judgement after an owner action is only shown (docs/session-driver.md section 9): nothing a pass reads later may change by it. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { judgeAgain, type LastLook } from './driver-judge'
import { runDriverPass } from './driver-runner'
import { driverPaths, listRecords } from './driver-store'
import { checkRows } from './driver-view'
import { FakeWorld, MINUTE, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { passDeps } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** Every file under a folder with its bytes. */
const filesUnder = (dir: string): Array<[string, string]> =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name)).sort().map((file) => [file, fs.readFileSync(file, 'utf8')])

describe('judging again', () => {
  it('leaves the memory, the last look, the records and every file as they were, and calls nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-judge-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('s1', { state: 'working' }), tree({ dirty: 1 })], [session('s2'), tree()], [session('s3'), tree({ fails: true })])
    world.pr = pullRequest({ merged: true, closed: true, ci: 'failure' })
    const deps = passDeps(world, dir)
    const { look } = await runDriverPass(deps)
    assert.ok(look)
    // What events and a pass that runs meanwhile put there since.
    const { memory } = deps
    memory.turnOutcomes.set('tab-s1:leaf-s1', { outcome: 'failure', at: world.now })
    memory.statusSince.set('local:s1', { status: 'done', since: world.now })
    memory.statusSince.delete('local:s2')
    memory.gitConfigChanged.clear()
    const changedSince: LastLook = { ...look, outcomes: look.outcomes.map((o) => ({ ...o, remote: { ...o.remote, gitConfigChanged: true as const } })) }
    world.now += 5 * MINUTE
    let calls = 0
    world.onCli = () => void (calls += 1)
    const { records } = listRecords(driverPaths(dir), world.now)
    const state = () => structuredClone({ memory, records, outcomes: changedSince.outcomes, files: filesUnder(dir), notes: world.notes, sent: world.sent, started: world.started, git: world.gitCwds })
    const before = state()
    const after = judgeAgain(changedSince, new Set(records.map((r) => r.key)), records, { now: world.now, gateJob: null })
    assert.notEqual(after.outcomes[0], changedSince.outcomes[0], 'it was judged')
    assert.deepEqual(state(), before)
    assert.equal(calls, 0)
    assert.equal(after.ctx.deps.memory, memory, 'the next one reads the memory as it is then')
  })

  it('raises nothing while others may write in the driver\'s folder, in the rows of the check either', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-judge-'))
    dirs.push(dir)
    const world = new FakeWorld()
    world.add([session('s1', { message: 'BLOCKED: no access' }), tree()], [session('s2'), tree({ dirty: 1 })])
    const lookWith = async (unsafe: boolean): Promise<LastLook> => {
      const { look } = await runDriverPass({ ...passDeps(world, dir), folderState: () => ({ problem: unsafe ? 'others may write there' : null, unsafe }) })
      assert.ok(look)
      return look
    }
    const raised = ({ outcomes }: LastLook) => outcomes.map(({ decision: { alarms, actions }, record: { escalated, alarmsRaised } }) => [alarms, actions.filter((a) => a.kind === 'escalate'), escalated, alarmsRaised])
    const again = (look: LastLook): LastLook => {
      const { records } = listRecords(driverPaths(dir), world.now)
      return judgeAgain(look, new Set(records.map((r) => r.key)), records, { now: world.now, gateJob: null })
    }
    const look = await lookWith(true)
    const after = again(look)
    assert.notEqual(after.outcomes[0], look.outcomes[0], 'it was judged')
    assert.deepEqual(raised(look), [[[], [], [], []], [[], [], [], []]])
    assert.deepEqual([raised(after), checkRows(after, world.now)], [raised(look), checkRows(look, world.now)])
    // Every later judgement of the same look as well.
    assert.deepEqual(raised(again(after)), raised(look))
    const safe = again({ ...look, unsafeFolder: false })
    assert.equal(raised(safe).flat(2).length > 0, true, 'control: with a safe folder there is something to raise')
  })
})

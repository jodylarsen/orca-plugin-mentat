/** A merge without its checks holds the exit routine of every session in its worktree (docs/session-driver.md section 3). */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { afterEach, describe, it } from 'node:test'
import { HOUR, MINUTE, pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { acknowledge, serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const WORKTREE = '/work/s1'
const B_TIP = 'd'.repeat(40)
const onB = tree({ branch: 'feat-b', upstream: 'origin/feat-b', tip: B_TIP })
const merged = (ci: 'success' | 'failure', number: number, head?: string) => pullRequest({ number, merged: true, closed: true, ci, ...(head ? { head } : {}) })

/** `s1` merged `feat-a` although CI had failed, went on to `feat-b` and closed; `s2` is in the worktree since and `feat-b` is merged cleanly. */
async function takenOver(plugin = {}) {
  const s = serviceFake(dirs, plugin, [session('s1'), tree({ branch: 'feat-a', upstream: 'origin/feat-a' })])
  s.world.pr = merged('failure', 7)
  await s.pass()
  s.world.trees.set(WORKTREE, onB)
  s.world.pr = 'none'
  await s.pass(2 * MINUTE)
  s.world.sent.length = 0
  s.world.sessions = [session('s2', { worktree: WORKTREE })]
  s.world.pr = merged('success', 8, B_TIP)
  await s.pass(2 * MINUTE)
  return s
}

describe('a merge another session of the worktree made', () => {
  it('holds the exit routine until the owner acknowledged it, and is on the list once', async () => {
    const s = await takenOver()
    for (let i = 0; i < 2; i++) {
      assert.deepEqual([s.record('s2').state, s.record('s2').rule], ['merged', 'merged-unverified'])
      assert.match(s.record('s2').reason, /PR #7 of "feat-a" was merged without ci-green/)
      assert.deepEqual([s.world.sent, s.listed()], [[], ['s1']])
      await s.pass(2 * MINUTE)
    }
    assert.equal(s.world.notes.length, 1)
    assert.deepEqual(await acknowledge(s, 's1'), { ok: true })
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.world.sent.map((m) => [m.identity.sessionId, /exit routine/.test(m.body)]), s.listed()], [[['s2', true]], []])
  })

  it('is told of once, for its own session, however long it waits; the row of the other says whose merge it is', async () => {
    const s = await takenOver()
    const [note] = s.world.notes
    for (let i = 0; i < 8; i++) await s.pass(HOUR)
    assert.deepEqual([s.world.notes.filter((n) => n.startsWith('Session s2')), s.journal('alarm').filter((e) => e.key === 'local:s2'), s.journal('escalate').filter((e) => e.key === 'local:s2')], [[], [], []])
    assert.deepEqual([s.world.notes, s.listed()], [[note], ['s1']])
    assert.doesNotMatch(s.service().note(), /^> session: "Session s2"/m)
    assert.match(s.row('s2')?.reason ?? '', /PR #7 of "feat-a".*The merge is of session "Session s1"/)
    assert.match(s.row('s2')?.next ?? '', /acknowledge the merge at session "Session s1"/)
    assert.deepEqual(await acknowledge(s, 's1'), { ok: true })
    assert.doesNotMatch(s.row('s2')?.reason ?? '', /s1/)
    await s.pass(2 * MINUTE)
    assert.deepEqual([s.world.sent.map((m) => m.identity.sessionId), s.world.notes], [['s2'], [note]], 'the wait is over: the exit routine, and no stall for the time before it')
    for (let i = 0; i < 3; i++) await s.pass(HOUR)
    assert.ok(s.world.notes.some((n) => n.startsWith('Session s2')), 'its own step can stall')
  })

  it('is asked about again right before the exit routine goes out', async () => {
    const s = await takenOver()
    const waiting = s.record('s1')
    assert.deepEqual(await acknowledge(s, 's1'), { ok: true })
    const file = fs.readdirSync(s.deps.paths.sessionsDir).map((n) => `${s.deps.paths.sessionsDir}/${n}`).find((f) => /"sessionId": ?"s1"/.test(fs.readFileSync(f, 'utf8')))
    assert.ok(file)
    // The merge waits again from the moment the message is prepared.
    s.world.onCli = (args) => {
      if (args[0] === 'terminal' && args[1] === 'read') fs.writeFileSync(file, JSON.stringify(waiting))
    }
    await s.pass(2 * MINUTE)
    assert.deepEqual(s.world.sent, [])
  })

  it('counts in observe mode too', async () => {
    const s = await takenOver({ driverMode: 'observe' })
    assert.deepEqual(s.journal('nudge').filter((e) => e.key === 'local:s2' && !e.held), [])
  })

  it('of another worktree holds nothing', async () => {
    const s = await takenOver()
    s.world.add([session('s3'), tree({ branch: 'feat-c', tip: B_TIP })])
    await s.pass(2 * MINUTE)
    assert.deepEqual(s.world.sent.map((m) => m.identity.sessionId), ['s3'])
  })
})

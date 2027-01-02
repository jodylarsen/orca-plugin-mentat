import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { after, describe, it } from 'node:test'
import { pullRequest, session, tree } from './fixtures/driver-fakes-world'
import { acknowledge, serviceFake, type ServiceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })))

const MINUTE = 60_000
const RED = pullRequest({ merged: true, closed: true, ci: 'failure' })
const setup = (own = tree()): ServiceFake => serviceFake(dirs, {}, [session('s1'), own])
/** What the panel sends of the row it shows. */
const shown = (fake: ServiceFake, id = 's1') => {
  const row = fake.row(id)
  return { key: `local:${id}`, workKey: row?.workKey, workRev: row?.workRev, tip: row?.tip }
}
const view = (fake: ServiceFake) => fake.service().view()!
const KEPT = ['committed', 'pushed', 'pr-merged']

describe('an owner action on a view that did not show a merge without its checks', () => {
  it('is refused for the first mark: criteria', async () => {
    const fake = setup()
    fake.world.pr = pullRequest()
    await fake.pass()
    const seen = shown(fake)
    fake.world.pr = RED
    await fake.pass(MINUTE)
    const res = await fake.service().setCriteria({ ...seen, criteria: KEPT })
    assert.ok(!res.ok)
    assert.match(res.error, /merge.*changed since/)
    assert.deepEqual(fake.listed(), ['s1'])
    assert.deepEqual(await fake.service().setCriteria({ ...shown(fake), criteria: KEPT }), { ok: true }, 'on a view that shows it, it is the owner who decides')
  })

  it('is refused for the first mark: an acceptance', async () => {
    const fake = setup()
    fake.world.pr = pullRequest({ ci: 'pending' })
    await fake.pass()
    await fake.service().setCriteria({ ...shown(fake), criteria: [...KEPT, 'ci-green', 'owner-accepted'] })
    const seen = shown(fake)
    fake.world.pr = RED
    await fake.pass(MINUTE)
    const res = await fake.service().accept(seen)
    assert.ok(!res.ok)
    assert.match(res.error, /merge.*changed since/)
    assert.equal(fake.record('s1').work?.acceptedAt, undefined)
  })

  it('says that the criteria changed when it was those', async () => {
    const fake = setup()
    fake.world.pr = RED
    await fake.pass()
    const seen = shown(fake)
    await fake.service().setCriteria({ ...seen, criteria: [...KEPT, 'ci-green'] })
    const res = await fake.service().setCriteria({ ...seen, criteria: KEPT })
    assert.ok(!res.ok)
    assert.match(res.error, /criteria or the acceptance.*changed since/)
  })
})

describe('the view right after an owner action, before the next pass', () => {
  it('has an acknowledged merge off the list, with the row judged again', async () => {
    const fake = setup()
    fake.world.pr = RED
    await fake.pass()
    assert.deepEqual([fake.listed(), view(fake).escalationTotal, fake.row('s1')?.rule], [['s1'], 1, 'merged-unverified'])
    const reads = [fake.world.gitCwds.length, fake.world.prAsked.length]
    fake.world.onCli = () => assert.fail('Orca was asked')
    assert.deepEqual(await acknowledge(fake, 's1'), { ok: true })
    assert.deepEqual([fake.listed(), view(fake).escalationTotal, fake.row('s1')?.rule, fake.service().note().includes('merged without')], [[], 0, 'exit-routine', false])
    assert.deepEqual([fake.world.gitCwds.length, fake.world.prAsked.length], reads, 'nothing was read for it')
    fake.world.onCli = () => {}
    assert.equal(fake.record('s1').rule, 'merged-unverified', 'the decision of record is the next pass\'s')
    await fake.pass(MINUTE)
    assert.match(fake.world.sent.at(-1)?.body ?? '', /exit routine/)
  })

  it('has accepted work in the state it is in now, and the counts with it', async () => {
    const fake = setup()
    fake.world.pr = pullRequest({ merged: true, closed: true, ci: 'success' })
    await fake.pass()
    await fake.service().setCriteria({ ...shown(fake), criteria: [...KEPT, 'owner-accepted'] })
    assert.notEqual(fake.row('s1')?.state, 'merged')
    const before = fake.row('s1')!
    assert.deepEqual([view(fake).counts[before.state], view(fake).counts.merged], [1, 0])
    assert.deepEqual(await fake.service().accept(shown(fake)), { ok: true })
    assert.deepEqual([fake.row('s1')?.state, view(fake).counts[before.state], view(fake).counts.merged, fake.listed()], ['merged', 0, 1, []])
  })

  it('has a lifted hold off the list', async () => {
    const fake = setup(tree({ dirty: 1 }))
    fake.world.sendResult = new Error('timed out')
    await fake.pass()
    await fake.pass(MINUTE)
    assert.deepEqual([fake.listed(), view(fake).escalationTotal], [['s1'], 1])
    assert.deepEqual(await fake.service().clearHold({ ...shown(fake), hold: 'uncertain' }), { ok: true })
    assert.deepEqual([fake.listed(), view(fake).escalationTotal, fake.row('s1')?.holds], [[], 0, undefined])
  })

  it('frees the other session of the worktree whose exit routine the merge held', async () => {
    const fake = setup()
    const tip = 'd'.repeat(40)
    fake.world.pr = RED
    await fake.pass()
    fake.world.trees.set('/work/s1', tree({ branch: 'feat-y', upstream: 'origin/feat-y', tip }))
    fake.world.pr = 'none'
    await fake.pass(MINUTE)
    fake.world.sessions = [session('s2', { worktree: '/work/s1' })]
    fake.world.pr = pullRequest({ number: 9, head: tip, merged: true, closed: true, ci: 'success' })
    await fake.pass(MINUTE)
    assert.equal(fake.row('s2')?.rule, 'merged-unverified')
    assert.deepEqual(await acknowledge(fake, 's1'), { ok: true })
    assert.deepEqual([fake.listed(), fake.row('s2')?.rule], [[], 'exit-routine'])
  })

  it('stays empty when what was seen of the sessions is too old', async () => {
    const fake = setup()
    fake.world.pr = RED
    await fake.pass()
    const [merge] = fake.row('s1')?.openMerges ?? []
    fake.world.truncated = true
    await fake.pass(60 * MINUTE)
    assert.deepEqual(await fake.service().acknowledgeMerge({ key: 'local:s1', ...merge }), { ok: true })
    assert.deepEqual([view(fake).sessions, view(fake).escalationTotal, fake.service().note()], [[], 0, ''])
  })
})

it('an acknowledged merge that is open again is notified once', async () => {
  const fake = setup()
  fake.world.pr = RED
  await fake.pass()
  await acknowledge(fake, 's1')
  await fake.pass(MINUTE)
  const told = fake.world.notes.length
  fake.world.pr = { ...RED, ci: 'success' }
  await fake.pass(MINUTE)
  assert.equal(fake.world.notes.length, told)
  fake.world.pr = RED
  for (let i = 0; i < 2; i++) await fake.pass(MINUTE)
  assert.deepEqual([fake.listed(), fake.world.notes.length], [['s1'], told + 1])
  assert.match(fake.world.notes.at(-1) ?? '', /PR #7 was merged without ci-green/)
})

describe('the view and the check after an owner action, by what the last pass knew', () => {
  it('a row keeps the note that an excluded repository has its name too', async () => {
    const fake = serviceFake(dirs, { driverActProjects: 'app-web', excludedProjects: 'app.web' }, [session('s1', { project: 'app-web' }), tree({ dirty: 1 })], [session('s2', { project: 'app-web' }), tree({ dirty: 1 })])
    fake.world.repos = ['app.web', 'app-web']
    const notes = () => ['s1', 's2'].map((id) => fake.row(id)?.nameNote)
    const line = 'Driven under a name that another repository has too: app.web, which is excluded.'
    await fake.pass()
    assert.deepEqual(notes(), [line, line], 'after the pass')
    assert.deepEqual(await fake.service().setCriteria({ ...shown(fake), criteria: KEPT }), { ok: true })
    assert.deepEqual(notes(), [line, line], 'after the action')
    assert.deepEqual(fake.row('s1')?.criteria.map((c) => c.kind), KEPT)
  })

  it('the check names no session while it is not known who is paused', async () => {
    const fake = setup()
    fake.world.pr = RED
    await fake.pass()
    assert.match(fake.service().note(), /s1/)
    fake.world.holdError = 'damaged'
    await fake.pass(MINUTE)
    assert.doesNotMatch(fake.service().note(), /s1/, 'after the pass')
    assert.ok(fake.row('s1'), 'the tab still shows it')
    assert.deepEqual(await fake.service().setCriteria({ ...shown(fake), criteria: [...KEPT, 'ci-green'] }), { ok: true })
    assert.doesNotMatch(fake.service().note(), /s1/, 'after the action')
    // Known again, it is named: what kept it out was the holds.
    fake.world.holdError = ''
    await fake.pass(MINUTE)
    assert.match(fake.service().note(), /s1/)
  })
})

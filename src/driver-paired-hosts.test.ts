import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { presentSession, readWorld } from './driver-pass-facts'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import { FakeWorld, T0, actSettings, agentRow, conversation, session, tree, type FakeSession } from './fixtures/driver-fakes-world'
import { passDeps, recordFiles } from './fixtures/driver-fakes-pass'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** The paired host of 2027-01-01, as `orca environment list` gives it. */
const ADMIN = 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b'
const ASKS = 'Should I push the branch to origin now, or wait for you?'
const FOLDER = '/home/u/Developer/infra'

function setup(over: Parameters<typeof actSettings>[0] = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-hosts-'))
  dirs.push(dir)
  const world = new FakeWorld()
  const deps = passDeps(world, dir, { settings: actSettings({ driverActProjects: 'example,infra', ...over }) })
  const pass = () => runDriverPass(deps)
  const journal = () => readJournalTail(driverPaths(dir), 500).reverse()
  return { world, pass, journal, deps, dir }
}

/** A session of admin-01: the same folder name a local session may have, on another machine. */
const remote = (id: string, over: Partial<FakeSession> = {}): FakeSession => session(id, { worktree: FOLDER, project: 'infra', ...over })

describe('a pass over a paired host', () => {
  it('judges its sessions by the same rules, keyed by host, and reads no git for them', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS, updatedAt: T0 - 5 * 3_600_000, worktree: '/home/u/only-on-the-host' })] }]
    world.add([session('l1', { worktree: FOLDER, project: 'infra' }), tree()])
    const { view } = await pass()
    const stop = journal().find((e) => e.key === `${ADMIN}:r1` && e.event === 'stop')
    assert.match(stop?.detail ?? '', /last messages were read as: question/, 'the words are read by the same rules')
    assert.match(journal().find((e) => e.key === `${ADMIN}:r1` && e.event === 'state')?.detail ?? '', /paired host admin-01/, 'and the journal says why git says nothing')
    assert.ok(world.gitCwds.length > 0 && world.gitCwds.every((cwd) => cwd === FOLDER), 'only the local worktree is read: the path of the host is not a path here')
    assert.equal(view.counts.unknown, 1, 'the session of the host is counted as unknown, not guessed')
    assert.ok(view.sessions.some((s) => s.key === 'local:l1'), 'the local session of the same folder name is judged on its own')
  })

  it('does not take the same folder on two machines for one worktree', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { state: 'working' })] }]
    world.add([session('l1', { worktree: FOLDER, project: 'infra' }), tree()])
    await pass()
    assert.ok(journal().some((e) => e.key === 'local:l1' && e.event === 'nudge' && e.rule === 'open-pr'), 'a working session on the host does not hold the local one back')
    assert.equal(world.sent.length, 1)
  })

  it('sends nothing to a session of a host, whatever the mode and the project say', async () => {
    const { world, pass } = setup({ driverActHosts: 'admin-01' })
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS, updatedAt: T0 - 5 * 3_600_000 })] }]
    await pass()
    assert.deepEqual(world.sent, [], 'its facts are unknown, so no rule is due')
  })

  it('leaves out a host whose lists cannot be read, and goes on with this machine', async () => {
    const { world, pass, journal } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')], failing: ['terminal list'] }]
    world.add([session('l1'), tree()])
    const result = await pass()
    assert.equal(result.error, undefined)
    assert.ok(journal().every((e) => !e.key.startsWith(ADMIN)))
    assert.ok(journal().some((e) => e.key === 'local:l1'))
  })

  it('leaves out a host the owner switched off, by name or by ID, and never asks it anything', async () => {
    for (const off of ['admin-01', ADMIN]) {
      const { world, pass, journal } = setup({ driverHostsOff: off })
      const asked: string[] = []
      world.onCli = (args) => void asked.push(args.join(' '))
      world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
      await pass()
      assert.ok(journal().every((e) => !e.key.startsWith(ADMIN)), off)
      assert.ok(asked.every((a) => !a.includes(`--environment ${ADMIN}`) && !a.includes('--environment admin-01')), off)
    }
  })

  it('goes on with this machine when the list of hosts cannot be read', async () => {
    const { world, pass, journal } = setup()
    world.onCli = (args) => {
      if (args[0] === 'environment') throw new Error('no answer')
    }
    world.add([session('l1'), tree()])
    const result = await pass()
    assert.equal(result.error, undefined)
    assert.ok(journal().some((e) => e.key === 'local:l1'))
  })

  it('sees that a session of a host waits on a prompt, and that a host session listed twice holds its worktree', async () => {
    const { world, deps } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { waiting: true }), remote('d1', { state: 'working' }), remote('d1', { state: 'done' })] }]
    const read = await readWorld(deps, T0)
    assert.ok(read.ok)
    assert.equal(read.world.waits?.get(`${ADMIN}:term_r1`), true, 'the prompt of a session of the host is not lost')
    assert.ok(read.world.busy.some((b) => b.place === `${ADMIN}:${FOLDER}` && b.listedTwice), 'a session listed twice may be in a turn')
    assert.ok(read.world.entries.every((e) => e.identity.sessionId !== 'd1'), 'and is not judged')
  })

  it('keeps what it knows of a host for a pass in which the host cannot be read', async () => {
    const { world, pass, deps } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')] }]
    await pass()
    assert.ok(deps.memory.statusSince.has(`${ADMIN}:r1`))
    world.hosts[0].failing = ['agent list']
    await pass()
    assert.ok(deps.memory.statusSince.has(`${ADMIN}:r1`), 'one failed call does not start its idle time again')
  })

  it('keeps the record of a host session for a pass in which the host cannot be read', async () => {
    const { world, pass, dir } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
    await pass()
    const before = recordFiles(dir)
    assert.ok([...before.keys()].some((name) => name.includes('r1')))
    world.hosts[0].failing = ['agent list']
    await pass()
    assert.deepEqual([...recordFiles(dir).keys()].sort(), [...before.keys()].sort())
  })

  it('asks a paired host nothing again right before a message to a local session', async () => {
    const { world, pass } = setup()
    const asked: string[] = []
    world.onCli = (args) => void asked.push(args.join(' '))
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')] }]
    world.add([session('l1'), tree()])
    await pass()
    assert.equal(world.sent.length, 1, 'the local session was sent a message')
    assert.equal(asked.filter((a) => a.startsWith('agent list') && a.includes(ADMIN)).length, 1, 'the host was listed once, for the pass, and not again for the look before the send')
  })

  it('keeps the names of the hosts through a look at one session, and prunes local memory while a host is unread', async () => {
    const { world, pass, deps } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')] }]
    await pass()
    assert.equal(deps.memory.hostLabels.get(ADMIN), 'admin-01')
    const look = await readWorld(deps, T0, new Set())
    assert.ok(look.ok)
    assert.equal(deps.memory.hostLabels.get(ADMIN), 'admin-01', 'a look that reads no host does not forget their names')
    deps.memory.turnOutcomes.set('gone-pane', { outcome: 'success', at: T0 })
    world.hosts[0].failing = ['agent list']
    await pass()
    assert.equal(deps.memory.turnOutcomes.has('gone-pane'), false, 'a host that cannot be read does not keep local memory that nothing lists')
  })

  it('judges a session of a host on its own words, not on a local chat that has the same ID', async () => {
    const { world, pass, journal } = setup()
    world.add([session('x', { kind: 'chat', project: 'example', message: 'All done.' }), tree()])
    world.conversations.set('x', conversation('x', 'All done.'))
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('x', { message: ASKS })] }]
    await pass()
    assert.match(journal().find((e) => e.key === `${ADMIN}:x` && e.event === 'stop')?.detail ?? '', /read as: question/)
  })

  it('gives a session of a host the same facts as a local one, and keeps its idle clock between passes', async () => {
    const { world, deps } = setup()
    const secret = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_')
    const text = `${ASKS} token=${secret}`
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { waiting: true, state: 'waiting', message: text, updatedAt: T0 - 3_600_000 }), remote('r2')] }]
    world.add([session('l1', { waiting: true, state: 'waiting', message: text, updatedAt: T0 - 3_600_000, worktree: '/work/l1' }), tree()])
    const read = await readWorld(deps, T0)
    assert.ok(read.ok)
    const factOf = (key: string, now: number) => {
      const entry = read.world.entries.find((e) => e.identity.key === key)
      assert.ok(entry, key)
      return { entry, fact: presentSession(entry, read.world, deps.memory, null, now) }
    }
    const host = factOf(`${ADMIN}:r1`, T0)
    const local = factOf('local:l1', T0)
    assert.equal(host.entry.identity.host, ADMIN)
    assert.deepEqual(Object.keys(host.fact).sort(), Object.keys(local.fact).sort())
    for (const key of ['status', 'statusSince', 'permissionWait', 'quotable', 'kind', 'reachable'] as const) assert.deepEqual(host.fact[key], local.fact[key], key)
    assert.equal(host.fact.status, 'waiting')
    assert.equal(host.fact.permissionWait, true)
    assert.equal(factOf(`${ADMIN}:r2`, T0).fact.permissionWait, false, 'read with the host: no prompt there')
    assert.ok(!(host.fact.quotable ?? '').includes(secret.slice(0, 20)), 'scrubbed')
    const later = factOf(`${ADMIN}:r1`, T0 + 600_000)
    assert.equal(later.fact.statusSince, host.fact.statusSince, 'the wait clock does not restart')
    assert.ok(deps.memory.statusSince.has(`${ADMIN}:r1`) && deps.memory.statusSince.has('local:l1'))
  })

  it('prunes local panes when the list of hosts fails or a look reads one session', async () => {
    const { world, pass, deps } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1'), remote('r1', { state: 'working' })] }]
    await pass()
    deps.memory.turnOutcomes.set('gone-pane', { outcome: 'success', at: T0 })
    const look = await readWorld(deps, T0, new Set())
    assert.ok(look.ok)
    assert.equal(deps.memory.turnOutcomes.has('gone-pane'), false, 'a targeted look prunes local panes')
    deps.memory.turnOutcomes.set('gone-pane', { outcome: 'success', at: T0 })
    world.onCli = (args) => {
      if (args[0] === 'environment') throw new Error('no answer')
    }
    await pass()
    assert.equal(deps.memory.turnOutcomes.has('gone-pane'), false, 'so does a pass that cannot list the hosts')
  })

  it('knows the prompt of a host session when this machine prompts cannot be read', async () => {
    const { world, deps } = setup()
    world.waitsFail = true
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { waiting: true })] }]
    const read = await readWorld(deps, T0)
    assert.ok(read.ok)
    assert.equal(read.world.waits?.get(`${ADMIN}:term_r1`), true)
    assert.ok(read.world.problems.some((p) => p.includes('permission prompts')), 'and nothing is sent, as before')
  })

  it('asks for no list of hosts when a look reads none, and takes no host session for an ambiguous local one', async () => {
    const { world, deps } = setup()
    const asked: string[] = []
    world.onCli = (args) => void asked.push(args.join(' '))
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('x')] }]
    const x = session('x', { worktree: '/work/x' })
    world.add([x, tree()])
    world.extraAgents.push({ ...agentRow(x), state: 'working' })
    const full = await readWorld(deps, T0)
    assert.ok(full.ok)
    assert.ok(full.world.roles.ambiguousSessions?.has('x'), 'the local session is listed twice with other facts')
    assert.equal(full.world.entries.find((e) => e.identity.key === `${ADMIN}:x`)?.hasRole, false, 'the host session is not ambiguous')
    asked.length = 0
    await readWorld(deps, T0, new Set())
    assert.ok(asked.every((a) => !a.startsWith('environment')), 'no environment list for a look that reads no host')
  })

  it('leaves the record of a host session as it was while the host cannot be read', async () => {
    const { world, pass, dir } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
    await pass()
    const before = recordFiles(dir)
    world.now += 3_600_000
    world.hosts[0].failing = ['agent list']
    await pass()
    assert.deepEqual(recordFiles(dir), before, 'not rewritten, not archived, not judged gone')
  })

  it('keeps the idle clock of a host session from one read of the world to the next', async () => {
    const { world, deps } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { state: 'waiting', updatedAt: T0 - 3_600_000 })] }]
    const clock = async (now: number) => {
      const read = await readWorld(deps, now)
      assert.ok(read.ok)
      const entry = read.world.entries.find((e) => e.identity.key === `${ADMIN}:r1`)
      assert.ok(entry)
      return presentSession(entry, read.world, deps.memory, null, now).statusSince
    }
    const first = await clock(T0)
    assert.equal(await clock(T0 + 600_000), first)
  })

  it('publishes no partial snapshot of a host: a scope that omits it keeps the record and the clock as they were', async () => {
    const { world, pass, deps, dir } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
    await pass()
    const before = recordFiles(dir)
    const since = deps.memory.statusSince.get(`${ADMIN}:r1`)
    world.hosts[0].scope = { hostIds: [], omittedHostIds: ['local'] }
    world.now += 3_600_000
    const result = await pass()
    assert.equal(result.error, undefined)
    assert.deepEqual(recordFiles(dir), before)
    assert.deepEqual(deps.memory.statusSince.get(`${ADMIN}:r1`), since)
  })

  it('keeps the names of the hosts from the whole list, also for a host that was not read', async () => {
    const { world, pass, deps } = setup({ driverHostsOff: 'admin-01' })
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1')], failing: ['agent list'] }]
    await pass()
    assert.equal(deps.memory.hostLabels.get(ADMIN), 'admin-01', 'a host that is off or failed keeps its name')
    world.onCli = (args) => {
      if (args[0] === 'environment') throw new Error('no answer')
    }
    await pass()
    assert.equal(deps.memory.hostLabels.get(ADMIN), 'admin-01', 'and a list of hosts that cannot be read leaves the names as they were')
  })

  it('gives every call to a host its own time limit, and a host whose calls hang ends with a warning and untouched records', async () => {
    const { world, pass, deps, dir } = setup()
    world.hosts = [{ id: ADMIN, name: 'admin-01', sessions: [remote('r1', { message: ASKS })] }]
    const limits: Array<number | undefined> = []
    world.onCli = (args, options) => {
      if (args.includes('--environment') && args[args.indexOf('--environment') + 1] === ADMIN) limits.push(options?.timeoutMs)
    }
    await pass()
    assert.ok(limits.length >= 3, 'agent list, terminal list and worktree ps')
    assert.ok(limits.every((ms) => typeof ms === 'number' && ms > 0 && ms < 20_000), 'below the runner default, and set by the caller')
    const before = recordFiles(dir)
    // The runner ends a call that hangs by rejecting it when its time limit passes.
    world.onCli = (args, options) => {
      if (args.includes('--environment') && args[args.indexOf('--environment') + 1] === ADMIN && typeof options?.timeoutMs === 'number') throw new Error(`timed out after ${options.timeoutMs} ms`)
    }
    const read = await readWorld(deps, T0)
    assert.ok(read.ok)
    assert.ok(read.world.warnings.some((w) => w.includes('admin-01') && w.includes('timed out')), read.world.warnings.join('|'))
    assert.ok(read.world.entries.every((e) => e.identity.host === 'local'))
    assert.equal((await pass()).error, undefined)
    assert.deepEqual(recordFiles(dir), before, 'the records of the host are as they were')
  })
})

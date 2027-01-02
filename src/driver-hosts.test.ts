import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { actsOnHost, hostList, hostNamesOf, isHostOff, readHostListing, readHostWorlds, readPairedHosts, type PairedHost } from './driver-hosts'
import type { CliRunner } from './supervisor-state'

/** What `orca environment list --json` gave on 2027-01-01, cut down to the fields read. */
const ENVIRONMENTS = {
  environments: [
    { id: 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b', name: 'admin-01', hostPlatform: 'linux', runtimeId: '11bf0a0f' },
    { id: 'local', name: 'local' }
  ]
}
const ADMIN: PairedHost = { host: 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b', label: 'admin-01', runtimeId: '11bf0a0f' }
/** Inside the listing of a paired server its own sessions have hostId "local". */
const AGENT = { orcaSessionId: 'a3b73bbe', kind: 'terminal', agent: 'claude', state: 'done', worktreeId: 'x::/home/u/Developer/infra', repo: 'infra', hostId: 'local', paneKey: 'tab:leaf', terminalHandle: 'term_cd8a' }
const TERMINAL = { handle: 'term_cd8a', tabId: 'tab', leafId: 'leaf', worktreePath: '/home/u/Developer/infra', connected: true, writable: true }

const cliWith = (answers: Record<string, unknown>, calls: string[][] = []): CliRunner => async (args) => {
  calls.push(args)
  const answer = answers[args.slice(0, 2).join(' ')]
  if (answer instanceof Error) throw answer
  return answer
}

describe('the host lists of the settings', () => {
  it('reads names separated by commas, tabs and line breaks', () => {
    assert.deepEqual([...hostList('admin-01, build-2\n\tws1,,')], ['admin-01', 'build-2', 'ws1'])
    assert.equal(hostList('').size, 0)
  })
  it('matches a host by its ID or by its name, not by a part of either', () => {
    const off = hostList('admin-01')
    assert.equal(isHostOff(off, ADMIN), true)
    assert.equal(isHostOff(hostList(ADMIN.host), ADMIN), true)
    assert.equal(isHostOff(hostList('admin'), ADMIN), false)
    assert.equal(isHostOff(new Set(), ADMIN), false)
  })
  it('lets the driver act on a host only when the list names it', () => {
    assert.equal(actsOnHost(undefined, [ADMIN.host, ADMIN.label]), false)
    assert.equal(actsOnHost(hostList('other'), [ADMIN.host, ADMIN.label]), false)
    assert.equal(actsOnHost(hostList('admin-01'), [ADMIN.host, ADMIN.label]), true)
    assert.equal(actsOnHost(hostList('anything'), undefined), true, 'this machine is no host')
  })
  it('gives no host names for a local session', () => {
    assert.equal(hostNamesOf({ host: 'local' }), undefined)
    assert.deepEqual(hostNamesOf({ host: 'd1', hostLabel: 'admin-01' }), ['d1', 'admin-01'])
    assert.deepEqual(hostNamesOf({ host: 'd1' }), ['d1'])
  })
})

describe('readPairedHosts', () => {
  it('lists the paired environments and leaves this machine out', async () => {
    assert.deepEqual(await readPairedHosts(cliWith({ 'environment list': ENVIRONMENTS })), { ok: true, hosts: [ADMIN], skipped: 0 })
  })
  it('is not ok when the list cannot be read', async () => {
    const got = await readPairedHosts(cliWith({ 'environment list': new Error('down') }))
    assert.ok(!got.ok && got.reason.length > 0)
  })
  it('reads a name the way the settings are read, so a name with a space at its end can be named', async () => {
    const got = await readPairedHosts(cliWith({ 'environment list': { environments: [{ id: 'e1', name: 'admin-01 ' }, { id: 'e3', name: '   ' }] } }))
    assert.ok(got.ok)
    assert.equal(got.hosts[0].label, 'admin-01')
    assert.equal(isHostOff(hostList('admin-01'), got.hosts[0]), true)
    assert.equal(got.hosts[1].label, 'e3', 'a blank name is no name')
  })
  it('keeps the name as the owner sees it, so that a setting can name it', async () => {
    const got = await readPairedHosts(cliWith({ 'environment list': { environments: [{ id: 'e1', name: 'Mac (work)' }, { id: 'e2', name: 'Büro' }] } }))
    assert.ok(got.ok)
    assert.deepEqual(got.hosts.map((h) => h.label), ['Mac (work)', 'Büro'])
    assert.equal(isHostOff(hostList('Mac (work)'), got.hosts[0]), true)
  })
  it('leaves out an environment with no usable name or ID and says so', async () => {
    const got = await readPairedHosts(cliWith({ 'environment list': { environments: [{ id: 'bad id!', name: 'x y' }, ENVIRONMENTS.environments[0]] } }))
    assert.ok(got.ok)
    assert.deepEqual(got.hosts, [ADMIN])
    assert.equal(got.skipped, 1)
  })
})

describe('readHostListing', () => {
  const SCOPE = { hostIds: ['local'], omittedHostIds: [] }
  const good = { 'agent list': { agents: [AGENT], truncated: false, hostScope: SCOPE }, 'terminal list': { terminals: [TERMINAL], truncated: false, hostScope: SCOPE } }
  it('asks the host by its ID and marks every row with the host, not with the "local" the host calls itself', async () => {
    const calls: string[][] = []
    const got = await readHostListing(cliWith(good, calls), ADMIN)
    assert.ok(got.ok)
    assert.equal((got.agents[0] as { hostId: string }).hostId, ADMIN.host)
    assert.equal((got.terminals[0] as { hostId: string }).hostId, ADMIN.host)
    assert.ok(calls.every((c) => c[c.indexOf('--environment') + 1] === ADMIN.host))
  })
  const bad: Array<[string, Record<string, unknown>]> = [
    ['a failed agent list', { 'agent list': new Error('tunnel down') }],
    ['a failed terminal list', { 'terminal list': new Error('tunnel down') }],
    ['a truncated agent list', { 'agent list': { agents: [AGENT], truncated: true, hostScope: SCOPE } }],
    ['a truncated terminal list', { 'terminal list': { terminals: [TERMINAL], truncated: true, hostScope: SCOPE } }],
    ['an agent list that omits the host itself', { 'agent list': { agents: [AGENT], truncated: false, hostScope: { hostIds: [], omittedHostIds: ['local'] } } }],
    ['a terminal list that omits a host by its ID', { 'terminal list': { terminals: [TERMINAL], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: [ADMIN.host] } } }],
    ['a terminal list that omits a host by its name', { 'terminal list': { terminals: [TERMINAL], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: ['admin-01'] } } }],
    ['a scope that omits the host by its name as listed, with a space at its end', { 'agent list': { agents: [AGENT], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: ['admin-01 '] } } }],
    ['a scope that omits the host by its runtime', { 'terminal list': { terminals: [TERMINAL], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: ['runtime:11bf0a0f'] } } }],
    ['an agent list without the hosts it covers', { 'agent list': { agents: [AGENT], truncated: false } }],
    ['a scope that does not list the host own sessions', { 'agent list': { agents: [AGENT], truncated: false, hostScope: { hostIds: ['runtime:other'], omittedHostIds: [] } } }]
  ]
  for (const [name, change] of bad) {
    it(`is not ok for ${name}, so nothing of the host is judged or sent to`, async () => {
      const got = await readHostListing(cliWith({ ...good, ...change }), ADMIN)
      assert.ok(!got.ok && got.reason.includes('admin-01'))
    })
  }
  it('accepts a scope that omits only the hosts that server has paired itself', async () => {
    const got = await readHostListing(cliWith({ ...good, 'agent list': { agents: [AGENT], truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: ['runtime:other'] } } }), ADMIN)
    assert.ok(got.ok)
  })
  it('does not take a row of another host for the host own', async () => {
    const got = await readHostListing(cliWith({ ...good, 'agent list': { agents: [AGENT, { ...AGENT, orcaSessionId: 'z', hostId: 'runtime:other' }], truncated: false, hostScope: SCOPE } }), ADMIN)
    assert.ok(got.ok)
    assert.equal(got.agents.length, 1)
  })

  it('counts a switched-off host as unread, so its idle times are kept', async () => {
    const got = await readHostWorlds(cliWith({ ...good, 'environment list': { environments: [{ id: 'e1', name: 'admin-01', runtimeId: 'r1' }] } }), new Set(['admin-01']))
    assert.deepEqual(got.worlds, [])
    assert.deepEqual(got.unread.hosts, ['e1'])
  })

  const WITH_PS = (ps: unknown) => ({ ...good, 'environment list': ENVIRONMENTS, 'worktree ps': ps })
  it('leaves a host out whose permission prompts were read with a scope that omits it', async () => {
    const whole = await readHostWorlds(cliWith(WITH_PS({ worktrees: [], truncated: false, hostScope: SCOPE })), undefined)
    assert.equal(whole.worlds.length, 1)
    for (const hostScope of [{ hostIds: [], omittedHostIds: ['local'] }, undefined]) {
      const got = await readHostWorlds(cliWith(WITH_PS({ worktrees: [], truncated: false, ...(hostScope ? { hostScope } : {}) })), undefined)
      assert.deepEqual(got.worlds, [])
      assert.deepEqual(got.unread.hosts, [ADMIN.host])
    }
  })
  it('takes no permission wait from a worktree of a host the host itself paired (Orca puts hostId on the worktree, checked live 2027-01-02)', async () => {
    const ps = { worktrees: [{ hostId: 'runtime:other', agents: [{ address: TERMINAL.handle, agentWait: { source: 'prompt' } }] }], truncated: false, hostScope: SCOPE }
    const got = await readHostWorlds(cliWith(WITH_PS(ps)), undefined)
    assert.equal(got.worlds[0].waits.has(TERMINAL.handle), false)
    const own = { worktrees: [{ hostId: 'local', agents: [{ address: TERMINAL.handle, agentWait: { source: 'prompt' } }] }], truncated: false, hostScope: SCOPE }
    assert.equal((await readHostWorlds(cliWith(WITH_PS(own)), undefined)).worlds[0].waits.get(TERMINAL.handle), true)
  })
  it('takes no permission wait from a row of a host the host itself paired', async () => {
    const ps = { worktrees: [{ agents: [{ address: TERMINAL.handle, hostId: 'runtime:other', agentWait: { source: 'prompt' } }] }], truncated: false, hostScope: SCOPE }
    const got = await readHostWorlds(cliWith(WITH_PS(ps)), undefined)
    assert.equal(got.worlds[0].waits.has(TERMINAL.handle), false)
  })
})

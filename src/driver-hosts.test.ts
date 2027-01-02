import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { actsOnHost, hostList, hostNamesOf, isHostOff, readHostListing, readPairedHosts, type PairedHost } from './driver-hosts'
import type { CliRunner } from './supervisor-state'

/** What `orca environment list --json` gave on 2027-01-01, cut down to the fields read. */
const ENVIRONMENTS = {
  environments: [
    { id: 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b', name: 'admin-01', hostPlatform: 'linux', runtimeId: '11bf0a0f' },
    { id: 'local', name: 'local' }
  ]
}
const ADMIN: PairedHost = { host: 'd1bd0bf4-8c80-44cf-9a68-9c17d983a49b', label: 'admin-01' }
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
  const good = { 'agent list': { agents: [AGENT], truncated: false }, 'terminal list': { terminals: [TERMINAL], truncated: false } }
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
    ['a truncated agent list', { 'agent list': { agents: [AGENT], truncated: true } }],
    ['a truncated terminal list', { 'terminal list': { terminals: [TERMINAL], truncated: true } }]
  ]
  for (const [name, change] of bad) {
    it(`is not ok for ${name}, so nothing of the host is judged or sent to`, async () => {
      const got = await readHostListing(cliWith({ ...good, ...change }), ADMIN)
      assert.ok(!got.ok && got.reason.includes('admin-01'))
    })
  }
  it('does not take a row of another host for the host own', async () => {
    const got = await readHostListing(cliWith({ ...good, 'agent list': { agents: [AGENT, { ...AGENT, orcaSessionId: 'z', hostId: 'runtime:other' }], truncated: false } }), ADMIN)
    assert.ok(got.ok)
    assert.equal(got.agents.length, 1)
  })
})

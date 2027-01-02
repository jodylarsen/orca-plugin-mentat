import assert from 'node:assert/strict'
import { it } from 'node:test'
import { subagentsBySession } from './subagent-counts'

const session = { orcaSessionId: 's', paneKey: 't:p' }
const active = { id: 'c', kind: 'agent', membership: 'live', state: 'working' }
const row = { ...session, subagentObservation: 'live', subagents: [active, { ...active, id: 'second' }] }
const counts = (agents: unknown[], extra = {}) => subagentsBySession([session], { worktrees: [{ agents }], ...extra }).counts.get('s')

it('counts unique working children, preferring the current roster over the legacy copy', () => {
  assert.equal(counts([row]), 2)
  assert.equal(counts([{ ...row, subagents: [{ id: 'abc', state: 'running' }] }]), 1)
  assert.equal(counts([{ ...row, children: [] }]), 0)
  const children = [active, active, { ...active, id: 'cmd', kind: 'command' }, { ...active, id: 'ended', membership: 'settled' },
    ...['waiting', 'idle', 'blocked', 'done'].map(state => ({ ...active, id: state, state }))]
  assert.equal(counts([{ ...row, children }]), 1)
})

it('omits ambiguous, stale, malformed, truncated and mismatched rosters', () => {
  assert.equal(counts([row, row]), undefined)
  assert.equal(counts([row], { truncated: true }), undefined)
  for (const change of [{ paneKey: 'new' }, { orcaSessionId: 'another' }, { subagentObservation: 'unverifiable' },
    { subagentObservation: undefined }, { children: 'invalid' }]) {
    assert.equal(counts([{ ...row, ...change }]), undefined)
  }
  assert.equal(subagentsBySession([session, session], { worktrees: [{ agents: [row] }] }).counts.size, 0)
  assert.equal(subagentsBySession([session], null).counts.size, 0)
})

it('distinguishes ordinary sessions and verified zero from missing or malformed observations', () => {
  const read = (agents: unknown[]) => subagentsBySession([session], { worktrees: [{ agents }] })
  assert.equal(read([session]).incomplete, false)
  assert.equal(read([{ ...row, children: [] }]).incomplete, false)
  for (const agents of [[row, row], [{ ...row, paneKey: 'other' }], [{ ...row, subagentObservation: 'unverifiable' }]]) {
    assert.equal(read(agents).incomplete, true)
  }
  for (const bad of [null, { ...active, id: '' }, { ...active, state: 'unverifiable' }, { ...active, membership: undefined }]) {
    const result = read([{ ...row, children: [bad] }])
    assert.equal(result.incomplete, true)
    assert.equal(result.counts.has('s'), false)
  }
})

it('checks normalized parent states, legacy membership and nested lists for the listed sessions only', () => {
  const worktrees = [{ agents: [row] }]
  const parent = { ...session, state: 'running', mainAgentState: 'done' }
  assert.equal(subagentsBySession([parent], { worktrees: [{ agents: [session] }] }).incomplete, true)
  assert.equal(subagentsBySession([{ ...parent, mainAgentState: 'unknown' }], { worktrees }).incomplete, true)
  assert.equal(subagentsBySession([parent], { worktrees }).incomplete, false)
  assert.equal(subagentsBySession([], { worktrees }).incomplete, false)
  for (const tree of [null, { agents: 'invalid' }, { agents: [null] }]) {
    assert.equal(subagentsBySession([session], { worktrees: [tree] }).incomplete, true)
  }
  assert.equal(counts([{ ...row, subagents: [{ ...active, kind: 'command' }, { ...active, membership: 'settled' }] }]), 0)
})

it('keeps the aggregate when a working parent has no usable state or identifier', () => {
  const missingBoth = [{ state: 'working', mainAgentState: 'working' }]
  const advertised = { ...row, paneKey: undefined }
  assert.equal(subagentsBySession(missingBoth, { worktrees: [{ agents: [advertised] }] }).incomplete, true)
  assert.equal(subagentsBySession(missingBoth, { worktrees: [{ agents: [] }] }).incomplete, false)
  const unnamed = [{ state: 'working', paneKey: 't:l' }]
  assert.equal(subagentsBySession(unnamed, { worktrees: [{ agents: [advertised] }] }).incomplete, true)
  assert.equal(subagentsBySession(unnamed, { worktrees: [{ agents: [] }] }).incomplete, false)
  for (const mainAgentState of [undefined, null, '', 'unknown', 5]) {
    for (const children of [[], [active]]) {
      const parent = { ...session, state: 'working', mainAgentState }
      const report = { worktrees: [{ agents: [{ ...row, children }] }] }
      const result = subagentsBySession([parent], report)
      assert.equal(result.incomplete, true)
      assert.equal(result.counts.size, 0)
      assert.equal(subagentsBySession([{ ...parent, orcaSessionId: undefined }], report).incomplete, true)
    }
  }
})

it('counts agents for each host, this machine first whatever the order, with the rules of the whole', async () => {
  const { agentCounts, agentCountsByHost } = await import('./subagent-counts')
  const node = (id: string, host: string | undefined, state: string, extra = {}) => ({ id, kind: 'agent', host, state, ...extra })
  const nodes = [node('a', 'admin-01', 'done'), node('b', 'admin-01', 'done'), node('c', 'admin-01', 'waiting'), node('d', 'admin-01', 'working', { runningSubagents: 2 }), node('e', 'local', 'working'), node('f', undefined, 'error')]
  const rows = agentCountsByHost(nodes as never)
  assert.deepEqual(rows.map((r) => r.host), ['local', 'admin-01'])
  assert.deepEqual(rows[0], { host: 'local', totalAgents: 2, working: 1, waiting: 0, idle: 0, errors: 1, runningSubagents: 0 })
  assert.deepEqual(rows[1], { host: 'admin-01', totalAgents: 6, working: 3, waiting: 1, idle: 2, errors: 0, runningSubagents: 2 })
  const whole = agentCounts(nodes as never)
  assert.equal(rows.reduce((n, r) => n + r.totalAgents, 0), whole.totalAgents)
  assert.equal(rows.reduce((n, r) => n + r.working, 0), whole.working)
  assert.deepEqual(agentCountsByHost([]), [])
})

it('gives the summary per-host counts only when an agent of a paired host is listed', async () => {
  const { hostCountsForSummary } = await import('./subagent-counts')
  const node = (host: string | undefined) => ({ id: String(host), kind: 'agent', host, state: 'idle' }) as never
  assert.deepEqual(hostCountsForSummary([]), [])
  assert.deepEqual(hostCountsForSummary([node('local'), node(undefined)]), [])
  assert.deepEqual(hostCountsForSummary([node('admin-01')]).map((r) => r.host), ['admin-01'])
  assert.deepEqual(hostCountsForSummary([node('local'), node('admin-01')]).map((r) => r.host), ['local', 'admin-01'])
})

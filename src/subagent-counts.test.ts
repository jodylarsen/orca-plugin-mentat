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

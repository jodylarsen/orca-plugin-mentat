import assert from 'node:assert/strict'
import { it } from 'node:test'
import { subagentsBySession } from './subagent-counts'

const session = { orcaSessionId: 's', paneKey: 't:p' }
const active = { id: 'c', kind: 'agent', membership: 'live', state: 'working' }
const row = { ...session, subagentObservation: 'live', subagents: [active, { ...active, id: 'second' }] }
const counts = (agents: unknown[], extra = {}) => subagentsBySession([session], { worktrees: [{ agents }], ...extra }).get('s')

it('counts unique working children, preferring the current roster over the legacy copy', () => {
  assert.equal(counts([row]), 2)
  assert.equal(counts([{ ...row, subagents: [{ id: 'abc', state: 'running' }] }]), 1)
  assert.equal(counts([{ ...row, children: [] }]), undefined)
  const children = [active, active, null, { ...active, id: 'cmd', kind: 'command' }, { ...active, id: 'ended', membership: 'settled' },
    ...['waiting', 'idle', 'blocked', 'done', 'unverifiable'].map(state => ({ ...active, id: state, state }))]
  assert.equal(counts([{ ...row, children }]), 1)
})

it('omits ambiguous, stale, malformed, truncated and mismatched rosters', () => {
  assert.equal(counts([row, row]), undefined)
  assert.equal(counts([row], { truncated: true }), undefined)
  for (const change of [{ paneKey: 'new' }, { orcaSessionId: 'another' }, { subagentObservation: 'unverifiable' },
    { subagentObservation: undefined }, { children: 'invalid' }, { subagents: [null, {}, { state: 'working' }] }]) {
    assert.equal(counts([{ ...row, ...change }]), undefined)
  }
  assert.equal(subagentsBySession([session, session], { worktrees: [{ agents: [row] }] }).size, 0)
  assert.equal(subagentsBySession([session], null).size, 0)
})

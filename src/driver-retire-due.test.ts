import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { retireDueTarget, type RetireDueInput } from './driver-retire-due'
import type { DriverRecord } from './driver-types'
import { MIN, NOW, TIP, facts, git, holds, identity, session, settings } from './session-driver-fixtures'
import { initialRecord } from './session-driver'

const record = (over: Partial<DriverRecord> = {}): DriverRecord => ({
  ...initialRecord(identity, NOW - 100 * MIN),
  work: { key: 'w', exitAskedTip: TIP } as never,
  nudges: [{ at: NOW - 30 * MIN, rule: 'exit-routine', factsKey: 'k', result: 'sent' }],
  ...over
})
const input = (over: Partial<RetireDueInput> = {}): RetireDueInput => ({
  settings: { ...settings({ idleMinutes: 10 }), retireWhenDue: true },
  project: 'example',
  decision: { state: 'merged', rule: 'exit-routine' },
  record: record(),
  facts: { ...facts({ session: session({ statusSince: NOW - 30 * MIN }) }), git: git({ mergedIntoBase: true, aheadOfBase: 0 }) },
  now: NOW,
  ...over
})

describe('when the driver retires a worktree itself', () => {
  it('retires when cleanup was asked for this tip, the session is done and an idle window has passed', () => {
    assert.deepEqual(retireDueTarget(input()), { branch: 'fix-x', tip: TIP })
  })
  it('does not ask the facts for the draft: a pass never reads it, and the runner reads it live right before retiring', () => {
    const base = facts({ session: session({ statusSince: NOW - 30 * MIN, ownerDraft: null }) })
    assert.deepEqual(retireDueTarget(input({ facts: { ...base, git: git() } })), { branch: 'fix-x', tip: TIP })
  })
  it('does nothing while the setting is off, in observe mode and in a project it does not act in', () => {
    assert.equal(retireDueTarget(input({ settings: { ...settings(), retireWhenDue: false } })), null)
    assert.equal(retireDueTarget(input({ settings: { ...settings({ mode: 'observe' }), retireWhenDue: true } })), null)
    assert.equal(retireDueTarget(input({ project: 'other' })), null)
  })
  it('waits for the nudge: none sent, one for another tip, a failed one and one younger than the idle window', () => {
    assert.equal(retireDueTarget(input({ record: record({ nudges: [] }) })), null)
    assert.equal(retireDueTarget(input({ record: record({ work: { key: 'w', exitAskedTip: 'f'.repeat(40) } as never }) })), null)
    assert.equal(retireDueTarget(input({ record: record({ nudges: [{ at: NOW - 30 * MIN, rule: 'exit-routine', factsKey: 'k', result: 'failed' }] }) })), null)
    assert.equal(retireDueTarget(input({ record: record({ nudges: [{ at: NOW - 3 * MIN, rule: 'exit-routine', factsKey: 'k', result: 'sent' }] }) })), null)
    // An old nudge that went out does not stand for a newer one that was refused.
    const newer = [{ at: NOW - 30 * MIN, rule: 'exit-routine' as const, factsKey: 'k', result: 'sent' as const }, { at: NOW - 20 * MIN, rule: 'exit-routine' as const, factsKey: 'k', result: 'failed' as const }]
    assert.equal(retireDueTarget(input({ record: record({ nudges: newer }) })), null)
  })
  it('never retires a session that may still act or the owner may be using', () => {
    const base = facts({ session: session({ statusSince: NOW - 30 * MIN }) })
    for (const over of [
      { status: 'working' as const }, { status: 'idle' as const }, { present: false }, { permissionWait: null }, { permissionWait: true },
      { ownerDraft: true }, { siblingBusy: true }, { statusSince: NOW - 3 * MIN }
    ]) {
      assert.equal(retireDueTarget(input({ facts: { ...base, session: session({ statusSince: NOW - 30 * MIN, ...over }), git: git() } })), null, JSON.stringify(over))
    }
    assert.equal(retireDueTarget(input({ facts: { ...base, holds: holds({ ownerQuestionOpen: true }), git: git() } })), null)
    assert.equal(retireDueTarget(input({ facts: { ...base, holds: holds({ agentPaused: true }), git: git() } })), null)
    assert.equal(retireDueTarget(input({ facts: { ...base, holds: holds({ projectPaused: true }), git: git() } })), null)
  })
  it('needs work that is finished, a branch and a tip, and a tree that could be read', () => {
    assert.equal(retireDueTarget(input({ decision: { state: 'ci_pending', rule: 'wait' as never } })), null)
    assert.equal(retireDueTarget(input({ record: record({ work: null }) })), null)
    assert.equal(retireDueTarget(input({ facts: { ...facts(), git: null } })), null)
    assert.equal(retireDueTarget(input({ facts: { ...facts({ session: session({ statusSince: NOW - 30 * MIN }) }), git: git({ treeUnknown: 'a filter' }) } })), null)
  })
})

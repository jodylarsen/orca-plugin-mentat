import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_RETIREMENTS_PER_PASS, retireDue } from './driver-retire-step'
import { driverPaths, readJournalTail } from './driver-store'
import type { JournalEntry } from './driver-types'
import { MIN, NOW, TIP, facts, git, identity, session, settings } from './session-driver-fixtures'
import { initialRecord } from './session-driver'

function outcome(n: number) {
  const who = { ...identity, key: `local:s${n}`, sessionId: `s${n}` }
  return {
    target: { identity: who, entry: {} },
    decision: { state: 'merged', rule: 'exit-routine', factsKey: 'k' },
    facts: { ...facts({ session: session({ statusSince: NOW - 30 * MIN }) }), git: git() },
    record: { ...initialRecord(who, NOW - 100 * MIN), work: { key: 'w', exitAskedTip: TIP }, nudges: [{ at: NOW - 30 * MIN, rule: 'exit-routine', factsKey: 'k', result: 'sent' }] },
    recovered: false
  }
}
function world(count: number, over: { retireNow?: (...a: unknown[]) => Promise<string | null>; on?: boolean; mayAct?: () => string | null } = {}) {
  const calls: unknown[][] = []
  const paths = driverPaths(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-retire-')))
  const run = {
    now: NOW,
    changed: false,
    errors: [] as string[],
    outcomes: new Map(Array.from({ length: count }, (_, i) => [`k${i}`, outcome(i)])),
    deps: {
      now: () => NOW, settings: { ...settings({ idleMinutes: 10 }), retireWhenDue: over.on ?? true }, mayAct: over.mayAct ?? (() => null),
      retireNow: over.retireNow ?? (async (...a: unknown[]) => { calls.push(a); return null }),
      paths
    }
  }
  return { run, calls, journal: (): JournalEntry[] => readJournalTail(paths, 20) }
}

describe('the retirement step of a pass', () => {
  it('retires at most a few worktrees a pass, each with the branch and tip the driver judged', async () => {
    const { run, calls, journal: read } = world(5)
    await retireDue(run as never)
    const journal = read()
    assert.equal(calls.length, MAX_RETIREMENTS_PER_PASS)
    assert.deepEqual(calls[0].slice(1), ['fix-x', TIP])
    assert.equal(journal.length, MAX_RETIREMENTS_PER_PASS)
    assert.ok(journal.every((l) => l.event === 'retire' && l.result === 'done'))
  })
  it('does nothing with the setting off, or where the driver may not act, and tells what failed', async () => {
    const off = world(1, { on: false })
    await retireDue(off.run as never)
    assert.equal(off.calls.length, 0)
    const held = world(1, { mayAct: () => 'stopped' })
    await retireDue(held.run as never)
    assert.equal(held.calls.length, 0)
    const failing = world(1, { retireNow: async () => 'retirement held: dirty' })
    await retireDue(failing.run as never)
    const journal = failing.journal()
    assert.equal(journal[0].result, 'failed')
    assert.match(journal[0].detail ?? '', /dirty/)
  })
  it('never throws when the retirement does', async () => {
    const thrown = world(1, { retireNow: async () => { throw new Error('boom') } })
    await retireDue(thrown.run as never)
    const journal = thrown.journal()
    assert.match(journal[0].detail ?? '', /boom/)
  })
})


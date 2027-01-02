import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAX_RETIREMENTS_PER_PASS, retireDue } from './driver-retire-step'
import { driverPaths, readJournalTail, writeRecord } from './driver-store'
import type { JournalEntry } from './driver-types'
import { MIN, NOW, TIP, facts, git, identity, session, settings } from './session-driver-fixtures'
import { initialRecord } from './session-driver'

function outcome(n: number) {
  const who = { ...identity, key: `local:s${n}`, sessionId: `s${n}` }
  return {
    target: { identity: who, entry: {} },
    decision: { state: 'merged', rule: 'exit-routine', factsKey: 'k' },
    // A pass never reads the draft into its facts (it is read only when a message is due): null, as a real pass has it.
    facts: { ...facts({ session: session({ statusSince: NOW - 30 * MIN, ownerDraft: null }) }), git: git() },
    record: { ...initialRecord(who, NOW - 100 * MIN), work: { key: 'w', worktreePath: '/work/repo', branch: 'fix-x', base: 'main', project: 'example', criteria: [], exitAskedTip: TIP }, nudges: [{ at: NOW - 30 * MIN, rule: 'exit-routine', factsKey: 'k', result: 'sent' }] },
    recovered: false
  }
}
const dirs: string[] = []
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })
function world(count: number, over: { retireNow?: (...a: unknown[]) => Promise<string | null>; on?: boolean; mayAct?: () => string | null; cli?: (args: string[]) => Promise<unknown>; kind?: 'terminal' | 'chat' } = {}) {
  const calls: unknown[][] = []
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-retire-'))
  dirs.push(dir)
  const paths = driverPaths(dir)
  const run = {
    now: NOW,
    changed: false,
    errors: [] as string[],
    outcomes: new Map(Array.from({ length: count }, (_, i) => [`k${i}`, outcome(i)])),
    deps: {
      now: () => NOW, settings: { ...settings({ idleMinutes: 10 }), retireWhenDue: over.on ?? true }, settingsNow: () => ({ retireWhenDue: over.on ?? true }), mayAct: over.mayAct ?? (() => null),
      retireNow: over.retireNow ?? (async (...a: unknown[]) => { calls.push(a); return null }),
      cli: over.cli ?? (async () => ({ terminal: { source: 'screen' } })),
      paths, memory: { retireTried: new Map() }
    }
  }
  if (over.kind) for (const o of run.outcomes.values()) (o.target.identity as { kind: string }).kind = over.kind
  for (const o of run.outcomes.values()) writeRecord(paths, o.record as never, 0)
  return { run, calls, journal: (): JournalEntry[] => readJournalTail(paths, 20) }
}

describe('the retirement step of a pass', () => {
  it('retires at most a few worktrees a pass, each with the branch and tip the driver judged', async () => {
    const { run, calls, journal: read } = world(5)
    await retireDue(run as never)
    const journal = read()
    assert.equal(calls.length, MAX_RETIREMENTS_PER_PASS)
    assert.equal((calls[0][3] as () => boolean)(), true)
    assert.deepEqual(calls[0].slice(1, 3), ['fix-x', TIP])
    assert.equal(journal.length, MAX_RETIREMENTS_PER_PASS)
    assert.ok(journal.every((l) => l.event === 'retire' && l.result === 'done'))
  })
  it('retires a done terminal session although the pass never read its draft, once the draft is read and empty', async () => {
    const reads: string[][] = []
    const { run, calls } = world(1, { cli: async (args) => { reads.push(args); return { terminal: { source: 'screen' } } } })
    await retireDue(run as never)
    assert.equal(calls.length, 1)
    assert.equal(reads.length, 1)
    assert.ok(reads[0].includes('--screen'))
  })
  it('leaves a session alone whose draft has text or could not be read, and tries it again next pass', async () => {
    for (const cli of [async () => ({ terminal: { source: 'screen', draft: 'half a sentence' } }), async () => ({ terminal: { source: 'raw' } }), async (): Promise<unknown> => { throw new Error('no answer') }]) {
      const { run, calls, journal: read } = world(1, { cli })
      await retireDue(run as never)
      assert.equal(calls.length, 0)
      assert.equal(read().length, 0, 'nothing was tried, so nothing is journaled')
      assert.equal(run.deps.memory.retireTried.size, 0)
    }
  })
  it('reads no draft of a chat, which has none', async () => {
    let reads = 0
    const { run, calls } = world(1, { kind: 'chat', cli: async () => { reads++; return {} } })
    await retireDue(run as never)
    assert.equal(calls.length, 1)
    assert.equal(reads, 0)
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
  it('does not try the same tip again within an hour after it failed, and lets the others go first', async () => {
    const failing = world(4, { retireNow: async (...a: unknown[]) => { failing.calls.push(a); return String((a[0] as { key: string }).key) === 'local:s0' ? 'retirement held: dirty' : null } })
    await retireDue(failing.run as never)
    assert.deepEqual(failing.calls.map((c) => (c[0] as { key: string }).key), ['local:s0', 'local:s1', 'local:s2'])
    await retireDue(failing.run as never)
    // s0 waits; s3 was never tried and s1, s2 are done (retired: forgotten), so they are tried again with s3 after s0 is skipped.
    assert.ok(!failing.calls.slice(3).some((c) => (c[0] as { key: string }).key === 'local:s0'))
    assert.ok(failing.calls.slice(3).some((c) => (c[0] as { key: string }).key === 'local:s3'))
  })
  it('counts, journals and waits for nothing when another retirement run was busy', async () => {
    const busy = world(2, { retireNow: async () => 'another retirement run is in progress' })
    await retireDue(busy.run as never)
    assert.equal(busy.journal().length, 0)
    assert.equal(busy.run.deps.memory.retireTried.size, 0)
  })
  it('leaves a session alone whose cleanup was asked again in this very pass', async () => {
    const { run, calls } = world(1)
    const o = [...run.outcomes.values()][0]
    // The stored record is the one the pass wrote after it sent the message.
    writeRecord(run.deps.paths, { ...o.record, rev: 1, nudges: [{ at: NOW, rule: 'exit-routine', factsKey: 'k', result: 'sent' }] } as never, 1)
    await retireDue(run as never)
    assert.equal(calls.length, 0)
  })
  it('never throws when the retirement does', async () => {
    const thrown = world(1, { retireNow: async () => { throw new Error('boom') } })
    await retireDue(thrown.run as never)
    const journal = thrown.journal()
    assert.match(journal[0].detail ?? '', /boom/)
  })
})


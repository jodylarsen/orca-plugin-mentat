import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createDeliveryLedger, deliveriesFile } from './driver-deliveries'
import { appendJournal, driverPaths } from './driver-store'

const NOW = 1_800_000_000_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-deliveries-'))
  dirs.push(dir)
  const paths = driverPaths(dir)
  const clock = { now: NOW }
  return { paths, clock, ledger: createDeliveryLedger(paths, () => clock.now) }
}

describe('the delivery ledger', () => {
  it('counts what was sent and what may have been, once each, and not what was refused', () => {
    const { ledger } = setup()
    for (const id of ['a', 'b', 'c']) ledger.note({ id, at: NOW, result: 'unknown' })
    ledger.settle('a', 'sent')
    ledger.settle('b', 'failed')
    ledger.note({ id: 'c', at: NOW, result: 'unknown' })
    assert.deepEqual(ledger.times(), [NOW, NOW])
  })

  it('is one for every process, and keeps a day', () => {
    const { paths, clock, ledger } = setup()
    const other = createDeliveryLedger(paths, () => clock.now)
    ledger.note({ id: 'a', at: NOW, result: 'sent' })
    other.note({ id: 'b', at: NOW + HOUR, result: 'sent' })
    assert.deepEqual(ledger.times(), [NOW, NOW + HOUR])
    clock.now = NOW + 24 * HOUR
    ledger.note({ id: 'c', at: clock.now, result: 'sent' })
    assert.deepEqual(other.times(), [NOW + HOUR, clock.now])
  })

  it('begins with what the journal says', () => {
    const { paths, ledger } = setup()
    const line = { key: 'local:x', to: 'needs_commit', rule: 'commit', event: 'nudge', mode: 'act', at: NOW - MINUTE } as const
    appendJournal(paths, [{ ...line, result: 'done' }, { ...line, result: 'unknown' }, { ...line, result: 'would' }, { ...line, result: 'failed' }])
    assert.equal(ledger.times().length, 2)
    ledger.note({ id: 'a', at: NOW, result: 'sent' })
    assert.equal(ledger.times().length, 3)
  })

  it('counts as full for an hour when its file is damaged', () => {
    for (const text of ['{', '[]', '{"schema":1,"deliveries":[{"at":"x"}]}', '']) {
      const { paths, clock, ledger } = setup()
      fs.mkdirSync(paths.dir, { recursive: true })
      fs.writeFileSync(deliveriesFile(paths), text)
      assert.throws(() => ledger.times(), /damaged/)
      assert.ok(ledger.times().filter((at) => clock.now - at < HOUR).length >= 12, text)
      assert.ok(fs.readdirSync(paths.dir).some((f) => f.includes('.corrupt-')))
      clock.now += HOUR
      assert.equal(ledger.times().filter((at) => clock.now - at < HOUR).length, 0)
    }
  })

  it('puts a damaged file aside also when another program holds it for a moment', (t) => {
    const { paths, ledger } = setup()
    fs.mkdirSync(paths.dir, { recursive: true })
    fs.writeFileSync(deliveriesFile(paths), '{')
    const rename = fs.renameSync
    let refused = 0
    t.mock.method(fs, 'renameSync', (from: string, to: string) => {
      if (to.includes('.corrupt-') && refused++ < 2) throw Object.assign(new Error('busy'), { code: 'EPERM' })
      rename(from, to)
    })
    assert.throws(() => ledger.times(), /damaged/)
    assert.equal(refused, 3)
    assert.ok(ledger.times().length >= 12)
  })

  it('throws when it cannot be read at all', () => {
    const { paths, ledger } = setup()
    fs.mkdirSync(deliveriesFile(paths), { recursive: true })
    assert.throws(() => ledger.times())
    assert.throws(() => ledger.note({ id: 'a', at: NOW, result: 'unknown' }))
  })
})

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { acquireDriverLock, type DriverLock, type LockDeps } from './driver-lock'

const NOW = 1_000_000
const STALE_MS = 1000

let root = ''
let lockPath = ''

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-lock-'))
  lockPath = path.join(root, 'driver', 'driver.lock')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

let tokens = 0
function deps(extra: Partial<LockDeps> = {}): Partial<LockDeps> {
  return { now: () => NOW, pid: 100, isAlive: () => true, token: () => `t${++tokens}`, ...extra }
}

function acquired(extra: Partial<LockDeps> = {}): DriverLock {
  const result = acquireDriverLock(lockPath, STALE_MS, deps(extra))
  assert.ok(result.ok, 'expected to acquire the lock')
  return result.lock
}

function onDisk(): { pid: number; token: string; refreshedAt: number } {
  return JSON.parse(fs.readFileSync(lockPath, 'utf8'))
}

function putLock(text: string, mtime = NOW): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  fs.writeFileSync(lockPath, text)
  fs.utimesSync(lockPath, mtime / 1000, mtime / 1000)
}

function ownerText(token: string, refreshedAt = NOW): string {
  return JSON.stringify({ pid: 7, startedAt: refreshedAt, refreshedAt, token })
}

describe('acquireDriverLock', () => {
  it('writes the owner', () => {
    const lock = acquired()
    assert.equal(onDisk().token, lock.owner.token)
    assert.equal(onDisk().pid, 100)
  })

  it('refuses a second acquire and names the holder, even for the same pid', () => {
    const lock = acquired()
    const second = acquireDriverLock(lockPath, STALE_MS, deps())
    assert.ok(!second.ok)
    assert.deepEqual(second.holder, lock.owner)
    assert.ok(second.reason)
  })

  it('can be taken again after release', () => {
    acquired().release()
    assert.equal(fs.existsSync(lockPath), false)
    acquired()
  })

  it('replaces the lock of a dead process and leaves no stale file', () => {
    acquired()
    const next = acquired({ pid: 200, isAlive: () => false })
    assert.equal(onDisk().token, next.owner.token)
    assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), ['driver.lock'])
  })

  it('replaces a lock that was not refreshed in time, but not one exactly at the limit', () => {
    acquired()
    assert.equal(acquireDriverLock(lockPath, STALE_MS, deps({ now: () => NOW + STALE_MS })).ok, false)
    acquired({ now: () => NOW + STALE_MS + 1 })
  })

  for (const text of ['', '{', JSON.stringify({ pid: 0, startedAt: NOW, refreshedAt: NOW })]) {
    it(`leaves a fresh unusable file ${JSON.stringify(text)} alone and replaces an old one`, () => {
      putLock(text)
      const fresh = acquireDriverLock(lockPath, STALE_MS, deps())
      assert.ok(!fresh.ok && fresh.holder === null)
      putLock(text, NOW - STALE_MS - 1000)
      acquired()
    })
  }

  it('takes a lock refreshed far in the future even though its process exists', () => {
    putLock(ownerText('future', 9e15))
    acquired()
  })

  it('keeps a live lock refreshed slightly in the future', () => {
    putLock(ownerText('ahead', NOW + STALE_MS))
    assert.equal(acquireDriverLock(lockPath, STALE_MS, deps()).ok, false)
  })

  for (const [name, times] of [
    ['an infinite refreshedAt', '"startedAt":1,"refreshedAt":1e999'],
    ['an infinite startedAt', `"startedAt":1e999,"refreshedAt":${NOW}`],
    ['a textual refreshedAt', '"startedAt":1,"refreshedAt":"now"'],
    ['no times', '"other":1']
  ]) {
    it(`takes a lock with ${name}`, () => {
      putLock(`{"pid":1,"token":"odd",${times}}`)
      acquired()
    })
  }

  it('takes an old unusable file stamped far in the future', () => {
    putLock('', NOW + STALE_MS + 60_000)
    acquired()
  })

  it('puts back a lock that changed between judging it stale and renaming it', () => {
    putLock(ownerText('dead'))
    const result = acquireDriverLock(
      lockPath,
      STALE_MS,
      deps({
        isAlive: () => {
          putLock(ownerText('winner'))
          return false
        }
      })
    )
    assert.equal(result.ok, false)
    assert.equal(onDisk().token, 'winner')
    assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), ['driver.lock'])
  })

  it('refuses when the path cannot be a lock file', () => {
    fs.mkdirSync(lockPath, { recursive: true })
    const result = acquireDriverLock(lockPath, STALE_MS, deps())
    assert.ok(!result.ok && result.reason)
  })

  it('works with the default dependencies', () => {
    const first = acquireDriverLock(lockPath, 60_000)
    assert.ok(first.ok)
    assert.equal(first.lock.owner.pid, process.pid)
    assert.equal(acquireDriverLock(lockPath, 60_000).ok, false)
    first.lock.release()
  })
})

describe('DriverLock', () => {
  it('refresh rewrites refreshedAt', () => {
    let now = NOW
    const lock = acquired({ now: () => now })
    now = NOW + 500
    assert.equal(lock.refresh(), true)
    assert.equal(onDisk().refreshedAt, NOW + 500)
    assert.equal(lock.owner.refreshedAt, NOW + 500)
  })

  it('after a takeover, refresh is false and release keeps the new owner', () => {
    const old = acquired()
    const next = acquired({ now: () => NOW + STALE_MS + 1 })
    assert.equal(old.refresh(), false)
    old.release()
    assert.equal(onDisk().token, next.owner.token)
  })

  it('release without a refresh also keeps the new owner', () => {
    const old = acquired()
    const next = acquired({ isAlive: () => false })
    old.release()
    assert.equal(onDisk().token, next.owner.token)
  })

  it('refresh is false when the file is gone, and does not recreate it', () => {
    const lock = acquired()
    fs.rmSync(lockPath)
    assert.equal(lock.refresh(), false)
    assert.equal(fs.existsSync(lockPath), false)
  })

  it('release is safe to call twice and ends the hold', () => {
    const lock = acquired()
    lock.release()
    assert.doesNotThrow(() => lock.release())
    assert.equal(lock.refresh(), false)
  })
})

describe('who may read the lock', { skip: process.platform === 'win32' && 'Windows has no such modes' }, () => {
  const modes = (): number[] => [path.dirname(lockPath), lockPath].map((p) => fs.statSync(p).mode & 0o777)
  for (const found of ['new', 'open to others'] as const) {
    it(`is the owner alone, with a folder that is ${found}`, () => {
      if (found !== 'new') {
        fs.mkdirSync(path.dirname(lockPath))
        fs.chmodSync(path.dirname(lockPath), 0o755)
      }
      const lock = acquired()
      assert.deepEqual(modes(), [0o700, 0o600])
      assert.ok(lock.refresh())
      assert.deepEqual(modes(), [0o700, 0o600])
    })
  }
  it('is the owner alone after a stale lock was replaced', () => {
    putLock(ownerText('old', 1), 1)
    fs.chmodSync(lockPath, 0o644)
    acquired()
    assert.deepEqual(modes(), [0o700, 0o600])
  })
})

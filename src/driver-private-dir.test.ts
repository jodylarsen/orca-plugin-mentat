/** Whether a folder of the driver is its owner's alone (docs/session-driver.md section 6). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ensurePrivateDir, type DirCalls } from './driver-private-dir'

const ME = 1000
/** A folder of this mode; `chmod` works, does nothing, or throws. */
function folder(mode: number, over: Partial<DirCalls> & { chmods?: 'work' | 'do nothing' | 'fail'; owner?: number } = {}): { calls: DirCalls; mode: () => number } {
  const { chmods = 'work', owner = ME, ...rest } = over
  let now = mode
  const chmod = (_dir: string, wanted: number): void => {
    if (chmods === 'fail') throw new Error('EPERM: operation not permitted')
    if (chmods === 'work') now = wanted
  }
  return { calls: { platform: 'linux', uid: ME, mkdir: () => {}, stat: () => ({ mode: 0o40000 | now, uid: owner }), chmod, ...rest }, mode: () => now }
}

describe('ensurePrivateDir', () => {
  const rows: Array<[name: string, given: ReturnType<typeof folder>, unsafe: boolean, problem: RegExp | null]> = [
    ['is the owner\'s alone', folder(0o700), false, null],
    ['was open and could be closed', folder(0o777), false, null],
    ['stays readable, the change refused', folder(0o755, { chmods: 'fail' }), false, /can be read by other users .*EPERM/],
    ['stays writable by others, the change refused', folder(0o707, { chmods: 'fail' }), true, /can be changed by other users .*EPERM/],
    ['stays writable by the group, the change without effect', folder(0o770, { chmods: 'do nothing' }), true, /can be changed by other users .*keeps the mode/],
    ['belongs to another user, whatever its mode', folder(0o700, { owner: 0 }), true, /belongs to another user of this machine \(0\)/],
    ['is on Windows, where modes say nothing', folder(0o777, { platform: 'win32', uid: undefined, chmods: 'fail' }), false, null]
  ]
  for (const [name, { calls }, unsafe, problem] of rows) {
    it(`tells of a folder that ${name}`, () => {
      const got = ensurePrivateDir('/state/driver', calls)
      assert.equal(got.unsafe, unsafe)
      if (problem) assert.match(got.problem ?? '', problem)
      else assert.equal(got.problem, null)
    })
  }

  it('says that it closed a folder others could write to, and only then', () => {
    const closed = (given: ReturnType<typeof folder>): boolean => ensurePrivateDir('/state/driver', given.calls).closed === true
    assert.deepEqual([0o777, 0o770, 0o755, 0o700].map((mode) => closed(folder(mode))), [true, true, false, false])
    assert.equal(closed(folder(0o777, { chmods: 'fail' })), false)
    const twice = folder(0o777)
    assert.deepEqual([closed(twice), closed(twice)], [true, false])
  })

  it('does not change the mode of another user\'s folder', () => {
    const given = folder(0o755, { owner: 0 })
    ensurePrivateDir('/state/driver', given.calls)
    assert.equal(given.mode(), 0o755)
  })

  it('throws when the folder cannot be made', () => {
    const mkdir = (): never => {
      throw new Error('EACCES')
    }
    assert.throws(() => ensurePrivateDir('/state/driver', { ...folder(0o700).calls, mkdir }), /EACCES/)
  })
})

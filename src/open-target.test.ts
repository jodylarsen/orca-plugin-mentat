import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { resolveThroughLinks } from './open-target'

const tempDirs: string[] = []
function tempRoot(): string {
  // realpath: the temp folder itself may sit behind a link (macOS), and results are real paths.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-links-')))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try {
      fs.chmodSync(path.join(dir, 'locked'), 0o700)
    } catch {
      // nothing was locked
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

/** A link, or a skipped test when the platform will not create one. */
function link(t: { skip: (why: string) => void }, target: string, at: string, type?: 'dir'): boolean {
  try {
    fs.symlinkSync(target, at, type)
    return true
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    t.skip('symlink creation is not permitted here')
    return false
  }
}

describe('resolveThroughLinks', () => {
  it('returns the real path of an existing folder', () => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'a'))
    assert.deepEqual(resolveThroughLinks(path.join(root, 'a')), { real: path.join(root, 'a') })
  })

  it('puts the names that do not exist yet back after the nearest existing ancestor', () => {
    const root = tempRoot()
    assert.deepEqual(resolveThroughLinks(path.join(root, 'x', 'y', 'z')), { real: path.join(root, 'x', 'y', 'z') })
  })

  it('follows a link in the existing part', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'real'))
    if (!link(t, path.join(root, 'real'), path.join(root, 'l'), 'dir')) return
    assert.deepEqual(resolveThroughLinks(path.join(root, 'l', 'new', 'dir')), { real: path.join(root, 'real', 'new', 'dir') })
  })

  it('follows a dangling link to where it would lead', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'secret'))
    if (!link(t, path.join(root, 'secret', 'future'), path.join(root, 'dangling'))) return
    assert.deepEqual(resolveThroughLinks(path.join(root, 'dangling')), { real: path.join(root, 'secret', 'future') })
    assert.deepEqual(resolveThroughLinks(path.join(root, 'dangling', 'more')), { real: path.join(root, 'secret', 'future', 'more') })
  })

  it('follows a relative dangling link from the folder that holds it', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'sub'))
    fs.mkdirSync(path.join(root, 'secret'))
    if (!link(t, path.join('..', 'secret', 'future'), path.join(root, 'sub', 'dangling'))) return
    assert.deepEqual(resolveThroughLinks(path.join(root, 'sub', 'dangling')), { real: path.join(root, 'secret', 'future') })
  })

  it('applies .. in a relative dangling target to the real folder that holds the link', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'dir', 'keys'), { recursive: true })
    fs.mkdirSync(path.join(root, 'p'))
    if (!link(t, path.join(root, 'dir', 'keys'), path.join(root, 'p', 'L'), 'dir')) return
    link(t, path.join('..', 'future'), path.join(root, 'dir', 'keys', 'd'))
    // d is reached as p/L/d, but p/L is dir/keys, so ../future is dir/future and not p/future.
    assert.deepEqual(resolveThroughLinks(path.join(root, 'p', 'L', 'd')), { real: path.join(root, 'dir', 'future') })
  })

  it('follows a chain of dangling links', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'secret'))
    if (!link(t, path.join(root, 'secret', 'future'), path.join(root, 'two'))) return
    link(t, path.join(root, 'two'), path.join(root, 'one'))
    assert.deepEqual(resolveThroughLinks(path.join(root, 'one')), { real: path.join(root, 'secret', 'future') })
  })

  it('reports a link loop as unresolvable', (t) => {
    const root = tempRoot()
    if (!link(t, path.join(root, 'b'), path.join(root, 'a'))) return
    link(t, path.join(root, 'a'), path.join(root, 'b'))
    for (const p of [path.join(root, 'a'), path.join(root, 'a', 'below')]) {
      const res = resolveThroughLinks(p)
      assert.ok('unresolvable' in res, p)
      assert.match(res.unresolvable, /ELOOP|link/, p)
    }
  })

  it('calls a chain of 50 links unresolvable (the file system or the depth cap stops it)', (t) => {
    const root = tempRoot()
    // l0 -> l1 -> ... -> l50 -> (missing): longer than the cap, and never a loop.
    for (let i = 0; i < 50; i++) if (!link(t, path.join(root, `l${i + 1}`), path.join(root, `l${i}`))) return
    link(t, path.join(root, 'nowhere', 'far'), path.join(root, 'l50'))
    const res = resolveThroughLinks(path.join(root, 'l0'))
    assert.ok('unresolvable' in res)
    assert.match((res as { unresolvable: string }).unresolvable, /too many links|ELOOP/)
  })

  it('reports a folder it may not look into as unresolvable, not as missing', (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('permissions are not enforced here')
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'locked', 'inner'), { recursive: true })
    fs.chmodSync(path.join(root, 'locked'), 0o000)
    const res = resolveThroughLinks(path.join(root, 'locked', 'inner', 'x'))
    assert.ok('unresolvable' in res)
    assert.match((res as { unresolvable: string }).unresolvable, /EACCES/)
  })

  it('lets a file in the way stand for a folder that cannot exist', () => {
    const root = tempRoot()
    fs.writeFileSync(path.join(root, 'file'), 'x')
    assert.deepEqual(resolveThroughLinks(path.join(root, 'file', 'below')), { real: path.join(root, 'file', 'below') })
  })

  it('judges a path with .. as the normalised path, as the plugin will use it', (t) => {
    const root = tempRoot()
    fs.mkdirSync(path.join(root, 'real'))
    if (!link(t, path.join(root, 'real'), path.join(root, 'l'), 'dir')) return
    assert.deepEqual(resolveThroughLinks(path.join(root, 'l', 'missing', '..', 'made')), { real: path.join(root, 'real', 'made') })
  })
})

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { moveProblem, moveToQueue } from './worktree-review-move'

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'review-move-'))
function tree(): { root: string; queue: string; admin: string } {
  const base = tmp()
  const root = path.join(base, 'wt')
  fs.mkdirSync(path.join(root, 'out', 'deep'), { recursive: true })
  fs.mkdirSync(path.join(root, '.git'))
  fs.writeFileSync(path.join(root, 'notes.md'), 'n')
  fs.writeFileSync(path.join(root, 'out', 'a.json'), 'a')
  fs.writeFileSync(path.join(root, 'out', 'deep', 'b.json'), 'b')
  fs.writeFileSync(path.join(root, 'cache.bin'), 'c')
  const queue = path.join(base, 'queue')
  fs.mkdirSync(queue, { mode: 0o700 })
  const admin = path.join(base, 'admin')
  fs.mkdirSync(admin)
  return { root, queue, admin }
}
const opts = (t: { root: string; queue: string; admin: string }, entries: string[]) => ({ root: t.root, queueRoot: t.queue, repo: 'ocuio', name: 'review-1', entries, note: 'test', adminDir: t.admin })

describe('moveToQueue', () => {
  it('moves files and folders into a new owner-only folder with a manifest', () => {
    const t = tree()
    const r = moveToQueue(opts(t, ['notes.md', 'out/', 'cache.bin']))
    assert.equal(r.moved, 3)
    assert.equal(r.queueDir, path.join(t.queue, 'ocuio-review-1'))
    assert.equal(fs.readFileSync(path.join(r.queueDir, 'files', 'out', 'deep', 'b.json'), 'utf8'), 'b')
    assert.equal(fs.statSync(r.queueDir).mode & 0o077, 0)
    assert.equal(fs.statSync(path.join(r.queueDir, 'manifest.json')).mode & 0o077, 0)
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), false)
    assert.equal(fs.existsSync(path.join(t.root, 'out')), false)
    assert.equal(fs.existsSync(path.join(t.root, '.git')), true)
  })

  it('never overwrites: an existing queue folder is left alone and a numbered one is made', () => {
    const t = tree()
    fs.mkdirSync(path.join(t.queue, 'ocuio-review-1'))
    fs.writeFileSync(path.join(t.queue, 'ocuio-review-1', 'keep'), 'k')
    const r = moveToQueue(opts(t, ['notes.md']))
    assert.equal(path.basename(r.queueDir), 'ocuio-review-1-2')
    assert.equal(fs.readFileSync(path.join(t.queue, 'ocuio-review-1', 'keep'), 'utf8'), 'k')
  })

  it('moves a folder once when an ignored file inside it is listed too', () => {
    const t = tree()
    fs.writeFileSync(path.join(t.root, 'out', 'debug.log'), 'l')
    const r = moveToQueue(opts(t, ['out/', 'out/debug.log']))
    assert.equal(r.moved, 1)
    assert.equal(fs.readFileSync(path.join(r.queueDir, 'files', 'out', 'debug.log'), 'utf8'), 'l')
    assert.equal(JSON.parse(fs.readFileSync(path.join(r.queueDir, 'manifest.json'), 'utf8')).complete, true)
  })

  it('puts back what it moved when a later move fails, and leaves no queue folder', () => {
    const t = tree()
    // the second entry cannot be moved because its place in the queue is taken after the first moved
    const real = fs.renameSync
    let n = 0
    ;(fs as any).renameSync = (a: string, b: string) => {
      if (b.endsWith('manifest.json')) return real(a, b)
      if (++n === 2) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })
      return real(a, b)
    }
    try {
      assert.throws(() => moveToQueue(opts(t, ['notes.md', 'cache.bin'])), /not moved, and put back: cache.bin: EACCES/)
    } finally {
      ;(fs as any).renameSync = real
    }
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
    assert.equal(fs.existsSync(path.join(t.root, 'cache.bin')), true)
    assert.deepEqual(fs.readdirSync(t.queue), [])
  })

  it('leaves no folder behind after a put-back of nested entries', () => {
    const t = tree()
    const real = fs.renameSync
    let n = 0
    ;(fs as any).renameSync = (a: string, b: string) => {
      if (b.endsWith('manifest.json')) return real(a, b)
      if (++n === 2) throw new Error('EIO')
      return real(a, b)
    }
    try {
      assert.throws(() => moveToQueue(opts(t, ['out/deep/', 'cache.bin'])), /put back/)
    } finally {
      ;(fs as any).renameSync = real
    }
    assert.equal(fs.existsSync(path.join(t.root, 'out', 'deep', 'b.json')), true)
    assert.deepEqual(fs.readdirSync(t.queue), [])
  })

  it('leaves no queue folder behind when even the first manifest cannot be written, and a retry works', () => {
    const t = tree()
    const real = fs.writeFileSync
    let first = true
    ;(fs as any).writeFileSync = (...args: any[]) => {
      if (first && String(args[0]).includes('manifest.json')) {
        first = false
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return (real as any)(...args)
    }
    try {
      assert.throws(() => moveToQueue(opts(t, ['notes.md'])), /ENOSPC/)
    } finally {
      ;(fs as any).writeFileSync = real
    }
    assert.deepEqual(fs.readdirSync(t.queue), [])
    assert.equal(path.basename(moveToQueue(opts(t, ['notes.md'])).queueDir), 'ocuio-review-1')
  })

  it('refuses a queue that does not exist yet and lies behind a link into the worktree', () => {
    const t = tree()
    fs.mkdirSync(path.join(t.root, 'build'))
    const home = fs.mkdtempSync(path.join(path.dirname(t.root), 'home-'))
    fs.symlinkSync(path.join(t.root, 'build'), path.join(home, 'reports'))
    assert.throws(() => moveToQueue({ ...opts(t, ['notes.md']), queueRoot: path.join(home, 'reports', 'orca-review-queue') }), /lies inside the worktree/)
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
    assert.deepEqual(fs.readdirSync(path.join(t.root, 'build')), [], 'nothing was made in it')
  })

  it('refuses a queue inside the private git folder of the worktree, which goes with it', () => {
    const t = tree()
    const queue = path.join(t.admin, 'queue')
    fs.mkdirSync(queue, { mode: 0o700 })
    assert.throws(() => moveToQueue({ ...opts(t, ['notes.md']), queueRoot: queue }), /lies inside the worktree/)
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
    assert.throws(() => moveToQueue({ ...opts(t, ['notes.md']), adminDir: '' }), /git folder of the worktree is not known/)
  })

  it('does not replace a dangling link made in the old place when it puts files back', () => {
    const t = tree()
    const r = moveToQueue(opts(t, ['notes.md']))
    fs.symlinkSync(path.join(t.root, 'nowhere'), path.join(t.root, 'notes.md'))
    const u = r.undo()
    assert.equal(u.ok, false)
    assert.equal(fs.lstatSync(path.join(t.root, 'notes.md')).isSymbolicLink(), true, 'the link is still there')
    assert.equal(fs.readFileSync(path.join(r.queueDir, 'files', 'notes.md'), 'utf8'), 'n', 'the file is still in the queue')
  })

  it('hands back an undo that puts everything back and clears the queue folder', () => {
    const t = tree()
    const r = moveToQueue(opts(t, ['notes.md', 'cache.bin']))
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), false)
    assert.deepEqual(r.undo(), { ok: true, detail: 'put back' })
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
    assert.equal(fs.existsSync(path.join(t.root, 'cache.bin')), true)
    assert.deepEqual(fs.readdirSync(t.queue), [])
  })

  it('undo reports what it could not put back when the place is taken again', () => {
    const t = tree()
    const r = moveToQueue(opts(t, ['notes.md']))
    fs.writeFileSync(path.join(t.root, 'notes.md'), 'new')
    const u = r.undo()
    assert.equal(u.ok, false)
    assert.match(u.detail, /could not be put back and are in .*: notes\.md/)
    assert.equal(fs.readFileSync(path.join(t.root, 'notes.md'), 'utf8'), 'new', 'never overwritten')
  })

  it('says what it could not put back, in the queue folder\'s manifest', () => {
    const t = tree()
    const real = fs.renameSync
    let n = 0
    ;(fs as any).renameSync = (a: string, b: string) => {
      if (b.endsWith('manifest.json')) return real(a, b)
      n++
      if (n === 2) throw Object.assign(new Error('EACCES: denied'), { code: 'EACCES' })
      if (n === 3) throw new Error('cannot go back')
      return real(a, b)
    }
    try {
      assert.throws(() => moveToQueue(opts(t, ['notes.md', 'cache.bin'])), /could not be put back and are in .*notes.md/)
    } finally {
      ;(fs as any).renameSync = real
    }
    const dir = path.join(t.queue, 'ocuio-review-1')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).notPutBack, ['notes.md'])
  })

  it('refuses a link anywhere in what it would move, and moves nothing', () => {
    const t = tree()
    fs.symlinkSync('/etc/passwd', path.join(t.root, 'out', 'deep', 'link'))
    assert.throws(() => moveToQueue(opts(t, ['notes.md', 'out/'])), /symbolic link/)
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
    assert.equal(fs.existsSync(path.join(t.queue, 'ocuio-review-1')), false)
  })

  it('refuses a path behind a linked folder', () => {
    const t = tree()
    const outside = tmp()
    fs.writeFileSync(path.join(outside, 'x'), 'x')
    fs.symlinkSync(outside, path.join(t.root, 'via'))
    assert.match(moveProblem(t.root, ['via/x']) ?? '', /symbolic link/)
  })

  it('refuses paths that leave the worktree or reach .git', () => {
    const t = tree()
    for (const bad of ['../x', '/etc/passwd', 'a/../../b', '', '.git/config', 'a//b']) assert.notEqual(moveProblem(t.root, [bad]), null, bad)
  })

  it('refuses a queue that lies inside the worktree it empties', () => {
    const t = tree()
    fs.mkdirSync(path.join(t.root, 'reports'), { mode: 0o700 })
    assert.throws(() => moveToQueue({ ...opts(t, ['notes.md']), queueRoot: path.join(t.root, 'reports') }), /inside the worktree/)
    assert.equal(fs.existsSync(path.join(t.root, 'notes.md')), true)
  })

  it('refuses a queue that others can open', () => {
    const t = tree()
    fs.chmodSync(t.queue, 0o755)
    assert.throws(() => moveToQueue(opts(t, ['notes.md'])), /other users/)
  })

  it('refuses a path that is not there', () => {
    const t = tree()
    assert.match(moveProblem(t.root, ['missing.txt']) ?? '', /could not be read/)
  })

  it('names the queue folder safely whatever the repository or worktree is called', () => {
    const t = tree()
    const r = moveToQueue({ ...opts(t, ['notes.md']), repo: '../evil', name: '..' })
    assert.equal(path.dirname(r.queueDir), t.queue)
  })
})

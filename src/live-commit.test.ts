/**
 * The commit the worker runs against the commit its folder has out. Layouts are those git writes: a plain checkout,
 * a linked worktree (a `.git` file, `commondir`), a packed ref and a detached HEAD.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { checkoutCommit, liveCommitView, originMainCommit } from './live-commit'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const made: string[] = []
function dir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-live-'))
  made.push(d)
  return d
}
function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('checkoutCommit', () => {
  it('reads a loose ref of a plain checkout', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/main\n')
    put(path.join(d, '.git/refs/heads/main'), `${A}\n`)
    assert.equal(checkoutCommit(d), A)
  })
  it('reads a packed ref', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/main\n')
    put(path.join(d, '.git/packed-refs'), `# pack-refs\n${B} refs/heads/other\n${A} refs/heads/main\n`)
    assert.equal(checkoutCommit(d), A)
  })
  it('reads a detached HEAD', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), `${B}\n`)
    assert.equal(checkoutCommit(d), B)
  })
  it('follows a linked worktree to the refs of the main repository', () => {
    const root = dir()
    const main = path.join(root, 'main/.git')
    put(path.join(main, 'refs/heads/feat'), `${B}\n`)
    const wt = path.join(main, 'worktrees/wt')
    put(path.join(wt, 'HEAD'), 'ref: refs/heads/feat\n')
    put(path.join(wt, 'commondir'), '../..\n')
    const checkout = path.join(root, 'wt')
    put(path.join(checkout, '.git'), `gitdir: ${wt}\n`)
    assert.equal(checkoutCommit(checkout), B)
  })
  it('is null for no repository, a damaged HEAD and a ref that leaves the refs folder', () => {
    assert.equal(checkoutCommit(dir()), null)
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'nonsense')
    assert.equal(checkoutCommit(d), null)
    put(path.join(d, '.git/HEAD'), 'ref: refs/../../etc/passwd')
    assert.equal(checkoutCommit(d), null)
  })
})

describe('originMainCommit', () => {
  it('reads the remote ref, loose or packed', () => {
    const d = dir()
    put(path.join(d, '.git/packed-refs'), `${B} refs/remotes/origin/main\n`)
    assert.equal(originMainCommit(d), B)
    put(path.join(d, '.git/refs/remotes/origin/main'), `${A}\n`)
    assert.equal(originMainCommit(d), A)
  })
})

describe('liveCommitView', () => {
  it('needs no reload when the folder is at the running commit', () => {
    const v = liveCommitView(A, A, A, '/x')
    assert.equal(v.reloadNeeded, false)
    assert.equal(v.mainDiffers, false)
  })
  it('needs a reload when the folder moved on, as after the merge of PR 175', () => {
    const v = liveCommitView(A, B, B, '/x')
    assert.equal(v.reloadNeeded, true)
    assert.match(v.text, /reload to run it \(orca plugin dev reload \/x\)/)
  })
  it('says main differs while the folder has not moved', () => {
    const v = liveCommitView(A, A, B, '/x')
    assert.equal(v.reloadNeeded, false)
    assert.equal(v.mainDiffers, true)
  })
  it('never claims the worker is current when a commit is not known', () => {
    const v = liveCommitView(null, A, A, '/x')
    assert.equal(v.reloadNeeded, false)
    assert.match(v.text, /not known/)
  })
})

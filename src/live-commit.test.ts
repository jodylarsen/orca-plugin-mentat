/**
 * The commit the worker runs against the commit its folder has out. Layouts are those git writes: a plain checkout,
 * a linked worktree (a `.git` file, `commondir`), a packed ref and a detached HEAD.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { execFileSync } from 'node:child_process'
import { checkoutCommit, liveCommitView, nodeLiveCommitFs, originMainCommit, shellWord } from './live-commit'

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

describe('what git may legally hold', () => {
  it('follows a branch with a non-ASCII name or characters such as # and +', () => {
    for (const name of ['feature/café', 'fix/issue#12', 'feat/c++']) {
      const d = dir()
      put(path.join(d, '.git/HEAD'), `ref: refs/heads/${name}\n`)
      put(path.join(d, '.git/refs/heads', name), `${A}\n`)
      assert.equal(checkoutCommit(d), A, name)
    }
  })
  it('refuses a ref name git would refuse, a backslash and a path that climbs', () => {
    for (const name of ['a..b', 'a b', 'a\\b', 'x.lock', 'a//b', 'a:b', './main', '.hidden', 'main.', 'dir/.x']) {
      const d = dir()
      put(path.join(d, '.git/HEAD'), `ref: refs/heads/${name}\n`)
      // The destination the path would reach holds a valid commit, so only the refusal of the name gives null.
      put(path.join(d, '.git/refs/heads/main'), `${A}\n`)
      put(path.join(d, '.git/packed-refs'), `${A} refs/heads/${name}\n`)
      assert.equal(checkoutCommit(d), null, name)
    }
  })
  it('keeps a legal name that ends in a no-break space, which is not a line end', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/feature\u00a0\n')
    put(path.join(d, '.git/refs/heads/feature\u00a0'), `${B}\n`)
    put(path.join(d, '.git/refs/heads/feature'), `${A}\n`)
    assert.equal(checkoutCommit(d), B)
  })
  it('does not fall back to an older packed ref when the loose one is damaged or cannot be read', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/main\n')
    put(path.join(d, '.git/packed-refs'), `${A} refs/heads/main\n`)
    put(path.join(d, '.git/refs/heads/main'), 'damaged')
    assert.equal(checkoutCommit(d), null)
    fs.rmSync(path.join(d, '.git/refs/heads/main'))
    fs.symlinkSync(path.join(d, 'nowhere'), path.join(d, '.git/refs/heads/main'))
    assert.equal(checkoutCommit(d), null, 'a dangling link')
    fs.rmSync(path.join(d, '.git/refs/heads/main'))
    assert.equal(checkoutCommit(d), A, 'a ref that is not there is the packed one')
    fs.mkdirSync(path.join(d, '.git/refs/heads/main'))
    assert.equal(checkoutCommit(d), A, 'an empty directory holds no value, as git reads it')
  })
})

describe('packed-refs', () => {
  it('does not shorten a longer hash of another object format', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/main\n')
    put(path.join(d, '.git/packed-refs'), `${'c'.repeat(64)} refs/heads/main\n`)
    assert.equal(checkoutCommit(d), null)
  })
  it('reads a record with a line end of CRLF', () => {
    const d = dir()
    put(path.join(d, '.git/HEAD'), 'ref: refs/heads/main\n')
    put(path.join(d, '.git/packed-refs'), `${A} refs/heads/main\r\n`)
    assert.equal(checkoutCommit(d), A)
  })
})

describe('nodeLiveCommitFs', () => {
  it('does not wait for a FIFO in place of a file', () => {
    const d = dir()
    fs.mkdirSync(path.join(d, '.git'))
    execFileSync('mkfifo', [path.join(d, '.git/HEAD')])
    assert.deepEqual(nodeLiveCommitFs.read(path.join(d, '.git/HEAD')), { unreadable: true })
    assert.equal(checkoutCommit(d), null)
  })
  it('reads a regular file and says null for a missing one and a folder', () => {
    const d = dir()
    put(path.join(d, 'f'), 'text')
    assert.deepEqual(nodeLiveCommitFs.read(path.join(d, 'f')), { text: 'text' })
    assert.deepEqual(nodeLiveCommitFs.read(path.join(d, 'missing')), { missing: true })
    assert.deepEqual(nodeLiveCommitFs.read(d), { missing: true })
  })
})

describe('shellWord', () => {
  it('leaves a safe path as it is and quotes the rest, single quotes included', () => {
    assert.equal(shellWord('/home/u/plugin'), '/home/u/plugin')
    assert.equal(shellWord('/home/u/My Plugins'), "'/home/u/My Plugins'")
    assert.equal(shellWord('/x; touch /y'), "'/x; touch /y'")
    assert.equal(shellWord("/it's"), "'/it'\\''s'")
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
    assert.equal(liveCommitView(A, B, B, '/my dir').command, "orca plugin dev reload '/my dir'")
  })
  it('says main differs while the folder has not moved', () => {
    const v = liveCommitView(A, A, B, '/x')
    assert.equal(v.reloadNeeded, false)
    assert.equal(v.mainDiffers, true)
    assert.match(v.text, /if the folder is behind it, fast-forward the folder, then reload/)
  })
  it('never claims the worker is current when a commit is not known', () => {
    const v = liveCommitView(null, A, A, '/x')
    assert.equal(v.reloadNeeded, false)
    assert.equal(v.mainDiffers, false)
    assert.match(v.text, /the running commit not known/)
    assert.ok(!/match/.test(v.text), 'no claim of a match')
  })
  it('names the folder commit when that is the unknown one', () => {
    const v = liveCommitView(A, null, null, '/x')
    assert.match(v.text, /^worker runs aaaaaaa; the folder's commit not known$/)
    assert.match(liveCommitView(A, null, B, '/x').text, /the folder's commit not known; origin\/main is bbbbbbb, not what runs/)
  })
})

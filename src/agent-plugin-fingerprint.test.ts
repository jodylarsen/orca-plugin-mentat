import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { nodeTreeFs } from './agent-plugin-copy'
import { NO_FINGERPRINT, QWEN_FOLDER_CHANGED, fingerprintFrom, qwenFolderBar, qwenReadBack, qwenSettled, treeFingerprint, versionOf, type Fingerprint, type ReadBack } from './agent-plugin-fingerprint'
import type { ToolRecord } from './agent-plugin-records'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-fingerprint-'))
  tempDirs.push(dir)
  fs.mkdirSync(path.join(dir, 'skills', 'tdd'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  fs.writeFileSync(path.join(dir, 'qwen-extension.json'), '{"name":"mentat"}')
  return dir
}
const print = (dir: string): Fingerprint => treeFingerprint(dir, nodeTreeFs)

describe('the fingerprint of an installed folder', () => {
  it('is the same for the same folder, and another for every change of a name, a kind or a byte', () => {
    const dir = tree()
    const changes: Array<[string, () => void, () => void]> = [
      ['a byte', () => fs.appendFileSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), ' '), () => fs.writeFileSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), '# tdd\n')],
      ['a new file', () => fs.writeFileSync(path.join(dir, 'new'), ''), () => fs.rmSync(path.join(dir, 'new'))],
      ['an empty folder', () => fs.mkdirSync(path.join(dir, 'new')), () => fs.rmdirSync(path.join(dir, 'new'))],
      ['a name', () => fs.renameSync(path.join(dir, 'skills', 'tdd'), path.join(dir, 'skills', 'tdd2')), () => fs.renameSync(path.join(dir, 'skills', 'tdd2'), path.join(dir, 'skills', 'tdd'))],
      ...(process.platform === 'win32'
        ? []
        : ([
            ['a file made executable', () => fs.chmodSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), 0o755), () => fs.chmodSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), 0o644)],
            ['a folder others may write', () => fs.chmodSync(path.join(dir, 'skills'), 0o777), () => fs.chmodSync(path.join(dir, 'skills'), 0o755)],
            ['the folder itself opened to others', () => fs.chmodSync(dir, 0o755), () => fs.chmodSync(dir, 0o700)]
          ] as Array<[string, () => void, () => void]>))
    ]
    fs.chmodSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), 0o644)
    fs.chmodSync(path.join(dir, 'skills'), 0o755)
    const first = print(dir).hash
    assert.match(first ?? '', /^2:[0-9a-f]{64}$/)
    assert.equal(print(dir).hash, first)
    const seen = new Set([first])
    for (const [what, change, undo] of changes) {
      change()
      const now = print(dir).hash
      assert.equal(seen.has(now), false, what)
      seen.add(now)
      undo()
      assert.equal(print(dir).hash, first, what)
    }
    // An empty file and an empty folder of one name are not the same.
    fs.writeFileSync(path.join(dir, 'x'), '')
    const asFile = print(dir).hash
    fs.rmSync(path.join(dir, 'x'))
    fs.mkdirSync(path.join(dir, 'x'))
    assert.notEqual(print(dir).hash, asFile)
  })

  it('of the first version has no permission bits and no mark, and each version is compared with itself', { skip: process.platform === 'win32' }, () => {
    const dir = tree()
    const one = treeFingerprint(dir, nodeTreeFs, 1).hash ?? ''
    const two = print(dir).hash ?? ''
    assert.match(one, /^[0-9a-f]{64}$/)
    assert.deepEqual([versionOf(one), versionOf(two)], [1, 2])
    fs.chmodSync(path.join(dir, 'qwen-extension.json'), 0o755)
    assert.equal(treeFingerprint(dir, nodeTreeFs, 1).hash, one)
    assert.notEqual(print(dir).hash, two)
    // A file view that tells no permission bits gives none of the second version.
    const { mode: _mode, ...blind } = nodeTreeFs
    assert.match(treeFingerprint(dir, blind).problem ?? '', /does not tell permission bits/)
    assert.equal(treeFingerprint(dir, blind, 1).hash, one)
  })

  it('has none for what it cannot tell whole: a link, a special file, no folder, a tree past the bounds, a read that fails', () => {
    const linked = tree()
    fs.symlinkSync(path.join(linked, 'skills'), path.join(linked, 'more'))
    assert.match(print(linked).problem ?? '', /more is a link or a special file/)
    const dangling = tree()
    fs.symlinkSync('/nowhere', path.join(dangling, 'skills', 'gone'))
    assert.match(print(dangling).problem ?? '', /skills\/gone is a link or a special file/)
    const real = tree()
    const alias = `${real}-link`
    fs.symlinkSync(real, alias)
    tempDirs.push(alias)
    assert.match(print(alias).problem ?? '', /is not a folder/)
    assert.match(print(path.join(real, 'none')).problem ?? '', /is not there/)
    assert.match(print('').problem ?? '', /place is unknown/)
    assert.match(print(path.join(real, 'qwen-extension.json')).problem ?? '', /is not a folder/)
    const deep = tree()
    fs.mkdirSync(path.join(deep, ...Array.from({ length: 14 }, (_, index) => `d${index}`)), { recursive: true })
    assert.match(print(deep).problem ?? '', /nested deeper than 12 folders/)
    const many = tree()
    for (let index = 0; index < 2000; index += 1) fs.writeFileSync(path.join(many, `f${index}`), '')
    assert.match(print(many).problem ?? '', /more than 2000 files and folders/)
    const big = tree()
    fs.writeFileSync(path.join(big, 'big'), Buffer.alloc(20 * 1024 * 1024 + 1))
    assert.match(print(big).problem ?? '', /too large/)
    // The same bound over several files, and through a file view without a bounded read.
    const sum = tree()
    for (const name of ['a', 'b', 'c']) fs.writeFileSync(path.join(sum, name), Buffer.alloc(7 * 1024 * 1024))
    assert.match(print(sum).problem ?? '', /too large/)
    assert.match(treeFingerprint(sum, { kind: nodeTreeFs.kind, list: nodeTreeFs.list, read: nodeTreeFs.read, mode: nodeTreeFs.mode }).problem ?? '', /too large/)
    const failing = treeFingerprint(real, { ...nodeTreeFs, list: () => { throw new Error('EACCES') } })
    assert.match(failing.problem ?? '', /cannot be read whole \(EACCES\)/)
  })

  it('reads a file through one descriptor that goes through no link', () => {
    const dir = tree()
    // The name was a file when the folder was listed, and is a link when it is read.
    const swapped = treeFingerprint(dir, {
      ...nodeTreeFs,
      list: (at) => {
        const entries = nodeTreeFs.list(at)
        if (at === dir) {
          fs.rmSync(path.join(dir, 'qwen-extension.json'))
          fs.symlinkSync('/etc/hostname', path.join(dir, 'qwen-extension.json'))
        }
        return entries
      }
    })
    assert.match(swapped.problem ?? '', /cannot be read whole/)
  })

  it('a stored fingerprint is a hash of either version or the mark for none; one that is there and is neither is none; only a missing one is nothing', () => {
    const hash = 'a'.repeat(64)
    assert.deepEqual([fingerprintFrom(hash), fingerprintFrom(`2:${hash}`), fingerprintFrom('none'), fingerprintFrom(undefined)], [{ fingerprint: hash }, { fingerprint: `2:${hash}` }, { fingerprint: 'none' }, {}])
    for (const damaged of ['A'.repeat(64), `3:${hash}`, `2:${hash}x`, '', 7, null, {}, [hash], true]) assert.deepEqual(fingerprintFrom(damaged), { fingerprint: 'none' }, JSON.stringify(damaged))
  })
})

describe('what authorises a removing command of Qwen Code', () => {
  const seen: ToolRecord = { state: 'present', path: '/q/extensions/mentat/.qwen-extension-install.json', source: '/copy/mentat', kind: 'local' }
  const HASH = `2:${'b'.repeat(64)}`
  const OTHER = `2:${'c'.repeat(64)}`
  const never = (): Fingerprint => assert.fail('the folder was read')

  it('is the stored fingerprint: equal runs, different and unknown do not', () => {
    assert.deepEqual(qwenFolderBar(HASH, seen, () => ({ hash: HASH })), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(HASH, { ...seen, state: 'disabled' }, () => ({ hash: HASH })), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(HASH, seen, () => ({ hash: OTHER })), { problem: QWEN_FOLDER_CHANGED, unknown: false })
    // Asked in the version of what is stored.
    const asked: number[] = []
    qwenFolderBar(HASH, seen, (version) => (asked.push(version), { hash: HASH }))
    qwenFolderBar('b'.repeat(64), seen, (version) => (asked.push(version), { hash: 'b'.repeat(64) }))
    assert.deepEqual(asked, [2, 1])
    // A run that was started and never settled: the folder on record runs without a look at the copy; another folder only when it is what an install of the copy leaves.
    const asLanded = (why: string) => ({ landed: () => why })
    assert.deepEqual(qwenFolderBar(HASH, seen, () => ({ hash: HASH }), { landed: () => assert.fail('compared') }), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(HASH, seen, () => ({ hash: OTHER }), asLanded('')), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(NO_FINGERPRINT, seen, never, asLanded('')), { problem: '', unknown: false })
    for (const stored of [HASH, NO_FINGERPRINT]) {
      const stopped = qwenFolderBar(stored, seen, () => ({ hash: OTHER }), asLanded('mine.md is not in what Mentat installs'))
      assert.equal(stopped.unknown, true)
      assert.match(stopped.problem, /cannot tell .*a run of Mentat's that put the extension there was not finished, and mine\.md is not in what Mentat installs/)
    }
    assert.equal(qwenFolderBar(HASH, seen, () => ({ problem: 'EACCES' }), asLanded('')).unknown, true)
    assert.deepEqual(qwenFolderBar(NO_FINGERPRINT, { state: 'absent', path: seen.path }, never, { landed: () => assert.fail('compared') }), { problem: '', unknown: false })
    const unknown = qwenFolderBar(HASH, seen, () => ({ problem: 'x is a link or a special file' }))
    assert.equal(unknown.unknown, true)
    assert.match(unknown.problem, /cannot tell whether the installed extension is still what Mentat installed \(x is a link or a special file\)/)
    const none = qwenFolderBar(NO_FINGERPRINT, seen, never)
    assert.equal(none.unknown, true)
    assert.match(none.problem, /cannot tell/)
    // Nothing there: nothing to lose.
    assert.deepEqual(qwenFolderBar(HASH, { state: 'absent', path: seen.path }, never), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(NO_FINGERPRINT, { state: 'absent', path: seen.path }, never), { problem: '', unknown: false })
  })

  it('for a record from before fingerprints is a manifest with no server but mentat', () => {
    assert.deepEqual(qwenFolderBar(undefined, seen, never), { problem: '', unknown: false })
    assert.deepEqual(qwenFolderBar(undefined, { ...seen, otherServers: true }, never), { problem: QWEN_FOLDER_CHANGED, unknown: false })
  })

  it('the read-back gives a fingerprint only for what was installed, read between two fingerprints that both exist and agree', () => {
    const expected = ['local', '/copy/mentat', '']
    const identityOf = (record: ToolRecord): string[] | null => (record.source && record.kind ? [record.kind, record.source, record.server ?? ''] : null)
    const back = (look: () => ToolRecord, now: (dir: string) => Fingerprint = () => ({ hash: HASH })) => qwenReadBack('qwen', look, identityOf, expected, now)
    assert.deepEqual(back(() => seen), { problem: '', fingerprint: HASH })
    const dirs: string[] = []
    back(() => seen, (dir) => (dirs.push(dir), { hash: HASH }))
    assert.deepEqual(dirs, ['/q/extensions/mentat', '/q/extensions/mentat'])
    // The first cannot be made; the second cannot be made; they differ.
    const sequence = (...prints: Fingerprint[]) => {
      let at = 0
      return back(() => seen, () => prints[at++])
    }
    const noFirst = sequence({ problem: '/q/extensions/mentat cannot be read whole (x is a link or a special file)' }, { hash: HASH })
    const noSecond = sequence({ hash: HASH }, { problem: '/q/extensions/mentat cannot be read whole (EACCES)' })
    const moved = sequence({ hash: HASH }, { hash: OTHER })
    assert.match(noFirst.problem, /but its folder could not be read whole: .*x is a link or a special file/)
    assert.match(noSecond.problem, /but its folder could not be read whole: .*EACCES/)
    assert.match(moved.problem, /was changed while Mentat read it back/)
    assert.deepEqual([noFirst.fingerprint, noSecond.fingerprint, moved.fingerprint], [undefined, undefined, undefined])
    const failed: Array<[ToolRecord, RegExp]> = [
      [{ state: 'absent', path: seen.path }, /but nothing is there/],
      [{ state: 'unreadable', path: seen.path, reason: 'no record', noRecord: true }, /is not what Mentat installed: no record/],
      [{ ...seen, serverProblem: 'qwen-extension.json cannot be read (x)' }, /is not what Mentat installed: its qwen-extension.json cannot be read/],
      [{ ...seen, server: '{"command":"python3"}' }, /where it came from or its server mentat is another/],
      [{ ...seen, source: '/other' }, /where it came from or its server mentat is another/],
      [{ state: 'unreadable', path: seen.path, reason: 'EACCES' }, /is not what Mentat installed: EACCES/]
    ]
    for (const [record, why] of failed) {
      const out = back(() => record)
      assert.match(out.problem, why)
      assert.equal(out.fingerprint, undefined)
      assert.match(out.problem, /^qwen reported that the extension was installed, but /)
    }
  })

  it('what is stored after a run: verified, the old one when it is untouched, or none; never nothing after a command', () => {
    const verified: ReadBack = { problem: '', fingerprint: OTHER }
    const not: ReadBack = { problem: 'qwen reported that the extension was installed, but nothing is there' }
    const never = (): never => assert.fail('asked')
    const rows: Array<[string, Parameters<typeof qwenSettled>, ReturnType<typeof qwenSettled>]> = [
      ['no command, a stored one', [{ started: false, problem: 'refused', fresh: false }, HASH, never, never], { problem: 'refused', fingerprint: HASH }],
      ['no command, none stored', [{ started: false, problem: 'refused', fresh: false }, undefined, never, never], { problem: 'refused' }],
      ['went well, verified', [{ started: true, problem: '', fresh: true }, HASH, () => verified, never], { problem: '', fingerprint: OTHER, verified: true }],
      ['went well, first install, verified', [{ started: true, problem: '', fresh: true }, undefined, () => verified, never], { problem: '', fingerprint: OTHER, verified: true }],
      ['went well, not verified', [{ started: true, problem: '', fresh: true }, HASH, () => not, () => false], { problem: not.problem, fingerprint: NO_FINGERPRINT }],
      ['went well, not verified, first install', [{ started: true, problem: '', fresh: true }, undefined, () => not, never], { problem: not.problem, fingerprint: NO_FINGERPRINT }],
      ['went well, not verified, the old folder untouched', [{ started: true, problem: '', fresh: true }, HASH, () => not, () => true], { problem: not.problem, fingerprint: HASH, untouched: true }],
      ['failed behind an empty place, verified', [{ started: true, problem: 'timed out', fresh: true }, HASH, () => verified, never], { problem: 'timed out', fingerprint: OTHER, verified: true }],
      ['failed behind an empty place, not verified', [{ started: true, problem: 'timed out', fresh: true }, HASH, () => not, () => false], { problem: 'timed out', fingerprint: NO_FINGERPRINT }],
      ['failed over the old folder, untouched', [{ started: true, problem: 'EBUSY', fresh: false }, HASH, never, () => true], { problem: 'EBUSY', fingerprint: HASH, untouched: true }],
      ['failed over the old folder, changed', [{ started: true, problem: 'EBUSY', fresh: false }, HASH, never, () => false], { problem: 'EBUSY', fingerprint: NO_FINGERPRINT }],
      ['failed over a folder from before fingerprints', [{ started: true, problem: 'EBUSY', fresh: false }, undefined, never, never], { problem: 'EBUSY', fingerprint: NO_FINGERPRINT }],
      ['failed, none stored before', [{ started: true, problem: 'EBUSY', fresh: false }, NO_FINGERPRINT, never, never], { problem: 'EBUSY', fingerprint: NO_FINGERPRINT }]
    ]
    for (const [what, args, expected] of rows) assert.deepEqual(qwenSettled(...args), expected, what)
  })
})

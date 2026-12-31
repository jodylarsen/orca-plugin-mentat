/**
 * The folder Mentat places for Cursor (`~/.cursor/plugins/local/mentat`): where it is, what goes
 * into it, how it is put there and taken out, and when Mentat leaves what is there alone. Real
 * files in a temporary folder; no Cursor is started.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { nodeTreeFs, type TreeFs } from './agent-plugin-copy'
import { cursorBar, cursorPluginDir, cursorPut, cursorReadBack, cursorRecord, cursorRemove, cursorSeenAt, cursorTold, cursorWanted, type CursorHow } from './agent-plugin-cursor'
import { CURSOR_STAGING_FILE, cursorLedger, type StagedFolder } from './agent-plugin-cursor-staging'
import { NO_FINGERPRINT, treeFingerprint } from './agent-plugin-fingerprint'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

interface World {
  home: string
  copy: string
  dir: string
  local: string
}

function world(): World {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-cursor-'))
  tempDirs.push(home)
  const copy = path.join(home, 'state', 'agent-plugin', 'mentat')
  fs.mkdirSync(path.join(copy, 'skills', 'tdd'), { recursive: true })
  fs.mkdirSync(path.join(copy, 'hooks'), { recursive: true })
  fs.mkdirSync(path.join(copy, '.claude-plugin'), { recursive: true })
  fs.writeFileSync(path.join(copy, 'plugin.json'), '{"name":"mentat","version":"0.1.0"}')
  fs.writeFileSync(path.join(copy, '.claude-plugin', 'plugin.json'), '{"name":"mentat"}')
  fs.writeFileSync(path.join(copy, '.mcp.json'), '{"mcpServers":{"mentat":{"command":"node","args":["x"]}}}')
  fs.writeFileSync(path.join(copy, 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  fs.writeFileSync(path.join(copy, 'hooks', 'hooks.json'), '{}')
  fs.writeFileSync(path.join(copy, 'hooks', 'command-guard.mjs'), '// guard\n')
  const dir = cursorPluginDir({ env: {}, home })
  return { home, copy, dir, local: path.dirname(dir) }
}

const wantedOf = (w: World) => cursorWanted(w.copy, nodeTreeFs)
const stateOf = (w: World): string => path.join(w.home, 'state')
const ledgerOf = (w: World) => cursorLedger(stateOf(w), nodeTreeFs)
/** The folders on the record that Mentat still clears or settles. */
const staged = (w: World): StagedFolder[] => ledgerOf(w).read().filter((one) => one.kind !== 'left')
/** The names of the folders on the record that Mentat left to the owner and only names. */
const leftOf = (w: World): string[] => ledgerOf(w).read().filter((one) => one.kind === 'left').map((one) => one.name)
/**
 * A gate: `owns` says why a folder is not Mentat's ('' when it is), `print` which fingerprint
 * makes it Mentat's. Without them: a gate that takes whatever is there for Mentat's, as it is.
 */
const how = (w: World, owns: (at: string) => string = () => '', print: (at: string) => string | undefined = (at) => treeFingerprint(at, nodeTreeFs).hash): CursorHow => ({
  owns: (at) => {
    const problem = owns(at)
    if (problem) return { problem }
    return fs.existsSync(at) ? { problem: '', fingerprint: print(at) } : { problem: '' }
  },
  ledger: ledgerOf(w)
})
/** The gate by a stored fingerprint, as the installer asks it. */
const byPrint = (stored: string) => (at: string): string => cursorBar(stored, cursorSeenAt(at, nodeTreeFs), (version) => treeFingerprint(at, nodeTreeFs, version)).problem
/** The gate of the installer: a folder is Mentat's while it has the fingerprint on record, and by that fingerprint. */
const gateOf = (w: World, stored: string): CursorHow => how(w, byPrint(stored), () => stored)
const UUID = '01234567-89ab-cdef-0123-456789abcdef'
const files = (dir: string): string[] => {
  const out: string[] = []
  const walk = (at: string, rel: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(at, entry.name), child)
      else out.push(child)
    }
  }
  walk(dir, '')
  return out.sort()
}
const PLACED = ['.claude-plugin/plugin.json', '.mcp.json', 'plugin.json', 'skills/tdd/SKILL.md']
const placed = (w: World): void => {
  const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
  assert.deepEqual([done.problem, done.acted], ['', true])
}
const printOf = (w: World): string => treeFingerprint(w.dir, nodeTreeFs).hash!
const seenOf = (w: World) => cursorRecord({ env: {}, home: w.home }, nodeTreeFs)
const now = (w: World) => (version: 1 | 2) => treeFingerprint(w.dir, nodeTreeFs, version)

describe('Cursor: where the plugin folder is', () => {
  it('is plugins/local/mentat under .cursor in the home folder, by the rules of the platform', () => {
    assert.equal(cursorPluginDir({ env: {}, home: '/home/u' }), path.join('/home/u', '.cursor', 'plugins', 'local', 'mentat'))
    assert.equal(cursorPluginDir({ env: {}, home: 'C:\\Users\\u', pathApi: path.win32 }), 'C:\\Users\\u\\.cursor\\plugins\\local\\mentat')
  })

  it('is nowhere for a home folder that is no absolute path', () => {
    assert.equal(cursorPluginDir({ env: {}, home: '' }), '')
    assert.equal(cursorPluginDir({ env: {}, home: 'rel/home' }), '')
    assert.deepEqual(cursorRecord({ env: {}, home: '' }, nodeTreeFs).state, 'unreadable')
  })

  it('reads absent, present, and anything that is no folder as not readable', () => {
    const w = world()
    assert.deepEqual(seenOf(w), { state: 'absent', path: w.dir })
    fs.mkdirSync(w.dir, { recursive: true })
    assert.deepEqual(seenOf(w), { state: 'present', path: w.dir })
    fs.rmSync(w.dir, { recursive: true })
    fs.symlinkSync(w.copy, w.dir)
    assert.equal(seenOf(w).state, 'unreadable')
    fs.rmSync(w.dir)
    fs.writeFileSync(w.dir, 'x')
    assert.equal(seenOf(w).state, 'unreadable')
  })
})

describe('Cursor: what goes into the folder', () => {
  it('is the plugin of the copy without its hooks', () => {
    const w = world()
    const names = [...wantedOf(w).keys()].sort()
    assert.deepEqual(names, ['d:.claude-plugin', 'd:skills', 'd:skills/tdd', 'f:.claude-plugin/plugin.json', 'f:.mcp.json', 'f:plugin.json', 'f:skills/tdd/SKILL.md'])
  })
})

describe('Cursor: putting the folder in place', () => {
  it('makes the folder with exactly those files, for the owner only, and leaves nothing else behind', () => {
    const w = world()
    placed(w)
    assert.deepEqual(files(w.dir), PLACED)
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
    assert.equal(fs.readFileSync(path.join(w.dir, 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd\n')
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(w.dir, 'plugin.json')).mode & 0o777, 0o600)
    const back = cursorReadBack(w.dir, () => wantedOf(w), nodeTreeFs)
    assert.deepEqual([back.problem, back.fingerprint], ['', printOf(w)])
  })

  it('places a folder of the copy that holds nothing, and reads it back as placed', () => {
    const w = world()
    fs.mkdirSync(path.join(w.copy, 'skills', 'empty'))
    fs.mkdirSync(path.join(w.copy, 'notes', 'deep'), { recursive: true })
    const wanted = wantedOf(w)
    assert.deepEqual(['d:skills/empty', 'd:notes', 'd:notes/deep'].map((key) => wanted.has(key)), [true, true, true])
    const done = cursorPut(w.dir, wanted, nodeTreeFs, how(w))
    assert.deepEqual([done.problem, done.acted], ['', true])
    for (const sub of [path.join('skills', 'empty'), path.join('notes', 'deep')]) {
      assert.deepEqual([fs.statSync(path.join(w.dir, sub)).isDirectory(), fs.readdirSync(path.join(w.dir, sub))], [true, []], sub)
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(w.dir, sub)).mode & 0o777, 0o700, sub)
    }
    assert.deepEqual(files(w.dir), PLACED)
    assert.equal(cursorReadBack(w.dir, () => wanted, nodeTreeFs).problem, '')
    // The folder is replaced and removed like any other.
    const stored = printOf(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    assert.deepEqual(cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, stored)).problem, '')
    assert.equal(fs.existsSync(path.join(w.dir, 'skills', 'empty')), true)
    assert.equal(cursorRemove(w.dir, nodeTreeFs, gateOf(w, printOf(w))).problem, '')
    assert.deepEqual(fs.readdirSync(w.local), [])
  })

  it('puts a new folder in the place of the old one, whole', () => {
    const w = world()
    placed(w)
    fs.writeFileSync(path.join(w.copy, 'skills', 'tdd', 'SKILL.md'), '# tdd, new\n')
    fs.rmSync(path.join(w.copy, '.mcp.json'))
    fs.mkdirSync(path.join(w.copy, 'skills', 'pr'))
    fs.writeFileSync(path.join(w.copy, 'skills', 'pr', 'SKILL.md'), '# pr\n')
    const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, undefined])
    assert.deepEqual(files(w.dir), ['.claude-plugin/plugin.json', 'plugin.json', 'skills/pr/SKILL.md', 'skills/tdd/SKILL.md'])
    assert.equal(fs.readFileSync(path.join(w.dir, 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd, new\n')
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('asks once more right before it touches what is there, and changes nothing when the answer is no', () => {
    const w = world()
    fs.mkdirSync(w.dir, { recursive: true })
    fs.writeFileSync(path.join(w.dir, 'mine.txt'), 'the owner\'s')
    const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w, () => 'it is not Mentat\'s'))
    assert.deepEqual([done.problem, done.acted], ['it is not Mentat\'s', false])
    assert.deepEqual(files(w.dir), ['mine.txt'])
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('puts the old folder back when the new one cannot take its place', () => {
    const w = world()
    placed(w)
    const before = printOf(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    let moves = 0
    const failing: TreeFs = { ...nodeTreeFs, rename: (from, to) => ((moves += 1) === 2 ? (() => { throw new Error('EPERM') })() : nodeTreeFs.rename(from, to)) }
    const done = cursorPut(w.dir, wantedOf(w), failing, how(w))
    assert.match(done.problem, /EPERM/)
    assert.deepEqual([done.acted, done.removed], [true, undefined])
    assert.equal(printOf(w), before)
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('says where the folder it built is when that could neither take the place nor be deleted', () => {
    const w = world()
    placed(w)
    const before = printOf(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    let moves = 0
    const failing: TreeFs = {
      ...nodeTreeFs,
      rename: (from, to) => ((moves += 1) === 2 ? (() => { throw new Error('EPERM') })() : nodeTreeFs.rename(from, to)),
      // The folder a copy was built in stays whatever is tried.
      remove: (target) => (/\.mentat\.tmp-[0-9a-f-]+$/.test(target) ? undefined : nodeTreeFs.remove(target))
    }
    const done = cursorPut(w.dir, wantedOf(w), failing, how(w))
    assert.equal(printOf(w), before)
    const built = fs.readdirSync(w.local).filter((name) => name !== 'mentat')
    assert.equal(built.length, 1)
    assert.match(done.problem, /EPERM/)
    assert.equal(done.problem.includes(path.join(w.local, built[0])), true)
    assert.match(done.problem, /delete it yourself/)
    // It is the owner's from now on: no later run deletes it, and once the row that names it is stored none names it again.
    assert.deepEqual([staged(w), leftOf(w)], [[], built])
    cursorTold(ledgerOf(w), done.problem)
    const later = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
    assert.deepEqual([later.problem, later.note, leftOf(w)], ['', undefined, []])
    assert.deepEqual(fs.readdirSync(w.local).sort(), [built[0], 'mentat'].sort())
    // The same when the folder went in: what could not be cleared of a build that failed is in the note or the problem.
    const second = world()
    const partly: TreeFs = { ...failing, rename: nodeTreeFs.rename, write: (file, data, opts) => (file.endsWith('SKILL.md') ? (() => { throw new Error('ENOSPC') })() : nodeTreeFs.write(file, data, opts)) }
    const failed = cursorPut(second.dir, wantedOf(second), partly, how(second))
    const half = fs.readdirSync(second.local)
    assert.equal(half.length, 1)
    assert.match(failed.problem, /could not be built/)
    assert.equal(failed.problem.includes(path.join(second.local, half[0])), true)
    assert.deepEqual(staged(second), [])
  })

  it('says that it took the folder out when the old one cannot be put back either', () => {
    const w = world()
    placed(w)
    let moves = 0
    const failing: TreeFs = { ...nodeTreeFs, rename: (from, to) => ((moves += 1) >= 2 ? (() => { throw new Error('EPERM') })() : nodeTreeFs.rename(from, to)) }
    const done = cursorPut(w.dir, wantedOf(w), failing, how(w))
    assert.match(done.problem, /EPERM/)
    assert.deepEqual([done.acted, done.removed], [true, true])
    assert.equal(fs.existsSync(w.dir), false)
    // The row names the folder that was there: it stays until the owner acts, also through the next run.
    const kept = fs.readdirSync(w.local).filter((name) => name.endsWith('.old'))
    assert.equal(kept.length, 1)
    assert.equal(done.problem.includes(path.join(w.local, kept[0])), true)
    assert.deepEqual(staged(w), [])
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [kept[0], 'mentat'].sort())
    assert.deepEqual(files(path.join(w.local, kept[0])), PLACED)
  })

  it('never deletes a folder for its name and its age: only what its own record names, and only after it was verified', () => {
    const w = world()
    fs.mkdirSync(w.local, { recursive: true })
    const named = ['.mentat.tmp-' + UUID, `.mentat.tmp-${UUID}.old`, '.mentat.tmp-notes'].map((name) => path.join(w.local, name))
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    for (const one of named) {
      fs.mkdirSync(one)
      fs.writeFileSync(path.join(one, 'mine.txt'), 'the owner\'s')
      fs.utimesSync(one, old, old)
    }
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [...named.map((one) => path.basename(one)), 'mentat'].sort())
    for (const one of named) assert.equal(fs.readFileSync(path.join(one, 'mine.txt'), 'utf8'), 'the owner\'s')
  })

  it('clears a staging folder its record names when every file in it is one it places, and leaves one that holds anything else', () => {
    const w = world()
    const own = path.join(w.local, '.mentat.tmp-' + UUID)
    const mixed = path.join(w.local, '.mentat.tmp-1' + UUID.slice(1))
    for (const one of [own, mixed]) {
      fs.mkdirSync(path.join(one, 'skills', 'tdd'), { recursive: true })
      fs.writeFileSync(path.join(one, 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
    }
    fs.writeFileSync(path.join(mixed, 'mine.txt'), 'saved here by another')
    ledgerOf(w).write([own, mixed].map((one) => ({ dir: w.local, name: path.basename(one), kind: 'staging' as const })))
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [path.basename(mixed), 'mentat'].sort())
    assert.equal(fs.readFileSync(path.join(mixed, 'mine.txt'), 'utf8'), 'saved here by another')
    // What could not be verified is the owner's from now on: the record names it no more.
    assert.deepEqual(staged(w), [])
  })

  it('clears a folder it set aside only while that still has the fingerprint it was moved with', () => {
    const w = world()
    placed(w)
    const print = printOf(w)
    const same = path.join(w.local, `.mentat.tmp-${UUID}.old`)
    const changed = path.join(w.local, `.mentat.tmp-1${UUID.slice(1)}.old`)
    fs.cpSync(w.dir, same, { recursive: true })
    fs.cpSync(w.dir, changed, { recursive: true })
    for (const one of [same, changed]) {
      fs.chmodSync(one, 0o700)
      for (const sub of ['.claude-plugin', 'skills', path.join('skills', 'tdd')]) fs.chmodSync(path.join(one, sub), 0o700)
    }
    assert.equal(treeFingerprint(same, nodeTreeFs).hash, print)
    fs.writeFileSync(path.join(changed, 'mine.txt'), 'x')
    ledgerOf(w).write([same, changed].map((one) => ({ dir: w.local, name: path.basename(one), kind: 'aside' as const, fingerprint: print })))
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [path.basename(changed), 'mentat'].sort())
    assert.deepEqual(staged(w), [])
  })

  it('puts the name of a folder on record before it makes it, and takes it off once the folder is gone', () => {
    const w = world()
    const seenAtFirstWrite: string[][] = []
    const watching: TreeFs = {
      ...nodeTreeFs,
      write: (file, data, opts) => {
        if (file.startsWith(w.local) && !seenAtFirstWrite.length) seenAtFirstWrite.push(staged(w).map((one) => `${one.kind}:${path.dirname(path.relative(w.local, file)).split(path.sep)[0] === one.name}`))
        nodeTreeFs.write(file, data, opts)
      }
    }
    assert.equal(cursorPut(w.dir, wantedOf(w), watching, how(w)).problem, '')
    assert.deepEqual(seenAtFirstWrite, [['staging:true']])
    assert.deepEqual(staged(w), [])
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('places nothing while its record of staged folders cannot be used, and deletes nothing by a record that names anything else', () => {
    const w = world()
    fs.mkdirSync(w.dir, { recursive: true })
    fs.writeFileSync(path.join(w.dir, 'mine.txt'), 'x')
    for (const text of ['{', JSON.stringify({ schema: 1, entries: [{ dir: w.local, name: 'mentat', kind: 'staging' }] }), JSON.stringify({ schema: 1, entries: [{ dir: w.local, name: '../local/mentat', kind: 'aside', fingerprint: `2:${'a'.repeat(64)}` }] })]) {
      fs.writeFileSync(path.join(stateOf(w), CURSOR_STAGING_FILE), text)
      const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
      assert.deepEqual([done.acted, done.problem !== ''], [false, true], text)
      assert.equal(cursorRemove(w.dir, nodeTreeFs, how(w)).acted, false, text)
      assert.deepEqual(files(w.dir), ['mine.txt'], text)
    }
  })

  it('does not lose a file saved into the folder between its last look and the move: the folder is back as it was', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    let moves = 0
    const racing: TreeFs = {
      ...nodeTreeFs,
      rename: (from, to) => {
        if ((moves += 1) === 1) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'the owner\'s')
        nodeTreeFs.rename(from, to)
      }
    }
    const done = cursorPut(w.dir, wantedOf(w), racing, gateOf(w, stored))
    assert.match(done.problem, /changed/)
    assert.deepEqual([done.acted, done.removed], [false, undefined])
    assert.equal(fs.readFileSync(path.join(w.dir, 'saved-meanwhile.md'), 'utf8'), 'the owner\'s')
    assert.equal(fs.readFileSync(path.join(w.dir, 'plugin.json'), 'utf8'), '{"name":"mentat","version":"0.1.0"}')
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
    assert.deepEqual(staged(w), [])
  })

  it('keeps the folder it set aside when that cannot be deleted, says where it is, and never deletes it later', () => {
    const w = world()
    placed(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    const done = cursorPut(w.dir, wantedOf(w), { ...nodeTreeFs, remove: (target) => (target.endsWith('.old') ? undefined : nodeTreeFs.remove(target)) }, how(w))
    const kept = fs.readdirSync(w.local).filter((name) => name.endsWith('.old'))
    assert.equal(kept.length, 1)
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.equal((done.note ?? '').includes(path.join(w.local, kept[0])), true)
    assert.deepEqual(staged(w), [])
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [kept[0], 'mentat'].sort())
  })

  it('does with each folder on its record only what the state of that record allows', () => {
    const name = (n: number, old = false): string => `.mentat.tmp-${n}${UUID.slice(1)}${old ? '.old' : ''}`
    const rows: { what: string; entry: (print: string) => Omit<StagedFolder, 'dir'>; make?: 'own' | 'changed' | 'partial'; left: boolean }[] = [
      { what: 'on record, not made', entry: () => ({ name: name(1), kind: 'staging' }), left: false },
      { what: 'building, only files Mentat places', entry: () => ({ name: name(2), kind: 'staging' }), make: 'partial', left: false },
      { what: 'building, with anything else', entry: () => ({ name: name(3), kind: 'staging' }), make: 'changed', left: true },
      { what: 'built and verified, unchanged', entry: (print) => ({ name: name(4), kind: 'staging', fingerprint: print }), make: 'own', left: false },
      { what: 'built and verified, changed since', entry: (print) => ({ name: name(5), kind: 'staging', fingerprint: print }), make: 'partial', left: true },
      { what: 'moved, not verified: never deleted, whatever it holds', entry: () => ({ name: name(6, true), kind: 'aside' }), make: 'own', left: true },
      { what: 'moved, not verified, and gone', entry: () => ({ name: name(7, true), kind: 'aside' }), left: false },
      { what: 'moved and verified, unchanged', entry: (print) => ({ name: name(8, true), kind: 'aside', fingerprint: print }), make: 'own', left: false },
      { what: 'moved and verified, changed since', entry: (print) => ({ name: name(9, true), kind: 'aside', fingerprint: print }), make: 'changed', left: true }
    ]
    for (const row of rows) {
      const w = world()
      placed(w)
      const print = printOf(w)
      const entry = row.entry(print)
      const at = path.join(w.local, entry.name)
      if (row.make) {
        fs.cpSync(w.dir, at, { recursive: true })
        for (const sub of ['', '.claude-plugin', 'skills', path.join('skills', 'tdd')]) fs.chmodSync(path.join(at, sub), 0o700)
        if (row.make === 'own') assert.equal(treeFingerprint(at, nodeTreeFs).hash, print, row.what)
        if (row.make === 'changed') fs.writeFileSync(path.join(at, 'mine.txt'), 'x')
        if (row.make === 'partial') fs.rmSync(path.join(at, 'plugin.json'))
      }
      ledgerOf(w).write([{ ...entry, dir: w.local }])
      const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, print))
      assert.deepEqual([done.problem, done.acted], ['', true], row.what)
      assert.equal(fs.existsSync(at), row.left, row.what)
      // Left, it is the owner's: off the record, and the owner is told where it is.
      assert.deepEqual(staged(w), [], row.what)
      assert.equal((done.note ?? '').includes(at), row.left, row.what)
    }
  })

  it('refuses a place that is no folder, and a wanted tree that is empty', () => {
    const w = world()
    assert.equal(cursorPut('', wantedOf(w), nodeTreeFs, how(w)).acted, false)
    const none = cursorPut(w.dir, new Map(), nodeTreeFs, how(w))
    assert.deepEqual([none.acted, none.problem !== ''], [false, true])
    assert.equal(fs.existsSync(w.dir), false)
  })
})

describe('Cursor: reading the folder back', () => {
  it('finds a file that was added, changed or taken out, and a link', () => {
    const w = world()
    const changes: Array<[string, () => void]> = [
      ['added', () => fs.writeFileSync(path.join(w.dir, 'more.txt'), 'x')],
      ['changed', () => fs.writeFileSync(path.join(w.dir, 'plugin.json'), '{}')],
      ['taken out', () => fs.rmSync(path.join(w.dir, '.mcp.json'))],
      ['a link', () => fs.symlinkSync(w.copy, path.join(w.dir, 'link'))],
      ['an empty folder', () => fs.mkdirSync(path.join(w.dir, 'empty'))]
    ]
    for (const [what, change] of changes) {
      fs.rmSync(w.dir, { recursive: true, force: true })
      placed(w)
      change()
      const back = cursorReadBack(w.dir, () => wantedOf(w), nodeTreeFs)
      assert.notEqual(back.problem, '', what)
      assert.equal(back.fingerprint, undefined, what)
    }
  })

  it('never throws: a copy that cannot be read is a problem', () => {
    const w = world()
    placed(w)
    const back = cursorReadBack(w.dir, () => { throw new Error('gone') }, nodeTreeFs)
    assert.match(back.problem, /gone/)
  })
})

describe('Cursor: when the folder may be replaced or removed', () => {
  it('is free while nothing is there, whatever is on record', () => {
    const w = world()
    for (const stored of [undefined, NO_FINGERPRINT, `2:${'a'.repeat(64)}`]) assert.deepEqual(cursorBar(stored, seenOf(w), now(w)), { problem: '', unknown: false })
  })

  it('leaves a folder Mentat never placed, and says that it is known', () => {
    const w = world()
    fs.mkdirSync(w.dir, { recursive: true })
    const bar = cursorBar(undefined, seenOf(w), now(w))
    assert.match(bar.problem, /not Mentat's/)
    assert.equal(bar.unknown, false)
  })

  it('is free for the folder it placed, and not once anything in it changed', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    assert.equal(cursorBar(stored, seenOf(w), now(w)).problem, '')
    fs.writeFileSync(path.join(w.dir, 'skills', 'tdd', 'SKILL.md'), '# mine\n')
    const bar = cursorBar(stored, seenOf(w), now(w))
    assert.match(bar.problem, /changed since Mentat placed it/)
    assert.equal(bar.unknown, false)
  })

  it('cannot tell for a folder with no verified install on record', () => {
    const w = world()
    placed(w)
    const bar = cursorBar(NO_FINGERPRINT, seenOf(w), now(w))
    assert.equal(bar.unknown, true)
    assert.notEqual(bar.problem, '')
  })

  it('takes the folder of a run that was not finished for its own only when it is what that run places', () => {
    const w = world()
    placed(w)
    const landed = () => cursorReadBack(w.dir, () => wantedOf(w), nodeTreeFs).problem
    assert.equal(cursorBar(NO_FINGERPRINT, seenOf(w), now(w), { landed }).problem, '')
    fs.writeFileSync(path.join(w.dir, 'more.txt'), 'x')
    const bar = cursorBar(NO_FINGERPRINT, seenOf(w), now(w), { landed })
    assert.equal(bar.unknown, true)
    assert.match(bar.problem, /not finished/)
  })

  it('leaves a link or a file under the name, as known not to be its own', () => {
    const w = world()
    fs.mkdirSync(w.local, { recursive: true })
    fs.symlinkSync(w.copy, w.dir)
    for (const stored of [undefined, NO_FINGERPRINT, `2:${'a'.repeat(64)}`]) {
      const bar = cursorBar(stored, seenOf(w), now(w))
      assert.match(bar.problem, /not a folder/)
      assert.equal(bar.unknown, false)
    }
  })
})

describe('Cursor: taking the folder out', () => {
  it('removes it whole', () => {
    const w = world()
    placed(w)
    const done = cursorRemove(w.dir, nodeTreeFs, how(w))
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, true])
    assert.equal(fs.existsSync(w.dir), false)
    assert.equal(fs.existsSync(w.local), true)
  })

  it('has nothing to do where nothing is', () => {
    const w = world()
    const done = cursorRemove(w.dir, nodeTreeFs, how(w))
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, undefined])
  })

  it('looks at its record of folders beside the place first: names what it cannot stand behind, clears what is its own, and removes nothing by a record it cannot use', () => {
    // The place is empty, and a folder a stopped run moved and never verified is beside it.
    const w = world()
    placed(w)
    const stored = printOf(w)
    const moved = path.join(w.local, `.mentat.tmp-${UUID}.old`)
    fs.renameSync(w.dir, moved)
    fs.writeFileSync(path.join(moved, 'saved-meanwhile.md'), 'the owner\'s')
    ledgerOf(w).write([{ dir: w.local, name: path.basename(moved), kind: 'aside' }])
    const done = cursorRemove(w.dir, nodeTreeFs, gateOf(w, stored), wantedOf(w))
    assert.deepEqual([done.problem, done.acted], ['', true])
    assert.equal((done.note ?? '').includes(moved), true)
    assert.equal(fs.existsSync(path.join(moved, 'saved-meanwhile.md')), true)
    // Folders that are Mentat's own by their record go, with the plugin's folder or without one.
    for (const withPlugin of [false, true]) {
      const own = world()
      placed(own)
      const print = printOf(own)
      const aside = path.join(own.local, `.mentat.tmp-${UUID}.old`)
      const built = path.join(own.local, `.mentat.tmp-1${UUID.slice(1)}`)
      fs.cpSync(own.dir, aside, { recursive: true })
      fs.cpSync(own.dir, built, { recursive: true })
      for (const one of [aside, built]) for (const sub of ['', '.claude-plugin', 'skills', path.join('skills', 'tdd')]) fs.chmodSync(path.join(one, sub), 0o700)
      if (!withPlugin) fs.rmSync(own.dir, { recursive: true })
      ledgerOf(own).write([{ dir: own.local, name: path.basename(aside), kind: 'aside', fingerprint: print }, { dir: own.local, name: path.basename(built), kind: 'staging' }])
      const out = cursorRemove(own.dir, nodeTreeFs, gateOf(own, print), wantedOf(own))
      assert.deepEqual([out.problem, out.note, fs.readdirSync(own.local), staged(own)], ['', undefined, [], []], String(withPlugin))
    }
    // A record that cannot be used: nothing is removed, with the folder there and without it.
    for (const withPlugin of [false, true]) {
      const lost = world()
      placed(lost)
      if (!withPlugin) fs.rmSync(lost.dir, { recursive: true })
      fs.writeFileSync(path.join(stateOf(lost), CURSOR_STAGING_FILE), '{ "schema": 1, "entries": "none" }')
      const out = cursorRemove(lost.dir, nodeTreeFs, how(lost), wantedOf(lost))
      assert.match(out.problem, /cannot be used/, String(withPlugin))
      assert.deepEqual([out.acted, fs.existsSync(lost.dir)], [false, withPlugin])
    }
  })

  it('asks right before, and removes nothing when the answer is no', () => {
    const w = world()
    placed(w)
    const done = cursorRemove(w.dir, nodeTreeFs, how(w, () => 'changed'))
    assert.deepEqual([done.problem, done.acted], ['changed', false])
    assert.deepEqual(files(w.dir), PLACED)
  })

  it('does not delete a file saved into the folder between its last look and the removal: the folder is back as it was', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    const racing: TreeFs = {
      ...nodeTreeFs,
      rename: (from, to) => {
        if (from === w.dir) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'the owner\'s')
        nodeTreeFs.rename(from, to)
      }
    }
    const done = cursorRemove(w.dir, racing, gateOf(w, stored))
    assert.match(done.problem, /changed/)
    assert.deepEqual([done.acted, done.removed], [false, undefined])
    assert.deepEqual(files(w.dir), [...PLACED, 'saved-meanwhile.md'].sort())
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
    assert.deepEqual(staged(w), [])
  })

  it('leaves the folder under the name it was moved to when it changed and the place is taken, and says where it is', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    const racing: TreeFs = {
      ...nodeTreeFs,
      rename: (from, to) => {
        if (from === w.dir) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'x')
        nodeTreeFs.rename(from, to)
        if (from === w.dir) fs.mkdirSync(w.dir)
      }
    }
    const done = cursorRemove(w.dir, racing, gateOf(w, stored))
    const kept = fs.readdirSync(w.local).filter((name) => name.endsWith('.old'))
    assert.equal(kept.length, 1)
    assert.equal(done.problem.includes(path.join(w.local, kept[0])), true)
    assert.equal(done.acted, true)
    assert.equal(fs.existsSync(path.join(w.local, kept[0], 'saved-meanwhile.md')), true)
    assert.deepEqual(staged(w), [])
  })

  it('says where the folder is when it was moved away and could not be deleted', () => {
    const w = world()
    placed(w)
    const done = cursorRemove(w.dir, { ...nodeTreeFs, remove: () => undefined }, how(w))
    const kept = fs.readdirSync(w.local).filter((name) => name.endsWith('.old'))
    assert.equal(done.problem.includes(path.join(w.local, kept[0] ?? 'none')), true)
    assert.deepEqual([done.acted, done.removed, fs.existsSync(w.dir)], [true, true, false])
    assert.deepEqual(staged(w), [])
  })
})

describe('Cursor: a worker that stops in the middle', () => {
  class Stopped extends Error {}
  const OWNERS = 'saved-meanwhile.md'
  const found = (dir: string): string[] => (fs.existsSync(dir) ? files(dir).filter((file) => file.endsWith(OWNERS)) : [])

  /**
   * A worker that is gone after `allowed` steps (a write of the record, a rename, a delete): the
   * next step and every call after it fail, so that no cleanup of the stopped run does anything.
   * `saves`: the owner's program saves a file into the plugin folder right after the gate looked
   * at it there and before anything else happens.
   */
  function stopping(w: World, stored: string, allowed: number, saves: boolean): { tfs: TreeFs; how: CursorHow; dead: () => boolean; saved: () => boolean } {
    let steps = 0
    let dead = false
    let saved = !saves
    const alive = (): void => {
      if (dead) throw new Stopped('stopped')
    }
    const step = (): void => {
      alive()
      if ((steps += 1) > allowed) {
        dead = true
        throw new Stopped('stopped')
      }
    }
    const gate = gateOf(w, stored)
    const tfs: TreeFs = {
      ...nodeTreeFs,
      kind: (target) => (alive(), nodeTreeFs.kind(target)),
      list: (dir) => (alive(), nodeTreeFs.list(dir)),
      read: (file) => (alive(), nodeTreeFs.read(file)),
      readBounded: (file, limit) => (alive(), nodeTreeFs.readBounded!(file, limit)),
      mode: (target) => (alive(), nodeTreeFs.mode!(target)),
      write: (file, data, opts) => (alive(), nodeTreeFs.write(file, data, opts)),
      rename: (from, to) => (step(), nodeTreeFs.rename(from, to)),
      remove: (target) => (step(), nodeTreeFs.remove(target))
    }
    const how: CursorHow = {
      owns: (at) => {
        alive()
        const out = gate.owns(at)
        if (!saved && at === w.dir && !out.problem) {
          saved = true
          fs.writeFileSync(path.join(w.dir, OWNERS), 'the owner\'s')
        }
        return out
      },
      ledger: { read: () => (alive(), gate.ledger.read()), write: (entries) => (step(), gate.ledger.write(entries)) }
    }
    return { tfs, how, dead: () => dead, saved: () => saves && saved }
  }

  for (const [act, after] of [['put', 'put'], ['remove', 'put'], ['put', 'remove'], ['remove', 'remove']] as const) {
    it(`never loses a file saved into the folder, wherever a ${act} stops and whatever a later ${after} finds`, () => {
      let stops = 0
      for (let allowed = 0; ; allowed += 1) {
        const w = world()
        placed(w)
        const stored = printOf(w)
        fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
        const run = stopping(w, stored, allowed, true)
        if (act === 'put') cursorPut(w.dir, wantedOf(w), run.tfs, run.how)
        else cursorRemove(w.dir, run.tfs, run.how)
        // A run that stopped before the gate looked at the folder: nobody saved anything yet.
        const there = run.saved() ? 1 : 0
        assert.equal(found(w.local).length, there, `${act} stopped after ${allowed} steps`)
        // Later runs, with the worker back: what the stopped one left is never deleted with the owner's file in it.
        for (const pass of [1, 2]) {
          const later = after === 'put' ? cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, stored)) : cursorRemove(w.dir, nodeTreeFs, gateOf(w, stored), wantedOf(w))
          assert.equal(found(w.local).length, there, `${act} stopped after ${allowed} steps, later run ${pass}`)
          if (pass > 1) continue
          // And the first of them says where every folder is that stays beside the plugin's place: no folder is left that nothing names.
          const said = `${later.problem} ${later.note ?? ''}`
          for (const name of fs.readdirSync(w.local).filter((one) => one !== 'mentat')) assert.equal(said.includes(path.join(w.local, name)), true, `${act} stopped after ${allowed} steps: nothing names ${name}`)
        }
        if (!run.dead()) break
        stops += there
        assert.ok(stops < 40, 'the run never ends')
      }
      // Stops with the owner's file in the folder: after the record took the name, after the move, after the move back.
      assert.ok(stops >= 2, `${stops} stops`)
    })
  }

  for (const act of ['put', 'remove'] as const) {
    it(`leaves the plugin folder or a folder a later run can stand behind, wherever a ${act} stops without anybody else writing`, () => {
      for (let allowed = 0; ; allowed += 1) {
        const w = world()
        placed(w)
        const stored = printOf(w)
        const run = stopping(w, stored, allowed, false)
        if (act === 'put') cursorPut(w.dir, wantedOf(w), run.tfs, run.how)
        else cursorRemove(w.dir, run.tfs, run.how)
        const later = cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, stored))
        assert.deepEqual([later.problem, later.acted], ['', true], `${act} stopped after ${allowed} steps`)
        assert.equal(printOf(w), stored)
        // Nothing stays on the record, and what stays beside the place is at most the one folder that was moved and never verified.
        assert.deepEqual(staged(w), [])
        const beside = fs.readdirSync(w.local).filter((name) => name !== 'mentat')
        assert.ok(beside.length <= 1 && beside.every((name) => name.endsWith('.old') && (later.note ?? '').includes(name)), `${act} stopped after ${allowed} steps: ${beside.join(', ')}`)
        if (!run.dead()) break
        assert.ok(allowed < 40, 'the run never ends')
      }
    })
  }

  it('moves a folder that is not its own back before it takes it off its record', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    const gate = gateOf(w, stored)
    const order: string[] = []
    const how: CursorHow = {
      // The owner's program saves a file right after the gate looked at the folder in its place.
      owns: (at) => {
        const out = gate.owns(at)
        if (at === w.dir && !fs.existsSync(path.join(w.dir, OWNERS))) fs.writeFileSync(path.join(w.dir, OWNERS), 'the owner\'s')
        return out
      },
      ledger: { read: gate.ledger.read, write: (entries) => (order.push(`record ${entries.length}`), gate.ledger.write(entries)) }
    }
    const tfs: TreeFs = { ...nodeTreeFs, rename: (from, to) => (order.push(to === w.dir ? 'back' : 'out'), nodeTreeFs.rename(from, to)) }
    const done = cursorRemove(w.dir, tfs, how)
    assert.match(done.problem, /changed since Mentat placed it/)
    assert.deepEqual(order, ['record 1', 'out', 'back', 'record 0'])
    assert.deepEqual([fs.readdirSync(w.local), found(w.local).length, staged(w)], [['mentat'], 1, []])
  })

  it('never deletes a folder it moved and could not verify, also when it could neither take it off its record nor move it back', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    const gate = gateOf(w, stored)
    let writes = 0
    let saved = false
    const how: CursorHow = {
      owns: (at) => {
        const out = gate.owns(at)
        if (!saved && at === w.dir) {
          saved = true
          fs.writeFileSync(path.join(w.dir, OWNERS), 'the owner\'s')
        }
        return out
      },
      // The record takes the name of the folder to move, and nothing after that.
      ledger: { read: gate.ledger.read, write: (entries) => ((writes += 1) > 1 ? (() => { throw new Error('ENOSPC') })() : gate.ledger.write(entries)) }
    }
    const taken: TreeFs = {
      ...nodeTreeFs,
      rename: (from, to) => {
        nodeTreeFs.rename(from, to)
        if (from === w.dir) fs.mkdirSync(w.dir)
      }
    }
    const done = cursorRemove(w.dir, taken, how)
    assert.notEqual(done.problem, '')
    assert.equal(staged(w).length, 1)
    fs.rmdirSync(w.dir)
    for (const pass of [1, 2]) {
      const later = cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, stored))
      assert.equal(found(w.local).length, 1, `later run ${pass}`)
      if (pass === 1) assert.equal((later.note ?? '').includes(path.join(w.local, path.dirname(found(w.local)[0]))), true)
    }
    assert.deepEqual(staged(w), [])
  })
})

describe('Cursor: a folder that was left to the owner', () => {
  /** A file is saved into the folder right before it is moved out, and its place is taken right after: it is not Mentat's any more, and cannot go back. */
  const racing = (w: World): TreeFs => ({
    ...nodeTreeFs,
    rename: (from, to) => {
      if (from === w.dir) fs.writeFileSync(path.join(from, 'saved-meanwhile.md'), 'the owner\'s')
      nodeTreeFs.rename(from, to)
      if (from === w.dir) fs.mkdirSync(path.join(w.dir, 'another'), { recursive: true })
    }
  })
  const keptIn = (w: World): string[] => fs.readdirSync(w.local).filter((name) => name !== 'mentat')

  for (const act of ['put', 'remove'] as const) {
    it(`stays on the record, and is named by every later run, until the owner's row is known to name it (${act})`, () => {
      const w = world()
      placed(w)
      const stored = printOf(w)
      fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
      const first = act === 'put' ? cursorPut(w.dir, wantedOf(w), racing(w), gateOf(w, stored)) : cursorRemove(w.dir, racing(w), gateOf(w, stored), wantedOf(w))
      const [name] = keptIn(w)
      assert.equal(keptIn(w).length, 1)
      assert.equal(first.problem.includes(path.join(w.local, name)), true)
      // The worker stops here: what the run said was never stored. The record still has the folder.
      assert.deepEqual([leftOf(w), staged(w)], [[name], []])
      for (const later of ['put', 'remove', 'put'] as const) {
        const out = later === 'put' ? cursorPut(w.dir, wantedOf(w), nodeTreeFs, gateOf(w, stored)) : cursorRemove(w.dir, nodeTreeFs, gateOf(w, stored), wantedOf(w))
        assert.equal(`${out.problem} ${out.note ?? ''}`.includes(path.join(w.local, name)), true, later)
        assert.deepEqual([leftOf(w), fs.existsSync(path.join(w.local, name, 'saved-meanwhile.md'))], [[name], true], later)
      }
      // A row that does not name it changes nothing; one that does takes it off the record, and the folder stays.
      cursorTold(ledgerOf(w), 'The plugin folder was changed.')
      assert.deepEqual(leftOf(w), [name])
      cursorTold(ledgerOf(w), `What was in the plugin's place is now ~/.cursor/plugins/local/${name}, where Mentat leaves it`)
      assert.deepEqual(leftOf(w), [])
      const quiet = cursorRemove(w.dir, nodeTreeFs, gateOf(w, stored), wantedOf(w))
      assert.equal(`${quiet.problem} ${quiet.note ?? ''}`.includes(name), false)
      assert.equal(fs.existsSync(path.join(w.local, name, 'saved-meanwhile.md')), true)
    })
  }

  it('comes off the record without a word once the owner deleted it, and is never deleted by Mentat', () => {
    const w = world()
    placed(w)
    const stored = printOf(w)
    cursorRemove(w.dir, racing(w), gateOf(w, stored), wantedOf(w))
    const [name] = keptIn(w)
    // A folder that is, file for file, Mentat's own all the same: left is left.
    fs.rmSync(path.join(w.local, name, 'saved-meanwhile.md'))
    fs.rmSync(w.dir, { recursive: true })
    assert.equal(cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w)).problem, '')
    assert.deepEqual([keptIn(w), leftOf(w)], [[name], [name]])
    fs.rmSync(path.join(w.local, name), { recursive: true })
    const out = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
    assert.deepEqual([out.problem, out.note, leftOf(w)], ['', undefined, []])
  })

  it('is on the record for every folder a run could not clear: the one it built, the one it set aside, one of an earlier run', () => {
    const w = world()
    placed(w)
    fs.writeFileSync(path.join(w.copy, 'plugin.json'), '{"name":"mentat","version":"0.2.0"}')
    // The folder set aside cannot be deleted.
    const done = cursorPut(w.dir, wantedOf(w), { ...nodeTreeFs, remove: (target) => (target.endsWith('.old') ? undefined : nodeTreeFs.remove(target)) }, how(w))
    assert.equal(done.problem, '')
    assert.deepEqual(leftOf(w), keptIn(w))
    assert.equal(leftOf(w).length, 1)
    // Told once and stored: off the record, and no later run names or deletes it.
    cursorTold(ledgerOf(w), done.note ?? '')
    assert.deepEqual(leftOf(w), [])
    const later = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
    assert.deepEqual([later.note, keptIn(w).length], [undefined, 1])
  })
})

describe('Cursor: the record of the folders beside the plugin', () => {
  const nameOf = (index: number): string => `.mentat.tmp-${String(index).padStart(8, '0')}${UUID.slice(8)}`
  const entries = (count: number, dir: string): StagedFolder[] => Array.from({ length: count }, (_, index) => ({ dir, name: nameOf(index), kind: 'staging' as const }))
  const fileOf = (w: World): string => path.join(stateOf(w), CURSOR_STAGING_FILE)

  it('never writes more folders than it reads, and keeps the record it has', () => {
    const w = world()
    const ledger = ledgerOf(w)
    ledger.write(entries(64, w.local))
    assert.equal(ledger.read().length, 64)
    const before = fs.readFileSync(fileOf(w), 'utf8')
    assert.throws(() => ledger.write(entries(65, w.local)), /more than 64 folders/)
    assert.equal(fs.readFileSync(fileOf(w), 'utf8'), before)
    assert.equal(ledger.read().length, 64)
  })

  it('never writes a record larger than it reads, and keeps the record it has', () => {
    const w = world()
    const ledger = ledgerOf(w)
    const sized = (extra: number): StagedFolder[] => entries(1, `${path.parse(w.local).root}${'d'.repeat(extra)}`)
    const sizeOf = (list: StagedFolder[]): number => {
      ledger.write(list)
      return fs.statSync(fileOf(w)).size
    }
    // A folder name long enough that the record is exactly as large as the reader takes, then one byte more.
    const fits = sized(1 + 64 * 1024 - sizeOf(sized(1)))
    assert.equal(sizeOf(fits), 64 * 1024)
    assert.deepEqual(ledger.read(), fits)
    const before = fs.readFileSync(fileOf(w), 'utf8')
    assert.throws(() => ledger.write(sized(fits[0].dir.length)), /too large/)
    assert.equal(fs.readFileSync(fileOf(w), 'utf8'), before)
    assert.deepEqual(ledger.read(), fits)
  })

  it('places nothing when the name of a new folder does not fit on the record, and leaves the record readable', () => {
    const w = world()
    // Folders of another place fill the record: this run clears none of them.
    ledgerOf(w).write(entries(64, path.join(w.home, 'elsewhere')))
    const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, how(w))
    assert.match(done.problem, /more than 64 folders/)
    assert.deepEqual([done.acted, fs.existsSync(w.local), staged(w).length], [false, false, 64])
  })
})

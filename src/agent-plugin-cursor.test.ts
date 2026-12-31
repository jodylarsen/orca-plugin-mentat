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
import { cursorBar, cursorPluginDir, cursorPut, cursorReadBack, cursorRecord, cursorRemove, cursorWanted } from './agent-plugin-cursor'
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
const free = (): string => ''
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
  const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, free)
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

  it('puts a new folder in the place of the old one, whole', () => {
    const w = world()
    placed(w)
    fs.writeFileSync(path.join(w.copy, 'skills', 'tdd', 'SKILL.md'), '# tdd, new\n')
    fs.rmSync(path.join(w.copy, '.mcp.json'))
    fs.mkdirSync(path.join(w.copy, 'skills', 'pr'))
    fs.writeFileSync(path.join(w.copy, 'skills', 'pr', 'SKILL.md'), '# pr\n')
    const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, free)
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, undefined])
    assert.deepEqual(files(w.dir), ['.claude-plugin/plugin.json', 'plugin.json', 'skills/pr/SKILL.md', 'skills/tdd/SKILL.md'])
    assert.equal(fs.readFileSync(path.join(w.dir, 'skills', 'tdd', 'SKILL.md'), 'utf8'), '# tdd, new\n')
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('asks once more right before it touches what is there, and changes nothing when the answer is no', () => {
    const w = world()
    fs.mkdirSync(w.dir, { recursive: true })
    fs.writeFileSync(path.join(w.dir, 'mine.txt'), 'the owner\'s')
    const done = cursorPut(w.dir, wantedOf(w), nodeTreeFs, () => 'it is not Mentat\'s')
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
    const done = cursorPut(w.dir, wantedOf(w), failing, free)
    assert.match(done.problem, /EPERM/)
    assert.deepEqual([done.acted, done.removed], [true, undefined])
    assert.equal(printOf(w), before)
    assert.deepEqual(fs.readdirSync(w.local), ['mentat'])
  })

  it('says that it took the folder out when the old one cannot be put back either', () => {
    const w = world()
    placed(w)
    let moves = 0
    const failing: TreeFs = { ...nodeTreeFs, rename: (from, to) => ((moves += 1) >= 2 ? (() => { throw new Error('EPERM') })() : nodeTreeFs.rename(from, to)) }
    const done = cursorPut(w.dir, wantedOf(w), failing, free)
    assert.match(done.problem, /EPERM/)
    assert.deepEqual([done.acted, done.removed], [true, true])
    assert.equal(fs.existsSync(w.dir), false)
  })

  it('clears what an earlier run of its own left beside the folder once it is old, and nothing else', () => {
    const w = world()
    fs.mkdirSync(w.local, { recursive: true })
    const stale = path.join(w.local, '.mentat.tmp-01234567-89ab-cdef-0123-456789abcdef')
    const fresh = path.join(w.local, '.mentat.tmp-11234567-89ab-cdef-0123-456789abcdef.old')
    const owners = path.join(w.local, '.mentat.tmp-notes')
    for (const one of [stale, fresh, owners]) fs.mkdirSync(one)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(stale, old, old)
    fs.utimesSync(owners, old, old)
    placed(w)
    assert.deepEqual(fs.readdirSync(w.local).sort(), [path.basename(fresh), path.basename(owners), 'mentat'].sort())
  })

  it('refuses a place that is no folder, and a wanted tree that is empty', () => {
    const w = world()
    assert.equal(cursorPut('', wantedOf(w), nodeTreeFs, free).acted, false)
    const none = cursorPut(w.dir, new Map(), nodeTreeFs, free)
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
    const done = cursorRemove(w.dir, nodeTreeFs, free)
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, true])
    assert.equal(fs.existsSync(w.dir), false)
    assert.equal(fs.existsSync(w.local), true)
  })

  it('has nothing to do where nothing is', () => {
    const w = world()
    const done = cursorRemove(w.dir, nodeTreeFs, free)
    assert.deepEqual([done.problem, done.acted, done.removed], ['', true, undefined])
  })

  it('asks right before, and removes nothing when the answer is no', () => {
    const w = world()
    placed(w)
    const done = cursorRemove(w.dir, nodeTreeFs, () => 'changed')
    assert.deepEqual([done.problem, done.acted], ['changed', false])
    assert.deepEqual(files(w.dir), PLACED)
  })

  it('says so when the folder is still there afterwards', () => {
    const w = world()
    placed(w)
    const done = cursorRemove(w.dir, { ...nodeTreeFs, remove: () => undefined }, free)
    assert.match(done.problem, /still there/)
    assert.deepEqual([done.acted, done.removed], [true, undefined])
  })
})

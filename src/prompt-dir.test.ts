import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { proposalsDir, readApprovedRecord, resolveActivePrompt } from './prompt-approval'
import { resolvePromptDirSetting } from './prompt-dir'
import { defaultPaths, withPromptDir } from './supervisor-state'
import { approveCurrentPrompt, promptVersionFile, readPromptVersion, switchPromptVersion } from './prompt-versions'

const tempDirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// Fixtures are built under the temp folder, so they are absolute on every platform and name no account.
const HOME = path.resolve(path.join(os.tmpdir(), 'mentat-home-fixture'))
const FIXTURE_DIR = path.resolve(path.join(os.tmpdir(), 'mentat-prompts-fixture'))

describe('defaultPaths prompt folder', () => {
  it('is <home>/prompts/orca-supervisor when no folder is given', () => {
    const paths = defaultPaths(HOME)
    assert.equal(paths.promptDir, path.join(HOME, 'prompts/orca-supervisor'))
    assert.equal(paths.promptFile, path.join(HOME, 'prompts/orca-supervisor', 'current.txt'))
  })

  it('uses a given folder and leaves every other path alone', () => {
    const dir = FIXTURE_DIR
    const paths = defaultPaths(HOME, { promptDir: dir })
    assert.equal(paths.promptDir, dir)
    assert.equal(paths.promptFile, path.join(dir, 'current.txt'))
    assert.deepEqual({ ...paths, promptDir: '', promptFile: '' }, { ...defaultPaths(HOME), promptDir: '', promptFile: '' })
  })

  it('withPromptDir returns a copy and keeps the original', () => {
    const base = defaultPaths(HOME)
    const moved = withPromptDir(base, path.join(FIXTURE_DIR, 'p'))
    assert.equal(moved.promptFile, path.join(path.join(FIXTURE_DIR, 'p'), 'current.txt'))
    assert.equal(base.promptDir, path.join(HOME, 'prompts/orca-supervisor'))
    assert.equal(moved.stateDir, base.stateDir)
  })
})

describe('resolvePromptDirSetting', () => {
  it('uses the default for an unset, empty or blank setting, without an error', () => {
    for (const value of [undefined, null, '', '   ', '\t\n']) {
      assert.deepEqual(resolvePromptDirSetting(value, HOME), { dir: null }, JSON.stringify(value))
    }
  })

  it('takes an absolute path, trimmed and normalised', () => {
    const abs = FIXTURE_DIR
    assert.deepEqual(resolvePromptDirSetting(`  ${abs}  `, HOME), { dir: abs })
    assert.deepEqual(resolvePromptDirSetting(`${abs}${path.sep}.${path.sep}x${path.sep}..`, HOME), { dir: abs })
    assert.deepEqual(resolvePromptDirSetting(`${abs}${path.sep}`, HOME), { dir: abs })
  })

  it('expands ~/ with the home directory', () => {
    assert.deepEqual(resolvePromptDirSetting('~/Developer/prompts', HOME), { dir: path.join(HOME, 'Developer/prompts') })
    assert.deepEqual(resolvePromptDirSetting(' ~/a/../b ', HOME), { dir: path.join(HOME, 'b') })
  })

  it('refuses a relative path and says why', () => {
    for (const value of ['prompts', './prompts', '../prompts', 'a/b', '~user/x', '~', '.']) {
      const res = resolvePromptDirSetting(value, HOME)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /supervisorPromptDir/, value)
      assert.match(res.error ?? '', /absolute|~\//, value)
    }
  })

  it('refuses a NUL byte, a non-string, an over-long value, the home folder and a filesystem root', () => {
    const cases: unknown[] = [path.join(FIXTURE_DIR, 'a') + '\0b', 42, true, {}, `/${'a'.repeat(500)}`, '~/', '~/.', HOME, path.parse(HOME).root]
    for (const value of cases) {
      const res = resolvePromptDirSetting(value, HOME)
      assert.equal(res.dir, null, String(value).slice(0, 20))
      assert.ok(res.error, String(value).slice(0, 20))
    }
  })

  it('never echoes more than the setting name and a short quote of the value', () => {
    const res = resolvePromptDirSetting(`x${'y'.repeat(499)}`, HOME)
    assert.ok((res.error ?? '').length < 400)
  })

  it('handles Windows paths without POSIX assumptions', () => {
    const home = 'C:\\Users\\me'
    const w = path.win32
    assert.deepEqual(resolvePromptDirSetting('D:\\prompts\\sup', home, w), { dir: 'D:\\prompts\\sup' })
    assert.deepEqual(resolvePromptDirSetting('d:/prompts/./sup/', home, w), { dir: 'd:\\prompts\\sup' })
    assert.deepEqual(resolvePromptDirSetting('\\\\server\\share\\prompts', home, w), { dir: '\\\\server\\share\\prompts' })
    assert.deepEqual(resolvePromptDirSetting('~/prompts', home, w), { dir: 'C:\\Users\\me\\prompts' })
    assert.deepEqual(resolvePromptDirSetting('~\\prompts', home, w), { dir: 'C:\\Users\\me\\prompts' })
    assert.equal(resolvePromptDirSetting('prompts\\sup', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('C:', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('C:\\', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('/srv/prompts', home, w).dir, null, 'no drive: not absolute on Windows')
  })

  it('does not treat ~\\ as home on POSIX', () => {
    const res = resolvePromptDirSetting('~\\prompts', HOME, path.posix)
    assert.equal(res.dir, null)
  })
})

describe('a prompt folder that is a symlink', () => {
  /** A real folder holding v1 with current.txt as a relative link, and a link to that folder. */
  function linkedFolder(): { real: string; link: string } | null {
    const root = tempDir('mentat-promptdir-')
    const real = path.join(root, 'repo', 'prompts')
    const link = path.join(root, 'linked')
    fs.mkdirSync(real, { recursive: true })
    try {
      fs.symlinkSync(real, link, 'dir')
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM' || (err as NodeJS.ErrnoException).code === 'EACCES') return null
      throw err
    }
    return { real, link }
  }

  it('passes the realpath containment checks of approval and version switching', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const home = tempDir('mentat-promptdir-home-')
    const paths = defaultPaths(home, { promptDir: folders.link })
    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    const v1 = 'One. Check {cycle}, then write {completed_path}.'
    const v2 = 'Two. Check {cycle}, then write {completed_path}.'
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v1.txt'), v1, 'utf8')
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v2.txt'), v2, 'utf8')
    fs.symlinkSync('supervisor-prompt-v1.txt', path.join(folders.real, 'current.txt'))

    // The first look adopts the file current.txt links to; it is read through the linked folder.
    assert.equal(resolveActivePrompt(paths).text, v1)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')

    // An edit made outside Mentat is not used until the owner approves it (the containment check
    // compares the real folder with the real folder of the file current.txt resolves to).
    const edited = `${v1}\nEdited.`
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v1.txt'), edited, 'utf8')
    assert.equal(resolveActivePrompt(paths).text, v1)
    assert.ok(resolveActivePrompt(paths).warning)
    approveCurrentPrompt(shaOf(edited), paths)
    assert.equal(resolveActivePrompt(paths).text, edited)

    // Switching goes through promptVersionPath's containment check on the linked folder.
    const view = readPromptVersion('supervisor-prompt-v2', paths)
    switchPromptVersion('supervisor-prompt-v2', view.sha256, paths)
    assert.equal(fs.readlinkSync(path.join(folders.real, 'current.txt')), 'supervisor-prompt-v2.txt')
    assert.equal(resolveActivePrompt(paths).text, v2)
    assert.equal(promptVersionFile('supervisor-prompt-v1', paths), path.join(folders.link, 'supervisor-prompt-v1.txt'))
  })

  it('proposals live inside the linked folder', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const paths = defaultPaths(tempDir('mentat-promptdir-home-'), { promptDir: folders.link })
    assert.equal(proposalsDir(paths), path.join(folders.link, 'proposals'))
  })

  it('a current.txt that leaves the folder is still refused when the folder is a link', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const paths = defaultPaths(tempDir('mentat-promptdir-home-'), { promptDir: folders.link })
    const elsewhere = tempDir('mentat-promptdir-else-')
    fs.writeFileSync(path.join(elsewhere, 'v9.txt'), 'Nine. {cycle} {completed_path}', 'utf8')
    fs.symlinkSync(path.join(elsewhere, 'v9.txt'), path.join(folders.real, 'current.txt'))
    assert.throws(() => approveCurrentPrompt(shaOf('Nine. {cycle} {completed_path}'), paths), /outside the prompt directory/)
  })
})

function shaOf(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * How the real settings view makes a file where none is (`create`, only ever opencode's
 * configuration): through a private temporary file and a hard link, so that nothing another
 * program put under the file's name is ever written over or removed. Real files in a temporary folder.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { makeSettingsFiles, type SettingsFsApi } from './agent-plugin-allow-rule'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function target(): { dir: string; file: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-create-'))
  tempDirs.push(home)
  const dir = path.join(home, 'config', 'opencode')
  return { dir, file: path.join(dir, 'opencode.json') }
}
const DATA = Buffer.from('{ "skills": [] }\n')
const OTHERS = '{ "theme": "saved by another program" }'
/** Another program saves its own file under the name, as editors do: a new file moved into place. */
const savedByAnother = (file: string): void => {
  fs.writeFileSync(`${file}.other`, OTHERS)
  fs.renameSync(`${file}.other`, file)
}

describe('settings files: making a file where none is', () => {
  it('makes the file with its content, for the owner only, and leaves nothing beside it', () => {
    const { dir, file } = target()
    makeSettingsFiles().create!(file, DATA, 0o600)
    assert.equal(fs.readFileSync(file, 'utf8'), DATA.toString())
    assert.deepEqual(fs.readdirSync(dir), ['opencode.json'])
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(file).nlink, 1)
  })

  it('never opens the file\'s own name for writing: the content is whole before the name exists', () => {
    const { file } = target()
    const opened: string[] = []
    const api: SettingsFsApi = { ...fs, openSync: ((name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => (opened.push(String(name)), fs.openSync(name, flags, mode))) as typeof fs.openSync }
    makeSettingsFiles(api).create!(file, DATA, 0o600)
    assert.equal(opened.length, 1)
    assert.notEqual(opened[0], file)
    assert.equal(path.dirname(opened[0]), path.dirname(file))
  })

  it('does not remove a file another program saved under the name while its own write failed', () => {
    const { dir, file } = target()
    const api: SettingsFsApi = {
      ...fs,
      writeSync: (() => {
        savedByAnother(file)
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }) as typeof fs.writeSync
    }
    assert.throws(() => makeSettingsFiles(api).create!(file, DATA, 0o600), /ENOSPC/)
    assert.equal(fs.readFileSync(file, 'utf8'), OTHERS)
    assert.deepEqual(fs.readdirSync(dir), ['opencode.json'])
  })

  it('fails when anything has the name by the time the content is ready, and leaves it', () => {
    const { dir, file } = target()
    const api: SettingsFsApi = { ...fs, closeSync: ((fd: number) => (fs.closeSync(fd), savedByAnother(file))) as typeof fs.closeSync }
    assert.throws(() => makeSettingsFiles(api).create!(file, DATA, 0o600), /already there|EEXIST/)
    assert.equal(fs.readFileSync(file, 'utf8'), OTHERS)
    assert.deepEqual(fs.readdirSync(dir), ['opencode.json'])
    // A link under the name is something too, wherever it leads.
    const linked = target()
    fs.mkdirSync(linked.dir, { recursive: true })
    fs.symlinkSync(path.join(linked.dir, 'nowhere.json'), linked.file)
    assert.throws(() => makeSettingsFiles().create!(linked.file, DATA, 0o600), /already there|EEXIST/)
    assert.deepEqual(fs.readdirSync(linked.dir), ['opencode.json'])
  })

  it('makes no file where the file system gives no hard links, and says so', () => {
    const { dir, file } = target()
    const api: SettingsFsApi = { ...fs, linkSync: (() => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }) }) as typeof fs.linkSync }
    assert.throws(() => makeSettingsFiles(api).create!(file, DATA, 0o600), /hard link/)
    assert.deepEqual(fs.readdirSync(dir), [])
  })
})

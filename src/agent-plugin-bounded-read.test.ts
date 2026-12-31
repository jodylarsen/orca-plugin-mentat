/**
 * Review of the whole diff, round 6: a record or a settings file is opened once, looked at through
 * that descriptor and read from it, so that what takes its place between a look and a read (a FIFO,
 * a larger file) neither blocks the worker nor is read.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { makeSettingsFiles } from './agent-plugin-allow-rule'
import { readRegularFile } from './agent-plugin-bounded-read'
import { readToolRecord } from './agent-plugin-records'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-bounded-'))
  dirs.push(dir)
  return dir
}
const posix = process.platform !== 'win32'

describe('bounded read of a regular file', () => {
  it('reads a file, refuses one over the limit, also one that grew after the look, and says ENOENT for none', () => {
    const file = path.join(tempDir(), 'a.json')
    fs.writeFileSync(file, 'abcdef')
    assert.equal(readRegularFile(file, 6, { follow: true }).toString(), 'abcdef')
    assert.throws(() => readRegularFile(file, 5, { follow: true }), /too large/)
    // The look says three bytes; the read still stops at the limit.
    const shrunk = { ...fs, fstatSync: ((fd: number) => Object.assign(fs.fstatSync(fd), { size: 3 })) as typeof fs.fstatSync }
    assert.throws(() => readRegularFile(file, 5, { follow: true }, shrunk), /too large/)
    assert.throws(() => readRegularFile(`${file}.none`, 6, { follow: true }), (err: NodeJS.ErrnoException) => err.code === 'ENOENT')
  })

  it('refuses a folder, and a link when it is not to follow one', { skip: !posix }, () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'real'), 'x')
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'))
    assert.throws(() => readRegularFile(dir, 6, { follow: true }), /not a regular file|EISDIR/)
    assert.equal(readRegularFile(path.join(dir, 'link'), 6, { follow: true }).toString(), 'x')
    assert.throws(() => readRegularFile(path.join(dir, 'link'), 6, { follow: false }), (err: NodeJS.ErrnoException) => err.code === 'ELOOP')
  })

  it('does not wait at a FIFO: it is refused at once, as a record and as a settings file', { skip: !posix }, () => {
    const home = tempDir()
    const fifo = path.join(home, 'pipe')
    execFileSync('mkfifo', [fifo])
    assert.throws(() => readRegularFile(fifo, 6, { follow: true }), /not a regular file/)
    assert.throws(() => makeSettingsFiles().read(fifo), /not a regular file/)
    fs.mkdirSync(path.join(home, 'codex'))
    execFileSync('mkfifo', [path.join(home, 'codex', 'config.toml')])
    assert.equal(readToolRecord('codex', { env: { CODEX_HOME: path.join(home, 'codex') }, home }).state, 'unreadable')
  })

  it('the settings view opens without waiting and looks at what it opened, whatever the look by name said', () => {
    const file = path.join(tempDir(), 'settings.json')
    fs.writeFileSync(file, '{}')
    const flags: number[] = []
    // What is opened is no regular file any more: replaced between the look by name and the open.
    const swapped = makeSettingsFiles({
      ...fs,
      openSync: ((name: fs.PathLike, how?: fs.OpenMode, mode?: fs.Mode) => {
        if (typeof how === 'number') flags.push(how)
        return fs.openSync(name, how as fs.OpenMode, mode)
      }) as typeof fs.openSync,
      fstatSync: ((fd: number) => Object.assign(fs.fstatSync(fd), { isFile: () => false })) as typeof fs.fstatSync
    })
    assert.throws(() => swapped.read(file), /not a regular file/)
    assert.equal(flags.length, 1)
    if (posix) assert.equal(flags[0] & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK)
    assert.equal(makeSettingsFiles().read(file).toString(), '{}')
  })
})

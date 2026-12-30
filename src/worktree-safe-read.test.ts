import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { readRegularText } from './worktree-safe-read'

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'safe-read-'))

describe('readRegularText', () => {
  it('reads a plain file, and answers an empty text when there is none', () => {
    const d = tmp()
    fs.writeFileSync(path.join(d, 'a'), 'hello')
    assert.equal(readRegularText(path.join(d, 'a'), 100), 'hello')
    assert.equal(readRegularText(path.join(d, 'none'), 100), '')
  })

  it('answers null for a file over the limit, a folder, a link and a pipe', () => {
    const d = tmp()
    fs.writeFileSync(path.join(d, 'big'), 'x'.repeat(50))
    assert.equal(readRegularText(path.join(d, 'big'), 10), null)
    fs.mkdirSync(path.join(d, 'dir'))
    assert.equal(readRegularText(path.join(d, 'dir'), 100), null)
    fs.symlinkSync(path.join(d, 'big'), path.join(d, 'link'))
    assert.equal(readRegularText(path.join(d, 'link'), 100), null, 'a link is no file here')
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [path.join(d, 'pipe')])
      assert.equal(readRegularText(path.join(d, 'pipe'), 100), null)
    }
  })
})

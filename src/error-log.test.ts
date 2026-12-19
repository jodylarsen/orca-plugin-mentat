import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createErrorLogger, errorText } from './error-log'

const dirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-error-log-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const readEntries = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []

describe('error log', () => {
  it('writes each error to orca.log and to errors.jsonl with time and source', () => {
    const lines: string[] = []
    const logger = createErrorLogger({ dir: tempDir(), log: (l) => lines.push(l), now: () => Date.UTC(2026, 11, 19) })
    logger.logError('panel:snapshot', new Error('boom'))
    assert.deepEqual(lines, ['[panel:snapshot] boom'])
    assert.deepEqual(readEntries(logger.filePath), [{ at: '2026-12-19T00:00:00.000Z', source: 'panel:snapshot', message: 'boom' }])
  })

  it('skips the same error repeated within the window, then logs it again', () => {
    let t = 0
    const logger = createErrorLogger({ dir: tempDir(), log: () => {}, now: () => t, repeatWindowMs: 1000 })
    logger.logError('s', 'same')
    t = 500
    logger.logError('s', 'same')
    logger.logError('s', 'other')
    t = 1600
    logger.logError('s', 'same')
    assert.deepEqual(readEntries(logger.filePath).map((e) => e.message), ['same', 'other', 'same'])
  })

  it('logs a persisting snapshot error once, and again only after it clears and returns', () => {
    const logger = createErrorLogger({ dir: tempDir(), log: () => {} })
    logger.reportCurrent('snapshot', ['agent list: timeout', 'terminal list snapshot was truncated'])
    logger.reportCurrent('snapshot', ['agent list: timeout', 'terminal list snapshot was truncated'])
    logger.reportCurrent('snapshot', ['terminal list snapshot was truncated'])
    logger.reportCurrent('snapshot', ['agent list: timeout', 'terminal list snapshot was truncated'])
    assert.deepEqual(readEntries(logger.filePath).map((e) => e.message), [
      'agent list: timeout',
      'terminal list snapshot was truncated',
      'agent list: timeout'
    ])
  })

  it('rotates the file once it reaches the size cap, keeping one older file', () => {
    const dir = tempDir()
    const logger = createErrorLogger({ dir, log: () => {}, maxBytes: 200, repeatWindowMs: 0 })
    for (let i = 0; i < 10; i++) logger.logError('s', `error number ${i} ${'x'.repeat(40)}`)
    assert.ok(fs.statSync(logger.filePath).size < 400)
    assert.ok(fs.existsSync(path.join(dir, 'errors.1.jsonl')))
    assert.match(readEntries(logger.filePath).at(-1).message, /^error number 9/)
  })

  it('never throws when the log cannot be written, and says why in orca.log', () => {
    const dir = tempDir()
    const blocker = path.join(dir, 'not-a-dir')
    fs.writeFileSync(blocker, '')
    const lines: string[] = []
    const logger = createErrorLogger({ dir: blocker, log: (l) => lines.push(l) })
    assert.doesNotThrow(() => logger.logError('s', 'boom'))
    assert.equal(lines[0], '[s] boom')
    assert.match(lines[1], /error log write failed/)
  })

  it('turns any thrown value into bounded text', () => {
    assert.equal(errorText(new Error('x')), 'x')
    assert.equal(errorText({ code: 1 }), '{"code":1}')
    assert.equal(errorText(''), '(empty error)')
    assert.equal(errorText('y'.repeat(3000)).length, 2001)
  })
})

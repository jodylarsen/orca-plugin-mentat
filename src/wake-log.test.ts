import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { WakeLogEntry } from './protocol'
import { appendWakeLog, readWakeLogTail } from './wake-log'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
function tempFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-wake-log-'))
  dirs.push(d)
  return path.join(d, 'state', 'wakes.jsonl')
}
const entry = (message: string): WakeLogEntry => ({
  at: '2027-01-01T00:00:00.000Z',
  mode: 'auto',
  action: 'skipped',
  message,
  supervisor: 'idle',
  completed: 1,
  requested: null
})
const messages = (file: string, count: number) => readWakeLogTail(file, count).map((e) => e.message)

describe('wake log', () => {
  it('creates the folder, keeps one line per wake and returns the last ones oldest first', () => {
    const file = tempFile()
    assert.deepEqual(readWakeLogTail(file, 5), [])
    for (const m of ['one', 'two\nlines', 'three']) appendWakeLog(file, entry(m))
    assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 4)
    assert.deepEqual(readWakeLogTail(file, 2), [entry('two\nlines'), entry('three')])
    assert.deepEqual(readWakeLogTail(file, 0), [])
  })

  it('moves a full log to .1 and still returns the wakes before the move', () => {
    const file = tempFile()
    appendWakeLog(file, entry('one'))
    const size = fs.statSync(file).size
    appendWakeLog(file, entry('two'), size + 1)
    assert.equal(fs.existsSync(`${file}.1`), false)
    appendWakeLog(file, entry('three'), size * 2)
    assert.equal(fs.readFileSync(file, 'utf8').trim(), JSON.stringify(entry('three')))
    assert.deepEqual(messages(file, 2), ['two', 'three'])
    appendWakeLog(file, entry('four'), 1)
    assert.deepEqual(messages(file, 9), ['three', 'four'])
  })

  it('leaves out lines that are not entries and shortens a very long message', () => {
    const file = tempFile()
    appendWakeLog(file, entry('x'.repeat(5000)))
    fs.appendFileSync(file, '{"at":"2027\n7\n')
    const read = readWakeLogTail(file, 5)
    assert.equal(read.length, 1)
    assert.equal(read[0].message.length, 1001)
  })

  it('starts a new line after one that was cut short', () => {
    const file = tempFile()
    appendWakeLog(file, entry('one'))
    fs.appendFileSync(file, '{"at":"2027')
    appendWakeLog(file, entry('two'))
    appendWakeLog(file, entry('three'))
    assert.deepEqual(messages(file, 5), ['one', 'two', 'three'])
    assert.equal(fs.readFileSync(file, 'utf8').split('\n').length, 5)
  })

  it('throws when the log cannot be read or written, so the caller can report it', () => {
    const file = tempFile()
    fs.mkdirSync(file, { recursive: true })
    assert.throws(() => appendWakeLog(file, entry('one')))
    assert.throws(() => readWakeLogTail(file, 5))
  })
})

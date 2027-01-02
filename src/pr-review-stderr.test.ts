import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { causeNote, failureRecord, STDERR_DETAIL_CHARS, STDERR_SAVE_CHARS } from './pr-review-stderr'

const TOKEN = 'forge-token-0123456789'

describe('reviewer failure record', () => {
  it('names the exit code and the error line of stderr as the cause', () => {
    const note = causeNote({ exitCode: 3, stderr: 'Error: daily limit reached\nmore lines\n' }, [])
    assert.match(note, /exit code 3/)
    assert.match(note, /Error: daily limit reached/)
    assert.doesNotMatch(note, /more lines/)
  })

  it('names the line that gives the reason, not a leading banner', () => {
    assert.match(causeNote({ exitCode: 1, stderr: 'Reading prompt from stdin...\nError: usage limit reached\n' }, []), /usage limit reached/)
    assert.match(causeNote({ exitCode: 1, stderr: 'first\nlast plain line\n' }, []), /last plain line/)
  })

  it('takes terminal escapes and carriage returns out of the detail', () => {
    const note = causeNote({ exitCode: 1, stderr: '\x1b[2J\x1b[31mError\x1b[0m: bad\rOVERWRITE' }, [])
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(note))
    assert.match(note, /Error: bad/)
  })

  it('says so when stderr is empty and when the process has no exit code', () => {
    assert.match(causeNote({ exitCode: 3, stderr: '' }, []), /no stderr/)
    assert.match(causeNote({ exitCode: null, stderr: '' }, []), /no exit code/)
  })

  it('redacts the forge token and withholds a stderr that looks like a credential', () => {
    assert.doesNotMatch(causeNote({ exitCode: 1, stderr: 'bad ' + TOKEN }, [TOKEN]), /forge-token/)
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    const rec = failureRecord({ exitCode: 1, stderr: 'x ' + key }, [])
    assert.doesNotMatch(rec, /AKIA/)
    assert.match(rec, /withheld/)
    assert.doesNotMatch(causeNote({ exitCode: 1, stderr: key }, []), /AKIA/)
  })

  it('bounds what is saved and what goes into the detail', () => {
    const long = 'e'.repeat(STDERR_SAVE_CHARS * 3)
    assert.ok(failureRecord({ exitCode: 1, stderr: long }, []).length < STDERR_SAVE_CHARS + 500)
    assert.ok(causeNote({ exitCode: 1, stderr: long }, []).length < STDERR_DETAIL_CHARS + 100)
  })

  it('keeps the end of a long stderr, where the reason usually is', () => {
    const rec = failureRecord({ exitCode: 1, stderr: 'start\n' + 'x'.repeat(STDERR_SAVE_CHARS * 2) + '\nREASON_AT_END' }, [])
    assert.match(rec, /REASON_AT_END/)
  })
})

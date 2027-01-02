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

  it('finds a secret that a terminal escape splits, in the file and in the detail', () => {
    const split = `Error: ${TOKEN.slice(0, 10)}\x1b[0m${TOKEN.slice(10)}`
    assert.doesNotMatch(causeNote({ exitCode: 1, stderr: split }, [TOKEN]), /forge-token/)
    assert.doesNotMatch(failureRecord({ exitCode: 1, stderr: split }, [TOKEN]), /forge-token/)
    const key = `Error: AKIA\x1b[0m${'ABCDEFGHIJKLMNOP'}`
    assert.doesNotMatch(causeNote({ exitCode: 1, stderr: key }, []), /AKIA/)
    assert.doesNotMatch(failureRecord({ exitCode: 1, stderr: key }, []), /AKIA/)
  })

  it('leaves no terminal control in the saved file but keeps its lines', () => {
    const rec = failureRecord({ exitCode: 1, stderr: '\x1b[31mred\x1b[0m\r\nnext\rOVER' }, [])
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(rec.replace(/\n/g, '')))
    assert.match(rec, /red\nnext OVER/)
  })

  it('strips colon colours, charset escapes, OSC payloads and NULs before looking for a secret', () => {
    for (const stderr of [`Error: ${TOKEN.slice(0, 9)}\x1b(B${TOKEN.slice(9)}`, `Error: ${TOKEN.slice(0, 9)}\x00${TOKEN.slice(9)}`, `\x1b]0;title ${TOKEN}\x07Error: x`, `\x1b[38:2::255:0:0mError: quota exceeded ${TOKEN.slice(0, 9)}\x1b[0m${TOKEN.slice(9)}`]) {
      assert.doesNotMatch(causeNote({ exitCode: 1, stderr }, [TOKEN]), /forge-tok|38:2/)
      assert.doesNotMatch(failureRecord({ exitCode: 1, stderr }, [TOKEN]), /forge-tok|38:2/)
    }
  })

  it('prefers an error diagnostic over a later status line that only contains the word', () => {
    assert.match(causeNote({ exitCode: 1, stderr: 'Error: authentication failed\nError reporting enabled\n' }, []), /authentication failed/)
  })

  it('withholds stderr that shows a known secret once inserted text is left out', () => {
    for (const stderr of [`Error: ${TOKEN.slice(0, 9)}\t${TOKEN.slice(9)}`, `Error: ${TOKEN.slice(0, 9)}\u00a0${TOKEN.slice(9)}`, `Error: ${TOKEN.slice(0, 9)}\u009b0m${TOKEN.slice(9)}`, `Error: ${TOKEN.slice(0, 9)}\x1b7${TOKEN.slice(9)}`, `Error: ${TOKEN.slice(0, 9)}\u200b${TOKEN.slice(9)}`]) {
      assert.doesNotMatch(causeNote({ exitCode: 1, stderr }, [TOKEN]), /forge-tok|n-0123/)
      assert.doesNotMatch(failureRecord({ exitCode: 1, stderr }, [TOKEN]), /forge-tok|n-0123/)
    }
  })

  it('takes an explicit Error line over a later line with a loose keyword', () => {
    assert.match(causeNote({ exitCode: 1, stderr: 'Error: authentication failed\nSee docs about rate limits\n' }, []), /authentication failed/)
  })

  it('handles an 8-bit OSC inside a token, long input in linear time, and redacts a whole token where it stands', () => {
    const osc = `Error: ${TOKEN.slice(0, 9)}\u009dtitle\u009c${TOKEN.slice(9)}`
    assert.doesNotMatch(failureRecord({ exitCode: 1, stderr: osc }, [TOKEN]), /forge-tok|n-0123/)
    const started = Date.now()
    failureRecord({ exitCode: 1, stderr: ' '.repeat(300000) + 'a'.repeat(65000) }, ['a'.repeat(100) + 'b'])
    assert.ok(Date.now() - started < 2000)
    assert.match(causeNote({ exitCode: 1, stderr: `Error: a ${TOKEN} b` }, [TOKEN]), /a \[redacted\] b/)
  })

  it('stays fast on a long run of unterminated OSC introducers', () => {
    const started = Date.now()
    failureRecord({ exitCode: 1, stderr: '\u009d'.repeat(2000000) + 'Error: x' }, [TOKEN])
    assert.ok(Date.now() - started < 2000)
  })

  it('takes a later usage-limit line over an earlier recovered error', () => {
    assert.match(causeNote({ exitCode: 1, stderr: "error: stream dropped, retrying\nYou've hit your usage limit.\n" }, []), /usage limit/)
  })

  it('does not take a word that only contains "rate" for a reason', () => {
    assert.match(causeNote({ exitCode: 1, stderr: 'Error: unauthorized\nRun codex login to generate a new session\n' }, []), /unauthorized/)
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

  it('withholds stderr that holds a secret split by a character of its own alphabet', () => {
    const rec = failureRecord({ exitCode: 3, stderr: 'Error: forge-tok o en-0123456789' }, [TOKEN])
    assert.match(rec, /withheld/)
    assert.ok(!causeNote({ exitCode: 3, stderr: 'Error: forge-tok o en-0123456789' }, [TOKEN]).includes('0123456789'))
  })

  it('does not leave the end of a secret that a cut of long stderr fell inside', () => {
    const stderr = 'a'.repeat(5) + TOKEN + 'b'.repeat(65536 - Math.floor(TOKEN.length / 2))
    const rec = failureRecord({ exitCode: 1, stderr }, [TOKEN])
    assert.ok(!rec.includes(TOKEN.slice(Math.floor(TOKEN.length / 2))))
  })

  it('finds a secret whose first letters repeat inside the gap', () => {
    assert.match(failureRecord({ exitCode: 1, stderr: 'Error: ab_______b_______cdefgh' }, ['abcdefgh']), /withheld/)
  })

  it('keeps the reason at the end of a long stderr that is mostly escape codes', () => {
    const rec = failureRecord({ exitCode: 1, stderr: '\x1b[2K\x1b[1G'.repeat(10000) + 'Error: usage limit reached' }, [TOKEN])
    assert.match(rec, /usage limit reached/)
  })

  it('withholds a split token on the first line even when more than 16K of text follows', () => {
    const stderr = 'Error: forge-tok o en-0123456789\n' + 'x'.repeat(17000)
    assert.match(causeNote({ exitCode: 1, stderr }, [TOKEN]), /withheld/)
    assert.match(failureRecord({ exitCode: 1, stderr }, [TOKEN]), /withheld/)
  })

  it('drops the start of a cut stderr with a margin, so a key the cut fell inside leaves no tail', () => {
    const key = 'AKIA' + 'ABCDEFGHIJKLMNOP'
    const stderr = key + 'y'.repeat(65536 - 8) + 'Error: x'
    assert.ok(!failureRecord({ exitCode: 1, stderr }, []).includes('IJKLMNOP'))
  })

  it('redacts a short configured secret where it stands', () => {
    const note = causeNote({ exitCode: 1, stderr: 'Error: password s3cr3t' }, ['s3cr3t'])
    assert.ok(!note.includes('s3cr3t'))
    assert.ok(!failureRecord({ exitCode: 1, stderr: 'Error: password s3cr3t' }, ['s3cr3t']).includes('s3cr3t'))
  })

  it('withholds a secret split by a long stretch of text, such as an oversized escape sequence', () => {
    const stderr = 'Error: ' + TOKEN.slice(0, 9) + '\x1b]0;' + 'x'.repeat(513) + '\x07' + TOKEN.slice(9)
    assert.match(failureRecord({ exitCode: 1, stderr }, [TOKEN]), /withheld/)
    assert.match(causeNote({ exitCode: 1, stderr }, [TOKEN]), /withheld/)
  })

  it('leaves no tail of a whole secret that a cut of a long stderr would have fallen inside', () => {
    const stderr = 'a'.repeat(1020) + TOKEN + 'b'.repeat(65536 - 1020 - TOKEN.length + 10) + '\nError: x'
    const rec = failureRecord({ exitCode: 1, stderr }, [TOKEN])
    assert.ok(!rec.includes('-token-0123456789') && !rec.includes('n-0123456789'))
  })
})

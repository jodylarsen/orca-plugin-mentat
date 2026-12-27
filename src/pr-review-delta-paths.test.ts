/**
 * Placing a reviewer's reported location against a delta (review of PR #37, round 2).
 * The answer gates a merge, so "outside" is given only for a path positively known to be
 * an unchanged file, or a changed text file whose changed lines the location misses.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isInChangedLines, type DeltaFile } from './pr-review-delta'

const file = (path: string, hunks: { start: number; end: number }[], over: Partial<DeltaFile> = {}): DeltaFile => ({ path, oldPath: null, status: 'M', binary: false, hunks, ...over })

const FILES: DeltaFile[] = [
  file('src/a.ts', [{ start: 12, end: 14 }]),
  file('src/b.ts', [{ start: 40, end: 40 }]),
  file('(auth)/login.ts', [{ start: 5, end: 6 }]),
  file('lib\\evil.js', [{ start: 10, end: 12 }]),
  file('we"ird.ts', [{ start: 3, end: 3 }]),
  file('a\u200bb.ts', [{ start: 2, end: 2 }]),
  file('weird:5', [{ start: 3, end: 3 }]),
  file('src/über.ts', [{ start: 7, end: 7 }])
]
const HEAD_PATHS = [...FILES.map((f) => f.path), 'src/unchanged.ts', 'src/other.ts', 'README.md']

describe('delta paths: a finding is outside only for a path known to be unchanged', () => {
  it('answers inside for a path it cannot place when it has no list of the files at head', () => {
    assert.equal(isInChangedLines('src/unchanged.ts:1', FILES), true)
    assert.equal(isInChangedLines('src/never-heard-of.ts:1', FILES), true)
  })

  it('answers outside for a file the list shows at head and the delta did not touch', () => {
    assert.equal(isInChangedLines('src/unchanged.ts:1', FILES, HEAD_PATHS), false)
    assert.equal(isInChangedLines('`src/unchanged.ts`:1', FILES, HEAD_PATHS), false)
    assert.equal(isInChangedLines('./src/other.ts:9', FILES, HEAD_PATHS), false)
  })

  it('answers inside for a path that is neither a changed file nor a file at head', () => {
    assert.equal(isInChangedLines('src/never-heard-of.ts:1', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('(src/unchanged-typo.ts):1', FILES, HEAD_PATHS), true)
  })

  it('still answers outside for the lines a changed text file did not change', () => {
    assert.equal(isInChangedLines('src/a.ts:30', FILES), false)
    assert.equal(isInChangedLines('src/a.ts:30', FILES, HEAD_PATHS), false)
    assert.equal(isInChangedLines('src/a.ts:13', FILES, HEAD_PATHS), true)
  })

  it('matches a name that starts with a character the decoration stripper would take: (auth)/login.ts', () => {
    assert.equal(isInChangedLines('(auth)/login.ts:5', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('(auth)/login.ts:9', FILES, HEAD_PATHS), false)
    assert.equal(isInChangedLines('`(auth)/login.ts`:6', FILES, HEAD_PATHS), true)
  })
})

describe('delta paths: names git prints and the prompt shows', () => {
  it('matches a changed file whose name holds a backslash, typed either way', () => {
    assert.equal(isInChangedLines('lib\\evil.js:11', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('lib/evil.js:11', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('lib\\evil.js:50', FILES, HEAD_PATHS), false)
  })

  it('matches a name written as the prompt header shows it (JSON escapes), with or without the quotes', () => {
    assert.equal(isInChangedLines('we\\"ird.ts:3', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('"we\\"ird.ts":3', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('a\\u200bb.ts:2', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('"a\\u200bb.ts":2', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('we\\"ird.ts:30', FILES, HEAD_PATHS), false)
  })

  it('matches a name as git quotes it in a diff header, with octal escapes and the a/ prefix', () => {
    assert.equal(isInChangedLines('"a/src/\\303\\274ber.ts":7', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('"a/we\\"ird.ts":3', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('"b/src/\\303\\274ber.ts":70', FILES, HEAD_PATHS), false)
  })

  it('reads every place a colon and digits could end the name: a file named weird:5', () => {
    assert.equal(isInChangedLines('weird:5:3', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('weird:5:30', FILES, HEAD_PATHS), false)
  })

  it('takes a line and a column: src/a.ts:12:5, and a trailing colon or comma', () => {
    assert.equal(isInChangedLines('src/a.ts:12:5', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('src/a.ts:12:', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('src/a.ts:30,', FILES, HEAD_PATHS), false)
  })
})

describe('delta paths: several locations in one string', () => {
  it('answers inside when the first location is in the changed lines, however the rest is written', () => {
    assert.equal(isInChangedLines('src/a.ts:12 (see src/b.ts:90)', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('src/a.ts:12 (see src/unchanged.ts:40)', FILES, HEAD_PATHS), true)
  })

  it('answers inside when any location is, also a later one', () => {
    assert.equal(isInChangedLines('src/a.ts:12-14, src/b.ts:40', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('src/a.ts:30 and src/b.ts:40', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('src/a.ts:30 (see src/b.ts:40)', FILES, HEAD_PATHS), true)
  })

  it('answers outside when every location is known and outside', () => {
    assert.equal(isInChangedLines('src/a.ts:30 (see src/unchanged.ts:40)', FILES, HEAD_PATHS), false)
    assert.equal(isInChangedLines('src/a.ts:30, src/b.ts:90', FILES, HEAD_PATHS), false)
  })

  it('answers inside for a string whose path part holds a space, a parenthesis or colon digits and matches nothing', () => {
    assert.equal(isInChangedLines('see the code in src/zzz.ts:12 (it calls x:3)', FILES, HEAD_PATHS), true)
    assert.equal(isInChangedLines('foo bar baz:12', FILES, HEAD_PATHS), true)
  })
})

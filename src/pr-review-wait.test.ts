import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { clearWaitNote, exhaustedUntil, namesResetTime, parseUsage, readWaitNote, resetFromText, waitSentence, writeWaitNote } from './pr-review-wait'

const NOW = Date.parse('2027-01-02T05:30:00Z')
const USAGE = [
  'Gemini Models\tWeekly Limit Remaining\t56%\t2027-01-05T13:20:22Z',
  'Gemini Models\tFive Hour Limit Remaining\t0%\t2027-01-02T08:43:28Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t'
].join('\n')

describe('reviewer usage data', () => {
  it('reads each window with its remaining share and reset time', () => {
    const windows = parseUsage(USAGE)
    assert.equal(windows.length, 4)
    assert.deepEqual(windows[1], { group: 'Gemini Models', window: 'Five Hour Limit Remaining', remainingPercent: 0, resetsAt: Date.parse('2027-01-02T08:43:28Z') })
    assert.equal(windows[2].resetsAt, null)
  })

  it('ignores lines it cannot read', () => {
    assert.deepEqual(parseUsage('not a table\n\n\tx\ty'), [])
  })

  it('says a window is used up only when it is at or under 1 percent and has a reset time', () => {
    assert.equal(exhaustedUntil(parseUsage(USAGE), /gemini/i), Date.parse('2027-01-02T08:43:28Z'))
    assert.equal(exhaustedUntil(parseUsage(USAGE.replace('\t0%\t', '\t95%\t')), /gemini/i), null)
    assert.equal(exhaustedUntil(parseUsage(USAGE.replace('\t0%\t2027', '\t0%\t')), /gemini/i), null)
  })

  it('takes the latest reset when two windows are used up', () => {
    const both = USAGE.replace('\t56%\t', '\t0%\t')
    assert.equal(exhaustedUntil(parseUsage(both), /gemini/i), Date.parse('2027-01-05T13:20:22Z'))
  })

  it('does not count another provider group', () => {
    assert.equal(exhaustedUntil(parseUsage(USAGE.replace('Claude and GPT models\tFive Hour Limit Remaining\t100%\t', 'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2027-01-02T09:00:00Z')), /gemini/i), Date.parse('2027-01-02T08:43:28Z'))
  })
})

describe('reset time in a reviewer message', () => {
  it('reads "try again in N minutes" and "resets at <time>"', () => {
    assert.equal(resetFromText('Quota exceeded. Please try again in 35 minutes.', NOW), NOW + 35 * 60_000)
    assert.equal(resetFromText('retry after 90 seconds', NOW), NOW + 90_000)
    assert.equal(resetFromText('limit resets at 2027-01-02T08:43:28Z', NOW), Date.parse('2027-01-02T08:43:28Z'))
    assert.equal(resetFromText('try again in 2 hours', NOW), NOW + 2 * 3_600_000)
  })

  it('adds up a compound duration, takes the last refusal, reads the end of a long text, and reads "try again at"', () => {
    assert.equal(resetFromText('try again in 1 hour 35 minutes', NOW), NOW + 95 * 60_000)
    assert.equal(resetFromText('try again in 2 hours and 5 minutes', NOW), NOW + 125 * 60_000)
    assert.equal(resetFromText('429, retry after 2 seconds\n429, retry after 2 seconds\nquota exhausted, try again in 35 minutes', NOW), NOW + 35 * 60_000)
    assert.equal(resetFromText('x'.repeat(30_000) + ' try again in 15 minutes', NOW), NOW + 15 * 60_000)
    assert.equal(resetFromText('try again at 2027-01-02T08:43:28+00:00', NOW), Date.parse('2027-01-02T08:43:28Z'))
    assert.equal(resetFromText('retry at 2027-01-02T08:43:28Z', NOW), Date.parse('2027-01-02T08:43:28Z'))
    assert.equal(namesResetTime('x'.repeat(30_000) + ' try again in 15 minutes'), true)
    assert.equal(namesResetTime('429 too many requests'), false)
  })

  it('reads compact and decimal durations', () => {
    assert.equal(resetFromText('reset after 35m10s', NOW), NOW + (35 * 60 + 10) * 1000)
    assert.equal(resetFromText('retry in 34.5s', NOW), NOW + 34_500)
    assert.equal(resetFromText('try again in 1h 5m', NOW), NOW + 65 * 60_000)
  })

  it('gives null when there is no time, or one in the past', () => {
    assert.equal(resetFromText('429 too many requests', NOW), null)
    assert.equal(resetFromText('resets at 2020-01-01T00:00:00Z', NOW), null)
  })
})

describe('wait note', () => {
  it('is written, read and cleared, and a later read of a damaged one is null', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wait-')), 'result.json')
    const note = { reviewer: 'google', expectedBack: '2027-01-02T08:43:28.000Z', since: '2027-01-02T05:30:00.000Z', reason: 'five hour limit used up' }
    writeWaitNote(file, note)
    assert.deepEqual(readWaitNote(file), note)
    assert.equal(fs.statSync(file + '.waiting').mode & 0o777, 0o600)
    fs.writeFileSync(file + '.waiting', '{"reviewer":5}')
    assert.equal(readWaitNote(file), null)
    writeWaitNote(file, note)
    clearWaitNote(file)
    assert.equal(readWaitNote(file), null)
  })

  it('has one sentence that names the reviewer and the time', () => {
    assert.match(waitSentence('google', '2027-01-02T08:43:28.000Z'), /waiting for reviewer google, expected back 2027-01-02T08:43:28.000Z/)
  })
})

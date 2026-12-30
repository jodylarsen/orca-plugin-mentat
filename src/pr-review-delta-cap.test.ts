/**
 * The cap on delta reviews: the record of the heads that count, which is kept apart from the run
 * folders, when a further head is refused, and what the refusal says.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  DELTA_CAP_FOLDER,
  countedHeads,
  deltaCapRefusal,
  deltaCapState,
  prCapKey,
  readCountedHeads,
  recordCountedHead,
  workCapKey,
  type CountedHead
} from './pr-review-delta-cap'

const dirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-delta-cap-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const sha = (c: string) => c.repeat(40)
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()
const KEY = prCapKey('o/r', 7)

describe('delta cap: the record of counted heads', () => {
  it('keeps one entry for each head, whatever became of the run folders', () => {
    const runs = tempDir()
    assert.deepEqual(readCountedHeads(runs, KEY), [])
    assert.deepEqual(readCountedHeads(path.join(runs, 'missing'), KEY), [])
    recordCountedHead(runs, KEY, { head: sha('1'), verdict: 'findings', finishedAt: at(1) })
    recordCountedHead(runs, KEY, { head: sha('2'), verdict: 'clean', finishedAt: at(2) })
    assert.deepEqual(
      readCountedHeads(runs, KEY).sort((a, b) => a.finishedAt - b.finishedAt),
      [
        { head: sha('1'), findings: true, finishedAt: Date.parse(at(1)) },
        { head: sha('2'), findings: false, finishedAt: Date.parse(at(2)) }
      ]
    )
    // A second review of a head is the same entry, with the later result.
    recordCountedHead(runs, KEY, { head: sha('1'), verdict: 'clean', finishedAt: at(3) })
    const again = readCountedHeads(runs, KEY)
    assert.equal(again.length, 2)
    assert.deepEqual(again.find((e) => e.head === sha('1')), { head: sha('1'), findings: false, finishedAt: Date.parse(at(3)) })
    const folder = path.join(runs, DELTA_CAP_FOLDER, KEY)
    assert.deepEqual(fs.readdirSync(folder).sort(), [`${sha('1')}.json`, `${sha('2')}.json`], 'no temporary file is left')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(folder).mode & 0o777, 0o700)
      assert.equal(fs.statSync(path.join(folder, `${sha('1')}.json`)).mode & 0o777, 0o600)
    }
  })

  it('counts an entry it cannot read, by the name of its file, and takes no other file for one', () => {
    const runs = tempDir()
    recordCountedHead(runs, KEY, { head: sha('1'), verdict: 'clean', finishedAt: at(1) })
    const folder = path.join(runs, DELTA_CAP_FOLDER, KEY)
    fs.writeFileSync(path.join(folder, `${sha('2')}.json`), 'not json')
    fs.writeFileSync(path.join(folder, `${sha('3')}.json`), JSON.stringify({ head: sha('4'), verdict: 'clean', finishedAt: at(2) }))
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x')
    fs.writeFileSync(path.join(folder, `${sha('5')}.json.123.tmp`), '{}')
    const read = readCountedHeads(runs, KEY)
    assert.deepEqual(read.map((e) => e.head).sort(), [sha('1'), sha('2'), sha('3')])
    assert.deepEqual(read.find((e) => e.head === sha('2')), { head: sha('2'), findings: null, finishedAt: 0 })
    assert.deepEqual(read.find((e) => e.head === sha('3')), { head: sha('3'), findings: null, finishedAt: 0 }, 'an entry that names another head says nothing about its result')
  })

  it('does not take a record it cannot list for an empty one', () => {
    const runs = tempDir()
    fs.mkdirSync(path.join(runs, DELTA_CAP_FOLDER), { recursive: true })
    fs.writeFileSync(path.join(runs, DELTA_CAP_FOLDER, KEY), 'a file where the folder belongs')
    assert.throws(() => readCountedHeads(runs, KEY), /cannot read the record of delta reviews/)
  })

  it('refuses a head that is no commit id, so that no path is built from it', () => {
    const runs = tempDir()
    for (const head of ['../x', '', 'A'.repeat(40), 'abc']) assert.throws(() => recordCountedHead(runs, KEY, { head, verdict: 'clean', finishedAt: at(1) }), /not a commit id/, head)
  })

  it('keys a pull request by repository and number, whatever the case, and work by repository, branch and merge base', () => {
    assert.equal(prCapKey('O/R', 7), prCapKey('o/r', 7))
    assert.notEqual(prCapKey('o/r', 7), prCapKey('o/r', 8))
    assert.notEqual(prCapKey('o/r', 7), prCapKey('o/s', 7))
    const work = workCapKey('o/r', 'feat/x', sha('b'))
    assert.match(work, /^[0-9a-f]{32}$/)
    assert.notEqual(work, workCapKey('o/r', 'feat/y', sha('b')))
    assert.notEqual(work, workCapKey('o/r', 'feat/x', sha('c')))
    assert.notEqual(work, workCapKey('o/s', 'feat/x', sha('b')))
    assert.notEqual(workCapKey('o/r', '7', sha('b')), prCapKey('o/r', 7))
    assert.notEqual(workCapKey('a', 'b\0c', sha('b')), workCapKey('a\0b', 'c', sha('b')))
  })

  it('joins the record with the delta runs still in the run folders', () => {
    const runs = tempDir()
    recordCountedHead(runs, KEY, { head: sha('1'), verdict: 'findings', finishedAt: at(1) })
    const fromRuns: CountedHead[] = [
      { head: sha('1'), findings: false, finishedAt: Date.parse(at(5)) },
      { head: sha('2'), findings: true, finishedAt: Date.parse(at(2)) }
    ]
    const all = countedHeads(runs, KEY, fromRuns)
    assert.deepEqual(all.map((e) => e.head).sort(), [sha('1'), sha('2')])
    assert.deepEqual(all.find((e) => e.head === sha('1')), { head: sha('1'), findings: false, finishedAt: Date.parse(at(5)) }, 'of two entries for a head, the later one')
  })
})

describe('delta cap: which head is refused', () => {
  const entry = (c: string, minute: number, findings: boolean | null = true): CountedHead => ({ head: sha(c), findings, finishedAt: Date.parse(at(minute)) })

  it('says how many heads count, whether this one is new and which review was the last', () => {
    assert.deepEqual(deltaCapState(2, [], sha('a')), { heads: [], isNew: true, reached: false, last: null })
    const two = [entry('1', 1), entry('2', 3, false), entry('1', 2)]
    const state = deltaCapState(2, two, sha('a'))
    assert.deepEqual([state.heads.slice().sort(), state.isNew, state.reached, state.last], [[sha('1'), sha('2')], true, true, two[1]])
    assert.equal(deltaCapState(3, two, sha('a')).reached, false)
    assert.equal(deltaCapState(2, two, sha('2')).isNew, false)
  })

  it('refuses only a head that would be one more than the cap', () => {
    const counted = [entry('1', 1), entry('2', 2)]
    assert.equal(deltaCapRefusal(3, deltaCapState(3, counted, sha('a')), sha('a'), 'pr'), null, 'below the cap')
    assert.notEqual(deltaCapRefusal(2, deltaCapState(2, counted, sha('a')), sha('a'), 'pr'), null)
    // A head that already counts is the same delta review again: also past the cap, and after the owner lowered it.
    assert.equal(deltaCapRefusal(2, deltaCapState(2, counted, sha('2')), sha('2'), 'pr'), null)
    assert.equal(deltaCapRefusal(1, deltaCapState(1, counted, sha('1')), sha('1'), 'pr'), null)
    assert.notEqual(deltaCapRefusal(1, deltaCapState(1, counted, sha('a')), sha('a'), 'pr'), null)
  })

  it('after a last review with findings: the owner may allow one more, hold, or merge what was reviewed', () => {
    const counted = [entry('1', 1, false), entry('2', 2, true)]
    for (const flow of ['pr', 'pr-auto', 'work'] as const) {
      const text = deltaCapRefusal(2, deltaCapState(2, counted, sha('a')), sha('a'), flow)!
      const unit = flow === 'work' ? 'line of work' : 'pull request'
      assert.ok(text.startsWith(`delta reviews stop at 2 on one ${unit}, and 2 heads have had one. Head aaaaaaaaaaaa is not reviewed`), text)
      assert.match(text, /Do not fix and review again by yourself: put the decision to the owner: allow one more review, of this head, or hold the (pull request|work)\./, flow)
      assert.match(text, /The last of those reviews, of head 222222222222, had findings, so the owner may also merge and file the finding as a follow-up/, flow)
      assert.match(text, /Give the owner the finding, its failure scenario and whether it can occur in the shipped program, and say that head aaaaaaaaaaaa is not reviewed\./, flow)
      // Both ways of starting the review are named in every flow: a session may use either.
      assert.match(text, /Only when the owner has allowed one more review, start it again with --delta-after-cap \(review_work: "delta_after_cap": true\): it lets this one head through\.$/, flow)
    }
    assert.match(deltaCapRefusal(1, deltaCapState(1, [entry('1', 1)], sha('a')), sha('a'), 'pr')!, /and 1 head has had one\./)
  })

  it('after a clean last review, or one whose result is not known: no finding is spoken of and no merge is offered', () => {
    for (const findings of [false, null]) {
      const text = deltaCapRefusal(2, deltaCapState(2, [entry('1', 1, true), entry('2', 2, findings)], sha('a')), sha('a'), 'pr-auto')!
      assert.equal(/finding|merge/.test(text), false, text)
      assert.match(text, /Head aaaaaaaaaaaa is not reviewed, and no further head is reviewed before the owner decides\./)
      assert.match(text, /put the decision to the owner: allow one more review, of this head, or hold the pull request\. Only when the owner has allowed/)
    }
  })
})

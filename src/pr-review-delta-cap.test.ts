/**
 * The cap on delta reviews: the record of the reviews of a pull request or a line of work, which
 * is kept apart from the run folders, which heads count, how a run takes its place before the
 * reviewers are asked, and what a refusal says.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { parsePrReviewSettings } from './pr-review'
import {
  DELTA_CAP_FOLDER,
  admitReview,
  capRefusal,
  capWouldRefuse,
  capState,
  importReviews,
  pendingMaxAgeMs,
  prCapKey,
  readRecord,
  releaseReview,
  settleReview,
  workCapKey,
  type RecordedHead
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
const MIN = 60_000
const T0 = Date.UTC(2026, 0, 1)
const at = (minute: number) => T0 + minute * MIN
const AGE = 120 * MIN
const KEY = prCapKey('o/r', 7)
const folder = (runs: string) => path.join(runs, DELTA_CAP_FOLDER, KEY)
const read = (runs: string, minute = 1000) => readRecord(runs, KEY, at(minute), AGE)
const heads = (record: readonly RecordedHead[]) => record.map((e) => e.head[0]).sort().join('')
/** A review that was given, put on record as the tool does at its end. */
const done = (runs: string, c: string, kind: 'whole' | 'delta', minute: number, verdict: 'clean' | 'findings' = 'findings') =>
  settleReview(runs, KEY, { head: sha(c), kind, verdict, now: at(minute) })
const LIMITS = { cap: 2, wholeCap: 1 }
const admit = (runs: string, c: string, kind: 'whole' | 'delta', minute: number, more: { allowed?: boolean; token?: string; reserved?: () => void; looked?: () => void } = {}) =>
  admitReview(runs, KEY, { head: sha(c), kind, limits: LIMITS, allowed: more.allowed ?? false, now: at(minute), maxAgeMs: AGE, token: more.token ?? `token-${c}`, ...(more.reserved ? { reserved: more.reserved } : {}), ...(more.looked ? { looked: more.looked } : {}) })

describe('delta cap: the record of reviews', () => {
  it('keeps one entry for each head, with its kind, its result and when it was first reviewed', () => {
    const runs = tempDir()
    assert.deepEqual(read(runs), [])
    assert.deepEqual(readRecord(path.join(runs, 'missing'), KEY, at(0), AGE), [])
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2, 'clean')
    assert.deepEqual(
      read(runs).sort((a, b) => a.firstAt - b.firstAt),
      [
        { head: sha('1'), kind: 'whole', findings: true, firstAt: at(1), finishedAt: at(1), pending: false },
        { head: sha('2'), kind: 'delta', findings: false, firstAt: at(2), finishedAt: at(2), pending: false }
      ]
    )
    // A second review of a head is the same entry: the later result, the first time, and a delta review stays one.
    done(runs, '2', 'whole', 9, 'findings')
    assert.deepEqual(read(runs).find((e) => e.head === sha('2')), { head: sha('2'), kind: 'delta', findings: true, firstAt: at(2), finishedAt: at(9), pending: false })
    assert.deepEqual(fs.readdirSync(folder(runs)).sort(), [`${sha('1')}.json`, `${sha('2')}.delta`, `${sha('2')}.json`], 'no temporary file is left')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(folder(runs)).mode & 0o777, 0o700)
      assert.equal(fs.statSync(path.join(folder(runs), `${sha('1')}.json`)).mode & 0o777, 0o600)
    }
  })

  it('counts an entry it cannot read, by the name of its file, as a delta review, and takes no other file for one', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    fs.writeFileSync(path.join(folder(runs), `${sha('2')}.json`), 'not json')
    fs.writeFileSync(path.join(folder(runs), `${sha('3')}.json`), JSON.stringify({ schema: 1, head: sha('4'), kind: 'whole', verdict: 'clean', firstAt: new Date(at(2)).toISOString(), finishedAt: new Date(at(2)).toISOString() }))
    fs.writeFileSync(path.join(folder(runs), 'notes.txt'), 'x')
    fs.writeFileSync(path.join(folder(runs), `${sha('5')}.json.123.tmp`), '{}')
    const record = read(runs)
    assert.equal(heads(record), '123')
    for (const c of ['2', '3']) assert.deepEqual(record.find((e) => e.head === sha(c)), { head: sha(c), kind: null, findings: null, firstAt: 0, finishedAt: 0, pending: false }, c)
    assert.equal(capState(record, sha('a'), { cap: 5, wholeCap: 3 }).counted, 2, 'what cannot be read is never one of the whole rounds')
  })

  it('does not take a record it cannot list for an empty one, and says when it cannot write one', () => {
    const runs = tempDir()
    fs.mkdirSync(path.join(runs, DELTA_CAP_FOLDER), { recursive: true })
    fs.writeFileSync(folder(runs), 'a file where the folder belongs')
    assert.throws(() => read(runs), /cannot read the record of reviews/)
    assert.throws(() => admit(runs, '1', 'whole', 1), /cannot read the record of reviews/)
    assert.throws(() => done(runs, '1', 'whole', 1), /cannot write the record of reviews/)
    assert.throws(() => importReviews(runs, KEY, [{ head: sha('1'), kind: 'whole', verdict: 'clean', finishedAt: at(1) }]), /cannot (read|write) the record of reviews/)
  })

  it('refuses a head that is no commit id, so that no path is built from it', () => {
    const runs = tempDir()
    for (const head of ['../x', '', 'A'.repeat(40), 'abc']) {
      assert.throws(() => settleReview(runs, KEY, { head, kind: 'delta', verdict: 'clean', now: at(1) }), /not a commit id/, head)
      assert.throws(() => admitReview(runs, KEY, { head, kind: 'delta', limits: LIMITS, allowed: true, now: at(1), maxAgeMs: AGE, token: 't' }), /not a commit id/, head)
    }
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

  it('takes over the reviews that are only in the run folders, once, and never puts one over an entry', () => {
    const runs = tempDir()
    done(runs, '2', 'delta', 50, 'clean')
    importReviews(runs, KEY, [
      { head: sha('1'), kind: 'whole', verdict: 'findings', finishedAt: at(1) },
      { head: sha('2'), kind: 'whole', verdict: 'findings', finishedAt: at(2) },
      { head: sha('3'), kind: 'whole', verdict: 'findings', finishedAt: at(4) },
      { head: sha('3'), kind: 'delta', verdict: 'clean', finishedAt: at(6) }
    ])
    const record = read(runs)
    assert.equal(heads(record), '123')
    assert.deepEqual(record.find((e) => e.head === sha('1')), { head: sha('1'), kind: 'whole', findings: true, firstAt: at(1), finishedAt: at(1), pending: false })
    assert.deepEqual(record.find((e) => e.head === sha('2')), { head: sha('2'), kind: 'delta', findings: false, firstAt: at(50), finishedAt: at(50), pending: false }, 'the entry that was there stands')
    assert.deepEqual(record.find((e) => e.head === sha('3')), { head: sha('3'), kind: 'delta', findings: false, firstAt: at(4), finishedAt: at(6), pending: false }, 'of several runs on a head: a delta review if any was one, the first time, the last result')
    // The run folder may lose the verdict later: the entry stays.
    importReviews(runs, KEY, [])
    assert.equal(heads(read(runs)), '123')
  })
})

describe('delta cap: which heads count', () => {
  const entry = (c: string, kind: 'whole' | 'delta' | null, minute: number, more: Partial<RecordedHead> = {}): RecordedHead => ({ head: sha(c), kind, findings: true, firstAt: at(minute), finishedAt: at(minute), pending: false, ...more })

  it('counts every delta review, and every head reviewed after the first whole rounds, whatever kind its review was', () => {
    const limits = { cap: 5, wholeCap: 3 }
    const usual = [entry('1', 'whole', 1), entry('2', 'whole', 2), entry('3', 'whole', 3), entry('4', 'delta', 4), entry('5', 'delta', 5)]
    assert.equal(capState(usual, sha('a'), limits).counted, 2)
    // A history that is rewritten after every review gets whole reviews only: the fourth head counts as the first delta review would.
    const rewritten = ['1', '2', '3', '4', '5', '6'].map((c, i) => entry(c, 'whole', i))
    assert.equal(capState(rewritten, sha('a'), limits).counted, 3)
    assert.equal(capState(rewritten.slice().reverse(), sha('a'), limits).counted, 3, 'the order is that of the first review, not of the list')
    // A delta review among the first heads counts too.
    assert.equal(capState([entry('1', 'whole', 1), entry('2', 'delta', 2), entry('3', 'delta', 3), entry('4', 'whole', 4), entry('5', 'whole', 5)], sha('a'), limits).counted, 4)
    assert.equal(capState(usual, sha('a'), { cap: 5, wholeCap: 1 }).counted, 4, 'the owner lowered the whole rounds')
  })

  it('says whether the head is new, how many count without the runs still going, and which counted review ended last', () => {
    const record = [entry('1', 'whole', 1), entry('2', 'delta', 2, { findings: false, finishedAt: at(9) }), entry('3', 'delta', 3), entry('4', 'delta', 4, { pending: true, findings: null })]
    const state = capState(record, sha('a'), { cap: 5, wholeCap: 1 })
    assert.deepEqual([state.counted, state.settled, state.isNew, state.total, state.last?.head], [3, 2, true, 4, sha('2')])
    assert.equal(capState(record, sha('3'), { cap: 5, wholeCap: 1 }).isNew, false)
    assert.deepEqual(capState([], sha('a'), { cap: 5, wholeCap: 1 }), { counted: 0, settled: 0, total: 0, isNew: true, last: null })
  })
})

describe('delta cap: taking a place before the reviewers are asked', () => {
  it('lets a head in while places are left, and holds its place from then on', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    const first = admit(runs, '2', 'delta', 2)
    assert.deepEqual([first.admitted, first.admitted && first.token], [true, 'token-2'])
    assert.deepEqual(read(runs, 3).find((e) => e.head === sha('2')), { head: sha('2'), kind: 'delta', findings: null, firstAt: at(2), finishedAt: 0, pending: true })
    // The review was given: the place becomes the entry, with the time it was taken.
    done(runs, '2', 'delta', 5)
    assert.deepEqual(read(runs).find((e) => e.head === sha('2')), { head: sha('2'), kind: 'delta', findings: true, firstAt: at(2), finishedAt: at(5), pending: false })
  })

  it('refuses a further head once the cap is reached, and leaves nothing of it on record', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    done(runs, '3', 'delta', 3)
    for (const kind of ['delta', 'whole'] as const) {
      const refused = admit(runs, '4', kind, 4)
      assert.deepEqual([refused.admitted, !refused.admitted && refused.busy, refused.state.counted], [false, false, 2], kind)
    }
    assert.equal(heads(read(runs)), '123')
    // A head on record is the same review again, also past the cap and after the owner lowered it.
    for (const c of ['1', '2', '3']) assert.deepEqual(admit(runs, c, 'delta', 5).admitted, true, c)
    assert.equal(admitReview(runs, KEY, { head: sha('2'), kind: 'delta', limits: { cap: 1, wholeCap: 1 }, allowed: false, now: at(5), maxAgeMs: AGE, token: 't' }).admitted, true)
    // The owner's leave lets one head in; it then counts, and the next is refused again.
    const allowed = admit(runs, '4', 'whole', 6, { allowed: true })
    assert.equal(allowed.admitted, true)
    done(runs, '4', 'whole', 7)
    assert.equal(capState(read(runs), sha('5'), LIMITS).counted, 3)
    assert.equal(admit(runs, '5', 'delta', 8).admitted, false)
  })

  it('lets a whole review of one of the first heads in though delta reviews are used up, since it does not count', () => {
    const runs = tempDir()
    const limits = { cap: 1, wholeCap: 3 }
    settleReview(runs, KEY, { head: sha('1'), kind: 'delta', verdict: 'findings', now: at(1) })
    const req = { limits, allowed: false, now: at(2), maxAgeMs: AGE, token: 't' }
    assert.equal(admitReview(runs, KEY, { ...req, head: sha('2'), kind: 'delta' }).admitted, false)
    assert.equal(admitReview(runs, KEY, { ...req, head: sha('2'), kind: 'whole' }).admitted, true)
  })

  it('counts the place of a run that is still going, so that two runs cannot both take the last one', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    const a = admit(runs, '3', 'delta', 3)
    assert.equal(a.admitted, true)
    const b = admit(runs, '4', 'delta', 4)
    assert.deepEqual([b.admitted, !b.admitted && b.busy], [false, true], 'the last place is held, not used: this is no decision for the owner yet')
    assert.equal(heads(read(runs, 5)), '123')
    // The first run ends without a review: its place is free again.
    releaseReview(runs, KEY, sha('3'), 'token-3')
    assert.equal(heads(read(runs, 6)), '12')
    assert.equal(admit(runs, '4', 'delta', 6).admitted, true)
  })

  it('admits at most one of two runs that take their places at the same moment', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    // Run B has written its place and not yet looked again when run A does both.
    let a: ReturnType<typeof admit> | undefined
    const b = admit(runs, '4', 'delta', 3, { reserved: () => (a = admit(runs, '3', 'delta', 3)) })
    assert.equal([a!.admitted, b.admitted].filter(Boolean).length <= 1, true)
    assert.equal(capState(read(runs, 4), sha('a'), LIMITS).counted <= LIMITS.cap, true)
  })

  it('gives up only its own place, and never an entry of a review that was given', () => {
    const runs = tempDir()
    done(runs, '1', 'delta', 1)
    releaseReview(runs, KEY, sha('1'), 'token-1')
    assert.equal(heads(read(runs)), '1')
    admit(runs, '2', 'delta', 2)
    releaseReview(runs, KEY, sha('2'), 'another-token')
    assert.equal(heads(read(runs, 3)), '12')
    releaseReview(runs, KEY, sha('9'), 'token-9')
  })

  it('gives every run on a head a place of its own, so that the head stays counted while any of them is still going', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    const a = admit(runs, '3', 'delta', 3, { token: 'run-a' })
    const b = admit(runs, '3', 'delta', 3, { token: 'run-b' })
    assert.deepEqual([a.admitted && a.token, b.admitted && b.token], ['run-a', 'run-b'])
    assert.equal(read(runs, 4).filter((e) => e.head === sha('3')).length, 1, 'two runs on one head are one head')
    // The first run ends without a review while the second is still reviewing: the head keeps its place.
    releaseReview(runs, KEY, sha('3'), 'run-a')
    const c = admit(runs, '4', 'delta', 4)
    assert.deepEqual([c.admitted, !c.admitted && c.busy], [false, true])
    releaseReview(runs, KEY, sha('3'), 'run-b')
    assert.equal(admit(runs, '4', 'delta', 5).admitted, true)
  })

  it('does not lose a head whose review is put on record while the record is read', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    admit(runs, '2', 'delta', 2)
    // A settling run writes the entry first and removes its place second: a reader between its two looks must find one of them.
    const settles = () => {
      done(runs, '2', 'delta', 3)
      releaseReview(runs, KEY, sha('2'), 'token-2')
    }
    assert.equal(heads(readRecord(runs, KEY, at(3), AGE, settles)), '12')
  })

  it('keeps a delta review a delta review when a whole review of the same head is settled at the same time or after it', () => {
    const whole = (runs: string, minute: number, read?: () => void) => settleReview(runs, KEY, { head: sha('2'), kind: 'whole', verdict: 'clean', now: at(minute), ...(read ? { read } : {}) })
    const delta = (runs: string, minute: number, read?: () => void) => settleReview(runs, KEY, { head: sha('2'), kind: 'delta', verdict: 'findings', now: at(minute), ...(read ? { read } : {}) })
    const kindOf = (runs: string, minute = 1000) => read(runs, minute).find((e) => e.head === sha('2'))?.kind
    // Both runs read no entry; the delta review is written first, the whole one over it.
    const first = tempDir()
    whole(first, 3, () => delta(first, 3))
    assert.equal(kindOf(first), 'delta')
    // The other order: the whole review is written first.
    const second = tempDir()
    delta(second, 3, () => whole(second, 3))
    assert.equal(kindOf(second), 'delta')
    // A whole review is on record while a delta review of the same head is still going: the head counts as that would.
    const third = tempDir()
    admit(third, '2', 'whole', 1, { token: 'run-whole' })
    admit(third, '2', 'delta', 1, { token: 'run-delta' })
    whole(third, 2)
    releaseReview(third, KEY, sha('2'), 'run-whole')
    assert.equal(kindOf(third, 3), 'delta')
    releaseReview(third, KEY, sha('2'), 'run-delta')
    assert.equal(kindOf(third, 4), 'whole', 'the delta run ended without a review')
  })

  it('says beforehand what taking a place would say: only a head whose review was given is let past the cap', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    done(runs, '3', 'delta', 3)
    admit(runs, '4', 'delta', 4, { allowed: true })
    const ask = (c: string, allowed = false) => capWouldRefuse(runs, KEY, [], { head: sha(c), kind: 'delta', limits: LIMITS, allowed, flow: 'pr', now: at(5), maxAgeMs: AGE })
    assert.match(ask('4') ?? '', /delta reviews stop at 2/, 'a run that is still going on the head is no review of it')
    assert.equal(ask('4', true), null)
    assert.equal(ask('3'), null)
    assert.match(ask('5') ?? '', /delta reviews stop at 2/)
  })

  it('never writes over an entry or another run\'s place, so that a run that fails takes nothing but its own place away', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    // Another run settles the head after this run read the record and before it wrote its place; this run then fails.
    const a = admit(runs, '2', 'delta', 2, { token: 'run-a', looked: () => done(runs, '2', 'delta', 2) })
    assert.equal(a.admitted, true)
    releaseReview(runs, KEY, sha('2'), 'run-a')
    assert.deepEqual(read(runs).find((e) => e.head === sha('2')), { head: sha('2'), kind: 'delta', findings: true, firstAt: at(2), finishedAt: at(2), pending: false })
    // Two runs on a head whose earlier run never ended: the one that fails does not take the other's place with it.
    admit(runs, '3', 'delta', 3, { token: 'dead' })
    const late = at(3) + AGE + 1
    assert.equal(readRecord(runs, KEY, late, AGE).some((e) => e.head === sha('3')), false)
    for (const token of ['run-x', 'run-y']) assert.equal(admitReview(runs, KEY, { head: sha('3'), kind: 'delta', limits: LIMITS, allowed: false, now: late, maxAgeMs: AGE, token }).admitted, true)
    releaseReview(runs, KEY, sha('3'), 'run-x')
    assert.equal(readRecord(runs, KEY, late + 1, AGE).some((e) => e.head === sha('3')), true)
  })

  it('stops counting the place of a run that never ended, after the longest a run can take', () => {
    const runs = tempDir()
    done(runs, '1', 'whole', 1)
    done(runs, '2', 'delta', 2)
    admit(runs, '3', 'delta', 3)
    assert.equal(readRecord(runs, KEY, at(3) + AGE, AGE).length, 3)
    assert.equal(readRecord(runs, KEY, at(3) + AGE + 1, AGE).length, 2)
    const later = admitReview(runs, KEY, { head: sha('4'), kind: 'delta', limits: LIMITS, allowed: false, now: at(3) + AGE + 1, maxAgeMs: AGE, token: 'token-4' })
    assert.equal(later.admitted, true)
    // The run that was taken for dead ends after all: its review still goes on record.
    done(runs, '3', 'delta', 124)
    assert.equal(heads(read(runs, 125)), '1234')
    const config = parsePrReviewSettings({ prReviewClaudeCommand: 'claude', prReviewCiWaitMinutes: 45, prReviewNoCiGraceMinutes: 5, prReviewReviewerTimeoutMinutes: 15 }).config
    assert.equal(pendingMaxAgeMs(config), (45 + 5 + 2 * 15 * 3 + 30) * MIN)
  })
})

describe('delta cap: what a refusal says', () => {
  const entry = (c: string, minute: number, findings: boolean | null = true): RecordedHead => ({ head: sha(c), kind: 'delta', findings, firstAt: at(minute), finishedAt: at(minute), pending: false })
  const limits = { cap: 2, wholeCap: 0 }

  it('after a last review with findings: the owner may allow one more, hold, or merge what was reviewed', () => {
    const state = capState([entry('1', 1, false), entry('2', 2, true)], sha('a'), limits)
    for (const flow of ['pr', 'pr-auto', 'work'] as const) {
      const text = capRefusal(limits.cap, state, sha('a'), flow, false)
      const unit = flow === 'work' ? 'line of work' : 'pull request'
      assert.ok(text.startsWith(`delta reviews stop at 2 on one ${unit}, and 2 heads already count against that. Head aaaaaaaaaaaa is not reviewed`), text)
      assert.match(text, /Do not fix and review again by yourself: put the decision to the owner: allow one more review, of this head, or hold the (pull request|work)\./, flow)
      assert.match(text, /The last of those reviews, of head 222222222222, had findings, so the owner may also merge and file the finding as a follow-up/, flow)
      assert.match(text, /Give the owner the finding, its failure scenario and whether it can occur in the shipped program, and say that head aaaaaaaaaaaa is not reviewed\./, flow)
      // Both ways of starting the review are named in every flow: a session may use either.
      assert.match(text, /Only when the owner has allowed one more review, start it again with --delta-after-cap \(review_work: "delta_after_cap": true\): it lets this one head through\.$/, flow)
    }
    assert.match(capRefusal(1, capState([entry('1', 1)], sha('a'), { cap: 1, wholeCap: 0 }), sha('a'), 'pr', false), /and 1 head already counts against that\./)
  })

  it('after a clean last review, or one whose result is not known: no finding is spoken of and no merge is offered', () => {
    for (const findings of [false, null]) {
      const text = capRefusal(limits.cap, capState([entry('1', 1, true), entry('2', 2, findings)], sha('a'), limits), sha('a'), 'pr-auto', false)
      assert.equal(/finding|merge/.test(text), false, text)
      assert.match(text, /Head aaaaaaaaaaaa is not reviewed, and no further head is reviewed before the owner decides\./)
      assert.match(text, /put the decision to the owner: allow one more review, of this head, or hold the pull request\. Only when the owner has allowed/)
    }
  })

  it('while another run holds the last place: wait and start again, with no word of the owner', () => {
    const text = capRefusal(limits.cap, capState([entry('1', 1)], sha('a'), limits), sha('a'), 'work', true)
    assert.ok(text.startsWith('delta reviews stop at 2 on one line of work, and a review that is still running holds the last of them. Head aaaaaaaaaaaa is not reviewed.'), text)
    assert.match(text, /Wait for that review to end, then start this one again\./)
    assert.equal(/owner|--delta-after-cap/.test(text), false, text)
  })
})

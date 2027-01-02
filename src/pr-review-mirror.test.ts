import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { planMirror, mirrorDirName, type MirrorRequest } from './pr-review-mirror'
import { VERDICT_SCHEMA, validateVerdict, type WorkVerdictFile } from './pr-review'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const FROM = 'c'.repeat(40)

const work = (over: Partial<WorkVerdictFile> = {}): WorkVerdictFile => ({
  schema: VERDICT_SCHEMA, kind: 'work', repo: 'o/r', branch: 'feat/x', head: HEAD, base: BASE, baseRef: 'origin/main', fromHead: null,
  diffHash: 'd'.repeat(64), round: 1, verdict: 'clean', errorKind: null,
  providers: [{ name: 'codex', verdict: 'clean', errorKind: null }], startedAt: '2027-01-01T00:00:00.000Z', finishedAt: '2027-01-01T00:10:00.000Z', ...over
})

const request = (over: Partial<MirrorRequest> = {}): MirrorRequest => ({
  work: work(), number: 7, pull: { state: 'open', headSha: HEAD, baseSha: BASE }, baseCovered: true, ci: 'success', ...over
})

describe('planMirror', () => {
  it('names the folder as the pull request flow does', () => {
    assert.equal(mirrorDirName('o/r', 7, HEAD, null), 'o__r-7-aaaaaaaaaaaa')
    assert.equal(mirrorDirName('o/r', 7, HEAD, FROM), 'o__r-7-aaaaaaaaaaaa-delta-cccccccccccc')
  })

  it('turns a clean whole work review into a whole verdict of the pull request', () => {
    const plan = planMirror(request())
    assert.ok(plan.ok)
    assert.equal(plan.dirName, 'o__r-7-aaaaaaaaaaaa')
    assert.equal(plan.verdict.kind, 'whole')
    assert.equal(plan.verdict.number, 7)
    assert.equal(plan.verdict.verdict, 'clean')
    assert.equal(plan.verdict.ci, 'success')
    assert.equal(validateVerdict(plan.verdict).ok, true)
  })

  it('turns a delta work review into a delta verdict with its delta fields', () => {
    const delta = { fromHead: FROM, deltaHash: 'e'.repeat(64), files: [], fullTextFiles: [], coverage: null }
    const plan = planMirror(request({ work: work({ fromHead: FROM }), delta, fromHeadRecorded: true }))
    assert.ok(plan.ok)
    assert.equal(plan.verdict.kind, 'delta')
    assert.equal(plan.dirName, 'o__r-7-aaaaaaaaaaaa-delta-cccccccccccc')
  })

  const refused: [string, Partial<MirrorRequest>, RegExp][] = [
    ['an error verdict', { work: work({ verdict: 'error', errorKind: 'git' }) }, /ended in an error/],
    ['a pull request that is not open', { pull: { state: 'closed', headSha: HEAD, baseSha: BASE } }, /closed, not open/],
    ['a head the forge does not have', { pull: { state: 'open', headSha: 'f'.repeat(40), baseSha: BASE } }, /push the reviewed commit/],
    ['a base that is not the pull request\'s merge base', { baseCovered: false }, /merge base of the pull request's base/],
    ['a repository that origin does not name', { work: work({ repo: 'local/folder' }) }, /not an OWNER\/REPO/],
    ['a delta review without its delta fields', { work: work({ fromHead: FROM }) }, /do not match the kind/],
    ['a whole review with delta fields', { delta: { fromHead: FROM, deltaHash: null, files: [], fullTextFiles: [], coverage: null } }, /do not match the kind/],
    ['a delta review whose starting head has no recorded review', { work: work({ fromHead: FROM }), delta: { fromHead: FROM, deltaHash: null, files: [], fullTextFiles: [], coverage: null } }, /chain of reviews has a gap/],
    ['a head whose CI has not finished', { ci: 'pending' }, /CI on the head has not finished/],
    ['a head whose CI failed', { ci: 'failure' }, /CI on the head ended as "failure"/],
    ['a number that is not a pull request', { number: 0 }, /not a positive whole number/]
  ]
  for (const [name, over, reason] of refused) {
    it(`refuses ${name}`, () => {
      const plan = planMirror(request(over))
      assert.equal(plan.ok, false)
      assert.match(plan.ok ? '' : plan.reason, reason)
    })
  }
})

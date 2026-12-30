import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { applyReviewProcess, defaultReviewProcess, parseReviewProcess } from './pr-review-process'
import { fastFindings, fastFolder, fastPrKey, publishMediums, screenChange, type FastRequest } from './pr-review-fast'
import { parsePrReviewSettings, type ReviewerResult } from './pr-review'

const result = (text: string, verdict: ReviewerResult['verdict'] = 'findings'): ReviewerResult => ({ name: 'claude', verdict, text })

it('rejects missing, ambiguous, unbounded and secret-bearing fast answers without declaring the screen passed', () => {
  for (const r of [
    [], [result('failed', 'error'), result('[High] crash')], [result('No findings.\n[High] crash', 'clean')],
    [result('[Medium] first [High] second')], [result('[Low] ' + 'x'.repeat(3001))],
    [result('High: unstructured')], [result('[Medium] private-example-token')], [result('[Medium] hidden\u200btext')]
  ]) assert.throws(() => fastFindings(r, ['private-example-token']))
  assert.deepEqual(fastFindings([result('[Medium] bug\n[Low] nit'), result('[Critical] loss\n[Medium] bug')], []), { blocked: true, medium: ['bug'] })
})

it('validates the two model sets and the ten-round ceiling', () => {
  const p = parseReviewProcess({}).process
  assert.deepEqual([p.fastRounds, p.wholeRoundCap, p.deltaReviewCap], [10, 3, 5])
  for (const v of [-1, 0.1, 11, null, '10']) assert.ok(parseReviewProcess({ fastRounds: v }).errors.length)
  for (const bad of ['-bad', 'a b', '', null]) assert.equal(parseReviewProcess({ fastModels: { google: bad }, phaseTwoClaude: bad }).errors.length, 2)
  assert.deepEqual(parseReviewProcess({ fastRounds: 0 }).errors, [])
})

it('stops at ten, requires a different head after the tenth blocker and carries Mediums across all rounds', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'two-phase-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  const key = fastPrKey('forge/a/b', 9)
  let calls = 0
  const bodies: string[] = []
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, defaultReviewProcess()),
    runsDir, key, head: '', secrets: [], print: () => {},
    review: async () => [result('[High] crash\n[Medium] item ' + ++calls)],
    publish: async dir => {
      await publishMediums(dir, 9, [], {
        create: async (_, body) => { bodies.push(body); return 35 },
        link: async comment => { assert.match(comment, /#35/); return 'linked' }
      })
    }
  }
  for (let i = 1; i <= 10; i++) {
    req.head = String(i).padStart(40, '0')
    const stop = await screenChange(req)
    assert.equal(stop?.round, i)
    assert.equal(stop?.verdict, 'findings')
  }
  assert.match((await screenChange(req))!.next!, /next commit starts phase 2/)
  assert.equal(bodies.length, 0)
  req.head = 'b'.repeat(40)
  assert.equal(await screenChange(req), null)
  assert.equal(await screenChange(req), null)
  assert.equal(calls, 10)
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].match(/item /g)?.length, 10)
  fs.writeFileSync(path.join(fastFolder(runsDir, key), 'screen.json'), 'bad')
  await assert.rejects(screenChange(req))
})

it('keeps a rewritten PR’s Medium queue at the limit and requires publication before phase two', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-rewrite-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, { ...defaultReviewProcess(), fastRounds: 1 }),
    runsDir, key: fastPrKey('forge/a/b', 9), head: 'a'.repeat(40), secrets: [], print: () => {},
    review: async () => [result('[High] blocker\n[Medium] keep this')],
    publish: async () => { throw new Error('publication denied') }
  }
  assert.equal((await screenChange(req))?.verdict, 'findings')
  req.head = 'b'.repeat(40)
  req.review = async () => assert.fail('all fast rounds have been spent')
  await assert.rejects(screenChange(req), /publication denied/)
  req.config.process!.fastRounds = 0
  let linked = false
  req.publish = async dir => {
    await publishMediums(dir, 9, [], {
      create: async (_, body) => { assert.match(body, /keep this/); return 12 },
      link: async () => { linked = true; return 'linked' }
    })
  }
  assert.equal(await screenChange(req), null)
  assert.equal(linked, true)
})

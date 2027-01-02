import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { applyReviewProcess, defaultReviewProcess, parseReviewProcess } from './pr-review-process'
import { fastFindings, fastFolder, fastPrKey, publishMediums, PublishRefused, screenChange, type FastRequest } from './pr-review-fast'
import { parsePrReviewSettings, type ReviewerResult } from './pr-review'

const result = (text: string, verdict: ReviewerResult['verdict'] = 'findings'): ReviewerResult => ({ name: 'claude', verdict, text })

it('rejects missing, ambiguous, unbounded and secret-bearing fast answers without declaring the screen passed', () => {
  for (const r of [
    [], [result('failed', 'error'), { ...result('[High] crash'), name: 'codex' }], [result('No findings.\n[High] crash', 'clean')],
    [result('[Medium] first [High] second')], [result('[Low] ' + 'x'.repeat(3001))],
    [result('High: unstructured')], [result('[Medium] private-example-token')], [result('[Medium] hidden\u200btext')]
  ]) assert.throws(() => fastFindings(r, ['private-example-token']))
  const findings = fastFindings([result('[Medium] bug\n[Low] nit'), { ...result('[Critical] loss\n[Medium] bug'), name: 'codex' }], [])
  assert.equal(findings.blocked, true)
  assert.deepEqual(findings.medium, ['bug'])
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
    review: async () => [result('[High] crash ' + ++calls + '\n[Medium] item ' + calls)],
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

it('revisits an ancestor without spending another round or losing a later queue, including at publication', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revisit-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  const [a, b, sibling, c] = ['1', '2', '3', '4'].map(n => n.repeat(40))
  const seen: string[] = []
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, defaultReviewProcess()),
    runsDir, key: 'work', head: a, secrets: [], print: () => {},
    continues: async earlier => earlier === a || (earlier === b && req.head === c),
    review: async () => {
      seen.push(req.head)
      return [result((req.head === b ? '[High] fix before c\n' : '') + '[Medium] report ' + req.head[0])]
    }
  }
  const dir = fastFolder(runsDir, req.key)
  for (const head of [a, b, a, b, a, sibling, a]) {
    req.head = head
    const stop = await screenChange(req)
    if (head === b) assert.equal(stop?.verdict, 'findings')
    else assert.equal(stop, null)
  }
  assert.deepEqual(seen, [a, b, sibling])
  const bodies: string[] = []
  await publishMediums(dir, 7, [], {
    head: a, covers: req.continues, link: async () => 'linked',
    create: async (_, body) => { bodies.push(body); return 42 }
  })
  assert.equal(bodies.length, 1)
  assert.match(bodies[0], /report 1/)
  assert.doesNotMatch(bodies[0], /report [23]/)
  req.head = c
  assert.equal(await screenChange(req), null)
  const screen = JSON.parse(fs.readFileSync(path.join(dir, 'screen.json'), 'utf8'))
  assert.deepEqual(screen.medium, ['report 1', 'report 2', 'report 4'])
  assert.equal(screen.rounds, 3)
})

it('prefers a screened descendant even if an ancestor was reviewed later or sequence numbers are missing', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'descendant-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  const [a, b, sibling, c] = ['1', '2', '3', '4'].map(n => n.repeat(40))
  for (const legacy of [false, true]) {
    const dir = fastFolder(runsDir, String(legacy))
    fs.mkdirSync(dir, { recursive: true })
    for (const [i, head] of [b, a, sibling].entries()) {
      const file = head === sibling ? 'screen.json' : 'prior-' + head + '.json'
      fs.writeFileSync(path.join(dir, file), JSON.stringify({
        head, blocked: false, medium: [head], rounds: head === b ? 2 : 1, sequence: legacy ? undefined : i + 1
      }))
    }
    const issues = await publishMediums(dir, 8, [], {
      head: c, covers: async earlier => earlier !== sibling,
      ancestor: async (earlier, later) => earlier === a && later === b,
      create: async (_, body) => { assert.ok(body.includes(b)); return 43 }, link: async () => 'linked'
    })
    assert.deepEqual(issues, [43])
  }
})

function rotationFixture() {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-'))
  const config = applyReviewProcess(parsePrReviewSettings({
    prReviewCodexCommand: 'codex', prReviewClaudeCommand: 'claude', prReviewGoogleCommand: 'agy'
  }).config, defaultReviewProcess())
  const calls: string[][] = []
  const rechecks: string[] = []
  const run = (round: number, answers: Partial<Record<ReviewerResult['name'], string>>, base = 'main') =>
    screenChange({
      config, runsDir, key: 'rotation', head: round.toString(16).padStart(40, '0'), base,
      secrets: [], print: () => {}, continues: async () => true,
      review: async (fast, _dir, recheck) => {
        rechecks.push(recheck)
        calls.push(fast.reviewers.map(r => r.name))
        return fast.reviewers.map(({ name }) => {
          const text = answers[name] ?? 'No findings.'
          return { name, text, verdict: text === 'No findings.' ? 'clean' : 'findings' }
        })
      }
    })
  return { run, calls, config, rechecks, file: path.join(fastFolder(runsDir, 'rotation'), 'screen.json'), cleanup: () => fs.rmSync(runsDir, { recursive: true, force: true }) }
}

it('drops individual fast models after two successful quiet rounds and resets each streak on a new blocker', async t => {
  const { run, calls, cleanup } = rotationFixture()
  t.after(cleanup)
  const team = ['codex', 'claude', 'google']
  await run(1, { google: '[High] crash', claude: '[Medium] typo' })
  await run(1, {})
  assert.equal((await run(2, { codex: 'invalid reply', google: '[High] lost edits' }))?.verdict, 'error')
  await run(2, { codex: '[Critical] deletion', claude: '[Low] spacing' })
  await run(3, { google: '[High] lost edits' })
  await run(4, { google: '[High] corruption' })
  assert.equal(await run(5, {}), null)
  assert.deepEqual(calls, [team, team, team, ['codex', 'google'], ['codex', 'google'], ['google']])
})

it('gives a replacement model a fresh streak and resets all models on a new local merge base', async t => {
  const { run, calls, config, cleanup } = rotationFixture()
  t.after(cleanup)
  await run(1, { google: '[Critical] deletion' })
  await run(2, { google: '[High] crash' })
  config.process!.fastModels.claude = 'replacement'
  await run(3, { google: '[High] lost edits' })
  await run(4, {}, 'new-base')
  assert.deepEqual(calls[2], ['claude', 'google'])
  assert.deepEqual(calls[3], ['codex', 'claude', 'google'])
})

it('still blocks on repeats but they do not restart a streak, even when every model drops out', async t => {
  const { run, calls, cleanup } = rotationFixture()
  t.after(cleanup)
  await run(1, { claude: '[High] bad update' })
  await run(2, { claude: '[High]   bad update  \r' })
  const stop = await run(3, { claude: '[High] bad update' })
  assert.equal(stop?.verdict, 'findings')
  assert.match(stop!.next!, /next commit starts phase 2/)
  assert.equal((await run(3, {}))?.verdict, 'findings')
  assert.equal(await run(4, {}), null)
  assert.deepEqual(calls.slice(2), [['claude']])
})

it('moves to the full review after fixes when the remaining team falls below the configured minimum', async t => {
  const { run, config, calls, cleanup } = rotationFixture()
  t.after(cleanup)
  config.process!.minReviewers = 2
  await run(1, { claude: '[High] crash' })
  assert.match((await run(2, { claude: '[High] shutdown' }))!.next!, /next commit starts phase 2/)
  assert.equal(await run(3, {}), null)
  assert.equal(calls.length, 2)
})

it('keeps a retired model out when its provider is temporarily disabled', async t => {
  const { run, calls, config, cleanup } = rotationFixture()
  t.after(cleanup)
  await run(1, { google: '[High] one' })
  await run(2, { google: '[High] two' })
  const team = config.reviewers
  config.reviewers = team.filter(r => r.name !== 'codex')
  await run(3, { google: '[High] three' })
  config.reviewers = team
  await run(4, {})
  assert.deepEqual(calls.slice(2), [['google'], ['google']])
})

it('never counts a partial or duplicate set of replies as a completed rotation', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'incomplete-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  const config = applyReviewProcess(parsePrReviewSettings({ prReviewCodexCommand: 'codex', prReviewClaudeCommand: 'claude' }).config, defaultReviewProcess())
  const reply = result('[High] crash')
  for (const results of [[reply], [reply, reply], [reply, { ...reply, name: 'google' }]]) {
    const stop = await screenChange({
      config, runsDir, key: 'rotation', head: 'a'.repeat(40), secrets: [], print: () => {},
      review: async () => results
    })
    assert.equal(stop?.verdict, 'error')
    assert.equal(fs.existsSync(path.join(fastFolder(runsDir, 'rotation'), 'screen.json')), false)
  }
})

it('requires a new commit and gives surviving models the repeated blocker to recheck', async t => {
  const { run, calls, rechecks, cleanup } = rotationFixture()
  t.after(cleanup)
  for (const i of [1, 2, 3]) {
    const stop = await run(i, { claude: '[High] crash in f(x)\n[Medium] detail', google: '[High] defect ' + i })
    assert.equal(stop?.verdict, 'findings')
  }
  assert.equal((await run(3, {}))?.verdict, 'findings')
  assert.equal(calls.length, 3)
  assert.equal(await run(4, {}), null)
  assert.deepEqual(calls[3], ['google'])
  assert.match(rechecks[3], /> \[High\] crash in f\(x\)/)
  assert.doesNotMatch(rechecks[3], /detail|defect/)
})

it('keeps legacy budgets and Mediums but starts counting only identifiable models', async t => {
  const { run, file, calls, cleanup } = rotationFixture()
  t.after(cleanup)
  await run(1, { google: '[High] one', claude: '[Medium] keep' })
  await run(2, { google: '[High] two' })
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete legacy.streaks
  fs.writeFileSync(file, JSON.stringify(legacy))
  assert.equal((await run(3, { google: '[High] three' }))?.round, 3)
  await run(4, { google: '[High] four' })
  await run(5, {})
  assert.deepEqual(calls.slice(2), [['codex', 'claude', 'google'], ['codex', 'claude', 'google'], ['google']])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).medium, ['keep'])
})

it('preserves spaces in quoted inputs when identifying a new blocker', async t => {
  const { run, calls, cleanup } = rotationFixture()
  t.after(cleanup)
  await run(1, { claude: '[High] parser accepts "a b"' })
  await run(2, { google: '[High] crash' })
  await run(3, { claude: '[High] parser accepts "ab"' })
  await run(4, {})
  assert.deepEqual(calls[3], ['claude', 'google'])
})

it('keeps the answers of a round when publication is refused, and files the Mediums on the next call', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-refused-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  let reviews = 0
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, defaultReviewProcess()),
    runsDir, key: fastPrKey('forge/a/b', 9), head: 'a'.repeat(40), secrets: [], print: () => {},
    review: async () => { reviews++; return [result('[Medium] keep this')] },
    publish: async () => { throw new PublishRefused('repo_dir is not the session worktree') }
  }
  const stop = await screenChange(req)
  assert.equal(stop?.verdict, 'findings')
  assert.equal(stop?.results.length, 1)
  assert.match(stop!.results[0].text, /keep this/)
  assert.match(stop!.detail!, /Mediums not filed: repo_dir is not the session worktree/)
  assert.equal(reviews, 1)
  let filed = ''
  req.publish = async dir => {
    await publishMediums(dir, 9, [], { create: async (_, body) => { filed = body; return 5 }, link: async () => 'linked' })
  }
  assert.equal(await screenChange(req), null)
  assert.match(filed, /keep this/)
  assert.equal(reviews, 1, 'the retry spends no second round')
})

it('returns the answers and the carried Mediums on a second refused run of one head', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-refused2-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  let round = 0
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, defaultReviewProcess()),
    runsDir, key: fastPrKey('forge/a/b', 9), head: 'a'.repeat(40), secrets: [], print: () => {},
    review: async () => [result(++round === 1 ? '[High] crash\n[Medium] carried' : 'No findings.', round === 1 ? 'findings' : 'clean')],
    publish: async () => { throw new PublishRefused('denied') }
  }
  assert.equal((await screenChange(req))?.verdict, 'findings')
  req.head = 'b'.repeat(40)
  const first = await screenChange(req)
  assert.match(first!.detail!, /carried/)
  const second = await screenChange(req)
  assert.equal(second?.verdict, 'findings')
  assert.equal(second!.results.length, 1, 'the stored answers come back')
  assert.match(second!.detail!, /Mediums not filed: denied[\s\S]*carried/)
  assert.equal(round, 2)
})

it('does not file twice after a successful publication, and drops a stale head’s answers on refusal', async t => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-once-'))
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }))
  let created = 0
  let refuse = false
  const req: FastRequest = {
    config: applyReviewProcess(parsePrReviewSettings({ prReviewClaudeCommand: 'claude' }).config, { ...defaultReviewProcess(), fastRounds: 1 }),
    runsDir, key: fastPrKey('forge/a/b', 9), head: 'a'.repeat(40), secrets: [], print: () => {},
    review: async () => [result('[High] crash\n[Medium] edge')],
    publish: async dir => {
      if (refuse) throw new PublishRefused('denied', 'custom next step')
      await publishMediums(dir, 9, [], { create: async () => { created++; return 5 }, link: async () => 'linked' })
    }
  }
  assert.equal((await screenChange(req))?.verdict, 'findings')
  req.head = 'b'.repeat(40)
  refuse = true
  const stale = await screenChange(req)
  assert.equal(stale?.results.length, 0, 'the answers of head a are not returned for head b')
  assert.equal(stale?.next, 'custom next step')
  refuse = false
  assert.equal(await screenChange(req), null)
  assert.equal(await screenChange(req), null)
  assert.equal(created, 1)
})

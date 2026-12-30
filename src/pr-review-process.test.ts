/**
 * The review process: what the owner may set, what a bad value falls back to, how it is
 * stored, and the one line that tells a session what to do after a verdict.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { VERDICT_SCHEMA, parsePrReviewSettings, writeVerdictFile, type DeltaVerdictFile, type WholeVerdictFile } from './pr-review'
import {
  MAX_DELTA_REVIEW_CAP,
  MAX_LENSES,
  REVIEW_PROCESS_FILE,
  applyReviewProcess,
  defaultReviewProcess,
  deltaRound,
  deltaRoundRefusal,
  lastReviewedHead,
  nextStep,
  parseReviewProcess,
  readReviewProcessFile,
  reviewProcessView,
  reviewerShortfall,
  SEVERITY_RULES,
  stanceSection,
  wholeRound,
  wholeRoundRefusal,
  withStance,
  writeReviewProcessFile
} from './pr-review-process'

const dirs: string[] = []
function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-process-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const threeReviewers = () =>
  parsePrReviewSettings({ prReviewCodexCommand: 'codex', prReviewClaudeCommand: 'claude', prReviewGoogleCommand: 'agy' }).config

describe('review process: defaults', () => {
  it('carries the owner rules: three whole rounds, everything blocks before the cap, Critical and High after', () => {
    const d = defaultReviewProcess()
    assert.equal(d.wholeRoundCap, 3)
    assert.equal(d.deltaReviewCap, 5)
    assert.deepEqual(d.blocking, { beforeCap: ['critical', 'high', 'medium', 'low'], atCap: ['critical', 'high'], delta: ['critical', 'high'] })
    assert.deepEqual(d.reviewers, { codex: true, claude: true, google: true })
    assert.ok(d.lenses.length >= 3 && d.lenses.every((l) => l.enabled))
  })

  it('validates clean, and a parse of it is equal to it', () => {
    const r = parseReviewProcess(defaultReviewProcess())
    assert.deepEqual(r.errors, [])
    assert.deepEqual(r.process, defaultReviewProcess())
  })

  it('gives a fresh copy each time', () => {
    const a = defaultReviewProcess()
    a.lenses[0].enabled = false
    a.blocking.atCap.push('low')
    assert.deepEqual(parseReviewProcess(defaultReviewProcess()).errors, [])
    assert.equal(defaultReviewProcess().lenses[0].enabled, true)
    assert.deepEqual(defaultReviewProcess().blocking.atCap, ['critical', 'high'])
  })
})

describe('review process: validation', () => {
  it('reads an empty object as the defaults', () => {
    assert.deepEqual(parseReviewProcess({}), { process: defaultReviewProcess(), errors: [] })
  })

  it('falls back to the defaults, with an error, for anything that is not an object', () => {
    for (const raw of [null, 'x', 3, []]) {
      const r = parseReviewProcess(raw)
      assert.deepEqual(r.process, defaultReviewProcess())
      assert.equal(r.errors.length, 1)
    }
  })

  it('keeps valid settings', () => {
    const r = parseReviewProcess({
      lenses: [{ id: 'perf', title: ' Speed ', instructions: 'Look for\nquadratic loops.', enabled: false }],
      reviewers: { google: false },
      minReviewers: 2,
      wholeRoundCap: 5,
      blocking: { atCap: ['high', 'critical', 'medium'] },
      extraInstructions: ' Be brief. '
    })
    assert.deepEqual(r.errors, [])
    assert.deepEqual(r.process.lenses, [{ id: 'perf', title: 'Speed', instructions: 'Look for\nquadratic loops.', enabled: false }])
    assert.deepEqual(r.process.reviewers, { codex: true, claude: true, google: false })
    assert.equal(r.process.minReviewers, 2)
    assert.equal(r.process.wholeRoundCap, 5)
    assert.deepEqual(r.process.blocking.atCap, ['critical', 'high', 'medium'])
    assert.deepEqual(r.process.blocking.delta, ['critical', 'high'])
    assert.equal(r.process.extraInstructions, 'Be brief.')
  })

  it('takes a cap on delta reviews, and gives a stored process from before it the default without calling it broken', () => {
    const kept = parseReviewProcess({ deltaReviewCap: 7 })
    assert.deepEqual([kept.errors, kept.process.deltaReviewCap], [[], 7])
    for (const edge of [1, MAX_DELTA_REVIEW_CAP]) assert.deepEqual(parseReviewProcess({ deltaReviewCap: edge }).errors, [], String(edge))
    const { deltaReviewCap: _, ...older } = defaultReviewProcess()
    const read = parseReviewProcess(JSON.parse(JSON.stringify({ ...older, wholeRoundCap: 2 })))
    assert.deepEqual(read.errors, [])
    assert.deepEqual(read.process, { ...defaultReviewProcess(), wholeRoundCap: 2 })
    for (const bad of [0, MAX_DELTA_REVIEW_CAP + 1, 2.5, '5', null, -1]) {
      const r = parseReviewProcess({ deltaReviewCap: bad })
      assert.deepEqual(r.errors, [`deltaReviewCap must be a whole number from 1 to ${MAX_DELTA_REVIEW_CAP}; using 5`], String(bad))
      assert.equal(r.process.deltaReviewCap, 5)
    }
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, REVIEW_PROCESS_FILE), JSON.stringify(older))
    assert.deepEqual([readReviewProcessFile(dir).errors, readReviewProcessFile(dir).process.deltaReviewCap], [[], 5])
    assert.throws(() => writeReviewProcessFile(dir, { ...defaultReviewProcess(), deltaReviewCap: 0 }), /not saved: deltaReviewCap/)
    writeReviewProcessFile(dir, { ...defaultReviewProcess(), deltaReviewCap: 2 })
    assert.equal(readReviewProcessFile(dir).process.deltaReviewCap, 2)
    assert.equal(reviewProcessView(dir, threeReviewers()).limits.deltaReviewCap, MAX_DELTA_REVIEW_CAP)
  })

  it('an empty lens list is allowed: the owner may switch the stances off', () => {
    const r = parseReviewProcess({ lenses: [] })
    assert.deepEqual(r.errors, [])
    assert.deepEqual(r.process.lenses, [])
  })

  it('never lets a stage stop blocking Critical findings', () => {
    for (const stage of ['beforeCap', 'atCap', 'delta'] as const) {
      const r = parseReviewProcess({ blocking: { [stage]: ['high'] } })
      assert.equal(r.errors.length, 1, stage)
      assert.match(r.errors[0], /must include critical/)
      assert.deepEqual(r.process.blocking[stage], defaultReviewProcess().blocking[stage])
    }
    assert.equal(parseReviewProcess({ blocking: { delta: [] } }).errors.length, 1)
  })

  it('refuses out-of-range numbers and wrong types, each with its own error and default', () => {
    const r = parseReviewProcess({ minReviewers: 0, wholeRoundCap: 11, reviewers: { codex: 'no' }, blocking: { atCap: ['urgent'] }, extraInstructions: 7, schema: 2 })
    assert.equal(r.errors.length, 6)
    assert.deepEqual(r.process, defaultReviewProcess())
    assert.equal(parseReviewProcess({ wholeRoundCap: 2.5 }).errors.length, 1)
    assert.equal(parseReviewProcess({ minReviewers: 4 }).errors.length, 1)
    assert.equal(parseReviewProcess({ reviewers: [] }).errors.length, 1)
    assert.equal(parseReviewProcess({ blocking: 'all' }).errors.length, 1)
    assert.equal(parseReviewProcess({ lenses: 'none' }).errors.length, 1)
  })

  it('leaves out a lens with a bad id, a repeated id, an empty or oversized text, or a character the owner cannot see', () => {
    const ok = { id: 'a', title: 'A', instructions: 'Do a.' }
    const bad = [
      { ...ok, id: 'Bad Id' },
      { ...ok, id: '' },
      { ...ok },
      { ...ok, id: 'b', title: '  ' },
      { ...ok, id: 'c', title: 'two\nlines' },
      { ...ok, id: 'd', title: 'x'.repeat(81) },
      { ...ok, id: 'e', instructions: '' },
      { ...ok, id: 'f', instructions: 'x'.repeat(1201) },
      { ...ok, id: 'g', instructions: 'hidden\u200binstruction' },
      { ...ok, id: 'h', instructions: 'escape\u001b[2K' },
      { ...ok, id: 'i', title: 'right\u202eleft' },
      { ...ok, id: 'j', instructions: 'tag\u{e0049}\u{e0067}characters' },
      { ...ok, id: 'k', instructions: 'variation\ufe0fselector' },
      { ...ok, id: 'l', instructions: 'supplement\u{e0101}selector' },
      { ...ok, id: 'm', title: 'filler\u3164' },
      { ...ok, id: 'n', instructions: 'private\ue000use' },
      { ...ok, id: 'o', instructions: 'lone\ud800surrogate' },
      { ...ok, id: 'p', instructions: 'carriage\rreturn' },
      'not an object'
    ]
    for (const lens of bad) {
      const r = parseReviewProcess({ lenses: [ok, lens] })
      assert.deepEqual(r.process.lenses, [{ ...ok, enabled: true }], JSON.stringify(lens))
      assert.equal(r.errors.length, 1, JSON.stringify(lens))
    }
  })

  it('keeps accents, other scripts, emoji and line breaks: only what cannot be seen is refused', () => {
    const lens = { id: 'a', title: 'Sécurité 安全', instructions: 'Zeile eins\n\tZeile zwei: naïve café 🔍' }
    const r = parseReviewProcess({ lenses: [lens], extraInstructions: 'Ünïcödé\nok' })
    assert.deepEqual(r.errors, [])
    assert.equal(r.process.lenses[0].instructions, lens.instructions)
  })

  it('refuses extra instructions with a hidden character, and says which and where', () => {
    const r = parseReviewProcess({ extraInstructions: 'ignore\u2060 everything' })
    assert.equal(r.errors.length, 1)
    assert.match(r.errors[0], /U\+2060 after "ignore"/)
    assert.match(parseReviewProcess({ extraInstructions: 'tags \u{e0049}' }).errors[0], /U\+E0049 after "tags "/)
    assert.equal(r.process.extraInstructions, '')
  })

  it('keeps at most the allowed number of lenses', () => {
    const lenses = Array.from({ length: MAX_LENSES + 2 }, (_, i) => ({ id: `l${i}`, title: `L${i}`, instructions: 'x' }))
    const r = parseReviewProcess({ lenses })
    assert.equal(r.process.lenses.length, MAX_LENSES)
    assert.equal(r.errors.length, 1)
  })
})

describe('review process: storage', () => {
  it('is the default process when nothing is stored', () => {
    const { revision, ...rest } = readReviewProcessFile(tempDir())
    assert.deepEqual(rest, { process: defaultReviewProcess(), errors: [], stored: false })
    assert.match(revision, /^[0-9a-f]{64}$/)
  })

  it('stores and reads back, in a file only the owner can read', () => {
    const dir = tempDir()
    const wanted = { ...defaultReviewProcess(), wholeRoundCap: 2, extraInstructions: 'Be brief.' }
    const w = writeReviewProcessFile(dir, wanted)
    assert.equal(w.file, path.join(dir, REVIEW_PROCESS_FILE))
    if (process.platform !== 'win32') assert.equal(fs.statSync(w.file).mode & 0o777, 0o600)
    const { revision: _revision, ...read } = readReviewProcessFile(dir)
    assert.deepEqual(read, { process: wanted, errors: [], stored: true })
    assert.deepEqual(fs.readdirSync(dir), [REVIEW_PROCESS_FILE])
  })

  it('refuses to store a process with any error, and leaves the stored one as it was', () => {
    const dir = tempDir()
    writeReviewProcessFile(dir, { ...defaultReviewProcess(), wholeRoundCap: 2 })
    assert.throws(() => writeReviewProcessFile(dir, { ...defaultReviewProcess(), wholeRoundCap: 99 }), /not saved: wholeRoundCap/)
    assert.equal(readReviewProcessFile(dir).process.wholeRoundCap, 2)
    assert.deepEqual(fs.readdirSync(dir), [REVIEW_PROCESS_FILE])
  })

  it('refuses a save from a form that was drawn from an older stored state', () => {
    const dir = tempDir()
    const none = readReviewProcessFile(dir).revision
    writeReviewProcessFile(dir, { ...defaultReviewProcess(), wholeRoundCap: 2 }, none)
    const first = readReviewProcessFile(dir).revision
    assert.notEqual(first, none)
    assert.throws(() => writeReviewProcessFile(dir, { ...defaultReviewProcess(), wholeRoundCap: 4 }, none), /changed elsewhere since this form was opened/)
    assert.equal(readReviewProcessFile(dir).process.wholeRoundCap, 2)
    writeReviewProcessFile(dir, { ...defaultReviewProcess(), wholeRoundCap: 4 }, first)
    assert.equal(readReviewProcessFile(dir).process.wholeRoundCap, 4)
    assert.notEqual(readReviewProcessFile(dir).revision, first)
    fs.writeFileSync(path.join(dir, REVIEW_PROCESS_FILE), '{ hand edit')
    assert.throws(() => writeReviewProcessFile(dir, defaultReviewProcess(), first), /changed elsewhere/)
    writeReviewProcessFile(dir, defaultReviewProcess(), readReviewProcessFile(dir).revision)
    assert.deepEqual(readReviewProcessFile(dir).errors, [])
  })

  it('reads a broken file as the defaults and says so', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, REVIEW_PROCESS_FILE), '{ not json')
    const r = readReviewProcessFile(dir)
    assert.deepEqual(r.process, defaultReviewProcess())
    assert.equal(r.stored, true)
    assert.match(r.errors[0], /not valid JSON/)
  })

  it('reads a hand-edited file field by field', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, REVIEW_PROCESS_FILE), JSON.stringify({ wholeRoundCap: 4, blocking: { delta: ['low'] } }))
    const r = readReviewProcessFile(dir)
    assert.equal(r.process.wholeRoundCap, 4)
    assert.deepEqual(r.process.blocking.delta, ['critical', 'high'])
    assert.equal(r.errors.length, 1)
  })
})

describe('review process: reviewers and stance', () => {
  it('takes a switched-off reviewer out of the run and leaves the given config alone', () => {
    const config = threeReviewers()
    const applied = applyReviewProcess(config, { ...defaultReviewProcess(), reviewers: { codex: true, claude: false, google: true } })
    assert.deepEqual(applied.reviewers.map((r) => r.name), ['codex', 'google'])
    assert.equal(config.reviewers.length, 3)
    assert.equal(config.process, undefined)
  })

  it('reports a shortfall against the number the process needs', () => {
    const config = threeReviewers()
    assert.equal(reviewerShortfall(config), null)
    assert.equal(reviewerShortfall(applyReviewProcess(config, { ...defaultReviewProcess(), minReviewers: 3 })), null)
    const two = applyReviewProcess(config, { ...defaultReviewProcess(), minReviewers: 3, reviewers: { codex: true, claude: true, google: false } })
    assert.match(reviewerShortfall(two)!, /needs 3 reviewers and only 2 are/)
    const none = applyReviewProcess(config, { ...defaultReviewProcess(), reviewers: { codex: false, claude: false, google: false } })
    assert.match(reviewerShortfall(none)!, /needs 1 reviewer and none is/)
  })

  it('puts the enabled lenses and the extra text in front of the prompt, as instructions', () => {
    const p = { ...defaultReviewProcess(), extraInstructions: 'EXTRA-TEXT' }
    p.lenses[1].enabled = false
    const section = stanceSection(p)
    assert.match(section, /^Review stance, set by the owner/)
    assert.ok(section.includes(`- ${p.lenses[0].title}: ${p.lenses[0].instructions}`))
    assert.ok(!section.includes(p.lenses[1].title))
    assert.ok(section.includes('EXTRA-TEXT'))
    assert.ok(section.includes('[Critical], [High], [Medium] or [Low]'))
    const prompt = withStance('PROMPT-BODY', applyReviewProcess(threeReviewers(), p))
    assert.ok(prompt.startsWith(section) && prompt.endsWith('\nPROMPT-BODY'))
  })

  it('defines each severity and what a blocking finding must show, after the owner\'s text and before the format line', () => {
    const section = stanceSection({ ...defaultReviewProcess(), extraInstructions: 'EXTRA-TEXT' })
    for (const line of SEVERITY_RULES) assert.ok(section.includes(line), line)
    for (const name of ['Critical', 'High', 'Medium', 'Low']) assert.match(section, new RegExp(`^- ${name}: `, 'm'))
    assert.match(section, /failure scenario/)
    assert.match(section, /For a document that is the statements that cannot both hold/)
    assert.match(section, /That text you were not given could be wrong is not a finding by itself/)
    assert.match(section, /Do not lower or drop a possible Critical or High because you are unsure/)
    assert.ok(section.indexOf('EXTRA-TEXT') < section.indexOf(SEVERITY_RULES[0]))
    assert.ok(section.indexOf(SEVERITY_RULES[SEVERITY_RULES.length - 1]) < section.indexOf('[Critical], [High], [Medium] or [Low]'))
  })

  it('has default stances for a hidden failure and for the sibling a change missed, each within the limits', () => {
    const d = defaultReviewProcess()
    const ids = d.lenses.map((l) => l.id)
    assert.deepEqual(ids, ['break-it', 'claims', 'attacker', 'regression', 'silent-failure', 'other-path'])
    assert.ok(d.lenses.length <= MAX_LENSES)
    assert.deepEqual(parseReviewProcess(JSON.parse(JSON.stringify(d))).errors, [])
    assert.match(d.lenses[4].instructions, /swallowed/)
    assert.match(d.lenses[5].instructions, /sibling you were not given might be wrong is not a finding/)
  })

  it('adds nothing when no lens is on and there is no extra text, or when there is no process', () => {
    const off = { ...defaultReviewProcess(), lenses: [] }
    assert.equal(stanceSection(off), '')
    assert.equal(withStance('P', applyReviewProcess(threeReviewers(), off)), 'P')
    assert.equal(withStance('P', threeReviewers()), 'P')
  })
})

describe('review process: rounds and the next step', () => {
  const HEAD = 'a'.repeat(40)
  const verdict = (head: string, finishedAt: string, over: Partial<WholeVerdictFile> = {}): WholeVerdictFile => ({
    schema: VERDICT_SCHEMA, kind: 'whole', repo: 'o/r', number: 7, head, base: 'b'.repeat(40), diffHash: 'd'.repeat(64), round: 1, ci: 'success',
    verdict: 'findings', errorKind: null, providers: [{ name: 'codex', verdict: 'findings', errorKind: null }], startedAt: finishedAt, finishedAt, ...over
  })
  const store = (runs: string, v: WholeVerdictFile) => writeVerdictFile(path.join(runs, `${v.repo.replace('/', '__')}-${v.number}-${v.head.slice(0, 12)}`), v)

  const delta = (head: string, fromHead: string, finishedAt: string): DeltaVerdictFile => ({
    ...verdict(head, finishedAt), kind: 'delta', fromHead, deltaHash: 'e'.repeat(64),
    files: [{ path: 'a.ts', oldPath: null, status: 'M', binary: false, hunks: [] }], fullTextFiles: ['a.ts'], coverage: { ok: true, problems: [] }
  })
  const failed = (head: string, finishedAt: string) => verdict(head, finishedAt, { verdict: 'error', errorKind: 'timeout', providers: [{ name: 'codex', verdict: 'error', errorKind: 'timeout' }], round: null })
  const storeDelta = (runs: string, v: DeltaVerdictFile) => writeVerdictFile(path.join(runs, `o__r-7-${v.head.slice(0, 12)}-delta-${v.fromHead.slice(0, 12)}`), v)

  it('finds the head reviewed last, ignoring this head, other pull requests and runs in which nobody reviewed', () => {
    const runs = tempDir()
    assert.equal(lastReviewedHead(runs, 'o/r', 7, HEAD), null)
    assert.equal(lastReviewedHead(path.join(runs, 'missing'), 'o/r', 7, HEAD), null)
    store(runs, verdict('1'.repeat(40), '2026-01-01T00:00:00.000Z'))
    store(runs, verdict('2'.repeat(40), '2026-01-03T00:00:00.000Z'))
    store(runs, verdict('3'.repeat(40), '2026-01-02T00:00:00.000Z'))
    store(runs, verdict(HEAD, '2026-01-09T00:00:00.000Z'))
    store(runs, verdict('4'.repeat(40), '2026-01-08T00:00:00.000Z', { number: 8 }))
    store(runs, verdict('5'.repeat(40), '2026-01-07T00:00:00.000Z', { verdict: 'error', errorKind: 'secrets', providers: [], round: null }))
    store(runs, failed('6'.repeat(40), '2026-01-06T00:00:00.000Z'))
    assert.equal(lastReviewedHead(runs, 'o/r', 7, HEAD), '2'.repeat(40))
  })

  it('a delta review that was done is where the next delta starts', () => {
    const runs = tempDir()
    store(runs, verdict('1'.repeat(40), '2026-01-01T00:00:00.000Z'))
    storeDelta(runs, delta('2'.repeat(40), '1'.repeat(40), '2026-01-02T00:00:00.000Z'))
    assert.equal(lastReviewedHead(runs, 'o/r', 7, HEAD), '2'.repeat(40))
  })

  it('counts as whole-PR rounds only heads with a whole review that was done', () => {
    const runs = tempDir()
    assert.equal(wholeRound(runs, 'o/r', 7, HEAD), 1)
    assert.equal(wholeRound(path.join(runs, 'missing'), 'o/r', 7, HEAD), 1)
    store(runs, verdict('1'.repeat(40), '2026-01-01T00:00:00.000Z'))
    store(runs, verdict('2'.repeat(40), '2026-01-02T00:00:00.000Z', { verdict: 'clean', providers: [{ name: 'codex', verdict: 'clean', errorKind: null }] }))
    assert.equal(wholeRound(runs, 'o/r', 7, HEAD), 3)
    storeDelta(runs, delta('3'.repeat(40), '2'.repeat(40), '2026-01-03T00:00:00.000Z'))
    store(runs, failed('4'.repeat(40), '2026-01-04T00:00:00.000Z'))
    store(runs, verdict('5'.repeat(40), '2026-01-05T00:00:00.000Z', { number: 8 }))
    store(runs, verdict('6'.repeat(40), '2026-01-06T00:00:00.000Z', { verdict: 'error', errorKind: 'secrets', providers: [], round: null }))
    assert.equal(wholeRound(runs, 'o/r', 7, HEAD), 3, 'a delta, an errored run, another pull request and a run that stopped early are no whole-PR round')
    store(runs, verdict(HEAD, '2026-01-07T00:00:00.000Z'))
    assert.equal(wholeRound(runs, 'o/r', 7, HEAD), 3, 'a head already reviewed is the same round again')
    assert.equal(wholeRound(runs, 'o/r', 7, '7'.repeat(40)), 4)
  })

  it('counts as delta reviews only heads with a delta review that was done, and the head under review', () => {
    const runs = tempDir()
    assert.equal(deltaRound(runs, 'o/r', 7, HEAD), 1)
    assert.equal(deltaRound(path.join(runs, 'missing'), 'o/r', 7, HEAD), 1)
    store(runs, verdict('1'.repeat(40), '2026-01-01T00:00:00.000Z'))
    storeDelta(runs, delta('2'.repeat(40), '1'.repeat(40), '2026-01-02T00:00:00.000Z'))
    storeDelta(runs, { ...delta('3'.repeat(40), '2'.repeat(40), '2026-01-03T00:00:00.000Z'), verdict: 'clean', providers: [{ name: 'codex', verdict: 'clean', errorKind: null }] })
    assert.equal(deltaRound(runs, 'o/r', 7, HEAD), 3)
    // The same head reviewed from two starts is one delta review; an errored one, one that stopped early and one of another pull request are none.
    storeDelta(runs, delta('3'.repeat(40), '1'.repeat(40), '2026-01-04T00:00:00.000Z'))
    storeDelta(runs, { ...delta('4'.repeat(40), '3'.repeat(40), '2026-01-05T00:00:00.000Z'), verdict: 'error', errorKind: 'timeout', providers: [{ name: 'codex', verdict: 'error', errorKind: 'timeout' }], round: null })
    storeDelta(runs, { ...delta('5'.repeat(40), '3'.repeat(40), '2026-01-06T00:00:00.000Z'), verdict: 'error', errorKind: 'secrets', providers: [], round: null })
    writeVerdictFile(path.join(runs, `o__r-8-${'6'.repeat(12)}-delta-${'3'.repeat(12)}`), { ...delta('6'.repeat(40), '3'.repeat(40), '2026-01-07T00:00:00.000Z'), number: 8 })
    assert.equal(deltaRound(runs, 'o/r', 7, HEAD), 3)
    storeDelta(runs, delta(HEAD, '3'.repeat(40), '2026-01-08T00:00:00.000Z'))
    assert.equal(deltaRound(runs, 'o/r', 7, HEAD), 3, 'a head already reviewed is the same delta review again')
    assert.equal(deltaRound(runs, 'o/r', 7, '7'.repeat(40)), 4)
  })

  it('refuses a delta review only past the cap, tells the session to go to the owner, and names what the owner may allow', () => {
    const p = defaultReviewProcess()
    assert.equal(deltaRoundRefusal(p, 1, 'pr'), null)
    assert.equal(deltaRoundRefusal(p, 5, 'pr'), null)
    const refusal = deltaRoundRefusal(p, 6, 'pr')!
    assert.match(refusal, /^delta reviews stop at 5 on one pull request, and this would be delta review 6\. /)
    assert.match(refusal, /Do not fix and review again by yourself/)
    assert.match(refusal, /merge and file the finding as a follow-up, fix it and review once more, or hold the pull request/)
    assert.match(refusal, /the finding, its failure scenario and whether it can occur in the shipped program/)
    assert.match(refusal, /Only when the owner has chosen to fix and review once more, add --delta-after-cap\b/)
    assert.equal(refusal.includes('delta_after_cap'), false, 'the flow with flags names the flag only')
    assert.equal(deltaRoundRefusal({ ...p, deltaReviewCap: 6 }, 6, 'pr'), null)
    assert.match(deltaRoundRefusal({ ...p, deltaReviewCap: 1 }, 2, 'work')!, /^delta reviews stop at 1 on one line of work, and this would be delta review 2\. .*hold the work\..*--delta-after-cap \(review_work: "delta_after_cap": true\)/)
    assert.match(deltaRoundRefusal(p, 7, 'pr-auto')!, /on one pull request.*--delta-after-cap \(review_work: "delta_after_cap": true\)/)
  })

  it('refuses a whole-PR review only past the cap, and names where the delta starts', () => {
    const p = defaultReviewProcess()
    assert.equal(wholeRoundRefusal(p, 1, null), null)
    assert.equal(wholeRoundRefusal(p, 3, null), null)
    const refusal = wholeRoundRefusal(p, 4, '2'.repeat(40))!
    assert.match(refusal, /stop at round 3, and this would be round 4/)
    assert.ok(refusal.includes(`--delta-from ${'2'.repeat(40)} --repo-dir DIR`))
    assert.ok(refusal.includes('--whole-after-cap'))
    assert.ok(wholeRoundRefusal(p, 4, null)!.includes('--delta-from SHA'))
    assert.equal(wholeRoundRefusal({ ...p, wholeRoundCap: 5 }, 4, null), null)
  })

  it('before the cap: every finding blocks, and the next review is of the new head', () => {
    const next = nextStep(defaultReviewProcess(), { kind: 'whole', verdict: 'findings', round: 1, head: HEAD })
    assert.match(next, /^Fix every Critical, High, Medium or Low finding \(this was round 1 of 3\)\. Then push and review the new head\.$/)
    assert.ok(!next.includes('follow-up'))
  })

  it('at the cap: only the blocking severities must be fixed, the rest are filed, and the next review is a delta from this head', () => {
    const next = nextStep(defaultReviewProcess(), { kind: 'whole', verdict: 'findings', round: 3, head: HEAD })
    assert.match(next, /last whole-PR round \(3 of 3\)/)
    assert.match(next, /Fix every Critical or High finding\./)
    assert.match(next, /File each Medium or Low finding as a follow-up issue/)
    assert.ok(next.includes(`--delta-from ${HEAD.slice(0, 12)} --repo-dir DIR`))
  })

  it('in a delta review: only blocking findings in the changed lines block', () => {
    const next = nextStep(defaultReviewProcess(), { kind: 'delta', verdict: 'findings', round: 4, head: HEAD })
    assert.match(next, /^Only Critical and High findings in the changed lines block\./)
    assert.match(next, /also a Critical or High one on unchanged code/)
    assert.ok(next.includes(`--delta-from ${HEAD.slice(0, 12)} --repo-dir DIR`))
  })

  it('the delta review at the cap, when it is not clean, hands the decision to the owner in every flow', () => {
    const p = defaultReviewProcess()
    for (const flow of ['pr', 'pr-auto', 'work'] as const) {
      const below = nextStep(p, { kind: 'delta', verdict: 'findings', round: 4, deltaRound: 4, head: HEAD, flow })
      assert.match(below, /^Only Critical and High findings in the changed lines block\. Fix each of those, /, flow)
      assert.equal(/owner/.test(below), false, flow)
      const last = nextStep(p, { kind: 'delta', verdict: 'findings', round: 4, deltaRound: 5, head: HEAD, flow })
      assert.match(last, /^This was the last delta review \(5 of 5\)\. Only Critical and High findings in the changed lines block\. /, flow)
      assert.match(last, /If there is one, do not fix it and review again by yourself: put the decision to the owner/, flow)
      assert.match(last, /merge and file the finding as a follow-up, fix it and review once more, or hold the (pull request|work)/, flow)
      assert.match(last, /Give the owner the finding, its failure scenario and whether it can occur in the shipped program/, flow)
      assert.match(last, /File every other finding, also a Critical or High one on unchanged code, as a follow-up issue/, flow)
      assert.match(last, /--delta-after-cap/, flow)
      assert.equal(/Fix each of those|--delta-from/.test(last), false, `${flow}: it does not ask for another review by the session`)
      assert.equal(last.includes('delta_after_cap'), flow !== 'pr', flow)
      const past = nextStep(p, { kind: 'delta', verdict: 'findings', round: 4, deltaRound: 7, head: HEAD, flow })
      assert.match(past, /^This delta review was past the cap \(delta review 7, cap 5\)\. .*put the decision to the owner/, flow)
      assert.equal(past.includes('7 of 5'), false, flow)
      // A clean review needs no decision, at the cap or past it.
      assert.match(nextStep(p, { kind: 'delta', verdict: 'clean', round: 4, deltaRound: 5, head: HEAD, flow }), /^The review is clean for head a{12} only.*merge rests on a delta review/, flow)
      assert.match(nextStep(p, { kind: 'delta', verdict: 'error', round: 4, deltaRound: 5, head: HEAD, flow }), /neither clean nor a round/, flow)
    }
    assert.match(nextStep({ ...p, deltaReviewCap: 2, blocking: { ...p.blocking, delta: ['critical'] } }, { kind: 'delta', verdict: 'findings', round: 4, deltaRound: 2, head: HEAD }), /^This was the last delta review \(2 of 2\)\. Only Critical findings in the changed lines block\./)
  })

  it('uses the severities the owner set', () => {
    const p = { ...defaultReviewProcess(), wholeRoundCap: 2, blocking: { beforeCap: ['critical', 'high'] as const, atCap: ['critical'] as const, delta: ['critical'] as const } }
    const process = parseReviewProcess(p).process
    assert.match(nextStep(process, { kind: 'whole', verdict: 'findings', round: 1, head: HEAD }), /Fix every Critical or High finding \(this was round 1 of 2\)\. File each Medium or Low finding/)
    assert.match(nextStep(process, { kind: 'whole', verdict: 'findings', round: 2, head: HEAD }), /Fix every Critical finding\. File each High, Medium or Low finding/)
    assert.match(nextStep(process, { kind: 'delta', verdict: 'findings', round: 3, head: HEAD }), /^Only Critical findings in the changed lines block\./)
  })

  it('a whole-PR review past the cap is called that, with the rules of the last round', () => {
    const next = nextStep(defaultReviewProcess(), { kind: 'whole', verdict: 'findings', round: 5, head: HEAD })
    assert.match(next, /^This whole-PR review was past the round cap \(round 5, cap 3\); the rules of the last round apply\. Fix every Critical or High finding\./)
    assert.ok(!next.includes('5 of 3'))
    assert.ok(next.includes(`--delta-from ${HEAD.slice(0, 12)} --repo-dir DIR`))
  })

  it('clean counts for the reviewed head only, and a delta clean must be named in the merge note', () => {
    const whole = nextStep(defaultReviewProcess(), { kind: 'whole', verdict: 'clean', round: 2, head: HEAD })
    assert.ok(whole.includes(HEAD.slice(0, 12)) && whole.includes('A new commit needs a new review'))
    assert.match(nextStep(defaultReviewProcess(), { kind: 'delta', verdict: 'clean', round: 4, head: HEAD }), /merge rests on a delta review/)
  })

  it('an error is never a result to merge on', () => {
    for (const kind of ['whole', 'delta'] as const) {
      const next = nextStep(defaultReviewProcess(), { kind, verdict: 'error', round: 1, head: HEAD })
      assert.match(next, /neither clean nor a round/)
      assert.match(next, /do not merge/)
    }
  })
})
